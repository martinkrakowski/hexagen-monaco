# Postgres cutover in two stages: staging first, then production

**Date:** 2026-12-23
**Status:** proposed, for the owner's review. Merging this document starts nothing.
**Read against:** `origin/main` at `dbcc4205`, and the private platform repository's `main` on the same day (read only). No cluster, host or database was contacted.
**Builds on:** ADR-0071 (the move to Postgres), `2026-10-07_indexeddb-to-postgres-migration-plan.md` (the application work, cut to a third on 2026-10-10) and `2026-10-11_production-postgres-cutover.md` (the driver and start-up findings).
**Replaces, if accepted:** the order and the target of the 2026-10-11 plan. That plan went straight to production on a managed database. This one rehearses on staging and then mirrors.
**Not in this document:** host names, addresses, ports, database, role and secret names. The owner has them in a private operator note, with the commands filled in.

## 1. Summary

**Recommendation.** Run Postgres 18 with the CloudNativePG operator, inside the clusters we already run, as one shared definition that staging and production both use. Archive the write-ahead log continuously to object storage. Build it on staging, prove it against the list in section 6, and mirror the accepted commit to production.

Why this option:

- The operator, its backup plugin, the secret store and the deployment flow are already installed on both clusters, and other applications use them.
- "Mirror it over" then means including the same files in the production overlay. With a managed database, staging and production would run different things.
- It grows without a second migration: one instance, then three on three nodes, then a connection pooler, then larger nodes.
- It is the cheapest option with a standby: about $40 to $70 a month, against about $180 and up for Aiven and about $235 for OCI's service (section 4).

**What it costs us.** We operate it: upgrades, alerts and restore drills are ours. A single production node gives no failover. High availability needs three nodes, which is decision D2.

**What the application is ready for today.** It already runs on Postgres when `DATABASE_URL` is set, and applies its own migrations at start. Nothing in the repository shows that the built container image has ever run against Postgres. That is the first thing to fix (unit U1).

**What Postgres alone does not give us.** The application still runs as one replica, because quota counters and some request counters live in the process or in a local file. Section 8 lists the units that lift this. They do not block the cutover.

## 2. What the application supports today

Read in code at `dbcc4205`.

| Data                                                                                                                                                      | Where it lives today                                                       | On Postgres when `DATABASE_URL` is set?                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts, organisations, teams, shares, saved projects, owner documents, runs, scan records, audit log, entitlements, repair telemetry, decision receipts | `platform.db` (SQLite)                                                     | Yes. `getPlatformStore` in `apps/web/lib/platform/store.ts`                                                                                                                                                       |
| Metadata and revocations for users' own model keys                                                                                                        | `byok.db` (SQLite)                                                         | Yes. `getByokStore` in `apps/web/lib/byok-store.ts`                                                                                                                                                               |
| Daily free-tier quota counters                                                                                                                            | `quota.db` (SQLite)                                                        | **No.** `apps/web/lib/quota-store.ts` always opens the file. ADR-0063 and ADR-0071 keep it there on purpose                                                                                                       |
| Burst request counters                                                                                                                                    | process memory, `apps/web/lib/rate-limiter.ts`                             | **No**                                                                                                                                                                                                            |
| Pending spend of the decision-advice budget                                                                                                               | process memory, `apps/web/lib/decision-advice/budgeted-decision-advice.ts` | **No** (the receipts themselves are in Postgres)                                                                                                                                                                  |
| Scan artifact files                                                                                                                                       | a directory on the volume                                                  | **No**, but no route calls the store that uses it, so nothing to move                                                                                                                                             |
| Browser copies of projects, editor workspace, drafts, canvas layout, governance threads, local chat                                                       | IndexedDB                                                                  | Not part of this cutover. For saved projects and the editor workspace the server is the authority and the browser copy a cache. The owner decided on 2026-10-10 that drafts and canvas layout stay in the browser |

**Adapters.** One database seam (`db.ts`) with two implementations: `sqlite-db.ts` and `pg-db.ts` (the `pg` driver, no ORM). The stores are tested on both.

**Migrations.** Four numbered SQL files in `apps/web/lib/platform/pg-migrations/`. `pg-migrate.ts` applies them at process start, under an advisory lock, each in its own transaction, with a checksum. They only go forward. A build refuses to start against a database that has a migration it does not know. An image that knows versions 1 to 4 can therefore be swapped with any other such image; the pinned staging image, the pinned production image and today's `main` all qualify.

**Start-up guard.** In production mode the process refuses to start without an explicit choice: `DATABASE_URL`, or `PLATFORM_DB=sqlite`. If both are set, Postgres is used.

**What staging runs.** The same base manifests as production: one replica, SQLite files on a volume, `PLATFORM_DB=sqlite`, no Postgres. Its image dates from 2026-10-23, two months behind `main`. The Postgres manifests under `deploy/k8s/staging/postgres/` in this repository belonged to a retired cluster and are applied nowhere.

**Limits that matter here.**

- Each process holds up to 14 connections. The start-up migration uses one connection of its own and closes it before the process serves requests. The sizes are fixed in code.
- The runtime pools have no connect timeout and no statement timeout, so an unreachable database makes requests wait instead of fail.
- There is no endpoint that reports whether the database is reachable.
- There is no tool that copies SQLite rows into Postgres. The 2026-10-10 decision dropped it, because production had no user rows and staging's were disposable.

## 3. The target

```mermaid
flowchart LR
  U[Users] --> W[Web application]
  W -->|stage 2+: pooled, several replicas| P[Connection pooler]
  W -->|today: direct, TLS verified| A[(Postgres primary)]
  P --> A
  A -->|streaming| B[(Standby)]
  A -->|streaming| C[(Standby)]
  A -->|continuous log + nightly base| O[Object storage]
  O -->|restore drill| R[(Scratch database)]
```

- **One definition, two overlays.** The database goes into a reusable Kustomize component in the platform repository. Only the staging overlay includes it in stage 1. It must not go into the shared base: production is deployed from the same branch and would receive it at once.
- **Postgres 18**, the version the tests run on, with the `C` locale the tests use, pinned by image digest.
- **Credentials are generated inside the cluster** by the operator. `DATABASE_URL` is assembled in the manifest from that secret. Nobody types, copies or stores a database password.
- **TLS with full verification.** The URL uses `sslmode=verify-full` and names the public certificate of the operator's own authority, which is mounted into the application. Without that certificate the locked driver version checks against public authorities only, and the connection is refused (2026-10-11 plan, F3).
- **The database outlives the application.** The database objects carry the "do not prune" annotation, so reverting a pull request can never delete them.

### Scaling path

| Step | Trigger                                                                   | Change                                                                                | Application work      |
| ---- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------- |
| 1    | cutover                                                                   | one web replica, direct connections                                                   | none                  |
| 2    | before production holds data we cannot lose (D2)                          | three instances on three nodes in three availability domains, one synchronous standby | none                  |
| 3    | web replica above 70% CPU for a week, or a need for deploys without a gap | two or more web replicas, rolling updates                                             | U5 to U8              |
| 4    | connections above 60% of the limit (about five web replicas)              | connection pooler, two instances, transaction mode                                    | U5                    |
| 5    | database CPU above 60%, or p95 query time doubles                         | larger nodes, one at a time, by switchover                                            | none                  |
| 6    | reads dominate after step 5                                               | send chosen reads to a standby                                                        | new unit, not planned |

**Pooling.** The driver already pools inside each process, which is enough for steps 1 and 2. A separate pooler has two consequences in this code. The migration runner holds a session lock, so migrations need a direct connection (U5). The driver also sends session settings at connect time: the pooler tracks the time zone and date style, but ignores the idle-in-transaction timeout. We set that one on the server instead.

## 4. Options compared

Prices are per month at 730 hours, before tax. **Verified** means read on 2026-12-23 from the provider's own price list or documentation. **Assumed** means calculated or not confirmed.

|                             | CloudNativePG in our clusters (**recommended**)                                                                    | OCI Database with PostgreSQL                                                              | Aiven for PostgreSQL                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Smallest production set-up  | one instance on the existing node: about **$0** extra (assumed)                                                    | one node, 1 OCPU, 16 GB: about **$117** plus storage (assumed, from verified unit prices) | Startup: from **$75** (verified), no standby                                       |
| With a standby and failover | three instances, two more Arm nodes of 2 OCPU and 12 GB: about **$40 to $70** (assumed, from verified unit prices) | two nodes: about **$235** (assumed, same basis)                                           | Business, two nodes: from **$180**; Premium, three nodes: from **$270** (verified) |
| Failover                    | automatic, by the operator, once there are three nodes                                                             | automatic; 99.99% SLA, recovery under 2 minutes with two or more nodes (verified)         | automatic on Business and above (verified)                                         |
| Point-in-time recovery      | yes, from the archived log; retention is ours to set                                                               | yes, announced 2026-07-06; automatic backups kept up to 35 days (verified)                | 2 days on Startup, 14 on Business, 30 on Premium (verified)                        |
| Pooling                     | the operator's PgBouncer resource (verified)                                                                       | none found in the documentation; we would run our own                                     | built in from Startup up (verified)                                                |
| Postgres 18                 | yes (verified)                                                                                                     | yes, since 2026-10-15 (verified)                                                          | yes, in use on the owner's service (2026-10-11 plan)                               |
| Network path                | inside the cluster                                                                                                 | private subnet of our own network                                                         | public internet to another provider; Aiven's page does not list OCI as a cloud     |
| Same thing on staging       | **yes**, identical files                                                                                           | no; staging is outside OCI                                                                | only by paying for a second service                                                |
| Who operates it             | we do                                                                                                              | Oracle                                                                                    | Aiven                                                                              |

**How the first column was calculated.** Arm compute is $0.01 per OCPU-hour and $0.0015 per GB-hour, and block storage about $0.0425 per GB-month at balanced performance (verified). Two nodes with 150 GB each come to about $66. The price list still shows a monthly free allowance that would lower this to about $37; our own infrastructure notes record a smaller allowance, so the range is given. Backup storage under 10 GB is free on the list.

**When to choose otherwise.** Take a managed service if nobody will own the restore drill and the upgrades. In that case OCI's service is the better fit on network grounds and Aiven on price. The application needs only a different `DATABASE_URL`, so the choice can be changed later, but after users have written data a change is a second cutover.

**The managed database that already exists.** The owner created an empty one on Aiven in October for the 2026-10-11 plan. Under this recommendation it is not used, and the owner can remove it once stage 2 is accepted.

## 5. Stage 1: staging only

Production is not touched in this stage. Every step is a pull request in the platform repository, or an owner action.

| #   | Step                                                                                                                                                                                   | Who                         | Done when                                                                                                              | Way back                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 1.1 | Merge units U1 to U3                                                                                                                                                                   | lanes, normal review        | CI runs the built image against Postgres 18 with verified TLS                                                          | revert                                                   |
| 1.2 | Move staging to a current image, still on SQLite                                                                                                                                       | platform pull request       | staging works for a day, so an old-image problem is not mistaken for a database problem                                | previous digest                                          |
| 1.3 | Create a staging backup bucket and its own access key                                                                                                                                  | owner                       | the key is in the secret store; it can reach only that bucket                                                          | delete both                                              |
| 1.4 | Add the database component to the staging overlay: three instances, continuous archiving, nightly base backup, network rules, metrics and alerts. **The application is unchanged**     | platform pull request       | the database is healthy, the first base backup is complete, the log is archiving                                       | remove the include; the data stays until deleted by hand |
| 1.5 | Restore drill (section 7), before the application depends on it                                                                                                                        | owner or a lane, on staging | a scratch database answers from the backup                                                                             | delete the scratch database                              |
| 1.6 | Copy the three SQLite files aside, then switch the application: remove `PLATFORM_DB=sqlite`, add `DATABASE_URL` and the certificate mount, allow the application to reach the database | platform pull request       | the log says `[platform-migrate] applied versions: [1, 2, 3, 4]`, and a sign-in and a saved project appear in Postgres | revert this one pull request (section 9)                 |
| 1.7 | Failover, restart and load tests                                                                                                                                                       | lane, on staging            | section 6 passes                                                                                                       | not needed                                               |
| 1.8 | Run for seven days                                                                                                                                                                     | nobody                      | no unexplained alert                                                                                                   | not needed                                               |

Notes:

- **Three instances on one staging node** give no protection from losing that node. They are there to rehearse failover, upgrades and synchronous replication with the files production will use.
- **Staging starts empty**, as decided on 2026-10-10. Its SQLite files stay untouched on the volume. If decision D3 calls for a copy tool, those files are its rehearsal data. Production data is never copied to staging.
- **Browsers signed in before the switch** hold a session for a user that no longer exists on an empty database. Rotate the session secret at the switch, so everyone signs in again.

## 6. The gate between the stages

Production work starts only when the owner has accepted this list. Record the evidence for each row in the pull request that opens stage 2.

| #   | Check                                                                                                                           | Pass                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| G1  | The image that will go to production is the one running on staging                                                              | same digest                                                                                                        |
| G2  | Migrations                                                                                                                      | versions 1 to 4 recorded; a restart logs `up to date`                                                              |
| G3  | Main journeys: sign in, create and save a project, share it, add and revoke a model key, export the account, billing pages load | all work, rows seen in Postgres                                                                                    |
| G4  | SQLite is no longer written                                                                                                     | `platform.db` and `byok.db` unchanged since the switch; `quota.db` may change                                      |
| G5  | Restore to a point in time                                                                                                      | rows before the point present, rows after it absent; loss at most 5 minutes, restore at most 2 hours               |
| G6  | Primary stopped during use                                                                                                      | the application recovers without a restart in under 60 seconds, and no confirmed save is lost                      |
| G7  | Database unreachable for 5 minutes                                                                                              | requests fail quickly with a clear error, readiness turns red, recovery is automatic                               |
| G8  | Load: 50 concurrent users for 30 minutes                                                                                        | p95 of project save and load under 500 ms, connections under 60% of the limit, no failed transaction after retries |
| G9  | Alerts                                                                                                                          | each alert in section 11 was made to fire once and arrived                                                         |
| G10 | Seven days on Postgres                                                                                                          | no unexplained error or restart                                                                                    |
| G11 | Rollback rehearsed once                                                                                                         | staging went back to SQLite and forward again within 15 minutes                                                    |
| G12 | Production row counts read (section 8)                                                                                          | the owner has decided D3                                                                                           |

The numbers in G5 come from the platform's recovery targets. Those in G6 to G8 are proposals; the owner can change them before stage 1 ends.

**Acceptance:** the owner writes "stage 1 accepted" on the stage 2 pull request. Nothing else opens the gate.

## 7. Backups and the restore drill

- **Continuous:** the write-ahead log goes to object storage as it is written, so at most about five minutes are lost. A base backup runs every night. Keep 14 days on production and 7 on staging.
- **Second copy:** a weekly logical dump to storage outside the primary cloud provider, encrypted.
- **Separate credentials:** production and staging have their own bucket and key.

**The drill**, run on staging before the switch, on production before users write, then every quarter:

1. Write a marker row and note the time. Wait for the log to archive. Write a second marker.
2. Create a scratch database from the backup, with the recovery target between the two markers. Give it its own archive name, so it can never write into the original's archive.
3. Check that the first marker is there and the second is not, that four migrations are recorded, and that row counts per table match a count taken at step 1.
4. Start the application image against the scratch database and open a project.
5. Record the elapsed time and the date in the private operator log. Delete the scratch database.

A backup that has not been restored does not count as a backup for the gate.

## 8. Stage 2: mirror to production

**First, count the rows.** Production's tables were empty on 2026-10-08. The site has been live since, so that count is out of date. The answer decides the data move (D3):

- **All user tables empty:** start on an empty database. No tool is needed. The final count is taken with the application stopped (step 2.6), so no late write is missed.
- **Any user row:** build the copy tool (U4) and rehearse it on staging before going on.

| #   | Step                                                                                                                                                                                                                                                                                        | Who                             | Done when                                                                                                                       | Way back                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 2.1 | Read the production row counts                                                                                                                                                                                                                                                              | owner                           | counts recorded privately                                                                                                       | not needed                                         |
| 2.2 | If D2 is "three nodes": add two nodes and make all three control-plane members                                                                                                                                                                                                              | owner and platform pull request | one node can be stopped without losing the cluster                                                                              | remove the added nodes                             |
| 2.3 | Include the accepted database component in the production overlay. **The application is unchanged**                                                                                                                                                                                         | platform pull request           | database healthy, first backup complete, log archiving                                                                          | remove the include; the data stays                 |
| 2.4 | Restore drill on production                                                                                                                                                                                                                                                                 | owner                           | G5 passes there                                                                                                                 | delete the scratch database                        |
| 2.5 | Announce a short maintenance window, then close the site on **both** paths with one pull request: the public route admits only the operator, everyone else gets a maintenance answer, and the application goes to zero replicas. A manual scale-down would be undone by the deployment flow | owner                           | a request from any other address gets the maintenance answer, and no application pod is running, so nothing can write to SQLite | revert this pull request                           |
| 2.6 | With the application stopped, a one-off job that mounts the volume copies the SQLite files off the node and counts the rows again. With rows: the copy tool then runs and compares counts and hashes                                                                                        | owner                           | the copy is verified by checksum, and either every user table is still empty or the tool reports zero differences               | revert 2.5: the application starts again on SQLite |
| 2.7 | Switch the application, with the same change as step 1.6, and set it back to one replica. **The route stays closed to users**                                                                                                                                                               | platform pull request           | G2 to G4 pass on production with the owner's own account, and the maintenance answer is still what everyone else gets           | revert this pull request, then 2.5                 |
| 2.8 | Only after 2.7 has passed: restore the public route, in its own pull request                                                                                                                                                                                                                | owner                           | **one-way door:** users can write to Postgres from the moment the route is restored, and SQLite is stale                        | restore Postgres, or fix forward                   |
| 2.9 | Watch for 48 hours; keep the SQLite copy for 30 days                                                                                                                                                                                                                                        | owner                           | no unexplained alert                                                                                                            | not needed                                         |

The route stays on the public name while it is closed, so that sign-in works for the owner's check in step 2.7. Deliveries from outside services, such as billing events, are refused during the window; after step 2.8, confirm that the sender has repeated them.

**What may differ between the overlays:** number of instances, memory and storage sizes, backup location and retention, and the network address of the cluster's own API. The stage 2 pull request shows the rendered difference between the two overlays; any other difference is a reason to stop.

**The copy tool (U4), only if needed.** It is a one-off job that runs from the application image with the application stopped. It must:

- open the SQLite files read-only, and refuse a target whose user tables are not empty;
- run after the migrations, in one transaction, in foreign-key order;
- convert text timestamps, 0/1 flags and JSON text to the Postgres types ADR-0071 fixes, and stop on any value that does not convert;
- skip the seeded price rows, and move the key-metadata sequence past the highest copied value;
- compare counts and a hash per row, table by table, and print counts only, never content;
- offer a dry run that writes nothing.

If users are copied, their ids stay the same and existing sessions remain valid. If production starts empty, rotate the session secret as on staging.

## 9. Rollback

| Moment                                                                               | Way back                                                                                                  | Data lost               |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- | ----------------------- |
| Database added, application unchanged                                                | nothing to do for the application                                                                         | none                    |
| Application switched, users not yet able to reach it (before step 2.8 on production) | revert the switch pull request: the application is back on the SQLite files, which were not touched       | the tester's own rows   |
| After users can reach it, application fault                                          | put the previous image digest back, still on Postgres; allowed while both images know the same migrations | none                    |
| After users can reach it, data fault                                                 | stop the application, restore to a point before the fault into a new database, switch to it               | writes after that point |
| After users can reach it, database will not start                                    | restore the latest backup into a new database                                                             | up to about 5 minutes   |

- Because `DATABASE_URL` is set in the manifest and not in the shared secret, reverting the switch pull request undoes the switch completely. On production, then also revert the one that closed the site (step 2.5). The 2026-10-11 plan needed three ordered steps, one of them in the secret store.
- Never revert the pull request that added the database as part of a rollback.
- There is no way back to SQLite after users have written. ADR-0071 accepted this.
- Do not ship a new migration in the same release as the switch, or during the 48 hours after it.

## 10. Secrets

- **Database password:** generated by the operator in each cluster, read by the application from the cluster secret. It is not in git, not in the secret store and not on anyone's machine.
- **Backup storage keys:** created by the owner, one per environment, limited to one bucket, held in the secret store and synced into the cluster.
- **Session secret:** rotated by the owner in the secret store at a switch that starts empty.
- **Certificates:** only the public authority certificate is mounted into the application, never its key. The operator renews certificates by itself, so stage 1 forces one renewal and checks that new connections still verify.
- **Checking a secret** means checking that the key exists and is not empty. Never print a value.

## 11. Monitoring

| Signal                                                  | Warn                                     | Urgent                               |
| ------------------------------------------------------- | ---------------------------------------- | ------------------------------------ |
| Database up                                             |                                          | no primary for 1 minute              |
| Log archiving                                           | oldest unarchived segment over 5 minutes | over 15 minutes, or a failed archive |
| Last good base backup                                   | over 26 hours                            | over 50 hours                        |
| Replication lag                                         | over 30 seconds for 5 minutes            | no standby for 15 minutes            |
| Connections                                             | 60% of the limit                         | 85%                                  |
| Storage                                                 | 70% full                                 | 85%                                  |
| Longest transaction                                     | 1 minute                                 | 5 minutes                            |
| Application readiness (U3)                              |                                          | red for 2 minutes                    |
| Failed transactions after all retries (application log) | any                                      | 10 in 5 minutes                      |
| Restore drill                                           | none in 100 days                         |                                      |

The operator exports the database metrics. The platform's collector does not scrape them yet; step 1.4 adds the scrape and the rules. The thresholds are starting values, to be tuned during the seven days.

## 12. Application units

Each is one pull request in this repository.

| Unit    | What                                                                                                                                                                                                                                    | Needed before                    | Tier |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ---- |
| **U1**  | CI starts the **built image** against a Postgres 18 service with `sslmode=verify-full`, checks the migration log line, restarts it, and checks `up to date`. A certificate from another authority, or for another name, must be refused | stage 1                          | 1    |
| **U2**  | Runtime pools get a connect timeout, a statement timeout and a size from validated settings; the defaults keep today's sizes                                                                                                            | stage 1                          | 2    |
| **U3**  | A readiness endpoint that answers whether the database is reachable, with no detail in the response; liveness stays independent of the database; pools close on shutdown                                                                | stage 1                          | 2    |
| **U4**  | The SQLite to Postgres copy tool (section 8)                                                                                                                                                                                            | stage 2, **only if D3 needs it** | 2    |
| **U5**  | A separate, direct connection setting for migrations, falling back to `DATABASE_URL`                                                                                                                                                    | the pooler                       | 2    |
| **U6**  | Quota counters move to Postgres; needs an amendment to ADR-0063                                                                                                                                                                         | a second web replica             | 2    |
| **U7**  | Burst counters and the pending advice spend move to shared storage                                                                                                                                                                      | a second web replica             | 2    |
| **U8**  | Migrations run as their own step before the rollout, and an older build tolerates a newer schema that is marked compatible                                                                                                              | rolling updates                  | 2    |
| **U9**  | Documents: amend ADR-0071 (where Postgres runs, and the replica limit once U6 to U8 land), mark the 2026-10-11 plan as replaced, remove the retired manifests under `deploy/k8s/staging/`, update `deploy/.env.example`                 | after acceptance of this plan    | 0    |
| **U10** | Remove the SQLite backends for platform and key data, one release after production is stable (ADR-0071)                                                                                                                                 | later                            | 2    |

U1, U2 and U3 are independent and can run in parallel. Steps 1.2 to 1.5 do not wait for them.

## 13. The owner's steps

Replace each `<...>` from the private note. All commands only read, except where marked.

**Before stage 1**

1. Decide D1 to D4 (section 14).
2. Create the staging backup bucket and key, and put the key in the secret store. _(writes)_

**After step 1.4: is the database healthy and backed up?**

```sh
kubectl --context <staging> -n <namespace> get clusters.postgresql.cnpg.io,backups.postgresql.cnpg.io
kubectl --context <staging> -n <namespace> get pods -l cnpg.io/cluster=<cluster>
```

Look for: all instances ready, and one backup `completed`.

**After step 1.6: did the application switch?**

```sh
kubectl --context <staging> -n <namespace> rollout status deployment/<app>
kubectl --context <staging> -n <namespace> logs deployment/<app> | grep -E '\[platform-(migrate|db)\]'
```

Look for: `applied versions: [1, 2, 3, 4]`, and no `[platform-db]` line. No line at all means the application is still on SQLite.

**Step 2.1: production row counts.** This prints table names and counts, no content.

```sh
kubectl --context <production> -n <namespace> exec deployment/<app> -- node -e '
const D = require("node:module").createRequire("/app/apps/web/")("better-sqlite3");
for (const f of ["platform", "byok", "quota"]) {
  try {
    const d = new D("/data/" + f + ".db", { readonly: true, fileMustExist: true });
    const q = "select name from sqlite_master where type = ? and name not like ? order by name";
    for (const t of d.prepare(q).all("table", "sqlite_%"))
      console.log(f, t.name, d.prepare("select count(*) n from \"" + t.name + "\"").get().n);
    d.close();
  } catch (e) { console.log(f, "-", e.message); }
}'
```

Look for: zero everywhere except three seeded rows in `model_prices`, and the quota table. This command has not been run; try it on staging first.

**Before step 2.3: is production the same as staging?** In a checkout of the platform repository:

```sh
diff <(kubectl kustomize <staging overlay>) <(kubectl kustomize <production overlay>)
```

Look for: only the differences section 8 allows, plus the host names, certificates and tracing settings that already differ today.

**Way back from the switch, before users write** _(writes)_

```sh
gh pr revert <switch pull request> --repo <platform repository>
# review and merge the revert, then:
flux --context <cluster> reconcile kustomization <apps> --with-source
kubectl --context <cluster> -n <namespace> rollout status deployment/<app>
```

## 14. Decisions for the owner

| #      | Decision                                       | Recommendation                                                               | If not                                                                                                                                              |
| ------ | ---------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1** | Where Postgres runs                            | CloudNativePG in our clusters                                                | OCI's managed service, or the Aiven service that exists. Stage 1 then needs a second paid service, or gives up the mirror                           |
| **D2** | Production size at cutover                     | three nodes and three instances before users write, about $40 to $70 a month | start with one instance and backups: up to 5 minutes of loss and up to 2 hours of outage if the node fails; add nodes later without a new migration |
| **D3** | Production's SQLite rows                       | count first; copy if any user row exists                                     | start empty and accept the loss of what the count shows                                                                                             |
| **D4** | The limits in section 6 and the seven-day soak | accept as written                                                            | change them before stage 1 ends                                                                                                                     |

## 15. Risks

| Risk                                                                               | Handling                                                                            |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| The built image has never run on Postgres                                          | U1 before staging, staging before production                                        |
| The single application pod is replaced, not rolled, so a failed start is an outage | database and application change in separate pull requests; rollback rehearsed (G11) |
| A manifest removed by mistake deletes the database                                 | "do not prune" on database objects; backups are stored outside the cluster          |
| The production node is small and shared                                            | memory requests and limits measured on staging; D2 adds nodes                       |
| Backups stop silently                                                              | alerts on the log archive and on backup age; quarterly drill                        |
| Making the cluster highly available is new work for this platform                  | done and tested before the database lands on it (step 2.2)                          |
| Staging and production run on different processor types                            | the images are published for both; stage 2 repeats G2 to G5 on production           |

## 16. Sources

Read on 2026-12-23.

- Oracle price list API: `https://apexapps.oracle.com/pls/apex/cetools/api/v1/products/`
- OCI Database with PostgreSQL: [versions](https://docs.oracle.com/en-us/iaas/Content/postgresql/supported-versions.htm), [shapes](https://docs.oracle.com/en-us/iaas/Content/postgresql/supported-shapes.htm), [availability](https://docs.oracle.com/en-us/iaas/Content/postgresql/high-availability.htm), [backups](https://docs.oracle.com/en-us/iaas/Content/postgresql/backups.htm), [release notes](https://docs.oracle.com/iaas/releasenotes/services/postgresql/index.htm)
- Aiven: [prices](https://aiven.io/pricing?product=pg), [pooling](https://aiven.io/docs/products/postgresql/concepts/pg-connection-pooling)
- CloudNativePG 1.30.1: [architecture](https://github.com/cloudnative-pg/cloudnative-pg/blob/v1.30.1/docs/src/architecture.md), [pooling](https://github.com/cloudnative-pg/cloudnative-pg/blob/v1.30.1/docs/src/connection_pooling.md), [recovery](https://github.com/cloudnative-pg/cloudnative-pg/blob/v1.30.1/docs/src/recovery.md), [certificates](https://github.com/cloudnative-pg/cloudnative-pg/blob/v1.30.1/docs/src/certificates.md)
- PgBouncer: [configuration](https://github.com/pgbouncer/pgbouncer/blob/master/doc/config.md)

The OCI service prices assume that its compute is billed at the standard rate of the chosen shape on top of the service fee; Oracle's pricing page did not load. Confirm in Oracle's cost estimator if D1 goes that way.
