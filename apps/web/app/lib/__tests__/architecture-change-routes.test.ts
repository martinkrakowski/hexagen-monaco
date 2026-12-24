// @vitest-environment node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { SavedProject } from "@hexagen/shared";
import {
  applyCommands,
  projectConfigSchema,
  type ProjectSpec,
} from "@hexagen/project-configuration";
import { wizardToManifest } from "@hexagen/wizard-orchestration";

const state = vi.hoisted(() => ({
  user: "",
  store: undefined as unknown,
  answer: "",
  calls: 0,
  hang: false,
  signal: undefined as AbortSignal | undefined,
}));

vi.mock("next-auth/jwt", () => ({
  getToken: vi.fn(async () => ({ sub: state.user })),
}));
vi.mock("../../../lib/platform/store", async (original) => ({
  ...(await original<object>()),
  getPlatformStore: () => state.store,
}));
vi.mock("../wire.server", async () => {
  const { ProposeArchitectureChangeUseCase } =
    await import("@hexagen/agentic-interaction");
  return {
    getProposeArchitectureChangeUseCase: (onCall: () => void) =>
      new ProposeArchitectureChangeUseCase({
        streamStructuredRequest: async function* () {},
        sendRequest: async (request) => {
          onCall();
          state.calls++;
          state.signal = request.signal;
          if (state.hang) return new Promise<never>(() => {});
          return {
            success: true,
            value: { content: state.answer },
          } as never;
        },
      }),
  };
});

import { POST as proposeRoute } from "../../api/projects/[projectId]/changes/route";
import { POST as decideRoute } from "../../api/projects/[projectId]/changes/[changeId]/[action]/route";
import { POST as tenantPropose } from "../../api/tenants/[ownerId]/projects/[projectId]/changes/route";
import { POST as tenantDecide } from "../../api/tenants/[ownerId]/projects/[projectId]/changes/[changeId]/[action]/route";
import { GET as exportAccount } from "../../api/account/export/route";
import { PROPOSAL_TIME_LIMIT_MS } from "../architecture-change-route-handlers";
import { createPlatformStoreOn } from "../../../lib/platform/store";
import { getQuotaStore, userSubject } from "../../../lib/quota-store";
import {
  BACKENDS,
  openBackend,
  type Backend,
} from "../../../test-support/platform-backends";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";
const ANSWER = JSON.stringify({
  commands: [{ type: "add_context", name: "billing" }],
  explanation: "Adds billing.",
});
const SERVER_MANIFEST = join(
  __dirname,
  "../../../../../.architecture/manifest.yaml",
);

let users = 0;
const newUser = () => `user-${process.pid}-${++users}`;

function project(id = PROJECT, extra: Record<string, unknown> = {}) {
  const applied = applyCommands(
    projectConfigSchema.parse({}) as ProjectSpec,
    [{ type: "add_context", name: "orders" }],
    () => crypto.randomUUID(),
  );
  assert.ok(applied.success);
  const formState = { ...applied.value.spec, ...extra };
  return {
    id,
    name: "shop",
    schemaVersion: 1,
    createdAt: 1,
    updatedAt: 1,
    formState: formState as unknown as Record<string, unknown>,
    manifestYaml: "{}",
  } satisfies SavedProject;
}

function request(body?: unknown, signal?: AbortSignal) {
  return new NextRequest("http://localhost/api/x", {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}

const params = <T>(value: T) => ({ params: Promise.resolve(value) });

async function events(response: Response) {
  const text = await response.text();
  return [...text.matchAll(/^event: (.+)\ndata: (.+)$/gm)].map((m) => ({
    event: m[1],
    data: JSON.parse(m[2]!) as Record<string, unknown>,
  }));
}

async function propose(intent = "add billing", owner?: string) {
  const response = owner
    ? await tenantPropose(
        request({ intent }),
        params({ ownerId: owner, projectId: PROJECT }),
      )
    : await proposeRoute(request({ intent }), params({ projectId: PROJECT }));
  if (!response.headers.get("content-type")?.includes("event-stream")) {
    return { status: response.status, changeId: "", events: [] };
  }
  const all = await events(response);
  const proposal = all.find((e) => e.event === "proposal");
  return {
    status: response.status,
    changeId: (proposal?.data.changeId ?? "") as string,
    events: all,
  };
}

async function decide(
  changeId: string,
  action: string,
  owner?: string,
  body?: unknown,
) {
  const response = owner
    ? await tenantDecide(
        request(body),
        params({ ownerId: owner, projectId: PROJECT, changeId, action }),
      )
    : await decideRoute(
        request(body),
        params({ projectId: PROJECT, changeId, action }),
      );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

/** The status and code of a refused decision. */
async function refusal(changeId: string, action: string, owner?: string) {
  const { status, body } = await decide(changeId, action, owner);
  return [status, body.error];
}
const PROJECT_CHANGED = [409, "project_changed"];
const CHANGE_CLOSED = [409, "change_closed"];

const used = (user: string) =>
  getQuotaStore().peek(userSubject(user), "chat").used;

describe.each(BACKENDS)("architecture changes (%s)", (kind) => {
  let backend: Backend;

  beforeAll(async () => {
    backend = await openBackend(kind);
  });
  afterAll(async () => {
    await backend.close();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const projects = (owner: string) => backend.store.projectsFor(owner);

  async function stored(owner: string, id = PROJECT) {
    const found = await projects(owner).getProjectWithRev(id);
    assert.ok(found.success && found.value);
    return found.value;
  }

  /** A signed-in user with one project of their own, and the feature on. */
  async function setup(extra: Record<string, unknown> = {}) {
    vi.stubEnv("ARCHITECTURE_CHANGES", "on");
    state.store = backend.store;
    state.user = newUser();
    state.answer = ANSWER;
    state.calls = 0;
    state.hang = false;
    const created = await projects(state.user).createProjectRecord(
      project(PROJECT, extra),
      state.user,
    );
    assert.ok(created.success);
    return state.user;
  }

  it("accept changes this project and no other row", async () => {
    const user = await setup();
    await projects(user).createProjectRecord(project(OTHER_PROJECT), user);
    const other = await stored(user, OTHER_PROJECT);
    const hash = () =>
      createHash("sha256").update(readFileSync(SERVER_MANIFEST)).digest("hex");
    const manifest = hash();

    const { changeId, events: seen } = await propose();
    assert.deepEqual(
      seen.map((e) => e.event),
      ["started", "proposal"],
    );
    assert.equal((await stored(user)).rev, 1);

    const accepted = await decide(changeId, "accept");
    assert.equal(accepted.status, 200);
    const after = await stored(user);
    assert.equal(after.rev, 2);
    const spec = after.project.formState as unknown as ProjectSpec;
    assert.deepEqual(
      spec.boundedContexts.map((c) => c.name),
      ["orders", "billing"],
    );
    // The form and the manifest agree.
    assert.equal(
      after.project.manifestYaml,
      JSON.stringify(wizardToManifest(spec as never)),
    );
    assert.deepEqual(await stored(user, OTHER_PROJECT), other);
    // The server's own manifest file is untouched.
    assert.equal(hash(), manifest);
    assert.equal(used(user), 1);
    const [exported] =
      await backend.store.architectureChanges.listForUser(user);
    assert.equal(exported!.request, "add billing");
    assert.ok(exported!.commands && exported!.beforeProject);
  });

  const exportBundle = async () => {
    const response = await exportAccount(
      new NextRequest("http://localhost/api/account/export"),
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  };
  const rows = () =>
    backend.db.all("SELECT * FROM architecture_changes ORDER BY id");

  it("with the setting off the export has no changes key and writes nothing", async () => {
    await setup();
    await propose();
    vi.stubEnv("ARCHITECTURE_CHANGES", "");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const before = await rows();
    const list = vi.spyOn(backend.store.architectureChanges, "listForUser");
    const { status, body } = await exportBundle();
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body), [
      "schemaVersion",
      "exportedAt",
      "ownerId",
      "scope",
      "projects",
      "runs",
      "documents",
      "byokKeys",
      "entitlement",
    ]);
    assert.equal(list.mock.calls.length, 0);
    assert.deepEqual(await rows(), before);
    list.mockRestore();
  });

  it("with the setting on the export lists changes, writes nothing and handles a failed read", async () => {
    await setup();
    const open = (await propose()).changeId;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    const before = await rows();
    const listed = await exportBundle();
    const [change] = listed.body.architectureChanges as Array<
      Record<string, unknown>
    >;
    assert.equal(change!.id, open);
    assert.equal(change!.status, "expired");
    assert.deepEqual(await rows(), before);

    state.store = {
      ...backend.store,
      architectureChanges: {
        listForUser: () => Promise.reject(new Error("detail")),
      },
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await exportBundle();
    quiet.mockRestore();
    assert.equal(failed.status, 500);
    assert.equal(
      failed.body.message,
      "Unable to load architecture changes for export",
    );
  });

  it("a project that changed since gives 409 and stays as it is", async () => {
    const user = await setup();
    const { changeId } = await propose();
    await projects(user).putProject({ ...project(), name: "renamed" });
    const before = await stored(user);
    assert.deepEqual(await refusal(changeId, "accept"), PROJECT_CHANGED);
    assert.deepEqual(await stored(user), before);
  });

  it("two accepts at the same time apply once", async () => {
    const user = await setup();
    const { changeId } = await propose();
    const results = await Promise.all([
      decide(changeId, "accept"),
      decide(changeId, "accept"),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(
      results.find((r) => r.status === 409)!.body.error,
      "change_closed",
    );
    assert.equal((await stored(user)).rev, 2);
  });

  it("an expired, rejected, replaced or accepted proposal cannot be accepted", async () => {
    await setup();
    const rejected = (await propose()).changeId;
    assert.equal((await decide(rejected, "reject")).status, 200);
    assert.deepEqual(await refusal(rejected, "accept"), CHANGE_CLOSED);
    assert.deepEqual(await refusal(rejected, "reject"), CHANGE_CLOSED);
    assert.deepEqual(await refusal(rejected, "undo"), CHANGE_CLOSED);

    const replaced = (await propose()).changeId;
    const expired = (await propose()).changeId;
    assert.deepEqual(await refusal(replaced, "accept"), CHANGE_CLOSED);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    assert.deepEqual(await refusal(expired, "accept"), CHANGE_CLOSED);
    vi.useRealTimers();

    const accepted = (await propose()).changeId;
    assert.equal((await decide(accepted, "accept")).status, 200);
    assert.deepEqual(await refusal(accepted, "accept"), CHANGE_CLOSED);
  });

  it("undo restores the exact earlier project; after another edit or a day it is refused", async () => {
    const user = await setup();
    const earlier = (await stored(user)).project;
    const first = (await propose()).changeId;
    await decide(first, "accept");
    assert.equal((await decide(first, "undo")).status, 200);
    const restored = (await stored(user)).project;
    assert.deepEqual(restored, { ...earlier, updatedAt: restored.updatedAt });
    assert.deepEqual(await refusal(first, "undo"), CHANGE_CLOSED);

    const second = (await propose()).changeId;
    await decide(second, "accept");
    await projects(user).putProject({ ...restored, name: "renamed" });
    assert.deepEqual(await refusal(second, "undo"), PROJECT_CHANGED);

    const third = (await propose()).changeId;
    await decide(third, "accept");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    assert.deepEqual(await refusal(third, "undo"), CHANGE_CLOSED);
    const [row] = await backend.db.all<{ before_payload: unknown }>(
      "SELECT before_payload FROM architecture_changes WHERE id = ?",
      [third],
    );
    assert.equal(row!.before_payload, null);
  });

  it("a restart between propose and accept loses nothing", async () => {
    await setup();
    const { changeId } = await propose();
    state.store = createPlatformStoreOn(backend.db);
    assert.equal((await decide(changeId, "accept")).status, 200);
  });

  it("another user, a read-only share, a former member and another organisation are refused", async () => {
    const owner = await setup();
    const { changeId } = await propose();
    const [reader, writer, stranger] = [newUser(), newUser(), newUser()];
    for (const [who, role] of [
      [reader, "read"],
      [writer, "write"],
    ] as const) {
      await backend.store.shares.grant({
        ownerId: owner,
        projectId: PROJECT,
        granteeType: "user",
        granteeId: who,
        role,
        grantedBy: owner,
      });
    }

    const org = `org-${newUser()}`;
    const member = newUser();
    await backend.store.orgs.createOrgWithOwner(
      { id: org, slug: org, name: org, createdBy: newUser() },
      { actorId: owner },
    );
    await backend.store.orgs.addMember(org, member, "member");
    await projects(org).createProjectRecord(project(), member);
    state.user = member;
    const open = (await propose("add billing", org)).changeId;
    assert.ok(open);
    await backend.store.orgs.removeMember(org, member);
    // A member who leaves takes their open proposals with them.
    assert.equal(
      await backend.store.architectureChanges.find({
        ownerId: org,
        projectId: PROJECT,
        changeId: open,
      }),
      null,
    );

    const calls = state.calls;
    const refused = {
      error: "forbidden",
      message: "You do not have access to this project",
      statusCode: 403,
    };
    for (const [who, tenant] of [
      [stranger, owner],
      [reader, owner],
      [member, org],
      [owner, org],
    ] as const) {
      state.user = who;
      const counted = used(who);
      assert.deepEqual(
        (await decide(changeId, "accept", tenant)).body,
        refused,
      );
      assert.equal((await propose("add billing", tenant)).status, 403);
      assert.equal(used(who), counted);
    }
    assert.equal(state.calls, calls);

    // A write share may propose, but not decide another person's proposal.
    state.user = writer;
    assert.equal((await decide(changeId, "accept", owner)).status, 404);
    assert.equal((await decide(changeId, "reject", owner)).status, 404);
    assert.ok((await propose("add billing", owner)).changeId);
    // The export of someone else's project carries no project content.
    const [theirs] =
      await backend.store.architectureChanges.listForUser(writer);
    assert.equal(theirs!.request, "add billing");
    assert.equal("commands" in theirs!, false);
  });

  it("with the setting off all routes give 404 and no model call", async () => {
    await setup();
    vi.stubEnv("ARCHITECTURE_CHANGES", "");
    assert.equal((await propose()).status, 404);
    for (const action of ["accept", "reject", "undo"]) {
      assert.equal((await decide("x", action)).status, 404);
    }
    assert.equal(state.calls, 0);
  });

  it("a refused request does not use the daily limit", async () => {
    const user = await setup({ manifestSource: "imported" });
    assert.equal((await propose()).status, 409);
    await projects(user).putProject(project());
    assert.equal((await propose("")).status, 400);
    assert.equal(
      (await decide("x", "accept", undefined, { commands: [] })).status,
      400,
    );
    await projects(user).putProject({ ...project(), mode: "brownfield" });
    assert.equal((await propose()).status, 409);
    await projects(user).putProject(project());
    assert.equal(used(user), 0);
    assert.equal(state.calls, 0);

    // Room for one call only: the model is not asked and nothing is counted.
    vi.stubEnv("QUOTA_USER_CHAT", "1");
    assert.equal((await propose()).status, 429);
    assert.equal(used(user), 0);
  });

  it("each model call counts, and an unused one is returned", async () => {
    const user = await setup();
    state.answer = "not json";
    const repaired = await propose();
    assert.equal(repaired.events.at(-1)!.data.code, "invalid_answer");
    assert.equal(used(user), 2);

    state.answer = JSON.stringify({ question: "Which one?" });
    assert.equal((await propose()).events.at(-1)!.event, "question");
    assert.equal(used(user), 3);

    // A stored project the model step cannot read makes no call.
    await projects(user).putProject({
      ...project(),
      formState: { boundedContexts: "x" },
    });
    assert.equal((await propose()).events.at(-1)!.data.code, "invalid_project");
    assert.equal(used(user), 3);
  });

  it("the overall time limit ends a proposal and cancels the model call", async () => {
    const user = await setup();
    state.hang = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const response = await proposeRoute(
      request({ intent: "add billing" }),
      params({ projectId: PROJECT }),
    );
    const read = events(response);
    await vi.waitFor(() => assert.equal(state.calls, 1));
    // The model step has its own shorter limit for each call, so the overall
    // one is what ends a call that does not heed it.
    await vi.advanceTimersByTimeAsync(PROPOSAL_TIME_LIMIT_MS);
    assert.deepEqual((await read).at(-1), {
      event: "failed",
      data: { code: "timed_out" },
    });
    assert.equal(state.signal!.aborted, true);
    assert.equal(used(user), 1);
  });

  it("a closed connection cancels the model call", async () => {
    await setup();
    state.hang = true;
    const response = await proposeRoute(
      request({ intent: "add billing" }),
      params({ projectId: PROJECT }),
    );
    await vi.waitFor(() => assert.equal(state.calls, 1));
    await response.body!.cancel();
    assert.equal(state.signal!.aborted, true);
  });
});
