import { definePluginApp, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { loadMedia, mediaFormats, resolveMediaUrl } from "./media-source.ts";

type MediaFormat = (typeof mediaFormats)[keyof typeof mediaFormats];
type PreviewState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "error"; message: string };

function MediaPlayer({ path, url, format }: { path: string; url: string; format: MediaFormat }) {
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const [loop, setLoop] = useState(false);
  const [playbackError, setPlaybackError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void loadMedia(url, format.mime, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setState({ status: "ready", url: objectUrl });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : "The file could not be loaded.";
      setState({ status: "error", message });
    });
    return () => {
      controller.abort();
      if (objectUrl !== undefined) URL.revokeObjectURL(objectUrl);
    };
  }, [url, format.mime]);

  if (state.status === "loading") return <p className="p-4 text-sm" role="status">Loading media…</p>;
  if (state.status === "error") return <p className="p-4 text-sm" role="alert">{state.message}</p>;

  const Player = format.element;
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 overflow-auto p-4">
      <Player
        aria-label={path}
        className="min-h-0 w-full max-w-full flex-initial"
        controls
        loop={loop}
        playsInline={format.element === "video" ? true : undefined}
        preload="metadata"
        src={state.url}
        onError={() => setPlaybackError(
          "This browser could not play the file. Its codec or container may be unsupported, or the file may be damaged.",
        )}
      />
      {playbackError ? (
        <p className="text-sm" role="alert">{playbackError}</p>
      ) : (
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <input type="checkbox" checked={loop} onChange={(event) => setLoop(event.currentTarget.checked)} />
          Loop
        </label>
      )}
    </div>
  );
}

function MediaFileOpener({ path, source, Original }: PluginFileOpenerProps) {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const format = Object.hasOwn(mediaFormats, extension)
    ? mediaFormats[extension as keyof typeof mediaFormats]
    : undefined;
  const url = resolveMediaUrl(path, source);
  if (!format || !url) return <Original />;

  return <MediaPlayer key={url} path={path} url={url} format={format} />;
}

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "media",
    title: "Media player",
    extensions: Object.keys(mediaFormats),
    component: MediaFileOpener,
  });
});
