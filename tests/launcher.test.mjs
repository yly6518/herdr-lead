import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { expandHome, interpolate, loadAgentsConfig } from "../src/config.mjs";
import {
  buildModelEffortArgs, buildWorkerRoleArgs, launchLead, resolveHerdrLeadBin, resolveLaunchSpec,
} from "../src/launcher.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function codexMcpArgs(leadBin) {
  return [
    "-c", "mcp_servers.herdr-lead.command=" + JSON.stringify(leadBin),
    "-c", 'mcp_servers.herdr-lead.args=["mcp"]',
    "-c", 'mcp_servers.herdr-lead.env_vars=["HERDR_ROLE","HC_TERMINAL_ID","HERDR_TARGET_DIR","HERDR_LEAD_WORKSPACE","HERDR_LEAD_AGENT"]',
    "-c", "mcp_servers.herdr-lead.tool_timeout_sec=600",
  ];
}

function temporaryHome(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "herdr-lead-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const configDir = join(homeDir, ".config", "herdr-lead");
  mkdirSync(configDir, { recursive: true });
  return { root, homeDir, configDir };
}

function cliFixture(t) {
  const { root, homeDir, configDir } = temporaryHome(t);
  const fixture = join(root, "repo");
  mkdirSync(fixture);
  for (const dir of ["bin", "src"]) cpSync(join(repoRoot, dir), join(fixture, dir), { recursive: true });
  copyFileSync(join(repoRoot, "agents.json"), join(fixture, "agents.json"));
  const cwd = join(root, "target with spaces");
  mkdirSync(cwd);
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, TEST_SECRET: "never-print-me" };
  const run = (...args) => spawnSync(
    process.execPath,
    [join(fixture, "bin", "herdr-lead.mjs"), ...args],
    { cwd, env, encoding: "utf8", timeout: 5000 },
  );
  return { fixture, homeDir, configDir, cwd, run };
}

test("loads bundled defaults and merges partial overrides and new agents", (t) => {
  const { homeDir, configDir } = temporaryHome(t);
  const bundled = loadAgentsConfig({ repoRoot, homeDir });
  assert.equal(bundled.workspace, "~/.config/herdr-lead/workspace");
  assert.deepEqual(Object.keys(bundled.agents), [
    "agy", "codex", "claude", "hermes", "opencode", "cursor", "qodercli",
  ]);

  const added = { name: "Local", cmd: process.execPath, args: [], icon: "icons/shell.svg", tint: false };
  writeFileSync(join(configDir, "agents.json"), JSON.stringify({
    workspace: "~/lead-work",
    agents: {
      codex: { name: "Local Codex", env: { CONFIG: "{workspace}" } },
      local: added,
    },
  }));
  const config = loadAgentsConfig({ repoRoot, homeDir });
  assert.equal(config.workspace, "~/lead-work");
  assert.deepEqual(config.agents.codex, {
    ...bundled.agents.codex, name: "Local Codex", env: { CONFIG: "{workspace}" },
  });
  assert.deepEqual(config.agents.agy, bundled.agents.agy);
  assert.deepEqual(config.agents.local, added);
});

test("reports invalid JSON and invalid schema with their config path", (t) => {
  const { homeDir, configDir } = temporaryHome(t);
  const override = join(configDir, "agents.json");
  writeFileSync(override, "{");
  assert.throws(() => loadAgentsConfig({ repoRoot, homeDir }), {
    message: /Invalid JSON in .*agents\.json/,
  });
  writeFileSync(override, JSON.stringify({ agents: { agy: { args: ["ok", false] } } }));
  assert.throws(() => loadAgentsConfig({ repoRoot, homeDir }), {
    message: /agents\.agy\.args must be an array of strings/,
  });
  writeFileSync(override, JSON.stringify({ agents: { agy: { env: { BAD: 42 } } } }));
  assert.throws(() => loadAgentsConfig({ repoRoot, homeDir }), {
    message: /agents\.agy\.env must be an object/,
  });
});

test("expands home and interpolates placeholders without recursively expanding values", () => {
  assert.equal(expandHome("~", "/sandbox/home"), "/sandbox/home");
  assert.equal(expandHome("~/space", "/sandbox/home"), join("/sandbox/home", "space"));
  assert.equal(expandHome("~someone/space", "/sandbox/home"), "~someone/space");
  assert.equal(interpolate("{target_dir}/{workspace}/{other}", {
    target_dir: "$&{workspace}", workspace: "Lead workspace",
  }), "$&{workspace}/Lead workspace/{other}");
});

test("builds agent argv and sets Lead environment with literal target and workspace paths", (t) => {
  const { homeDir } = temporaryHome(t);
  const config = loadAgentsConfig({ repoRoot, homeDir });
  config.agents.agy.env = { PROJECT: "{target_dir}:{workspace}", HERDR_ROLE: "external" };

  const target = join(homeDir, "projects", "a $& {workspace}");
  const workspace = join(homeDir, ".config", "herdr-lead", "workspace");
  const resolveFor = (agentKey, extraArgs = []) => resolveLaunchSpec({
    config, agentKey, targetDir: "~/projects/a $& {workspace}", extraArgs, homeDir,
    env: { PATH: "/test/path", HERDR_TARGET_DIR: "/wrong" },
  });
  const agy = resolveFor("agy", ["--debug", "literal extra arg"]);
  assert.equal(agy.cmd, "agy");
  assert.deepEqual(agy.args, ["--add-dir", target, "--debug", "literal extra arg"]);
  assert.equal(agy.cwd, workspace);
  assert.deepEqual(agy.env, {
    PATH: "/test/path",
    PROJECT: target + ":" + workspace,
    HERDR_ROLE: "lead",
    HERDR_TARGET_DIR: target,
    HERDR_LEAD_WORKSPACE: workspace,
    HERDR_LEAD_AGENT: "agy",
  });
  assert.deepEqual(resolveFor("codex").args, ["--no-daemon", "--add-dir", target, ...codexMcpArgs("herdr-lead")]);
  assert.deepEqual(resolveFor("claude").args, ["--add-dir", target]);
  assert.deepEqual(resolveFor("hermes").args, []);
  assert.throws(() => resolveFor("missing"), /Unknown agent/);
  assert.throws(() => resolveFor("agy", ["--agent", "other"]), /does not accept --agent/);
  config.agents.agy.args = ["--agent=other"];
  assert.throws(() => resolveFor("agy"), /does not accept --agent/);
});

test("launch status includes subprocess exit code, signal, and spawn failure", async (t) => {
  const { homeDir, root } = temporaryHome(t);
  const base = { cmd: process.execPath, cwd: root, env: { HOME: homeDir, USERPROFILE: homeDir } };
  assert.deepEqual(await launchLead({ ...base, args: ["-e", "process.exit(23)"] }), {
    code: 23, signal: null,
  });
  if (process.platform !== "win32") {
    assert.deepEqual(await launchLead({
      ...base, args: ["-e", "process.kill(process.pid, 'SIGTERM')"],
    }), { code: null, signal: "SIGTERM" });
  }
  await assert.rejects(launchLead({ ...base, cmd: join(root, "missing-command"), args: [] }), {
    message: /Cannot launch .*missing-command/,
  });
});

test("CLI dry-run falls back to bundled workspace and hides inherited environment", (t) => {
  const { fixture, homeDir, configDir, cwd, run } = cliFixture(t);
  const noWorkspace = run("agy", "--dry-run");
  assert.equal(noWorkspace.status, 1);
  assert.match(noWorkspace.stderr, /Run herdr-lead install/);

  const workspace = join(fixture, "workspace");
  mkdirSync(workspace);
  const result = run("agy", "--dry-run", "--", "--flag", "two words");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    cmd: "agy", cwd: workspace, args: ["--add-dir", cwd, "--flag", "two words"],
    env: {
      HERDR_ROLE: "lead", HERDR_TARGET_DIR: cwd, HERDR_LEAD_WORKSPACE: workspace,
      HERDR_LEAD_AGENT: "agy",
    },
  });
  assert.doesNotMatch(result.stdout, /never-print-me/);

  const configured = join(configDir, "workspace");
  mkdirSync(configured);
  const selected = run("codex", "--target", "nested", "--dry-run");
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(JSON.parse(selected.stdout).cwd, configured);
  assert.deepEqual(JSON.parse(selected.stdout).args, [
    "--no-daemon", "--add-dir", join(cwd, "nested"), ...codexMcpArgs(resolveHerdrLeadBin({ homeDir })),
  ]);
});

test("CLI invokes a configured agent with Lead cwd and propagates its exit code", (t) => {
  const { fixture, configDir, cwd, run } = cliFixture(t);
  const workspace = join(fixture, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(configDir, "agents.json"), JSON.stringify({
    agents: {
      local: {
        name: "Local",
        cmd: process.execPath,
        args: ["-e", "console.log(JSON.stringify([process.cwd(), process.env.HERDR_ROLE, process.env.PROJECT])); process.exit(17)"],
        env: { PROJECT: "{target_dir}" },
        icon: "icons/shell.svg",
        tint: true,
      },
    },
  }));
  const result = run("local");
  assert.equal(result.status, 17, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [workspace, "lead", cwd]);
});

test("model and effort are translated by CLI family and preserve trailing overrides", (t) => {
  const { homeDir, configDir } = temporaryHome(t);
  writeFileSync(join(configDir, "agents.json"), JSON.stringify({
    agents: {
      codex: { model: "team-model", effort: "max" },
      agy: { model: "standard", effort: "low" },
      claude: { model: "preferred", effort: "high" },
    },
  }));
  const config = loadAgentsConfig({ repoRoot, homeDir });
  const argsFor = (agentKey, extraArgs = []) => resolveLaunchSpec({
    config, agentKey, homeDir, targetDir: "~/target", extraArgs, env: {},
  }).args;
  const target = join(homeDir, "target");
  assert.deepEqual(argsFor("codex", ["-m", "one-off"]), [
    "--no-daemon", "-m", "team-model", "-c", 'model_reasoning_effort="max"',
    "--add-dir", target, ...codexMcpArgs("herdr-lead"), "-m", "one-off",
  ]);
  assert.deepEqual(argsFor("agy"), ["--model", "standard", "--effort", "low", "--add-dir", target]);
  assert.deepEqual(argsFor("claude"), ["--model", "preferred", "--effort", "high", "--add-dir", target]);
  assert.throws(() => argsFor("agy", ["--agent=custom"]), /does not accept --agent/);

  assert.deepEqual(buildModelEffortArgs("/bin/CoDeX.ExE", {
    model: "other", args: ["--no-daemon", "--no-daemon", "--foo"],
  }), ["--no-daemon", "-m", "other", "--foo"]);
  assert.deepEqual(buildModelEffortArgs("/bin/CLAUDE.EXE", { effort: "medium" }), ["--effort", "medium"]);
  assert.throws(() => buildModelEffortArgs("/bin/AGY.EXE", { args: ["--agent"] }), /does not accept --agent/);
  assert.throws(() => buildModelEffortArgs("hermes", { model: "other" }), /CLI-specific flags in args/);
  assert.deepEqual(buildModelEffortArgs("hermes", { args: ["--native-model", "other"] }), [
    "--native-model", "other",
  ]);
});

test("agent model and effort can inherit or clear and reject malformed overrides", (t) => {
  const { root, homeDir, configDir } = temporaryHome(t);
  const bundled = loadAgentsConfig({ repoRoot, homeDir });
  bundled.agents.codex.model = "bundled";
  bundled.agents.codex.effort = "high";
  writeFileSync(join(root, "agents.json"), JSON.stringify(bundled));
  const override = join(configDir, "agents.json");
  writeFileSync(override, JSON.stringify({ agents: { codex: { model: null } } }));
  const merged = loadAgentsConfig({ repoRoot: root, homeDir });
  assert.equal(merged.agents.codex.model, undefined);
  assert.equal(merged.agents.codex.effort, "high");
  writeFileSync(override, JSON.stringify({ agents: { codex: { effort: null } } }));
  const cleared = loadAgentsConfig({ repoRoot: root, homeDir });
  assert.equal(cleared.agents.codex.model, "bundled");
  assert.equal(cleared.agents.codex.effort, undefined);
  writeFileSync(override, JSON.stringify({ agents: { codex: { effort: "very high" } } }));
  assert.throws(() => loadAgentsConfig({ repoRoot: root, homeDir }), /agents\.codex\.effort.*without whitespace/);
  writeFileSync(override, JSON.stringify({ agents: { codex: { model: " " } } }));
  assert.throws(() => loadAgentsConfig({ repoRoot: root, homeDir }), /agents\.codex\.model must be a nonempty string/);
});

test("Worker role flags are CLI-specific defaults and respect explicit options", () => {
  assert.deepEqual(buildWorkerRoleArgs("/bin/CoDeX.exe", { role: "review" }), ["-s", "read-only", "-a", "never"]);
  assert.deepEqual(buildWorkerRoleArgs("codex", { role: "write" }), ["-s", "workspace-write", "-a", "never"]);
  for (const args of [
    ["-s", "read-only", "-a", "on-request"],
    ["-sread-only", "-aon-request"],
    ["--sandbox=read-only", "--ask-for-approval=on-request"],
    ["--sandbox", "workspace-write", "--approve-for-me"],
    ["--sandbox=workspace-write", "--dangerously-bypass-approvals-and-sandbox"],
  ]) {
    assert.deepEqual(buildWorkerRoleArgs("codex", { role: "write", args }), args);
  }
  assert.deepEqual(buildWorkerRoleArgs("agy", { role: "review" }), ["--mode", "plan"]);
  assert.deepEqual(buildWorkerRoleArgs("agy", { role: "write" }), ["--mode", "accept-edits"]);
  assert.deepEqual(buildWorkerRoleArgs("agy", { role: "review", args: ["--mode=auto"] }), ["--mode=auto"]);
  assert.deepEqual(buildWorkerRoleArgs("claude", { role: "review" }), ["--permission-mode", "plan"]);
  assert.deepEqual(buildWorkerRoleArgs("claude", { role: "write" }), ["--permission-mode", "acceptEdits"]);
  assert.deepEqual(buildWorkerRoleArgs("claude", { role: "write", args: ["--permission-mode=dontAsk"] }), [
    "--permission-mode=dontAsk",
  ]);
  assert.deepEqual(buildWorkerRoleArgs("opencode", { role: "review", args: ["--native"] }), ["--native"]);
});

test("herdr-lead binary resolution prefers explicit, PATH, local bin, then the bare command", (t) => {
  const { homeDir, root } = temporaryHome(t);
  const pathDir = join(root, "test path");
  const localDir = join(homeDir, ".local", "bin");
  const env = { PATH: pathDir };
  assert.equal(resolveHerdrLeadBin({ env, homeDir }), "herdr-lead");
  mkdirSync(localDir, { recursive: true });
  const local = join(localDir, "herdr-lead");
  writeFileSync(local, "", { mode: 0o755 });
  assert.equal(resolveHerdrLeadBin({ env, homeDir }), local);

  mkdirSync(pathDir);
  const onPath = join(pathDir, "herdr-lead");
  writeFileSync(onPath, "", { mode: 0o755 });
  assert.equal(resolveHerdrLeadBin({ env, homeDir }), onPath);
  assert.equal(resolveHerdrLeadBin({ env, homeDir, herdrLeadBin: "/explicit/herdr-lead" }), "/explicit/herdr-lead");
});

test("Codex Lead injects TOML MCP arguments before extra arguments and respects existing settings", (t) => {
  const { homeDir } = temporaryHome(t);
  const config = loadAgentsConfig({ repoRoot, homeDir });
  const target = join(homeDir, "target");
  const leadBin = '/path with spaces/"quoted"\\segment/herdr-lead';
  const base = { config, agentKey: "codex", targetDir: target, homeDir, env: {}, herdrLeadBin: leadBin };
  assert.deepEqual(resolveLaunchSpec({ ...base, extraArgs: ["resume", "old-id"] }).args, [
    "--no-daemon", "--add-dir", target, ...codexMcpArgs(leadBin), "resume", "old-id",
  ]);

  const disabled = ["-c", "mcp_servers.herdr-lead.enabled=false"];
  assert.deepEqual(resolveLaunchSpec({ ...base, extraArgs: disabled }).args, [
    "--no-daemon", "--add-dir", target, ...disabled,
  ]);

  const configured = ["--config", 'mcp_servers.herdr-lead.command="/mine"'];
  config.agents.codex.args.push(...configured);
  assert.deepEqual(resolveLaunchSpec({ ...base, extraArgs: ["resume", "old-id"] }).args, [
    "--no-daemon", "--add-dir", target, ...configured, "resume", "old-id",
  ]);
});
