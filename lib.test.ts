import { describe, test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  decodePathHash,
  encodePathHash,
  parseSessionJsonl,
  pruneFilter,
  purgeBulkFilter,
  isKeepSignalProtected,
  escapeRegex,
  detectState,
  matchPrefix,
  fleetHosts,
  tmuxToKill,
  remotePurgeCommand,
  remotePathDirs,
  pathAppendStatement,
  DEFAULT_REMOTE_PATH,
  groupByMachine,
  gcPlan,
  collapseHistory,
  liveTmuxClaims,
  tmuxOwners,
  isRunning,
  parseArgs,
  parsePositiveInt,
  sameProjectCandidates,
  parsePickChoice,
  shortId,
  tmuxName,
  shellQuote,
  relativeTime,
  formatBytes,
  padRight,
  formatTable,
  redactUri,
  stateColor,
  colorEnabled,
  SCHEMA_VERSION,
  hostnameVariants,
  sshHostCandidates,
  parseVersionOutput,
  parseChecksum,
  mirrorUrlProblem,
  crossCheckChecksums,
  firstLine,
} from "./lib";
import { ARG_SPECS, COMMANDS } from "./commands";

// --- config ---

describe("redactUri", () => {
  test("redacts password from MongoDB URI", () => {
    const uri = "mongodb://claude:s3cret@your-mongo-host:27017/claude";
    expect(redactUri(uri)).toBe("mongodb://claude:***@your-mongo-host:27017/claude");
  });

  test("handles URI without credentials", () => {
    const uri = "mongodb://localhost:27017/test";
    expect(redactUri(uri)).toBe("mongodb://localhost:27017/test");
  });
});

// --- path decoding ---

describe("decodePathHash", () => {
  test("decodes simple path hash", () => {
    expect(decodePathHash("-home-user-projects-myapp")).toBe(
      "/home/user/projects/myapp"
    );
  });

  test("returns non-prefixed strings as-is", () => {
    expect(decodePathHash("some-other-thing")).toBe("some-other-thing");
  });
});

describe("encodePathHash", () => {
  test("encodes a simple path", () => {
    expect(encodePathHash("/home/user/projects/myapp")).toBe(
      "-home-user-projects-myapp"
    );
  });

  test("round-trips with decodePathHash for hyphen-free paths", () => {
    const p = "/home/user/projects/myapp";
    expect(decodePathHash(encodePathHash(p))).toBe(p);
  });

  test("collapses dots to hyphens (lossy, like Claude's encoding)", () => {
    expect(encodePathHash("/home/user/example.com")).toBe(
      "-home-user-example-com"
    );
  });
});

// --- jsonl parsing ---

describe("parseSessionJsonl", () => {
  test("counts messages and extracts title, sessionName, earliest timestamp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-test-"));
    const file = join(dir, "s.jsonl");
    try {
      const lines = [
        JSON.stringify({ type: "user", message: { content: "first human message" }, timestamp: "2026-01-02T00:00:00Z" }),
        JSON.stringify({ type: "assistant", message: { content: "hi" }, timestamp: "2026-01-01T00:00:00Z" }),
        JSON.stringify({ type: "user", agentName: "my-renamed", message: { content: "second" }, timestamp: "2026-01-03T00:00:00Z" }),
        JSON.stringify({ type: "summary" }),
        "{ this line is malformed",
      ];
      writeFileSync(file, lines.join("\n") + "\n");
      const r = await parseSessionJsonl(file);
      expect(r.messageCount).toBe(3); // 2 user + 1 assistant; summary/malformed skipped
      expect(r.title).toBe("first human message");
      expect(r.sessionName).toBe("my-renamed");
      expect(r.startedAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("extracts title from array-of-blocks content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-test-"));
    const file = join(dir, "s.jsonl");
    try {
      writeFileSync(file, JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "blocky title" }] } }) + "\n");
      const r = await parseSessionJsonl(file);
      expect(r.title).toBe("blocky title");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("skips a malformed partial tail line with no trailing newline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-test-"));
    const file = join(dir, "s.jsonl");
    try {
      writeFileSync(file, JSON.stringify({ type: "user", message: { content: "ok" } }) + '\n{"type":"user","mess');
      const r = await parseSessionJsonl(file);
      expect(r.messageCount).toBe(1);
      expect(r.title).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

// --- state detection ---

describe("detectState", () => {
  test("detects WAITING from permission prompt", () => {
    const content = "Do you want to allow this tool? [Y/n]";
    expect(detectState(content)).toBe("WAITING");
  });

  test("detects WAITING from Claude input prompt", () => {
    const content = "some output\n❯\n";
    expect(detectState(content)).toBe("WAITING");
  });

  test("detects WORKING from spinner", () => {
    const content = "Thinking ⠋";
    expect(detectState(content)).toBe("WORKING");
  });

  test("detects WORKING from ellipsis", () => {
    const content = "Generating code...";
    expect(detectState(content)).toBe("WORKING");
  });

  test("detects IDLE from static content", () => {
    const content = "Task completed successfully.";
    expect(detectState(content)).toBe("IDLE");
  });

  test("returns null for empty content", () => {
    expect(detectState("")).toBeNull();
    expect(detectState("   \n  ")).toBeNull();
  });
});

// --- prefix matching ---

describe("matchPrefix", () => {
  const records = [
    { session_id: "abc12345-0000-0000-0000-000000000000" },
    { session_id: "abc12399-0000-0000-0000-000000000000" },
    { session_id: "def00000-0000-0000-0000-000000000000" },
  ];

  test("matches single prefix", () => {
    const result = matchPrefix(records, "def");
    expect(result).toHaveLength(1);
    expect(result[0]!.session_id).toStartWith("def");
  });

  test("matches multiple prefixes", () => {
    const result = matchPrefix(records, "abc123");
    expect(result).toHaveLength(2);
  });

  test("returns empty for no match", () => {
    const result = matchPrefix(records, "zzz");
    expect(result).toHaveLength(0);
  });

  test("exact prefix match", () => {
    const result = matchPrefix(records, "abc12345");
    expect(result).toHaveLength(1);
  });
});

describe("sameProjectCandidates", () => {
  const rec = (id: string, project: string, iso: string) => ({
    session_id: id,
    project_name: project,
    updated_at: new Date(iso),
  });

  test("same project: returns all, newest first", () => {
    const result = sameProjectCandidates([
      rec("old", "myapp", "2026-10-01T00:00:00Z"),
      rec("new", "myapp", "2026-10-03T00:00:00Z"),
      rec("mid", "myapp", "2026-10-02T00:00:00Z"),
    ]);
    expect(result?.map((r) => r.session_id)).toEqual(["new", "mid", "old"]);
  });

  test("mixed projects: null", () => {
    const result = sameProjectCandidates([
      rec("a", "myapp", "2026-10-01T00:00:00Z"),
      rec("b", "otherapp", "2026-10-02T00:00:00Z"),
    ]);
    expect(result).toBeNull();
  });

  test("empty input: null", () => {
    expect(sameProjectCandidates([])).toBeNull();
  });

  test("does not mutate input order", () => {
    const input = [rec("old", "myapp", "2026-10-01T00:00:00Z"), rec("new", "myapp", "2026-10-02T00:00:00Z")];
    sameProjectCandidates(input);
    expect(input[0]!.session_id).toBe("old");
  });
});

describe("parsePickChoice", () => {
  test("empty / newline selects default (first)", () => {
    expect(parsePickChoice("", 3)).toBe(0);
    expect(parsePickChoice("\n", 3)).toBe(0);
  });

  test("valid 1-based number → 0-based index", () => {
    expect(parsePickChoice("1\n", 3)).toBe(0);
    expect(parsePickChoice(" 3 ", 3)).toBe(2);
  });

  test("out of range or non-numeric → null", () => {
    expect(parsePickChoice("0", 3)).toBeNull();
    expect(parsePickChoice("4", 3)).toBeNull();
    expect(parsePickChoice("-1", 3)).toBeNull();
    expect(parsePickChoice("2x", 3)).toBeNull();
    expect(parsePickChoice("abc", 3)).toBeNull();
  });

  test("no candidates → null even for default", () => {
    expect(parsePickChoice("", 0)).toBeNull();
  });
});

// --- helpers ---

describe("shortId", () => {
  test("returns first 8 chars", () => {
    expect(shortId("abc12345-6789-0000-0000-000000000000")).toBe("abc12345");
  });
});

describe("tmuxName", () => {
  test("uses title when available", () => {
    expect(tmuxName("abc12345-6789-0000-0000-000000000000", "my-session", "myproject")).toBe("my-session");
  });

  test("uses project-shortid when no title", () => {
    expect(tmuxName("abc12345-6789-0000-0000-000000000000", null, "myproject")).toBe("myproject-abc12345");
  });

  test("uses shortid when no title or project", () => {
    expect(tmuxName("abc12345-6789-0000-0000-000000000000", null, null)).toBe("abc12345");
  });

  test("sanitizes special chars in title", () => {
    expect(tmuxName("abc12345-6789-0000-0000-000000000000", "my.session:v2", "proj")).toBe("my-session-v2");
    expect(tmuxName("abc12345-6789-0000-0000-000000000000", "read this project, understand", "proj")).toBe("read-this-project-understand");
  });
});

describe("relativeTime", () => {
  test("shows 'just now' for recent", () => {
    expect(relativeTime(new Date())).toBe("just now");
  });

  test("shows minutes", () => {
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    expect(relativeTime(fiveMinAgo)).toBe("5m ago");
  });

  test("shows hours", () => {
    const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    expect(relativeTime(threeHoursAgo)).toBe("3h ago");
  });

  test("shows days", () => {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    expect(relativeTime(twoDaysAgo)).toBe("2d ago");
  });
});

// --- size formatting ---

describe("formatBytes", () => {
  test("bytes under 1K", () => {
    expect(formatBytes(0)).toBe("0B");
    expect(formatBytes(512)).toBe("512B");
    expect(formatBytes(1023)).toBe("1023B");
  });

  test("kilobytes", () => {
    expect(formatBytes(1024)).toBe("1K");
    expect(formatBytes(184 * 1024)).toBe("184K");
  });

  test("megabytes", () => {
    expect(formatBytes(1024 * 1024)).toBe("1.0M");
    expect(formatBytes(Math.round(2.5 * 1024 * 1024))).toBe("2.5M");
  });

  test("gigabytes", () => {
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe("3.0G");
  });
});

// --- table formatting ---

describe("padRight", () => {
  test("pads plain string", () => {
    expect(padRight("hi", 5)).toBe("hi   ");
  });

  test("strips ANSI for length calculation", () => {
    const colored = "\x1b[31mhi\x1b[0m"; // red "hi"
    const padded = padRight(colored, 5);
    // Should have 3 spaces of padding (visible "hi" = 2 chars)
    expect(padded).toBe(`${colored}   `);
  });
});

describe("formatTable", () => {
  test("formats basic table", () => {
    const result = formatTable(
      ["NAME", "AGE"],
      [["Alice", "30"], ["Bob", "25"]],
      [10, 5]
    );
    expect(result).toContain("NAME");
    expect(result).toContain("Alice");
    expect(result).toContain("Bob");
    expect(result).toContain("─");
  });
});

// --- mongo filters ---

describe("pruneFilter", () => {
  test("scopes to machine, live only, and excludes named + tagged + running", () => {
    const f = pruneFilter("host1", { days: 30, all: true });
    expect(f["machine"]).toBe("host1");
    expect(f["deleted_at"]).toBeNull();
    expect(f["$and"]).toEqual([
      { $or: [{ tag: null }, { tag: { $exists: false } }] },
      { $or: [{ agent_name: null }, { agent_name: { $exists: false } }] },
      { state: { $nin: ["WORKING", "WAITING", "IDLE"] } },
    ]);
  });

  test("--all ignores the age cutoff", () => {
    expect(pruneFilter("h", { days: 30, all: true })["updated_at"]).toBeUndefined();
  });

  test("applies an age cutoff when not --all", () => {
    const f = pruneFilter("h", { days: 7, all: false });
    expect(f["updated_at"]).toHaveProperty("$lt");
  });
});

describe("isKeepSignalProtected", () => {
  test("live named session is protected", () => {
    expect(isKeepSignalProtected({ deleted_at: null, agent_name: "my-sess", tag: null })).toBe(true);
  });

  test("live tagged session is protected", () => {
    expect(isKeepSignalProtected({ deleted_at: null, agent_name: null, tag: "wip" })).toBe(true);
  });

  test("live plain session is not protected", () => {
    expect(isKeepSignalProtected({ deleted_at: null, agent_name: null, tag: null })).toBe(false);
  });

  test("soft-deleted named session is not protected (already in trash)", () => {
    expect(isKeepSignalProtected({ deleted_at: new Date(), agent_name: "my-sess", tag: "wip" })).toBe(false);
  });
});

describe("purgeBulkFilter", () => {
  test("wildcard purge carries only the keep-guard and running-guard clauses", () => {
    const f = purgeBulkFilter("*", { deletedOnly: false });
    const and = f["$and"] as Record<string, unknown>[];
    expect(and).toHaveLength(2);
    expect(and[1]).toEqual({ state: { $nin: ["WORKING", "WAITING", "IDLE"] } });
    // guard: already-trashed OR (not named AND not tagged)
    expect(and[0]).toEqual({
      $or: [
        { deleted_at: { $ne: null } },
        {
          $and: [
            { $or: [{ agent_name: null }, { agent_name: { $exists: false } }] },
            { $or: [{ tag: null }, { tag: { $exists: false } }] },
          ],
        },
      ],
    });
    expect(f["machine"]).toBeUndefined();
  });

  test("non-wildcard adds a pattern clause alongside the guards", () => {
    const and = purgeBulkFilter("foo", { deletedOnly: false })["$and"] as Record<string, unknown>[];
    expect(and).toHaveLength(3);
  });

  test("host and --deleted scope the query", () => {
    const f = purgeBulkFilter("*", { host: "host1.example.com", deletedOnly: true });
    expect(f["machine"]).toHaveProperty("$regex");
    expect(f["deleted_at"]).toEqual({ $ne: null });
  });
});

describe("escapeRegex", () => {
  test("escapes regex metacharacters", () => {
    expect(escapeRegex("a.b*c")).toBe("a\\.b\\*c");
  });
});

// --- schema version ---

describe("schema", () => {
  test("SCHEMA_VERSION is 2", () => {
    expect(SCHEMA_VERSION).toBe(2);
  });
});

// --- color functions ---

describe("shellQuote", () => {
  test("wraps in single quotes", () => {
    expect(shellQuote("hello")).toBe("'hello'");
  });
  test("escapes embedded single quotes", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
  test("handles injection attempt", () => {
    expect(shellQuote("x'; rm -rf /; '")).toBe("'x'\\''; rm -rf /; '\\'''");
  });
  test("handles empty string", () => {
    expect(shellQuote("")).toBe("''");
  });
});

describe("sshHostCandidates", () => {
  test("FQDN yields stored, lowercase, short, short-lowercase", () => {
    expect(sshHostCandidates("HOST.example.com")).toEqual([
      "HOST.example.com",
      "host.example.com",
      "HOST",
      "host",
    ]);
  });
  test("uppercase short name yields both cases", () => {
    expect(sshHostCandidates("WORKSTATION")).toEqual(["WORKSTATION", "workstation"]);
  });
  test("already-lowercase short name yields one candidate", () => {
    expect(sshHostCandidates("dev")).toEqual(["dev"]);
  });
  test("lowercase FQDN does not repeat the stored form", () => {
    expect(sshHostCandidates("dev.example.com")).toEqual(["dev.example.com", "dev"]);
  });
});

describe("parseVersionOutput", () => {
  test("parses cs version output", () => {
    expect(parseVersionOutput("cs v1.9.1")).toBe("1.9.1");
  });
  test("parses a bare semver", () => {
    expect(parseVersionOutput("1.10.0\n")).toBe("1.10.0");
  });
  test("ignores surrounding noise", () => {
    expect(parseVersionOutput("warning: foo\ncs v2.0.13\n")).toBe("2.0.13");
  });
  test("returns null when there is no version", () => {
    expect(parseVersionOutput("command not found: cs")).toBeNull();
  });
});

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("parseChecksum", () => {
  test("takes the hash from sha256sum format", () => {
    expect(parseChecksum(`${HASH_A}  cs.bundle.js\n`)).toBe(HASH_A);
  });
  test("lowercases the hash", () => {
    expect(parseChecksum(HASH_A.toUpperCase())).toBe(HASH_A);
  });
  test("rejects a short hash", () => {
    expect(parseChecksum("abc123  cs.bundle.js")).toBeNull();
  });
  test("rejects non-hex content like an HTML error page", () => {
    expect(parseChecksum("<html><body>404</body></html>")).toBeNull();
  });
  test("rejects empty input", () => {
    expect(parseChecksum("")).toBeNull();
  });
});

describe("mirrorUrlProblem", () => {
  const primary = "https://raw.example.com/owner/repo/main";
  test("accepts a mirror on a different host", () => {
    expect(mirrorUrlProblem(primary, "https://git.example.org/owner/repo/-/raw/main")).toBeNull();
  });
  test("rejects a mirror on the primary's host", () => {
    expect(mirrorUrlProblem(primary, "https://raw.example.com/other/repo/main")).toContain("same host");
  });
  test("compares hosts case-insensitively", () => {
    expect(mirrorUrlProblem(primary, "https://RAW.Example.COM/x")).toContain("same host");
  });
  test("treats a different port as a different origin", () => {
    expect(mirrorUrlProblem(primary, "https://raw.example.com:8443/x")).toBeNull();
  });
  test("rejects an unparseable mirror URL", () => {
    expect(mirrorUrlProblem(primary, "not a url")).toContain("not a valid URL");
  });
});

describe("crossCheckChecksums", () => {
  test("trusts a checksum both origins agree on", () => {
    expect(crossCheckChecksums(`${HASH_A}  cs.bundle.js`, HASH_A.toUpperCase())).toEqual({ ok: true, hash: HASH_A });
  });
  test("refuses when the origins disagree", () => {
    const result = crossCheckChecksums(HASH_A, HASH_B);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("disagree");
  });
  test("refuses a malformed primary", () => {
    const result = crossCheckChecksums("garbage", HASH_A);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("primary");
  });
  test("refuses a malformed mirror", () => {
    const result = crossCheckChecksums(HASH_A, "");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("mirror");
  });
});

describe("firstLine", () => {
  test("returns the first non-empty line", () => {
    expect(firstLine("\n  ssh: connect failed\nmore\n")).toBe("ssh: connect failed");
  });
  test("truncates past the cap", () => {
    expect(firstLine("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
  });
  test("returns empty string for empty input", () => {
    expect(firstLine("   ")).toBe("");
  });
});

describe("hostnameVariants", () => {
  test("returns short name for FQDN", () => {
    expect(hostnameVariants("host.example.com")).toEqual(["host"]);
  });
  test("returns empty for short name", () => {
    expect(hostnameVariants("WORKSTATION")).toEqual([]);
  });
  test("handles multi-level domain", () => {
    expect(hostnameVariants("a.b.c.d")).toEqual(["a"]);
  });
});

describe("colors", () => {
  test("stateColor returns colored text", () => {
    // Just verify they don't throw
    expect(stateColor("WORKING")).toContain("WORKING");
    expect(stateColor("WAITING")).toContain("WAITING");
    expect(stateColor("IDLE")).toContain("IDLE");
    expect(stateColor("DEAD")).toContain("DEAD");
    expect(stateColor(null)).toContain("NONE");
  });
});

// --- argument checks ---

describe("parseArgs", () => {
  const spec = {
    flags: ["--all", "--yes"],
    values: ["--host"],
    optionalValues: ["--sort"],
    positionals: 1,
  } as const;

  function ok(args: string[]) {
    const r = parseArgs(args, spec);
    if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
    return r.args;
  }
  function err(args: string[]): string {
    const r = parseArgs(args, spec);
    if (r.ok) throw new Error("expected an error");
    return r.error;
  }

  test("empty args", () => {
    const r = ok([]);
    expect(r.present.size).toBe(0);
    expect(r.positionals).toEqual([]);
  });

  test("flags, values, and positionals in any order", () => {
    const r = ok(["--all", "--host", "dev", "abc", "--yes"]);
    expect([...r.present].sort()).toEqual(["--all", "--host", "--yes"]);
    expect(r.values.get("--host")).toBe("dev");
    expect(r.positionals).toEqual(["abc"]);
  });

  test("a value equal to a positional does not swallow it", () => {
    // the old hand parser filtered positionals by `a !== host`
    const r = ok(["--host", "dev", "dev"]);
    expect(r.values.get("--host")).toBe("dev");
    expect(r.positionals).toEqual(["dev"]);
  });

  test("optional value: given, absent, or followed by a flag", () => {
    expect(ok(["--sort", "title"]).values.get("--sort")).toBe("title");
    const bare = ok(["--sort"]);
    expect(bare.present.has("--sort")).toBe(true);
    expect(bare.values.has("--sort")).toBe(false);
    const beforeFlag = ok(["--sort", "--all"]);
    expect(beforeFlag.values.has("--sort")).toBe(false);
    expect(beforeFlag.present.has("--all")).toBe(true);
  });

  test("optional value consumes a following word before positionals", () => {
    const r = ok(["--sort", "title", "extra"]);
    expect(r.values.get("--sort")).toBe("title");
    expect(r.positionals).toEqual(["extra"]);
  });

  test("rejects unknown and near-miss flags", () => {
    expect(err(["--al"])).toBe("unknown option --al");
    expect(err(["--All"])).toBe("unknown option --All");
    expect(err(["-all"])).toBe("unknown option -all");
    expect(err(["-"])).toBe("unknown option -");
  });

  test("value flag without a value", () => {
    expect(err(["--host"])).toBe("--host needs a value");
    expect(err(["--host", "--all"])).toBe("--host needs a value");
  });

  test("too many positionals names the first extra one", () => {
    expect(err(["abc", "def", "ghi"])).toBe("unexpected argument def");
  });

  test('"rest" allows any number of positionals', () => {
    const r = parseArgs(["a", "b", "c"], { positionals: "rest" });
    expect(r.ok && r.args.positionals).toEqual(["a", "b", "c"]);
  });
});

describe("parsePositiveInt", () => {
  test("accepts positive integers", () => {
    expect(parsePositiveInt("1")).toBe(1);
    expect(parsePositiveInt("40")).toBe(40);
    expect(parsePositiveInt("007")).toBe(7);
  });

  test("rejects zero, negatives, decimals, junk", () => {
    for (const s of ["0", "-3", "1.5", "10x", "abc", "", " 5"]) {
      expect(parsePositiveInt(s)).toBeNull();
    }
  });
});

describe("ARG_SPECS", () => {
  // Every doc entry for a dispatch word: "cs purge", "cs purge --orphans", ...
  function docText(key: string): string {
    const base = key === "" ? "cs" : `cs ${key}`;
    const parts: string[] = [];
    for (const c of COMMANDS) {
      if (c.name !== base && !c.name.startsWith(`${base} `)) continue;
      if (key === "" && c.name !== "cs") continue;
      parts.push(c.name, c.args ?? "", c.helpArgs ?? "");
      for (const v of c.variants ?? []) parts.push(v.name, v.args ?? "");
      for (const o of c.options ?? []) parts.push(o.term);
    }
    return parts.join(" ");
  }

  for (const [key, spec] of Object.entries(ARG_SPECS)) {
    const flags = [...(spec.flags ?? []), ...(spec.values ?? []), ...(spec.optionalValues ?? [])];
    test(`every flag for "cs ${key}" is documented`, () => {
      const text = docText(key);
      expect(text).not.toBe("");
      for (const f of flags) {
        expect(text).toMatch(new RegExp(`(^|[\\s\\[])${escapeRegex(f)}(?=[\\s\\]]|$)`));
      }
    });
  }

  test("every dispatched command has a spec", () => {
    const words = COMMANDS.map((c) => c.name.split(" ")[1])
      .filter((w): w is string => w !== undefined && !w.startsWith("-"));
    for (const w of new Set(words)) expect(ARG_SPECS[w]).toBeDefined();
  });
});

// --- colors ---

describe("colorEnabled", () => {
  test("terminal on both streams → color", () => {
    expect(colorEnabled({}, true, true)).toBe(true);
  });

  test("either stream captured or piped → no color", () => {
    expect(colorEnabled({}, false, true)).toBe(false);
    expect(colorEnabled({}, true, false)).toBe(false);
    expect(colorEnabled({}, false, false)).toBe(false);
  });

  test("NO_COLOR disables, and beats FORCE_COLOR", () => {
    expect(colorEnabled({ NO_COLOR: "1" }, true, true)).toBe(false);
    expect(colorEnabled({ NO_COLOR: "1", FORCE_COLOR: "1" }, false, false)).toBe(false);
  });

  test("empty NO_COLOR is ignored", () => {
    expect(colorEnabled({ NO_COLOR: "" }, true, true)).toBe(true);
  });

  test("FORCE_COLOR enables for pipes; 0 or empty does not", () => {
    expect(colorEnabled({ FORCE_COLOR: "1" }, false, false)).toBe(true);
    expect(colorEnabled({ FORCE_COLOR: "0" }, false, false)).toBe(false);
    expect(colorEnabled({ FORCE_COLOR: "" }, false, false)).toBe(false);
  });
});

// --- running-session guard ---

describe("isRunning", () => {
  test("WORKING/WAITING/IDLE are running; DEAD and null are not", () => {
    expect(isRunning({ state: "WORKING" })).toBe(true);
    expect(isRunning({ state: "WAITING" })).toBe(true);
    expect(isRunning({ state: "IDLE" })).toBe(true);
    expect(isRunning({ state: "DEAD" })).toBe(false);
    expect(isRunning({ state: null })).toBe(false);
  });
});

describe("gcPlan", () => {
  type R = { id: string; project_name: string; machine: string; updated_at: Date; state: "IDLE" | "DEAD" | null };
  const r = (id: string, project: string, machine: string, day: number, state: R["state"] = null): R => ({
    id, project_name: project, machine, updated_at: new Date(Date.UTC(2026, 9, day)), state,
  });
  const ids = (xs: R[]) => xs.map((x) => x.id);

  test("keeps the newest per project+host, removes older stopped ones", () => {
    const plan = gcPlan([r("a1", "app", "h1", 1), r("a3", "app", "h1", 3), r("a2", "app", "h1", 2)]);
    expect(ids(plan.remove)).toEqual(["a2", "a1"]);
    expect(plan.keptRunning).toEqual([]);
  });

  test("never removes an older session that is running", () => {
    const plan = gcPlan([r("new", "app", "h1", 3), r("live", "app", "h1", 2, "IDLE"), r("old", "app", "h1", 1, "DEAD")]);
    expect(ids(plan.remove)).toEqual(["old"]);
    expect(ids(plan.keptRunning)).toEqual(["live"]);
  });

  test("groups by host as well as project", () => {
    const plan = gcPlan([r("x", "app", "h1", 1), r("y", "app", "h2", 2)]);
    expect(plan.remove).toEqual([]);
  });

  test("single sessions are untouched", () => {
    expect(gcPlan([r("solo", "app", "h1", 1, "IDLE")])).toEqual({ remove: [], keptRunning: [] });
  });
});

describe("tmuxOwners", () => {
  const e = (id: string, tmux: string | null, day: number) => ({
    session_id: id, tmux, updated_at: new Date(Date.UTC(2026, 9, day)),
  });

  test("of several files mapped to one tmux session, the newest owns it", () => {
    // resume wrote a new file: the --resume id (old) is not the running one
    const owners = tmuxOwners([e("old", "myapp", 27), e("new", "myapp", 29)]);
    expect([...owners]).toEqual(["new"]);
  });

  test("each tmux session gets its own owner; unmatched records get none", () => {
    const owners = tmuxOwners([e("a", "one", 1), e("b", "two", 2), e("c", null, 3)]);
    expect([...owners].sort()).toEqual(["a", "b"]);
  });
});

// --- remote purge ---

describe("remotePurgeCommand", () => {
  test("sends the exact quoted IDs via single-target purge, with no-fanout guard", () => {
    const cmd = remotePurgeCommand("export PATH", ["aaaa-1111", "bbbb-2222"]);
    expect(cmd).toBe("export PATH; CS_NO_REMOTE=1 cs purge --yes 'aaaa-1111' 'bbbb-2222'");
  });

  test("never bulk mode: no --all, no pattern, no --deleted", () => {
    const cmd = remotePurgeCommand("P", ["id"]);
    expect(cmd).not.toContain("--all");
    expect(cmd).not.toContain("--deleted");
    expect(cmd).not.toContain("*");
  });

  test("shell metacharacters in an ID stay inside quotes", () => {
    const cmd = remotePurgeCommand("P", ["x'; rm -rf ~ #"]);
    expect(cmd).toBe("P; CS_NO_REMOTE=1 cs purge --yes 'x'\\''; rm -rf ~ #'");
  });
});

// --- remote PATH setup ---

describe("remotePathDirs", () => {
  test("default splits into the three dirs, none rejected", () => {
    expect(remotePathDirs(DEFAULT_REMOTE_PATH)).toEqual({
      dirs: ["$HOME/.local/bin", "$HOME/.bun/bin", "/opt/homebrew/bin"],
      rejected: [],
    });
  });

  test("empty and blank elements are dropped, never kept as an empty dir", () => {
    expect(remotePathDirs("")).toEqual({ dirs: [], rejected: [] });
    expect(remotePathDirs(":/usr/local/bin::  :")).toEqual({ dirs: ["/usr/local/bin"], rejected: [] });
  });

  test("~/ becomes $HOME/ (tilde does not expand inside quotes); duplicates collapse", () => {
    expect(remotePathDirs("~/bin:$HOME/bin:~").dirs).toEqual(["$HOME/bin", "$HOME"]);
  });

  test("relative and shell-active entries are rejected, not spliced", () => {
    const r = remotePathDirs('bin:./x:/ok:/a b:/x"y:$(id):`id`:$HOMEx/bin');
    expect(r.dirs).toEqual(["/ok"]);
    expect(r.rejected).toEqual(["bin", "./x", "/a b", '/x"y', "$(id)", "`id`", "$HOMEx/bin"]);
  });
});

describe("pathAppendStatement", () => {
  /** Run the statement in bash with a fixed PATH and HOME; return the resulting PATH. */
  function runWith(stmt: string, path: string, home: string): string {
    const r = Bun.spawnSync(["/bin/bash", "-c", `${stmt}; printf %s "$PATH"`], {
      env: { PATH: path, HOME: home },
    });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString();
  }

  function withHome(fn: (home: string) => void): void {
    const home = mkdtempSync(join(tmpdir(), "cs-path-"));
    try {
      fn(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("appends dirs AFTER the existing PATH, so system dirs keep precedence", () => {
    withHome((home) => {
      Bun.spawnSync(["mkdir", "-p", `${home}/.local/bin`, `${home}/.bun/bin`]);
      const stmt = pathAppendStatement(["$HOME/.local/bin", "$HOME/.bun/bin"]);
      expect(runWith(stmt, "/usr/bin:/bin", home)).toBe(`/usr/bin:/bin:${home}/.local/bin:${home}/.bun/bin`);
    });
  });

  test("skips dirs already on PATH, wherever they are", () => {
    withHome((home) => {
      Bun.spawnSync(["mkdir", "-p", `${home}/.local/bin`, `${home}/.bun/bin`]);
      const stmt = pathAppendStatement(["$HOME/.local/bin", "$HOME/.bun/bin"]);
      const before = `/usr/bin:${home}/.bun/bin:/bin`;
      expect(runWith(stmt, before, home)).toBe(`${before}:${home}/.local/bin`);
    });
  });

  test("skips dirs that do not exist on the host", () => {
    withHome((home) => {
      const stmt = pathAppendStatement(["$HOME/missing", "/opt/homebrew-not-here/bin"]);
      expect(runWith(stmt, "/usr/bin:/bin", home)).toBe("/usr/bin:/bin");
    });
  });

  test("an empty PATH gains no empty (leading-colon) element", () => {
    withHome((home) => {
      Bun.spawnSync(["mkdir", "-p", `${home}/bin`]);
      expect(runWith(pathAppendStatement(["$HOME/bin"]), "", home)).toBe(`${home}/bin`);
    });
  });

  test("no dirs is still a complete, harmless statement", () => {
    expect(pathAppendStatement([])).toBe("export PATH");
  });

  test("install-remote.sh writes the same PATH setup cs does (cron line + mac wrapper)", () => {
    const stmt = pathAppendStatement(remotePathDirs(DEFAULT_REMOTE_PATH).dirs);
    const script = readFileSync(join(import.meta.dir, "install-remote.sh"), "utf-8");
    expect(script.split(stmt).length - 1).toBe(2);
  });
});

describe("loadConfig remotePath", () => {
  function remotePathFor(value: unknown): string {
    const home = mkdtempSync(join(tmpdir(), "cs-cfg-"));
    try {
      Bun.spawnSync(["mkdir", "-p", join(home, ".config", "cs")]);
      writeFileSync(join(home, ".config", "cs", "config.json"), JSON.stringify({ mongoUri: "mongodb://x", remotePath: value }));
      const r = Bun.spawnSync(["bun", "-e", `import { loadConfig } from ${JSON.stringify(join(import.meta.dir, "lib.ts"))}; process.stdout.write(loadConfig().remotePath ?? "<unset>")`], {
        env: { ...process.env, HOME: home },
      });
      expect(r.exitCode).toBe(0);
      return r.stdout.toString();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test('"" and blank fall back to the default, never an empty PATH element', () => {
    expect(remotePathFor("")).toBe(DEFAULT_REMOTE_PATH);
    expect(remotePathFor("   ")).toBe(DEFAULT_REMOTE_PATH);
  });

  test("a set value is kept; a non-string falls back to the default", () => {
    expect(remotePathFor("/usr/local/bin")).toBe("/usr/local/bin");
    expect(remotePathFor(42)).toBe(DEFAULT_REMOTE_PATH);
  });
});

describe("groupByMachine", () => {
  test("groups records per host, hosts sorted, order kept within a host", () => {
    const g = groupByMachine([
      { machine: "host2", id: 1 },
      { machine: "host1", id: 2 },
      { machine: "host2", id: 3 },
    ]);
    expect([...g.keys()]).toEqual(["host1", "host2"]);
    expect(g.get("host2")!.map((r) => r.id)).toEqual([1, 3]);
  });
});

describe("tmuxToKill", () => {
  test("kills only the tmux session sync attributed to this running session", () => {
    expect(tmuxToKill({ tmux_session: "myapp", state: "IDLE" })).toBe("myapp");
    expect(tmuxToKill({ tmux_session: "myapp", state: "WORKING" })).toBe("myapp");
  });

  test("a stale duplicate sharing the live session's name kills nothing", () => {
    // sync gives tmux_session only to the owner; the stale one has none
    expect(tmuxToKill({ tmux_session: null, state: null })).toBeNull();
  });

  test("a leftover tmux_session on a stopped record kills nothing", () => {
    expect(tmuxToKill({ tmux_session: "myapp", state: null })).toBeNull();
    expect(tmuxToKill({ tmux_session: "myapp", state: "DEAD" })).toBeNull();
  });
});

// --- fleet hosts ---

describe("fleetHosts", () => {
  const cutoff = new Date("2026-10-01T00:00:00Z");
  const fresh = new Date("2026-10-20T00:00:00Z");
  const old = new Date("2026-08-01T00:00:00Z");

  test("a registered host with no sessions is still a target", () => {
    const r = fleetHosts({ registered: [{ host: "host2", last_seen: fresh }], sessionHosts: [], local: "host1" }, cutoff);
    expect(r.targets).toEqual(["host2"]);
  });

  test("unregistered session hosts (older cs) are included", () => {
    const r = fleetHosts({ registered: [], sessionHosts: ["host3"], local: "host1" }, cutoff);
    expect(r.targets).toEqual(["host3"]);
  });

  test("local host is excluded, case-insensitively", () => {
    const r = fleetHosts({ registered: [{ host: "HOST1", last_seen: fresh }], sessionHosts: ["host1"], local: "host1" }, cutoff);
    expect(r.targets).toEqual([]);
  });

  test("stale registered hosts are skipped even if they still have sessions", () => {
    const r = fleetHosts({ registered: [{ host: "gone", last_seen: old }], sessionHosts: ["gone"], local: "host1" }, cutoff);
    expect(r.targets).toEqual([]);
    expect(r.stale).toEqual(["gone"]);
  });

  test("registered and session spellings of one host dedupe, sorted", () => {
    const r = fleetHosts(
      { registered: [{ host: "Beta", last_seen: fresh }], sessionHosts: ["beta", "alpha"], local: "host1" },
      cutoff
    );
    expect(r.targets).toEqual(["alpha", "Beta"]);
  });
});

// --- history folding (/clear, /compact, resume) ---

describe("parseSessionJsonl skips synthetic user lines for the title", () => {
  async function titleOf(lines: object[]): Promise<string | null> {
    const dir = mkdtempSync(join(tmpdir(), "cs-test-"));
    const file = join(dir, "s.jsonl");
    try {
      writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      return (await parseSessionJsonl(file)).title;
    } finally {
      rmSync(dir, { recursive: true });
    }
  }

  test("a /clear session is titled by its first real prompt, not the caveat or command echo", async () => {
    expect(await titleOf([
      { type: "user", isMeta: true, message: { content: "<local-command-caveat>Caveat: The messages below were generated…</local-command-caveat>" } },
      { type: "user", message: { content: "<command-name>/clear</command-name>\n            <command-message>clear</command-message>" } },
      { type: "user", message: { content: "<local-command-stdout></local-command-stdout>" } },
      { type: "user", message: { content: "fix the parser" } },
    ])).toBe("fix the parser");
  });

  test("a /compact session skips the 'This session is being continued' summary", async () => {
    expect(await titleOf([
      { type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { content: [{ type: "text", text: "This session is being continued from a previous conversation…" }] } },
      { type: "user", message: { content: [{ type: "text", text: "now add the tests" }] } },
    ])).toBe("now add the tests");
  });

  test("a session with only synthetic lines has no title (not boilerplate)", async () => {
    expect(await titleOf([
      { type: "user", isMeta: true, message: { content: "<local-command-caveat>x</local-command-caveat>" } },
      { type: "user", message: { content: "<command-name>/exit</command-name>" } },
    ])).toBeNull();
  });

  test("a real prompt that merely mentions a tag is kept", async () => {
    expect(await titleOf([
      { type: "user", message: { content: "why does <command-name> show up in titles?" } },
    ])).toBe("why does <command-name> show up in titles?");
  });
});

describe("collapseHistory", () => {
  type R = { id: string; project_name: string; machine: string; updated_at: Date; state: "IDLE" | "WAITING" | "DEAD" | null };
  const r = (id: string, project: string, machine: string, day: number, state: R["state"] = null): R => ({
    id, project_name: project, machine, updated_at: new Date(Date.UTC(2026, 10, day)), state,
  });
  const ids = (xs: R[]) => xs.map((x) => x.id);

  test("shows only the newest per project+host and counts the folded ones on it", () => {
    const recs = [r("d9", "myapp", "h1", 9), r("b5", "webapp", "h1", 5), r("d4", "myapp", "h1", 4), r("d2", "myapp", "h1", 2), r("b1", "webapp", "h1", 1)];
    const c = collapseHistory(recs);
    expect(ids(c.shown)).toEqual(["d9", "b5"]); // input order kept
    expect(c.hiddenOn.get(recs[0]!)).toBe(2);
    expect(c.hiddenOn.get(recs[1]!)).toBe(1);
    expect(c.hidden).toBe(3);
  });

  test("an older session that is still running is never folded", () => {
    const recs = [r("new", "app", "h1", 3), r("live", "app", "h1", 2, "WAITING"), r("old", "app", "h1", 1, "DEAD")];
    const c = collapseHistory(recs);
    expect(ids(c.shown)).toEqual(["new", "live"]);
    expect(c.hiddenOn.get(recs[0]!)).toBe(1);
  });

  test("the same project on another host is its own line of work", () => {
    const c = collapseHistory([r("x", "app", "h1", 1), r("y", "app", "h2", 2)]);
    expect(ids(c.shown)).toEqual(["x", "y"]);
    expect(c.hidden).toBe(0);
  });

  test("folds exactly what gc would remove", () => {
    const recs = [r("a", "app", "h1", 5), r("b", "app", "h1", 4, "IDLE"), r("c", "app", "h1", 3), r("d", "web", "h2", 2), r("e", "web", "h2", 1)];
    const c = collapseHistory(recs);
    const removed = new Set(gcPlan(recs).remove);
    expect(recs.filter((x) => !c.shown.includes(x)).every((x) => removed.has(x))).toBe(true);
    expect(c.hidden).toBe(removed.size);
  });
});

describe("liveTmuxClaims", () => {
  type R = { id: string; tmux_session: string | null; title: string | null; updated_at: Date };
  const r = (id: string, tmux: string | null, title: string | null, day: number): R => ({
    id, tmux_session: tmux, title, updated_at: new Date(Date.UTC(2026, 10, day)),
  });
  const live = new Set(["myapp-main", "other"]);
  const claimedIds = (m: Map<R, string>) => [...m.keys()].map((x) => x.id).sort();

  test("only the owner gets the live state; older files sharing the name do not", () => {
    const recs = [r("owner", "myapp-main", "myapp-main", 1), r("old1", null, "myapp-main", 3), r("old2", null, "myapp-main", 2)];
    expect(claimedIds(liveTmuxClaims(recs, live))).toEqual(["owner"]);
  });

  test("unsynced records: title fallback goes to the newest one only", () => {
    const recs = [r("old", null, "myapp-main", 1), r("newest", null, "myapp-main", 5), r("mid", null, "myapp-main", 3)];
    expect(claimedIds(liveTmuxClaims(recs, live))).toEqual(["newest"]);
  });

  test("a tmux session that is not live claims nothing", () => {
    expect(liveTmuxClaims([r("a", "gone", "gone", 1)], live).size).toBe(0);
  });
});
