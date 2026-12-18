import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";

export const mediaFormats = {
  wav: { element: "audio", mime: "audio/wav" },
  mp3: { element: "audio", mime: "audio/mpeg" },
  ogg: { element: "audio", mime: "audio/ogg" },
  flac: { element: "audio", mime: "audio/flac" },
  m4a: { element: "audio", mime: "audio/mp4" },
  mp4: { element: "video", mime: "video/mp4" },
  webm: { element: "video", mime: "video/webm" },
  mov: { element: "video", mime: "video/quicktime" },
} as const;

export function resolveMediaUrl(path: string, source: PluginFileOpenerSource): string | null {
  const segments = path.replace(/^\/+/u, "").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;

  const encodedPath = segments.map(encodeURIComponent).join("/");
  switch (source.kind) {
    case "workspace": {
      if (source.environmentId !== null) {
        return `/api/v1/environments/${encodeURIComponent(source.environmentId)}/files/${encodedPath}`;
      }
      if (source.projectId === null) return null;
      const projectUrl = `/api/v1/projects/${encodeURIComponent(source.projectId)}`;
      const host = source.experimental_hostId;
      return host
        ? `${projectUrl}/hosts/${encodeURIComponent(host)}/files/${encodedPath}`
        : `${projectUrl}/files/${encodedPath}`;
    }
    case "host":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/host-files/${encodedPath}`;
    case "thread-storage":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/thread-storage/files/${encodedPath}`;
  }
}

export async function loadMedia(url: string, mime: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { credentials: "same-origin", signal });
  if (response.status === 413) throw new Error("This file is too large for BB to preview.");
  if (!response.ok) throw new Error(`BB could not read this file (HTTP ${response.status}).`);

  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type?.startsWith("audio/") || type?.startsWith("video/") || type === "application/ogg") {
    return response.blob();
  }
  if (type === "application/octet-stream") {
    return (await response.blob()).slice(0, undefined, mime);
  }
  throw new Error("BB did not return a media file.");
}
