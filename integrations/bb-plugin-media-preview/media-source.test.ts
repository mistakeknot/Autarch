import assert from "node:assert/strict";
import test from "node:test";
import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";
import { loadMedia, mediaFormats, resolveMediaUrl } from "./media-source.ts";

const workspace: PluginFileOpenerSource = {
  kind: "workspace",
  threadId: "thr",
  environmentId: "env",
  projectId: "proj",
};

test("routes each file source through BB, escaping file names and source IDs", () => {
  const path = "takes/A #1 ?.wav";
  const encoded = "takes/A%20%231%20%3F.wav";
  assert.equal(resolveMediaUrl(path, workspace), `/api/v1/environments/env/files/${encoded}`);
  assert.equal(
    resolveMediaUrl(path, { ...workspace, environmentId: null }),
    `/api/v1/projects/proj/files/${encoded}`,
  );
  assert.equal(
    resolveMediaUrl(path, { ...workspace, environmentId: null, experimental_hostId: "host/2" }),
    `/api/v1/projects/proj/hosts/host%2F2/files/${encoded}`,
  );
  assert.equal(
    resolveMediaUrl(`/tmp/${path}`, { ...workspace, kind: "host" }),
    `/api/v1/threads/thr/host-files/tmp/${encoded}`,
  );
  assert.equal(
    resolveMediaUrl(path, { ...workspace, kind: "thread-storage" }),
    `/api/v1/threads/thr/thread-storage/files/${encoded}`,
  );
  assert.equal(resolveMediaUrl(path, { ...workspace, kind: "host", threadId: null }), null);
  assert.equal(resolveMediaUrl("../outside.wav", workspace), null);
});

test("classifies the eight opener extensions", () => {
  assert.deepEqual(
    Object.entries(mediaFormats).map(([extension, format]) => [extension, format.element]),
    [
      ["wav", "audio"], ["mp3", "audio"], ["ogg", "audio"], ["flac", "audio"],
      ["m4a", "audio"], ["mp4", "video"], ["webm", "video"], ["mov", "video"],
    ],
  );
});

test("uses BB's same-origin file response and labels generic binary media", async (t) => {
  const signal = new AbortController().signal;
  const fetchFile = t.mock.method(globalThis, "fetch", async () =>
    new Response(new Uint8Array([0, 255]), {
      headers: { "content-type": "application/octet-stream" },
    }),
  );
  const result = await loadMedia("/api/v1/media", mediaFormats.wav.mime, signal);
  assert.equal(result.type, "audio/wav");
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), new Uint8Array([0, 255]));
  assert.deepEqual(fetchFile.mock.calls[0]?.arguments, [
    "/api/v1/media", { credentials: "same-origin", signal },
  ]);
});

test("accepts native media MIME and reports access errors and non-media responses", async (t) => {
  const signal = new AbortController().signal;
  const load = () => loadMedia("/api/v1/media", mediaFormats.mp4.mime, signal);
  const fetchFile = t.mock.method(globalThis, "fetch", async () =>
    new Response("<html>", { headers: { "content-type": "text/html" } }),
  );
  fetchFile.mock.mockImplementationOnce(async () =>
    new Response("data", { headers: { "content-type": "video/mp4" } }),
    0,
  );
  fetchFile.mock.mockImplementationOnce(async () => new Response(null, { status: 413 }), 1);
  assert.equal((await load()).type, "video/mp4");
  await assert.rejects(load, /too large/i);
  await assert.rejects(load, /did not return a media file/i);
});
