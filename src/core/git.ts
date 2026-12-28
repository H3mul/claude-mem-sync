import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, rmSync } from "fs";
import { createDatabase, sha256, spawnCommand } from "./compat";
import { REPOS_DIR, STORE_LOCK_WAIT_MS } from "./constants";
import { logger } from "./logger";
import type { Config, RemoteConfig } from "../types/config";

// ── Provider URL construction ─────────────────────────────────────────

const DEFAULT_HOSTS: Record<string, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
};

function resolveHost(remote: RemoteConfig): string {
  return remote.host ?? DEFAULT_HOSTS[remote.type] ?? DEFAULT_HOSTS.github;
}

/** Build the clone URL (HTTPS by default, SCP-style SSH when protocol is "ssh"). */
export function buildCloneUrl(remote: RemoteConfig): string {
  const host = resolveHost(remote);
  if (remote.protocol === "ssh") return `git@${host}:${remote.repo}.git`;
  return `https://${host}/${remote.repo}.git`;
}

/** Parse a wizard answer into a clone protocol; null when it is neither https nor ssh. */
export function parseProtocol(answer: string): RemoteConfig["protocol"] | null {
  const value = answer.trim().toLowerCase();
  return value === "https" || value === "ssh" ? value : null;
}

/**
 * Environment for git child processes. Interactive runs (a TTY on stdin) keep the
 * user's environment so git/ssh can still prompt. Scheduled runs (cron, systemd,
 * launchd, Task Scheduler) must never hang on a credential or passphrase prompt,
 * so they fail fast instead and the error lands in the log.
 */
export function gitEnv(
  interactive: boolean = Boolean(process.stdin.isTTY),
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  if (interactive) return undefined;
  return {
    ...base,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: base.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
  };
}

// ── Internal helpers ──────────────────────────────────────────────────

async function runCommand(
  cmd: string[],
  options: { cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  logger.debug("runCommand", { cmd, cwd: options.cwd });

  const result = await spawnCommand(cmd, { ...options, env: gitEnv() });

  if (result.exitCode !== 0) {
    const errMsg = `Command failed (exit ${result.exitCode}): ${cmd.join(" ")}\nstderr: ${result.stderr}`;
    logger.error(errMsg);
    throw new Error(errMsg);
  }

  return { stdout: result.stdout, stderr: result.stderr };
}

// ── Clone / pull / push ───────────────────────────────────────────────

/**
 * Run `fn` with an up-to-date local checkout of a store. The only way commands get one:
 * - global.consistentStoreCheckout on: the store's managed checkout, held exclusively meanwhile
 * - off: a temporary clone, removed afterwards whatever happens
 */
export async function withStore<T>(
  config: Config,
  remote: RemoteConfig,
  fn: (repoDir: string) => Promise<T>,
): Promise<T> {
  if (config.global.consistentStoreCheckout) {
    const dir = managedCheckoutDir(remote);
    return withStoreLock(dir, remote.repo, async () => {
      await refreshCheckout(remote, dir);
      return fn(dir);
    });
  }

  const tempDir = join(tmpdir(), `claude-mem-sync-${randomBytes(8).toString("hex")}`);
  await shallowClone(remote, tempDir);
  try {
    return await fn(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Shallow-clone into `dir`, leaving nothing behind on failure. */
async function shallowClone(remote: RemoteConfig, dir: string, options: string[] = []): Promise<void> {
  logger.info("Shallow-cloning repo", { provider: remote.type, repo: remote.repo, dest: dir });
  try {
    await runCommand(["git", "clone", "--depth", "1", ...options, "--branch", remote.branch, buildCloneUrl(remote), dir]);
  } catch (err) {
    // git keeps the directory when the transfer worked but writing the files failed (e.g. disk full)
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  logger.info("Clone complete", { dest: dir });
}

// ── Managed checkouts ─────────────────────────────────────────────────

/** One directory per provider, host, repo and branch. Protocol is not part of it: the URL is set on each refresh. */
export function managedCheckoutDir(remote: RemoteConfig): string {
  const id = JSON.stringify([remote.type, resolveHost(remote), remote.repo, remote.branch]);
  return join(REPOS_DIR, sha256(id).slice(0, 32));
}

/**
 * Hold a checkout exclusively across processes while `fn` runs. The lock is an open SQLite
 * transaction, so the OS releases it when the process dies and it can never go stale.
 */
async function withStoreLock<T>(dir: string, store: string, fn: () => Promise<T>): Promise<T> {
  mkdirSync(REPOS_DIR, { recursive: true });
  const db = createDatabase(`${dir}.lock.db`);
  try {
    // Wait in the loop below instead: SQLite's own waiting blocks the event loop
    db.exec("PRAGMA busy_timeout = 0");
    const deadline = Date.now() + STORE_LOCK_WAIT_MS;
    for (let waiting = false; ; waiting = true) {
      try {
        db.exec("BEGIN EXCLUSIVE");
        break;
      } catch (err) {
        if (!/locked|busy/i.test(String(err))) throw err;
        const left = deadline - Date.now();
        if (left <= 0) {
          throw new Error(`Store "${store}" is still in use by another mem-sync process. Giving up; the next run will retry.`);
        }
        if (!waiting) logger.info("Waiting for another mem-sync process to finish with the store", { store });
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, left)));
      }
    }
    return await fn();
  } finally {
    db.close();
  }
}

/** Make a managed checkout match the remote branch, discarding anything an earlier run left. Call with the lock held. */
async function refreshCheckout(remote: RemoteConfig, dir: string): Promise<void> {
  // Automatic maintenance could outlive the lock; prune() does that work instead
  const clone = () => shallowClone(remote, dir, ["-c", "maintenance.auto=false"]);
  if (!existsSync(dir)) return clone();

  const { branch, repo } = remote;
  const url = buildCloneUrl(remote);
  // --git-dir: with a missing .git, git would otherwise find a repo in a parent directory (a
  // home directory under version control) and the forced checkout and clean would run there.
  const git = async (...args: string[]) =>
    (await runCommand(["git", `--git-dir=${join(dir, ".git")}`, ...args], { cwd: dir })).stdout;

  const reclone = (err: unknown) => {
    logger.warn("Managed checkout is damaged, cloning again", { repo, dir, error: String(err) });
    rmSync(dir, { recursive: true, force: true });
    return clone();
  };

  logger.info("Updating managed checkout", { repo, dir });
  let before: string;
  try {
    await git("remote", "set-url", "origin", url);
    before = await git("rev-parse", "HEAD");
    await git("fetch", "--depth", "1", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  } catch (err) {
    // Only blame the checkout if the remote can serve the branch
    try {
      await runCommand(["git", "ls-remote", "--exit-code", url, `refs/heads/${branch}`]);
    } catch {
      throw err;
    }
    return reclone(err);
  }

  try {
    await git("checkout", "-f", "-B", branch, "--track", `origin/${branch}`);
    await git("clean", "-ffdx");
    await prune(git, branch, before);
  } catch (err) {
    return reclone(err);
  }
}

/** Drop refs and objects of superseded store versions, if there can be any. */
async function prune(git: (...args: string[]) => Promise<string>, branch: string, before: string): Promise<void> {
  const keep = new Set([`refs/heads/${branch}`, `refs/remotes/origin/${branch}`, "refs/remotes/origin/HEAD"]);
  const stale = (await git("for-each-ref", "--format=%(refname)")).split("\n").filter((ref) => ref && !keep.has(ref));
  for (const ref of stale) await git("update-ref", "-d", ref);

  if (stale.length === 0 && before === (await git("rev-parse", "HEAD"))) return;

  await git("reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
  await git("gc", "--quiet", "--prune=now");
}

/**
 * Clone a repo into a specific directory, or pull latest if it already exists.
 * Only for the dashboard, which keeps uncommitted feedback in its own checkout and so
 * cannot share the managed one. Everything else uses withStore.
 */
export async function cloneOrPull(remote: RemoteConfig, targetDir: string): Promise<string> {
  if (existsSync(join(targetDir, ".git"))) {
    try {
      logger.info("Pulling latest changes into existing clone", { targetDir });
      await runCommand(["git", "pull"], { cwd: targetDir });
    } catch (pullErr) {
      // Pull failed (e.g., corrupted clone or remote URL changed). Remove and re-clone.
      logger.warn("git pull failed, falling back to fresh clone", {
        targetDir,
        error: (pullErr as Error).message,
      });
      rmSync(targetDir, { recursive: true, force: true });
      const url = buildCloneUrl(remote);
      logger.info("Shallow-cloning repo (retry)", { provider: remote.type, repo: remote.repo, dest: targetDir });
      await runCommand(["git", "clone", "--depth", "1", "--branch", remote.branch, url, targetDir]);
      logger.info("Clone complete", { dest: targetDir });
    }
  } else {
    const url = buildCloneUrl(remote);
    logger.info("Shallow-cloning repo", { provider: remote.type, repo: remote.repo, dest: targetDir });
    await runCommand(["git", "clone", "--depth", "1", "--branch", remote.branch, url, targetDir]);
    logger.info("Clone complete", { dest: targetDir });
  }
  return targetDir;
}

export async function gitPull(repoDir: string): Promise<void> {
  logger.info("Pulling latest changes", { repoDir });
  await runCommand(["git", "pull"], { cwd: repoDir });
}

export async function gitAdd(repoDir: string, files: string[]): Promise<void> {
  if (files.length === 0) {
    logger.warn("gitAdd called with empty file list — skipping");
    return;
  }
  logger.info("Staging files", { repoDir, files });
  await runCommand(["git", "add", ...files], { cwd: repoDir });
}

export async function gitCommit(repoDir: string, message: string): Promise<void> {
  logger.info("Creating commit", { repoDir, message });
  await runCommand(["git", "commit", "-m", message], { cwd: repoDir });
}

export async function gitPush(repoDir: string): Promise<void> {
  logger.info("Pushing to remote", { repoDir });
  await runCommand(["git", "push"], { cwd: repoDir });
}

export async function gitCheckoutNewBranch(repoDir: string, branchName: string): Promise<void> {
  logger.info("Creating and checking out branch", { repoDir, branchName });
  await runCommand(["git", "checkout", "-b", branchName], { cwd: repoDir });
}

export async function gitPushUpstream(repoDir: string, branchName: string): Promise<void> {
  logger.info("Pushing with upstream tracking", { repoDir, branchName });
  await runCommand(["git", "push", "-u", "origin", branchName], { cwd: repoDir });
}

// ── Pull/Merge Request creation ───────────────────────────────────────

/**
 * Create a pull/merge request. Provider-aware:
 * - GitHub: uses `gh pr create`
 * - GitLab: uses `glab mr create`
 * - Bitbucket: uses Bitbucket REST API via curl
 */
export async function createPullRequest(
  repoDir: string,
  title: string,
  body: string,
  remote: RemoteConfig,
): Promise<string> {
  switch (remote.type) {
    case "github":
      return createGitHubPR(repoDir, title, body);
    case "gitlab":
      return createGitLabMR(repoDir, title, body);
    case "bitbucket":
      return createBitbucketPR(repoDir, title, body, remote);
    default:
      throw new Error(`Unsupported provider: ${remote.type}`);
  }
}

async function createGitHubPR(repoDir: string, title: string, body: string): Promise<string> {
  logger.info("Creating GitHub pull request", { repoDir, title });
  const { stdout } = await runCommand(
    ["gh", "pr", "create", "--title", title, "--body", body],
    { cwd: repoDir },
  );
  const prUrl = stdout.trim();
  logger.info("Pull request created", { url: prUrl });
  return prUrl;
}

async function createGitLabMR(repoDir: string, title: string, body: string): Promise<string> {
  logger.info("Creating GitLab merge request", { repoDir, title });
  const { stdout } = await runCommand(
    ["glab", "mr", "create", "--title", title, "--description", body, "--yes"],
    { cwd: repoDir },
  );
  const mrUrl = stdout.trim();
  logger.info("Merge request created", { url: mrUrl });
  return mrUrl;
}

async function createBitbucketPR(
  repoDir: string,
  title: string,
  body: string,
  remote: RemoteConfig,
): Promise<string> {
  logger.info("Creating Bitbucket pull request via REST API", { repoDir, title });

  // Get current branch name
  const { stdout: branchName } = await runCommand(
    ["git", "rev-parse", "--abbrev-ref", "HEAD"],
    { cwd: repoDir },
  );

  const host = remote.host ?? "api.bitbucket.org";
  const apiHost = host === "bitbucket.org" ? "api.bitbucket.org" : host;
  const apiUrl = `https://${apiHost}/2.0/repositories/${remote.repo}/pullrequests`;

  const payload = JSON.stringify({
    title,
    description: body,
    source: { branch: { name: branchName.trim() } },
    destination: { branch: { name: remote.branch } },
  });

  const { stdout } = await runCommand([
    "curl", "-s", "-X", "POST",
    "-H", "Content-Type: application/json",
    "-H", "Authorization: Bearer ${BITBUCKET_TOKEN}",
    "-d", payload,
    apiUrl,
  ], { cwd: repoDir });

  // Parse response to extract PR URL
  try {
    const response = JSON.parse(stdout);
    const prUrl = response.links?.html?.href ?? response.links?.self?.href ?? `${apiUrl} (created)`;
    logger.info("Bitbucket pull request created", { url: prUrl });
    return prUrl;
  } catch {
    logger.warn("Could not parse Bitbucket API response, PR may have been created");
    return `${apiUrl} (check Bitbucket)`;
  }
}

// ── CLI availability checks ───────────────────────────────────────────

/** Check if the required CLI tool is available for the given provider. */
export async function checkProviderCli(providerType: string): Promise<boolean> {
  const cmd = providerType === "gitlab" ? "glab" : providerType === "bitbucket" ? "curl" : "gh";
  logger.debug(`Checking for ${cmd} CLI availability`);
  try {
    const result = await spawnCommand([cmd, "--version"]);
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/** Returns the CLI tool name and install URL for the given provider. */
export function getProviderCliInfo(providerType: string): { name: string; url: string } {
  switch (providerType) {
    case "gitlab":
      return { name: "GitLab CLI (glab)", url: "https://gitlab.com/gitlab-org/cli" };
    case "bitbucket":
      return { name: "curl", url: "https://curl.se/" };
    default:
      return { name: "GitHub CLI (gh)", url: "https://cli.github.com/" };
  }
}

export async function hasStagedChanges(repoDir: string): Promise<boolean> {
  logger.debug("Checking for staged changes", { repoDir });
  const result = await spawnCommand(["git", "diff", "--cached", "--quiet"], { cwd: repoDir });
  return result.exitCode !== 0;
}
