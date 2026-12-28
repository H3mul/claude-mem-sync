import { spawn, spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { createTestMemDb, insertTestObservation } from "./test-db";

/** Runs the CLI from source; set MEM_SYNC_TEST_CLI="node dist/cli.js" to test the built code on Node. */
const CLI = (process.env.MEM_SYNC_TEST_CLI ?? "bun src/cli.ts")
  .split(" ")
  .map((part) => (/\.(ts|js)$/.test(part) ? resolve(import.meta.dir, "../..", part) : part));

export interface RunResult { code: number | null; output: string }

/**
 * A scratch HOME and TMPDIR plus local bare repos that git reaches through the normal
 * https and ssh URLs (url.<base>.insteadOf), so the real CLI runs without network access.
 */
export class StoreSandbox {
  readonly root = mkdtempSync(join(tmpdir(), "mem-sync-test-"));
  readonly home = join(this.root, "home");
  readonly tmp = join(this.root, "tmp");
  readonly remotes = join(this.root, "remotes");
  readonly reposDir = join(this.home, ".claude-mem-sync", "repos");
  private readonly dbPath = join(this.root, "mem.db");
  readonly env: Record<string, string>;

  constructor() {
    for (const dir of [this.home, this.tmp, join(this.home, ".claude-mem-sync"), join(this.root, "cwd")]) mkdirSync(dir, { recursive: true });
    const gitConfig = [
      `[user]\n\tname = test\n\temail = test@example.com`,
      `[init]\n\tdefaultBranch = main`,
      `[url "file://${this.remotes}/"]\n\tinsteadOf = https://github.com/\n\tinsteadOf = git@github.com:`,
    ].join("\n");
    writeFileSync(join(this.root, "gitconfig"), gitConfig + "\n");
    this.env = {
      ...(process.env as Record<string, string>),
      HOME: this.home,
      TMPDIR: this.tmp,
      GIT_CONFIG_GLOBAL: join(this.root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const db = createTestMemDb();
    db.exec(`VACUUM INTO '${this.dbPath}'`);
    db.close();
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }

  git(cwd: string, ...args: string[]): string {
    const r = spawnSync("git", args, { cwd, env: this.env, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }

  /** Create or update files on a store's branch, as a teammate or CI would. */
  commit(repo: string, files: Record<string, string>, opts: { branch?: string; rewrite?: boolean } = {}): void {
    const branch = opts.branch ?? "main";
    const bare = join(this.remotes, `${repo}.git`);
    const work = join(this.root, "work", repo.replace("/", "_"));
    if (!existsSync(bare)) {
      mkdirSync(bare, { recursive: true });
      this.git(bare, "init", "-q", "--bare");
      mkdirSync(work, { recursive: true });
      this.git(work, "init", "-q");
      this.git(work, "remote", "add", "origin", bare);
    } else {
      this.git(work, "fetch", "-q", "origin");
    }
    const exists = this.git(bare, "for-each-ref", `refs/heads/${branch}`) !== "";
    if (exists && !opts.rewrite) this.git(work, "checkout", "-q", "-f", "-B", branch, `origin/${branch}`);
    else {
      this.git(work, "checkout", "-q", "--orphan", `tmp${Date.now()}${Math.random()}`);
      this.git(work, "branch", "-q", "-f", "-M", branch);
    }
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(work, name)), { recursive: true });
      writeFileSync(join(work, name), content);
    }
    this.git(work, "add", "-A");
    this.git(work, "commit", "-q", "-m", "update");
    this.git(work, "push", "-q", "-f", "origin", branch);
  }

  /** A merged file with one observation per title. */
  merged(project: string, ...titles: string[]): Record<string, string> {
    const observations = titles.map((title, i) => ({
      id: i, memory_session_id: `s-${project}`, type: "decision", title, narrative: null, text: null, facts: null,
      concepts: null, files_read: null, files_modified: null, created_at_epoch: 1710000000 + i,
    }));
    const file = {
      version: 1, exportedBy: "teammate", exportedAt: "2026-01-01T00:00:00Z", exportedAtEpoch: 1, project,
      packageVersion: "1.0.0", filters: { types: [], keywords: [], tags: [] }, observations, observationCount: titles.length,
    };
    return { [`merged/${project}/latest.json`]: JSON.stringify(file) };
  }

  /** `managed: undefined` leaves the setting out, as in a config from before the upgrade. */
  config(managed: boolean | undefined, projects: Record<string, Record<string, unknown>>, global: Record<string, unknown> = {}): void {
    const config = {
      global: {
        devName: "alice", claudeMemDbPath: this.dbPath,
        ...(managed === undefined ? {} : { consistentStoreCheckout: managed }), ...global,
      },
      projects: Object.fromEntries(
        Object.entries(projects).map(([name, remote]) => [name, { remote, export: { types: ["decision"] } }]),
      ),
    };
    writeFileSync(join(this.home, ".claude-mem-sync", "config.json"), JSON.stringify(config));
  }

  addObservation(project: string, title: string): void {
    const db = this.db();
    insertTestObservation(db, { memory_session_id: `local-${project}`, type: "decision", title, created_at_epoch: 1720000000, project });
    db.close();
  }

  titles(project: string): string[] {
    const db = this.db();
    const rows = db.prepare("SELECT title FROM observations WHERE project = ? ORDER BY title").all(project) as { title: string }[];
    db.close();
    return rows.map((r) => r.title);
  }

  private db() {
    const { createDatabase } = require("../../src/core/compat") as typeof import("../../src/core/compat");
    return createDatabase(this.dbPath);
  }

  start(args: string[], env: Record<string, string> = {}, onOutput?: (all: string, write: (s: string) => void) => void) {
    const child = spawn(CLI[0], [...CLI.slice(1), ...args], { cwd: join(this.root, "cwd"), env: { ...this.env, ...env }, detached: true });
    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk;
      onOutput?.(output, (s) => child.stdin.write(s));
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const done = new Promise<RunResult>((res) => child.on("close", (code) => res({ code, output })));
    return {
      done,
      output: () => output,
      /** SIGKILL the CLI and the git process it is waiting for. */
      kill: () => process.kill(-child.pid!, "SIGKILL"),
    };
  }

  run(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
    return this.start(args, env).done;
  }

  /** PATH with a `git` that runs `script` first; "$@" are git's arguments. */
  gitWrapper(script: string): Record<string, string> {
    const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
    const dir = mkdtempSync(join(this.root, "bin-"));
    writeFileSync(join(dir, "git"), `#!/bin/sh\n${script}\nexec ${real} "$@"\n`);
    chmodSync(join(dir, "git"), 0o755);
    return { PATH: `${dir}:${this.env.PATH}` };
  }

  tempClones(): string[] {
    return readdirSync(this.tmp).filter((n) => n.startsWith("claude-mem-sync-"));
  }

  checkouts(): string[] {
    if (!existsSync(this.reposDir)) return [];
    return readdirSync(this.reposDir).filter((n) => !n.includes(".")).map((n) => join(this.reposDir, n));
  }

  read(...path: string[]): string {
    return readFileSync(join(...path), "utf-8");
  }
}
