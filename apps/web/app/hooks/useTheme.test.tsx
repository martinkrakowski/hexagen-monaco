import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

type ThemeModule = typeof import("./useTheme");

const denied = () => {
  throw new DOMException("denied", "SecurityError");
};

/** A fresh module each time: it remembers a theme that could not be stored. */
async function renderToggle(): Promise<void> {
  vi.resetModules();
  const { ThemeProvider, useTheme }: ThemeModule = await import("./useTheme");
  function Toggle() {
    const { theme, toggleTheme } = useTheme();
    return <button onClick={toggleTheme}>{theme}</button>;
  }
  render(
    <ThemeProvider>
      <Toggle />
    </ThemeProvider>,
  );
}

const shown = () => screen.getByRole("button").textContent;
const toggle = () => act(() => screen.getByRole("button").click());

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  document.documentElement.classList.remove("dark");
});

describe("ThemeProvider", () => {
  it("stores the toggled theme", async () => {
    await renderToggle();
    toggle();
    expect(shown()).toBe("dark");
    expect(localStorage.getItem("hexagen-theme")).toBe("dark");
  });

  it("renders with the system theme when storage cannot be read", async () => {
    vi.stubGlobal("localStorage", { getItem: denied, setItem: denied });
    await renderToggle();
    expect(shown()).toBe("light");
  });

  it("still toggles both ways when the write fails", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "light", setItem: denied });
    await renderToggle();

    toggle();
    expect(shown()).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    toggle();
    expect(shown()).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});
