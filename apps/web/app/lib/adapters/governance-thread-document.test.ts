import { afterEach, describe, expect, it, vi } from "vitest";
import type { GovernanceEntry } from "@hexagen/local-llm";
import {
  documentIdOfThread,
  fromDocumentPayload,
  mergeThreads,
  toDocumentPayload,
} from "./governance-thread-document";
import {
  DOCUMENT_ID_PATTERN,
  MAX_PAYLOAD_LENGTH,
} from "./http-owner-document.adapter";
// Imported in the TEST only: this module is server code.
import {
  DOCUMENT_ID_PATTERN as SERVER_PATTERN,
  DOCUMENT_MAX_PAYLOAD_LENGTH,
} from "../../../lib/platform/owner-documents-store";

const P1 = "11111111-1111-4111-8111-111111111111";
const entry = (id: string, answer = id): GovernanceEntry => ({
  id,
  questionLabel: `q-${id}`,
  answer,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("documentIdOfThread", () => {
  it("uses a key that fits as it is", async () => {
    const key = `${P1}-step:contexts:q:why`;
    expect(await documentIdOfThread(P1, key)).toBe(key);
  });

  it.each([
    ["characters outside the pattern", `${P1}-violation:a/b c:q:why`],
    ["more than 128 characters", `${P1}-violation:${"x".repeat(120)}:q:why`],
    ["the form of a hashed id", `${P1}-sha256:abc`],
  ])("hashes a key with %s into a valid id", async (_name, key) => {
    const id = await documentIdOfThread(P1, key);
    expect(id).toMatch(SERVER_PATTERN);
    expect(id).toMatch(new RegExp(`^${P1}-sha256:[0-9a-f]{64}$`));
    expect(await documentIdOfThread(P1, `${key}!`)).not.toBe(id);
  });

  it("gives no id for such a key when the page has no hash function", async () => {
    vi.stubGlobal("crypto", {});
    expect(await documentIdOfThread(P1, `${P1}-a b`)).toBeNull();
  });

  it("works with the server's own limits", () => {
    expect(DOCUMENT_ID_PATTERN.source).toBe(SERVER_PATTERN.source);
    expect(MAX_PAYLOAD_LENGTH).toBe(DOCUMENT_MAX_PAYLOAD_LENGTH);
  });
});

describe("fromDocumentPayload", () => {
  it("reads back what was written", () => {
    const payload = toDocumentPayload("k", [entry("a")]);
    expect(fromDocumentPayload(payload, "k")).toEqual([entry("a")]);
  });

  it.each([
    ["null", null],
    ["a list", []],
    ["no entries", { schemaVersion: 1, contextKey: "k" }],
    [
      "array-like entries",
      { schemaVersion: 1, contextKey: "k", entries: { length: 0 } },
    ],
    [
      "an entry without id",
      {
        schemaVersion: 1,
        contextKey: "k",
        entries: [{ ...entry("a"), id: "" }],
      },
    ],
    [
      "a number as answer",
      {
        schemaVersion: 1,
        contextKey: "k",
        entries: [{ ...entry("a"), answer: 1 }],
      },
    ],
    [
      "an unknown field",
      { schemaVersion: 1, contextKey: "k", entries: [], x: 1 },
    ],
    [
      "an entry with an unknown field",
      { schemaVersion: 1, contextKey: "k", entries: [{ ...entry("a"), x: 1 }] },
    ],
    ["another context key", { schemaVersion: 1, contextKey: "j", entries: [] }],
  ])("refuses %s", (_name, payload) => {
    expect(fromDocumentPayload(payload, "k")).toBeNull();
  });
});

describe("mergeThreads", () => {
  it("adds what the server lacks after the server's entries", () => {
    expect(
      mergeThreads([entry("a"), entry("b")], [entry("a"), entry("c")], ["c"]),
    ).toEqual([entry("a"), entry("b"), entry("c")]);
  });

  it("takes the server's content of an entry not changed here", () => {
    expect(mergeThreads([entry("a", "new")], [entry("a", "old")], [])).toEqual([
      entry("a", "new"),
    ]);
  });

  it("fills an entry that has no answer on one side", () => {
    expect(mergeThreads([entry("a", "")], [entry("a", "mine")], ["a"])).toEqual(
      [entry("a", "mine")],
    );
    expect(
      mergeThreads([entry("a", "theirs")], [entry("a", "")], ["a"]),
    ).toEqual([entry("a", "theirs")]);
  });

  it("keeps both contents of an entry changed on both sides, and does so once", () => {
    const merged = mergeThreads(
      [entry("a", "theirs")],
      [entry("a", "mine")],
      ["a"],
    );
    expect(merged.map((e) => [e.id, e.answer])).toEqual([
      ["a", "theirs"],
      ["a~2", "mine"],
    ]);
    expect(mergeThreads([entry("a", "theirs")], merged, ["a"])).toEqual(merged);
  });

  it("numbers a second content past the ids the local thread holds", () => {
    const local = [entry("a", "mine"), entry("a~2", "older")];
    const merged = mergeThreads([entry("a", "theirs")], local, ["a"]);
    expect(merged).toEqual([
      entry("a", "theirs"),
      { ...entry("a", "mine"), id: "a~3" },
      entry("a~2", "older"),
    ]);
  });
});
