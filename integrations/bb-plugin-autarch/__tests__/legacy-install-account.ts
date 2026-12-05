import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Model the installer's account lookups with the fixture's home and actual UID.
// Only a temporary script copy sees this account, and still runs with the
// caller's permissions. The original script keeps its fixed system PATH.
export function copyLegacyInstaller(source: string, destination: string, root: string): void {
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

  const lines = readFileSync(source, "utf8").split("\n");
  const systemPath = "export PATH=/usr/local/bin:/usr/bin:/bin";
  const pathIndex = lines.indexOf(systemPath);
  if (pathIndex < 0 || pathIndex !== lines.lastIndexOf(systemPath)) {
    throw new Error("Expected one fixed PATH in the legacy installer");
  }
  lines[pathIndex] = 'export PATH="$HOME/account-bin:/usr/local/bin:/usr/bin:/bin"';
  writeFileSync(destination, lines.join("\n"));
}
