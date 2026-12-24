import assert from "node:assert/strict";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import {
  composeAnswerIntent,
  INTENT_LIMIT,
  useArchitectureChange,
  type ArchitectureChangeProject,
} from "../useArchitectureChange";
import type { ChangeTarget } from "../../../app/lib/adapters/http-architecture-changes.adapter";

const signal = vi.hoisted(() => ({
  read: (): Promise<unknown> => Promise.resolve({}),
}));
vi.mock("../../../app/lib/manifest-generation/capability-cache", () => ({
  getCapabilities: () => signal.read(),
  onCapabilityCacheInvalidated: () => () => {},
}));

const UNDO_KEY = "hexagen:architecture-undo";
const P1: ChangeTarget = { projectId: "p1", tenantId: null };
const P2: ChangeTarget = { projectId: "p2", tenantId: null };

const json = (status: number, body: unknown, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });
const event = (name: string, data: unknown) =>
  new Response(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
const proposal = (extra: Record<string, unknown> = {}) =>
  event("proposal", {
    changeId: "c1",
    explanation: "Adds billing.",
    changes: [],
    removesManyContexts: false,
    expiresAt: Date.now() + 60_000,
    ...extra,
  });
const accepted = () =>
  json(200, { project: { id: "p1" } }, { ETag: '"rev:2"' });
const refused = (error: string, status = 409) => json(status, { error });

/** An answer that arrives when the test says so. */
function later<T = Response>() {
  let send!: (value: T) => void;
  const response = new Promise<T>((resolve) => (send = resolve));
  return { response, send };
}

/** Start an action and leave it waiting. */
async function start(action: () => Promise<void>) {
  let running!: Promise<void>;
  await act(async () => {
    running = action();
  });
  return (answer: () => void) =>
    act(async () => {
      answer();
      await running;
    });
}

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
const reply = (...responses: Array<Response | Promise<Response>>) => {
  for (const response of responses) {
    fetchMock.mockImplementationOnce(async () => response);
  }
};
const sent = () => fetchMock.mock.calls.map(([url]) => String(url));

function page(extra: Partial<ArchitectureChangeProject> = {}) {
  const writes = { apply: vi.fn(), release: vi.fn() };
  const props: ArchitectureChangeProject = {
    projectId: "p1",
    tenantId: null,
    onServer: true,
    canWrite: true,
    flush: vi.fn(async () => true),
    hold: vi.fn(async () => writes),
    ...extra,
  };
  return { props, writes };
}

async function mount(extra: Partial<ArchitectureChangeProject> = {}) {
  const { props, writes } = page(extra);
  const view = renderHook((p) => useArchitectureChange(p), {
    initialProps: props,
  });
  await waitFor(() => assert.equal(view.result.current.available, true));
  const hook = () => view.result.current;
  const change = (next: Partial<ArchitectureChangeProject>) =>
    act(() => view.rerender(Object.assign(props, next) && { ...props }));
  const edit = (target: ChangeTarget = P1) =>
    act(() => hook().noteEdit(target));
  return { ...view, hook, change, edit, props, writes };
}

/** A page on which a change has just been accepted. */
async function afterAccept() {
  const view = await proposed();
  reply(accepted());
  await act(() => view.hook().accept());
  view.writes.apply.mockClear();
  return view;
}

async function proposed(extra: Record<string, unknown> = {}) {
  const view = await mount();
  reply(proposal(extra));
  await act(() => view.hook().ask("add billing"));
  assert.equal(view.hook().state.status, "proposal");
  return view;
}

beforeEach(() => {
  signal.read = () => Promise.resolve({ architectureChanges: true });
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useArchitectureChange", () => {
  it.each([
    ["off", () => Promise.resolve({ architectureChanges: false })],
    ["missing", () => Promise.resolve({ canGenerate: true })],
    ["not readable", () => Promise.reject(new Error("down"))],
  ])("sends nothing while the server signal is %s", async (_, read) => {
    signal.read = read;
    window.sessionStorage.setItem(
      UNDO_KEY,
      JSON.stringify({
        '[null,"p1"]': { changeId: "c1", undoUntil: Date.now() + 60_000 },
      }),
    );
    const { props } = page();
    const { result } = renderHook(() => useArchitectureChange(props));
    await act(async () => {});
    await act(async () => {
      await result.current.ask("add billing");
      await result.current.accept();
      await result.current.reject();
      await result.current.undo();
    });
    assert.equal(result.current.available, false);
    assert.equal(fetchMock.mock.calls.length, 0);
    assert.equal(vi.mocked(props.hold).mock.calls.length, 0);
  });

  it.each([
    ["not_saved", { onServer: false }],
    ["forbidden", { canWrite: false }],
    ["save_failed", { flush: async () => false }],
  ])("refuses with %s before any request", async (code, extra) => {
    const { hook } = await mount(extra);
    await act(() => hook().ask("add billing"));
    assert.deepEqual(hook().state, { status: "failed", code, during: "ask" });
    assert.equal(fetchMock.mock.calls.length, 0);
  });

  it("saves before asking, and a proposal changes and stores nothing", async () => {
    const order: string[] = [];
    const view = await mount({
      flush: async () => (order.push("flush"), true),
    });
    fetchMock.mockImplementationOnce(async () => {
      order.push("request");
      return proposal();
    });
    await act(() => view.hook().ask("add billing"));
    assert.deepEqual(order, ["flush", "request"]);
    assert.equal(vi.mocked(view.props.hold).mock.calls.length, 0);
    assert.equal(window.sessionStorage.length, 0);
  });

  it.each([
    ["project", { projectId: "p2" }],
    ["organisation", { tenantId: "org1" }],
  ])("switching %s while it works drops the answer", async (_, next) => {
    const view = await mount();
    const slow = later();
    reply(slow.response);
    let asking!: Promise<void>;
    await act(async () => {
      asking = view.hook().ask("add billing");
    });
    assert.equal(view.hook().state.status, "working");
    await view.change(next);
    assert.equal(fetchMock.mock.calls[0]![1]!.signal!.aborted, true);
    await act(async () => {
      slow.send(proposal());
      await asking;
    });
    assert.equal(view.hook().state.status, "idle");
  });

  it("leaving the page stops the request", async () => {
    const view = await mount();
    reply(later().response);
    await act(async () => {
      void view.hook().ask("add billing");
    });
    view.unmount();
    assert.equal(fetchMock.mock.calls[0]![1]!.signal!.aborted, true);
  });

  it("sends the answer to a question as one request within the limit", async () => {
    const view = await mount();
    reply(event("question", { question: "Which one?" }), proposal());
    await act(() => view.hook().ask("a".repeat(INTENT_LIMIT)));
    assert.deepEqual(view.hook().state, {
      status: "question",
      question: "Which one?",
    });
    await act(() => view.hook().answer("the billing one"));
    const { intent } = JSON.parse(
      String(fetchMock.mock.calls[1]![1]!.body),
    ) as { intent: string };
    assert.equal(intent.length, INTENT_LIMIT);
    assert.ok(intent.startsWith("aaa"));
    assert.ok(intent.endsWith("\nthe billing one"));
    assert.equal(composeAnswerIntent("add", "billing"), "add\nbilling");
  });

  it("an edit while a proposal is open switches accept off", async () => {
    const view = await proposed();
    await view.edit();
    const state = view.hook().state;
    assert.ok(state.status === "proposal" && state.stale);
    await act(() => view.hook().accept());
    assert.equal(sent().length, 1);
    assert.equal(vi.mocked(view.props.hold).mock.calls.length, 0);
  });

  it("an edit while it works makes the proposal out of date", async () => {
    const view = await mount();
    const slow = later();
    reply(slow.response);
    let asking!: Promise<void>;
    await act(async () => {
      asking = view.hook().ask("add billing");
    });
    await view.edit();
    await act(async () => {
      slow.send(proposal());
      await asking;
    });
    const state = view.hook().state;
    assert.ok(state.status === "proposal" && state.stale);
  });

  it("an edit while saving stops for accept keeps the request back", async () => {
    const gate = later();
    const writes = { apply: vi.fn(), release: vi.fn() };
    const view = await proposed();
    await view.change({
      hold: async () => (await gate.response, writes),
    });
    let accepting!: Promise<void>;
    await act(async () => {
      accepting = view.hook().accept();
    });
    await view.edit();
    await act(async () => {
      gate.send(json(200, {}));
      await accepting;
    });
    assert.equal(sent().length, 1);
    assert.deepEqual(writes.release.mock.calls, [[{ uncertain: false }]]);
  });

  it("marks a proposal expired without asking the server", async () => {
    const view = await mount();
    vi.useFakeTimers();
    reply(proposal({ expiresAt: Date.now() + 1_000 }));
    await act(() => view.hook().ask("add billing"));
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    const state = view.hook().state;
    assert.ok(state.status === "proposal" && state.expired);
    await act(() => view.hook().accept());
    assert.equal(sent().length, 1);
  });

  it("needs a second yes when many contexts are removed", async () => {
    const view = await proposed({ removesManyContexts: true });
    await act(() => view.hook().accept());
    assert.equal(sent().length, 1);
    reply(accepted());
    await act(() => view.hook().accept({ confirmedRemovals: true }));
    assert.equal(view.hook().state.status, "accepted");
  });

  it("holds saving, accepts once, then shows the returned project", async () => {
    const view = await proposed();
    reply(accepted());
    await act(async () => {
      await Promise.all([view.hook().accept(), view.hook().accept()]);
    });
    assert.deepEqual(sent().slice(1), ["/api/projects/p1/changes/c1/accept"]);
    assert.equal(vi.mocked(view.props.hold).mock.calls.length, 1);
    assert.deepEqual(view.writes.apply.mock.calls, [
      [
        {
          project: { id: "p1" },
          rev: "rev:2",
          onScreen: true,
          edited: false,
        },
      ],
    ]);
    assert.equal(view.writes.release.mock.calls.length, 0);
    assert.equal(view.hook().state.status, "accepted");
    assert.equal(view.hook().lastAccepted!.changeId, "c1");
    const stored = window.sessionStorage.getItem(UNDO_KEY)!;
    assert.deepEqual(Object.keys(JSON.parse(stored)['[null,"p1"]']), [
      "changeId",
      "undoUntil",
    ]);
  });

  it.each([
    ["project_changed", refused("project_changed"), false],
    ["change_closed", refused("change_closed"), false],
    ["persistence", refused("persistence", 500), true],
  ])("after %s nothing is applied", async (code, response, uncertain) => {
    const view = await proposed();
    reply(response);
    await act(() => view.hook().accept());
    assert.deepEqual(view.hook().state, {
      status: "failed",
      code,
      during: "accept",
    });
    assert.equal(view.writes.apply.mock.calls.length, 0);
    assert.deepEqual(view.writes.release.mock.calls, [[{ uncertain }]]);
    assert.equal(window.sessionStorage.length, 0);
  });

  it("keeps the proposal after too many requests", async () => {
    const view = await proposed();
    reply(refused("rate_limited", 429));
    await act(() => view.hook().accept());
    const state = view.hook().state;
    assert.ok(state.status === "proposal" && state.problem === "rate_limited");
  });

  it("a late accept answer updates only the earlier project's record", async () => {
    const view = await proposed();
    const slow = later();
    reply(slow.response);
    let accepting!: Promise<void>;
    await act(async () => {
      accepting = view.hook().accept();
    });
    await view.change({ projectId: "p2" });
    await act(async () => {
      slow.send(accepted());
      await accepting;
    });
    assert.equal(view.writes.apply.mock.calls[0]![0].onScreen, false);
    assert.equal(view.hook().state.status, "idle");
    assert.equal(view.hook().lastAccepted, null);
    await view.change({ projectId: "p1" });
    assert.equal(view.hook().lastAccepted!.changeId, "c1");
  });

  it("rejecting changes nothing, and nothing else is sent meanwhile", async () => {
    const view = await proposed();
    reply(json(200, { status: "rejected" }));
    await act(async () => {
      await Promise.all([view.hook().reject(), view.hook().accept()]);
    });
    assert.equal(sent().length, 2);
    assert.equal(sent()[1], "/api/projects/p1/changes/c1/reject");
    assert.equal(view.hook().state.status, "idle");
    assert.equal(vi.mocked(view.props.hold).mock.calls.length, 0);
  });

  it("offers undo again after a reload, and undo applies the earlier project", async () => {
    const first = await proposed();
    reply(accepted());
    await act(() => first.hook().accept());
    first.unmount();

    const view = await mount();
    assert.equal(view.hook().lastAccepted!.changeId, "c1");
    reply(accepted());
    await act(() => view.hook().undo());
    assert.equal(sent().at(-1), "/api/projects/p1/changes/c1/undo");
    assert.equal(view.writes.apply.mock.calls.length, 1);
    assert.equal(view.hook().lastAccepted, null);
    assert.equal(window.sessionStorage.getItem(UNDO_KEY), "{}");
  });

  it("stops offering undo once the project was edited", async () => {
    const view = await proposed();
    reply(accepted(), refused("project_changed"));
    await act(() => view.hook().accept());
    await act(() => view.hook().undo());
    assert.equal(view.hook().lastAccepted!.canUndo, false);
    assert.equal(view.hook().lastAccepted!.problem, "project_changed");
    assert.deepEqual(view.writes.release.mock.calls, [[{ uncertain: false }]]);
    await act(() => view.hook().undo());
    assert.equal(sent().length, 3);
  });
});

describe("useArchitectureChange: undo and local edits", () => {
  it("saves pending edits before it holds writes and asks for undo", async () => {
    const order: string[] = [];
    const view = await afterAccept();
    await view.change({
      flush: async () => (order.push("flush"), true),
      hold: async () => (order.push("hold"), view.writes),
    });
    fetchMock.mockImplementationOnce(async () => {
      order.push("request");
      return refused("project_changed");
    });
    await act(() => view.hook().undo());
    assert.deepEqual(order, ["flush", "hold", "request"]);
  });

  it("does not undo when the pending edits could not be saved", async () => {
    const view = await afterAccept();
    await view.change({ flush: async () => false });
    await act(() => view.hook().undo());
    assert.equal(sent().length, 2);
    assert.equal(view.hook().lastAccepted!.problem, "save_failed");
    assert.equal(view.hook().lastAccepted!.canUndo, true);
  });

  it("refuses undo when an edit arrives while it saves", async () => {
    const view = await afterAccept();
    const saving = later<boolean>();
    await view.change({ flush: () => saving.response });
    const finish = await start(() => view.hook().undo());
    await view.edit();
    await finish(() => saving.send(true));
    assert.equal(sent().length, 2);
    assert.equal(view.hook().lastAccepted!.problem, "project_changed");
    assert.equal(view.hook().lastAccepted!.canUndo, false);
  });

  it.each([
    ["accept", proposed],
    ["undo", afterAccept],
  ] as const)(
    "tells the page of an edit made while %s was on its way",
    async (action, begin) => {
      const view = await begin();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      await view.edit();
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, true);
      assert.equal(view.writes.apply.mock.calls[0]![0].onScreen, true);
    },
  );

  it.each([
    ["accept", proposed],
    ["undo", afterAccept],
  ] as const)(
    "does not count leaving and returning during %s as an edit",
    async (action, begin) => {
      const view = await begin();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      await view.change({ projectId: "p2" });
      await view.edit(P2);
      await view.change({ projectId: "p1" });
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, false);
      assert.equal(view.writes.apply.mock.calls[0]![0].onScreen, true);
    },
  );

  const decisions = [
    ["accept", proposed],
    ["undo", afterAccept],
  ] as const;

  it.each(decisions)(
    "counts an edit noted in one batch before the switch during %s",
    async (action, begin) => {
      const view = await begin();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      act(() => {
        view.hook().noteEdit(P1);
        view.rerender({ ...view.props, projectId: "p2" });
      });
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].onScreen, false);
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, true);
    },
  );

  it.each(decisions)(
    "counts an edit noted in one batch after the switch during %s",
    async (action, begin) => {
      const view = await begin();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      act(() => {
        view.rerender({ ...view.props, projectId: "p2" });
        view.hook().noteEdit(P1);
      });
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].onScreen, false);
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, true);
    },
  );

  it.each(decisions)(
    "counts an edit noted after the switch has rendered during %s",
    async (action, begin) => {
      const view = await begin();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      await view.change({ projectId: "p2" });
      await view.edit(P1);
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, true);
    },
  );

  it.each(decisions)(
    "does not count an edit of the next project during %s",
    async (action, begin) => {
      const view = await begin();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      await view.change({ projectId: "p2" });
      await view.edit(P2);
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, false);
    },
  );

  it.each([
    ["an organisation", null, "org1"],
    ["a personal", "org1", null],
  ])(
    "an edit of %s project with the same id is counted apart",
    async (_, shownTenant, editedTenant) => {
      const view = await mount({ tenantId: shownTenant });
      reply(proposal());
      await act(() => view.hook().ask("add billing"));
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook().accept());
      await view.edit({ projectId: "p1", tenantId: editedTenant });
      await finish(() => slow.send(accepted()));
      assert.equal(view.writes.apply.mock.calls[0]![0].edited, false);
    },
  );

  it("an edit of another project leaves an open proposal current", async () => {
    const view = await proposed();
    await view.edit(P2);
    const state = view.hook().state;
    assert.ok(state.status === "proposal" && !state.stale);
  });

  it("an accept in the same batch as a noted edit sends nothing", async () => {
    const view = await proposed();
    await act(async () => {
      view.hook().noteEdit(P1);
      await view.hook().accept();
    });
    assert.equal(sent().length, 1);
    assert.equal(vi.mocked(view.props.hold).mock.calls.length, 0);
  });

  it("keeps the identity of noteEdit across renders", async () => {
    const view = await mount();
    const { noteEdit } = view.hook();
    reply(proposal());
    await act(() => view.hook().ask("add billing"));
    await view.change({ projectId: "p2" });
    assert.equal(view.hook().noteEdit, noteEdit);
  });

  it("marks a proposal out of date for an edit made while saving before the request", async () => {
    const saving = later<boolean>();
    const view = await mount({ flush: () => saving.response });
    reply(proposal());
    const finish = await start(() => view.hook().ask("add billing"));
    await view.edit();
    await finish(() => saving.send(true));
    const state = view.hook().state;
    assert.ok(state.status === "proposal" && state.stale);
  });
});

describe("useArchitectureChange: switching project", () => {
  const other = { projectId: "p2" };
  const untouched = (view: Awaited<ReturnType<typeof mount>>) => {
    assert.deepEqual(view.hook().state, { status: "idle" });
    assert.equal(view.hook().lastAccepted, null);
  };

  it("while saving before a request sends none", async () => {
    const saving = later<boolean>();
    const view = await mount({ flush: () => saving.response });
    const finish = await start(() => view.hook().ask("add billing"));
    await view.change(other);
    await finish(() => saving.send(true));
    assert.equal(sent().length, 0);
    untouched(view);
  });

  it.each(["writes", null])(
    "while holding for accept sends nothing (%s)",
    async (held) => {
      const view = await proposed();
      const holding = later<typeof view.writes | null>();
      await view.change({ hold: () => holding.response });
      const finish = await start(() => view.hook().accept());
      await view.change(other);
      await finish(() => holding.send(held ? view.writes : null));
      assert.equal(sent().length, 1);
      assert.equal(view.writes.release.mock.calls.length, held ? 1 : 0);
      untouched(view);
    },
  );

  it.each(["accept", "reject"] as const)(
    "keeps a late refusal of %s off the next project",
    async (action) => {
      const view = await proposed();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook()[action]());
      await view.change(other);
      await finish(() => slow.send(refused("rate_limited", 429)));
      untouched(view);
    },
  );

  it("while saving before undo holds nothing and sends nothing", async () => {
    const view = await afterAccept();
    const saving = later<boolean>();
    const hold = vi.fn(async () => view.writes);
    await view.change({ flush: () => saving.response, hold });
    const finish = await start(() => view.hook().undo());
    await view.change(other);
    await finish(() => saving.send(true));
    assert.equal(hold.mock.calls.length, 0);
    assert.equal(sent().length, 2);
    untouched(view);
  });

  it.each(["writes", null])(
    "while holding for undo sends nothing (%s)",
    async (held) => {
      const view = await afterAccept();
      const holding = later<typeof view.writes | null>();
      await view.change({ hold: () => holding.response });
      const finish = await start(() => view.hook().undo());
      await view.change(other);
      await finish(() => holding.send(held ? view.writes : null));
      assert.equal(sent().length, 2);
      assert.equal(view.writes.release.mock.calls.length, held ? 1 : 0);
      untouched(view);
    },
  );

  it.each(["project_changed", "persistence"])(
    "keeps a late %s answer to undo off the next project",
    async (code) => {
      const view = await afterAccept();
      const slow = later();
      reply(slow.response);
      const finish = await start(() => view.hook().undo());
      await view.change(other);
      await finish(() => slow.send(refused(code)));
      untouched(view);
    },
  );

  it("a late undo answer leaves the next project's proposal open", async () => {
    const view = await afterAccept();
    const slow = later();
    reply(slow.response, proposal({ changeId: "c2" }));
    const finish = await start(() => view.hook().undo());
    await view.change(other);
    await act(() => view.hook().ask("add shipping"));
    await finish(() => slow.send(accepted()));
    assert.equal(view.writes.apply.mock.calls[0]![0].onScreen, false);
    assert.equal(view.hook().state.status, "proposal");
  });
});

describe("useArchitectureChange: a decision that may be tried again", () => {
  const cases = (["accept", "reject"] as const).flatMap((action) =>
    (
      [
        [429, "rate_limited"],
        [401, "signed_out"],
      ] as const
    ).map(([status, code]) => [action, status, code] as const),
  );
  const decide = async (
    action: "accept" | "reject",
    status: number,
    code: string,
    edit: boolean,
  ) => {
    const view = await proposed();
    const slow = later();
    reply(slow.response);
    const finish = await start(() => view.hook()[action]());
    if (edit) await view.edit();
    await finish(() => slow.send(refused(code, status)));
    return view;
  };
  const open = (view: Awaited<ReturnType<typeof mount>>) => {
    const { state } = view.hook();
    assert.ok(state.status === "proposal");
    return state;
  };

  it.each(cases)(
    "after %s answers %i (%s), an edit on the way leaves it out of date and accept sends nothing",
    async (action, status, code) => {
      const view = await decide(action, status, code, true);
      assert.equal(open(view).problem, code);
      assert.equal(open(view).stale, true);
      assert.equal(open(view).rejecting, false);
      await act(() => view.hook().accept());
      assert.equal(sent().length, 2);
    },
  );

  it.each(cases)(
    "after %s answers %i (%s) without an edit, the proposal stays current",
    async (action, status, code) => {
      const view = await decide(action, status, code, false);
      assert.equal(open(view).problem, code);
      assert.equal(open(view).stale, false);
    },
  );

  it("an earlier edit keeps a rejected-again proposal out of date", async () => {
    const view = await proposed();
    await view.edit();
    reply(refused("rate_limited", 429));
    await act(() => view.hook().reject());
    assert.equal(open(view).stale, true);
  });
});

describe("useArchitectureChange: a restored proposal after another project asked", () => {
  /** p1's decision is refused after p2 was edited once and asked for a change. */
  const restored = async (action: "accept" | "reject") => {
    const view = await proposed();
    const slow = later();
    reply(slow.response, proposal({ changeId: "c2" }));
    const finish = await start(() => view.hook()[action]());
    await view.change({ projectId: "p2" });
    await view.edit(P2);
    await act(() => view.hook().ask("add shipping"));
    await view.change({ projectId: "p1" });
    await finish(() => slow.send(refused("rate_limited", 429)));
    const { state } = view.hook();
    assert.ok(state.status === "proposal" && !state.stale);
    assert.equal(state.proposal.changeId, "c1");
    return view;
  };

  it.each(["accept", "reject"] as const)(
    "sends an accept of the unedited proposal after a refused %s",
    async (action) => {
      const view = await restored(action);
      reply(accepted());
      await act(() => view.hook().accept());
      assert.equal(sent().at(-1), "/api/projects/p1/changes/c1/accept");
      assert.equal(view.hook().state.status, "accepted");
    },
  );

  it.each(["accept", "reject"] as const)(
    "keeps the accept back for an edit made while holding, after a refused %s",
    async (action) => {
      const view = await restored(action);
      const holding = later<typeof view.writes>();
      await view.change({ hold: () => holding.response });
      const before = sent().length;
      const finish = await start(() => view.hook().accept());
      await view.edit();
      await finish(() => holding.send(view.writes));
      assert.equal(sent().length, before);
      const { state } = view.hook();
      assert.ok(state.status === "proposal" && state.stale);
    },
  );
});
