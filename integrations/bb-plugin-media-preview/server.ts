import type { BbPluginApi } from "@get-bb/plugin-sdk";

// A server entry is required by BB's plugin loader. File access stays with BB.
export default function plugin(_bb: BbPluginApi) {}
