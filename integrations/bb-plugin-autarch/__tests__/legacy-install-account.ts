import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Model the installer's account lookups with the fixture's home and actual UID.
// The installer keeps its production account checks. Only these test children
// see the synthetic account, and they still run with the caller's permissions.
export function legacyInstallPath(root: string): string {
  const bin = join(root, "account-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "getent"), `#!/bin/sh
if [ "$#" = 2 ] && [ "$1 $2" = "passwd mk" ]; then
  printf 'mk:x:%s:%s:fixture:%s:/bin/sh\\n' "$(/usr/bin/id -u)" "$(/usr/bin/id -g)" "$HOME"
  exit 0
fi
exec /usr/bin/getent "$@"
`, { mode: 0o755 });
  writeFileSync(join(bin, "id"), `#!/bin/sh
case "$#" in
  1) if [ "$1" = -un ]; then printf 'mk\\n'; exit 0; fi ;;
  2) if [ "$1 $2" = "-u mk" ]; then exec /usr/bin/id -u; fi ;;
esac
exec /usr/bin/id "$@"
`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}
