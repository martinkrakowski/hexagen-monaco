// @vitest-environment node
/**
 * The wiring of the model step for changes to a saved project: `onCall` runs
 * once for each request sent to the model. The use case is the real one; only
 * the provider selector is a stand-in, so no request leaves the process.
 */
import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";
import type { LLMRequest } from "@hexagen/local-llm/client";
import {
  projectConfigSchema,
  type ProjectSpec,
} from "@hexagen/project-configuration";

const model = vi.hoisted(() => ({
  /** "counted" for each `onCall`, "sent" for each request, in order. */
  log: [] as string[],
  reply: (() => {
    throw new Error("no reply set");
  }) as () => Promise<unknown>,
}));

vi.mock("@hexagen/agentic-interaction", async (original) => ({
  ...(await original<object>()),
  LLMProviderSelectorAdapter: class {
    sendRequest(_request: LLMRequest) {
      model.log.push("sent");
      return model.reply();
    }
  },
}));

import { getProposeArchitectureChangeUseCase } from "../wire.server";

const answered = (content: unknown) => ({
  success: true,
  value: {
    content: typeof content === "string" ? content : JSON.stringify(content),
  },
});

const QUESTION = { question: "Which context?" };

function propose(spec: unknown = projectConfigSchema.parse({})) {
  return getProposeArchitectureChangeUseCase(() =>
    model.log.push("counted"),
  ).execute({ request: "add billing", spec: spec as ProjectSpec });
}

const times = (entry: string) => model.log.filter((e) => e === entry).length;

beforeEach(() => {
  model.log.length = 0;
});

test("an answer that needs the repair is counted twice for two requests", async () => {
  const replies = [
    answered("not an object"),
    answered({
      commands: [{ type: "add_context", name: "billing" }],
      explanation: "Adds billing.",
    }),
  ];
  model.reply = async () => replies.shift();

  const outcome = await propose();

  assert.ok(outcome.success);
  assert.equal(outcome.value.kind, "changes");
  assert.equal(times("counted"), 2);
  assert.equal(times("sent"), 2);
});

test("a question is counted once", async () => {
  model.reply = async () => answered(QUESTION);

  const outcome = await propose();

  assert.ok(outcome.success);
  assert.equal(outcome.value.kind, "question");
  assert.equal(times("counted"), 1);
});

test("a request the provider refuses is counted once", async () => {
  model.reply = async () => ({ success: false, error: new Error("refused") });

  const outcome = await propose();

  assert.deepEqual(outcome, { success: false, error: "model_unavailable" });
  assert.equal(times("counted"), 1);
});

test("a request on which the provider throws is counted once", async () => {
  model.reply = async () => {
    throw new Error("unreachable");
  };

  const outcome = await propose();

  assert.deepEqual(outcome, { success: false, error: "model_unavailable" });
  assert.equal(times("counted"), 1);
});

test("each request is counted before it is sent", async () => {
  const replies = [answered("not an object"), answered(QUESTION)];
  model.reply = async () => replies.shift();

  await propose();

  assert.deepEqual(model.log, ["counted", "sent", "counted", "sent"]);
});

test("a project the model step cannot read is neither counted nor sent", async () => {
  model.reply = async () => answered(QUESTION);

  const outcome = await propose("not a project");

  assert.deepEqual(outcome, { success: false, error: "invalid_project" });
  assert.deepEqual(model.log, []);
});
