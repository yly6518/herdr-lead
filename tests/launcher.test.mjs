import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  rmdirSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
  delete env.HC_TERMINAL_ID;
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

test("Lead exports the last effective explicit model and ignores inherited or literal model flags", () => {
  const config = loadAgentsConfig({ repoRoot, userConfigPath: null });
  const env = { HERDR_LEAD_MODEL: "outer-lead" };
  const resolve = (agentKey, extraArgs) => resolveLaunchSpec({
    config, agentKey, extraArgs, env, herdrLeadBin: "herdr-lead",
  });
  config.agents.codex.model = "configured";
  assert.equal(resolve("codex", []).env.HERDR_LEAD_MODEL, "configured");
  assert.equal(resolve("codex", ["--model", "long", "-m", "short", "--model=final", "--", "--model=prompt"])
    .env.HERDR_LEAD_MODEL, "final");
  assert.equal(resolve("codex", ["--model=long", "-m", "short"]).env.HERDR_LEAD_MODEL, "short");
  assert.equal(resolve("codex", ["--model", "selected", "--add-dir", "--model=path"]).env.HERDR_LEAD_MODEL, "selected");
  assert.equal(resolve("agy", ["--model", "agy-model"]).env.HERDR_LEAD_MODEL, "agy-model");
  assert.equal(resolve("hermes", ["--", "--model=prompt"]).env.HERDR_LEAD_MODEL, undefined);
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

function leadLabelFixture(t, hcName = "hc") {
  const { homeDir, root, configDir } = temporaryHome(t);
  const log = join(root, "events.jsonl");
  const hc = join(root, hcName);
  const script = join(root, "fake-hc.cjs");
  const child = join(root, "fake-lead.cjs");
  const state = join(root, "labels.json");
  writeFileSync(log, "");
  writeFileSync(state, "{}");
  writeFileSync(hc, '#!/bin/sh\nexec "$LABEL_NODE" "$LABEL_SCRIPT" "$@"\n', { mode: 0o755 });
  writeFileSync(script, String.raw`
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { LABEL_LOG, LABEL_STATE, HC_TEST_BEHAVIOR, HC_TEST_GET, HC_TEST_SIGNAL_PHASE, HC_TEST_SIGNAL } = process.env;
const record = (entry) => appendFileSync(LABEL_LOG, JSON.stringify(entry) + "\n");
function signalLauncher(finish) {
  process.kill(process.ppid, HC_TEST_SIGNAL);
  setTimeout(finish, 125);
}
const args = process.argv.slice(2);
record(args);
if (process.env.HC_TEST_TRACE_AGENT && args[0] === "get") {
  record(["lookup", process.env.HERDR_LEAD_AGENT]);
}
const labels = JSON.parse(readFileSync(LABEL_STATE));
if (args[0] === "get") {
  const reads = readFileSync(LABEL_LOG, "utf8").trim().split("\n")
    .map(JSON.parse).filter((entry) => entry[0] === "get").length;
  if ((HC_TEST_GET === "fail-initial" && reads === 1) ||
      (HC_TEST_GET === "fail-once" && reads === 2) || (HC_TEST_GET === "fail-after-set" && reads > 1)) {
    process.exitCode = 27;
  } else if (HC_TEST_GET === "invalid-initial" && reads === 1) {
    console.log("not JSON");
  } else if (HC_TEST_GET === "missing-initial" && reads === 1) {
    console.log(JSON.stringify({ address: args[1] }));
  } else if (HC_TEST_SIGNAL_PHASE === "lookup" && reads === 1) {
    signalLauncher(() => console.log(JSON.stringify({ labels })));
  } else console.log(JSON.stringify({ labels }));
} else if (HC_TEST_BEHAVIOR === "fail") {
  process.exitCode = 19;
} else {
  for (const value of args.slice(2)) {
    const separator = value.indexOf("=");
    const key = value.slice(0, separator);
    if (value.slice(separator + 1)) labels[key] = value.slice(separator + 1);
    else delete labels[key];
  }
  const commit = () => writeFileSync(LABEL_STATE, JSON.stringify(labels));
  if (process.env.HC_TEST_CLEAR_GATE && args.includes("herdr.role=")) {
    record(["clear waiting"]);
    const timer = setInterval(() => {
      if (!existsSync(process.env.HC_TEST_CLEAR_GATE)) return;
      clearInterval(timer);
      commit();
      record(["clear committed"]);
    }, 10);
  } else if (HC_TEST_SIGNAL_PHASE === "cleanup" && args.includes("herdr.role=")) {
    signalLauncher(commit);
  } else {
    commit();
    if (HC_TEST_SIGNAL_PHASE === "set" && args.includes("herdr.role=lead")) {
      signalLauncher(() => record(["set finished"]));
    }
  }
}
if (args[0] === "label" && HC_TEST_BEHAVIOR === "hang") {
  process.on("SIGTERM", () => {});
  setTimeout(() => record(["hc exceeded its deadline"]), 4500);
}
`);
  const cmd = join(root, "Codex.CMD");
  writeFileSync(cmd, '#!/bin/sh\nexec "$LABEL_NODE" "$LABEL_CHILD" "$@"\n', { mode: 0o755 });
  writeFileSync(child, String.raw`
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
const { HERDR_LEAD_MODEL, LABEL_LOG, LABEL_STATE, HC_TEST_CHILD_LABELS, HC_TEST_CHILD_STATUS } = process.env;
const event = HERDR_LEAD_MODEL ? ["child", HERDR_LEAD_MODEL] : ["child"];
appendFileSync(LABEL_LOG, JSON.stringify(event) + "\n");
if (process.env.HC_TEST_SIGNAL_PHASE === "child") {
  const signal = process.env.HC_TEST_SIGNAL;
  process.on(signal, () => {
    appendFileSync(LABEL_LOG, JSON.stringify(["forwarded", signal]) + "\n");
    process.exit(31);
  });
  process.kill(process.ppid, signal);
  setTimeout(() => process.exit(91), 1000);
}
if (HC_TEST_CHILD_LABELS) writeFileSync(LABEL_STATE, HC_TEST_CHILD_LABELS);
if (process.env.HC_TEST_CHILD_GATE) {
  const deadline = setTimeout(() => process.exit(98), 5000);
  const timer = setInterval(() => {
    if (!existsSync(process.env.HC_TEST_CHILD_GATE)) return;
    clearTimeout(deadline);
    clearInterval(timer);
  }, 10);
}
if (HC_TEST_CHILD_STATUS === "signal") process.kill(process.pid, "SIGTERM");
else if (HC_TEST_CHILD_STATUS) process.exitCode = Number(HC_TEST_CHILD_STATUS);
`);
  const target = join(root, "target with spaces = literal");
  const spec = {
    cmd, args: [], cwd: root,
    env: {
      HOME: homeDir, PATH: root, LABEL_LOG: log, LABEL_STATE: state,
      LABEL_NODE: process.execPath, LABEL_SCRIPT: script, LABEL_CHILD: child,
      HC_TERMINAL_ID: "terminal-17", HERDR_LEAD_AGENT: "lead-custom", HERDR_TARGET_DIR: target,
    },
  };
  return {
    spec, hc, state, lockDir: join(configDir, ".terminal-locks"),
    launch: (launchSpec = spec, options) => launchLead(launchSpec, { ...options, homeDir }),
    labels: () => JSON.parse(readFileSync(state)),
    events: () => readFileSync(log, "utf8").split("\n").slice(0, -1).map(JSON.parse),
    get: ["get", "terminal-17", "--json"],
    set: (session, model = "") => ["label", "terminal-17", "herdr.role=lead", "herdr.lead_agent=lead-custom",
      "herdr.lead_cli=codex", "herdr.lead_target=" + target, "herdr.lead_model=" + model, "herdr.lead_session=" + session],
    clear: ["label", "terminal-17", "herdr.role=", "herdr.lead_agent=", "herdr.lead_cli=", "herdr.lead_target=",
      "herdr.lead_model=", "herdr.lead_session="],
  };
}

function leadSession(event) {
  const session = event?.find((arg) => arg.startsWith("herdr.lead_session="))?.slice("herdr.lead_session=".length);
  assert.equal(session?.split(":")[0], String(process.pid));
  assert.match(session, /^\d+:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return session;
}

test("Lead labels its terminal before launch and clears the labels after exit", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t);
  assert.deepEqual(await f.launch(), { code: 0, signal: null });
  const events = f.events();
  assert.deepEqual(events, [f.get, f.set(leadSession(events[1])), ["child"], f.get, f.clear]);
  assert.deepEqual(f.labels(), {});
  assert.deepEqual(readdirSync(f.lockDir), []);
});

test("Lead skips terminal labels without a nonempty string terminal ID", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t);
  for (const id of [undefined, "", 17]) {
    assert.deepEqual(await f.launch({
      ...f.spec, env: { ...f.spec.env, HC_TERMINAL_ID: id },
    }), { code: 0, signal: null });
  }
  assert.deepEqual(f.events(), [["child"], ["child"], ["child"]]);
});

test("Lead clears terminal labels after a signal and after a launch error", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t, "custom-hc");
  const options = { hcCmd: f.hc };
  assert.deepEqual(await f.launch({
    ...f.spec, env: { ...f.spec.env, HC_TEST_CHILD_STATUS: "signal" },
  }, options), {
    code: null, signal: "SIGTERM",
  });
  await assert.rejects(f.launch({ ...f.spec, cwd: join(f.spec.cwd, "missing") }, options), /Cannot launch/);
  const events = f.events();
  const first = leadSession(events[1]);
  const second = leadSession(events[6]);
  assert.notEqual(first, second);
  assert.deepEqual(events, [f.get, f.set(first), ["child"], f.get, f.clear, f.get, f.set(second), f.get, f.clear]);
});

test("Lead keeps the child exit status when hc fails or is missing", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t, "failing-hc");
  const spec = {
    ...f.spec, env: { ...f.spec.env, HC_TEST_BEHAVIOR: "fail", HC_TEST_CHILD_STATUS: "23" },
  };
  assert.deepEqual(await f.launch(spec, { hcCmd: f.hc }), { code: 23, signal: null });
  assert.deepEqual(await f.launch(spec), { code: 23, signal: null });
  const events = f.events();
  assert.deepEqual(events, [f.get, f.set(leadSession(events[1])), ["child"], f.get, ["child"]]);
});

test("Lead bounds both terminal label attempts when hc hangs", {
  skip: process.platform === "win32", timeout: 12000,
}, async (t) => {
  const f = leadLabelFixture(t);
  assert.deepEqual(await f.launch({
    ...f.spec, env: { ...f.spec.env, HC_TEST_BEHAVIOR: "hang" },
  }), { code: 0, signal: null });
  const events = f.events();
  assert.deepEqual(events, [f.get, f.set(leadSession(events[1])), ["child"], f.get, f.clear]);
  assert.deepEqual(f.labels(), {});
});

test("Lead publishes the explicit model and restores an outer Lead session", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t);
  const outer = {
    "herdr.role": "lead", "herdr.lead_agent": "outer-agent", "herdr.lead_cli": "claude",
    "herdr.lead_target": "/outer project", "herdr.lead_model": "outer-model",
    "herdr.lead_session": process.pid + ":outer-session", "herdr.space": "space-1",
  };
  writeFileSync(f.state, JSON.stringify(outer));
  assert.deepEqual(await f.launch({ ...f.spec, args: ["-m", "first", "--model=inner-model"] }), {
    code: 0, signal: null,
  });
  const restore = Object.entries(outer).filter(([key]) => key !== "herdr.space").map(([key, value]) => key + "=" + value);
  const events = f.events();
  assert.deepEqual(events, [f.get, f.set(leadSession(events[1]), "inner-model"), ["child", "inner-model"],
    f.get, ["label", "terminal-17", ...restore]]);
  assert.deepEqual(f.labels(), outer);
});

test("Lead clears an outer snapshot whose session PID is dead or invalid", {
  skip: process.platform === "win32",
}, async (t) => {
  const inactive = spawnSync(process.execPath, ["-e", ""], { timeout: 5000 });
  assert.equal(inactive.status, 0, inactive.stderr?.toString());
  assert.throws(() => process.kill(inactive.pid, 0), { code: "ESRCH" });
  for (const [name, session] of [
    ["exited", inactive.pid + ":outer-session"], ["legacy", "outer-session"], ["invalid PID", "0:outer-session"],
  ]) {
    await t.test(name, async (subtest) => {
      const f = leadLabelFixture(subtest);
      writeFileSync(f.state, JSON.stringify({
        "herdr.role": "lead", "herdr.lead_session": session,
        "herdr.lead_agent": "outer-agent", "herdr.space": "space-1",
      }));
      assert.deepEqual(await f.launch(), { code: 0, signal: null });
      assert.deepEqual(f.labels(), { "herdr.space": "space-1" });
      const events = f.events();
      assert.deepEqual(events, [f.get, f.set(leadSession(events[1])), ["child"], f.get, f.clear]);
    });
  }
});

test("Lead leaves terminal labels alone after another session takes ownership", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t);
  const newer = { "herdr.role": "lead", "herdr.lead_session": "newer", "herdr.lead_target": "/other" };
  const env = { ...f.spec.env, HC_TEST_CHILD_LABELS: JSON.stringify(newer) };
  assert.deepEqual(await f.launch({ ...f.spec, env }), { code: 0, signal: null });
  const events = f.events();
  assert.deepEqual(events, [f.get, f.set(leadSession(events[1])), ["child"], f.get]);
  assert.deepEqual(f.labels(), newer);
});

async function untilLeadEvent(f, match, timeout = 2500) {
  const deadline = performance.now() + timeout;
  do {
    if (f.events().some(match)) return true;
    await delay(15);
  } while (performance.now() < deadline);
  return false;
}

function launchLeadProcess(t, spec, timeout = 10000) {
  const launcher = new URL("../src/launcher.mjs", import.meta.url).href;
  const script = `
import { appendFileSync } from "node:fs";
import { launchLead } from ${JSON.stringify(launcher)};
const spec = JSON.parse(process.argv[1]);
appendFileSync(spec.env.LABEL_LOG, JSON.stringify(["launcher", spec.env.HERDR_LEAD_AGENT]) + "\\n");
const { code, signal } = await launchLead(spec);
if (signal) process.kill(process.pid, signal);
else process.exitCode = code;
`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(spec)], {
    cwd: spec.cwd, env: spec.env, stdio: "ignore", timeout,
  });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return { pid: child.pid, exited };
}

async function assertLeadLabelSerialization(t, separateTmpDirs = false) {
  const f = leadLabelFixture(t);
  const clearGate = join(f.spec.cwd, "finish-old-cleanup");
  const childGate = join(f.spec.cwd, "finish-new-child");
  const env = { ...f.spec.env, TMPDIR: f.spec.cwd, HC_TEST_TRACE_AGENT: "1" };
  const newerTmpDir = separateTmpDirs ? mkdtempSync(join(f.spec.cwd, "new-tmp-")) : env.TMPDIR;
  const previous = launchLeadProcess(t, {
    ...f.spec, env: { ...env, HERDR_LEAD_AGENT: "previous", HC_TEST_CLEAR_GATE: clearGate },
  });
  assert.ok(await untilLeadEvent(f, ([event]) => event === "clear waiting"));

  const newer = launchLeadProcess(t, {
    ...f.spec,
    env: {
      ...env, TMPDIR: newerTmpDir, HERDR_LEAD_AGENT: "newer",
      HERDR_LEAD_MODEL: "new-model", HC_TEST_CHILD_GATE: childGate,
    },
  });
  assert.ok(await untilLeadEvent(f, ([event, agent]) => event === "launcher" && agent === "newer"));
  const overtook = await untilLeadEvent(f, ([event, agent]) => event === "lookup" && agent === "newer", 650);
  if (overtook) await untilLeadEvent(f, ([event, model]) => event === "child" && model === "new-model");
  writeFileSync(clearGate, "");
  assert.deepEqual(await previous.exited, [0, null]);
  assert.ok(await untilLeadEvent(f, ([event, model]) => event === "child" && model === "new-model"));
  assert.equal(overtook, false, "the new process read labels before the earlier cleanup committed");
  const events = f.events();
  assert.ok(events.findIndex(([event]) => event === "clear committed") <
    events.findIndex(([event, agent]) => event === "lookup" && agent === "newer"));
  assert.match(f.labels()["herdr.lead_session"], new RegExp("^" + newer.pid + ":"));
  assert.equal(f.labels()["herdr.lead_agent"], "newer");

  writeFileSync(childGate, "");
  assert.deepEqual(await newer.exited, [0, null]);
  assert.deepEqual(f.labels(), {});
}

test("Lead serializes cleanup and a new claim by another process on the same terminal", {
  skip: process.platform === "win32", timeout: 12000,
}, (t) => assertLeadLabelSerialization(t));

test("Lead serializes terminal label writes across different TMPDIR values", {
  skip: process.platform === "win32", timeout: 12000,
}, (t) => assertLeadLabelSerialization(t, true));

test("Lead bounds label lock contention and recovers an expired dead owner", {
  skip: process.platform === "win32", timeout: 12000,
}, async (t) => {
  const f = leadLabelFixture(t);
  const { lockDir: root } = f;
  const env = f.spec.env;
  const clearGate = join(f.spec.cwd, "finish-initial-cleanup");
  const initial = launchLeadProcess(t, { ...f.spec, env: { ...env, HC_TEST_CLEAR_GATE: clearGate } });
  assert.ok(await untilLeadEvent(f, ([event]) => event === "clear waiting"));
  const [name] = readdirSync(root);
  const lock = join(root, name);
  writeFileSync(clearGate, "");
  assert.deepEqual(await initial.exited, [0, null]);
  assert.deepEqual(readdirSync(root), []);

  const expired = new Date(Date.now() - 60_000);
  const owner = join(lock, process.pid + "-" + randomUUID());
  mkdirSync(owner, { recursive: true });
  utimesSync(owner, expired, expired);
  const before = f.events().length;
  const blocked = launchLeadProcess(t, { ...f.spec, env }, 4000);
  assert.deepEqual(await blocked.exited, [0, null]);
  assert.deepEqual(f.events().slice(before), [["launcher", "lead-custom"], ["child"]]);
  assert.ok(existsSync(owner));
  rmdirSync(owner);

  assert.throws(() => process.kill(initial.pid, 0), { code: "ESRCH" });
  const abandoned = join(lock, initial.pid + "-" + randomUUID());
  mkdirSync(abandoned);
  utimesSync(abandoned, expired, expired);
  const recovered = launchLeadProcess(t, { ...f.spec, env });
  assert.deepEqual(await recovered.exited, [0, null]);
  const labels = f.events().slice(before + 2);
  assert.deepEqual(labels[1], f.get);
  assert.deepEqual(labels.at(-1), f.clear);
  assert.deepEqual(readdirSync(root), []);
});

test("Lead launches without writing labels when its lock directory is unavailable", {
  skip: process.platform === "win32",
}, async (t) => {
  const f = leadLabelFixture(t);
  const outer = { "herdr.role": "lead", "herdr.lead_session": process.pid + ":outer" };
  writeFileSync(f.state, JSON.stringify(outer));
  writeFileSync(f.lockDir, "");
  const lead = launchLeadProcess(t, f.spec);
  assert.deepEqual(await lead.exited, [0, null]);
  assert.deepEqual(f.events(), [["launcher", "lead-custom"], ["child"]]);
  assert.deepEqual(f.labels(), outer);
});

test("Lead skips all label writes if the initial terminal labels are unreadable", {
  skip: process.platform === "win32",
}, async (t) => {
  for (const mode of ["fail-initial", "invalid-initial", "missing-initial"]) {
    await t.test(mode, async (subtest) => {
      const f = leadLabelFixture(subtest);
      const outer = {
        "herdr.role": "lead", "herdr.lead_session": process.pid + ":outer",
        "herdr.lead_model": "outer-model", "herdr.space": "space-1",
      };
      writeFileSync(f.state, JSON.stringify(outer));
      const env = { ...f.spec.env, HC_TEST_GET: mode };
      assert.deepEqual(await f.launch({ ...f.spec, env }), { code: 0, signal: null });
      assert.deepEqual(f.events(), [f.get, ["child"]]);
      assert.deepEqual(f.labels(), outer);
    });
  }
});

test("Lead retries failed ownership reads and preserves labels if ownership is still unknown", {
  skip: process.platform === "win32",
}, async (t) => {
  for (const mode of ["fail-once", "fail-after-set"]) {
    await t.test(mode, async (subtest) => {
      const f = leadLabelFixture(subtest);
      const env = { ...f.spec.env, HC_TEST_GET: mode };
      assert.deepEqual(await f.launch({ ...f.spec, env }), { code: 0, signal: null });
      const events = f.events();
      const session = leadSession(events[1]);
      const restored = mode === "fail-once";
      assert.deepEqual(events, [f.get, f.set(session), ["child"], f.get, f.get, ...(restored ? [f.clear] : [])]);
      assert.equal(f.labels()["herdr.lead_session"], restored ? undefined : session);
    });
  }
});

test("Lead handles signals during terminal lookup, setting, child execution and cleanup", {
  skip: process.platform === "win32",
}, async (t) => {
  const phases = { lookup: "SIGHUP", set: "SIGTERM", child: "SIGTERM", cleanup: "SIGINT" };
  for (const [phase, signal] of Object.entries(phases)) {
    await t.test(phase, (subtest) => {
      const f = leadLabelFixture(subtest);
      const { fixture, cwd, configDir, homeDir } = cliFixture(subtest);
      mkdirSync(join(fixture, "workspace"));
      writeFileSync(join(configDir, "agents.json"), JSON.stringify({ agents: { agy: { cmd: f.spec.cmd } } }));
      const env = {
        ...f.spec.env, HOME: homeDir, USERPROFILE: homeDir, HC_TEST_SIGNAL_PHASE: phase, HC_TEST_SIGNAL: signal,
      };
      const result = spawnSync(process.execPath, [join(fixture, "bin", "herdr-lead.mjs"), "agy"], {
        cwd, env, encoding: "utf8", timeout: 10000,
      });
      assert.ifError(result.error);
      const events = f.events();
      if (phase === "child") {
        assert.equal(result.status, 31, result.stderr);
        assert.deepEqual(events.find((event) => event[0] === "forwarded"), ["forwarded", signal]);
      } else {
        assert.equal(result.signal, signal, result.stderr);
      }
      assert.deepEqual(f.labels(), {});
      const shouldSpawn = phase === "child" || phase === "cleanup";
      assert.equal(events.some(([event]) => event === "child"), shouldSpawn);
      if (phase === "lookup") assert.deepEqual(events, [f.get]);
      else assert.deepEqual(events.at(-1), f.clear);
      if (phase === "set") assert.ok(events.some(([event]) => event === "set finished"));
    });
  }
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
