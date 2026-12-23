import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/wire.server", () => ({ getGenerateProject: vi.fn() }));

import { POST as generate } from "../generate/route";
import { POST as exportZip } from "../export/zip/route";
import { POST as exportGithub } from "../export/github/route";
import { getGenerateProject } from "@/lib/wire.server";
import { MAX_GENERATION_REQUEST_BYTES } from "@/lib/generation-body";
import {
  MAX_ADD_ON_ANSWER_CHARS,
  MAX_ADD_ON_ANSWER_ITEMS,
  readAddOnAnswers,
} from "@/lib/add-on-answers";

const routes = [
  ["/api/generate", generate],
  ["/api/export/zip", exportZip],
  ["/api/export/github", exportGithub],
] as const;

function request(path: string, body: string): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

describe.each(routes)("POST %s request body", (path, post) => {
  it("answers 413 to a body over the limit, without generating", async () => {
    const body = JSON.stringify({
      manifest: { system: "x".repeat(MAX_GENERATION_REQUEST_BYTES) },
    });
    const response = await post(request(path, body));
    assert.equal(response.status, 413);
    assert.equal(vi.mocked(getGenerateProject).mock.calls.length, 0);
  });

  it.each(["{", "null", "[]"])("answers 400 to the body %s", async (body) => {
    const response = await post(request(path, body));
    assert.equal(response.status, 400);
  });
});

describe("readAddOnAnswers size limits", () => {
  const read = (answer: unknown) =>
    readAddOnAnswers({ addOnsAnswers: { addOn: { question: answer } } });
  const text = "x".repeat(MAX_ADD_ON_ANSWER_CHARS);
  const list = Array.from({ length: MAX_ADD_ON_ANSWER_ITEMS }, () => "x");

  it("accepts answers at the limits", () => {
    assert.notEqual(read(text), null);
    assert.notEqual(read(list), null);
  });

  it("refuses answers over the limits", () => {
    assert.equal(read(`${text}x`), null);
    assert.equal(read([`${text}x`]), null);
    assert.equal(read([...list, "x"]), null);
  });
});
