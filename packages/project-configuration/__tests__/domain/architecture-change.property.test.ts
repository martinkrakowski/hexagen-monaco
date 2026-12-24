import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  applyCommands,
  createBoundedContext,
  type ArchitectureCommand,
} from "../../src/domain/architecture-change";
import { ProjectSpecSchema, type ProjectSpec } from "../../src/schema";

/** Mulberry32: a small seeded generator, so a failing seed can be replayed. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, pick: <T>(list: readonly T[]) => list[int(list.length)] };
}

type Random = ReturnType<typeof random>;

function project(r: Random): ProjectSpec {
  const boundedContexts = Array.from({ length: r.int(5) }, (_, i) => ({
    ...createBoundedContext(`c${i}`, {
      uiFramework: r.pick(["", "Next.js", "Remix"] as const),
    }),
    name: `ctx-${i}`,
    description: `about ${i}`,
    coreDomainEntities: r.pick([[], ["Order"]]),
    // A field no command can name.
    emailService: `mail-${r.int(100)}`,
  }));
  const peerMappings = boundedContexts.slice(1).map((c, i) => ({
    consumerContext: c.id,
    providerContext: boundedContexts[r.int(i + 1)].id,
    integrationPattern: "open-host" as const,
    communicationBoundary: "in-process" as const,
  }));
  return {
    ...ProjectSpecSchema.parse({}),
    boundedContexts,
    peerMappings,
    addOnsAnswers: { queue: { name: `q-${r.int(100)}` } },
    manifestSource: "wizard",
  };
}

/** Valid and invalid commands alike, over a small pool of names. */
function commands(r: Random): ArchitectureCommand[] {
  const name = () => r.pick(["ctx-0", "ctx-1", "ctx-2", "new-a", "Bad Name"]);
  const kind = () =>
    r.pick(["entity", "value_object", "domain_event"] as const);
  const item = () => r.pick(["Order", "Line"]);
  const port = () => r.pick(["cli-command", "document-db"] as const);
  const one = (): ArchitectureCommand =>
    r.pick<() => ArchitectureCommand>([
      () => ({ type: "add_context", name: name() }),
      () => ({ type: "rename_context", context: name(), to: name() }),
      () => ({ type: "describe_context", context: name(), description: "d" }),
      () => ({ type: "remove_context", context: name() }),
      () => ({ type: "add_item", context: name(), kind: kind(), name: item() }),
      () => ({
        type: "remove_item",
        context: name(),
        kind: kind(),
        name: item(),
      }),
      () => ({ type: "add_port", context: name(), port: port() }),
      () => ({ type: "remove_port", context: name(), port: port() }),
      () => ({
        type: "add_relation",
        consumer: name(),
        provider: name(),
        integrationPattern: "acl",
        communicationBoundary: "networked",
      }),
      () => ({ type: "remove_relation", consumer: name(), provider: name() }),
      () => ({
        type: "add_external_context",
        name: "x",
        relationshipType: "U",
      }),
      () => ({ type: "remove_external_context", name: "x" }),
    ])();
  return Array.from({ length: 1 + r.int(4) }, one);
}

/** Runs `check` for each seed with a fresh project and proposal. */
function forAll(
  check: (
    spec: ProjectSpec,
    proposal: ArchitectureCommand[],
    newId: () => string,
  ) => void,
) {
  for (let seed = 1; seed <= 1500; seed++) {
    const r = random(seed);
    let ids = 0;
    try {
      check(project(r), commands(r), () => `id-${++ids}`);
    } catch (error) {
      throw new Error(`seed ${seed}`, { cause: error });
    }
  }
}

describe("applyCommands: invariants on random input", () => {
  it("refusal carries an error and nothing else", () => {
    let applied = 0;
    let refused = 0;
    forAll((spec, proposal, newId) => {
      const result = applyCommands(spec, proposal, newId);
      if (result.success) applied++;
      else {
        refused++;
        assert.deepEqual(Object.keys(result).sort(), ["error", "success"]);
      }
    });
    // Both outcomes must be well represented, or the properties prove little.
    assert.ok(applied > 100 && refused > 100, `${applied}/${refused}`);
  });

  it("leaves what it was given as it was", () => {
    forAll((spec, proposal, newId) => {
      const copy = structuredClone(spec);
      applyCommands(spec, proposal, newId);
      assert.deepEqual(spec, copy);
    });
  });

  it("never produces a relation with a missing end", () => {
    forAll((spec, proposal, newId) => {
      const result = applyCommands(spec, proposal, newId);
      if (!result.success) return;
      const ids = new Set(result.value.spec.boundedContexts.map((c) => c.id));
      for (const m of result.value.spec.peerMappings) {
        assert.ok(ids.has(m.consumerContext) && ids.has(m.providerContext));
      }
    });
  });

  it("keeps whatever the proposal does not touch", () => {
    forAll((spec, proposal, newId) => {
      const result = applyCommands(spec, proposal, newId);
      if (!result.success) return;
      const next = result.value.spec;
      for (const key of ["governance", "addOnsAnswers", "manifestSource"]) {
        const k = key as keyof ProjectSpec;
        assert.equal(JSON.stringify(next[k]), JSON.stringify(spec[k]));
      }
      const named = new Set([
        "name",
        "description",
        "coreDomainEntities",
        "valueObjects",
        "domainEvents",
        "portConfiguration",
      ]);
      const unnamed = (c: object) =>
        JSON.stringify(Object.entries(c).filter(([k]) => !named.has(k)));
      const redescribes = proposal.some((c) => c.type === "describe_context");
      const addressed = new Set(
        proposal.map((c) => ("context" in c ? c.context : undefined)),
      );
      for (const before of spec.boundedContexts) {
        const after = next.boundedContexts.find((c) => c.id === before.id);
        if (!after) continue;
        if (!addressed.has(before.name)) assert.deepEqual(after, before);
        else assert.equal(unnamed(after), unnamed(before));
        if (!redescribes) assert.equal(after.description, before.description);
      }
    });
  });

  it("undoes itself when a new context is added and dropped", () => {
    forAll((spec, _proposal, newId) => {
      const result = applyCommands(
        spec,
        [
          { type: "add_context", name: "added" },
          { type: "remove_context", context: "added" },
        ],
        newId,
      );
      assert.ok(result.success);
      assert.equal(JSON.stringify(result.value.spec), JSON.stringify(spec));
    });
  });

  it("rejects a proposal with no commands", () => {
    forAll((spec, _proposal, newId) => {
      assert.equal(applyCommands(spec, [], newId).success, false);
    });
  });
});
