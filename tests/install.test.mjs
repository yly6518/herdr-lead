import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installLead, isCommandInstalled, uninstallLead } from "../src/install.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const keys = Object.keys(JSON.parse(readFileSync(join(project, "agents.json"), "utf8")).agents);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));
const pluginDir = join(".agents", "plugins", "herdr-lead");
const mcpFiles = [".mcp.json", join(pluginDir, "mcp_config.json")];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "herdr-lead-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoRoot = join(root, "repo");
  const homeDir = join(root, "home");
  const binDir = join(root, "tools");
  const herdrAppHome = join(root, "desktop");
  const pathEnv = join(root, "path");
  for (const dir of [homeDir, herdrAppHome, pathEnv, join(repoRoot, "workspace", "skills", "herdr-orchestrate")]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const dir of ["bin", "src"]) cpSync(join(project, dir), join(repoRoot, dir), { recursive: true });
  for (const filename of ["agents.json", "workers.json"]) {
    copyFileSync(join(project, filename), join(repoRoot, filename));
  }
  mkdirSync(join(repoRoot, "workspace", pluginDir), { recursive: true });
  for (const filename of [...mcpFiles, join(pluginDir, "plugin.json")]) {
    copyFileSync(join(project, "workspace", filename), join(repoRoot, "workspace", filename));
  }
  const source = join(repoRoot, "bin", "herdr-lead.mjs");
  chmodSync(source, 0o755);
  writeFileSync(join(repoRoot, "workspace", "AGENTS.md"), "Bundled lead rules\n");
  writeFileSync(join(repoRoot, "workspace", "CLAUDE.md"), "Bundled Claude rules\n");
  writeFileSync(join(repoRoot, "workspace", "skills", "herdr-orchestrate", "SKILL.md"), "Bundled lead skill\n");

  const config = join(homeDir, ".config", "herdr-lead");
  const paths = {
    root, repoRoot, homeDir, binDir, herdrAppHome, pathEnv, source,
    workspace: join(config, "workspace"),
    agents: join(config, "agents.json"),
    workers: join(config, "workers.json"),
    manifest: join(config, "installed-keys.json"),
    programs: join(herdrAppHome, "programs.json"),
    link: join(binDir, "herdr-lead"),
  };
  const options = { repoRoot, homeDir, binDir, herdrAppHome, pathEnv };
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, HERDR_APP_HOME: herdrAppHome, PATH: pathEnv };
  return {
    ...paths,
    install: (overrides) => installLead({ ...options, ...overrides }),
    uninstall: (overrides) => uninstallLead({ ...options, ...overrides }),
    cli: (...args) => spawnSync(process.execPath, [source, ...args], {
      cwd: root, env, encoding: "utf8", timeout: 5000,
    }),
  };
}

const userPrograms = {
  version: 3,
  custom: { preserve: true },
  programs: {
    shell: { name: "My shell", run: ["fish"] },
    "lead-personal": { name: "Personal", run: ["herdr-lead", "opencode"] },
  },
};

test("PATH detection checks executable files and absolute paths", { skip: process.platform === "win32" }, (t) => {
  const { pathEnv } = fixture(t);
  const executable = join(pathEnv, "codex");
  writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(pathEnv, "agy"), "#!/bin/sh\n", { mode: 0o644 });
  mkdirSync(join(pathEnv, "directory"));
  assert.equal(isCommandInstalled("codex", pathEnv), true);
  assert.equal(isCommandInstalled(executable, ""), true);
  assert.equal(isCommandInstalled("agy", pathEnv), false);
  assert.equal(isCommandInstalled("directory", pathEnv), false);
  assert.equal(isCommandInstalled(join(pathEnv, "missing"), pathEnv), false);
});

test("dry-run plans the exact install actions without touching any files", (t) => {
  const f = fixture(t);
  writeJson(f.programs, userPrograms);
  const before = readFileSync(f.programs, "utf8");
  const plan = f.install({ dryRun: true, agentsFilter: ["agy"] });
  assert.deepEqual(plan.agents, ["agy"]);
  assert.ok(plan.actions.some(({ action, keys }) => action === "register" && keys[0] === "lead-agy"));
  assert.ok(plan.actions.some(({ action, path }) => action === "link" && path === f.link));
  assert.ok(plan.actions.some(({ action, path }) => action === "copy" && path === f.workers));
  assert.equal(readFileSync(f.programs, "utf8"), before);
  assert.equal(existsSync(f.binDir), false);
  assert.equal(existsSync(join(f.homeDir, ".config")), false);
  assert.deepEqual(f.install({ agentsFilter: ["agy"] }), plan);
});

test("repeat install preserves user programs, workspace edits, and agent overrides", (t) => {
  const f = fixture(t);
  writeJson(f.programs, userPrograms);
  const { agents } = f.install({ agentsFilter: ["agy"] });
  assert.deepEqual(agents, ["agy"]);
  assert.equal(readlinkSync(f.link), f.source);
  assert.equal(isCommandInstalled(f.link, ""), true);
  assert.equal(readFileSync(join(f.workspace, "skills", "herdr-orchestrate", "SKILL.md"), "utf8"),
    "Bundled lead skill\n");
  assert.deepEqual(readJson(f.programs), {
    ...userPrograms,
    programs: {
      ...userPrograms.programs,
      "lead-agy": {
        name: "Lead · Antigravity", icon: "icons/shell.svg", tint: true, run: ["herdr-lead", "agy"],
      },
    },
  });

  const rules = join(f.workspace, "AGENTS.md");
  writeFileSync(rules, "User edited\n");
  const override = { agents: { agy: { name: "Custom Lead" } } };
  writeJson(f.agents, override);
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === rules));
  assert.equal(readFileSync(rules, "utf8"), "User edited\n");
  assert.deepEqual(readJson(f.agents), override);
  assert.equal(readJson(f.programs).programs["lead-agy"].name, "Custom Lead");
  assert.deepEqual(readJson(f.manifest), ["lead-agy"]);
  assert.ok(f.install({ agentsFilter: ["agy"] }).actions.every(({ action }) => action === "preserve"));
});

test("CLI supports installed-only, explicit selection, all agents, and custom bin directory", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.pathEnv, "codex"), "#!/bin/sh\n", { mode: 0o755 });

  const run = (...args) => {
    const result = f.cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(run("list"), /codex\tcodex\tinstalled/);
  assert.match(run("list"), /agy\tagy\tmissing/);
  const installed = JSON.parse(run("install", "--installed-only", "--dry-run", "--bin-dir", f.binDir));
  assert.deepEqual(installed.agents, ["codex"]);
  assert.ok(installed.actions.some(({ action, path }) => action === "link" && path === f.link));
  assert.deepEqual(JSON.parse(run("install", "--agents", "agy,claude", "--dry-run")).agents, [
    "agy", "claude",
  ]);
  assert.deepEqual(JSON.parse(run("install", "--all", "--dry-run")).agents, keys);

  const bad = f.cli("install", "--agents", "unknown");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown agent/);
  assert.equal(existsSync(f.programs), false);
  assert.equal(existsSync(f.workspace), false);

  run("install", "--agents", "agy", "--bin-dir", f.binDir);
  if (process.platform !== "win32") {
    const linked = spawnSync(f.link, ["list"], {
      cwd: f.root, encoding: "utf8", timeout: 5000,
      env: { HOME: f.homeDir, PATH: [dirname(process.execPath), f.pathEnv].join(delimiter) },
    });
    assert.equal(linked.status, 0, linked.stderr);
    assert.match(linked.stdout, /agy\tagy/);
  }

  const preview = JSON.parse(run("uninstall", "--dry-run", "--bin-dir", f.binDir));
  assert.ok(preview.actions.some(({ action, path }) => action === "unlink" && path === f.link));
  assert.ok(existsSync(f.link));
  assert.match(run("uninstall", "--bin-dir", f.binDir), /User workspace preserved/);
  assert.equal(existsSync(f.link), false);
  assert.equal(existsSync(join(f.workspace, "AGENTS.md")), true);
});

test("uninstall removes only active managed entries and leaves workspace and user programs", (t) => {
  const f = fixture(t);
  writeJson(f.programs, userPrograms);
  f.install({ agentsFilter: ["agy", "codex"] });
  const existing = readJson(f.programs);
  existing.programs["lead-codex"] = { run: ["user-custom-command"] };
  writeJson(f.programs, existing);
  const dryRun = f.uninstall({ dryRun: true });
  assert.match(dryRun.note, /workspace preserved/);
  assert.deepEqual(readJson(f.programs), existing);
  assert.deepEqual(f.uninstall(), dryRun);
  assert.deepEqual(readJson(f.programs), {
    ...userPrograms, programs: { ...userPrograms.programs, "lead-codex": { run: ["user-custom-command"] } },
  });
  assert.equal(existsSync(f.link), false);
  assert.deepEqual(readJson(f.manifest), []);
  assert.equal(existsSync(join(f.workspace, "AGENTS.md")), true);
  assert.equal(existsSync(f.agents), true);
  const uninstalled = readJson(f.programs);
  assert.deepEqual(f.uninstall().actions, []);
  assert.deepEqual(readJson(f.programs), uninstalled);
});

test("uninstall without a manifest detects only Lead programs and leaves other symlinks", (t) => {
  const f = fixture(t);
  writeJson(f.programs, {
    programs: {
      other: { run: ["herdr-lead", "agy"] },
      "lead-mine": { run: ["my-program"] },
      "lead-agy": { run: ["herdr-lead", "agy"] },
    },
  });
  mkdirSync(f.binDir);
  const target = join(f.root, "custom.mjs");
  writeFileSync(target, "");
  symlinkSync(target, f.link, "file");
  f.uninstall();
  assert.deepEqual(readJson(f.programs).programs, {
    other: { run: ["herdr-lead", "agy"] }, "lead-mine": { run: ["my-program"] },
  });
  assert.equal(readlinkSync(f.link), target);
});

test("force replaces a regular bin file and shipped workspace files while preserving other data", (t) => {
  const f = fixture(t);
  mkdirSync(f.binDir);
  writeFileSync(f.link, "existing executable");
  assert.throws(() => f.install({ agentsFilter: ["agy"] }), /Refusing to replace .* without --force/);
  assert.equal(existsSync(f.workspace), false);
  assert.equal(readFileSync(f.link, "utf8"), "existing executable");

  f.install({ force: true, agentsFilter: ["agy"] });
  assert.equal(lstatSync(f.link).isSymbolicLink(), true);
  writeFileSync(join(f.workspace, "AGENTS.md"), "Existing rules");
  writeFileSync(join(f.workspace, "notes.md"), "User notes");
  writeFileSync(f.agents, "invalid user JSON");
  f.install({ force: true, agentsFilter: ["agy"] });
  assert.equal(readFileSync(join(f.workspace, "AGENTS.md"), "utf8"), "Bundled lead rules\n");
  assert.equal(readFileSync(join(f.workspace, "notes.md"), "utf8"), "User notes");
  assert.deepEqual(readJson(f.agents), readJson(join(f.repoRoot, "agents.json")));
});

test("malformed Desktop config and unrelated program collisions do not destroy user data", (t) => {
  const f = fixture(t);
  writeFileSync(f.programs, "invalid Desktop JSON");
  assert.throws(() => f.install({ agentsFilter: ["agy"] }), /Invalid JSON in .*programs\.json/);
  assert.equal(existsSync(f.workspace), false);
  assert.equal(readFileSync(f.programs, "utf8"), "invalid Desktop JSON");

  const collision = { programs: { "lead-agy": { name: "My program", run: ["fish"] } } };
  writeJson(f.programs, collision);
  const result = f.install({ agentsFilter: ["agy"] });
  assert.deepEqual(result.agents, []);
  assert.ok(result.actions.some(({ action, key }) => action === "preserve" && key === "lead-agy"));
  assert.deepEqual(readJson(f.programs), collision);
});

test("install preserves worker overrides until forced and uninstall keeps workers.json", (t) => {
  const f = fixture(t);
  f.install({ agentsFilter: ["agy"] });
  const bundled = readJson(join(f.repoRoot, "workers.json"));
  assert.deepEqual(readJson(f.workers), bundled);

  const override = { defaultPlacement: "peek", tiers: { deep: { model: null } } };
  writeJson(f.workers, override);
  const repeat = f.install({ agentsFilter: ["agy"] });
  assert.ok(repeat.actions.some(({ action, path }) => action === "preserve" && path === f.workers));
  assert.deepEqual(readJson(f.workers), override);

  const forced = f.install({ agentsFilter: ["agy"], force: true });
  assert.ok(forced.actions.some(({ action, path }) => action === "replace" && path === f.workers));
  assert.deepEqual(readJson(f.workers), bundled);
  writeJson(f.workers, override);
  f.uninstall();
  assert.deepEqual(readJson(f.workers), override);
});

test("installer renders hidden MCP configs with the executable link and preserves edits until force", (t) => {
  const f = fixture(t);
  const plan = f.install({ agentsFilter: ["agy"], dryRun: true });
  for (const file of mcpFiles) {
    assert.ok(plan.actions.some(({ action, path }) => action === "copy" && path === join(f.workspace, file)));
  }
  assert.deepEqual(f.install({ agentsFilter: ["agy"] }), plan);
  const plugin = join(f.workspace, pluginDir);
  assert.deepEqual(readJson(join(plugin, "plugin.json")), { name: "herdr-lead" });
  assert.equal(existsSync(join(plugin, "agents")), false);
  const custom = { mcpServers: { "herdr-lead": { command: "/personal/mcp", args: [] } } };
  for (const file of mcpFiles) {
    const target = join(f.workspace, file);
    assert.deepEqual(readJson(target).mcpServers["herdr-lead"], { command: f.link, args: ["mcp"] });
    writeJson(target, custom);
  }
  f.install({ agentsFilter: ["agy"] });
  for (const file of mcpFiles) assert.deepEqual(readJson(join(f.workspace, file)), custom);
  f.install({ agentsFilter: ["agy"], force: true });
  for (const file of mcpFiles) {
    assert.deepEqual(readJson(join(f.workspace, file)).mcpServers["herdr-lead"], { command: f.link, args: ["mcp"] });
  }
});
