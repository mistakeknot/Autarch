// Who asked for an update, and the optional qualification reference that came with the request.
// Pure functions with no node imports, so the panel bundle and the server share one set of bounds.
//
// The caller comes only from the RPC handler context the host builds (`experimental_caller`); it is
// never read from the request input and never names a person. A missing or malformed context is
// `unknown`. The bounds below match the update runner's cross-repository contract.

export type UpdateCaller = { kind: "client" } | { kind: "plugin"; pluginId: string } | { kind: "unknown" };

/** 1 to 128 ASCII letters, digits and . - _ : @ / + (no spaces, no control characters, no trailing newline). */
export const PLUGIN_ID_PATTERN = /^[A-Za-z0-9._:@/+-]{1,128}$/;
/** 1 to 256 printable ASCII characters, space excluded (codes 33 to 126). */
export const QUALIFICATION_REF_PATTERN = /^[\x21-\x7e]{1,256}$/;
export const QUALIFICATION_REF_MAX = 256;
export const QUALIFICATION_REF_ERROR = "the migration qualification reference must be 1 to 256 printable ASCII characters with no spaces";

export const UNKNOWN_CALLER: UpdateCaller = { kind: "unknown" };

export const validPluginId = (v: unknown): v is string => typeof v === "string" && PLUGIN_ID_PATTERN.test(v);
export const validQualificationRef = (v: unknown): v is string => typeof v === "string" && QUALIFICATION_REF_PATTERN.test(v);

/** A caller as stored or as the host attested it, or `unknown` when it is absent or malformed in any way. */
export function normalizeCaller(v: unknown): UpdateCaller {
  try {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return UNKNOWN_CALLER;
    const o = v as Record<string, unknown>;
    if (o.kind === "client") return o.pluginId === undefined ? { kind: "client" } : UNKNOWN_CALLER;
    if (o.kind === "plugin") return validPluginId(o.pluginId) ? { kind: "plugin", pluginId: o.pluginId } : UNKNOWN_CALLER;
    return UNKNOWN_CALLER;
  } catch {
    return UNKNOWN_CALLER;
  }
}

/** The caller from the host's RPC handler context; anything but a well-formed `experimental_caller` is unknown. */
export function callerFromHandlerContext(ctx: unknown): UpdateCaller {
  try {
    if (typeof ctx !== "object" || ctx === null) return UNKNOWN_CALLER;
    return normalizeCaller((ctx as Record<string, unknown>).experimental_caller);
  } catch {
    return UNKNOWN_CALLER;
  }
}
