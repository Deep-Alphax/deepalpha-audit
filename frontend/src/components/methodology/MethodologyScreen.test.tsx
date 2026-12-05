import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { MethodologyScreen } from "./MethodologyScreen";
import { metadata } from "@/app/methodology/page";

// The Topbar loads session, wallets and balance: out of scope for a static page.
vi.mock("@/components/home/Topbar", () => ({ Topbar: () => <header /> }));

describe("MethodologyScreen", () => {
  it("renders the main heading and the section headings", () => {
    render(<MethodologyScreen />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Methodology and editorial standards" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Classes of on-record items" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Version" })).toBeInTheDocument();
  });

  it("lists the six classes of on-record items in a table", () => {
    render(<MethodologyScreen />);

    const classes = screen.getAllByRole("rowheader").map((th) => th.textContent);
    expect(classes).toEqual([
      "Legal record",
      "Legal proceeding",
      "Third-party report",
      "Public allegation",
      "Disclosure",
      "Note",
    ]);
  });

  it("links the contact address with mailto and the footer to the page", () => {
    render(<MethodologyScreen />);

    expect(screen.getByRole("link", { name: "contact@deepalpha.fun" })).toHaveAttribute(
      "href",
      "mailto:contact@deepalpha.fun",
    );
    expect(screen.getByRole("link", { name: "Methodology" })).toHaveAttribute("href", "/methodology");
  });

  it("has a page title and description", () => {
    expect(metadata.title).toBe("Methodology and editorial standards");
    expect(typeof metadata.description).toBe("string");
  });
});
