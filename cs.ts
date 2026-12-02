#!/usr/bin/env bun
// cs — Claude Session Manager

import { MongoClient, type Db, type Collection } from "mongodb";
import {
  readdirSync,
  statSync,
  existsSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  chmodSync,
  readSync,
} from "fs";
import { join, basename } from "path";
import { homedir } from "os";
import { createHash } from "crypto";
import { ARG_SPECS, COMMANDS, LIST_OPTIONS } from "./commands";
import {
  type SessionRecord,
  type HostRecord,
  type SessionState,
  type CsConfig,
  VERSION,
  SCHEMA_VERSION,
  loadConfig,
  CONFIG_PATH,
  ConfigError,
  redactUri,
  parseSessionJsonl,
  readSummary,
  findValidProjectPath,
  encodePathHash,
  escapeRegex,
  pruneFilter,
  purgeBulkFilter,
  isKeepSignalProtected,
  detectState,
  matchPrefix,
  fleetHosts,
  FLEET_MAX_AGE_DAYS,
  tmuxToKill,
  remotePurgeCommand,
  remotePathDirs,
  pathAppendStatement,
  DEFAULT_REMOTE_PATH,
  groupByMachine,
  gcPlan,
  collapseHistory,
  liveTmuxClaims,
  LIVE_STATES,
  tmuxOwners,
  parseArgs,
  parsePositiveInt,
  type ParsedArgs,
  sameProjectCandidates,
  parsePickChoice,
  shortId,
  tmuxName,
  shellQuote,
  getHostname,
  hostnameVariants,
  sshHostCandidates,
  parseVersionOutput,
  parseChecksum,
  mirrorUrlProblem,
  crossCheckChecksums,
  firstLine,
  relativeTime,
  formatBytes,
  formatTable,
  bold,
  dim,
  red,
  green,
  yellow,
  cyan,
  machineColor,
  stateColor,
  staleText,
} from "./lib";

// --- sort ---

type SortField = "title" | "updated" | "host" | "project";
const SORT_FIELDS: SortField[] = ["title", "updated", "host", "project"];

function sortSessions<T extends SessionRecord>(sessions: T[], primary: SortField): void {
  // Build sort cascade: primary first, then remaining in canonical order
  const cascade = [primary, ...SORT_FIELDS.filter((f) => f !== primary)];
  sessions.sort((a, b) => {
    for (const field of cascade) {
      let cmp = 0;
      switch (field) {
        case "title":
          cmp = (a.title ?? "").localeCompare(b.title ?? "");
          break;
        case "updated":
          cmp = b.updated_at.getTime() - a.updated_at.getTime();
          break;
        case "host":
          cmp = a.machine.localeCompare(b.machine);
          break;
        case "project":
          cmp = a.project_name.localeCompare(b.project_name);
          break;
      }
      if (cmp !== 0) return cmp;
    }
    return 0;
  });
}

// --- db ---

async function withDb<T>(
  config: CsConfig,
  fn: (db: Db, sessions: Collection<SessionRecord>) => Promise<T>
): Promise<T> {
  const client = new MongoClient(config.mongoUri);
  try {
    await client.connect();
    const db = client.db();
    const sessions = db.collection<SessionRecord>("sessions");
    return await fn(db, sessions);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.name === "MongoServerError" ||
        err.name === "MongoNetworkTimeoutError" ||
        err.name === "MongoNetworkError")
    ) {
      console.error(
        `MongoDB error: ${err.message}\nURI: ${redactUri(config.mongoUri)}`
      );
      process.exit(1);
    }
    throw err;
  } finally {
    await client.close();
  }
}

async function tryWithDb<T>(
  config: CsConfig,
  fn: (db: Db, sessions: Collection<SessionRecord>) => Promise<T>
): Promise<T | null> {
  const client = new MongoClient(config.mongoUri, {
    serverSelectionTimeoutMS: 3000,
  });
  try {
    await client.connect();
    const db = client.db();
    const sessions = db.collection<SessionRecord>("sessions");
    return await fn(db, sessions);
  } catch {
    return null;
  } finally {
    await client.close();
  }
}

// --- tmux helpers ---

async function tmuxRun(
  ...args: string[]
): Promise<{ stdout: string; exitCode: number }> {
  try {
    const proc = Bun.spawn(["tmux", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    return { stdout: stdout.trim(), exitCode };
  } catch {
    return { stdout: "", exitCode: 1 };
  }
}

async function tmuxListSessions(): Promise<
  Map<string, { name: string; attached: boolean }>
> {
  const result = await tmuxRun(
    "list-sessions",
    "-F",
    "#{session_name}:#{session_attached}"
  );
  const sessions = new Map<string, { name: string; attached: boolean }>();
  if (result.exitCode !== 0) return sessions;

  for (const line of result.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [name, attached] = line.split(":");
    if (name) {
      sessions.set(name, { name, attached: attached === "1" });
    }
  }
  return sessions;
}

async function tmuxCapture(sessionName: string): Promise<string | null> {
  const result = await tmuxRun(
    "capture-pane",
    "-t",
    sessionName,
    "-p"
  );
  return result.exitCode === 0 ? result.stdout : null;
}

async function detectLiveState(
  sessionName: string
): Promise<SessionState | null> {
  const content = await tmuxCapture(sessionName);
  if (content === null) return "DEAD";
  return detectState(content);
}

function requireTmux(): void {
  try {
    const result = Bun.spawnSync(["tmux", "-V"]);
    if (result.exitCode !== 0) throw new Error();
  } catch {
    console.error(
      "tmux is not installed.\nInstall it with: sudo apt install tmux"
    );
    process.exit(1);
  }
}

// --- ensure indexes ---

async function ensureIndexes(
  sessions: Collection<SessionRecord>
): Promise<void> {
  await sessions.createIndex(
    { session_id: 1, machine: 1 },
    { unique: true, background: true }
  );
  await sessions.createIndex(
    { machine: 1, updated_at: -1 },
    { background: true }
  );
  await sessions.createIndex({ project_name: 1 }, { background: true });
}

// --- sync ---

/**
 * Record that this host exists and which cs it runs. Runs on every sync,
 * before any early return, so a host with no sessions stays in the fleet.
 */
async function registerHost(config: CsConfig): Promise<void> {
  const host = getHostname(config);
  await withDb(config, async (db) => {
    const hosts = db.collection<HostRecord>("hosts");
    await hosts.createIndex({ host: 1 }, { unique: true, background: true });
    await hosts.updateOne(
      { host },
      { $set: { host, last_seen: new Date(), version: VERSION, platform: process.platform } },
      { upsert: true }
    );
    // Same hostname migration as session records: drop short/FQDN variants
    const variants = hostnameVariants(host);
    if (variants.length > 0) await hosts.deleteMany({ host: { $in: variants } });
  });
}

async function cmdSync(
  config: CsConfig,
  quiet: boolean
): Promise<void> {
  await registerHost(config);
  const claudeDir = join(homedir(), ".claude", "projects");
  if (!existsSync(claudeDir)) {
    if (!quiet) console.log("~/.claude/projects/ not found — nothing to sync.");
    return;
  }

  const machine = getHostname(config);
  const tmuxSessions = await tmuxListSessions();

  // Collect all session records, with the tmux session each one maps to
  const records: Omit<SessionRecord, "_id">[] = [];
  const tmuxOf = new Map<string, string>();
  const projectDirs = readdirSync(claudeDir);

  for (const dirName of projectDirs) {
    const dirPath = join(claudeDir, dirName);
    let stat;
    try {
      stat = statSync(dirPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    const projectPath = findValidProjectPath(dirName);
    if (!projectPath) {
      if (!quiet)
        console.warn(`  skip: cannot decode path for ${dirName}`);
      continue;
    }

    const projectName = basename(projectPath);

    // Find JSONL files
    let files: string[];
    try {
      files = readdirSync(dirPath).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }

    for (const file of files) {
      const sessionId = file.replace(".jsonl", "");
      const filePath = join(dirPath, file);

      try {
        const fileStat = statSync(filePath);
        const parsed = await parseSessionJsonl(filePath);

        if (parsed.messageCount === 0) continue;

        const tmuxSessionName = tmuxName(sessionId, parsed.sessionName, projectName);
        // Also check legacy cs-<shortid> naming
        const legacyName = `cs-${sessionId.slice(0, 8)}`;
        const matched = tmuxSessions.has(tmuxSessionName)
          ? tmuxSessionName
          : tmuxSessions.has(legacyName) ? legacyName : null;
        if (matched) tmuxOf.set(sessionId, matched);

        const summary = await readSummary(dirPath, sessionId);

        records.push({
          _v: SCHEMA_VERSION,
          session_id: sessionId,
          machine,
          project_path: projectPath,
          project_name: projectName,
          started_at: parsed.startedAt ?? fileStat.birthtime,
          updated_at: fileStat.mtime,
          message_count: parsed.messageCount,
          title: parsed.sessionName ?? parsed.title,
          agent_name: parsed.sessionName,
          tag: null,
          state: null, // set below, for the session that owns its tmux
          tmux_session: null,
          summary,
          synced_at: new Date(),
          deleted_at: null,
        });
      } catch (err) {
        if (!quiet)
          console.warn(`  warn: failed to parse ${file}: ${err}`);
      }
    }
  }

  if (records.length === 0) {
    if (!quiet) console.log("No sessions found to sync.");
    return;
  }

  // Only the session actually running in a tmux session gets its live state
  const owners = tmuxOwners(records.map((r) => ({
    session_id: r.session_id,
    tmux: tmuxOf.get(r.session_id) ?? null,
    updated_at: r.updated_at,
  })));
  for (const rec of records) {
    const tmux = tmuxOf.get(rec.session_id);
    if (!tmux || !owners.has(rec.session_id)) continue;
    rec.state = await detectLiveState(tmux);
    rec.tmux_session = tmux;
  }

  await withDb(config, async (_db, sessions) => {
    await ensureIndexes(sessions);

    // Get deleted session IDs so we skip them
    const deleted = await sessions
      .find({ machine: records[0]?.machine, deleted_at: { $ne: null } })
      .project({ session_id: 1 })
      .toArray();
    const deletedIds = new Set(deleted.map((d) => d.session_id as string));

    // Soft-deleted records keep only their live state current, so the bulk
    // removal guard (never touch a running session) sees the truth for them too.
    const stateOps = records
      .filter((rec) => deletedIds.has(rec.session_id))
      .map((rec) => ({
        updateOne: {
          filter: { session_id: rec.session_id, machine: rec.machine },
          update: { $set: { state: rec.state, tmux_session: rec.tmux_session } },
        },
      }));
    if (stateOps.length > 0) await sessions.bulkWrite(stateOps);

    // This sync saw every tmux session on this host, so any other record here
    // still marked running is stale (e.g. its session file is gone) — clear it,
    // or the guard would protect it forever.
    const runningNow = records.filter((r) => r.tmux_session !== null).map((r) => r.session_id);
    await sessions.updateMany(
      { machine, session_id: { $nin: runningNow }, state: { $in: [...LIVE_STATES] } },
      { $set: { state: null, tmux_session: null } }
    );

    const ops = records
      .filter((rec) => !deletedIds.has(rec.session_id))
      .map((rec) => {
        const { tag: _tag, deleted_at: _del, ...rest } = rec;
        return {
          updateOne: {
            filter: { session_id: rec.session_id, machine: rec.machine },
            update: {
              $set: rest,
              $setOnInsert: { tag: null as string | null, deleted_at: null as Date | null },
            },
            upsert: true,
          },
        };
      });

    if (ops.length === 0) {
      if (!quiet) console.log("No new sessions to sync (all deleted or filtered).");
      return;
    }

    const result = await sessions.bulkWrite(ops);

    if (!quiet) {
      const total = ops.length;
      const upserted = result.upsertedCount;
      const modified = result.modifiedCount;
      console.log(
        `Synced ${total} sessions (${upserted} new, ${modified} updated)`
      );
    }

    // Migrate records from stale hostname variants (e.g. short name → FQDN)
    const altNames = hostnameVariants(machine);
    if (altNames.length > 0) {
      const stale = await sessions.find({ machine: { $in: altNames } }).toArray();
      if (stale.length > 0) {
        const currentIds = new Set(
          (await sessions.find({ machine }).project({ session_id: 1 }).toArray())
            .map((r) => r.session_id as string)
        );
        let migrated = 0;
        let deduped = 0;
        for (const rec of stale) {
          if (currentIds.has(rec.session_id)) {
            await sessions.deleteOne({ _id: rec._id });
            deduped++;
          } else {
            await sessions.updateOne({ _id: rec._id }, { $set: { machine } });
            migrated++;
          }
        }
        if (!quiet && (migrated > 0 || deduped > 0)) {
          console.log(`Hostname migration: ${migrated} updated, ${deduped} duplicates removed`);
        }
      }
    }
  });
}

// --- commands ---

async function isClaudeSession(tmuxSession: string): Promise<boolean> {
  const result = Bun.spawnSync(["tmux", "list-panes", "-t", tmuxSession, "-F", "#{pane_current_command}"]);
  if (result.exitCode !== 0) return false;
  return result.stdout.toString().split("\n").some((cmd) => cmd.trim() === "claude");
}

/** Rows shown before the "+N older" note; list and dashboard share it. */
function titleCell(s: SessionRecord, olderHidden: number): string {
  const note = olderHidden > 0 ? ` +${olderHidden}` : "";
  const width = 30 - note.length;
  const title = s.title ?? "(no title)";
  const trunc = title.length > width ? title.slice(0, width - 1) + ">" : title;
  return staleText(trunc, s.updated_at) + (note ? dim(note) : "");
}

function projectCell(s: SessionRecord): string {
  const proj = s.project_name.length > 12 ? s.project_name.slice(0, 11) + ">" : s.project_name;
  return staleText(proj, s.updated_at);
}


async function cmdDashboard(config: CsConfig, sort: SortField | null, showOrphans: boolean): Promise<void> {
  const machine = getHostname(config);
  requireTmux();

  // Get live tmux sessions and their states
  const tmuxSessions = await tmuxListSessions();
  const liveStates = new Map<string, SessionState | null>();
  for (const [name] of tmuxSessions) {
    liveStates.set(name, await detectLiveState(name));
  }

  // Try MongoDB for this machine's sessions
  // All of this host's live records, collapsed to one row per line of work
  // (older history hidden), then sorted and cut to 15.
  const dbAll = await tryWithDb(config, async (_db, sessions) =>
    sessions.find({ machine, deleted_at: null }).sort({ updated_at: -1 }).toArray()
  );
  const collapsed = dbAll ? collapseHistory(dbAll) : null;
  const dbSessions = collapsed ? collapsed.shown : null;
  if (dbSessions && sort) {
    sortSessions(dbSessions, sort);
  }
  dbSessions?.splice(15);

  console.log(bold("  Claude Session Manager\n"));

  const headers = ["PROJECT", "ID", "STATE", "UPDATED", "TITLE"];
  const colWidths = [12, 14, 8, 10, 30];

  if (dbSessions && collapsed) {
    // Merge: use DB records but overlay live tmux state, owner-only.
    // Track which tmux sessions are accounted for.
    const claims = liveTmuxClaims(dbSessions, liveStates);
    const seenTmux = new Set<string>(claims.values());

    const rows = dbSessions.map((s) => {
      const tmux = claims.get(s);
      const state: SessionState | null = tmux !== undefined ? liveStates.get(tmux) ?? null : s.state ?? null;
      return [
        projectCell(s),
        dim(s.session_id.slice(0, 14)),
        stateColor(state),
        relativeTime(s.updated_at),
        titleCell(s, collapsed.hiddenOn.get(s) ?? 0),
      ];
    });

    // Add untracked tmux sessions running claude (only with --orphans)
    if (showOrphans) {
      for (const [name] of tmuxSessions) {
        if (!seenTmux.has(name) && await isClaudeSession(name)) {
          rows.unshift([
            dim("—"),
            dim("—"),
            stateColor(liveStates.get(name) ?? null),
            dim("live"),
            name,
          ]);
        }
      }
    }

    if (rows.length > 0) {
      console.log(formatTable(headers, rows, colWidths));
    } else {
      console.log(dim("  No sessions found. Run 'cs sync' to import."));
    }
  } else {
    // DB unreachable — show tmux sessions only
    console.log(dim("  MongoDB unreachable — showing local tmux only\n"));
    if (tmuxSessions.size > 0) {
      const rows = [...tmuxSessions.entries()].map(([name, info]) => [
        dim("—"),
        dim("—"),
        stateColor(liveStates.get(name) ?? null),
        info.attached ? cyan("attached") : dim("detached"),
        name,
      ]);
      console.log(formatTable(headers, rows, colWidths));
    } else {
      console.log(dim("  No active sessions."));
    }
  }
}

async function cmdList(
  config: CsConfig,
  opts: {
    local: boolean;
    host: string | null;
    project: string | null;
    limit: number;
    sort: SortField | null;
    history: boolean;
  }
): Promise<void> {
  await withDb(config, async (_db, sessions) => {
    const filter: Record<string, unknown> = {};
    if (opts.local) {
      filter["machine"] = getHostname(config);
    } else if (opts.host) {
      // Match full hostname or short name
      filter["machine"] = opts.host.includes(".")
        ? { $regex: `^${escapeRegex(opts.host)}$`, $options: "i" }
        : { $regex: `^${escapeRegex(opts.host)}(\\.|\$)`, $options: "i" };
    }
    if (opts.project) {
      filter["project_name"] = opts.project;
    }

    // Fetch every matching record: collapsing history must see a whole
    // project+host group before the limit cuts the list.
    const all = await sessions.find({ ...filter, deleted_at: null }).sort({ updated_at: -1 }).toArray();
    const collapsed = opts.history ? null : collapseHistory(all);
    const visible = collapsed ? collapsed.shown : all;
    if (opts.sort) {
      sortSessions(visible, opts.sort);
    }
    const results = visible.slice(0, opts.limit);

    if (results.length === 0) {
      console.log("No sessions found.");
      return;
    }

    if (visible.length > results.length) {
      console.log(dim(`Showing ${results.length} of ${visible.length} sessions (use --limit to see more)`));
    }
    if (collapsed && collapsed.hidden > 0) {
      console.log(dim(`${collapsed.hidden} older session(s) from /clear, /compact or resume are folded into "+N" (cs list --all shows them)`));
    }
    if (visible.length > results.length || (collapsed && collapsed.hidden > 0)) console.log("");

    const headers = ["PROJECT", "ID", "HOST", "STATE", "UPDATED", "TITLE"];
    const colWidths = [12, 14, 8, 8, 10, 30];
    const rows = results.map((s) => [
      projectCell(s),
      dim(s.session_id.slice(0, 14)),
      machineColor(config.listFQDN ? s.machine : s.machine.split(".")[0]!),
      stateColor(s.state),
      relativeTime(s.updated_at),
      titleCell(s, collapsed?.hiddenOn.get(s) ?? 0),
    ]);

    console.log(formatTable(headers, rows, colWidths));
  });
}

async function cmdLaunch(
  _config: CsConfig,
  project: string,
  prompt: string | null
): Promise<void> {
  requireTmux();

  // Build the claude command, quoting the prompt so it survives `bash -lc`
  // intact — prevents word-splitting and shell injection from the prompt text.
  let claudeCmd = "claude";
  if (prompt) {
    claudeCmd += ` -p ${shellQuote(prompt)}`;
  }

  // Resolve project directory
  const abs = project.startsWith("/") ? project : join(process.cwd(), project);
  const targetDir = existsSync(abs) ? abs : process.cwd();

  // tmux session name based on project
  const tmuxSession = `cs-${basename(targetDir).slice(0, 20)}-${Date.now().toString(36)}`;

  const result = await tmuxRun(
    "new-session",
    "-d",
    "-s",
    tmuxSession,
    "-c",
    targetDir,
    "bash", "-lc", claudeCmd
  );

  if (result.exitCode !== 0) {
    console.error(`Failed to create tmux session: ${result.stdout}`);
    process.exit(1);
  }

  console.log(
    `Launched ${green(tmuxSession)} in ${targetDir}\n` +
      `Attach with: ${bold(`tmux attach -t ${tmuxSession}`)}\n` +
      `Run ${bold("cs sync")} to register in MongoDB, then use ${bold("cs attach")}`
  );
}

/**
 * Last-chance resolver for an ambiguous match (after local-host preference).
 * Return the chosen record, or null to fall through to the ambiguity error.
 */
type AmbiguityPicker = (matches: SessionRecord[]) => SessionRecord | null;

async function resolveSession(
  config: CsConfig,
  prefix: string,
  host?: string | null,
  pick?: AmbiguityPicker
): Promise<SessionRecord> {
  return withDb(config, async (_db, sessions) => {
    // Build host filter
    const hostFilter: Record<string, unknown> = {};
    if (host) {
      hostFilter["machine"] = host.includes(".")
        ? { $regex: `^${escapeRegex(host)}$`, $options: "i" }
        : { $regex: `^${escapeRegex(host)}(\\.|\$)`, $options: "i" };
    }

    const base = { ...hostFilter, deleted_at: null };

    // Try by session ID prefix first
    const byId = await sessions
      .find({ ...base, session_id: { $regex: `^${escapeRegex(prefix)}` } })
      .toArray();

    let matches = matchPrefix(byId, prefix);

    // Try exact title match (from /rename)
    if (matches.length === 0) {
      matches = await sessions
        .find({ ...base, title: prefix })
        .toArray();
    }

    // Try exact project name match
    if (matches.length === 0) {
      matches = await sessions
        .find({ ...base, project_name: prefix })
        .toArray();
    }

    // Last resort: title prefix (starts with, not substring)
    if (matches.length === 0) {
      matches = await sessions
        .find({ ...base, title: { $regex: `^${escapeRegex(prefix)}`, $options: "i" } })
        .toArray();
    }

    if (matches.length === 0) {
      console.error(`No session found matching '${prefix}'`);
      process.exit(1);
    }

    if (matches.length > 1) {
      // Prefer local host when ambiguous and no explicit --host
      if (!host) {
        const local = matches.filter((m) => m.machine.toLowerCase() === getHostname(config).toLowerCase());
        if (local.length === 1) return local[0]!;
      }

      const picked = pick?.(matches);
      if (picked) return picked;

      console.error(`Ambiguous match for '${prefix}'. Did you mean:`);
      for (const m of matches) {
        console.error(
          `  ${m.project_name}  ${m.session_id}  ${m.machine}  ${m.title ?? ""}`
        );
      }
      process.exit(1);
    }

    return matches[0]!;
  });
}


// Single shared ssh-agent socket per host. Every cs session pins
// SSH_AUTH_SOCK to it so key state is deterministic and `cs add-key` /
// `cs agent stop` act on one well-known agent. CS_AGENT_SOCK is the resolved
// local path; CS_AGENT_SOCK_SH is the unexpanded form for remote shells.
const CS_AGENT_SOCK = join(homedir(), ".ssh", "cs-agent.sock");
const CS_AGENT_SOCK_SH = "$HOME/.ssh/cs-agent.sock";

async function ensureLocalAgent(
  config: CsConfig,
  tmuxSession: string
): Promise<void> {
  const agentSock = CS_AGENT_SOCK;
  const keyTimeout = config.agentKeyTimeout ?? 28800;

  // Start agent if not running
  const check = Bun.spawnSync(["bash", "-c",
    `SSH_AUTH_SOCK="${agentSock}" ssh-add -l >/dev/null 2>&1; echo $?`
  ]);
  const exitCode = parseInt(check.stdout.toString().trim());

  if (exitCode === 2) {
    // No agent — start one
    Bun.spawnSync(["bash", "-c",
      `rm -f "${agentSock}" 2>/dev/null; ssh-agent -a "${agentSock}" >/dev/null 2>&1`
    ]);
  }

  if (exitCode !== 0) {
    // Agent running but no keys — prompt
    const expandedKeyFile = config.agentKeyFile?.replace(/^~/, homedir());
    const keyFile = expandedKeyFile ? ` "${expandedKeyFile}"` : "";
    console.log(yellow(`Adding SSH key (expires in ${Math.floor(keyTimeout / 3600)}h)...`));
    const addKey = Bun.spawn(["bash", "-c",
      `SSH_AUTH_SOCK="${agentSock}" ssh-add -t ${keyTimeout}${keyFile}`
    ], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await addKey.exited;
  }

  // Set tmux environment to use persistent agent
  await tmuxRun("set-environment", "-t", tmuxSession, "SSH_AUTH_SOCK", agentSock);
  await tmuxRun("set-environment", "-g", "SSH_AUTH_SOCK", agentSock);
}

async function configureTmuxBar(
  config: CsConfig,
  tmuxSession: string
): Promise<void> {
  // Suppress window name — put everything in status-left
  await tmuxRun("set-option", "-t", tmuxSession, "window-status-format", "");
  await tmuxRun("set-option", "-t", tmuxSession, "window-status-current-format", "");
  await tmuxRun("set-option", "-t", tmuxSession, "status-right", "");

  const shortHost = getHostname(config).split(".")[0]!;
  let statusLeft = `[${shortHost}:${tmuxSession}]`;
  if (config.showDetachHint) {
    const prefixResult = await tmuxRun("show-options", "-gv", "prefix");
    const prefix = prefixResult.exitCode === 0 && prefixResult.stdout ? prefixResult.stdout.trim() : "C-b";
    const keyMap: Record<string, string> = {
      "C-b": "C-b", "C-a": "C-a", "C-^": "C-6", "C-s": "C-s", "C-q": "C-q",
    };
    const pfx = keyMap[prefix] ?? prefix;

    const hints: string[] = [];
    hints.push(`help: ${pfx} ?`);
    hints.push(`detach: ${pfx} d`);

    const mouseResult = await tmuxRun("show-options", "-gv", "mouse");
    if (mouseResult.exitCode === 0 && mouseResult.stdout.trim() === "on") {
      hints.push(`mouse: shift+click`);
    }

    hints.push(`scroll: ${pfx} [`);

    statusLeft += ` ${hints.join(" | ")}`;
  }

  const r1 = await tmuxRun("set-option", "-t", tmuxSession, "status-left-length", "120");
  const r2 = await tmuxRun("set-option", "-t", tmuxSession, "status-left", ` ${statusLeft}`);
  if (r1.exitCode !== 0 || r2.exitCode !== 0) {
    // Debug: bar config failed — log but don't crash
    process.stderr.write(`tmux bar config failed: r1=${r1.exitCode} r2=${r2.exitCode} session=${tmuxSession}\n`);
  }
}

/**
 * Picker for `cs attach`: when every match is the same project, take the most
 * recently active one (--latest) or ask, defaulting to it. Matches spanning
 * projects, or no TTY to ask on, fall through to the ambiguity error.
 */
function attachPicker(config: CsConfig, latest: boolean): AmbiguityPicker {
  return (matches) => {
    const candidates = sameProjectCandidates(matches);
    if (!candidates) return null;
    if (latest) return candidates[0]!;
    if (!process.stdin.isTTY) {
      console.error(dim("No TTY to ask on — pass --latest to take the most recent."));
      return null;
    }

    console.error(`Multiple ${bold(candidates[0]!.project_name)} sessions:`);
    candidates.forEach((s, i) => {
      const hostName = config.listFQDN ? s.machine : s.machine.split(".")[0]!;
      console.error(
        `  ${i + 1}) ${shortId(s.session_id)}  ${machineColor(hostName)}  ${stateColor(s.state)}  ` +
          `${relativeTime(s.updated_at)}  ${s.title ?? ""}`
      );
    });
    process.stderr.write(`Attach which? [1]: `);

    let answer: string;
    try {
      const buf = Buffer.alloc(16);
      const n = readSync(0, buf, 0, 16, null);
      answer = buf.subarray(0, n).toString();
    } catch {
      console.error("\nAborted (no input available).");
      process.exit(1);
    }
    const idx = parsePickChoice(answer, candidates.length);
    if (idx === null) {
      console.error(`Invalid choice '${answer.trim()}'. Aborted.`);
      process.exit(1);
    }
    return candidates[idx]!;
  };
}

async function cmdAttach(
  config: CsConfig,
  prefix: string,
  host: string | null,
  latest: boolean
): Promise<void> {
  requireTmux();
  const session = await resolveSession(config, prefix, host, attachPicker(config, latest));
  const tmuxSession = session.tmux_session ?? tmuxName(session.session_id, session.title, session.project_name);
  const machine = getHostname(config);

  const insideTmux = !!process.env["TMUX"];

  if (session.machine.toLowerCase() === machine.toLowerCase()) {
    // Check if tmux session exists, adopt if not
    const check = await tmuxRun("has-session", "-t", tmuxSession);
    if (check.exitCode !== 0) {
      console.log(`Session not running — starting ${green(tmuxSession)}...`);
      const create = await tmuxRun(
        "new-session", "-d", "-s", tmuxSession,
        "-c", session.project_path,
        "-e", `SSH_AUTH_SOCK=${CS_AGENT_SOCK}`,
        "bash", "-lc", `claude --resume '${session.session_id}'`
      );
      if (create.exitCode !== 0) {
        console.error(`Failed to create tmux session: ${create.stdout}`);
        process.exit(1);
      }
      // Ensure tmux.conf is loaded (new server starts with defaults)
      const tmuxConf = join(homedir(), ".tmux.conf");
      if (existsSync(tmuxConf)) {
        await tmuxRun("source-file", tmuxConf);
      }
    }

    await configureTmuxBar(config, tmuxSession);

    // Ensure persistent local agent with keys
    await ensureLocalAgent(config, tmuxSession);

    // Update MongoDB with tmux session name and state
    await withDb(config, async (_db, sessions) => {
      await sessions.updateOne(
        { session_id: session.session_id, machine: session.machine },
        { $set: { tmux_session: tmuxSession, state: "IDLE" as SessionState } }
      );
    });

    const tmuxCmd = insideTmux
      ? ["tmux", "switch-client", "-t", tmuxSession]
      : ["tmux", "attach-session", "-t", tmuxSession];
    const proc = Bun.spawn(tmuxCmd, {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
  } else {
    // Remote: ensure session + agent, then attach
    console.log(`Connecting to ${machineColor(session.machine)}...`);

    const agentSock = CS_AGENT_SOCK_SH;
    const keyTimeout = config.agentKeyTimeout ?? 28800;

    // Step 1: ensure tmux session + persistent agent on remote (non-interactive)
    const qTmux = shellQuote(tmuxSession);
    const qPath = shellQuote(session.project_path);
    const qId = shellQuote(session.session_id);
    const ensureScript = [
      `#!/bin/bash`,
      `source ~/.bash_profile 2>/dev/null || source ~/.bashrc 2>/dev/null`,
      remotePathSetup(config),
      // Ensure persistent agent
      `AGENT_SOCK="${agentSock}"`,
      `export SSH_AUTH_SOCK="$AGENT_SOCK"`,
      // Only (re)start the agent when the socket is truly dead (ssh-add -l exit 2).
      // A live-but-keyless agent (exit 1) is left alone so a routine attach never
      // wipes the shared key out from under running sessions; the interactive
      // ssh-add -t fallback below keys a cold agent.
      `ssh-add -l >/dev/null 2>&1; AGENT_RC=$?`,
      `if [ "$AGENT_RC" -eq 2 ]; then`,
      `  rm -f "$AGENT_SOCK" 2>/dev/null`,
      `  eval $(ssh-agent -a "$AGENT_SOCK") >/dev/null 2>&1`,
      `fi`,
      // Ensure tmux session
      `if ! tmux has-session -t ${qTmux} 2>/dev/null; then`,
      `  cd ${qPath} 2>/dev/null`,
      `  tmux new-session -d -s ${qTmux} -e SSH_AUTH_SOCK="$AGENT_SOCK" "bash -lc 'claude --resume ${qId}'"`,
      `  [ -f ~/.tmux.conf ] && tmux source-file ~/.tmux.conf 2>/dev/null`,
      `fi`,
      // Set tmux environment to use persistent agent
      `tmux set-environment -t ${qTmux} SSH_AUTH_SOCK "$AGENT_SOCK"`,
      `tmux set-environment -g SSH_AUTH_SOCK "$AGENT_SOCK"`,
      // Configure bar
      `PREFIX=$(tmux show-options -gv prefix 2>/dev/null || echo C-b)`,
      `case "$PREFIX" in`,
      `  C-b) PFX="C-b" ;; C-a) PFX="C-a" ;; "C-^") PFX="C-6" ;; *) PFX="$PREFIX" ;;`,
      `esac`,
      `HOST=$(hostname | cut -d. -f1)`,
      `BAR="[$HOST:${tmuxSession}]"`,
      config.showDetachHint ? [
        `BAR="$BAR help: $PFX ? | detach: $PFX d"`,
        `MOUSE=$(tmux show-options -gv mouse 2>/dev/null)`,
        `[ "$MOUSE" = "on" ] && BAR="$BAR | mouse: shift+click"`,
        `BAR="$BAR | scroll: $PFX ["`,
      ].join("\n") : ``,
      `tmux set-option -t ${qTmux} window-status-format '' 2>/dev/null`,
      `tmux set-option -t ${qTmux} window-status-current-format '' 2>/dev/null`,
      `tmux set-option -t ${qTmux} status-right '' 2>/dev/null`,
      `tmux set-option -t ${qTmux} status-left-length 120 2>/dev/null`,
      `tmux set-option -t ${qTmux} status-left " $BAR" 2>/dev/null`,
    ].filter(Boolean).join("\n");

    const ensure = Bun.spawn([
      "ssh", session.machine, "-o", "ControlPath=none", "bash", "-s",
    ], {
      stdin: new Response(ensureScript),
      stdout: "pipe",
      stderr: "pipe",
    });
    await ensure.exited;

    // Update MongoDB
    await withDb(config, async (_db, sessions) => {
      await sessions.updateOne(
        { session_id: session.session_id, machine: session.machine },
        { $set: { tmux_session: tmuxSession, state: "IDLE" as SessionState } }
      );
    });

    // Step 2: check if remote agent has keys, add if not (interactive — prompts passphrase)
    // Then attach to tmux
    const proc = Bun.spawn([
      "ssh", session.machine, "-o", "ControlPath=none", "-t",
      `export SSH_AUTH_SOCK="${agentSock}"; ` +
      `${remotePathSetup(config)}; ` +
      `if ! ssh-add -l >/dev/null 2>&1; then ` +
      `  echo "Adding SSH key (expires in ${Math.floor(keyTimeout / 3600)}h)..."; ` +
      `  ssh-add -t ${keyTimeout}${config.agentKeyFile ? ` "${config.agentKeyFile.replace(/^~/, "$HOME")}"` : ""}; ` +
      `fi; ` +
      `exec tmux attach-session -t ${qTmux}`,
    ], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
  }
}

async function killOneSession(
  session: SessionRecord,
  machine: string,
  sessionsCol?: Collection<SessionRecord>
): Promise<boolean> {
  const tmuxSession = session.tmux_session ?? tmuxName(session.session_id, session.title, session.project_name);
  const isLocal = session.machine.toLowerCase() === machine.toLowerCase();
  let ok: boolean;

  if (isLocal) {
    const result = await tmuxRun("kill-session", "-t", tmuxSession);
    ok = result.exitCode === 0;
  } else {
    const candidates = [session.machine, session.machine.toLowerCase()];
    const short = session.machine.split(".")[0]!;
    if (short !== session.machine) candidates.push(short, short.toLowerCase());
    const tryHosts = [...new Set(candidates)];

    ok = false;
    for (const h of tryHosts) {
      const proc = Bun.spawn([
        "ssh", h, "-o", "ControlPath=none", "-o", "ConnectTimeout=5", "-o", "BatchMode=yes",
        "tmux", "kill-session", "-t", tmuxSession,
      ], { stdout: "pipe", stderr: "pipe" });
      if ((await proc.exited) === 0) { ok = true; break; }
    }
  }

  if (ok && sessionsCol) {
    await sessionsCol.updateOne(
      { session_id: session.session_id, machine: session.machine },
      { $set: { state: "DEAD" as SessionState, tmux_session: null } }
    );
  }

  return ok;
}

async function cmdKill(
  config: CsConfig,
  opts: {
    pattern: string | null;
    host: string | null;
    all: boolean;
  }
): Promise<void> {
  const machine = getHostname(config);

  if (opts.all) {
    // Kill all sessions, optionally filtered by host
    await withDb(config, async (_db, sessions) => {
      const filter: Record<string, unknown> = { deleted_at: null };
      if (opts.host) {
        filter["machine"] = opts.host.includes(".")
          ? { $regex: `^${escapeRegex(opts.host)}$`, $options: "i" }
          : { $regex: `^${escapeRegex(opts.host)}(\\.|\$)`, $options: "i" };
      }
      // Only kill sessions that have tmux sessions
      filter["$or"] = [
        { tmux_session: { $ne: null } },
        { state: { $in: ["WORKING", "WAITING", "IDLE"] } },
      ];

      const targets = await sessions.find(filter).toArray();
      if (targets.length === 0) {
        console.log("No active sessions to kill.");
        return;
      }

      console.log(`Killing ${targets.length} session(s)...`);
      for (const s of targets) {
        const name = s.tmux_session ?? tmuxName(s.session_id, s.title, s.project_name);
        const shortHost = s.machine.split(".")[0]!;
        const ok = await killOneSession(s, machine, sessions);
        if (ok) {
          console.log(`  ${red(name)} on ${shortHost}`);
        } else {
          console.log(`  ${dim(name)} on ${shortHost} ${dim("(not running)")}`);
        }
      }
    });
  } else {
    // Kill one session
    if (!opts.pattern) {
      console.error("Usage: cs kill <id-or-name> [--host <name>]");
      process.exit(1);
    }
    const session = await resolveSession(config, opts.pattern, opts.host);
    const tmuxSession = session.tmux_session ?? tmuxName(session.session_id, session.title, session.project_name);
    const ok = await withDb(config, async (_db, sessions) => {
      return killOneSession(session, machine, sessions);
    });
    if (ok) {
      console.log(`Killed ${red(tmuxSession)}`);
    } else {
      console.error(`Session ${tmuxSession} not running`);
      process.exit(1);
    }
  }
}

async function cmdResume(config: CsConfig): Promise<void> {
  // Check fzf
  const fzfCheck = Bun.spawnSync(["which", "fzf"]);
  if (fzfCheck.exitCode !== 0) {
    console.error(
      "fzf is not installed.\nInstall it with: sudo apt install fzf"
    );
    process.exit(1);
  }

  const machine = getHostname(config);

  await withDb(config, async (_db, sessions) => {
    const results = await sessions
      .find({ machine, deleted_at: null })
      .sort({ updated_at: -1 })
      .limit(50)
      .toArray();

    if (results.length === 0) {
      console.log("No sessions found. Run 'cs sync' first.");
      return;
    }

    // Format for fzf
    const lines = results.map(
      (s) =>
        `${shortId(s.session_id)}  ${s.project_name.padEnd(20)}  ${(s.title ?? "(no title)").slice(0, 40).padEnd(40)}  ${relativeTime(s.updated_at)}`
    );

    const fzf = Bun.spawn(["fzf", "--header=Select session to resume"], {
      stdin: new Response(lines.join("\n")),
      stdout: "pipe",
      stderr: "inherit",
    });

    const output = await new Response(fzf.stdout).text();
    const exitCode = await fzf.exited;

    if (exitCode !== 0 || !output.trim()) return; // User cancelled

    const selectedId = output.trim().split(/\s+/)[0]!;
    const match = results.find((s) => s.session_id.startsWith(selectedId));

    if (!match) {
      console.error("Could not find selected session.");
      process.exit(1);
    }

    // Exec into claude --resume
    const proc = Bun.spawn(["claude", "--resume", match.session_id], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
  });
}

async function cmdLast(config: CsConfig): Promise<void> {
  const machine = getHostname(config);

  await withDb(config, async (_db, sessions) => {
    const latest = await sessions
      .find({ machine, deleted_at: null })
      .sort({ updated_at: -1 })
      .limit(1)
      .toArray();

    if (latest.length === 0) {
      console.log("No sessions found. Run 'cs sync' first.");
      return;
    }

    const session = latest[0]!;
    console.log(
      `Resuming: ${session.project_name} — ${session.title ?? "(no title)"}`
    );

    const proc = Bun.spawn(["claude", "--resume", session.session_id], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    await proc.exited;
  });
}

async function cmdStatus(): Promise<void> {
  requireTmux();

  const tmuxSessions = await tmuxListSessions();

  if (tmuxSessions.size === 0) {
    console.log("No active cs sessions.");
    return;
  }

  console.log(bold("Active Sessions:\n"));

  const headers = ["SESSION", "STATE", "ATTACHED"];
  const colWidths = [15, 10, 10];
  const rows: string[][] = [];

  for (const [name, info] of tmuxSessions) {
    const state = await detectLiveState(name);
    rows.push([
      name,
      stateColor(state),
      info.attached ? cyan("yes") : dim("no"),
    ]);
  }

  console.log(formatTable(headers, rows, colWidths));
}

async function cmdTag(
  config: CsConfig,
  prefix: string,
  label: string
): Promise<void> {
  await withDb(config, async (_db, sessions) => {
    const all = await sessions
      .find({ session_id: { $regex: `^${escapeRegex(prefix)}` }, deleted_at: null })
      .toArray();

    const matches = matchPrefix(all, prefix);

    if (matches.length === 0) {
      console.error(`No session found matching prefix '${prefix}'`);
      process.exit(1);
    }

    if (matches.length > 1) {
      console.error(`Ambiguous prefix '${prefix}'. Did you mean:`);
      for (const m of matches) {
        console.error(`  ${m.project_name}  ${m.session_id}  ${m.machine}  ${m.title ?? ""}`);
      }
      process.exit(1);
    }

    const session = matches[0]!;
    await sessions.updateOne(
      { session_id: session.session_id, machine: session.machine },
      { $set: { tag: label } }
    );

    console.log(
      `Tagged ${shortId(session.session_id)} as ${green(label)}`
    );
  });
}

async function cmdInfo(
  config: CsConfig,
  prefix: string
): Promise<void> {
  const session = await resolveSession(config, prefix);

  console.log(bold("Session Info\n"));
  console.log(`  ID:        ${session.session_id}`);
  console.log(`  Host:      ${machineColor(config.listFQDN ? session.machine : session.machine.split(".")[0]!)}`);
  console.log(`  Project:   ${session.project_path}`);
  console.log(`  Title:     ${session.title ?? dim("(no title)")}`);
  if (session.agent_name) console.log(`  Renamed:   ${green(session.agent_name)}`);
  console.log(`  Tag:       ${session.tag ?? dim("(none)")}`);
  console.log(`  State:     ${stateColor(session.state)}`);
  console.log(`  Messages:  ${session.message_count}`);
  console.log(`  Started:   ${session.started_at.toISOString()}`);
  console.log(`  Updated:   ${session.updated_at.toISOString()} (${relativeTime(session.updated_at)})`);
  console.log(`  tmux:      ${session.tmux_session ?? dim("(none)")}`);
  console.log(`  Schema:    v${session._v ?? 0}`);
  if (session.summary) {
    console.log(`  Summary:   ${session.summary}`);
  }
  console.log(`  Synced:    ${session.synced_at.toISOString()}`);
}

async function cmdHosts(config: CsConfig): Promise<void> {
  await withDb(config, async (db, sessions) => {
    const counts = await sessions
      .aggregate<{ _id: string; count: number; last_active: Date }>([
        { $match: { deleted_at: null } },
        { $group: { _id: "$machine", count: { $sum: 1 }, last_active: { $max: "$updated_at" } } },
      ])
      .toArray();
    const registered = await db.collection<HostRecord>("hosts").find({}).toArray();

    const rows = new Map<string, { host: string; count: number; lastActive: Date | null; reg: HostRecord | null }>();
    for (const c of counts) rows.set(c._id.toLowerCase(), { host: c._id, count: c.count, lastActive: c.last_active, reg: null });
    for (const r of registered) {
      const row = rows.get(r.host.toLowerCase()) ?? { host: r.host, count: 0, lastActive: null, reg: null };
      row.reg = r;
      rows.set(r.host.toLowerCase(), row);
    }

    if (rows.size === 0) {
      console.log("No hosts found. Run 'cs sync' first.");
      return;
    }

    const sorted = [...rows.values()].sort((a, b) => {
      const ta = Math.max(a.reg?.last_seen.getTime() ?? 0, a.lastActive?.getTime() ?? 0);
      const tb = Math.max(b.reg?.last_seen.getTime() ?? 0, b.lastActive?.getTime() ?? 0);
      return tb - ta;
    });
    const headers = ["HOST", "SESSIONS", "ACTIVE", "SYNCED", "CS"];
    const colWidths = [25, 10, 12, 12, 10];
    const table = sorted.map((r) => [
      machineColor(config.listFQDN ? r.host : r.host.split(".")[0]!),
      String(r.count),
      r.lastActive ? relativeTime(r.lastActive) : dim("-"),
      r.reg ? relativeTime(r.reg.last_seen) : dim("never"),
      r.reg ? `v${r.reg.version}` : dim("old"),
    ]);

    console.log(formatTable(headers, table, colWidths));
  });
}

async function cmdAdopt(
  config: CsConfig,
  prefix: string,
  attach: boolean
): Promise<void> {
  requireTmux();
  const session = await resolveSession(config, prefix);
  const machine = getHostname(config);

  if (session.machine !== machine) {
    console.error(
      `Session ${shortId(session.session_id)} is on ${session.machine}, not this machine.\n` +
        `You can only adopt local sessions.`
    );
    process.exit(1);
  }

  // Check if already in a tmux session
  if (session.tmux_session) {
    const existing = await tmuxRun("has-session", "-t", session.tmux_session);
    if (existing.exitCode === 0) {
      console.log(
        `Session ${shortId(session.session_id)} is already managed as ${green(session.tmux_session)}`
      );
      if (attach) {
        const proc = Bun.spawn(
          ["tmux", "attach-session", "-t", session.tmux_session],
          { stdin: "inherit", stdout: "inherit", stderr: "inherit" }
        );
        await proc.exited;
      }
      return;
    }
  }

  const tmuxSession = tmuxName(session.session_id, session.title, session.project_name);

  const result = await tmuxRun(
    "new-session",
    "-d",
    "-s",
    tmuxSession,
    "-c",
    session.project_path,
    "bash", "-lc", `claude --resume '${session.session_id}'`
  );

  if (result.exitCode !== 0) {
    console.error(`Failed to create tmux session: ${result.stdout}`);
    process.exit(1);
  }

  // Ensure tmux.conf is loaded (new server starts with defaults)
  const tmuxConf = join(homedir(), ".tmux.conf");
  if (existsSync(tmuxConf)) {
    await tmuxRun("source-file", tmuxConf);
  }

  // Update MongoDB with tmux session name
  await withDb(config, async (_db, sessions) => {
    await sessions.updateOne(
      { session_id: session.session_id, machine: session.machine },
      { $set: { tmux_session: tmuxSession, state: "IDLE" as SessionState } }
    );
  });

  console.log(
    `Adopted ${bold(session.title ?? shortId(session.session_id))} as ${green(tmuxSession)}\n` +
      `Claude is resuming in a detached tmux session.`
  );

  if (attach) {
    await configureTmuxBar(config, tmuxSession);
    console.log(`Attaching...\n`);
    const insideTmux = !!process.env["TMUX"];
    const tmuxCmd = insideTmux
      ? ["tmux", "switch-client", "-t", tmuxSession]
      : ["tmux", "attach-session", "-t", tmuxSession];
    const proc = Bun.spawn(tmuxCmd, {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    await proc.exited;
  } else {
    console.log(`Attach with: ${bold(`cs attach ${shortId(session.session_id)}`)}`);
  }
}

async function cmdRm(
  config: CsConfig,
  prefix: string,
  undo: boolean
): Promise<void> {
  // For undo, we need to search including deleted records
  await withDb(config, async (_db, sessions) => {
    const filter = undo
      ? { $or: [
          { session_id: { $regex: `^${escapeRegex(prefix)}` } },
          { title: prefix },
          { title: { $regex: escapeRegex(prefix), $options: "i" } },
        ]}
      : { $or: [
          { session_id: { $regex: `^${escapeRegex(prefix)}` }, deleted_at: null },
          { title: prefix, deleted_at: null },
          { title: { $regex: escapeRegex(prefix), $options: "i" }, deleted_at: null },
        ]};

    const all = await sessions.find(filter).toArray();

    // For ID prefix, filter further
    let matches = all.filter((r) => r.session_id.startsWith(prefix));
    if (matches.length === 0) matches = all;

    if (matches.length === 0) {
      console.error(`No session found matching '${prefix}'`);
      process.exit(1);
    }

    if (matches.length > 1) {
      console.error(`Ambiguous match for '${prefix}'. Did you mean:`);
      for (const m of matches) {
        console.error(`  ${m.project_name}  ${m.session_id}  ${m.machine}  ${m.title ?? ""}`);
      }
      process.exit(1);
    }

    const session = matches[0]!;

    if (undo) {
      await sessions.updateOne(
        { session_id: session.session_id, machine: session.machine },
        { $set: { deleted_at: null } }
      );
      console.log(`Restored ${session.title ?? shortId(session.session_id)}`);
    } else {
      await sessions.updateOne(
        { session_id: session.session_id, machine: session.machine },
        { $set: { deleted_at: new Date() } }
      );
      console.log(`Removed ${session.title ?? shortId(session.session_id)} (cs rm --undo ${shortId(session.session_id)} to restore)`);
    }
  });
}

async function cmdPrune(
  config: CsConfig,
  days: number,
  all: boolean
): Promise<void> {
  const machine = getHostname(config);

  await withDb(config, async (_db, sessions) => {
    // pruneFilter excludes anything named or tagged; candidates are the
    // unnamed + untagged sessions matching the age filter.
    const candidates = await sessions
      .find(pruneFilter(machine, { days, all }))
      .toArray();

    if (candidates.length === 0) {
      console.log("Nothing to prune.");
      return;
    }

    const result = await sessions.updateMany(
      { _id: { $in: candidates.map((c) => c._id) } },
      { $set: { deleted_at: new Date() } }
    );

    console.log(`Pruned ${result.modifiedCount} sessions (cs deleted to view, cs rm --undo <id> to restore)`);
  });
}

async function cmdDeleted(
  config: CsConfig,
  opts: { local: boolean; host: string | null }
): Promise<void> {
  await withDb(config, async (_db, sessions) => {
    const filter: Record<string, unknown> = { deleted_at: { $ne: null } };
    if (opts.local) {
      filter["machine"] = getHostname(config);
    } else if (opts.host) {
      filter["machine"] = opts.host.includes(".")
        ? { $regex: `^${escapeRegex(opts.host)}$`, $options: "i" }
        : { $regex: `^${escapeRegex(opts.host)}(\\.|\$)`, $options: "i" };
    }

    const results = await sessions
      .find(filter)
      .sort({ deleted_at: -1 })
      .limit(50)
      .toArray();

    if (results.length === 0) {
      console.log("No deleted sessions.");
      return;
    }

    const headers = ["PROJECT", "ID", "HOST", "DELETED", "TITLE"];
    const colWidths = [12, 14, 8, 10, 30];
    const rows = results.map((s) => {
      const proj = s.project_name.length > 12 ? s.project_name.slice(0, 11) + ">" : s.project_name;
      const title = s.title ?? "(no title)";
      const truncTitle = title.length > 30 ? title.slice(0, 29) + ">" : title;
      return [
        proj,
        dim(s.session_id.slice(0, 14)),
        machineColor(config.listFQDN ? s.machine : s.machine.split(".")[0]!),
        relativeTime(s.deleted_at!),
        truncTitle,
      ];
    });

    console.log(formatTable(headers, rows, colWidths));
  });
}

function purgeOneSession(
  session: SessionRecord,
  claudeDir: string
): { jsonlPath: string; sessionDir: string; deleted: string[] } {
  const pathHash = encodePathHash(session.project_path);
  const jsonlPath = join(claudeDir, pathHash, `${session.session_id}.jsonl`);
  const sessionDir = join(claudeDir, pathHash, session.session_id);
  const deleted: string[] = [];

  if (existsSync(jsonlPath)) {
    rmSync(jsonlPath);
    deleted.push(jsonlPath);
  }
  if (existsSync(sessionDir)) {
    rmSync(sessionDir, { recursive: true });
    deleted.push(sessionDir + "/");
  }

  // Kill its tmux session only if sync attributed one to this exact session
  // (it owns it and is running). Never by name: duplicates share a /rename
  // name, so a name match can be a different, live session.
  const owned = tmuxToKill(session);
  if (owned && Bun.which("tmux")) {
    Bun.spawnSync(["tmux", "kill-session", "-t", owned], { stdout: "pipe", stderr: "pipe" });
  }

  return { jsonlPath, sessionDir, deleted };
}

async function cmdPurge(
  config: CsConfig,
  patterns: string[],
  confirm: boolean,
  all: boolean,
  host: string | null,
  deletedOnly: boolean
): Promise<void> {
  const machine = getHostname(config);
  const claudeDir = join(homedir(), ".claude", "projects");
  const label = patterns.join(", ");

  await withDb(config, async (_db, sessions) => {
    // Find matching sessions
    let matches: SessionRecord[];

    if (all) {
      // Bulk mode: purgeBulkFilter matches the pattern but guards live
      // named/tagged sessions — a wildcard can only reach them once they've
      // been soft-deleted into the trash. --all takes a single pattern
      // (enforced at dispatch), so use the first.
      matches = await sessions
        .find(purgeBulkFilter(patterns[0] ?? "*", { host, deletedOnly }))
        .toArray();
    } else {
      // Single-target mode: resolve each pattern independently and accumulate
      // the union (deduped by session_id+machine). A pattern that doesn't
      // resolve is reported and skipped so one bad name can't abort purging the
      // rest of the list.
      const seen = new Set<string>();
      matches = [];
      let anyUnresolved = false;
      for (const pattern of patterns) {
        const found = await sessions
          .find({ $or: [
            { session_id: { $regex: `^${escapeRegex(pattern)}` } },
            { title: pattern },
            { project_name: pattern },
            { title: { $regex: `^${escapeRegex(pattern)}`, $options: "i" } },
          ]})
          .toArray();

        let filtered = found.filter((r) => r.session_id.startsWith(pattern));
        if (filtered.length === 0) filtered = found;

        if (filtered.length === 0) {
          console.error(`No session found matching '${pattern}'`);
          anyUnresolved = true;
          continue;
        }

        let resolved: SessionRecord[];
        if (filtered.length > 1) {
          // Prefer local
          const local = filtered.filter((m) => m.machine.toLowerCase() === machine.toLowerCase());
          if (local.length === 1) {
            resolved = local;
          } else {
            console.error(`Ambiguous match for '${pattern}'. Did you mean:`);
            for (const m of filtered) {
              console.error(`  ${m.project_name}  ${m.session_id}  ${m.machine}  ${m.title ?? ""}`);
            }
            anyUnresolved = true;
            continue;
          }
        } else {
          resolved = filtered;
        }

        for (const m of resolved) {
          const key = `${m.session_id}\0${m.machine}`;
          if (!seen.has(key)) {
            seen.add(key);
            matches.push(m);
          }
        }
      }

      // Preserve the historical exit(1) when a requested target can't be
      // resolved to anything to purge.
      if (matches.length === 0 && anyUnresolved) process.exit(1);
    }

    if (matches.length === 0) {
      console.log(`No sessions matching '${label}'${host ? ` on ${host}` : ""}.`);
      return;
    }

    const isLocal = (m: SessionRecord): boolean => m.machine.toLowerCase() === machine.toLowerCase();
    const localMatches = matches.filter(isLocal);
    const remoteMatches = matches.filter((m) => !isLocal(m));

    // Show what will be purged
    console.log(`${all ? "Bulk purge" : "Purge"} ${matches.length} session(s) matching '${label}':\n`);
    for (const s of matches) {
      const jsonlPath = join(claudeDir, encodePathHash(s.project_path), `${s.session_id}.jsonl`);
      const files = !isLocal(s) ? dim("files: on that host") : existsSync(jsonlPath) ? "files: yes" : dim("files: no");
      console.log(`  ${s.project_name}  ${s.session_id.slice(0, 14)}  ${s.machine}  ${s.title ?? "(no title)"}  ${files}`);
    }

    if (!confirm) {
      if (remoteMatches.length > 0) {
        console.log(yellow(`\n  ${remoteMatches.length} session(s) on other hosts will be purged there over SSH`));
      }
      console.log(`\nRun with --yes to confirm.`);
      return;
    }

    // Bulk: demand typed confirmation — one answer covers every host
    if (all && matches.length > 1 && !confirmTyped(`\nType YES to permanently delete ${matches.length} sessions: `)) {
      return;
    }

    let purged = 0;
    for (const s of localMatches) {
      const result = purgeOneSession(s, claudeDir);
      await sessions.deleteOne({ session_id: s.session_id, machine: s.machine });
      for (const f of result.deleted) console.log(`  Deleted ${f}`);
      purged++;
    }
    if (localMatches.length > 0) console.log(`\nPurged ${red(String(purged))} session(s) on this host.`);

    if (remoteMatches.length > 0 && !(await purgeOnRemoteHosts(config, remoteMatches))) process.exit(1);
  });
}

/** Read a typed confirmation from stdin; true only for exactly "YES". */
function confirmTyped(prompt: string): boolean {
  process.stdout.write(prompt);
  let answer: string;
  try {
    const buf = Buffer.alloc(10);
    const n = readSync(0, buf, 0, 10, null);
    answer = buf.subarray(0, n).toString().trim();
  } catch {
    console.log("\nAborted (no input available).");
    return false;
  }
  if (answer !== "YES") {
    console.log("Aborted.");
    return false;
  }
  return true;
}

/**
 * Purge already-confirmed sessions on the hosts they live on, over SSH. Each
 * host gets the exact session IDs (remotePurgeCommand). Returns false if any
 * host could not be reached or reported an error; the rest still proceed.
 */
async function purgeOnRemoteHosts(config: CsConfig, records: SessionRecord[]): Promise<boolean> {
  if (process.env["CS_NO_REMOTE"]) {
    // We are already the remote end of a purge; never fan out again.
    console.error(`Cannot purge ${records.length} session(s) on other hosts from here. Run cs purge there.`);
    return false;
  }
  let allOk = true;
  for (const [host, group] of groupByMachine(records)) {
    console.log(`\n${machineColor(host.split(".")[0]!)}: purging ${group.length} session(s) over SSH...`);
    const run = await sshTry(
      sshHostCandidates(host),
      remotePurgeCommand(remotePathSetup(config), group.map((g) => g.session_id))
    );
    for (const line of run.stdout.trim().split("\n").filter(Boolean)) console.log(`  ${line}`);
    if (run.exitCode !== 0) {
      allOk = false;
      console.error(`  ${red("failed")} ${dim(`(${firstLine(run.stderr) || `exit ${run.exitCode}`})`)} — its sessions were not purged`);
    }
  }
  return allOk;
}

interface OrphanDir {
  dir: string;     // absolute path to the ~/.claude/projects/ entry
  name: string;    // the path-hash dir name
  files: number;
  bytes: number;
}

// A project dir is orphaned when its decoded path no longer exists on disk —
// the exact condition `cs sync` uses to skip it (findValidProjectPath → null).
// Sharing the predicate keeps the skip-warning and this cleanup from drifting.
function scanOrphanDirs(claudeDir: string): OrphanDir[] {
  const orphans: OrphanDir[] = [];
  for (const name of readdirSync(claudeDir)) {
    const dir = join(claudeDir, name);
    let stat;
    try {
      stat = statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (findValidProjectPath(name) !== null) continue; // project still exists

    let files = 0;
    let bytes = 0;
    try {
      for (const entry of readdirSync(dir)) {
        try {
          const s = statSync(join(dir, entry));
          if (s.isFile()) {
            files++;
            bytes += s.size;
          }
        } catch {
          // unreadable entry — skip, still report the dir
        }
      }
    } catch {
      // unreadable dir — report with zero counts
    }
    orphans.push({ dir, name, files, bytes });
  }
  return orphans;
}

async function cmdPurgeOrphans(
  config: CsConfig,
  confirm: boolean
): Promise<void> {
  const claudeDir = join(homedir(), ".claude", "projects");
  if (!existsSync(claudeDir)) {
    console.log("~/.claude/projects/ not found — nothing to scan.");
    return;
  }

  const orphanDirs = scanOrphanDirs(claudeDir);
  const machine = getHostname(config);

  await withDb(config, async (_db, sessions) => {
    // Population B: DB records on this host whose project path is gone (the dir
    // may already have been removed, so this catches records the FS scan can't).
    const local = await sessions.find({ machine }).toArray();
    const staleRecords = local.filter((s) => !existsSync(s.project_path));

    // Keep-signal guard (same invariant as prune/purge --all): a live session
    // the user explicitly /rename'd or tagged is never bulk-destroyed — even when
    // its project dir is gone (e.g. a transiently unmounted drive). Those are
    // listed but skipped; single-target `cs purge <name>` can still remove them.
    const protectedStale = staleRecords.filter(isKeepSignalProtected);
    const removableRecords = staleRecords.filter((s) => !isKeepSignalProtected(s));
    // A protected stale record's on-disk dir must be spared too, or we'd orphan
    // the very record we kept. Match dirs by the same path-hash purge already uses.
    const protectedDirNames = new Set(protectedStale.map((s) => encodePathHash(s.project_path)));
    const removableDirs = orphanDirs.filter((o) => !protectedDirNames.has(o.name));

    if (removableDirs.length === 0 && removableRecords.length === 0) {
      if (protectedStale.length > 0) {
        console.log(`No removable orphans. ${yellow(String(protectedStale.length))} named/tagged session(s) with a missing project path were kept (use ${bold("cs purge <name>")} to remove one).`);
      } else {
        console.log("No orphans — every ~/.claude/projects/ dir resolves and no local DB record points at a missing path.");
      }
      return;
    }

    if (removableDirs.length > 0) {
      const totalBytes = removableDirs.reduce((n, o) => n + o.bytes, 0);
      console.log(`${bold("Orphaned project dirs")}: ${removableDirs.length} dir(s), ${formatBytes(totalBytes)} — project path no longer exists\n`);
      for (const o of removableDirs) {
        console.log(`  ${o.name}  ${dim(`${o.files} file(s), ${formatBytes(o.bytes)}`)}`);
      }
    }
    if (removableRecords.length > 0) {
      console.log(`\n${bold("Stale DB records")} on ${machine}: ${removableRecords.length} session(s) whose project path is gone\n`);
      for (const s of removableRecords) {
        console.log(`  ${s.project_name}  ${dim(s.session_id.slice(0, 14))}  ${dim(s.project_path)}`);
      }
    }
    if (protectedStale.length > 0) {
      console.log(`\n${dim(`Kept ${protectedStale.length} named/tagged session(s) with a missing project path (single-target 'cs purge <name>' to remove):`)}`);
      for (const s of protectedStale) {
        const label = s.agent_name ? `name:${s.agent_name}` : `tag:${s.tag}`;
        console.log(`  ${dim(`${s.project_name}  ${s.session_id.slice(0, 14)}  ${label}`)}`);
      }
    }

    if (!confirm) {
      console.log(`\nRun ${bold("cs purge --orphans --yes")} to permanently remove ${removableDirs.length ? "these dirs" : "these records"}.`);
      return;
    }

    // Bulk hard delete: demand typed confirmation, same gate as purge --all.
    const removeCount = removableDirs.length + removableRecords.length;
    if (removeCount > 1) {
      process.stdout.write(`\nType YES to permanently delete ${removableDirs.length} dir(s) + ${removableRecords.length} record(s): `);
      let answer: string;
      try {
        const buf = Buffer.alloc(10);
        const n = readSync(0, buf, 0, 10, null);
        answer = buf.subarray(0, n).toString().trim();
      } catch {
        console.log("\nAborted (no input available).");
        return;
      }
      if (answer !== "YES") {
        console.log("Aborted.");
        return;
      }
    }

    let removedDirs = 0;
    for (const o of removableDirs) {
      rmSync(o.dir, { recursive: true });
      console.log(`  Deleted ${o.dir}/`);
      removedDirs++;
    }

    let removedRecords = 0;
    for (const s of removableRecords) {
      await sessions.deleteOne({ session_id: s.session_id, machine: s.machine });
      removedRecords++;
    }

    const parts: string[] = [];
    if (removedDirs) parts.push(`${red(String(removedDirs))} orphaned dir(s)`);
    if (removedRecords) parts.push(`${red(String(removedRecords))} stale DB record(s)`);
    console.log(`\nPurged ${parts.join(", ")}.`);
  });
}

const GC_HEADERS = ["PROJECT", "ID", "HOST", "STATE", "UPDATED", "TITLE"];
const GC_WIDTHS = [12, 14, 8, 8, 10, 30];

function gcRow(config: CsConfig, s: SessionRecord): string[] {
  const proj = s.project_name.length > 12 ? s.project_name.slice(0, 11) + ">" : s.project_name;
  const title = s.title ?? "(no title)";
  const truncTitle = title.length > 30 ? title.slice(0, 29) + ">" : title;
  return [
    staleText(proj, s.updated_at),
    dim(s.session_id.slice(0, 14)),
    machineColor(config.listFQDN ? s.machine : s.machine.split(".")[0]!),
    stateColor(s.state),
    relativeTime(s.updated_at),
    staleText(truncTitle, s.updated_at),
  ];
}

async function cmdGc(
  config: CsConfig,
  confirm: boolean
): Promise<void> {
  await withDb(config, async (_db, sessions) => {
    const all = await sessions.find({ deleted_at: null }).toArray();
    const { remove: candidates, keptRunning } = gcPlan(all);

    if (keptRunning.length > 0) {
      console.log(`${bold("Kept")} ${keptRunning.length} older session(s) that are running:\n`);
      console.log(formatTable(GC_HEADERS, keptRunning.map((s) => gcRow(config, s)), GC_WIDTHS));
      console.log("");
    }

    if (candidates.length === 0) {
      console.log(keptRunning.length > 0
        ? "No other GC candidates."
        : "No GC candidates — each project+host has at most one session.");
      return;
    }

    const rows = candidates.map((s) => gcRow(config, s));

    console.log(`${bold("GC candidates")}: ${candidates.length} older session(s) in projects with multiple sessions\n`);
    console.log(formatTable(GC_HEADERS, rows, GC_WIDTHS));

    if (!confirm) {
      console.log(`\nRun ${bold("cs gc --yes")} to soft-delete these sessions.`);
      console.log(dim("  Then 'cs purge --deleted --all --yes' to permanently remove files."));
      return;
    }

    // Soft-delete: set deleted_at (same as cs rm)
    const now = new Date();
    let deleted = 0;
    for (const s of candidates) {
      await sessions.updateOne(
        { session_id: s.session_id, machine: s.machine },
        { $set: { deleted_at: now } }
      );
      deleted++;
    }

    console.log(`\nSoft-deleted ${yellow(String(deleted))} session(s). Use ${bold("cs deleted")} to review, ${bold("cs purge --deleted --all --yes")} to permanently remove.`);
  });
}

const DEFAULT_REPO_URL = "https://raw.githubusercontent.com/kshartman/claude-session/main";

// Warn (best-effort) when systemd would reap the agent on last logout, so a
// key added from a remote session won't survive disconnect. Degrades silently
// when loginctl is absent (non-systemd host) — non-zero exit yields no match.
function maybeWarnLinger(): void {
  const r = Bun.spawnSync(["bash", "-c", `loginctl show-user "$USER" -p Linger 2>/dev/null`]);
  if (r.stdout.toString().trim() === "Linger=no") {
    console.log(dim(
      "Note: Linger=no — the cs-agent dies on your last logout. " +
      "Run 'loginctl enable-linger $USER' to keep it across disconnects."
    ));
  }
}

// `cs add-key` — deterministically (re)load the key into the shared cs-agent,
// resetting its lifetime. Unlike attach's ensureLocalAgent, the ssh-add is
// unconditional (re-adding an identity resets its -t timer) and it never pkills
// a live agent (only starts one when the socket is dead). One invocation covers
// every session on the host since they share the one agent.
async function cmdAddKey(
  config: CsConfig,
  host: string | null,
  all: boolean
): Promise<void> {
  const machine = getHostname(config);
  const keyTimeout = config.agentKeyTimeout ?? 28800;
  const keyFileArg = config.agentKeyFile
    ? ` "${config.agentKeyFile.replace(/^~/, "$HOME")}"`
    : "";

  // $HOME expands on whichever host runs it, so the same script serves local
  // and remote. The explicit SSH_AUTH_SOCK export overrides any profile/dotfile
  // value, so add-key always targets the cs-agent regardless of dotfiles.
  const script = [
    `export SSH_AUTH_SOCK="${CS_AGENT_SOCK_SH}"`,
    remotePathSetup(config),
    `ssh-add -l >/dev/null 2>&1; rc=$?`,
    `[ "$rc" -eq 2 ] && eval $(ssh-agent -a "$SSH_AUTH_SOCK") >/dev/null 2>&1`,
    `echo "Adding SSH key (expires in ${Math.floor(keyTimeout / 3600)}h)..."`,
    `ssh-add -t ${keyTimeout}${keyFileArg}`,
  ].join("; ");

  const addLocal = async (): Promise<void> => {
    const proc = Bun.spawn(["bash", "-lc", script], {
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    await proc.exited;
    maybeWarnLinger();
  };

  const addRemote = async (h: string): Promise<boolean> => {
    const candidates = [h, h.toLowerCase(), ...hostnameVariants(h), h.split(".")[0]!.toLowerCase()];
    for (const tryHost of [...new Set(candidates)]) {
      const proc = Bun.spawn([
        "ssh", tryHost, "-o", "ControlPath=none", "-t", script,
      ], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      if ((await proc.exited) === 0) return true;
    }
    return false;
  };

  const isLocalHost = (h: string): boolean =>
    h.toLowerCase() === machine.toLowerCase() ||
    h.toLowerCase() === machine.split(".")[0]!.toLowerCase();

  if (all) {
    const hosts = await withDb(config, async (_db, sessions) => {
      return sessions.aggregate([{ $group: { _id: "$machine" } }]).toArray();
    });
    console.log(`${machine.split(".")[0]!}:`);
    await addLocal();
    const remoteHosts = hosts.map((h) => h["_id"] as string)
      .filter((h) => h.toLowerCase() !== machine.toLowerCase());
    for (const h of remoteHosts) {
      console.log(`\n${h.split(".")[0]!}:`);
      const ok = await addRemote(h);
      if (!ok) console.log(`  ${dim("unreachable")}`);
    }
  } else if (host && !isLocalHost(host)) {
    await addRemote(host);
  } else {
    await addLocal();
  }
}

async function cmdAgentStop(
  config: CsConfig,
  host: string | null,
  all: boolean
): Promise<void> {
  const machine = getHostname(config);
  const agentSock = CS_AGENT_SOCK_SH;

  const stopLocal = () => {
    const sock = CS_AGENT_SOCK;
    Bun.spawnSync(["bash", "-c", `pkill -f "ssh-agent -a ${sock}" 2>/dev/null; rm -f "${sock}"`]);
  };

  const stopRemote = async (h: string): Promise<boolean> => {
    for (const tryHost of sshHostCandidates(h)) {
      const proc = Bun.spawn([
        "ssh", tryHost, "-o", "ControlPath=none", "-o", "ConnectTimeout=5", "-o", "BatchMode=yes",
        `pkill -f "ssh-agent -a ${agentSock}" 2>/dev/null; rm -f "${agentSock}"`,
      ], { stdout: "pipe", stderr: "pipe" });
      if ((await proc.exited) === 0) return true;
    }
    return false;
  };

  if (all) {
    // Stop on all known hosts
    const hosts = await withDb(config, async (_db, sessions) => {
      return sessions.aggregate([{ $group: { _id: "$machine" } }]).toArray();
    });

    // Local first
    stopLocal();
    console.log(`  ${machine.split(".")[0]!}: stopped`);

    // Remote
    const remoteHosts = hosts.map((h) => h["_id"] as string)
      .filter((h) => h.toLowerCase() !== machine.toLowerCase());
    for (const h of remoteHosts) {
      const shortName = h.split(".")[0]!;
      const ok = await stopRemote(h);
      console.log(`  ${shortName}: ${ok ? "stopped" : dim("unreachable")}`);
    }
  } else if (host) {
    // Stop on specific host
    if (host.toLowerCase() === machine.toLowerCase() || host.toLowerCase() === machine.split(".")[0]!.toLowerCase()) {
      stopLocal();
    } else {
      await stopRemote(host);
    }
    console.log(`Agent stopped on ${host}`);
  } else {
    // Stop locally
    stopLocal();
    console.log(`Agent stopped`);
  }
}

function getBaseUrl(): string {
  // Priority: env var > config > default (GitHub)
  if (process.env["CS_REPO_URL"]) return process.env["CS_REPO_URL"];
  try {
    const cfg = loadConfig();
    if (cfg.repoUrl) return cfg.repoUrl;
  } catch { /* config not available */ }
  return DEFAULT_REPO_URL;
}

function ensureCron(): void {
  try {
    let noCron = false;
    try {
      const cfg = loadConfig();
      noCron = cfg.noCron === true;
    } catch { /* config not available */ }

    if (noCron) return;

    // The periodic sync can run before (or without) a config, so it uses the
    // default dirs, appended like every other cs-built PATH.
    const syncPathSetup = pathAppendStatement(remotePathDirs(DEFAULT_REMOTE_PATH).dirs);
    const isMac = process.platform === "darwin";

    if (isMac) {
      // macOS: use launchctl / LaunchAgents
      const csUser = process.env["USER"] ?? "user";
      const label = `com.${csUser}.cs-sync`;
      const plistPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
      if (existsSync(plistPath)) return;

      // Named wrapper so macOS Login Items lists this agent as "cs-sync" rather
      // than "bash": BTM names background items by static inspection of the
      // program in the plist, so ProgramArguments[0] must be a distinctly named
      // executable (not /bin/bash -c …).
      const wrapperPath = join(homedir(), ".local", "bin", "cs-sync");
      const wrapper = `#!/bin/bash
# cs sync helper — named so macOS Login Items shows "cs-sync", not "bash".
${syncPathSetup}
exec cs sync --quiet
`;

      const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${label}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${wrapperPath}</string>
    </array>
    <key>StartInterval</key>
    <integer>300</integer>
    <key>RunAtLoad</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/cs-sync.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/cs-sync-err.log</string>
</dict>
</plist>`;

      try {
        mkdirSync(join(homedir(), ".local", "bin"), { recursive: true });
        writeFileSync(wrapperPath, wrapper);
        chmodSync(wrapperPath, 0o755);
        mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
        writeFileSync(plistPath, plist);
        Bun.spawnSync(["launchctl", "load", plistPath]);
        console.log(`Added launchctl: sync every 5 minutes`);
      } catch {
        console.log(dim(`Could not create LaunchAgent — add manually`));
      }
    } else {
      // Linux: use crontab
      const cron = Bun.spawnSync(["bash", "-c", "crontab -l 2>/dev/null"]);
      const cronOut = cron.stdout.toString();
      if (!cronOut.includes("cs sync")) {
        const cronLine = `*/5 * * * * ${syncPathSetup}; cs sync --quiet 2>/dev/null`;
        const script = `existing=$(crontab -l 2>/dev/null)\nprintf '%s\\n%s\\n' "$existing" '${cronLine}' | crontab -`;
        const result = Bun.spawnSync(["bash", "-c", script]);
        if (result.exitCode === 0) {
          console.log(`Added cron: sync every 5 minutes`);
        } else {
          console.log(dim(`Could not add cron entry — add manually: ${cronLine}`));
        }
      }
    }
  } catch {
    // skip
  }
}

/** The version the repo is publishing. Throws so callers pick their own policy. */
async function fetchRemoteVersion(): Promise<string> {
  const resp = await fetch(`${getBaseUrl()}/VERSION`);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return (await resp.text()).trim();
}

/** Mirror origin for the checksum cross-check: CS_MIRROR_URL > config mirrorUrl > none. */
function getMirrorUrl(): string | undefined {
  const fromEnv = process.env["CS_MIRROR_URL"];
  if (fromEnv) return fromEnv;
  // No config file is a legitimate "no mirror configured". A config that exists
  // but won't load throws, so a broken config can't silently drop the check.
  if (!existsSync(CONFIG_PATH)) return undefined;
  return loadConfig().mirrorUrl;
}

async function fetchChecksumText(label: string, baseUrl: string): Promise<string> {
  try {
    const resp = await fetch(`${baseUrl}/cs.bundle.js.sha256`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  } catch (err) {
    throw new Error(`${label} checksum unavailable from ${baseUrl}: ${err}`);
  }
}

/**
 * The bundle checksum to trust. With a mirror configured, both origins must
 * publish the same checksum, so compromising one origin can't pass a bad
 * bundle. Without one it rests on the primary alone, and we say so.
 */
async function fetchTrustedChecksum(): Promise<string> {
  const primaryUrl = getBaseUrl();
  const primaryText = await fetchChecksumText("primary", primaryUrl);
  const mirrorUrl = getMirrorUrl();
  if (!mirrorUrl) {
    const hash = parseChecksum(primaryText);
    if (!hash) throw new Error("primary checksum is missing or malformed");
    console.log(dim("  checksum from one origin only — set mirrorUrl to cross-check a second"));
    return hash;
  }
  const problem = mirrorUrlProblem(primaryUrl, mirrorUrl);
  if (problem) throw new Error(problem);
  const check = crossCheckChecksums(primaryText, await fetchChecksumText("mirror", mirrorUrl));
  if (!check.ok) throw new Error(check.reason);
  console.log(dim(`  checksum confirmed by mirror (${new URL(mirrorUrl).host})`));
  return check.hash;
}

async function cmdUpdate(force = false): Promise<void> {
  let remoteVersion: string;
  try {
    remoteVersion = await fetchRemoteVersion();
  } catch (err) {
    console.error(`Failed to check for updates: ${err}`);
    process.exit(1);
  }

  if (remoteVersion === VERSION && !force) {
    console.log(`cs v${VERSION} is up to date.`);
    ensureCron();
    return;
  }

  console.log(force && remoteVersion === VERSION
    ? `Force updating cs v${VERSION}...`
    : `Updating cs v${VERSION} → v${remoteVersion}...`);

  // Establish the checksum first — fail closed if it's missing, malformed, or
  // the origins disagree, so we never overwrite the running binary with an
  // unverifiable bundle. This is the only trust anchor on the self-update path.
  let expectedHash: string;
  try {
    expectedHash = await fetchTrustedChecksum();
  } catch (err) {
    console.error(`Refusing to update: could not establish a trusted bundle checksum (${err}).`);
    process.exit(1);
  }

  // Download new bundle and verify it against the checksum before installing.
  const binPath = `${homedir()}/.local/bin/cs`;
  try {
    const resp = await fetch(`${getBaseUrl()}/cs.bundle.js`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const buf = Buffer.from(await resp.arrayBuffer());
    const actualHash = createHash("sha256").update(buf).digest("hex");
    if (actualHash !== expectedHash) {
      console.error(
        `Refusing to update: bundle checksum mismatch — not installing.\n` +
        `  expected ${expectedHash}\n  actual   ${actualHash}`
      );
      process.exit(1);
    }
    await Bun.write(binPath, buf);
    chmodSync(binPath, 0o755);
  } catch (err) {
    console.error(`Failed to download bundle: ${err}`);
    process.exit(1);
  }

  // Update man page
  const manPath = `${homedir()}/.local/share/man/man1/cs.1`;
  try {
    const resp = await fetch(`${getBaseUrl()}/cs.1`);
    if (resp.ok) {
      mkdirSync(`${homedir()}/.local/share/man/man1`, { recursive: true });
      await Bun.write(manPath, await resp.text());
    }
  } catch {
    // Man page update is non-critical
  }

  console.log(`Updated to cs v${remoteVersion}`);
  ensureCron();
}

/**
 * The PATH setup statement every cs-built shell runs so non-interactive shells
 * find cs, bun, tmux and claude: config.remotePath dirs, APPENDED (see
 * pathAppendStatement). Rejected remotePath entries are reported, not dropped
 * silently.
 */
function remotePathSetup(config: CsConfig): string {
  const { dirs, rejected } = remotePathDirs(config.remotePath ?? DEFAULT_REMOTE_PATH);
  if (rejected.length > 0) {
    console.error(dim(`remotePath: ignoring ${rejected.map((r) => JSON.stringify(r)).join(", ")} (must be absolute or under $HOME)`));
  }
  return pathAppendStatement(dirs);
}

interface SshResult {
  host: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run a command over SSH, trying each host spelling until one exits 0. */
async function sshTry(tryHosts: string[], command: string): Promise<SshResult> {
  let last: SshResult = {
    host: tryHosts[0] ?? "",
    exitCode: 255,
    stdout: "",
    stderr: "no host candidates",
  };
  for (const host of tryHosts) {
    const proc = Bun.spawn([
      "ssh", host, "-o", "ControlPath=none", "-o", "ConnectTimeout=5", "-o", "BatchMode=yes",
      command,
    ], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    last = { host, exitCode: await proc.exited, stdout, stderr };
    if (last.exitCode === 0) return last;
  }
  return last;
}

type UpdateOutcome = "updated" | "unreachable" | "failed";

/**
 * Update one host and report what actually happened. A non-zero exit from the
 * update command is not conclusive — the host may simply be asleep, or the
 * connection may have dropped after the install completed — so on failure we
 * ask the host what version it is running rather than guessing from the exit
 * code alone.
 */
async function updateHost(
  config: CsConfig,
  host: string,
  target: string | null
): Promise<{ outcome: UpdateOutcome; line: string }> {
  const tryHosts = sshHostCandidates(host);
  const run = await sshTry(tryHosts, `${remotePathSetup(config)}; cs update`);
  if (run.exitCode === 0) {
    return { outcome: "updated", line: run.stdout.trim().split("\n").pop() ?? "done" };
  }

  const reason = firstLine(run.stderr) || `exit ${run.exitCode}`;
  const probe = await sshTry(tryHosts, `${remotePathSetup(config)}; cs version`);
  if (probe.exitCode !== 0) {
    return { outcome: "unreachable", line: dim(`unreachable — ${reason}`) };
  }

  const version = parseVersionOutput(probe.stdout);
  if (version && target && version === target) {
    return {
      outcome: "updated",
      line: `${green(`cs v${version}`)} ${dim(`(update command errored: ${reason})`)}`,
    };
  }
  return {
    outcome: "failed",
    line: `${red("failed")} — still on ${version ? `v${version}` : "an unknown version"} ${dim(`(${reason})`)}`,
  };
}

async function cmdUpdateAll(config: CsConfig): Promise<void> {
  await cmdUpdate();

  const target = await fetchRemoteVersion().catch(() => null);
  const { targets: remoteHosts, stale } = await withDb(config, async (db, sessions) => {
    const registered = await db.collection<HostRecord>("hosts").find({}).toArray();
    const sessionHosts = (await sessions.distinct("machine")).filter((m): m is string => typeof m === "string");
    const cutoff = new Date(Date.now() - FLEET_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
    return fleetHosts({ registered, sessionHosts, local: getHostname(config) }, cutoff);
  });

  if (stale.length > 0) {
    console.log(dim(`\nSkipping ${stale.length} host(s) not synced in ${FLEET_MAX_AGE_DAYS} days: ${stale.join(", ")}`));
  }
  if (remoteHosts.length === 0) {
    console.log("\nNo remote hosts to update.");
    return;
  }

  console.log(`\nUpdating ${remoteHosts.length} remote host(s)...`);
  const tally: Record<UpdateOutcome, number> = { updated: 0, unreachable: 0, failed: 0 };
  for (const host of remoteHosts) {
    process.stdout.write(`  ${host.split(".")[0]!}: `);
    const { outcome, line } = await updateHost(config, host, target);
    tally[outcome] += 1;
    console.log(line);
  }

  const parts = [`${tally.updated} up to date`];
  if (tally.unreachable) parts.push(dim(`${tally.unreachable} unreachable`));
  if (tally.failed) parts.push(red(`${tally.failed} failed`));
  console.log(`\n${parts.join(", ")}.`);
}

// --- usage ---

/** Column the description text starts in, for both usage tables. */
const HELP_DESC_COL = 34;

/** "  <synopsis>  <description>", wrapping to a second line when it won't fit. */
function helpRow(synopsis: string, description: string): string {
  const left = `  ${synopsis}`;
  if (left.length > HELP_DESC_COL + 10) {
    return `${left}\n${" ".repeat(HELP_DESC_COL)}${description}`;
  }
  return left + " ".repeat(Math.max(2, HELP_DESC_COL - left.length)) + description;
}

/**
 * The command table is rendered from commands.ts, the same source the man page
 * and README are generated from — so a flag can't be documented in one and
 * missing from another.
 */
function printUsage(): void {
  const commandRows: string[] = [];
  for (const cmd of COMMANDS) {
    if (cmd.summary === undefined) continue;
    const args = cmd.helpArgs ?? cmd.args ?? "";
    commandRows.push(helpRow(args ? `${cmd.name} ${args}` : cmd.name, cmd.summary));
    for (const v of cmd.variants ?? []) {
      commandRows.push(helpRow(v.args ? `${v.name} ${v.args}` : v.name, v.summary));
    }
  }
  const optionRows = LIST_OPTIONS.map((o) => helpRow(o.term, o.help ?? o.desc));

  console.log(`${bold("cs")} — Claude Session Manager

${bold("Usage:")}
${commandRows.join("\n")}

${bold("List options:")}
${optionRows.join("\n")}

${bold("Install:")}
  curl -sSL ${getBaseUrl()}/install-remote.sh | bash
  curl ... | bash -s -- --nocron --noconfig   (skip cron/config)

${bold("Environment:")}
  CS_REPO_URL                     Override repo URL for update/install
  CS_MIRROR_URL                   Second origin whose checksum must match (update/install)
  NO_COLOR                        Disable color output
  FORCE_COLOR                     Color even when output is not a terminal`);
}

// --- main ---

function loadConfigOrExit(): CsConfig {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}

/**
 * Map argv to the ARG_SPECS key and the arguments after the command word.
 * A bare dashboard invocation starts with a flag, so all its args belong to it.
 */
function commandKey(argv: string[]): { key: string; rest: string[] } {
  const first = argv[0];
  if (first === "--version") return { key: "version", rest: argv.slice(1) };
  if (first === undefined || first.startsWith("-")) return { key: "", rest: argv };
  return { key: first, rest: argv.slice(1) };
}

/** Parse argv against the command's spec; exit 1 on an unknown command or bad args. */
function parseCommandLine(argv: string[]): { key: string; p: ParsedArgs } {
  const { key, rest } = commandKey(argv);
  const spec = ARG_SPECS[key];
  if (!spec) {
    console.error(`Unknown command: ${key}\n`);
    printUsage();
    process.exit(1);
  }
  const parsed = parseArgs(rest, spec);
  if (!parsed.ok) {
    console.error(`cs${key ? ` ${key}` : ""}: ${parsed.error}`);
    console.error(`Run ${bold("cs --help")} for usage.`);
    process.exit(1);
  }
  return { key, p: parsed.args };
}

function hostArg(p: ParsedArgs): string | null {
  return p.values.get("--host") ?? null;
}

/** A positive integer flag value, its default when absent; exit 1 if malformed. */
function intArg(p: ParsedArgs, flag: string, fallback: number): number {
  const raw = p.values.get(flag);
  if (raw === undefined) return fallback;
  const n = parsePositiveInt(raw);
  if (n === null) {
    console.error(`${flag} needs a positive integer, got '${raw}'`);
    process.exit(1);
  }
  return n;
}

/** Positional `i`, or print usage and exit 1 when it is missing. */
function requirePositional(p: ParsedArgs, i: number, usage: string): string {
  const v = p.positionals[i];
  if (v === undefined) {
    console.error(`Usage: ${usage}`);
    process.exit(1);
  }
  return v;
}

function sortArg(p: ParsedArgs): SortField | null {
  if (!p.present.has("--sort")) return null;
  const val = p.values.get("--sort");
  if (val === undefined) return "title"; // --sort alone defaults to title
  if (!SORT_FIELDS.includes(val as SortField)) {
    console.error(`Invalid sort field: ${val}. Valid: ${SORT_FIELDS.join(", ")}`);
    process.exit(1);
  }
  return val as SortField;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    printUsage();
    return;
  }

  const { key, p } = parseCommandLine(argv);

  // Commands that don't need config/db
  switch (key) {
    case "status":
      await cmdStatus();
      return;
    case "version":
      console.log(`cs v${VERSION}`);
      return;
    case "update":
      if (p.present.has("--all")) await cmdUpdateAll(loadConfigOrExit());
      else await cmdUpdate(p.present.has("--force"));
      return;
  }

  await dispatch(key, p, loadConfigOrExit());
}

async function dispatch(key: string, p: ParsedArgs, config: CsConfig): Promise<void> {
  const has = (flag: string): boolean => p.present.has(flag);
  switch (key) {
    case "":
      await cmdDashboard(config, sortArg(p), has("--orphans"));
      break;

    case "sync":
      await cmdSync(config, has("--quiet"));
      break;

    case "list":
      await cmdList(config, {
        local: has("--local"),
        host: hostArg(p),
        project: p.values.get("--project") ?? null,
        limit: intArg(p, "--limit", 40),
        sort: sortArg(p),
        history: has("--all"),
      });
      break;

    case "launch": {
      const project = requirePositional(p, 0, "cs launch <project> [prompt]");
      const prompt = p.positionals.slice(1).join(" ") || null;
      await cmdLaunch(config, project, prompt);
      break;
    }

    case "adopt":
      await cmdAdopt(config, requirePositional(p, 0, "cs adopt <session_id_prefix> [--attach]"), has("--attach"));
      break;

    case "attach": {
      const prefix = requirePositional(p, 0, "cs attach <id-or-name> [--host <name>] [--latest]");
      await cmdAttach(config, prefix, hostArg(p), has("--latest"));
      break;
    }

    case "kill": {
      const all = has("--all");
      const pattern = p.positionals[0] ?? null;
      if (!all && !pattern) {
        console.error("Usage: cs kill <id-or-name> [--host <name>] | cs kill --all [--host <name>]");
        process.exit(1);
      }
      await cmdKill(config, { pattern, host: hostArg(p), all });
      break;
    }

    case "resume":
      await cmdResume(config);
      break;

    case "last":
      await cmdLast(config);
      break;

    case "tag": {
      const usage = "cs tag <session_id_prefix> <label>";
      await cmdTag(config, requirePositional(p, 0, usage), requirePositional(p, 1, usage));
      break;
    }

    case "info":
      await cmdInfo(config, requirePositional(p, 0, "cs info <session_id_prefix>"));
      break;

    case "hosts":
      await cmdHosts(config);
      break;

    case "rm":
      await cmdRm(config, requirePositional(p, 0, "cs rm <id-or-name> [--undo]"), has("--undo"));
      break;

    case "prune":
      await cmdPrune(config, intArg(p, "--days", 30), has("--all"));
      break;

    case "deleted":
      await cmdDeleted(config, { local: has("--local"), host: hostArg(p) });
      break;

    case "gc":
      await cmdGc(config, has("--yes"));
      break;

    case "purge":
      await dispatchPurge(config, p);
      break;

    case "add-key":
      await cmdAddKey(config, hostArg(p), has("--all"));
      break;

    case "agent":
      if (p.positionals[0] !== "stop") {
        console.error("Usage: cs agent stop [--host <name>] [--all]");
        process.exit(1);
      }
      await cmdAgentStop(config, hostArg(p), has("--all"));
      break;
  }
}

async function dispatchPurge(config: CsConfig, p: ParsedArgs): Promise<void> {
  const yes = p.present.has("--yes");
  if (p.present.has("--orphans")) {
    await cmdPurgeOrphans(config, yes);
    return;
  }
  const all = p.present.has("--all");
  if (all && p.positionals.length > 1) {
    console.error("cs purge --all takes a single pattern. To purge specific sessions, list them without --all: cs purge <s1> <s2> ...");
    process.exit(1);
  }
  const patterns = p.positionals.length > 0 ? [...p.positionals] : (all ? ["*"] : []);
  if (patterns.length === 0) {
    console.error("Usage: cs purge <pattern> [<pattern>...] [--yes] [--all] [--host <name>] [--deleted]");
    process.exit(1);
  }
  await cmdPurge(config, patterns, yes, all, hostArg(p), p.present.has("--deleted"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
