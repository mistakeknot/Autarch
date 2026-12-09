// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateMenu, type UpdateInfoView } from "../ui/update.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "a".repeat(40);
const B = "b".repeat(40);
const base: UpdateInfoView = { status: { installed: A, latest: B, count: 3, subjects: ["fix x"], checked_at: "t" }, result: null, request: null, available: true, pending: false, now: "2026-10-23T18:32:00Z", interval_ms: 300_000, busy: false, log_path: "/state/runner.log", unit: "autarch-home-update.service" };
const REF = "QUAL-2026.12/abc_9";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

function mount(info: UpdateInfoView, onRequest = vi.fn()) {
  act(() => root.render(<UpdateMenu info={info} onRequest={onRequest} />));
  return onRequest;
}
const input = () => host.querySelector<HTMLInputElement>("input[data-update-ref]")!;
const button = () => host.querySelector<HTMLButtonElement>("button[data-update-request]")!;
function type(v: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { set.call(input(), v); input().dispatchEvent(new Event("input", { bubbles: true })); });
}

describe("optional qualification reference entry", () => {
  it("requests with the sha alone when the field is left empty", () => {
    const onRequest = mount(base);
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledWith(B, undefined);
  });
  it("passes a valid reference with the sha", () => {
    const onRequest = mount(base);
    type(REF);
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledWith(B, REF);
  });
  it.each(["has space", "tab\there", "é", "x".repeat(257)])("blocks a click with an invalid reference %j and says why", (bad) => {
    const onRequest = mount(base);
    type(bad);
    expect(button().disabled).toBe(true);
    expect(host.querySelector("[data-update-ref-error]")?.textContent).toMatch(/1 to 256 printable ASCII/);
    act(() => button().click());
    expect(onRequest).not.toHaveBeenCalled();
  });
  it("limits the field to 256 characters and does not autocomplete", () => {
    mount(base);
    expect(input().maxLength).toBe(256);
    expect(input().autocomplete).toBe("off");
  });
  it("after a request shows presence only, never the reference", () => {
    mount({ ...base, available: false, pending: true, request: { sha: B, clicked_at: "2026-10-23T18:30:00Z", has_qualification_ref: true } });
    expect(host.querySelector("[data-update-ref-present]")).not.toBeNull();
    expect(host.textContent).not.toContain(REF);
    expect(host.querySelector("input")).toBeNull();
  });
  it("shows no reference note when none was given or for an old request", () => {
    mount({ ...base, available: false, pending: true, request: { sha: B, clicked_at: "2026-10-23T18:30:00Z" } });
    expect(host.querySelector("[data-update-ref-present]")).toBeNull();
  });
});
