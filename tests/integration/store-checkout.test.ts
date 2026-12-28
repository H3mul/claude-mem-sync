import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { managedCheckoutDir } from "../../src/core/git";
import { StoreSandbox } from "../helpers/store-sandbox";
import type { RemoteConfig } from "../../src/types/config";

let box: StoreSandbox;
beforeEach(() => { box = new StoreSandbox(); });
afterEach(() => box.dispose());

const store = { repo: "org/store" };
const count = (text: string, part: string) => text.split(part).length - 1;

describe("temporary clones (setting off)", () => {
  for (const setting of [false, undefined]) {
    test(`import leaves no clone behind when the setting is ${setting}`, async () => {
      box.commit("org/store", { ...box.merged("a", "A1"), ...box.merged("b", "B1"), "merged/broken/latest.json": "not json" });
      box.config(setting, { a: store, b: store, none: store, broken: store });
      const first = await box.run(["import", "--all"]);
      const second = await box.run(["import", "--all"]);

      expect(first.output).toContain('"a": Imported 1 new');
      expect(first.output).toContain('"none": no merged file');
      expect(second.output).toContain('"a": already up to date');
      expect(box.titles("b")).toEqual(["B1"]);
      expect(count(first.output, "Shallow-cloning repo")).toBe(4);
      expect(box.tempClones()).toEqual([]);
      expect(box.checkouts()).toEqual([]);
    });
  }

  test("a failed project does not stop the others, and its clone is removed", async () => {
    box.commit("org/store", { ...box.merged("a", "A1"), ...box.merged("b", "B1"), "merged/a/latest.json": '{"version":1}' });
    box.config(false, { a: store, b: store });
    const { output } = await box.run(["import", "--all"]);
    expect(output).toContain('Import failed for project "a"');
    expect(box.titles("b")).toEqual(["B1"]);
    expect(box.tempClones()).toEqual([]);
  });

  test("a clone that fails while writing files is removed and git's error is reported", async () => {
    // The transfer works and the checkout fails, as with a full disk: git itself keeps the directory
    box.commit("org/store", { ".gitattributes": "*.json filter=boom", ...box.merged("a", "A1") });
    box.config(false, { a: store });
    const { output } = await box.run(["import", "--all"], {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "filter.boom.smudge", GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "filter.boom.required", GIT_CONFIG_VALUE_1: "true",
    });
    expect(output).toContain("Clone succeeded, but checkout failed");
    expect(box.tempClones()).toEqual([]);
  });

  test("export and profile leave no clone behind", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.addObservation("a", "Local");
    box.config(false, { a: store }, { profiles: { enabled: true } });
    expect((await box.run(["export", "--all"])).output).toContain('Export complete for "a": 1');
    expect((await box.run(["profile", "--project", "a"])).output).toContain("Profile written");
    expect(existsSync(join(box.root, "cwd/profiles/a/alice/profile.json"))).toBe(true);
    expect(box.tempClones()).toEqual([]);
  });
});

describe("managed checkout (setting on)", () => {
  test("projects share one checkout that is cloned once and updated once per import", async () => {
    box.commit("org/store", { ...box.merged("a", "A1"), ...box.merged("b", "B1") });
    box.config(true, { a: store, b: store });
    const first = await box.run(["import", "--all"]);
    box.commit("org/store", box.merged("a", "A1", "A2"));
    const second = await box.run(["import", "--all"]);

    expect(count(first.output, "Shallow-cloning repo")).toBe(1);
    expect(count(second.output, "Shallow-cloning repo")).toBe(0);
    expect(count(second.output, "Updating managed checkout")).toBe(1);
    expect(box.titles("a")).toEqual(["A1", "A2"]);
    expect(box.titles("b")).toEqual(["B1"]);
    expect(box.checkouts()).toHaveLength(1);
    expect(box.tempClones()).toEqual([]);
    expect(box.git(box.checkouts()[0], "config", "maintenance.auto")).toBe("false");
  });

  test("an unavailable store does not stop the others and its checkout is kept", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.commit("org/other", box.merged("b", "B1"));
    box.config(true, { a: store, b: { repo: "org/other" } });
    await box.run(["import", "--all"]);
    rmSync(join(box.remotes, "org/store.git"), { recursive: true });
    box.commit("org/other", box.merged("b", "B1", "B2"));

    const { output } = await box.run(["import", "--all"]);
    expect(output).toContain('Import failed for project "a"');
    expect(output).not.toContain('"a": already up to date');
    expect(box.titles("b")).toEqual(["B1", "B2"]);
    expect(box.checkouts()).toHaveLength(2);
  });

  test("leftovers, a pull request branch and a rewritten remote are replaced by the remote's state", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.config(true, { a: store });
    await box.run(["import", "--all"]);
    const [dir] = box.checkouts();
    box.git(dir, "checkout", "-q", "-b", "mem-sync/alice/2026-01-01");
    writeFileSync(join(dir, "leftover"), "x");
    box.git(dir, "add", "leftover");
    box.git(dir, "commit", "-q", "-m", "unpushed");
    writeFileSync(join(dir, "untracked"), "x");
    box.commit("org/store", box.merged("a", "Rewritten"), { rewrite: true });

    const { output } = await box.run(["import", "--all"]);
    expect(output).not.toContain("cloning again");
    expect(box.titles("a")).toEqual(["A1", "Rewritten"]);
    expect(existsSync(join(dir, "leftover")) || existsSync(join(dir, "untracked"))).toBe(false);
    expect(box.git(dir, "branch", "--format=%(refname:short)")).toBe("main");
  });

  test("observations of an export whose push failed are exported by the next run", async () => {
    box.commit("org/store", { "README.md": "x" });
    box.addObservation("a", "Local");
    box.config(true, { a: store });
    const failed = await box.run(["export", "--all"], box.gitWrapper('[ "$1" = push ] && exit 1'));
    expect(failed.output).toContain("Export failed for store");
    expect((await box.run(["export", "--all"])).output).toContain('Export complete for "a": 1');
    expect((await box.run(["export", "--all"])).output).toContain('No changes for "a"');
    const files = box.git(join(box.remotes, "org/store.git"), "ls-tree", "-r", "--name-only", "main");
    expect(count(files, "contributions/a/alice/")).toBe(1);
  });

  test("a protocol change reuses the checkout with the new URL", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.config(true, { a: store });
    await box.run(["import", "--all"]);
    box.config(true, { a: { ...store, protocol: "ssh" } });
    expect((await box.run(["import", "--all"])).output).toContain("already up to date");
    expect(box.checkouts()).toHaveLength(1);
    expect(box.git(box.checkouts()[0], "config", "remote.origin.url")).toBe("git@github.com:org/store.git");
  });

  for (const [name, damage] of [
    ["a stale index.lock", (dir: string) => writeFileSync(join(dir, ".git/index.lock"), "")],
    ["a corrupt HEAD", (dir: string) => writeFileSync(join(dir, ".git/HEAD"), "garbage")],
    ["missing objects", (dir: string) => { rmSync(join(dir, ".git/objects"), { recursive: true }); mkdirSync(join(dir, ".git/objects")); }],
  ] as const) {
    test(`${name} is repaired`, async () => {
      box.commit("org/store", box.merged("a", "A1"));
      box.config(true, { a: store });
      await box.run(["import", "--all"]);
      damage(box.checkouts()[0]);
      box.commit("org/store", box.merged("a", "A2"));
      await box.run(["import", "--all"]);
      expect(box.titles("a")).toEqual(["A1", "A2"]);
      box.git(box.checkouts()[0], "fsck"); // throws if anything is still broken
    });
  }

  test("a missing .git never touches a repository in a parent directory", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.config(true, { a: store });
    // A home directory under version control, with its own remote and an uncommitted edit
    box.git(box.home, "init", "-q");
    box.git(box.home, "remote", "add", "origin", "https://github.com/alice/dotfiles.git");
    writeFileSync(join(box.home, "precious"), "committed");
    box.git(box.home, "add", "precious");
    box.git(box.home, "commit", "-q", "-m", "dotfiles");
    writeFileSync(join(box.home, "precious"), "edited");
    await box.run(["import", "--all"]);
    rmSync(join(box.checkouts()[0], ".git"), { recursive: true });
    expect((await box.run(["import", "--all"])).output).toContain("cloning again");
    expect(box.read(box.home, "precious")).toBe("edited");
    expect(box.git(box.home, "config", "remote.origin.url")).toBe("https://github.com/alice/dotfiles.git");
    expect(box.git(box.checkouts()[0], "rev-parse", "--show-toplevel")).toBe(box.checkouts()[0]);
  });

  test("its size does not grow with the number of store versions or own exports", async () => {
    const noise = () => Array.from({ length: 6000 }, () => Math.random().toString(36)).join("\n");
    const gitKb = () => Number(spawnSync("du", ["-sk", join(box.checkouts()[0], ".git")], { encoding: "utf-8" }).stdout.split("\t")[0]);
    box.commit("org/store", { big: noise() });
    box.config(true, { a: store });
    box.addObservation("a", "Local 0");
    await box.run(["export", "--all"]);
    await box.run(["import", "--all"]);
    const start = gitKb();
    for (let i = 1; i <= 4; i++) {
      box.commit("org/store", { big: noise() });
      box.addObservation("a", `Local ${i}`);
      await box.run(["export", "--all"]);
    }
    await box.run(["import", "--all"]);
    expect(start).toBeGreaterThan(50);
    expect(gitKb()).toBeLessThan(start * 1.5);
    expect(box.git(box.checkouts()[0], "rev-list", "--count", "HEAD")).toBe("1");
  }, 20_000);
});

test("auto-discovery reads the store through the configured kind of checkout", async () => {
  box.commit("org/store", { ...box.merged("a", "A1"), ...box.merged("new", "N1") });
  for (const managed of [false, true]) {
    box.config(managed, { a: store }, { autoDiscover: true });
    expect((await box.run(["import", "--all"])).output).toContain("Auto-discover: added new");
    expect(box.checkouts()).toHaveLength(managed ? 1 : 0);
    expect(box.tempClones()).toEqual([]);
  }
  expect(box.titles("new")).toEqual(["N1"]);
});

describe("exclusive use of a managed checkout", () => {
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(25);
    expect(check()).toBe(true);
  };

  test("an overlapping export waits for the import, then completes", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.addObservation("a", "Local");
    box.config(true, { a: store });
    const slow = box.start(["import", "--all"], box.gitWrapper("sleep 1"));
    await until(() => slow.output().includes("Shallow-cloning repo"));
    const exported = await box.run(["export", "--all"]);
    expect(exported.output).toContain("Waiting for another mem-sync process");
    expect(exported.output).toContain('Export complete for "a": 2'); // includes what the import added
    expect((await slow.done).output).toContain("Imported 1 new");
  });

  test("the wait limit gives an error naming the store, and a killed holder does not block", async () => {
    box.commit("org/store", box.merged("a", "A1"));
    box.config(true, { a: store });
    const holder = box.start(["import", "--all"], box.gitWrapper("sleep 60"));
    await until(() => holder.output().includes("Shallow-cloning repo"));
    const waiter = await box.run(["import", "--all"], { MEM_SYNC_STORE_LOCK_WAIT_MS: "300" });
    expect(waiter.output).toMatch(/org\/store.* is still in use/);
    expect(box.checkouts()).toEqual([]);

    holder.kill();
    await holder.done;
    const next = await box.run(["import", "--all"], { MEM_SYNC_STORE_LOCK_WAIT_MS: "300" });
    expect(next.output).toContain("Imported 1 new");
  });
});

describe("managed checkout identity", () => {
  const base: RemoteConfig = { type: "github", repo: "org/store", branch: "main", autoMerge: true, protocol: "https" };
  const same = (change: Partial<RemoteConfig>) => managedCheckoutDir({ ...base, ...change }) === managedCheckoutDir(base);

  test("provider, host, repo and branch separate checkouts; protocol and autoMerge do not", () => {
    for (const change of [{ type: "gitlab" }, { host: "git.example.com" }, { repo: "org/x" }, { branch: "dev" }] as const) {
      expect(same(change)).toBe(false);
    }
    for (const change of [{ protocol: "ssh" }, { autoMerge: false }, { host: "github.com" }] as const) {
      expect(same(change)).toBe(true);
    }
  });
});

test("init writes the setting as true", async () => {
  // One answer per prompt; everything else takes the default
  const answers: [RegExp, string][] = [
    [/Your developer name.*: $/, "alice"], [/Project name: $/, "a"], [/Remote repo.*: $/, "org/store"], [/(\]|\)): $/, ""],
  ];
  let seen = 0;
  const wizard = box.start(["init"], {}, (all, write) => {
    const answer = answers.find(([prompt]) => prompt.test(all.slice(seen)));
    if (!answer) return;
    seen = all.length;
    write(answer[1] + "\n");
  });
  expect((await wizard.done).code).toBe(0);
  const config = JSON.parse(box.read(box.home, ".claude-mem-sync/config.json"));
  expect(config.global.consistentStoreCheckout).toBe(true);
  expect(config.projects.a.remote.repo).toBe("org/store");
});
