// Ruling files and the root-pinned safe writer [A-19] [C-14].
//
// A ruling is a markdown file with a frontmatter block (unsigned in v1 [D16]). Every
// scalar in the frontmatter is JSON-encoded on one line, and JSON is valid YAML, so
// free text such as an instruction containing `---` or YAML-looking lines round-trips
// as a string without a YAML dependency.
//
// The writer pins the project root the way `serve` resolved it at filing (path plus
// dev and ino) and works through directory descriptors (see writeRuling). On Linux the
// same-user swap race is narrowed, not closed (see the accepted residual below); without
// /proc a path-based fallback leaves a wider window [D21].
//
// ACCEPTED SAME-UID RESIDUAL. A process running as the same user can rename a held
// directory out of the project. Node cannot openat, so the writer re-reads
// /proc/self/fd/N for every held directory descriptor (before the temp write, before
// the rename, and after it) and requires each to still be the expected path under the
// pinned root; on mismatch it unlinks what it wrote and fails. A move that lands
// between the last check and the rename syscall, or between the rename and the
// post-check, can still place one file outside the project before it is detected and
// removed. That window is NOT closed; it is an accepted same-uid residual.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export interface RulingOption {
  id: string;
  label: string;
}

export interface Ruling {
  decision_id: string;
  pick_id: string;
  revision: string;
  asking_thread: string;
  subject: string;
  options_shown: RulingOption[];
  picked: string;
  /** For instruction picks: the free-text instruction. */
  instruction?: string;
  ruled_by: "mk" | "vizier" | "auto";
  /** Set when ruled_by is vizier. */
  delegated_reason?: string;
  /** Set when ruled_by is auto: the evidence the card closed on. Never mk's words. */
  auto_evidence?: string;
  ruled_at: string;
  /** The ruling in words. */
  ruling: string;
  session_id?: string;
  source: string;
  supersedes?: string;
  /** Threads that mentioned the decision. */
  mentions?: string[];
  /** Card generations only (plan 1.3.8): the tasks task id, its key, and the generation number. */
  card_id?: string;
  card_key?: string;
  generation?: number;
}

export type RulingErrorCode =
  | "root-changed"
  | "symlink"
  | "not-directory"
  | "exists-different"
  | "bad-name"
  | "no-rulings";

export class RulingWriteError extends Error {
  constructor(
    readonly code: RulingErrorCode,
    message: string,
  ) {
    super(message);
  }
}

// ---- format ---------------------------------------------------------------------

const j = (v: unknown) => JSON.stringify(v);

export function renderRuling(r: Ruling): string {
  const lines = [
    "---",
    "ratification:",
    `  ruled_by: ${j(r.ruled_by)}`,
    ...(r.delegated_reason !== undefined ? [`  delegated_reason: ${j(r.delegated_reason)}`] : []),
    ...(r.auto_evidence !== undefined ? [`  auto_evidence: ${j(r.auto_evidence)}`] : []),
    `  ruled_at: ${j(r.ruled_at)}`,
    `  ruling: ${j(r.ruling)}`,
    `  transcribed_by: "autarch-home"`,
    ...(r.session_id !== undefined ? [`  session_id: ${j(r.session_id)}`] : []),
    `  source: ${j(r.source)}`,
    ...(r.supersedes !== undefined ? [`  supersedes: ${j(r.supersedes)}`] : []),
    "home:",
    `  decision_id: ${j(r.decision_id)}`,
    `  pick_id: ${j(r.pick_id)}`,
    `  revision: ${j(r.revision)}`,
    `  asking_thread: ${j(r.asking_thread)}`,
    ...(r.card_id !== undefined ? [`  card_id: ${j(r.card_id)}`] : []),
    ...(r.card_key !== undefined ? [`  card_key: ${j(r.card_key)}`] : []),
    ...(r.generation !== undefined ? [`  generation: ${j(r.generation)}`] : []),
    `  subject: ${j(r.subject)}`,
    `  options_shown: ${j(r.options_shown)}`,
    `  picked: ${j(r.picked)}`,
    ...(r.instruction !== undefined ? [`  instruction: ${j(r.instruction)}`] : []),
    ...(r.mentions !== undefined && r.mentions.length > 0 ? [`  mentions: ${j(r.mentions)}`] : []),
    "---",
    "",
    `# ${r.subject.replace(/\s+/g, " ").trim()}`,
    "",
    r.ruling.trim(),
    "",
  ];
  return lines.join("\n");
}

/** Parse what renderRuling wrote. Throws on anything else. */
export function parseRuling(text: string): Ruling {
  const lines = text.split("\n");
  if (lines[0] !== "---") throw new Error("ruling: missing frontmatter");
  const end = lines.indexOf("---", 1);
  if (end < 0) throw new Error("ruling: unterminated frontmatter");
  const blocks: Record<string, Record<string, unknown>> = {};
  let cur: Record<string, unknown> | null = null;
  for (const line of lines.slice(1, end)) {
    const head = /^([a-z_]+):$/.exec(line);
    if (head) {
      cur = blocks[head[1]!] = {};
      continue;
    }
    const kv = /^  ([a-z_]+): (.*)$/.exec(line);
    if (!kv || !cur) throw new Error(`ruling: unexpected frontmatter line ${j(line)}`);
    cur[kv[1]!] = JSON.parse(kv[2]!);
  }
  const rat = blocks.ratification;
  const home = blocks.home;
  if (!rat || !home) throw new Error("ruling: missing ratification or home block");
  const out: Ruling = {
    decision_id: home.decision_id as string,
    pick_id: home.pick_id as string,
    revision: home.revision as string,
    asking_thread: home.asking_thread as string,
    subject: home.subject as string,
    options_shown: home.options_shown as RulingOption[],
    picked: home.picked as string,
    ruled_by: rat.ruled_by as "mk" | "vizier" | "auto",
    ruled_at: rat.ruled_at as string,
    ruling: rat.ruling as string,
    source: rat.source as string,
  };
  if (home.instruction !== undefined) out.instruction = home.instruction as string;
  if (rat.delegated_reason !== undefined) out.delegated_reason = rat.delegated_reason as string;
  if (rat.auto_evidence !== undefined) out.auto_evidence = rat.auto_evidence as string;
  if (rat.session_id !== undefined) out.session_id = rat.session_id as string;
  if (rat.supersedes !== undefined) out.supersedes = rat.supersedes as string;
  if (home.card_id !== undefined) out.card_id = home.card_id as string;
  if (home.card_key !== undefined) out.card_key = home.card_key as string;
  if (home.generation !== undefined) out.generation = home.generation as number;
  if (home.mentions !== undefined) out.mentions = home.mentions as string[];
  return out;
}

// ---- paths ----------------------------------------------------------------------

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function slugify(subject: string): string {
  const s = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return s === "" ? "decision" : s;
}

export interface RulingTarget {
  scope: "project" | "estate";
  decision_id: string;
  subject: string;
  /** YYYY-MM-DD */
  date: string;
}

/** Path components under the trusted root, and the file name. */
export function rulingPath(t: RulingTarget): { dirs: string[]; file: string } {
  if (!SAFE_ID.test(t.decision_id)) throw new RulingWriteError("bad-name", `unsafe decision id ${j(t.decision_id)}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date)) throw new RulingWriteError("bad-name", `bad date ${j(t.date)}`);
  const file = `${t.date}-${slugify(t.subject)}-${t.decision_id}.md`;
  return { dirs: t.scope === "estate" ? ["rulings"] : ["docs", "decisions"], file };
}

/**
 * The trusted root for estate rulings, refused when no rulings directory is set.
 * Called at `file` time so the refusal is early.
 *
 * AUTARCH_RULINGS_DIR wins. AUTARCH_UQBAR_DIR is the old name, still read as a
 * fallback while installs change over. An empty value counts as unset.
 */
export function estateRoot(env: Record<string, string | undefined> = process.env): string {
  const dir = env.AUTARCH_RULINGS_DIR || env.AUTARCH_UQBAR_DIR;
  if (!dir) throw new RulingWriteError("no-rulings", "estate-wide decisions need a rulings directory (see G-1)");
  return dir;
}

// ---- the safe writer -----------------------------------------------------------

export interface PinnedRoot {
  path: string;
  /** Decimal strings, as saved at filing. */
  dev: string;
  ino: string;
  /** Filesystem UUID at filing, or null/absent when the filesystem has none (then a changed dev is never accepted). */
  fsid?: string | null;
}

/** Linux dev_t -> "major:minor", as /proc/self/mountinfo prints it. */
function majorMinor(dev: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major}:${minor}`;
}

function isBlockDeviceOf(real: string, dev: bigint): boolean {
  const st = statSync(real, { bigint: true });
  return st.isBlockDevice() && st.rdev === dev;
}

/**
 * The UUID of the block-device filesystem that `dev` names, or null. Only a mount whose source is a /dev block device
 * with an entry in /dev/disk/by-uuid counts: FUSE, overlay, tmpfs and network mounts have none, so they get null.
 */
export function fsUuidFrom(
  dev: bigint,
  mountinfo: string,
  byUuidDir: string,
  devPrefix = "/dev/",
  isBlockOf: (real: string, dev: bigint) => boolean = isBlockDeviceOf,
): string | null {
  const want = majorMinor(dev);
  for (const line of mountinfo.split("\n")) {
    const [pre, post] = line.split(" - ");
    if (post === undefined) continue;
    if (pre!.split(" ")[2] !== want) continue;
    const source = post.split(" ")[1];
    if (!source?.startsWith(devPrefix)) continue;
    try {
      const real = realpathSync(source);
      // The mount's source is only a label (tmpfs can carry "/dev/sda1"): it counts only when it really is the
      // block device whose number is this filesystem's st_dev.
      if (!isBlockOf(real, dev)) continue;
      for (const name of readdirSync(byUuidDir)) {
        if (realpathSync(join(byUuidDir, name)) === real) return name;
      }
    } catch {
      /* try the next mount of this device */
    }
  }
  return null;
}

const liveResolver = (dev: bigint): string | null => {
  try {
    return fsUuidFrom(dev, readFileSync("/proc/self/mountinfo", "utf8"), "/dev/disk/by-uuid");
  } catch {
    return null;
  }
};
let uuidResolver: (dev: bigint) => string | null = liveResolver;

/** Test seam: replace how a device number maps to a filesystem UUID; pass null to restore. */
export function setFsUuidResolverForTest(fn: ((dev: bigint) => string | null) | null): void {
  uuidResolver = fn ?? liveResolver;
}

/** The filesystem UUID for a pinned device number (decimal string), or null. */
export function fsUuidOfDev(dev: string): string | null {
  try {
    return uuidResolver(BigInt(dev));
  } catch {
    return null;
  }
}

/** Record a root's identity at filing. */
export function pinRoot(path: string): PinnedRoot {
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory()) throw new RulingWriteError("not-directory", `${path} is not a directory`);
  return { path, dev: String(st.dev), ino: String(st.ino), fsid: uuidResolver(st.dev) };
}

/**
 * Does `st` (taken from `root.path`) still identify the pinned root? The inode must match. The device number is
 * not stable: it is the kernel's minor number for the partition and can change across a reboot while the
 * directory is the same (one host went 259:5 -> 259:6, st_dev 66309 -> 66310). So a dev-only change is accepted when
 * the filesystem UUID pinned at filing is still the path's filesystem and the path resolves to itself (no symlink in
 * any component); a replaced directory has a new inode and is refused.
 */
function sameRoot(st: { dev: bigint; ino: bigint }, root: PinnedRoot): boolean {
  if (String(st.ino) !== root.ino) return false;
  // A pinned UUID is checked even when the device matches: after a reboot another filesystem can hold the old
  // device number.
  if (root.fsid && uuidResolver(st.dev) !== root.fsid) return false;
  if (String(st.dev) === root.dev) return true;
  // Only a pinned filesystem UUID that the path's filesystem still has makes a dev-only change a renumbering. With
  // no pinned UUID, or a filesystem without one (FUSE, overlay, tmpfs), another filesystem mounted at the path
  // whose root inode collides could pass, so there is no relaxation.
  if (!root.fsid || uuidResolver(st.dev) !== root.fsid) return false;
  try {
    return realpathSync(root.path) === root.path;
  } catch {
    return false;
  }
}

function checkRoot(root: PinnedRoot, when: string): void {
  let st;
  try {
    st = lstatSync(root.path, { bigint: true });
  } catch {
    throw new RulingWriteError("root-changed", `project root changed ${when}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory() || !sameRoot(st, root)) {
    throw new RulingWriteError("root-changed", `project root changed ${when}`);
  }
}

export type WriteOutcome = { path: string; written: boolean };

// Node has no openat. On Linux `/proc/self/fd/N/name` resolves `name` relative to the
// directory that descriptor N holds, whatever the path that directory was opened by
// has since become, so every step below is anchored to a descriptor whose identity was
// verified with fstat. Each directory is opened O_NOFOLLOW|O_DIRECTORY, so a symlink
// in the final position is refused by the kernel rather than by a prior lstat. Where
// /proc is not available (macOS) the steps fall back to paths and the same-user swap
// window between steps stays open; that residual is stated in the README [D21].
const PROC_FD = existsSync("/proc/self/fd");

function at(fd: number, dirPath: string, name: string): string {
  return PROC_FD ? `/proc/self/fd/${fd}/${name}` : join(dirPath, name);
}

/** Held directory descriptors and the paths they must still resolve to. */
interface Held {
  fd: number;
  expected: string;
}

function assertHeld(held: Held[], when: string): void {
  if (!PROC_FD) return;
  for (const h of held) {
    let p: string;
    try {
      p = readlinkSync(`/proc/self/fd/${h.fd}`);
    } catch {
      throw new RulingWriteError("root-changed", `a held directory could not be verified ${when}`);
    }
    if (p !== h.expected) throw new RulingWriteError("root-changed", `a held directory moved out of place ${when}`);
  }
}

function sameIdentity(fd: number, root: PinnedRoot): boolean {
  const st = fstatSync(fd, { bigint: true });
  return st.isDirectory() && sameRoot(st, root);
}

function openRoot(root: PinnedRoot, when: string): number {
  let fd: number;
  try {
    fd = openSync(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new RulingWriteError("root-changed", `project root changed ${when}`);
  }
  if (!sameIdentity(fd, root)) {
    closeSync(fd);
    throw new RulingWriteError("root-changed", `project root changed ${when}`);
  }
  return fd;
}

/** Open (creating when missing) `comp` under the directory held by `parent`. */
function openChildDir(parent: number, parentPath: string, comp: string): number {
  const p = at(parent, parentPath, comp);
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return openSync(p, flags);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && attempt === 0) {
        try {
          mkdirSync(p, { mode: 0o755 });
        } catch (m) {
          if ((m as NodeJS.ErrnoException).code !== "EEXIST") throw m;
        }
        continue;
      }
      if (code === "ELOOP" || code === "ENOTDIR") {
        const st = lstatSync(p, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) throw new RulingWriteError("symlink", `${join(parentPath, comp)} is a symlink; refusing to write through it`);
        throw new RulingWriteError("not-directory", `${join(parentPath, comp)} is not a directory`);
      }
      throw e;
    }
  }
  throw new RulingWriteError("not-directory", `${join(parentPath, comp)} could not be opened`);
}

/**
 * Write `content` at root/dirs.../file through the pinned root. Idempotent: the same
 * path with the same bytes is a no-op; the same path with different bytes is refused.
 */
export function writeRuling(root: PinnedRoot, dirs: string[], file: string, content: string): WriteOutcome {
  if (!/^[A-Za-z0-9._-]+$/.test(file) || file.startsWith(".")) throw new RulingWriteError("bad-name", `unsafe file name ${j(file)}`);
  for (const d of dirs) {
    if (!/^[A-Za-z0-9._-]+$/.test(d) || d === "." || d === "..") throw new RulingWriteError("bad-name", `unsafe directory ${j(d)}`);
  }
  const fds: number[] = [];
  const held: Held[] = [];
  try {
    // 1. the saved root, opened without following and checked by identity
    let cur = openRoot(root, "since filing");
    fds.push(cur);
    if (PROC_FD) held.push({ fd: cur, expected: readlinkSync(`/proc/self/fd/${cur}`) });
    // 2. walk one component at a time, each opened relative to the verified parent
    let dir = root.path;
    for (const comp of dirs) {
      cur = openChildDir(cur, dir, comp);
      fds.push(cur);
      dir = join(dir, comp);
      if (PROC_FD) held.push({ fd: cur, expected: join(held[held.length - 1].expected, comp) });
    }
    const target = join(dir, file);
    const bytes = Buffer.from(content, "utf8");
    // existing file: opened no-follow relative to the directory descriptor
    let efd: number | undefined;
    try {
      efd = openSync(at(cur, dir, file), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ELOOP") throw new RulingWriteError("symlink", `${target} exists and is not a regular file`);
      if (code !== "ENOENT") throw e;
    }
    if (efd !== undefined) {
      try {
        if (!fstatSync(efd).isFile()) throw new RulingWriteError("symlink", `${target} exists and is not a regular file`);
        if (readFileSync(efd).equals(bytes)) {
          // identical file: success needs the same held-fd and root checks as a write
          assertHeld(held, "before reporting the existing ruling");
          checkRoot(root, "before reporting the existing ruling");
          assertHeld(held, "at the end of the check");
          return { path: target, written: false };
        }
        throw new RulingWriteError("exists-different", `${target} exists with different content`);
      } finally {
        closeSync(efd);
      }
    }
    // 3. temp file, no follow, exclusive; fsync; rename inside the verified directory
    const tmpName = `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const tmp = at(cur, dir, tmpName);
    assertHeld(held, "before the temp write");
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o644);
    try {
      try {
        writeSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      assertHeld(held, "before the rename");
      renameSync(tmp, at(cur, dir, file));
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        /* already gone */
      }
      throw e;
    }
    const unwind = (e: unknown): never => {
      try {
        unlinkSync(at(cur, dir, file));
      } catch {
        /* already gone */
      }
      throw e;
    };
    try {
      assertHeld(held, "after the rename");
      fsyncSync(cur);
      // 4. the root path must still name the same directory, and every held fd must
      // still be where it was; this is the last fs call, so a later move is the residual
      checkRoot(root, "during the write");
      assertHeld(held, "at the end of the write");
    } catch (e) {
      unwind(e);
    }
    return { path: target, written: true };
  } finally {
    for (const f of fds) {
      try {
        closeSync(f);
      } catch {
        /* closed */
      }
    }
  }
}
