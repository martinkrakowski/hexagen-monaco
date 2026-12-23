# ADR-0074: Repository scans run in a separate worker

**Date:** 2026-12-23
**Status:** Accepted (owner decision, 2026-12-23). Not built yet.
**Type:** Operations
**Amends:** [ADR-0065](ADR-0065-single-container-compose-deployment.md)
**Relates to:** ADR-0063 (quota metering), ADR-0071 (Postgres cutover)

## Context

The web server does scanning itself: it unpacks uploaded archives, clones public repositories (where that route is switched on) and runs `hexagen scan`. A large scan therefore competes with page requests for CPU and memory. Scanning also needs its own tools and limits. We want it apart from the web server, for isolation and load.

## Decision

Zip and repository scans move out of the web server into two new workers. Everything about the workers below is a plan: none of it exists yet.

```
browser → web ── zip upload ──────────────────→ scan-runner
             └── repository ──→ scan-fetcher ──→ scan-runner
```

| Part           | Does                                           | Holds                 | May connect to                               | May be called by      |
| -------------- | ---------------------------------------------- | --------------------- | -------------------------------------------- | --------------------- |
| `web`          | Sign-in, limits, answers the browser           | Its own secrets, data | What it connects to now, and the two workers | Browsers, via ingress |
| `scan-fetcher` | Checks the size, clones, sends a tar           | The call token only   | DNS, GitHub, `scan-runner`                   | `web`                 |
| `scan-runner`  | Unpacks, runs `hexagen scan`, returns a result | The call token only   | **Nothing.** It only answers                 | `web`, `scan-fetcher` |

The fetcher and the runner are two pods because a network rule applies to a whole pod. It cannot take network access away part-way through a job, after a clone.

Network rules match addresses, not host names. How the fetcher's rule is limited to GitHub (its published address ranges, or public HTTPS with the host fixed in the code) is settled when it is built.

Repository scans stay limited to public repositories, so the fetcher needs no GitHub token. The call token allows one thing: asking for a scan.

### The workers

- One image with two start commands, `scan-worker fetch` and `scan-worker run`, built from a new `apps/scan-worker`. It holds Node, git, the scanner and the linter, and not the web app.
- Each pod has its own user id, no service-account token, read-only program files, no added capabilities, no privilege gain and the default seccomp profile. Its work folder is a size-limited `emptyDir`.
- Each pod gets 1 GiB of memory and 1 CPU. We also want a limit of 256 processes; a standard pod manifest cannot set that, so it has to come from the node's settings or the start command. These are starting numbers, to be measured. The two extra pods take about 2 GiB of memory at most.
- Each job gets its own folder and process group. The whole group is killed at the deadline (60 s for a clone, 45 s for a scan, as today), and the folder is always removed.
- The scan process gets a constructed environment with no secrets, as `scan-child.ts` builds today.

### The queue

The runner keeps a queue in memory: two jobs run at a time, eight wait, and one browser session may have at most two. When there is no room the runner answers 429, and the user is told to try again in a minute. A job that waits longer than 60 s is dropped. A restart loses waiting jobs, and the page asks the user to run the scan again. There is no job database, because a scan lasts seconds.

The longest wait plus the work is longer than the routes' present time budgets (`maxDuration`: 60 s for a zip, 120 s for a repository). Before the workers are used, those budgets are raised or the wait is shortened.

### The interface

- `POST /v1/scans` takes a tar or zip body and counts it as it reads it. A zip keeps today's caps (`apps/web/app/lib/project-scan/limits.ts`). A repository keeps today's clone caps (`clone.ts` in the same folder); the tar's own cap is set to fit them. The numbers are shared, not copied.
- A repository scan streams the same NDJSON frame types as today. "Busy" and "not available" are new error codes in that stream, because a stream that has started can no longer answer 429; the page needs text for them.
- Closing the connection cancels the job.
- The web server treats the answer as untrusted. It checks it against the scan envelope schema, filters the findings, caps the size, removes server paths (the runner uses a fixed work folder, so they are known) and shows the result as text.

### What stays in the web server

Daily limits (counted in `quota.db`) and per-IP rate limits (in memory) stay where they are. The workers never see a user's name or sign-in token. They get an opaque id that stands for the browser session, used for the per-session queue limit.

When a worker the scan needs is down, the user is told that scans are not available now. Once scanning uses the workers, the web server does not fall back to scanning by itself.

## Rollout

1. Put one interface in front of scanning in the web server, with the same behaviour.
2. Build the runner, then the fetcher and the web server's client, behind a setting.
3. Deploy with the network rules, and test them: a connection the table does not allow must be refused.
4. After two weeks in use, remove scanning from the web server and its image. The `hexagen` CLI stays in the image for project bootstrap.

## Not chosen

- **A new container for each scan (a Kubernetes Job).** It separates scans best, but the web server would need the right to create pods. A small controller could make this possible later.
- **A second user inside the web container.** Scans and page requests would still share one container's CPU and memory limit.
- **A stronger sandbox such as gVisor.** It can be added on top of this design and is not decided here.

## Consequences

- A scan no longer competes with page requests inside the web container.
- There are two more pods and one more image to build, deploy and watch.
- The web app itself stays one container (see the [ADR-0065 amendment](ADR-0065-single-container-compose-deployment.md)).

## Open questions

- A zip scan returns one JSON result today. Does the web server keep that shape, or does the zip route move to NDJSON frames too?
- Does the handoff upload route (`/api/projects/scan/artifacts`), which does not run the scanner, stay in the web server or move to the runner?
- The scan envelope schema does not describe `findings`. Is it added to the schema, or does the web server keep its separate findings filter?
- Does a scan that is refused because the queue is full, or dropped after waiting, count against the daily limit? For a repository, when is it counted, now that the fetcher checks the size?
- How many clones may the fetcher run at once? The queue covers only the runner.
