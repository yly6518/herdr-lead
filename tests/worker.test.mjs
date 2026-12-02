import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTeamConfig, loadWorkersConfig } from "../src/config.mjs";
import { LEAD_ENV_KEYS, readTerminalLabels, resolveHcBin, resolveWorkerSpawnSpec, spawnTeamWorker, spawnWorker } from "../src/worker.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function temporaryHome(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "herdr-lead-worker-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  const configDir = join(homeDir, ".config", "herdr-lead");
  mkdirSync(configDir, { recursive: true });
  return { root, homeDir, configDir };
}

function cliFixture(t) {
  const { root, homeDir, configDir } = temporaryHome(t);
  const cliRoot = join(root, "repo");
  const binDir = join(root, "bin");
  mkdirSync(cliRoot);
  mkdirSync(binDir);
  for (const dir of ["bin", "src"]) cpSync(join(repoRoot, dir), join(cliRoot, dir), { recursive: true });
  copyFileSync(join(repoRoot, "workers.json"), join(cliRoot, "workers.json"));
  copyFileSync(join(repoRoot, "team.json"), join(cliRoot, "team.json"));

  const hcBin = join(binDir, "hc");
  const trace = join(root, "hc-run.json");
  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    PATH: [binDir, dirname(process.execPath)].join(delimiter),
    HC_TRACE: trace,
    TEST_ENV_SECRET: "inherited-canary-private",
  };
  writeFileSync(hcBin, [
    "#!/usr/bin/env node",
    'const fs = require("node:fs");',
    'const argv = process.argv.slice(2);',
    'if (argv[0] === "get") {',
    '  if (process.env.HC_MODE === "named") {',
    '    const last = JSON.parse(fs.readFileSync(process.env.HC_TRACE)).argv;',
    '    if (![last[last.indexOf("--name") + 1], "t-native"].includes(argv[1])) process.exit(41);',
    '    console.log(JSON.stringify({ address: "t-native", state: "live" })); process.exit(0);',
    '  }',
    '  if (JSON.stringify(argv) !== JSON.stringify(["get", "t-lead", "--json"])) process.exit(41);',
    '  if (process.env.HC_MODE === "error") { console.error("terminal not found"); process.exit(3); }',
    '  if (process.env.HC_MODE === "invalid") { console.log("not json"); process.exit(0); }',
    '  if (process.env.HC_MODE === "no-labels") { console.log(JSON.stringify({ labels: {} })); process.exit(0); }',
    '  console.log(JSON.stringify({ labels: { "herdr.space": "auto-space", "herdr.tab": "auto-tab" } }));',
    '} else if (argv[0] === "ls") {',
    '  if (process.env.HC_MODE === "ls-error") { console.error("quota snapshot unavailable"); process.exit(3); }',
    '  console.log(JSON.stringify({ terminals: JSON.parse(process.env.HC_WORKERS || "[]") }));',
    '} else if (argv[0] === "run") {',
    '  const lead = Object.keys(process.env).filter(key => /^HERDR_(ROLE|TARGET_DIR|LEAD_WORKSPACE|LEAD_AGENT)$/.test(key));',
    '  fs.writeFileSync(process.env.HC_TRACE, JSON.stringify({ argv, lead, workdir: process.env.WORKDIR }));',
    '  if (process.env.HC_MODE === "named") process.exit(0);',
    '  if (process.env.HC_MODE === "signal") process.kill(process.pid, "SIGTERM");',
    '  if (argv.includes("--json")) { console.log(JSON.stringify({ address: "t-spawned" })); process.exit(0); }',
    '  process.exit(27);',
    '} else process.exit(40);',
    "",
  ].join("\n"), { mode: 0o755 });

  function run(args, overrides) {
    return spawnSync(process.execPath, [join(cliRoot, "bin", "herdr-lead.mjs"), ...args], {
      cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 5000,
    });
  }
  return { root, homeDir, configDir, hcBin, trace, env, run };
}

test("worker config merges partial tiers and supports null-clearing model and effort", (t) => {
  const { homeDir, configDir } = temporaryHome(t);
  const original = loadWorkersConfig({ repoRoot, homeDir });
  assert.equal(original.defaultTier, "default");
  assert.equal(original.defaultPlacement, "pane");
  assert.deepEqual(Object.keys(original.tiers), ["fast", "default", "deep", "review"]);

  const local = { cmd: "agy", when: "Custom tier", args: [], env: { WORKDIR: "{target_dir}" } };
  writeFileSync(join(configDir, "workers.json"), JSON.stringify({
    defaultTier: "local",
    defaultPlacement: "peek",
    tiers: {
      fast: { effort: null, model: "override", args: ["--quiet"] },
      deep: { model: null },
      local,
    },
  }));
  const merged = loadWorkersConfig({ repoRoot, homeDir });
  assert.equal(merged.defaultTier, "local");
  assert.equal(merged.defaultPlacement, "peek");
  assert.equal(merged.tiers.fast.model, "override");
  assert.equal(merged.tiers.fast.effort, undefined);
  assert.equal(merged.tiers.fast.cmd, original.tiers.fast.cmd);
  assert.deepEqual(merged.tiers.fast.args, ["--quiet"]);
  assert.equal(merged.tiers.deep.model, undefined);
  assert.equal(merged.tiers.deep.effort, "high");
  assert.deepEqual(merged.tiers.local, { ...local, role: "write" });
  assert.equal(merged.tiers.review.role, "review");
  assert.deepEqual(merged.tiers.review, original.tiers.review);
});

test("a new worker tier defaults omitted args to an empty array", (t) => {
  const { homeDir, configDir } = temporaryHome(t);
  const file = join(configDir, "workers.json");
  const local = { cmd: "codex", when: "Custom tier" };
  writeFileSync(file, JSON.stringify({ tiers: { local } }));
  assert.deepEqual(loadWorkersConfig({ repoRoot, homeDir }).tiers.local, { ...local, args: [], role: "write" });

  writeFileSync(file, JSON.stringify({ tiers: { local: { ...local, args: null } } }));
  assert.throws(() => loadWorkersConfig({ repoRoot, homeDir }), /tiers\.local\.args must be an array/);
});

test("worker config rejects invalid defaults and tier fields", (t) => {
  const { root, homeDir, configDir } = temporaryHome(t);
  const file = join(configDir, "workers.json");
  const cases = [
    [{ defaultTier: "missing" }, /defaultTier must name a configured tier/],
    [{ defaultPlacement: "window" }, /defaultPlacement must be pane, tab, or peek/],
    [{ tiers: [] }, /tiers must be an object/],
    [{ tiers: { deep: null } }, /tiers\.deep must be an object/],
    [{ tiers: { deep: { cmd: "" } } }, /tiers\.deep\.cmd must be a nonempty string/],
    [{ tiers: { deep: { when: 1 } } }, /tiers\.deep\.when must be a nonempty string/],
    [{ tiers: { deep: { model: "" } } }, /tiers\.deep\.model must be a nonempty string/],
    [{ tiers: { deep: { effort: "very high" } } }, /tiers\.deep\.effort.*without whitespace/],
    [{ tiers: { deep: { args: ["-s", false] } } }, /tiers\.deep\.args must be an array/],
    [{ tiers: { deep: { role: "admin" } } }, /tiers\.deep\.role must be write or review/],
    [{ tiers: { deep: { role: null } } }, /tiers\.deep\.role must be write or review/],
    [{ tiers: { deep: { env: { BAD: true } } } }, /tiers\.deep\.env must be an object/],
  ];
  for (const [override, error] of cases) {
    writeFileSync(file, JSON.stringify(override));
    assert.throws(() => loadWorkersConfig({ repoRoot, homeDir }), error);
  }

  writeFileSync(join(root, "workers.json"), JSON.stringify({
    defaultTier: "default", defaultPlacement: "pane", tiers: {},
  }));
  assert.throws(() => loadWorkersConfig({ repoRoot: root, homeDir }), /tiers must be a nonempty object/);
});

test("four worker tiers translate to Codex flags with optional launch overrides", () => {
  const config = loadWorkersConfig({ repoRoot, userConfigPath: null });
  const expected = {
    fast: ["gpt-6.2-sol", "low", "write"],
    default: ["gpt-6.2-sol", "max", "write"],
    deep: ["gpt-6.2-astra", "high", "write"],
    review: ["gpt-6.2-astra", "high", "review"],
  };
  const base = { config, spaceId: "sp", tabId: "tb", env: {} };
  for (const [tier, [model, effort, role]] of Object.entries(expected)) {
    const spec = resolveWorkerSpawnSpec({ ...base, tier });
    assert.deepEqual(spec.workerArgs, [
      "--no-daemon", "-m", model, "-c", "model_reasoning_effort=" + JSON.stringify(effort),
      "-s", role === "review" ? "read-only" : "workspace-write", "-a", "never",
    ]);
    assert.equal(spec.labels["herdr.worker_tier"], tier);
    assert.equal(spec.labels["herdr.worker_role"], role);
    assert.equal(spec.labels["herdr.worker_cli"], "codex");
    assert.equal(spec.labels["herdr.worker_model"], model);
    assert.equal(spec.labels["herdr.worker_effort"], effort);
  }
  assert.equal(resolveWorkerSpawnSpec(base).tier, "default");
  const override = resolveWorkerSpawnSpec({
    ...base, tier: "deep", model: "other", effort: "low", extraArgs: ["-m", "last"], task: "Read this",
  });
  assert.deepEqual(override.workerArgs, [
    "--no-daemon", "-m", "other", "-c", 'model_reasoning_effort="low"',
    "-s", "workspace-write", "-a", "never", "-m", "last", "--", "Read this",
  ]);
  assert.equal(override.labels["herdr.worker_model"], "last");
  assert.equal(override.labels["herdr.worker_effort"], "low");
  const cleared = resolveWorkerSpawnSpec({ ...base, model: null, effort: null });
  assert.deepEqual(cleared.workerArgs, ["--no-daemon", "-s", "workspace-write", "-a", "never"]);
  assert.equal(Object.hasOwn(cleared.labels, "herdr.worker_model"), false);
  assert.equal(Object.hasOwn(cleared.labels, "herdr.worker_effort"), false);
});

test("Worker model labels follow CLI overrides and ignore model-looking option values and prompts", () => {
  const cases = [
    {
      cmd: "codex", model: "default-model", args: ["--model", "tier-model"],
      extraArgs: ["--model=forwarded", "-m", "last", "--", "--model=literal"], expected: "last",
    },
    {
      cmd: "claude", args: ["-m", "tier-model"],
      extraArgs: ["--append-system-prompt", "--", "--model", "claude-final", "--", "-m", "literal"],
      expected: "claude-final",
    },
    {
      cmd: "agy", model: "default-model", args: ["--model", "tier-model"],
      extraArgs: ["--model=agy-final", "-p", "--model=print-input"], expected: "agy-final",
    },
    {
      cmd: "agy", model: "default-model", args: ["-i", "--model=interactive-input"],
      extraArgs: ["--", "--model=literal"], expected: "default-model",
    },
    {
      cmd: "agy", model: "default-model", args: [], extraArgs: [], task: "--model=literal", expected: "default-model",
    },
    {
      cmd: "opencode", args: ["-m", "tier-model"], extraArgs: ["--", "--model=literal"], expected: "tier-model",
    },
    { cmd: "opencode", args: [], extraArgs: ["--", "--model=literal"], expected: undefined },
  ];
  for (const { cmd, model, args, extraArgs, expected, task } of cases) {
    const config = {
      defaultTier: "default", defaultPlacement: "peek", tiers: { default: { cmd, model, args } },
    };
    const spec = resolveWorkerSpawnSpec({ config, spaceId: "sp", env: {}, extraArgs, task, hcBin: "fixture-hc" });
    assert.equal(spec.labels["herdr.worker_model"], expected, cmd);
    const hcLabels = spec.hcArgs.filter((arg, index) => (
      index < spec.hcArgs.indexOf("--") && spec.hcArgs[index - 1] === "--label" &&
      arg.startsWith("herdr.worker_model=")
    ));
    assert.deepEqual(hcLabels, expected === undefined ? [] : ["herdr.worker_model=" + expected], cmd);
  }
});

test("worker placement sets the layout, parent policy, and target cwd", (t) => {
  const { homeDir } = temporaryHome(t);
  const config = loadWorkersConfig({ repoRoot, homeDir });
  const base = { config, spaceId: "sp", env: { HERDR_TARGET_DIR: "~/target" }, homeDir };
  const target = join(homeDir, "target");
  const pane = resolveWorkerSpawnSpec({ ...base, tabId: "tb", parentTerminalId: "t-lead", json: true });
  assert.deepEqual(pane.hcArgs, [
    "run", "--bg", "--outlive-parent", "--no-notify", "--json", "--parent", "t-lead", "--cwd", target,
    "--label", "herdr.space=sp", "--label", "herdr.tab=tb",
    "--label", "herdr.worker_tier=default", "--label", "herdr.worker_role=write", "--label", "herdr.worker_cli=codex",
    "--label", "herdr.worker_can_write=true",
    "--label", "herdr.worker_model=gpt-6.2-sol", "--label", "herdr.worker_effort=max",
    "--", "codex", "--no-daemon", "-m", "gpt-6.2-sol", "-c", 'model_reasoning_effort="max"',
    "-s", "workspace-write", "-a", "never",
  ]);
  assert.equal(pane.cwd, target);
  const tab = resolveWorkerSpawnSpec({ ...base, place: "tab", newTabId: "new", cwd: "~/other" });
  assert.equal(tab.labels["herdr.tab"], "new");
  assert.equal(tab.cwd, join(homeDir, "other"));
  const chosen = resolveWorkerSpawnSpec({ ...base, place: "tab", newTabId: "new", tabId: "chosen" });
  assert.equal(chosen.labels["herdr.tab"], "chosen");
  const generated = resolveWorkerSpawnSpec({ ...base, place: "tab" });
  assert.match(generated.labels["herdr.tab"], /^worker-[0-9a-f]{8}$/);
  const peek = resolveWorkerSpawnSpec({ ...base, place: "peek", tabId: "ignored", env: {} });
  assert.equal(peek.cwd, process.cwd());
  assert.equal(Object.hasOwn(peek.labels, "herdr.tab"), false);
  for (const spec of [pane, tab, peek]) {
    assert.ok(spec.hcArgs.includes("--outlive-parent"));
    assert.ok(spec.hcArgs.includes("--no-notify"));
    assert.equal(spec.hcArgs.includes("--no-parent"), false);
    assert.equal(spec.hcArgs.includes("--keep"), false);
  }

  assert.throws(() => resolveWorkerSpawnSpec(base), /pane requires --tab/);
  assert.throws(() => resolveWorkerSpawnSpec({ ...base, spaceId: undefined, place: "peek" }), /peek requires --space/);
  assert.throws(() => resolveWorkerSpawnSpec({ ...base, place: "window" }), /Unknown worker placement/);
  assert.throws(() => resolveWorkerSpawnSpec({ ...base, tier: "missing" }), /Unknown worker tier/);
});

test("Antigravity workers stay idle without a task, preserve prompts, and reject agent options", () => {
  const config = {
    defaultTier: "fast", defaultPlacement: "peek",
    tiers: { fast: { cmd: "/bin/AGY.EXE", model: "standard", effort: "low", args: ["--quiet"] } },
  };
  const base = { config, spaceId: "sp", env: {} };
  const standby = resolveWorkerSpawnSpec(base);
  const configured = ["--model", "standard", "--effort", "low", "--mode", "accept-edits", "--quiet"];
  assert.deepEqual(standby.workerArgs, configured);
  assert.equal(standby.labels["herdr.worker_cli"], "AGY.EXE");
  assert.equal(standby.subagent_lockout, "unverified");
  for (const task of ["--some task", "--agent=other"]) {
    assert.deepEqual(resolveWorkerSpawnSpec({ ...base, task }).workerArgs, [...configured, "-i", task]);
  }
  for (const extraArgs of [["--agent", "other"], ["-agent=other"]]) {
    assert.throws(() => resolveWorkerSpawnSpec({ ...base, extraArgs }), /does not accept --agent/);
  }
  config.tiers.fast.args = ["--agent=other"];
  assert.throws(() => resolveWorkerSpawnSpec(base), /does not accept --agent/);
});

test("Claude first tasks start after an argv delimiter and cannot affect write evidence", () => {
  const flags = ["--disable-slash-commands", "--disallowedTools", "Agent,Workflow"];
  const config = {
    defaultTier: "default", defaultPlacement: "peek", tiers: { default: { cmd: "claude", args: flags } },
  };
  const base = { config, spaceId: "sp", env: {} };
  const args = ["--permission-mode", "acceptEdits", ...flags];
  assert.deepEqual(resolveWorkerSpawnSpec(base).workerArgs, args);
  for (const extraArgs of [[], ["--"], ["--append-system-prompt", "--"]]) {
    const spec = resolveWorkerSpawnSpec({ ...base, extraArgs, task: "Write" });
    const options = extraArgs.length === 1 ? [] : extraArgs;
    assert.deepEqual(spec.workerArgs, [...args, ...options, "--", "Write"]);
    assert.equal(spec.labels["herdr.worker_can_write"], "true");
    assert.equal(spec.subagent_lockout, "disabled");
  }
  const spec = resolveWorkerSpawnSpec({ ...base, task: "--permission-mode=acceptEdits", extraArgs: ["--disallowedTools=Write"] });
  assert.deepEqual(spec.workerArgs.slice(-3), ["--disallowedTools=Write", "--", "--permission-mode=acceptEdits"]);
  assert.equal(spec.labels["herdr.worker_can_write"], "unknown");
  assert.equal(spec.subagent_lockout, "unverified");
});

test("every Codex first task follows an argv delimiter", () => {
  const config = loadWorkersConfig({ repoRoot, userConfigPath: null });
  const base = { config, spaceId: "sp", place: "peek", env: {} };
  const flags = ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false"];
  for (const task of ["cloud-tasks", "review", "resume", "exec", "e", "--literal-task", "Read this", ""]) {
    const spec = resolveWorkerSpawnSpec({ ...base, task, extraArgs: flags });
    assert.deepEqual(spec.workerArgs.slice(-2), ["--", task]);
    assert.equal(spec.labels["herdr.worker_can_write"], "true");
    assert.equal(spec.subagent_lockout, "disabled");
  }
  const delimited = resolveWorkerSpawnSpec({ ...base, task: "review", extraArgs: ["--"] });
  assert.deepEqual(delimited.workerArgs.slice(-2), ["--", "review"]);
  assert.equal(delimited.workerArgs.includes("--", delimited.workerArgs.indexOf("--") + 1), false);
  config.tiers.default.cmd = "/tool/bin/CODEX.EXE";
  const withOptionValue = resolveWorkerSpawnSpec({ ...base, task: "Review the code", extraArgs: ["--model", "--"] });
  assert.deepEqual(withOptionValue.workerArgs.slice(-4), ["--model", "--", "--", "Review the code"]);
  assert.equal(withOptionValue.subagent_lockout, "unverified");
});

test("worker env strips Lead markers after applying tier env without mutating caller env", (t) => {
  const { homeDir } = temporaryHome(t);
  const config = loadWorkersConfig({ repoRoot, homeDir });
  const markers = Object.fromEntries(LEAD_ENV_KEYS.map((key) => [key, "lead"]));
  const env = { ...markers, HC_TERMINAL_ID: "t-lead", HERDR_TARGET_DIR: "~/target" };
  config.tiers.deep.env = { ...markers, WORKDIR: "{target_dir}", PATH: "/worker/path" };
  const spec = resolveWorkerSpawnSpec({ config, homeDir, tier: "deep", place: "peek", spaceId: "sp", env });
  assert.deepEqual(spec.strippedEnv, [
    "HERDR_ROLE", "HERDR_TARGET_DIR", "HERDR_LEAD_WORKSPACE", "HERDR_LEAD_AGENT",
  ]);
  assert.deepEqual(spec.env, { HC_TERMINAL_ID: "t-lead", WORKDIR: join(homeDir, "target"), PATH: "/worker/path" });
  assert.equal(env.HERDR_ROLE, "lead");
});

test("hc label lookup reads JSON and reports missing executable, invalid output, and hc errors", (t) => {
  const f = cliFixture(t);
  const { hcBin, env } = f;
  assert.deepEqual(readTerminalLabels("t-lead", { hcBin, env }), {
    spaceId: "auto-space", tabId: "auto-tab",
  });
  assert.throws(() => readTerminalLabels("t-lead", { hcBin: join(f.root, "missing"), env }), /Cannot read Herdr terminal.*ENOENT/);
  assert.throws(() => readTerminalLabels("t-lead", { hcBin, env: { ...env, HC_MODE: "invalid" } }), /invalid JSON from hc/);
  assert.throws(() => readTerminalLabels("t-lead", { hcBin, env: { ...env, HC_MODE: "error" } }), /terminal not found/);
});

test("CLI workers lists config and PATH status without displaying profile env", (t) => {
  const f = cliFixture(t);
  copyFileSync(f.hcBin, join(dirname(f.hcBin), "codex"));
  writeFileSync(join(f.configDir, "workers.json"), JSON.stringify({
    tiers: { review: { env: { SECRET_TEST: "profile-canary-private" } } },
  }));
  const table = f.run(["workers"]);
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /^Default tier: default\nDefault placement: pane/m);
  assert.match(table.stdout, /fast\s+write\s+codex\s+gpt-6\.2-sol\s+low\s+installed/);
  const result = f.run(["workers", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /canary-private/);
  const config = JSON.parse(result.stdout);
  assert.equal(config.defaultPlacement, "pane");
  assert.equal(config.tiers.review.installed, true);
  assert.equal(config.tiers.review.role, "review");
  assert.match(config.tiers.review.when, /只读代码审查/);
});

test("CLI spawn infers only the needed labels and forwards arbitrary task text in previews", (t) => {
  const f = cliFixture(t);
  const infer = { HC_TERMINAL_ID: "t-lead" };
  const result = f.run(["spawn", "--task", "--first line\nsecond -- line", "--dry-run", "--", "--extra"], {
    ...infer, HERDR_TARGET_DIR: "~/project",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /inherited-canary-private/);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.labels["herdr.space"], "auto-space");
  assert.equal(plan.labels["herdr.tab"], "auto-tab");
  assert.equal(plan.cwd, join(f.homeDir, "project"));
  assert.deepEqual(plan.workerArgs.slice(-3), ["--extra", "--", "--first line\nsecond -- line"]);
  assert.deepEqual(plan.strippedEnv, LEAD_ENV_KEYS);
  assert.equal(Object.hasOwn(plan, "env"), false);

  const tab = f.run(["spawn", "--place", "tab", "--dry-run", "--task", ""], infer);
  assert.equal(tab.status, 0, tab.stderr);
  const tabPlan = JSON.parse(tab.stdout);
  assert.equal(tabPlan.labels["herdr.space"], "auto-space");
  assert.match(tabPlan.labels["herdr.tab"], /^worker-[0-9a-f]{8}$/);
  assert.equal(tabPlan.workerArgs.at(-1), "");

  const explicit = f.run(["spawn", "--space", "sp", "--tab", "tb", "--dry-run"], {
    ...infer, HC_MODE: "error",
  });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).labels["herdr.tab"], "tb");

  const missing = f.run(["spawn", "--dry-run", "--task"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--task requires a value/);
  const noContext = f.run(["spawn", "--dry-run"]);
  assert.equal(noContext.status, 1);
  assert.match(noContext.stderr, /pane requires --space/);
  const noLabels = f.run(["spawn", "--dry-run", "--space", "sp"], { ...infer, HC_MODE: "no-labels" });
  assert.equal(noLabels.status, 1);
  assert.match(noLabels.stderr, /no herdr\.space label/);
});

test("worker spawn forwards argv, sanitized env, and hc exit status", async (t) => {
  const f = cliFixture(t);
  const target = join(f.homeDir, "project");
  writeFileSync(join(f.configDir, "workers.json"), JSON.stringify({
    tiers: { deep: { env: { WORKDIR: "{target_dir}", HERDR_ROLE: "unwanted" } } },
  }));
  const config = loadWorkersConfig({ repoRoot, homeDir: f.homeDir });
  const inherited = { HERDR_TARGET_DIR: target, HERDR_LEAD_AGENT: "agy" };
  const spec = resolveWorkerSpawnSpec({
    teamConfig: loadTeamConfig({ repoRoot, workersConfig: config, targetDir: target }),
    config, tier: "deep", place: "peek", spaceId: "sp", env: { ...f.env, ...inherited },
  });
  assert.deepEqual(await spawnWorker(spec, { hcBin: f.hcBin }), { code: 27, signal: null });
  assert.deepEqual(readJson(f.trace), { argv: spec.hcArgs, lead: [], workdir: target });
  if (process.platform !== "win32") {
    const signaled = { ...spec, env: { ...spec.env, HC_MODE: "signal" } };
    assert.deepEqual(await spawnWorker(signaled), { code: null, signal: "SIGTERM" });
  }

  const result = f.run(["spawn", "--tier", "deep", "--place", "peek", "--space", "sp"], inherited);
  assert.equal(result.status, 27, result.stderr);
  const trace = readJson(f.trace);
  const lookupName = trace.argv[2];
  assert.match(lookupName, /^worker-[a-f0-9]{24}$/);
  assert.deepEqual(trace, {
    argv: ["run", "--name", lookupName, ...spec.hcArgs.slice(1)], lead: [], workdir: target,
  });
});

test("hc discovery falls back to the executable in the user's local bin", (t) => {
  const f = cliFixture(t);
  const opts = { homeDir: f.homeDir, env: { PATH: join(f.root, "missing-on-path") } };
  assert.equal(resolveHcBin(opts), "hc");
  const dir = join(f.homeDir, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  const local = join(dir, "hc");
  copyFileSync(f.hcBin, local);
  assert.equal(resolveHcBin(opts), local);
  assert.equal(resolveHcBin({ ...opts, env: f.env }), f.hcBin);
  assert.equal(resolveHcBin({ ...opts, env: f.env, hcBin: "override-hc" }), "override-hc");
});

test("native background launches can reconcile an unlisted seat without capturing terminal output", async (t) => {
  const f = cliFixture(t);
  const config = loadWorkersConfig({ repoRoot, homeDir: f.homeDir });
  const team = loadTeamConfig({ repoRoot, workersConfig: config, cwd: f.root });
  team.maxWorkers = 1;
  const spec = resolveWorkerSpawnSpec({
    config, teamConfig: team, cwd: f.root, spaceId: "native", place: "peek", homeDir: f.homeDir,
    env: { ...f.env, HC_MODE: "named" },
  });
  assert.deepEqual(await spawnTeamWorker(spec, team), { code: 0, signal: null });
  await assert.rejects(spawnTeamWorker(spec, team), /maxWorkers 1\/1/);
  await assert.rejects(spawnTeamWorker(spec, team), /maxWorkers 1\/1/);
});

test("CLI spawn --json binds an explicit parent and returns the new address", (t) => {
  const f = cliFixture(t);
  const result = f.run(["spawn", "--tier", "review", "--parent", "t-lead", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { address: "t-spawned" });
  const { argv } = readJson(f.trace);
  assert.equal(argv[argv.indexOf("--parent") + 1], "t-lead");
  assert.ok(argv.includes("herdr.worker_role=review"));
  assert.ok(argv.includes("herdr.tab=auto-tab"));
  assert.ok(argv.includes("--json"));
});

test("CLI enforces the Space limit including legacy windows on non-preview launches", (t) => {
  const f = cliFixture(t);
  const occupants = Array.from({ length: 4 }, (_, index) => ({
    address: "t-" + index, state: "live", status: "idle",
    labels: { "herdr.space": "sp", "herdr.worker_tier": "review", "herdr.worker_role": "review" },
  }));
  const args = ["spawn", "--duty", "coder", "--place", "peek", "--space", "sp"];
  const overrides = { HC_WORKERS: JSON.stringify(occupants) };
  const preview = f.run([...args, "--dry-run"], overrides);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).labels["herdr.worker_duty"], "coder");
  const result = f.run(args, overrides);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /maxWorkers 4\/4.*Wait for an idle Worker/);
  const unavailable = f.run(args, { HC_MODE: "ls-error" });
  assert.notEqual(unavailable.status, 0);
  assert.match(unavailable.stderr, /quota snapshot unavailable/);
  assert.throws(() => readJson(f.trace), { code: "ENOENT" });
});
