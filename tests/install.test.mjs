import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
const agyMcpFile = join(".agents", "mcp_config.json");
const mcpFiles = [".mcp.json", agyMcpFile];
const eagerTools = Object.fromEntries([
  "herdr_get_lead_context", "herdr_list_workers", "herdr_spawn_worker", "herdr_wait_workers",
  "herdr_read_worker", "herdr_send_worker", "herdr_interrupt_worker",
].map((name) => [name, { eager: true }]));
const agyServer = (command) => ({ command, args: ["mcp"], timeoutSeconds: 600, tools: eagerTools });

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
  mkdirSync(join(repoRoot, "workspace", ".agents"), { recursive: true });
  for (const filename of mcpFiles) {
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
    mcpManifest: join(config, "installed-mcp.json"),
    agyMcp: join(homeDir, ".gemini", "config", "mcp_config.json"),
    workspaceMcp: join(config, "workspace", agyMcpFile),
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
  assert.deepEqual(readJson(f.agyMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.equal(existsSync(f.workspaceMcp), false);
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

function seedLegacyPlugin(f, command = f.link) {
  const path = join(f.workspace, pluginDir);
  mkdirSync(path, { recursive: true });
  writeJson(join(path, "plugin.json"), { name: "herdr-lead" });
  writeJson(join(path, "mcp_config.json"), { mcpServers: { "herdr-lead": { command, args: ["mcp"] } } });
  return path;
}

test("installer renders workspace MCP configs and preserves edits until force", (t) => {
  const f = fixture(t);
  const options = { agentsFilter: ["agy"], agyGlobalMcp: false };
  const plan = f.install({ ...options, dryRun: true });
  for (const file of mcpFiles) {
    assert.ok(plan.actions.some(({ action, path }) => action === "copy" && path === join(f.workspace, file)));
  }
  assert.deepEqual(f.install(options), plan);
  assert.equal(existsSync(f.agyMcp), false);
  assert.equal(existsSync(join(f.workspace, pluginDir)), false);
  const expected = {
    ".mcp.json": { command: f.link, args: ["mcp"] },
    [agyMcpFile]: agyServer(f.link),
  };
  const custom = { mcpServers: { "herdr-lead": { command: "/personal/mcp", args: [] } } };
  for (const file of mcpFiles) {
    const target = join(f.workspace, file);
    assert.deepEqual(readJson(target).mcpServers["herdr-lead"], expected[file]);
    writeJson(target, custom);
  }
  f.install(options);
  for (const file of mcpFiles) assert.deepEqual(readJson(join(f.workspace, file)), custom);
  f.install({ ...options, force: true });
  for (const file of mcpFiles) {
    assert.deepEqual(readJson(join(f.workspace, file)).mcpServers["herdr-lead"], expected[file]);
  }
});

test("default agy install accepts empty global config and removes an unmodified workspace copy", (t) => {
  const f = fixture(t);
  const options = { agentsFilter: ["agy"] };
  f.install({ ...options, agyGlobalMcp: false });
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.equal(existsSync(f.agyMcp), false);
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeFileSync(f.agyMcp, "");

  const preview = f.install({ ...options, dryRun: true });
  const actions = preview.actions.map(({ action }) => action);
  assert.ok(actions.includes("record-mcp"));
  assert.ok(actions.indexOf("record-mcp") < actions.indexOf("register-mcp"));
  assert.ok(actions.indexOf("register-mcp") < actions.indexOf("remove-workspace-mcp"));
  assert.equal(readFileSync(f.agyMcp, "utf8"), "");
  assert.equal(existsSync(f.workspaceMcp), true);
  assert.equal(existsSync(f.mcpManifest), false);
  assert.deepEqual(f.install(options), preview);
  assert.deepEqual(readJson(f.agyMcp), { mcpServers: { "herdr-lead": agyServer(f.link) } });
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
  assert.deepEqual(readJson(f.manifest), ["lead-agy"]);
  assert.equal(existsSync(f.workspaceMcp), false);
});

test("global registration and uninstall preserve server data and permissions with redacted dry-runs", (t) => {
  const f = fixture(t);
  const document = {
    editor: { enabled: true },
    mcpServers: {
      private: {
        command: "private-server", env: { API_TOKEN: "never-print-me" },
        headers: { Authorization: "never-print-me" },
      },
    },
  };
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  const initial = JSON.stringify(document);
  writeFileSync(f.agyMcp, initial);
  chmodSync(f.agyMcp, 0o640);
  const mode = lstatSync(f.agyMcp).mode & 0o777;
  const args = ["--bin-dir", f.binDir];
  const install = f.cli("install", "--agents", "agy", ...args, "--dry-run");
  assert.equal(install.status, 0, install.stderr);
  assert.doesNotMatch(install.stdout + install.stderr, /never-print-me/);
  assert.deepEqual(JSON.parse(install.stdout).actions.find(({ path }) => path === f.agyMcp), {
    action: "register-mcp", path: f.agyMcp, key: "herdr-lead",
  });
  assert.equal(readFileSync(f.agyMcp, "utf8"), initial);
  assert.equal(existsSync(f.mcpManifest), false);
  assert.equal(existsSync(f.workspace), false);

  f.install({ agentsFilter: ["agy"] });
  assert.equal(lstatSync(f.agyMcp).mode & 0o777, mode);
  const installed = readFileSync(f.agyMcp, "utf8");
  assert.deepEqual(JSON.parse(installed), {
    ...document, mcpServers: { ...document.mcpServers, "herdr-lead": agyServer(f.link) },
  });
  const uninstall = f.cli("uninstall", ...args, "--dry-run");
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.doesNotMatch(uninstall.stdout + uninstall.stderr, /never-print-me/);
  assert.deepEqual(JSON.parse(uninstall.stdout).actions.find(({ path }) => path === f.agyMcp), {
    action: "unregister-mcp", path: f.agyMcp, key: "herdr-lead",
  });
  assert.equal(readFileSync(f.agyMcp, "utf8"), installed);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });

  f.uninstall();
  assert.deepEqual(readJson(f.agyMcp), document);
  assert.equal(lstatSync(f.agyMcp).mode & 0o777, mode);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
  assert.deepEqual(f.uninstall().actions, []);
});

test("CLI --no-agy-global-mcp switches an existing global registration back to the workspace", (t) => {
  const f = fixture(t);
  const args = ["install", "--agents", "agy", "--bin-dir", f.binDir];
  const run = (...invocation) => {
    const result = f.cli(...invocation);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(run("--help"), /--no-agy-global-mcp/);
  run(...args, "--no-agy-global-mcp");
  assert.equal(existsSync(f.agyMcp), false);
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  run(...args);
  assert.equal(existsSync(f.workspaceMcp), false);
  if (process.platform !== "win32") assert.equal(lstatSync(f.agyMcp).mode & 0o777, 0o600);

  const preview = JSON.parse(run(...args, "--no-agy-global-mcp", "--dry-run"));
  assert.ok(preview.actions.some(({ action, path }) => action === "unregister-mcp" && path === f.agyMcp));
  assert.equal(existsSync(f.workspaceMcp), false);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
  run(...args, "--no-agy-global-mcp");
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.deepEqual(readJson(f.agyMcp), { mcpServers: {} });
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
  f.uninstall();
  assert.equal(existsSync(f.workspaceMcp), true);
});

test("Codex-only install leaves absent, invalid and previously managed agy global configs alone", (t) => {
  const f = fixture(t);
  const options = { agentsFilter: ["codex"] };
  f.install(options);
  assert.equal(existsSync(dirname(f.agyMcp)), false);
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeFileSync(f.agyMcp, "user JSON still being edited");
  assert.ok(!f.install({ ...options, force: true }).actions.some(({ path }) => path === f.agyMcp));
  assert.equal(readFileSync(f.agyMcp, "utf8"), "user JSON still being edited");

  writeFileSync(f.agyMcp, " \n\t ");
  f.install({ agentsFilter: ["agy"] });
  const installed = readFileSync(f.agyMcp, "utf8");
  f.install({ ...options, agyGlobalMcp: false, force: true });
  assert.equal(readFileSync(f.agyMcp, "utf8"), installed);
  assert.equal(existsSync(f.workspaceMcp), false);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
});

test("agy global symlinks at the file or either config directory use workspace fallback", (t) => {
  for (const kind of ["file", "config-directory", "gemini-directory"]) {
    const f = fixture(t);
    const shared = join(f.root, "dotfiles");
    const configDir = dirname(f.agyMcp);
    const path = kind === "file" ? f.agyMcp : kind === "config-directory" ? configDir : dirname(configDir);
    const external = join(shared, "config", "mcp_config.json");
    const target = kind === "file" ? external : kind === "config-directory" ? dirname(external) : shared;
    mkdirSync(dirname(external), { recursive: true });
    const contents = "Invalid JSON in a linked file never-print-me";
    writeFileSync(external, contents);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path, kind === "file" ? "file" : "dir");

    const { actions } = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(actions.some(({ action, path }) => action === "preserve" && path === f.agyMcp));
    assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
    assert.equal(existsSync(f.mcpManifest), false);
    f.uninstall();
    assert.equal(readlinkSync(path), target);
    assert.equal(readFileSync(external, "utf8"), contents);
  }
});

test("custom global herdr-lead entry is preserved with workspace fallback until forced", (t) => {
  const f = fixture(t);
  const document = {
    version: 1,
    mcpServers: {
      "herdr-lead": { command: "/personal/herdr-lead", args: ["mcp"], env: { SECRET: "never-print-me" } },
      personal: { command: "mine" },
    },
  };
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeJson(f.agyMcp, document);
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === f.agyMcp));
  assert.doesNotMatch(JSON.stringify(result), /never-print-me/);
  assert.deepEqual(readJson(f.agyMcp), document);
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.equal(existsSync(f.mcpManifest), false);

  f.install({ agentsFilter: ["agy"], force: true });
  assert.deepEqual(readJson(f.agyMcp), {
    ...document, mcpServers: { ...document.mcpServers, "herdr-lead": agyServer(f.link) },
  });
  assert.equal(existsSync(f.workspaceMcp), false);
});

test("malformed global MCP config aborts safely without exposing parser snippets", (t) => {
  const cases = [
    ["never-print-me", /Invalid JSON in .*mcp_config\.json/],
    ["[]", /must contain a JSON object/],
    ["null", /must contain a JSON object/],
    ['{"mcpServers":[]}', /mcpServers must be a JSON object/],
    ['{"mcpServers":null}', /mcpServers must be a JSON object/],
  ];
  for (const [contents, message] of cases) {
    const f = fixture(t);
    mkdirSync(dirname(f.agyMcp), { recursive: true });
    writeFileSync(f.agyMcp, contents);
    const result = f.cli("install", "--agents", "agy", "--bin-dir", f.binDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout + result.stderr, /never-print-me/);
    assert.equal(existsSync(f.workspace), false);
    assert.equal(existsSync(f.mcpManifest), false);
    assert.equal(existsSync(f.link), false);
    assert.equal(readFileSync(f.agyMcp, "utf8"), contents);
    f.install({ agentsFilter: ["agy"], agyGlobalMcp: false });
    assert.equal(existsSync(f.workspaceMcp), true);
    assert.equal(readFileSync(f.agyMcp, "utf8"), contents);
  }
});

test("workspace migrations preserve custom configs, other servers and symlinks", (t) => {
  for (const kind of ["server", "custom-tool", "mixed-servers", "symlink", "symlink-parent"]) {
    const f = fixture(t);
    f.install({ agentsFilter: ["agy"], agyGlobalMcp: false });
    const lead = agyServer(f.link);
    const document = { mcpServers: { "herdr-lead": lead } };
    if (kind === "server") lead.env = { KEEP: "yes" };
    if (kind === "custom-tool") lead.tools = { ...eagerTools, personal: { eager: true } };
    if (kind === "mixed-servers") document.mcpServers.personal = { command: "mine" };
    let target = f.workspaceMcp;
    if (kind === "symlink") {
      target = join(f.root, "workspace-dotfile.json");
      unlinkSync(f.workspaceMcp);
      symlinkSync(target, f.workspaceMcp, "file");
    }
    if (kind === "symlink-parent") {
      const shared = join(f.root, "workspace-dotfiles");
      mkdirSync(shared);
      target = join(shared, "mcp_config.json");
      rmSync(dirname(f.workspaceMcp), { recursive: true });
      symlinkSync(shared, dirname(f.workspaceMcp), "dir");
    }
    writeJson(target, document);
    const result = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === f.workspaceMcp));
    assert.equal(existsSync(f.agyMcp), false);
    assert.deepEqual(readJson(target), document);
    if (kind === "symlink") assert.equal(readlinkSync(f.workspaceMcp), target);
  }
});

test("an existing user workspace entry takes precedence over a prior managed global entry", (t) => {
  const f = fixture(t);
  f.install({ agentsFilter: ["agy"] });
  const custom = { mcpServers: { "herdr-lead": { command: "personal-mcp", args: [] } } };
  mkdirSync(dirname(f.workspaceMcp), { recursive: true });
  writeJson(f.workspaceMcp, custom);
  f.install({ agentsFilter: ["agy"] });
  assert.deepEqual(readJson(f.workspaceMcp), custom);
  assert.deepEqual(readJson(f.agyMcp), { mcpServers: {} });
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
});

test("force migrates an exclusive workspace entry with only bundled options", (t) => {
  const f = fixture(t);
  f.install({ agentsFilter: ["agy"], agyGlobalMcp: false });
  writeJson(f.workspaceMcp, { mcpServers: { "herdr-lead": { ...agyServer(f.link), timeoutSeconds: 480 } } });
  f.install({ agentsFilter: ["agy"] });
  assert.equal(existsSync(f.workspaceMcp), true);
  assert.equal(existsSync(f.agyMcp), false);
  f.install({ agentsFilter: ["agy"], force: true });
  assert.equal(existsSync(f.workspaceMcp), false);
  assert.deepEqual(readJson(f.agyMcp).mcpServers["herdr-lead"], agyServer(f.link));
});

test("uninstall recognizes a legacy global registration before or after recording ownership", (t) => {
  for (const recorded of [false, true]) {
    const f = fixture(t);
    const document = { extra: true, mcpServers: { personal: { command: "mine" } } };
    mkdirSync(dirname(f.agyMcp), { recursive: true });
    writeJson(f.agyMcp, {
      ...document, mcpServers: { ...document.mcpServers, "herdr-lead": { command: f.link, args: ["mcp"] } },
    });
    if (recorded) {
      mkdirSync(dirname(f.mcpManifest), { recursive: true });
      writeJson(f.mcpManifest, { agyGlobal: true });
    }
    f.uninstall();
    assert.deepEqual(readJson(f.agyMcp), document);
    assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
    assert.deepEqual(f.uninstall().actions, []);
  }
});

test("install and uninstall use a configured agy config directory", (t) => {
  const f = fixture(t);
  const agyConfigDir = "~/.gemini/personal config";
  const custom = join(f.homeDir, ".gemini", "personal config", "mcp_config.json");
  f.install({ agentsFilter: ["agy"], agyConfigDir });
  assert.equal(existsSync(f.agyMcp), false);
  assert.deepEqual(readJson(custom).mcpServers["herdr-lead"], agyServer(f.link));
  f.uninstall({ agyConfigDir });
  assert.deepEqual(readJson(custom), { mcpServers: {} });
});

test("uninstall preserves a custom replacement even with a positive manifest", (t) => {
  for (const change of [
    { env: { KEEP: "yes" } }, { headers: { KEEP: "yes" } },
    { command: "/personal/herdr-lead" }, { timeoutSeconds: 42 },
  ]) {
    const f = fixture(t);
    f.install({ agentsFilter: ["agy"] });
    const document = { mcpServers: { "herdr-lead": { ...agyServer(f.link), ...change } } };
    writeJson(f.agyMcp, document);
    const result = f.uninstall();
    assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === f.agyMcp));
    assert.deepEqual(readJson(f.agyMcp), document);
    assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
    assert.deepEqual(f.uninstall().actions, []);
  }
});

test("global write records ownership first and rejects a byte-only concurrent edit", (t) => {
  const f = fixture(t);
  const previous = '{"mcpServers":{}}';
  const concurrentEdit = previous + "\n";
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeFileSync(f.agyMcp, previous);

  const write = fs.writeFileSync;
  fs.writeFileSync = (path, ...args) => {
    write(path, ...args);
    if (dirname(path) === dirname(f.agyMcp) && path !== f.agyMcp) {
      assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
      write(f.agyMcp, concurrentEdit);
    }
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.install({ agentsFilter: ["agy"] }), /mcp_config\.json changed during setup/);
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(f.agyMcp, "utf8"), concurrentEdit);
  assert.deepEqual(readdirSync(dirname(f.agyMcp)), ["mcp_config.json"]);
  f.uninstall();
  assert.equal(readFileSync(f.agyMcp, "utf8"), concurrentEdit);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
});

test("dry-run plans removal of untouched legacy plugins and preserves their files until install", (t) => {
  for (const command of [undefined, "herdr-lead", "/old/bin/herdr-lead", "C:\\tools\\herdr-lead"]) {
    const f = fixture(t);
    const path = seedLegacyPlugin(f, command);
    const preview = f.install({ agentsFilter: ["agy"], dryRun: true });
    assert.ok(preview.actions.some((action) => action.action === "remove-legacy" && action.path === path));
    assert.equal(existsSync(join(path, "plugin.json")), true);
    assert.equal(existsSync(join(path, "mcp_config.json")), true);
    assert.equal(existsSync(join(f.workspace, agyMcpFile)), false);
    assert.equal(existsSync(f.link), false);
    assert.deepEqual(f.install({ agentsFilter: ["agy"] }), preview);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(dirname(path)), false);
    assert.equal(existsSync(f.workspaceMcp), false);
    assert.equal(readJson(f.agyMcp).mcpServers["herdr-lead"].command, f.link);
    assert.ok(!f.install({ agentsFilter: ["agy"] }).actions.some((action) => action.action === "remove-legacy"));
  }
});

test("modified legacy configurations are preserved unless forced, and sibling plugins survive", (t) => {
  const f = fixture(t);
  const path = seedLegacyPlugin(f);
  const sibling = join(dirname(path), "personal");
  mkdirSync(sibling);
  writeFileSync(join(sibling, "notes.md"), "keep me");
  const old = join(path, "mcp_config.json");
  writeJson(old, {
    mcpServers: {
      "herdr-lead": { command: f.link, args: ["mcp"], env: { CUSTOM: "yes" } },
    },
  });
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
  assert.equal(readJson(old).mcpServers["herdr-lead"].env.CUSTOM, "yes");
  const forced = f.install({ agentsFilter: ["agy"], force: true });
  assert.ok(forced.actions.some((action) => action.action === "remove-legacy" && action.path === path));
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(join(sibling, "notes.md"), "utf8"), "keep me");
});

test("malformed legacy JSON is preserved by default", (t) => {
  const f = fixture(t);
  const path = seedLegacyPlugin(f);
  const old = join(path, "plugin.json");
  writeFileSync(old, "{not valid JSON");
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
  assert.equal(readFileSync(old, "utf8"), "{not valid JSON");
});

test("force leaves legacy plugins containing unknown files, directories or links intact", (t) => {
  for (const extra of ["file", "directory", "link"]) {
    const f = fixture(t);
    const path = seedLegacyPlugin(f);
    const target = join(path, extra === "link" ? "plugin.json" : "personal");
    const external = join(f.root, "shared.json");
    if (extra === "file") writeFileSync(target, "private note");
    if (extra === "directory") mkdirSync(target);
    if (extra === "link") {
      writeJson(external, { name: "herdr-lead" });
      unlinkSync(target);
      symlinkSync(external, target, "file");
    }
    const result = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
    assert.equal(existsSync(target), true);
    assert.equal(existsSync(join(path, "mcp_config.json")), true);
    if (extra === "link") assert.equal(readlinkSync(target), external);
  }
});

test("legacy cleanup never follows a plugin directory or ancestor symlink", (t) => {
  for (const symlinkParent of [false, true]) {
    const f = fixture(t);
    const path = join(f.workspace, pluginDir);
    const external = join(f.root, "other-plugins");
    const target = symlinkParent ? join(external, "herdr-lead") : external;
    const link = symlinkParent ? dirname(path) : path;
    mkdirSync(target, { recursive: true });
    mkdirSync(dirname(link), { recursive: true });
    writeJson(join(target, "plugin.json"), { name: "herdr-lead" });
    writeJson(join(target, "mcp_config.json"), {
      mcpServers: { "herdr-lead": { command: "herdr-lead", args: ["mcp"] } },
    });
    symlinkSync(external, link, "dir");
    const result = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
    assert.equal(readlinkSync(link), external);
    assert.equal(existsSync(join(target, "mcp_config.json")), true);
  }
});
