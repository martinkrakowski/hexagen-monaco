/**
 * Drives the REAL composition root in a browser that still holds projects and
 * an editor workspace of an earlier version. Only fetch and IndexedDB are
 * replaced; the server is a small in-memory one.
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const idb = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock("idb-keyval", async (importOriginal) => ({
  ...(await importOriginal<typeof import("idb-keyval")>()),
  get: vi.fn(async (key: string) => idb.store.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    idb.store.set(key, value);
  }),
  del: vi.fn(async (key: string) => {
    idb.store.delete(key);
  }),
  keys: vi.fn(async () => [...idb.store.keys()]),
  update: vi.fn(async (key: string, updater: (val: unknown) => unknown) => {
    idb.store.set(key, updater(idb.store.get(key)));
  }),
}));

const BOTH = "11111111-1111-4111-8111-111111111111";
const LOCAL = "22222222-2222-4222-8222-222222222222";
const SERVER = "33333333-3333-4333-8333-333333333333";
const ORG = "44444444-4444-4444-8444-444444444444";
const PROJECTS_KEY = "hexagen-saved-projects";
const WORKSPACE_KEY = `hexagen-editor-workspace-${LOCAL}`;

const project = (id: string, name: string, schemaVersion: number) => ({
  id,
  name,
  schemaVersion,
  createdAt: 1,
  updatedAt: 1,
  formState: { systemName: name },
  manifestYaml: "",
});
const oldProjects = JSON.stringify([
  project(BOTH, "old name", 1),
  project(LOCAL, "local only", 1),
]);
const workspace = {
  schemaVersion: 1,
  sessionId: LOCAL,
  updatedAt: 1,
  selectedFileId: null,
  files: {},
};

/** Who is signed in; null answers every request with 401. */
let user: string | null;
let projects: Map<string, ReturnType<typeof project>>;
let workspaces: Map<string, unknown>;
let writes: string[];
/** Answers writes to a path with a 503. */
let broken: string | null;

const answer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ETag: '"rev:1"' } });

async function fakeFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const { pathname } = new URL(String(input), "http://localhost");
  const method = init?.method ?? "GET";
  if (method !== "GET") writes.push(`${method} ${pathname}`);
  if (user === null) return answer({}, 401);
  if (method !== "GET" && broken !== null && pathname.includes(broken)) {
    return answer({}, 503);
  }
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (pathname === "/api/projects" && method === "GET") {
    const list = [...projects.values()];
    return answer({ projects: list, initialized: true, ownerId: user });
  }
  const own = ["/api/projects", `/api/tenants/${user}/projects`];
  if (own.includes(pathname) && method === "POST") {
    if (projects.has(body.id)) return answer({}, 409);
    projects.set(body.id, body);
    return answer(body, 201);
  }
  const documents = `/api/tenants/${user}/documents/workspace/`;
  if (pathname.startsWith(documents) && method === "PUT") {
    const id = pathname.slice(documents.length);
    const createOnly = new Headers(init?.headers).get("If-None-Match") === "*";
    if (!createOnly || workspaces.has(id)) return answer({}, 412);
    workspaces.set(id, body.payload);
    return answer({}, 201);
  }
  // Another user's tenant.
  return answer({}, pathname.startsWith("/api/tenants/") ? 403 : 404);
}

async function start() {
  vi.resetModules();
  const wire = await import("./wire.client");
  await wire.getMigrationReady();
  return wire;
}

/** Start the app and return the offer, which the test expects to exist. */
async function offered() {
  const copier = (await start()).getCopyBrowserProjects();
  const offer = await copier.findOffer();
  if (offer === null) throw new Error("nothing offered");
  return { copier, offer };
}

const expectBrowserUnchanged = () => {
  expect(localStorage.getItem(PROJECTS_KEY)).toBe(oldProjects);
  expect(localStorage.getItem(WORKSPACE_KEY)).toBe(JSON.stringify(workspace));
};

// The first import transforms the whole client graph, which is slow on CI.
beforeAll(async () => {
  await import("./wire.client");
}, 60_000);

beforeEach(() => {
  idb.store.clear();
  localStorage.clear();
  user = "alice";
  broken = null;
  writes = [];
  workspaces = new Map();
  projects = new Map([
    [BOTH, project(BOTH, "new name", 4)],
    [SERVER, project(SERVER, "server only", 3)],
  ]);
  localStorage.setItem(PROJECTS_KEY, oldProjects);
  localStorage.setItem(WORKSPACE_KEY, JSON.stringify(workspace));
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("wire.client — start-up with projects of an earlier version", () => {
  it("sends nothing to the server and leaves the browser data in place", async () => {
    const { getSavedProjectsPersistence } = await start();
    expect([...idb.store.keys()]).toEqual([]);

    const loaded = await getSavedProjectsPersistence().loadProjects();
    expect(loaded.success && loaded.value.map((p) => p.name)).toEqual([
      "new name",
      "server only",
    ]);
    expect(writes).toEqual([]);
    expectBrowserUnchanged();
  });
});

describe("copying projects of an earlier version to the account", () => {
  it("offers only what the account does not have, and writes nothing yet", async () => {
    const { offer } = await offered();

    expect(offer.ownerId).toBe("alice");
    expect(offer.projects.map((p) => p.name)).toEqual(["local only"]);
    expect(writes).toEqual([]);
  });

  it("adds the project and its workspace, and changes nothing else", async () => {
    const before = [projects.get(BOTH), projects.get(SERVER)];
    const { copier, offer } = await offered();

    expect(await copier.copy(offer)).toEqual([]);

    expect(writes).toEqual([
      "POST /api/tenants/alice/projects",
      `PUT /api/tenants/alice/documents/workspace/${LOCAL}`,
    ]);
    expect(projects.get(LOCAL)?.name).toBe("local only");
    expect(workspaces.get(LOCAL)).toEqual(workspace);
    expect([projects.get(BOTH), projects.get(SERVER)]).toEqual(before);
    expectBrowserUnchanged();
  });

  it("keeps a project and a workspace created on the server meanwhile", async () => {
    const { copier, offer } = await offered();
    const newer = project(LOCAL, "made elsewhere", 4);
    projects.set(LOCAL, newer);
    workspaces.set(LOCAL, "made elsewhere");

    expect(await copier.copy(offer)).toEqual([]);

    expect(projects.get(LOCAL)).toBe(newer);
    expect(workspaces.get(LOCAL)).toBe("made elsewhere");
  });

  it("asks nobody again after a copy, even when the project is deleted", async () => {
    const { copier, offer } = await offered();
    await copier.copy(offer);
    projects.delete(LOCAL);

    for (const who of ["alice", "bob"]) {
      user = who;
      const again = (await start()).getCopyBrowserProjects();
      expect(await again.findOffer()).toBeNull();
    }
  });

  it("remembers a no for that account only", async () => {
    const { copier, offer } = await offered();
    copier.decline(offer);

    const again = (await start()).getCopyBrowserProjects();
    expect(await again.findOffer()).toBeNull();
    user = "bob";
    expect((await offered()).offer.ownerId).toBe("bob");
    expect(writes).toEqual([]);
    expectBrowserUnchanged();
  });

  it.each(["/projects", "/documents/"])(
    "offers again what could not be copied (%s)",
    async (path) => {
      broken = path;
      const { copier, offer } = await offered();
      const failed = await copier.copy(offer);
      expect(failed.map((p) => p.id)).toEqual([LOCAL]);

      broken = null;
      const second = await offered();
      expect(second.offer.projects.map((p) => p.id)).toEqual([LOCAL]);
      expect(await second.copier.copy(second.offer)).toEqual([]);
      expect(projects.has(LOCAL) && workspaces.has(LOCAL)).toBe(true);
    },
  );

  it("offers a project again when the page closes before its workspace is sent", async () => {
    const { copier, offer } = await offered();
    let workspaceAsked = () => {};
    const reached = new Promise<void>((resolve) => (workspaceAsked = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (!String(input).includes("/documents/")) {
          return fakeFetch(input, init);
        }
        workspaceAsked();
        return new Promise<Response>(() => {}); // the page is gone
      }),
    );
    void copier.copy(offer);
    await reached;
    expect(projects.has(LOCAL)).toBe(true);

    vi.stubGlobal("fetch", vi.fn(fakeFetch));
    const second = await offered();
    expect(second.offer.projects.map((p) => p.id)).toEqual([LOCAL]);
    expect(await second.copier.copy(second.offer)).toEqual([]);
    expect(workspaces.get(LOCAL)).toEqual(workspace);
  });

  it("copies nothing to another account that signed in after the question", async () => {
    const { copier, offer } = await offered();
    user = "bob";

    const failed = await copier.copy(offer);

    expect(failed.map((p) => p.id)).toEqual([LOCAL]);
    expect(projects.has(LOCAL)).toBe(false);
    expect(workspaces.size).toBe(0);
  });

  it("asks nothing when nobody is signed in", async () => {
    user = null;
    const copier = (await start()).getCopyBrowserProjects();
    expect(await copier.findOffer()).toBeNull();
  });

  it("copies to the user's own list when an organisation is active", async () => {
    localStorage.setItem("hexagen-active-tenant", ORG);
    const { copier, offer } = await offered();
    await copier.copy(offer);

    expect(projects.has(LOCAL)).toBe(true);
    expect(writes.filter((w) => w.includes(ORG))).toEqual([]);
  });

  it("sends no request when the browser holds no such projects", async () => {
    localStorage.removeItem(PROJECTS_KEY);
    const copier = (await start()).getCopyBrowserProjects();
    vi.mocked(fetch).mockClear();

    expect(await copier.findOffer()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
