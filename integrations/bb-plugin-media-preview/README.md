# BB media preview

A standalone BB file opener for WAV, MP3, Ogg, FLAC, M4A, MP4, WebM, and MOV.
Open a supported file in BB's file panel, or choose **Open with → Media player**.
Use the browser's play and seek controls and select **Loop** to repeat the file.

## Build and try in a test instance

From this directory, use Node.js 22 and a BB instance compatible with the
SDK version declared in the manifest. Point the BB CLI at your test instance
before running these commands.

```sh
npm ci
npm test
npm run typecheck
bb plugin build
bb plugin install "$PWD"
```

The plugin uses the same host-mediated file reads as BB's built-in PDF opener.
The browser buffers each file before playback, so BB's file-read limits apply.
Playback depends on the viewing browser's container and codec support. A
recognized extension alone does not guarantee playback.
