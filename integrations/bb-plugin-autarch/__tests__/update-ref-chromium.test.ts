// Real-browser regression for the update panel's reference field. jsdom cannot stand in here: Chromium deletes line breaks from a
// single-line field's value while text is pasted, so only a real browser shows whether a pasted reference reaches the page intact.
// Needs the Chromium that playwright-core ships. Without it the tests are skipped by name; set HOME_REQUIRE_CHROMIUM=1 to make
// a missing browser fail instead.
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
// localhost is a secure context, which navigator.clipboard needs; the route below answers it, nothing listens.
const ORIGIN = "http://localhost:4173";

let browser: Browser | null = null;
let context: BrowserContext;
let page: Page;
let bundle = "";
let skipReason: string | null = null;

beforeAll(async () => {
  try { browser = await chromium.launch(); } catch (e) {
    skipReason = `Chromium would not start: ${(e as Error).message.split("\n")[0]}`;
    if (process.env.HOME_REQUIRE_CHROMIUM === "1") throw new Error(skipReason);
    return;
  }
  const out = await build({
    absWorkingDir: plugin, bundle: true, write: false, format: "iife", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: plugin, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { UpdateMenu } from "./ui/update.js";
      const w = window;
      w.calls = [];
      const root = createRoot(document.getElementById("root")!);
      w.show = (latest: string) => flushSync(() => root.render(
        <UpdateMenu
          info={{ status: { installed: "${A}", latest, count: 1, subjects: [], checked_at: "t" }, result: null, request: null, available: true, pending: false, now: "2026-10-23T18:32:00Z", interval_ms: 300000, busy: false, log_path: "/state/runner.log", unit: "u" }}
          onRequest={(sha: string, ref?: string) => { w.calls.push([sha, ref ?? null]); }}
        />));
    ` },
  });
  bundle = out.outputFiles[0]!.text;
  context = await browser.newContext();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
  await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body><div id=root></div></body></html>" }));
}, 60_000);

afterAll(async () => { await browser?.close(); });

beforeEach(async () => {
  if (browser === null) return;
  await page?.close();
  page = await context.newPage();
  await page.goto(`${ORIGIN}/`);
  await page.addScriptTag({ content: bundle });
  await show(B);
  await page.locator("summary").click();
});

const field = () => page.locator("input[data-update-ref]");
const request = () => page.locator("button[data-update-request]");
const alertText = () => page.locator("[data-update-ref-error]");
const show = (latest: string) => page.evaluate(`window.show(${JSON.stringify(latest)})`);
const calls = () => page.evaluate<Array<[string, string | null]>>("window.calls");

// A real paste: put text on the system clipboard, focus the field and press Ctrl+V.
async function paste(text: string) {
  await page.evaluate((t) => navigator.clipboard.writeText(t), text);
  await field().focus();
  await page.keyboard.press("Control+V");
}
const run = (name: string, fn: () => Promise<void>) => it(name, async (ctx) => { if (skipReason !== null) ctx.skip(); await fn(); });

describe("reference field in a real browser", () => {
  for (const [name, text] of [["LF", "QUAL-EXAMPLE\n"], ["CRLF", "QUAL-EXAMPLE\r\n"], ["interior LF", "QUAL-\nEXAMPLE"]] as const) {
    run(`refuses a pasted reference with a line break (${name}) instead of submitting an altered one`, async () => {
      await paste(text);
      expect(await alertText().count()).toBe(1);
      expect(await request().isDisabled()).toBe(true);
      await request().evaluate((el) => (el as HTMLButtonElement).click());
      expect(await calls()).toEqual([]);
      expect(await field().evaluate((el) => el === document.activeElement)).toBe(true);
    });
  }

  run("submits a valid pasted reference exactly as pasted", async () => {
    await paste("QUAL-2026.12/abc_9:x@y+z");
    expect(await alertText().count()).toBe(0);
    expect(await field().inputValue()).toBe("QUAL-2026.12/abc_9:x@y+z");
    await request().click();
    expect(await calls()).toEqual([[B, "QUAL-2026.12/abc_9:x@y+z"]]);
  });

  run("recovers after a refused paste: a valid paste over the field is accepted and submits once", async () => {
    await paste("QUAL-EXAMPLE\n");
    expect(await request().isDisabled()).toBe(true);
    await field().selectText();
    await paste("QUAL-OK");
    expect(await alertText().count()).toBe(0);
    expect(await request().isDisabled()).toBe(false);
    await request().click();
    expect(await calls()).toEqual([[B, "QUAL-OK"]]);
  });

  run("recovers after a refused paste by typing", async () => {
    await paste("QUAL-EXAMPLE\n");
    await field().focus();
    await page.keyboard.type("QUAL-TYPED");
    expect(await alertText().count()).toBe(0);
    await request().click();
    expect(await calls()).toEqual([[B, "QUAL-TYPED"]]);
  });

  for (const [name, tail] of [["LF", "\n"], ["CRLF", "\r\n"]] as const) {
    run(`recovers when the same valid text is pasted again over a selection after a refusal (${name})`, async () => {
      const valid = "QUAL-2026.12/abc_9:x@y+z";
      await paste(valid);
      expect(await alertText().count()).toBe(0);
      await field().selectText();
      await paste(valid + tail);
      expect(await alertText().count()).toBe(1);
      expect(await request().isDisabled()).toBe(true);
      await request().evaluate((el) => (el as HTMLButtonElement).click());
      expect(await calls()).toEqual([]);
      await field().selectText();
      await paste(valid);
      expect(await alertText().count()).toBe(0);
      expect(await request().isDisabled()).toBe(false);
      expect(await field().inputValue()).toBe(valid);
      await request().click();
      expect(await calls()).toEqual([[B, valid]]);
    });
  }

  // After a refused line break the earlier reference stays in the field, blocked. Nothing that leaves the value alone may
  // unblock it: an empty paste and Backspace with the caret at zero both reach the page as input events that carry no text.
  async function refusedOver(valid: string) {
    await paste(valid);
    await field().selectText();
    await paste(valid + "\n");
    expect(await alertText().count()).toBe(1);
    expect(await request().isDisabled()).toBe(true);
  }
  async function stillBlocked(valid: string) {
    expect(await alertText().count()).toBe(1);
    expect(await request().isDisabled()).toBe(true);
    expect(await field().inputValue()).toBe(valid);
    await request().evaluate((el) => (el as HTMLButtonElement).click());
    expect(await calls()).toEqual([]);
  }

  run("an empty paste at a collapsed caret after a refusal leaves the earlier reference blocked", async () => {
    await refusedOver("QUAL-EARLIER");
    await field().focus();
    await page.keyboard.press("End");
    await paste("");
    await stillBlocked("QUAL-EARLIER");
  });

  // Chromium treats an empty paste over a selection as deleting the selection, so the value really changes: that is an
  // edit, the field is empty (no reference) and nothing earlier can be submitted.
  run("an empty paste over a selection deletes it, which is a real edit that submits no reference", async () => {
    await refusedOver("QUAL-EARLIER");
    await field().selectText();
    await paste("");
    expect(await field().inputValue()).toBe("");
    expect(await alertText().count()).toBe(0);
    await request().click();
    expect(await calls()).toEqual([[B, null]]);
  });

  run("Backspace with the caret at zero after a refusal leaves the earlier reference blocked", async () => {
    await refusedOver("QUAL-EARLIER");
    await field().focus();
    await page.keyboard.press("Home");
    await page.keyboard.press("Backspace");
    await stillBlocked("QUAL-EARLIER");
  });

  run("Delete with the caret at the end after a refusal leaves the earlier reference blocked", async () => {
    await refusedOver("QUAL-EARLIER");
    await field().focus();
    await page.keyboard.press("End");
    await page.keyboard.press("Delete");
    await stillBlocked("QUAL-EARLIER");
  });

  run("a real edit still unblocks after ineffective ones, and submits exactly what the field holds", async () => {
    await refusedOver("QUAL-EARLIER");
    await field().focus();
    await page.keyboard.press("End");
    await paste("");
    await page.keyboard.press("Home");
    await page.keyboard.press("Backspace");
    await stillBlocked("QUAL-EARLIER");
    await page.keyboard.press("End");
    await page.keyboard.press("Backspace");
    expect(await alertText().count()).toBe(0);
    expect(await request().isDisabled()).toBe(false);
    await request().click();
    expect(await calls()).toEqual([[B, "QUAL-EARLIE"]]);
  });

  run("a refusal followed by a same-value paste does not carry the reference to a newer target", async () => {
    const valid = "QUAL-SAME";
    await paste(valid);
    await field().selectText();
    await paste(valid + "\n");
    expect(await request().isDisabled()).toBe(true);
    await field().selectText();
    await paste(valid);
    expect(await alertText().count()).toBe(0);
    await show(C);
    expect(await field().inputValue()).toBe("");
    await request().click();
    expect(await calls()).toEqual([[C, null]]);
  });

  run("never submits the field's earlier contents after a refused paste", async () => {
    await field().fill("QUAL-ABC");
    await paste("x\n");
    expect(await request().isDisabled()).toBe(true);
    await request().evaluate((el) => (el as HTMLButtonElement).click());
    expect(await calls()).toEqual([]);
  });

  run("pastes over a selection and keeps the surrounding text", async () => {
    await field().fill("QUAL-ABC-END");
    await field().evaluate((el) => (el as HTMLInputElement).setSelectionRange(5, 8));
    await paste("XYZ");
    expect(await field().inputValue()).toBe("QUAL-XYZ-END");
    await request().click();
    expect(await calls()).toEqual([[B, "QUAL-XYZ-END"]]);
  });

  run("refuses a line break pasted over a selection even when the rest would stay valid", async () => {
    await field().fill("QUAL-ABC-END");
    await field().evaluate((el) => (el as HTMLInputElement).setSelectionRange(5, 8));
    await paste("XYZ\n");
    expect(await request().isDisabled()).toBe(true);
    expect(await alertText().count()).toBe(1);
  });

  run("submits with the keyboard and with no reference when the field is empty", async () => {
    await paste("QUAL-KEY");
    await page.keyboard.press("Tab");
    expect(await request().evaluate((el) => el === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    expect(await calls()).toEqual([[B, "QUAL-KEY"]]);
    expect(await field().inputValue()).toBe("");
    await request().click();
    expect(await calls()).toEqual([[B, "QUAL-KEY"], [B, null]]);
  });

  run("drops a pending refused-paste error when the target commit changes", async () => {
    await paste("QUAL-EXAMPLE\n");
    await show(C);
    expect(await alertText().count()).toBe(0);
    expect(await field().inputValue()).toBe("");
    expect(await request().isDisabled()).toBe(false);
  });
});
