import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { expandHome, interpolate, loadAgentsConfig } from "../src/config.mjs";
import {
  buildModelEffortArgs, buildWorkerRoleArgs, launchLead, resolveHerdrLeadBin, resolveLaunchSpec,
  workerSubagentLockout, workerWriteCapability,
} from "../src/launcher.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const defaultCodexLeadArgs = ["--no-daemon", "-s", "workspace-write"];

function codexMcpArgs(leadBin, omittedFields = []) {
  return [
    ["command", JSON.stringify(leadBin)],
    ["args", '["mcp"]'],
    ["env_vars", '["HERDR_ROLE","HC_TERMINAL_ID","HERDR_TARGET_DIR","HERDR_LEAD_WORKSPACE","HERDR_LEAD_AGENT"]'],
    ["tool_timeout_sec", "600"],
  ].filter(([field]) => !omittedFields.includes(field))
    .flatMap(([field, value]) => ["-c", "mcp_servers.herdr-lead." + field + "=" + value]);
}

function resolveCodexLeadArgs({ configuredArgs, extraArgs, targetDir } = {}) {
  const config = loadAgentsConfig({ repoRoot, userConfigPath: null });
  if (configuredArgs !== undefined) config.agents.codex.args = configuredArgs;
  return resolveLaunchSpec({
    config, agentKey: "codex", extraArgs, targetDir, env: {}, herdrLeadBin: "herdr-lead",
  }).args;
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
  assert.deepEqual(bundled.agents.codex.args, ["--no-daemon"]);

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
  const codex = resolveFor("codex");
  assert.deepEqual(codex.args, [...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead")]);
  assert.equal(codex.cwd, workspace);
  assert.equal(codex.env.HERDR_TARGET_DIR, target);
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
  const spec = JSON.parse(selected.stdout);
  assert.equal(spec.cwd, configured);
  assert.equal(spec.env.HERDR_TARGET_DIR, join(cwd, "nested"));
  assert.deepEqual(spec.args, [...defaultCodexLeadArgs, ...codexMcpArgs(resolveHerdrLeadBin({ homeDir }))]);
});

test("CLI dry-run normalizes legacy installed Codex arguments at launch", (t) => {
  const { homeDir, configDir, run } = cliFixture(t);
  mkdirSync(join(configDir, "workspace"));
  const override = join(configDir, "agents.json");
  const contents = JSON.stringify({ agents: { codex: { args: ["--no-daemon", "--add-dir", "{target_dir}"] } } });
  writeFileSync(override, contents);

  const result = run("codex", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).args, [
    ...defaultCodexLeadArgs, ...codexMcpArgs(resolveHerdrLeadBin({ homeDir })),
  ]);
  assert.equal(readFileSync(override, "utf8"), contents);
});

test("a custom Codex entry retains a configured list identical to the legacy built-in arguments", () => {
  const config = loadAgentsConfig({ repoRoot, userConfigPath: null });
  config.agents.mycodex = {
    ...config.agents.codex, args: ["--no-daemon", "--add-dir", "{target_dir}"],
  };
  const targetDir = join(repoRoot, "sample-target");
  const { args } = resolveLaunchSpec({
    config, agentKey: "mycodex", targetDir, env: {}, herdrLeadBin: "herdr-lead",
  });
  assert.deepEqual(args, [
    "--no-daemon", "--add-dir", targetDir, "-s", "workspace-write", ...codexMcpArgs("herdr-lead"),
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
    "-s", "workspace-write", ...codexMcpArgs("herdr-lead"), "-m", "one-off",
  ]);
  assert.deepEqual(argsFor("agy"), ["--model", "standard", "--effort", "low", "--add-dir", target]);
  assert.deepEqual(argsFor("claude"), ["--model", "preferred", "--effort", "high", "--add-dir", target]);
  assert.throws(() => argsFor("agy", ["--agent=custom"]), /does not accept --agent/);

  assert.deepEqual(buildModelEffortArgs("/bin/CoDeX.ExE", {
    model: "other", args: ["--no-daemon", "--no-daemon", "--foo"],
  }), ["--no-daemon", "-m", "other", "--foo"]);
  assert.deepEqual(buildModelEffortArgs("/bin/CLAUDE.EXE", { effort: "medium" }), ["--effort", "medium"]);
  for (const args of [["--agent"], ["-agent"], ["-agent=custom"]]) {
    assert.throws(() => buildModelEffortArgs("/bin/AGY.EXE", { args }), /does not accept --agent/);
  }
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
  assert.deepEqual(buildWorkerRoleArgs("codex", { role: "write", args: ["--add-dir", "/custom/dir"] }), [
    "-s", "workspace-write", "-a", "never", "--add-dir", "/custom/dir",
  ]);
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

test("Codex Worker honors permission overrides before -- for both roles", () => {
  for (const [role, sandbox] of [["write", "workspace-write"], ["review", "read-only"]]) {
    const defaults = ["-s", sandbox, "-a", "never"];
    for (const [args, remainingDefaults] of [
      [["--yolo"], []],
      [["--dangerously-bypass-approvals-and-sandbox"], []],
      [["--approve-for-me"], []],
      [["-s", "danger-full-access"], ["-a", "never"]],
      [["-a", "on-request"], ["-s", sandbox]],
    ]) {
      assert.deepEqual(
        buildWorkerRoleArgs("codex", { role, args }), [...remainingDefaults, ...args], `${role} ${args.join(" ")}`,
      );
      const literalArgs = ["--", ...args];
      assert.deepEqual(
        buildWorkerRoleArgs("codex", { role, args: literalArgs }), [...defaults, ...literalArgs],
        `${role} ${literalArgs.join(" ")}`,
      );
    }
  }
});

test("Codex Worker keeps role defaults when option values resemble permission flags", () => {
  const defaults = ["-s", "read-only", "-a", "never"];
  for (const args of [
    ["-m", "--yolo"],
    ["--model", "--approve-for-me"],
    ["--model", "--dangerously-bypass-approvals-and-sandbox"],
    ["--model=--yolo"],
    ["-c", "foo=--yolo"],
  ]) {
    assert.deepEqual(buildWorkerRoleArgs("codex", { role: "review", args }), [...defaults, ...args], args.join(" "));
  }
});

test("Codex Worker deduplicates --no-daemon and preserves option values and trailing arguments", () => {
  const trailingArgs = ["--", "--no-daemon", "--yolo", "--no-daemon"];
  const args = buildWorkerRoleArgs("codex", {
    role: "review",
    args: [
      "--no-daemon", "--add-dir", "--no-daemon", "-m", "--no-daemon", "--no-daemon",
      "--add-dir", "--", "--no-daemon", "--add-dir=--no-daemon", ...trailingArgs,
    ],
  });
  assert.deepEqual(buildModelEffortArgs("codex", { model: "team-model", effort: "high", args }), [
    "--no-daemon", "-m", "team-model", "-c", 'model_reasoning_effort="high"',
    "-s", "read-only", "-a", "never", "--add-dir", "--no-daemon", "-m", "--no-daemon",
    "--add-dir", "--", "--add-dir=--no-daemon", ...trailingArgs,
  ]);
});

test("Worker permission scanning continues after -- used as a required value", () => {
  for (const [cli, valueOption, bypass, defaults] of [
    ["codex", "-m", "--yolo", ["-s", "read-only", "-a", "never"]],
    ["agy", "-i", "-dangerously-skip-permissions=true", ["--mode", "plan"]],
    ["claude", "--append-system-prompt", "--dangerously-skip-permissions", ["--permission-mode", "plan"]],
  ]) {
    const args = [valueOption, "--", bypass];
    assert.deepEqual(buildWorkerRoleArgs(cli, { role: "review", args: [...args] }), args, cli);

    const literalArgs = [valueOption, "--", "--", bypass];
    const expected = [...defaults, ...literalArgs];
    assert.deepEqual(buildWorkerRoleArgs(cli, { role: "review", args: literalArgs }), expected, cli);
  }
});

test("agy and Claude Workers honor the permission bypass before -- for both roles", () => {
  const bypass = "--dangerously-skip-permissions";
  for (const [cli, role, flag, mode] of [
    ["agy", "write", "--mode", "accept-edits"],
    ["agy", "review", "--mode", "plan"],
    ["claude", "write", "--permission-mode", "acceptEdits"],
    ["claude", "review", "--permission-mode", "plan"],
  ]) {
    const context = `${cli} ${role}`;
    assert.deepEqual(buildWorkerRoleArgs(cli, { role, args: [bypass] }), [bypass], context);
    const literalArgs = ["--", bypass];
    assert.deepEqual(buildWorkerRoleArgs(cli, { role, args: literalArgs }), [flag, mode, ...literalArgs], context);
  }
});

test("agy rejects independent agent options and preserves agent-like values", () => {
  for (const args of [
    ["-i", "-agent=foo"],
    ["-i", "--agent"],
    ["--prompt-interactive", "--agent=other"],
    ["-model", "-agent"],
    ["--", "-agent"],
  ]) {
    assert.deepEqual(buildModelEffortArgs("agy", { args: [...args] }), args, args.join(" "));
  }
  for (const args of [["-i", "-agent=foo", "-agent", "other"], ["-i", "--", "-agent"]]) {
    assert.throws(() => buildModelEffortArgs("agy", { args }), /does not accept --agent/, args.join(" "));
  }
});

test("agy Worker applies Go boolean values to the permission bypass for both roles", () => {
  const flags = ["-dangerously-skip-permissions", "--dangerously-skip-permissions"];
  const enabled = flags.flatMap((flag) => [
    flag, ...["1", "t", "T", "TRUE", "true", "True"].map((value) => `${flag}=${value}`),
  ]);
  const disabled = flags.flatMap((flag) => (
    ["0", "f", "F", "FALSE", "false", "False", "TrUe", ""].map((value) => `${flag}=${value}`)
  ));
  for (const [role, mode] of [["write", "accept-edits"], ["review", "plan"]]) {
    for (const option of enabled) {
      assert.deepEqual(buildWorkerRoleArgs("agy", { role, args: [option] }), [option], `${role} ${option}`);
    }
    for (const option of disabled) {
      assert.deepEqual(
        buildWorkerRoleArgs("agy", { role, args: [option] }), ["--mode", mode, option], `${role} ${option}`,
      );
    }
  }
});

test("agy Worker uses the last independent permission bypass setting", () => {
  const enabled = ["--dangerously-skip-permissions=0", "-dangerously-skip-permissions=True"];
  assert.deepEqual(buildWorkerRoleArgs("agy", { role: "review", args: [...enabled] }), enabled);
  for (const args of [
    ["-dangerously-skip-permissions", "--dangerously-skip-permissions=false"],
    ["-model", "-dangerously-skip-permissions=true"],
    ["--", "--dangerously-skip-permissions=1"],
  ]) {
    const expected = ["--mode", "plan", ...args];
    assert.deepEqual(buildWorkerRoleArgs("agy", { role: "review", args }), expected, args.join(" "));
  }
});

test("agy Worker keeps role defaults when option values resemble permission flags", () => {
  for (const args of [
    ["--model", "--dangerously-skip-permissions"],
    ["-model", "--dangerously-skip-permissions"],
    ["-model", "-mode"],
    ["--add-dir", "--dangerously-skip-permissions"],
    ["-i", "--mode"],
    ["--settings", "--mode=auto"],
  ]) {
    const expected = ["--mode", "plan", ...args];
    assert.deepEqual(buildWorkerRoleArgs("agy", { role: "review", args }), expected, args.join(" "));
  }
});

test("Claude Worker keeps role defaults when option values resemble permission flags", () => {
  for (const args of [
    ["--append-system-prompt", "--dangerously-skip-permissions"],
    ["--append-system-prompt", "--permission-mode"],
    ["-n", "--permission-mode=auto"],
    ["--add-dir", "--dangerously-skip-permissions"],
  ]) {
    assert.deepEqual(
      buildWorkerRoleArgs("claude", { role: "review", args }), ["--permission-mode", "plan", ...args], args.join(" "),
    );
  }
});

test("agy and Claude Workers recognize permission flags after other options", () => {
  for (const [cli, args] of [
    ["agy", ["--sandbox", "--dangerously-skip-permissions"]],
    ["agy", ["--model=team-model", "--mode", "auto"]],
    ["agy", ["-mode", "auto"]],
    ["agy", ["-mode=auto"]],
    ["agy", ["-sandbox", "-dangerously-skip-permissions"]],
    ["claude", ["--debug", "--dangerously-skip-permissions"]],
    ["claude", ["--add-dir", "project", "reference", "--permission-mode", "acceptEdits"]],
  ]) {
    assert.deepEqual(buildWorkerRoleArgs(cli, { role: "review", args: [...args] }), args, `${cli} ${args.join(" ")}`);
  }
});

test("only a single list of Claude delegation tools is neutral for write access", () => {
  assert.equal(workerWriteCapability("claude", ["--permission-mode=acceptEdits", "--disable-slash-commands"]), "true");
  assert.equal(workerWriteCapability("claude", ["--permission-mode=acceptEdits", "--disable-slash-commands=false"]), "unknown");
  for (const flag of ["--disallowedTools", "--disallowed-tools"]) {
    const args = ["--permission-mode=acceptEdits", "--disable-slash-commands"];
    assert.equal(workerWriteCapability("claude", [...args, flag, "Agent,Workflow"]), "true");
    assert.equal(workerWriteCapability("claude", [...args, flag + "= Agent, Task ,Workflow ", "--", "Write"]), "true");
    assert.equal(workerWriteCapability("claude", ["--permission-mode=plan", flag, "Task"]), "false");
    for (const values of [[], [""], ["Agent,"], ["Agent,,Workflow"], ["Agent,Edit"], ["Write"], ["Bash"],
      ["Agent Workflow"], ["Agent", "Workflow"], ["Agent,Workflow", "Write"]]) {
      assert.equal(workerWriteCapability("claude", [...args, flag, ...values]), "unknown", JSON.stringify(values));
    }
  }
});

test("Codex feature assignments preserve sandbox evidence while unverified overrides stay unknown", () => {
  const flags = ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false"];
  assert.equal(workerWriteCapability("codex", ["-s", "workspace-write", ...flags]), "true");
  assert.equal(workerWriteCapability("codex", ["-s", "read-only", ...flags]), "false");
  assert.equal(workerWriteCapability("codex", ["-s", "workspace-write", "--disable", "multi_agent"]), "unknown");
  assert.equal(workerWriteCapability("agy", ["--mode", "accept-edits", "--settings", "{}"]), "unknown");
});

test("Codex lockout requires both exact feature assignments without ambiguous overrides", () => {
  const codex = ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false"];
  assert.equal(workerSubagentLockout("/tool/bin/CODEX.EXE", codex), "disabled");
  assert.equal(workerSubagentLockout("codex", ["-c", "features.multi_agent=true", ...codex]), "disabled");
  assert.equal(workerSubagentLockout("codex", [
    "-c", " features.multi_agent = false ", "--config=features.multi_agent_v2=false",
    "-c", "plugins.sample.enabled=false", "--", "--enable", "multi_agent",
  ]), "disabled");
  for (const args of [[], codex.slice(0, 2), ["--", ...codex], ["-m", ...codex],
    ["-c", '"features"."multi_agent"=false', ...codex.slice(2)],
    ["-c", "features.multi_agent_v2.enabled=true", ...codex],
    ["-c", "features={multi_agent=true}", ...codex],
    [...codex, "-c", '"features"."multi_agent"=false'], [...codex, "-c", '"features.multi_agent"=false'],
    [...codex, "-c", "features .multi_agent=false"], [...codex, "-c", "features.some_other_flag=false"],
    [...codex, "-c", "features.multi_agent=true"], [...codex, "-c", 'features.multi_agent="false"'],
    [...codex, "-c", "features.multi_agent_v2"], [...codex, "--config"],
    [...codex, "--enable", "multi_agent_v2"], ["--enable=some_other_flag", ...codex],
    [...codex, "-p", "named"], ["--profile=named", ...codex],
    ["--disable", "multi_agent", "--disable", "multi_agent_v2"],
  ]) {
    assert.equal(workerSubagentLockout("codex", args), "unverified", JSON.stringify(args));
  }
});

test("Claude lockout requires both slash command and delegation tool restrictions", () => {
  const slash = "--disable-slash-commands";
  const tools = ["--disallowedTools", "Agent, Task, Workflow"];
  assert.equal(workerSubagentLockout("claude", [slash, ...tools, "--", "Review"]), "disabled");
  assert.equal(workerSubagentLockout("claude", [slash, "--disallowed-tools=Agent,Workflow"]), "disabled");
  for (const args of [[], tools, [slash], [slash, "--disallowedTools", "Agent,Task"], ["--", slash, ...tools],
    [slash + "=false", ...tools], ["--append-system-prompt", slash, ...tools],
    [slash, ...tools, "--disallowed-tools=Task"]]) {
    assert.equal(workerSubagentLockout("claude", args), "unverified", JSON.stringify(args));
  }
  assert.equal(workerSubagentLockout("agy", [slash, ...tools]), "unverified");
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

test("Codex Lead injects TOML MCP defaults for resume and preserves an overridden command", (t) => {
  const { homeDir } = temporaryHome(t);
  const config = loadAgentsConfig({ repoRoot, homeDir });
  const target = join(homeDir, "target");
  const leadBin = '/path with spaces/"quoted"\\segment/herdr-lead';
  const base = { config, agentKey: "codex", targetDir: target, homeDir, env: {}, herdrLeadBin: leadBin };
  assert.deepEqual(resolveLaunchSpec({ ...base, extraArgs: ["resume", "old-id"] }).args, [
    "--no-daemon", ...codexMcpArgs(leadBin), "resume", "old-id",
  ]);

  const configured = ["--config", 'mcp_servers.herdr-lead.command="/mine"'];
  config.agents.codex.args.push(...configured);
  assert.deepEqual(resolveLaunchSpec({ ...base, extraArgs: ["resume", "old-id"] }).args, [
    "--no-daemon", ...configured, ...codexMcpArgs(leadBin, ["command"]), "resume", "old-id",
  ]);
});

test("Codex Lead keeps MCP defaults for prompts, other server names, and literal flags after --", () => {
  const defaults = [...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead")];
  for (const extraArgs of [
    ["explain mcp_servers.herdr-lead"],
    ["-c", 'mcp_servers.herdr-lead-test.command="/other"'],
    ['--config=mcp_servers."herdr-lead-test".command="/other"'],
    ["--model", 'mcp_servers.herdr-lead.command="/other"'],
    ["--", '--config=mcp_servers.herdr-lead={command="/literal"}'],
    ["--", '--config=mcp_servers={herdr-lead-test={command="/literal"}}'],
  ]) {
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs }), [...defaults, ...extraArgs], JSON.stringify(extraArgs));
  }
});

test("Codex Lead fills MCP transport fields around partial overrides", () => {
  const disabled = ["-c", "mcp_servers.herdr-lead.enabled=false"];
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: disabled }), [
    ...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead"), ...disabled,
  ]);

  const timeout = ['--config=mcp_servers.herdr-lead.tool_timeout_sec=900'];
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: timeout }), [
    ...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead", ["tool_timeout_sec"]), ...timeout,
  ]);
  assert.deepEqual(resolveCodexLeadArgs({
    configuredArgs: ["-c", 'mcp_servers."herdr-lead".args=["custom"]'],
    extraArgs: ['-c=mcp_servers."herdr-lead".tool_timeout_sec=900'],
  }), [
    "--no-daemon", "-c", 'mcp_servers.herdr-lead.args=["custom"]', "-s", "workspace-write",
    ...codexMcpArgs("herdr-lead", ["args", "tool_timeout_sec"]), '-c=mcp_servers.herdr-lead.tool_timeout_sec=900',
  ]);
});

test("Codex Lead accepts complete MCP table overrides in bare and quoted form", () => {
  const override = 'mcp_servers.herdr-lead={command="/mine"}';
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: ["--config", override] }), [
    ...defaultCodexLeadArgs, "--config", override,
  ]);
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ['--config=mcp_servers."herdr-lead"={command="/mine"}'] }), [
    "--no-daemon", "--config=" + override, "-s", "workspace-write",
  ]);
});

test("Codex Lead keeps the timeout default for HTTP MCP without adding stdio fields", () => {
  const url = ["-c", 'mcp_servers.herdr-lead.url="https://example.invalid/mcp"'];
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: url }), [
    ...defaultCodexLeadArgs, "-c", "mcp_servers.herdr-lead.tool_timeout_sec=600", ...url,
  ]);
  const timeout = ["--config=mcp_servers.herdr-lead.tool_timeout_sec=900"];
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: url, extraArgs: timeout }), [
    "--no-daemon", ...url, "-s", "workspace-write", ...timeout,
  ]);
});

test("Codex Lead respects a server defined in the parent MCP table", () => {
  const table = 'mcp_servers={herdr-lead={command="alternate"}}';
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["-c", table] }), [
    "--no-daemon", "-c", table, "-s", "workspace-write",
  ]);
  for (const value of [
    '{other={command="other", args=["a,b", "}"]}, "herdr-lead".command="alternate"}',
    '{\n# Service declaration\n"herdr-lead"={command="alternate"}\n}',
  ]) {
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs: ['--config="mcp_servers"=' + value] }), [
      ...defaultCodexLeadArgs, "--config=mcp_servers=" + value,
    ]);
  }
});

test("Codex Lead injects MCP defaults after the last forwarded parent table without moving the sandbox option", () => {
  const resets = [
    '--config=mcp_servers={other={command="other"}}',
    "-c", 'mcp_servers={herdr-lead={command="earlier"}}',
    "-c", 'mcp_servers={herdr-lead-test={command="other"}, other={command="fake}, herdr-lead={literal}"}}',
  ];
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: [...resets, "check status"] }), [
    ...defaultCodexLeadArgs, ...resets, ...codexMcpArgs("herdr-lead"), "check status",
  ]);

  const configuredArgs = ["-c", 'mcp_servers.herdr-lead.command="discarded"'];
  const otherTable = '{herdr-lead-test={command="alternate"}}';
  const timeout = "-c=mcp_servers.herdr-lead.tool_timeout_sec=900";
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs, extraArgs: ['--config="mcp_servers"=' + otherTable, timeout] }), [
    "--no-daemon", ...configuredArgs, "-s", "workspace-write", "--config=mcp_servers=" + otherTable,
    ...codexMcpArgs("herdr-lead", ["tool_timeout_sec"]), timeout,
  ]);
});

test("Codex Lead normalizes each segment of a quoted MCP config path", () => {
  const quoted = ["-c", 'mcp_servers."herdr-lead"."env"."PROBE"="1"'];
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: quoted }), [
    ...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead"), "-c", 'mcp_servers.herdr-lead.env.PROBE="1"',
  ]);
});

test("Codex Lead preserves custom additional directories and variations of the legacy arguments", () => {
  const customDir = ["--add-dir", "/custom/dir"];
  const mcp = codexMcpArgs("herdr-lead");
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["--no-daemon", ...customDir], targetDir: "/custom/dir" }), [
    "--no-daemon", ...customDir, "-s", "workspace-write", ...mcp,
  ]);
  assert.deepEqual(resolveCodexLeadArgs({ extraArgs: customDir }), [...defaultCodexLeadArgs, ...mcp, ...customDir]);
  assert.deepEqual(resolveCodexLeadArgs({
    configuredArgs: ["--no-daemon", "--add-dir", "{target_dir}", "--search"], targetDir: "/custom/dir",
  }), ["--no-daemon", ...customDir, "--search", "-s", "workspace-write", ...mcp]);
});

test("Codex Lead respects explicit sandbox, permission, and profile options in either argument list", () => {
  const mcp = codexMcpArgs("herdr-lead");
  for (const overrides of [
    ["-s", "read-only"], ["-s=read-only"], ["-sread-only"],
    ["--sandbox", "read-only"], ["--sandbox=read-only"],
    ["--approve-for-me"], ["--dangerously-bypass-approvals-and-sandbox"], ["--yolo"],
    ["-p", "custom"], ["--profile", "custom"], ["--profile=custom"],
    ["-c", 'sandbox_mode="read-only"'], ['-c=sandbox_mode="read-only"'],
    ["--config", 'sandbox_mode="read-only"'], ['--config=sandbox_mode="read-only"'],
    ["-c", 'default_permissions="custom"'], ['--config=permissions.custom={filesystem={}}'],
    ['-cpermissions={}'],
  ]) {
    assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["--no-daemon", ...overrides] }), [
      "--no-daemon", ...overrides, ...mcp,
    ], `configured ${JSON.stringify(overrides)}`);
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs: overrides }), [
      "--no-daemon", ...mcp, ...overrides,
    ], `forwarded ${JSON.stringify(overrides)}`);
  }
});

test("Codex Lead defaults to workspace-write for prompts and exec, including literal flags after --", () => {
  const defaults = [...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead")];
  for (const extraArgs of [
    ["--search", "--strict-config"], ["check status"],
    ["--", "-s"], ["--", "--help"], ["--", "resume"],
    ["--model", "review", "check status"], ["-c", 'model="resume"', "check status"],
    ["exec", "please review this"], ["--model=example", "e", "check status"],
    ["exec", "update"], ["e", "update"], ["exec", "-m", "resume", "update"],
    ["exec", "--output-last-message", "review", "please review this"],
  ]) {
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs }), [...defaults, ...extraArgs], JSON.stringify(extraArgs));
  }
  const configuredArgs = ["--no-daemon", "--search", "--strict-config", "--config=features.permissions=true"];
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs }), [
    ...configuredArgs, "-s", "workspace-write", ...codexMcpArgs("herdr-lead"),
  ]);
});

test("Codex Lead injects sandbox and MCP defaults before a configured -- separator", () => {
  const defaults = [...defaultCodexLeadArgs, ...codexMcpArgs("herdr-lead")];
  for (const prompt of ["a prompt", "resume", "--no-daemon", "--sandbox=read-only"]) {
    const configuredArgs = ["--", prompt];
    assert.deepEqual(resolveCodexLeadArgs({ configuredArgs }), [...defaults, ...configuredArgs], prompt);
  }
  const literal = '--config=mcp_servers.herdr-lead={command="/literal"}';
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["--"], extraArgs: [literal] }), [...defaults, "--", literal]);
});

test("Codex Lead leaves sandbox selection to Codex subcommands, help, and version", () => {
  const defaults = ["--no-daemon", ...codexMcpArgs("herdr-lead")];
  const standalone = [
    "fork", "review", "mcp", "login", "logout", "doctor", "features", "completion", "help", "update", "plugin",
    "archive", "unarchive", "delete", "apply", "a", "agents", "sandbox", "debug", "cloud", "app", "app-server",
    "remote-control", "exec-server", "migrate-rollouts", "migrate-nfs-db", "queue", "-h", "--help", "-V", "--version",
  ];
  for (const extraArgs of [["resume", "--last"], ...standalone.map((arg) => [arg])]) {
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs }), [...defaults, ...extraArgs], JSON.stringify(extraArgs));
  }
});

test("Codex Lead recognizes commands across configured, forwarded, and nested arguments", () => {
  const mcp = codexMcpArgs("herdr-lead");
  for (const configuredArgs of [["resume"], ["fork"], ["review"]]) {
    assert.deepEqual(resolveCodexLeadArgs({ configuredArgs }), ["--no-daemon", ...configuredArgs, ...mcp]);
  }
  // Codex 0.171.0 selects resume even after a top-level prompt and supports it as an exec subcommand.
  for (const extraArgs of [
    ["check status", "resume", "--help"], ["check status", "resume", "--last"],
    ["exec", "resume", "--help"], ["exec", "resume", "--last"],
    ["exec", "check status", "resume", "--last"], ["exec", "check status", "fork", "--last"],
    ["e", "check status", "review"],
    ["e", "review"], ["exec", "fork"], ["exec", "help"],
  ]) {
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs }), ["--no-daemon", ...mcp, ...extraArgs], JSON.stringify(extraArgs));
  }
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["exec"], extraArgs: ["resume", "--last"] }), [
    "--no-daemon", "exec", ...mcp, "resume", "--last",
  ]);
});

test("Codex Lead finds a subcommand after options with values", () => {
  const defaults = ["--no-daemon", ...codexMcpArgs("herdr-lead")];
  for (const options of [
    ["-c", 'model="example"'], ["--config", 'model="example"'], ['--config=model="example"'],
    ["-m", "example"], ["--model", "example"], ["-i=example.png"],
    ["-i", "example.png", "--search"], ["--image", "first.png", "second.png", "--strict-config"],
    ["-C", "/example"], ["--cd", "/example"], ["-a", "never"], ["--ask-for-approval", "never"],
    ["--add-dir", "/example"], ["--enable", "example"], ["--disable", "example"],
    ["--remote", "unix://example.sock"], ["--remote-auth-token-env", "EXAMPLE"], ["--local-provider", "ollama"],
  ]) {
    const extraArgs = [...options, "resume", "--last"];
    assert.deepEqual(resolveCodexLeadArgs({ extraArgs }), [...defaults, ...extraArgs], JSON.stringify(extraArgs));
  }
});

test("Codex Lead ends a configured image list before forwarded subcommands", () => {
  const extraArgs = ["resume", "--last"];
  for (const configuredArgs of [["-i", "one.png"], ["--image", "one.png", "two.png"]]) {
    assert.deepEqual(resolveCodexLeadArgs({ configuredArgs, extraArgs }), [
      "--no-daemon", ...configuredArgs, ...codexMcpArgs("herdr-lead"), ...extraArgs,
    ]);
  }
});

test("Codex Lead moves --no-daemon after configured images when the boundary has no injected options", () => {
  const table = 'mcp_servers.herdr-lead={command="alternate"}';
  const configuredArgs = ["--no-daemon", "-c", table, "-i", "one.png"];
  const resume = ["resume", "--last"];
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs, extraArgs: resume }), [
    "-c", table, "-i", "one.png", "--no-daemon", ...resume,
  ]);
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["-c", table, "-i=one.png"], extraArgs: resume }), [
    "--no-daemon", "-c", table, "-i=one.png", ...resume,
  ]);

  const parent = ["-c", 'mcp_servers={herdr-lead-test={command="alternate"}}'];
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["--image", "one.png"], extraArgs: [...resume, ...parent] }), [
    "--image", "one.png", "--no-daemon", ...resume, ...parent, ...codexMcpArgs("herdr-lead"),
  ]);
});

test("Codex Lead uses an existing config option to terminate images inside exec", () => {
  const table = 'mcp_servers.herdr-lead={command="alternate"}';
  const resume = ["check status", "resume", "--last"];
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["exec", "-c", table, "-i", "one.png"], extraArgs: resume }), [
    "--no-daemon", "exec", "-i", "one.png", "-c", table, ...resume,
  ]);
  const option = "--config=" + table;
  assert.deepEqual(resolveCodexLeadArgs({ configuredArgs: ["e", "-i", "one.png"], extraArgs: [...resume, option] }), [
    "--no-daemon", "e", "-i", "one.png", option, ...resume,
  ]);
});
