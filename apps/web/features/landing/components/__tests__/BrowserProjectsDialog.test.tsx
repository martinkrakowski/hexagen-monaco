import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const h = vi.hoisted(() => ({
  findOffer: vi.fn(),
  copy: vi.fn(),
  decline: vi.fn(),
}));
vi.mock("@/lib/wire.client", () => ({ getCopyBrowserProjects: () => h }));

import { BrowserProjectsDialog } from "../BrowserProjectsDialog";

const offer = {
  ownerId: "alice",
  projects: [
    { id: "a", name: "Shop" },
    { id: "b", name: "Blog" },
  ],
};
const onCopied = vi.fn();

describe("BrowserProjectsDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // jsdom has no showModal or close.
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
    h.findOffer.mockResolvedValue(offer);
    h.copy.mockResolvedValue([]);
  });

  it("shows nothing when there is nothing to ask", async () => {
    h.findOffer.mockResolvedValue(null);
    render(<BrowserProjectsDialog onCopied={onCopied} />);
    await waitFor(() => expect(h.findOffer).toHaveBeenCalled());
    expect(screen.queryByText(/Copy projects/)).toBeNull();
  });

  it("names the projects and copies them only after the click", async () => {
    render(<BrowserProjectsDialog onCopied={onCopied} />);
    await screen.findByText("Shop");
    expect(screen.getByText("Blog")).toBeTruthy();
    expect(h.copy).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText("Copy projects"));

    expect(h.copy).toHaveBeenCalledWith(offer);
    expect(onCopied).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText("Shop")).toBeNull());
  });

  it("remembers a no and copies nothing", async () => {
    render(<BrowserProjectsDialog onCopied={onCopied} />);
    await userEvent.click(await screen.findByText("Don't copy"));

    expect(h.decline).toHaveBeenCalledWith(offer);
    expect(h.copy).not.toHaveBeenCalled();
    expect(screen.queryByText("Shop")).toBeNull();
  });

  it("names what could not be copied and tries only that again", async () => {
    h.copy.mockResolvedValueOnce([offer.projects[1]]);
    render(<BrowserProjectsDialog onCopied={onCopied} />);
    await userEvent.click(await screen.findByText("Copy projects"));

    await screen.findByText("1 project could not be copied");
    expect(screen.queryByText("Shop")).toBeNull();
    await userEvent.click(screen.getByText("Try again"));

    expect(h.copy).toHaveBeenLastCalledWith({
      ownerId: "alice",
      projects: [offer.projects[1]],
    });
    await waitFor(() => expect(screen.queryByText("Blog")).toBeNull());
  });
});
