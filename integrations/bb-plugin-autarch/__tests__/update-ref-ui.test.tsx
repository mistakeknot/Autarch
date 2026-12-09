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

// A browser applies maxlength to typed and pasted text before the page sees it; jsdom does not. This stands in for a paste:
// whatever the attribute allows lands in the field, and the page only hears the resulting input event.
function paste(text: string) {
  const el = input();
  const max = el.getAttribute("maxlength");
  const landed = max === null ? text : text.slice(0, Number(max));
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => { el.focus(); set.call(el, landed); el.dispatchEvent(new Event("input", { bubbles: true })); });
}
const C = "c".repeat(40);

// A browser deletes line breaks from a single-line field while text is inserted, so the field must refuse the text before that
// happens. These stand in for the two events that carry it; the real-browser file checks the same behaviour with a real paste.
function clipboardPaste(text: string) {
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: { getData: (kind: string) => (kind === "text/plain" ? text : "") } });
  act(() => { input().focus(); input().dispatchEvent(ev); });
  return ev.defaultPrevented;
}
function beforeInput(inputType: string, init: { data?: string; dropped?: string }) {
  const ev = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType, data: init.data ?? null });
  if (init.dropped !== undefined) Object.defineProperty(ev, "dataTransfer", { value: { getData: () => init.dropped } });
  act(() => { input().focus(); input().dispatchEvent(ev); });
  return ev.defaultPrevented;
}
const errorText = () => host.querySelector("[data-update-ref-error]")?.textContent ?? null;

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
  it("does not autocomplete the field", () => {
    mount(base);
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

  it("never turns an oversized paste into a different, valid reference", () => {
    const onRequest = mount(base);
    const long = "x".repeat(300);
    paste(long);
    expect(input().hasAttribute("maxlength")).toBe(false);
    expect(input().value).toBe(long);
    expect(button().disabled).toBe(true);
    expect(host.querySelector("[data-update-ref-error]")?.textContent).toMatch(/1 to 256 printable ASCII/);
    act(() => button().click());
    expect(onRequest).not.toHaveBeenCalled();
  });
  it("accepts a pasted reference of exactly 256 characters and refuses one more", () => {
    const onRequest = mount(base);
    paste("y".repeat(257));
    expect(button().disabled).toBe(true);
    paste("y".repeat(256));
    expect(button().disabled).toBe(false);
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledWith(B, "y".repeat(256));
  });
  it("clears the field when the request is submitted, so a failed request never shows it again", () => {
    const onRequest = mount(base);
    type(REF);
    expect(input().value).toBe(REF);
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledWith(B, REF);
    expect(input().value).toBe("");
    // pending, then the runner reports failure and the request is offered again
    mount({ ...base, available: false, pending: true, request: { sha: B, clicked_at: "t", has_qualification_ref: true } }, onRequest);
    expect(host.textContent).not.toContain(REF);
    mount({ ...base, result: { ok: false, sha: B, finished_at: "t2", message: "boom" } }, onRequest);
    expect(input().value).toBe("");
    expect(host.textContent).not.toContain(REF);
    act(() => button().click());
    expect(onRequest).toHaveBeenLastCalledWith(B, undefined);
  });
  it("drops a typed reference when the target commit changes, and when it changes back", () => {
    const onRequest = mount(base);
    type(REF);
    mount({ ...base, status: { ...base.status!, latest: C } }, onRequest);
    expect(input().value).toBe("");
    act(() => button().click());
    expect(onRequest).toHaveBeenLastCalledWith(C, undefined);
    mount(base, onRequest);
    expect(input().value).toBe("");
    type(REF);
    mount({ ...base, status: { ...base.status!, latest: C } }, onRequest);
    mount(base, onRequest);
    expect(input().value).toBe("");
    act(() => button().click());
    expect(onRequest).toHaveBeenLastCalledWith(B, undefined);
  });
  it("refuses a pasted line break, whole, before the browser can alter it", () => {
    const onRequest = mount(base);
    type("QUAL-ABC");
    const lineBreaks = ["QUAL-X\n", "QUAL-X\r\n", "QUAL-\nX", "\r"];
    for (const text of lineBreaks) {
      type("QUAL-ABC");
      expect(clipboardPaste(text)).toBe(true);
      expect(errorText()).toContain("line break");
      expect(button().disabled).toBe(true);
    }
    act(() => button().click());
    expect(onRequest).not.toHaveBeenCalled();
    expect(input().value).toBe("QUAL-ABC");
    expect(document.activeElement).toBe(input());
  });
  it("refuses a line break that arrives as paste or drop input, from either data field", () => {
    const onRequest = mount(base);
    expect(beforeInput("insertFromPaste", { data: "QUAL-X\n" })).toBe(true);
    expect(button().disabled).toBe(true);
    type("QUAL-ABC");
    expect(button().disabled).toBe(false);
    expect(beforeInput("insertFromDrop", { dropped: "QUAL-X\r\n" })).toBe(true);
    expect(button().disabled).toBe(true);
    expect(errorText()).toContain("line break");
    act(() => button().click());
    expect(onRequest).not.toHaveBeenCalled();
  });
  it("leaves every insertion without a line break to the browser, valid or not", () => {
    mount(base);
    expect(clipboardPaste("QUAL-OK")).toBe(false);
    expect(clipboardPaste("has space")).toBe(false);
    expect(beforeInput("insertText", { data: "x" })).toBe(false);
    expect(beforeInput("insertFromPaste", { data: "QUAL-OK" })).toBe(false);
    expect(beforeInput("deleteContentBackward", {})).toBe(false);
    expect(errorText()).toBeNull();
    expect(button().disabled).toBe(false);
  });
  it("never submits the earlier contents after a refused insertion, until the field is edited", () => {
    const onRequest = mount(base);
    type("QUAL-ABC");
    expect(clipboardPaste("x\n")).toBe(true);
    expect(button().disabled).toBe(true);
    act(() => button().click());
    expect(onRequest).not.toHaveBeenCalled();
    type("QUAL-ABCD");
    expect(errorText()).toBeNull();
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(onRequest).toHaveBeenCalledWith(B, "QUAL-ABCD");
  });
  it("recovers when the same valid text is inserted again, though the value does not change", () => {
    const onRequest = mount(base);
    type("QUAL-SAME");
    expect(clipboardPaste("QUAL-SAME\n")).toBe(true);
    expect(errorText()).not.toBeNull();
    expect(button().disabled).toBe(true);
    // Replacing the selection with identical text leaves the value as it was, so no input event follows.
    expect(clipboardPaste("QUAL-SAME")).toBe(false);
    expect(beforeInput("insertFromPaste", { dropped: "QUAL-SAME" })).toBe(false);
    expect(errorText()).toBeNull();
    expect(button().disabled).toBe(false);
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(onRequest).toHaveBeenCalledWith(B, "QUAL-SAME");
  });
  // Synthetic events: the real-browser file drives the same cases with a real clipboard and real keys.
  it("keeps the earlier reference blocked through events that carry no text", () => {
    const onRequest = mount(base);
    type("QUAL-SAME");
    expect(clipboardPaste("QUAL-SAME\n")).toBe(true);
    expect(clipboardPaste("")).toBe(false);
    expect(beforeInput("insertFromPaste", { data: "" })).toBe(false);
    expect(beforeInput("insertFromPaste", { dropped: "" })).toBe(false);
    expect(beforeInput("deleteContentBackward", {})).toBe(false);
    expect(beforeInput("deleteContentForward", {})).toBe(false);
    expect(errorText()).not.toBeNull();
    expect(button().disabled).toBe(true);
    act(() => button().click());
    expect(onRequest).not.toHaveBeenCalled();
    type("QUAL-SAM");
    expect(errorText()).toBeNull();
    act(() => button().click());
    expect(onRequest).toHaveBeenCalledWith(B, "QUAL-SAM");
  });
  it("forgets a refused insertion when the target commit changes", () => {
    const onRequest = mount(base);
    expect(clipboardPaste("x\n")).toBe(true);
    mount({ ...base, status: { ...base.status!, latest: C } }, onRequest);
    expect(errorText()).toBeNull();
    expect(button().disabled).toBe(false);
    mount(base, onRequest);
    expect(errorText()).toBeNull();
    expect(button().disabled).toBe(false);
  });
  it("is a standard text input: input surface, a keyboard focus ring, and it takes focus", () => {
    mount(base);
    for (const token of ["border-input", "bg-transparent", "focus-visible:outline-none", "focus-visible:ring-2", "focus-visible:ring-ring"]) expect(input().className).toContain(token);
    expect(input().className).not.toMatch(/border-border|bg-background/);
    act(() => input().focus());
    expect(document.activeElement).toBe(input());
  });
});
