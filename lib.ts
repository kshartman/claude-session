// --- types ---

// VERSION is canonical in the VERSION file; `bun run build` syncs this constant
// via scripts/sync-version.ts. Edit the VERSION file, not this line.
export const VERSION = "1.15.0";
export const SCHEMA_VERSION = 2;

export type SessionState = "WORKING" | "WAITING" | "IDLE" | "DEAD";

export interface SessionRecord {
  _v: number;
  session_id: string;
  machine: string;
  project_path: string;
  project_name: string;
  started_at: Date;
  updated_at: Date;
  message_count: number;
  title: string | null;
  agent_name: string | null;
  tag: string | null;
  state: SessionState | null;
  tmux_session: string | null;
  summary: string | null;
  synced_at: Date;
  deleted_at: Date | null;
}

/**
 * One per host, upserted by every `cs sync` (collection "hosts"), so a host
 * with no sessions is still known to `update --all`.
 */
export interface HostRecord {
  /** getHostname() of that host — the same value as SessionRecord.machine. */
  host: string;
  /** When that host last ran `cs sync`. */
  last_seen: Date;
  /** The cs VERSION it ran. */
  version: string;
  /** process.platform, e.g. "linux" or "darwin". */
  platform: string;
}

export interface CsConfig {
  mongoUri: string;
  showDetachHint?: boolean;
  listFQDN?: boolean;
  noCron?: boolean;
  remotePath?: string;
  repoUrl?: string;
  mirrorUrl?: string;
  agentKeyTimeout?: number;
  agentKeyFile?: string;
  hostname?: string;
}

// --- config ---

import { readFileSync, existsSync } from "fs";
import { join } from "path";

/** Where cs, bun, tmux and claude live when a non-login shell's PATH lacks them. */
export const DEFAULT_REMOTE_PATH = "$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin";
import { homedir, hostname as osHostname } from "os";

const CONFIG_DIR = join(homedir(), ".config", "cs");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export function loadConfig(): CsConfig {
  if (!existsSync(CONFIG_PATH)) {
    throw new ConfigError(
      `Config not found at ${CONFIG_PATH}\n\n` +
        `Create it with:\n` +
        `  mkdir -p ~/.config/cs\n` +
        `  cat > ~/.config/cs/config.json << 'EOF'\n` +
        `  {\n` +
        `    "mongoUri": "mongodb://claude:<password>@your-mongo-host:27017/claude?authMechanism=SCRAM-SHA-256&tls=true"\n` +
        `  }\n` +
        `  EOF\n` +
        `  chmod 600 ~/.config/cs/config.json`
    );
  }

  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, "utf-8");
  } catch {
    throw new ConfigError(`Cannot read config at ${CONFIG_PATH}`);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ConfigError(`Invalid JSON in ${CONFIG_PATH}`);
  }

  if (typeof parsed["mongoUri"] !== "string" || !parsed["mongoUri"]) {
    throw new ConfigError(`Missing "mongoUri" in ${CONFIG_PATH}`);
  }

  return {
    mongoUri: parsed["mongoUri"],
    showDetachHint: parsed["showDetachHint"] === true,
    listFQDN: parsed["listFQDN"] !== false,
    noCron: parsed["noCron"] === true,
    // "" means unset: an empty remotePath must never reach PATH as an empty element.
    remotePath: typeof parsed["remotePath"] === "string" && parsed["remotePath"].trim()
      ? parsed["remotePath"]
      : DEFAULT_REMOTE_PATH,
    repoUrl: typeof parsed["repoUrl"] === "string" ? parsed["repoUrl"] : undefined,
    mirrorUrl: typeof parsed["mirrorUrl"] === "string" && parsed["mirrorUrl"] ? parsed["mirrorUrl"] : undefined,
    agentKeyTimeout: typeof parsed["agentKeyTimeout"] === "number" ? parsed["agentKeyTimeout"] : 28800,
    agentKeyFile: typeof parsed["agentKeyFile"] === "string" ? parsed["agentKeyFile"] : undefined,
    hostname: typeof parsed["hostname"] === "string" ? parsed["hostname"] : undefined,
  };
}

export function getHostname(config: CsConfig): string {
  return config.hostname ?? osHostname();
}

/**
 * Host spellings to try when SSHing to a machine, in order. A record's
 * `machine` may be an FQDN, and some hosts register themselves uppercase
 * (Windows DNS), so try the stored form, lowercase, then the short name.
 */
export function sshHostCandidates(host: string): string[] {
  const short = host.split(".")[0]!;
  const candidates = [host, host.toLowerCase()];
  if (short !== host) candidates.push(short, short.toLowerCase());
  return [...new Set(candidates)];
}

/** Hosts `update --all` skips once they have not synced for this long. */
export const FLEET_MAX_AGE_DAYS = 30;

/**
 * Remote hosts for `update --all`: registered hosts seen since `cutoff`, plus
 * hosts that have sessions but no registration yet (still on a cs that
 * predates the hosts collection). Registered hosts older than the cutoff are
 * returned as `stale` instead. Excludes the local host; case-insensitive.
 */
export function fleetHosts(
  known: {
    registered: readonly Pick<HostRecord, "host" | "last_seen">[];
    sessionHosts: readonly string[];
    local: string;
  },
  cutoff: Date
): { targets: string[]; stale: string[] } {
  const key = (h: string): string => h.toLowerCase();
  const local = key(known.local);
  const registered = new Set(known.registered.map((r) => key(r.host)));
  const targets = new Map<string, string>();
  const stale: string[] = [];
  for (const r of known.registered) {
    if (key(r.host) === local) continue;
    if (r.last_seen.getTime() < cutoff.getTime()) stale.push(r.host);
    else targets.set(key(r.host), r.host);
  }
  for (const h of known.sessionHosts) {
    if (key(h) !== local && !registered.has(key(h))) targets.set(key(h), h);
  }
  const byName = (a: string, b: string): number => a.localeCompare(b);
  return { targets: [...targets.values()].sort(byName), stale: stale.sort(byName) };
}

/** Pull a semver out of `cs version` output ("cs v1.9.1" → "1.9.1"). */
export function parseVersionOutput(output: string): string | null {
  return output.match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1] ?? null;
}

/** First non-empty line, trimmed and capped — for surfacing an error reason. */
export function firstLine(text: string, max = 72): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** The hash from `sha256sum`-format text, lowercased; null if it isn't a sha256 hex digest. */
export function parseChecksum(text: string): string | null {
  const hash = (text.trim().split(/\s+/)[0] ?? "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

export type ChecksumCheck =
  | { ok: true; hash: string }
  | { ok: false; reason: string };

function urlHost(url: string): string | null {
  return URL.canParse(url) ? new URL(url).host.toLowerCase() : null;
}

/**
 * Why `mirrorUrl` can't serve as an independent second origin for the bundle
 * checksum, or null if it can. A mirror on the primary's host adds no
 * protection, so it is rejected rather than silently counted as a second vote.
 */
export function mirrorUrlProblem(primaryUrl: string, mirrorUrl: string): string | null {
  const mirrorHost = urlHost(mirrorUrl);
  if (!mirrorHost) return `mirror URL is not a valid URL: ${mirrorUrl}`;
  if (mirrorHost === urlHost(primaryUrl)) {
    return `mirror is on the same host as the primary (${mirrorHost}), so it is not an independent check`;
  }
  return null;
}

/** Both origins must publish the same well-formed checksum for it to be trusted. */
export function crossCheckChecksums(primaryText: string, mirrorText: string): ChecksumCheck {
  const primary = parseChecksum(primaryText);
  if (!primary) return { ok: false, reason: "primary checksum is missing or malformed" };
  const mirror = parseChecksum(mirrorText);
  if (!mirror) return { ok: false, reason: "mirror checksum is missing or malformed" };
  if (primary !== mirror) {
    return { ok: false, reason: `origins disagree\n  primary ${primary}\n  mirror  ${mirror}` };
  }
  return { ok: true, hash: primary };
}

export function hostnameVariants(name: string): string[] {
  const short = name.split(".")[0]!;
  return short === name ? [] : [short];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function redactUri(uri: string): string {
  return uri.replace(/:\/\/([^:]+):([^@]+)@/, "://$1:***@");
}

// --- colors ---

/**
 * Color only when both output streams are terminals, so escape codes never
 * land in a pipe, log, or capture. NO_COLOR (any non-empty value) always
 * disables; FORCE_COLOR (non-empty, not "0") enables it for pipes such as
 * `cs list | less -R`.
 */
export function colorEnabled(
  env: Readonly<Record<string, string | undefined>>,
  stdoutTTY: boolean,
  stderrTTY: boolean
): boolean {
  if (env["NO_COLOR"]) return false;
  const force = env["FORCE_COLOR"];
  if (force && force !== "0") return true;
  return stdoutTTY && stderrTTY;
}

const NO_COLOR = !colorEnabled(
  process.env,
  process.stdout.isTTY === true,
  process.stderr.isTTY === true
);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
} as const;

function c(code: keyof typeof ANSI, text: string): string {
  if (NO_COLOR) return text;
  return `${ANSI[code]}${text}${ANSI.reset}`;
}

export function bold(text: string): string {
  return c("bold", text);
}
export function dim(text: string): string {
  return c("dim", text);
}
export function red(text: string): string {
  return c("red", text);
}
export function green(text: string): string {
  return c("green", text);
}
export function yellow(text: string): string {
  return c("yellow", text);
}
export function blue(text: string): string {
  return c("blue", text);
}
export function magenta(text: string): string {
  return c("magenta", text);
}
export function cyan(text: string): string {
  return c("cyan", text);
}

const MACHINE_COLORS: Array<keyof typeof ANSI> = [
  "cyan",
  "magenta",
  "blue",
  "yellow",
  "green",
];

const machineColorCache = new Map<string, keyof typeof ANSI>();
let nextColorIdx = 0;

export function machineColor(machine: string): string {
  let color = machineColorCache.get(machine);
  if (!color) {
    color = MACHINE_COLORS[nextColorIdx % MACHINE_COLORS.length]!;
    machineColorCache.set(machine, color);
    nextColorIdx++;
  }
  return c(color, machine);
}

export function stateColor(state: SessionState | null): string {
  if (!state) return dim("NONE");
  switch (state) {
    case "WORKING":
      return green(state);
    case "WAITING":
      return yellow(state);
    case "IDLE":
      return dim(state);
    case "DEAD":
      return red(state);
  }
}

export function staleText(text: string, updatedAt: Date): string {
  const ageMs = Date.now() - updatedAt.getTime();
  const staleThreshold = 24 * 60 * 60 * 1000; // 24 hours
  return ageMs > staleThreshold ? dim(text) : text;
}

// --- time formatting ---

export function relativeTime(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return date.toISOString().slice(0, 10);
}

// --- size formatting ---

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)}K`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)}M`;
  return `${(mb / 1024).toFixed(1)}G`;
}

// --- path decoding ---

export function decodePathHash(hash: string): string {
  // e.g. "-home-user-projects-myapp" → "/home/user/projects/myapp"
  // The hash replaces "/" with "-" and "." with "-"
  // We need to reconstruct — replace leading "-" with "/", then remaining "-" with "/"
  // But this is lossy (hyphens in actual dir names). So we validate against filesystem.
  if (!hash.startsWith("-")) return hash;
  return hash.replace(/^-/, "/").replace(/-/g, "/");
}

export function encodePathHash(projectPath: string): string {
  // Inverse of Claude's encoding: drop the leading "/", then "/" and "." → "-".
  // Lossy (real hyphens are indistinguishable) — decode validates against disk.
  return `-${projectPath.slice(1).replace(/[/.]/g, "-")}`;
}

export function findValidProjectPath(hash: string): string | null {
  const naive = decodePathHash(hash);
  if (existsSync(naive)) return naive;

  // Try common patterns where "-" might be "." (e.g., "example-com" → "example.com")
  // Walk segments and try "." replacements
  const segments = hash.slice(1).split("-"); // remove leading "-"
  return tryReconstruct(segments, 0, "");
}

function tryReconstruct(
  segments: string[],
  idx: number,
  current: string
): string | null {
  if (idx >= segments.length) {
    return current && existsSync(current) ? current : null;
  }

  const seg = segments[idx]!;

  // Try appending as a new path segment. A valid full path implies every parent
  // directory exists, so prune this branch when `current` (the parent) doesn't —
  // this collapses the worst-case O(3^n) search and never drops a real solution.
  if (!current || existsSync(current)) {
    const asSegment = current ? `${current}/${seg}` : `/${seg}`;
    const result1 = tryReconstruct(segments, idx + 1, asSegment);
    if (result1) return result1;
  }

  // Try joining with previous segment via "." (e.g., example.com)
  if (current) {
    const asDot = `${current}.${seg}`;
    const result2 = tryReconstruct(segments, idx + 1, asDot);
    if (result2) return result2;
  }

  // Try joining with previous segment via "-" (e.g., my-project)
  if (current) {
    const asHyphen = `${current}-${seg}`;
    const result3 = tryReconstruct(segments, idx + 1, asHyphen);
    if (result3) return result3;
  }

  return null;
}

// --- jsonl parsing ---

export interface JsonlParseResult {
  messageCount: number;
  title: string | null;
  sessionName: string | null;
  startedAt: Date | null;
}

/**
 * Text Claude Code writes as a "user" line that the human never typed: the
 * slash-command echo, its output, and the caveat a /clear session starts with.
 */
const SYNTHETIC_USER_PREFIXES = [
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<local-command-caveat>",
  "<local-command-stdout>",
  "<local-command-stderr>",
];

/**
 * The text of a user line the human actually typed, or null. Skips lines
 * flagged `isMeta` (the /clear caveat) or `isCompactSummary` (the "This session
 * is being continued…" summary /compact writes), and slash-command plumbing,
 * so a session started by /clear or /compact is titled by its first real
 * prompt instead of boilerplate.
 */
function humanMessageText(obj: Record<string, unknown>): string | null {
  if (obj["isMeta"] === true || obj["isCompactSummary"] === true) return null;
  const message = obj["message"];
  if (typeof message !== "object" || message === null) return null;
  const content = (message as Record<string, unknown>)["content"];
  let text: string | null = null;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // content can be an array of blocks; take the first text block
    for (const block of content) {
      if (typeof block === "object" && block !== null) {
        const t = (block as Record<string, unknown>)["text"];
        if (typeof t === "string") {
          text = t;
          break;
        }
      }
    }
  }
  if (text === null) return null;
  const head = text.trimStart();
  if (head.length === 0 || SYNTHETIC_USER_PREFIXES.some((p) => head.startsWith(p))) return null;
  return text;
}

export async function parseSessionJsonl(
  filePath: string
): Promise<JsonlParseResult> {
  let messageCount = 0;
  let title: string | null = null;
  let sessionName: string | null = null;
  let startedAt: Date | null = null;

  const processLine = (line: string): void => {
    if (line.trim().length === 0) return;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;

      // Count user and assistant messages (not tool results, not snapshots)
      if (obj["type"] === "user" || obj["type"] === "assistant") {
        messageCount++;
      }

      // Extract session name set via /rename (stored as agentName)
      if (typeof obj["agentName"] === "string" && obj["agentName"]) {
        sessionName = obj["agentName"];
      }

      // Extract first human message as title
      if (title === null && obj["type"] === "user") {
        const text = humanMessageText(obj);
        if (text !== null) title = text.slice(0, 80);
      }

      // Extract earliest timestamp
      if (obj["timestamp"] && typeof obj["timestamp"] === "string") {
        const ts = new Date(obj["timestamp"] as string);
        if (!isNaN(ts.getTime()) && (!startedAt || ts < startedAt)) {
          startedAt = ts;
        }
      }
    } catch {
      // Malformed line — skip silently
    }
  };

  // Stream line-by-line to keep peak memory low on large sessions (thousands
  // of messages). The final buffer chunk may be a partial tail line written
  // mid-race; processLine skips it if it fails to parse.
  const reader = Bun.file(filePath).stream().getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
  buffer += decoder.decode();
  processLine(buffer);

  return { messageCount, title, sessionName, startedAt };
}

// --- summary reading ---

export async function readSummary(
  projectDir: string,
  sessionId: string
): Promise<string | null> {
  const summaryPath = join(
    projectDir,
    sessionId,
    "session-memory",
    "summary.md"
  );
  try {
    const content = await Bun.file(summaryPath).text();
    return content.slice(0, 200) || null;
  } catch {
    return null;
  }
}

// --- state detection ---

export function detectState(paneContent: string): SessionState | null {
  const lines = paneContent.trim().split("\n");
  const lastLines = lines.slice(-15).join("\n");

  // WORKING takes priority — if there's an active spinner, Claude is generating
  // even if a prompt (❯) is also visible on screen
  if (/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◑◒◓⣾⣽⣻⢿⡿⣟⣯⣷]/.test(lastLines)) {
    return "WORKING";
  }

  // WORKING: "Running…", "Infusing…", "Thinking…" etc
  if (/\w+…/.test(lastLines)) {
    return "WORKING";
  }

  // WORKING: streaming ellipsis
  if (/\.\.\.$/.test(lastLines.trim())) {
    return "WORKING";
  }

  // WAITING: Claude is asking for permission
  if (
    /\b(allow|deny|yes\/no|y\/n|\[Y\/n\]|\[y\/N\]|permission|approve)\b/i.test(
      lastLines
    )
  ) {
    return "WAITING";
  }

  // WAITING: Claude prompt waiting for user input (❯ on its own line)
  if (/^❯\s*$/m.test(lastLines)) {
    return "WAITING";
  }

  // IDLE: has content but nothing active
  if (lastLines.trim().length > 0) {
    return "IDLE";
  }

  return null;
}

// --- prefix matching ---

export function matchPrefix<T extends { session_id: string }>(
  records: T[],
  prefix: string
): T[] {
  return records.filter((r) => r.session_id.startsWith(prefix));
}

/**
 * When ambiguous matches all belong to one project, return them newest first
 * (the pick order for `cs attach`); null when they span projects.
 */
export function sameProjectCandidates<T extends { project_name: string; updated_at: Date }>(
  records: T[]
): T[] | null {
  const first = records[0];
  if (!first || records.some((r) => r.project_name !== first.project_name)) return null;
  return [...records].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());
}

/**
 * Parse a 1-based pick from a numbered list. Empty input selects the default
 * (index 0). Returns the 0-based index, or null for anything out of range.
 */
export function parsePickChoice(answer: string, count: number): number | null {
  const trimmed = answer.trim();
  if (trimmed === "") return count > 0 ? 0 : null;
  if (!/^\d+$/.test(trimmed)) return null;
  const n = parseInt(trimmed, 10);
  return n >= 1 && n <= count ? n - 1 : null;
}

export function shortId(sessionId: string): string {
  return sessionId.slice(0, 8);
}

// --- table formatting ---

export function padRight(str: string, len: number): string {
  // Strip ANSI codes for length calculation
  const visible = str.replace(/\x1b\[[0-9;]*m/g, "");
  const pad = Math.max(0, len - visible.length);
  return str + " ".repeat(pad);
}

export function formatTable(
  headers: string[],
  rows: string[][],
  colWidths: number[]
): string {
  const headerLine = headers
    .map((h, i) => padRight(bold(h), colWidths[i]!))
    .join("  ");
  const separator = colWidths.map((w) => "─".repeat(w)).join("──");
  const dataLines = rows.map((row) =>
    row.map((cell, i) => padRight(cell, colWidths[i]!)).join("  ")
  );
  return [headerLine, separator, ...dataLines].join("\n");
}

// --- shell quoting ---

export function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** An absolute dir, or one under $HOME, with no characters a double-quoted shell word would act on. */
const SAFE_PATH_DIR = /^(\/|\$HOME(\/|$))[A-Za-z0-9._\/+@-]*$/;

/**
 * remotePath split into dirs safe to splice into a double-quoted shell word.
 * A leading `~/` becomes `$HOME/` (tilde does not expand inside quotes). Empty
 * elements are dropped; relative or unsafe ones come back in `rejected` so the
 * caller can warn instead of silently changing PATH.
 */
export function remotePathDirs(remotePath: string): { dirs: string[]; rejected: string[] } {
  const dirs: string[] = [];
  const rejected: string[] = [];
  for (const raw of remotePath.split(":")) {
    const entry = raw.trim().replace(/^~(?=\/|$)/, "$HOME");
    if (!entry) continue;
    if (SAFE_PATH_DIR.test(entry)) {
      if (!dirs.includes(entry)) dirs.push(entry);
    } else {
      rejected.push(raw);
    }
  }
  return { dirs, rejected };
}

/**
 * A POSIX shell statement that APPENDS each dir to PATH, skipping any already
 * on PATH or missing on the host. Appending keeps the system and dotfiles
 * order in front, so a same-named file in a user-writable dir never shadows a
 * system command; `${PATH:+...}` keeps an empty PATH from gaining an empty
 * element. Ends in `export PATH` so it is a complete statement to join with `;`.
 */
export function pathAppendStatement(dirs: readonly string[]): string {
  if (dirs.length === 0) return "export PATH";
  const words = dirs.map((d) => `"${d}"`).join(" ");
  return `for _cs_d in ${words}; do case ":$PATH:" in *":$_cs_d:"*) ;; *) if [ -d "$_cs_d" ]; then PATH="\${PATH:+$PATH:}$_cs_d"; fi ;; esac; done; unset _cs_d; export PATH`;
}

/**
 * The command a host runs to purge its share of a confirmed purge: the exact
 * session IDs the user saw and confirmed, via single-target purge — never a
 * pattern, so the remote can't re-evaluate a filter and widen the set.
 * CS_NO_REMOTE=1 stops the remote from fanning out over SSH in turn.
 * `pathSetup` is a complete statement (see pathAppendStatement).
 */
export function remotePurgeCommand(pathSetup: string, sessionIds: readonly string[]): string {
  return `${pathSetup}; CS_NO_REMOTE=1 cs purge --yes ${sessionIds.map(shellQuote).join(" ")}`;
}

/** Records grouped by `machine`, hosts in sorted order. */
export function groupByMachine<T extends { machine: string }>(records: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const r of [...records].sort((a, b) => a.machine.localeCompare(b.machine))) {
    const g = groups.get(r.machine) ?? [];
    g.push(r);
    groups.set(r.machine, g);
  }
  return groups;
}

/**
 * The tmux session purge may kill for this record: its own tmux_session, and
 * only while sync marks it running (sync sets tmux_session only for the one
 * session that owns a tmux session — see tmuxOwners). Never derived from the
 * name, which duplicates share.
 */
export function tmuxToKill(s: Pick<SessionRecord, "tmux_session" | "state">): string | null {
  return s.tmux_session && isRunning(s) ? s.tmux_session : null;
}

// --- tmux session name ---

export function tmuxName(
  sessionId: string,
  title: string | null,
  projectName: string | null
): string {
  if (title) {
    // Sanitize for tmux (no spaces, dots, colons, or special chars)
    return title.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
  }
  if (projectName) {
    return `${projectName}-${shortId(sessionId)}`;
  }
  return shortId(sessionId);
}

// --- argument checks ---

/** What a command accepts after its command word (see ARG_SPECS in commands.ts). */
export interface ArgSpec {
  /** Flags that stand alone. */
  flags?: readonly string[];
  /** Flags that consume the next argument as their value. */
  values?: readonly string[];
  /** Flags whose value is optional: the next argument is consumed unless it is a flag. */
  optionalValues?: readonly string[];
  /** Maximum positional arguments; "rest" for unlimited. */
  positionals: number | "rest";
}

/** A command line parsed against its ArgSpec. */
export interface ParsedArgs {
  /** Every flag given, including value flags. */
  present: ReadonlySet<string>;
  /** Values of value flags (and of optional-value flags given a value). */
  values: ReadonlyMap<string, string>;
  positionals: readonly string[];
}

export type ArgParse = { ok: true; args: ParsedArgs } | { ok: false; error: string };

/**
 * Parse a command's arguments against its spec — the one place cs reads its
 * command line, so a typo (`--al`) fails loudly instead of silently running
 * the default. Rejects unknown options, value flags with no value, and extra
 * positionals.
 */
export function parseArgs(args: readonly string[], spec: ArgSpec): ArgParse {
  const present = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const next = args[i + 1];
    const nextIsValue = next !== undefined && !next.startsWith("-");
    if (!a.startsWith("-")) {
      positionals.push(a);
      continue;
    }
    const takesValue = spec.values?.includes(a) ?? false;
    const optionalValue = spec.optionalValues?.includes(a) ?? false;
    if (!takesValue && !optionalValue && !spec.flags?.includes(a)) {
      return { ok: false, error: `unknown option ${a}` };
    }
    if (takesValue && !nextIsValue) return { ok: false, error: `${a} needs a value` };
    present.add(a);
    if ((takesValue || optionalValue) && nextIsValue) {
      values.set(a, next);
      i++;
    }
  }
  const max = spec.positionals;
  if (max !== "rest" && positionals.length > max) {
    return { ok: false, error: `unexpected argument ${positionals[max]}` };
  }
  return { ok: true, args: { present, values, positionals } };
}

/** A strictly positive base-10 integer, or null ("10x", "0", "-3" → null). */
export function parsePositiveInt(s: string): number | null {
  if (!/^\d+$/.test(s)) return null;
  const n = parseInt(s, 10);
  return n > 0 ? n : null;
}

// --- mongo filters ---

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A session the user kept on purpose is one they named (/rename → agent_name)
// or tagged. Bulk operations (prune, purge --all) must never silently destroy
// these while live; they leave only by explicit single-target command or after
// being soft-deleted. These two clauses match the *absence* of those signals.
const NOT_NAMED = { $or: [{ agent_name: null }, { agent_name: { $exists: false } }] };
const NOT_TAGGED = { $or: [{ tag: null }, { tag: { $exists: false } }] };

// A running session is one sync last saw live in tmux. Bulk removal (gc,
// prune, purge --all) never touches one, deleted or not; an explicit
// single-target command still can. $nin also matches null/missing state.
export const LIVE_STATES: readonly SessionState[] = ["WORKING", "WAITING", "IDLE"];
const NOT_RUNNING = { state: { $nin: LIVE_STATES } };

export function isRunning(s: Pick<SessionRecord, "state">): boolean {
  return s.state != null && LIVE_STATES.includes(s.state);
}

/**
 * `cs gc`: per project+host, keep the most recently updated session; the
 * older ones are removed unless running, in which case they are kept too.
 */
type HistoryFields = Pick<SessionRecord, "project_name" | "machine" | "updated_at" | "state">;

/**
 * Sessions grouped by project+host, each group newest first. One group is one
 * line of work: /clear, /compact and resume each start a new session file in
 * the same project on the same host, so the older files are its history.
 */
function historyGroups<T extends HistoryFields>(records: readonly T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const r of records) {
    const key = `${r.project_name}\0${r.machine}`;
    const group = groups.get(key) ?? [];
    group.push(r);
    groups.set(key, group);
  }
  const byNewest = (a: T, b: T): number => b.updated_at.getTime() - a.updated_at.getTime();
  return [...groups.values()].map((g) => g.sort(byNewest));
}

export function gcPlan<T extends HistoryFields>(
  records: readonly T[]
): { remove: T[]; keptRunning: T[] } {
  const remove: T[] = [];
  const keptRunning: T[] = [];
  for (const group of historyGroups(records)) {
    for (const older of group.slice(1)) (isRunning(older) ? keptRunning : remove).push(older);
  }
  const byNewest = (a: T, b: T): number => b.updated_at.getTime() - a.updated_at.getTime();
  return { remove: remove.sort(byNewest), keptRunning: keptRunning.sort(byNewest) };
}

/**
 * Display view of the same grouping: the newest session of each project+host,
 * plus any older one still running (never hidden). The hidden older ones are
 * counted on their group's newest record. Nothing is deleted — `shown` keeps
 * the input order, and `--all` callers skip this entirely.
 */
export function collapseHistory<T extends HistoryFields>(
  records: readonly T[]
): { shown: T[]; hiddenOn: Map<T, number>; hidden: number } {
  const keep = new Set<T>();
  const hiddenOn = new Map<T, number>();
  let hidden = 0;
  for (const [newest, ...older] of historyGroups(records)) {
    if (!newest) continue;
    keep.add(newest);
    let n = 0;
    for (const o of older) {
      if (isRunning(o)) keep.add(o);
      else n++;
    }
    if (n > 0) hiddenOn.set(newest, n);
    hidden += n;
  }
  return { shown: records.filter((r) => keep.has(r)), hiddenOn, hidden };
}

/**
 * Sync: several session files can map to one tmux session (same /rename
 * name, or a resume that wrote a new session file). Only the most recently
 * written is the one running there — the `--resume <id>` on the command line
 * names the session it started from, not necessarily the one it writes.
 * Returns the session_ids that own their tmux session.
 */
export function tmuxOwners(
  entries: readonly { session_id: string; tmux: string | null; updated_at: Date }[]
): Set<string> {
  const newest = new Map<string, { session_id: string; updated_at: Date }>();
  for (const e of entries) {
    if (e.tmux === null) continue;
    const cur = newest.get(e.tmux);
    if (!cur || e.updated_at.getTime() > cur.updated_at.getTime()) newest.set(e.tmux, e);
  }
  return new Set([...newest.values()].map((e) => e.session_id));
}

/**
 * Dashboard: which record each live tmux session's state belongs to. A record
 * gets it only if it owns the tmux session (tmux_session, which sync sets for
 * the newest file only). Records not yet synced fall back to title == tmux
 * name, but only the newest such record, and only for a tmux session no record
 * owns — otherwise every old file sharing a /rename name showed as live.
 */
export function liveTmuxClaims<T extends Pick<SessionRecord, "tmux_session" | "title" | "updated_at">>(
  records: readonly T[],
  live: { has(name: string): boolean }
): Map<T, string> {
  const claimed = new Map<T, string>();
  const owned = new Set<string>();
  for (const r of records) {
    if (r.tmux_session && live.has(r.tmux_session)) {
      claimed.set(r, r.tmux_session);
      owned.add(r.tmux_session);
    }
  }
  const newestFirst = [...records].sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime());
  for (const r of newestFirst) {
    if (claimed.has(r) || !r.title || !live.has(r.title) || owned.has(r.title)) continue;
    claimed.set(r, r.title);
    owned.add(r.title);
  }
  return claimed;
}

// The same keep-signal rule as a JS predicate, for code paths that filter
// already-fetched records in memory rather than via a Mongo query (e.g.
// purge --orphans). A live (not soft-deleted) named or tagged session is kept.
export function isKeepSignalProtected(
  s: Pick<SessionRecord, "deleted_at" | "agent_name" | "tag">
): boolean {
  return s.deleted_at == null && (s.agent_name != null || s.tag != null);
}

// Selects sessions `cs prune` may soft-delete on `machine`: not soft-deleted,
// not named, not tagged, not running, and (unless `all`) older than `days`.
export function pruneFilter(
  machine: string,
  opts: { days: number; all: boolean }
): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    machine,
    deleted_at: null,
    $and: [NOT_TAGGED, NOT_NAMED, NOT_RUNNING],
  };
  if (!opts.all) {
    filter["updated_at"] = {
      $lt: new Date(Date.now() - opts.days * 24 * 60 * 60 * 1000),
    };
  }
  return filter;
}

// Selects sessions `cs purge --all` may hard-delete: matching `pattern` (or all
// when "*"), optionally on `host` / only `deletedOnly`, and — the guards — never
// a running session, and never a live named/tagged one unless it has already
// been soft-deleted.
export function purgeBulkFilter(
  pattern: string,
  opts: { host?: string | null; deletedOnly: boolean }
): Record<string, unknown> {
  const conditions: Record<string, unknown>[] = [];
  if (pattern !== "*") {
    conditions.push({
      $or: [
        { session_id: { $regex: `^${escapeRegex(pattern)}` } },
        { title: { $regex: escapeRegex(pattern), $options: "i" } },
        { project_name: { $regex: escapeRegex(pattern), $options: "i" } },
      ],
    });
  }
  conditions.push({
    $or: [{ deleted_at: { $ne: null } }, { $and: [NOT_NAMED, NOT_TAGGED] }],
  });
  conditions.push(NOT_RUNNING);

  const query: Record<string, unknown> = {};
  if (opts.host) {
    query["machine"] = opts.host.includes(".")
      ? { $regex: `^${escapeRegex(opts.host)}$`, $options: "i" }
      : { $regex: `^${escapeRegex(opts.host)}(\\.|$)`, $options: "i" };
  }
  if (opts.deletedOnly) query["deleted_at"] = { $ne: null };
  query["$and"] = conditions;
  return query;
}
