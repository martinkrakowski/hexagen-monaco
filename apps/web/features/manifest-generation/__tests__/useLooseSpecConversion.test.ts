import { describe, it, vi } from "vitest";
import assert from "node:assert";
import { renderHook, act } from "@testing-library/react";

import {
  useLooseSpecConversion,
  type UseLooseSpecConversionReturn,
} from "../useLooseSpecConversion.ts";
import type { getClientLooseSpecConversionUseCase } from "../../../app/lib/wire.client";

type ConvertResult = Awaited<
  ReturnType<UseLooseSpecConversionReturn["convert"]>
>;

describe("useLooseSpecConversion", () => {
  it("Local path success", async () => {
    const mockUseCase = {
      execute: vi.fn(async () => {
        return { success: true, value: { configJson: '{"local": true}' } };
      }),
    };

    const deps = {
      getClientUseCase: () =>
        mockUseCase as unknown as ReturnType<
          typeof getClientLooseSpecConversionUseCase
        >,
      isLocalLLMReady: () => true,
      hasServerLLMAccessKey: () => false,
      fetchClient: vi.fn(),
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      convertResult = await result.current.convert("local spec");
    });

    assert.strictEqual(mockUseCase.execute.mock.calls.length, 1);
    assert.strictEqual(deps.fetchClient.mock.calls.length, 0);
    assert.strictEqual(convertResult?.convertedConfig, '{"local": true}');
    assert.strictEqual(convertResult?.error, null);
    assert.strictEqual(result.current.convertedConfig, '{"local": true}');
    assert.strictEqual(result.current.isConverting, false);
    assert.strictEqual(result.current.error, null);
  });

  it("Cloud path success", async () => {
    const mockFetch = vi.fn(async () => {
      return {
        ok: true,
        body: {
          getReader: () => {
            let done = false;
            return {
              read: async () => {
                if (done) return { done: true, value: undefined };
                done = true;
                return {
                  done: false,
                  value: new TextEncoder().encode(
                    '{"type":"done","configJson":"{\\"cloud\\": true}"}\n',
                  ),
                };
              },
              cancel: vi.fn(),
            };
          },
        },
      };
    });

    const deps = {
      getClientUseCase: () => {
        throw new Error("Should not be called");
      },
      isLocalLLMReady: () => false,
      hasServerLLMAccessKey: () => true,
      fetchClient: mockFetch as unknown as typeof fetch,
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      convertResult = await result.current.convert("cloud spec");
    });

    assert.strictEqual(mockFetch.mock.calls.length, 1);
    assert.strictEqual(convertResult?.convertedConfig, '{"cloud": true}');
    assert.strictEqual(convertResult?.error, null);
  });

  it("Cloud path shows the server's message for a refused request", async () => {
    const message =
      "The free service has reached its limit for today. It resets at midnight UTC.";
    const deps = {
      getClientUseCase: () => {
        throw new Error("Should not be called");
      },
      isLocalLLMReady: () => false,
      hasServerLLMAccessKey: () => true,
      fetchClient: vi.fn(async () => ({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        text: async () => JSON.stringify({ type: "error", message }),
      })) as unknown as typeof fetch,
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      convertResult = await result.current.convert("cloud spec");
    });

    assert.strictEqual(convertResult?.error, message);
  });

  it("Cloud path surfaces server progress heartbeats", async () => {
    const frames = [
      '{"type":"progress","message":"Working on it"}\n',
      '{"type":"done","configJson":"{\\"cloud\\": true}"}\n',
    ];
    let i = 0;
    const mockFetch = vi.fn(async () => {
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (i >= frames.length) return { done: true, value: undefined };
              const value = new TextEncoder().encode(frames[i]);
              i++;
              return { done: false, value };
            },
            cancel: vi.fn(),
          }),
        },
      };
    });

    const deps = {
      getClientUseCase: () => {
        throw new Error("Should not be called");
      },
      isLocalLLMReady: () => false,
      hasServerLLMAccessKey: () => true,
      fetchClient: mockFetch as unknown as typeof fetch,
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      convertResult = await result.current.convert("cloud spec");
    });

    // The progress heartbeat must not settle the conversion…
    assert.strictEqual(convertResult?.convertedConfig, '{"cloud": true}');
    assert.strictEqual(convertResult?.error, null);
    // …but it must be surfaced as a liveness message for the UI.
    assert.strictEqual(result.current.progressMessage, "Working on it");
  });

  it("Local failure with cloud fallback", async () => {
    const mockUseCase = {
      execute: vi.fn(async () => {
        return { success: false, error: new Error("Local LLM failed") };
      }),
    };

    const mockFetch = vi.fn(async () => {
      return {
        ok: true,
        body: {
          getReader: () => {
            let done = false;
            return {
              read: async () => {
                if (done) return { done: true, value: undefined };
                done = true;
                return {
                  done: false,
                  value: new TextEncoder().encode(
                    '{"type":"done","configJson":"{\\"fallback\\": true}"}\n',
                  ),
                };
              },
              cancel: vi.fn(),
            };
          },
        },
      };
    });

    const deps = {
      getClientUseCase: () =>
        mockUseCase as unknown as ReturnType<
          typeof getClientLooseSpecConversionUseCase
        >,
      isLocalLLMReady: () => true,
      hasServerLLMAccessKey: () => true, // Cloud is available for fallback
      fetchClient: mockFetch as unknown as typeof fetch,
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      // Explicit local strategy: under cloud-first "auto" this scenario would
      // route straight to cloud and never exercise the local→cloud fallback.
      convertResult = await result.current.convert("fallback spec", {
        executionStrategy: "local",
      });
    });

    assert.strictEqual(mockUseCase.execute.mock.calls.length, 1);
    assert.strictEqual(mockFetch.mock.calls.length, 1);
    assert.strictEqual(convertResult?.convertedConfig, '{"fallback": true}');
    assert.strictEqual(convertResult?.error, null);
    // The fallback must be visible, not silent.
    assert.strictEqual(
      result.current.progressMessage,
      "Local conversion did not produce a config — retrying via cloud",
    );
  });

  it("Auto strategy prefers cloud even with a local model loaded", async () => {
    const mockUseCase = {
      execute: vi.fn(async () => {
        throw new Error("Local use case must not run under cloud-first auto");
      }),
    };

    const mockFetch = vi.fn(async () => {
      return {
        ok: true,
        body: {
          getReader: () => {
            let done = false;
            return {
              read: async () => {
                if (done) return { done: true, value: undefined };
                done = true;
                return {
                  done: false,
                  value: new TextEncoder().encode(
                    '{"type":"done","configJson":"{\\"cloud\\": true}"}\n',
                  ),
                };
              },
              cancel: vi.fn(),
            };
          },
        },
      };
    });

    const deps = {
      getClientUseCase: () =>
        mockUseCase as unknown as ReturnType<
          typeof getClientLooseSpecConversionUseCase
        >,
      isLocalLLMReady: () => true, // local model IS loaded
      hasServerLLMAccessKey: () => true,
      fetchClient: mockFetch as unknown as typeof fetch,
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      convertResult = await result.current.convert("auto spec");
    });

    assert.strictEqual(mockUseCase.execute.mock.calls.length, 0);
    assert.strictEqual(mockFetch.mock.calls.length, 1);
    assert.strictEqual(convertResult?.convertedConfig, '{"cloud": true}');
    assert.strictEqual(convertResult?.error, null);
  });

  it("Abort signal honoured", async () => {
    const controller = new AbortController();

    const mockUseCase = {
      execute: vi.fn(async () => {
        // simulate long task
        await new Promise((r) => setTimeout(r, 100));
        return { success: true, value: { configJson: '{"never": true}' } };
      }),
    };

    const deps = {
      getClientUseCase: () =>
        mockUseCase as unknown as ReturnType<
          typeof getClientLooseSpecConversionUseCase
        >,
      isLocalLLMReady: () => true,
      hasServerLLMAccessKey: () => false,
      fetchClient: vi.fn(),
    };

    const { result } = renderHook(() => useLooseSpecConversion(deps));

    let convertPromise:
      | ReturnType<UseLooseSpecConversionReturn["convert"]>
      | undefined;
    act(() => {
      convertPromise = result.current.convert("abort spec", {
        signal: controller.signal,
      });
    });

    // abort immediately
    controller.abort();

    let convertResult: ConvertResult | undefined;
    await act(async () => {
      convertResult = await convertPromise;
    });

    assert.strictEqual(convertResult?.convertedConfig, null);
    assert.strictEqual(convertResult?.error, "Aborted");
  });
});
