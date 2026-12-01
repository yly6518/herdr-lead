import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sendToWorker } from "../src/worker.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const cli = join(repo, "bin", "herdr-lead.mjs");
const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const toolNames = [
  "herdr_get_lead_context", "herdr_list_workers", "herdr_spawn_worker", "herdr_wait_workers",
  "herdr_read_worker", "herdr_send_worker", "herdr_interrupt_worker",
];

function terminal(address, space, role, state = "idle", cmd = "codex") {
  const labels = { "herdr.space": space, "herdr.tab": "tab1" };
  if (role) {
    labels["herdr.worker_role"] = role;
    labels["herdr.worker_tier"] = role === "review" ? "review" : "default";
  }
  return { address, state: "live", labels, foreground: { argv: [cmd] }, status: { state }, turn: 3,
    argv: [cmd, "-s", role === "write" ? "workspace-write" : "read-only"] };
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "herdr-lead-mcp-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const work = join(root, "work with spaces");
  for (const dir of [home, bin, work]) mkdirSync(dir);
  const database = join(root, "terminals.json");
  const trace = join(root, "trace.jsonl");
  const initial = {
    "t-lead": terminal("t-lead", "sp1"),
    "t-other-lead": terminal("t-other-lead", "sp2"),
    "t-write": terminal("t-write", "sp1", "write"),
    "t-done": terminal("t-done", "sp1", "write", "done"),
    "t-review": terminal("t-review", "sp1", "review"),
    "t-shell": terminal("t-shell", "sp1", "write", "idle", "/bin/zsh"),
    "t-blocked": terminal("t-blocked", "sp1", "write", "blocked"),
    "t-foreign": terminal("t-foreign", "sp2", "write"),
    "remote/t-shadow": terminal("remote/t-shadow", "sp1", "write"),
  };
  delete initial["t-shell"].labels["herdr.worker_tier"];
  writeFileSync(database, JSON.stringify(initial));
  const env = {
    HOME: home, USERPROFILE: home, PATH: [bin, dirname(process.execPath)].join(delimiter),
    HC_TERMINAL_ID: "t-lead", HERDR_TARGET_DIR: work, HC_DB: database, HC_TRACE: trace,
    HERDR_ROLE: "lead", HERDR_LEAD_WORKSPACE: "lead-only", TEST_SECRET: "never-print-me",
  };
  writeFileSync(join(bin, "hc"), String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const [command, address] = args;
const db = JSON.parse(fs.readFileSync(process.env.HC_DB, "utf8"));
fs.appendFileSync(process.env.HC_TRACE, JSON.stringify(args) + "\n");
function emit(value) { console.log(JSON.stringify(value)); }
function save() { fs.writeFileSync(process.env.HC_DB, JSON.stringify(db)); }
function missing() {
  console.error(JSON.stringify({ error: { kind: "not_found", message: "terminal not found" } }));
  process.exit(3);
}
function waitResult(id) {
  return { terminal: id, ended: true, reason: "status", status: "done", turn: 4, children: [] };
}

switch (command) {
  case "get":
    if (address === "t-new" && process.env.HC_GET_ERROR && fs.existsSync(process.env.HC_GET_ERROR)) {
      console.error("temporary lookup failure");
      process.exit(2);
    }
    if (!db[address]) missing();
    emit(db[address]);
    break;
  case "ls": {
    const listed = Object.values(db).filter(({ address }) => !(process.env.HC_LAG_LIST && address === "t-new"));
    emit({ terminals: listed.map(({ address, state, status, turn }) => ({
      address, state, status: status.state, turn,
    })) });
    break;
  }
  case "run": {
    if (!args.includes("--json")) process.exit(42);
    if (process.env.HC_FAIL_ONCE && fs.existsSync(process.env.HC_FAIL_ONCE)) {
      fs.unlinkSync(process.env.HC_FAIL_ONCE);
      console.error("simulated launch failure");
      process.exit(27);
    }
    const split = args.indexOf("--");
    const labels = Object.fromEntries(args.slice(0, split).flatMap((value, i) => {
      if (value !== "--label") return [];
      const label = args[i + 1];
      const pivot = label.indexOf("=");
      return [[label.slice(0, pivot), label.slice(pivot + 1)]];
    }));
    const parent = args[args.indexOf("--parent") + 1];
    const cwd = args[args.indexOf("--cwd") + 1];
    if (process.env.HERDR_ROLE || process.env.HERDR_LEAD_WORKSPACE || process.env.HERDR_TARGET_DIR) process.exit(43);
    db["t-new"] = { address: "t-new", argv: args.slice(split + 1), state: "live", labels, parent, cwd,
      status: { state: "idle" }, turn: 1 };
    save();
    console.error("fake hc diagnostic belongs to stderr");
    emit(db["t-new"]);
    break;
  }
  case "wait":
    if (address === "--children") {
      const result = {
        ...waitResult(args.at(-1)), reason: "children", from: "t-foreign",
        children: ["t-write", "t-foreign", "remote/t-shadow"].map(waitResult),
      };
      setTimeout(() => emit(result), 180);
    } else {
      if (!db[address]) missing();
      emit(waitResult(address));
    }
    break;
  case "read":
    if (!db[address]) missing();
    emit({ text: db[address].output ?? "Worker result\n第二行", complete: true, how: "history" });
    break;
  case "send": {
    const [target, text] = args.slice(args.indexOf("--") + 1);
    if (!db[target]) missing();
    if (args.includes("--force")) process.exit(44);
    if (args.includes("--if") && db[target].status.state !== "idle") process.exit(45);
    db[target].status.state = "working";
    save();
    emit({ started: true, turn: 4, status: "working", task: text });
    break;
  }
  case "interrupt":
    if (!db[address]) missing();
    emit({ terminal: address, interrupted: true });
    break;
  default:
    process.exit(46);
}
`, { mode: 0o755 });

  t.after(() => rmSync(root, { recursive: true, force: true }));

  function server(overrides, ...args) {
    const child = spawn(process.execPath, [cli, "mcp", ...args], {
      cwd: root, env: { ...env, ...overrides }, stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    let sequence = 0;
    t.after(async () => {
      const watchdog = setTimeout(() => child.kill(), 2_000);
      watchdog.unref();
      child.stdin.end();
      try {
        const [code] = await closed;
        assert.equal(code, 0, stderr);
      } finally {
        clearTimeout(watchdog);
      }
    });
    const raw = (value) => child.stdin.write(value);
    const send = (method, params) => {
      const id = ++sequence;
      raw(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      return id;
    };
    const read = async () => {
      const reply = await lines.next();
      assert.equal(reply.done, false, stderr || "MCP exited before replying");
      const parsed = JSON.parse(reply.value);
      assert.equal(parsed.jsonrpc, "2.0");
      return parsed;
    };
    const request = async (method, params) => {
      const id = send(method, params);
      const reply = await read();
      assert.equal(reply.id, id);
      return reply;
    };
    const call = async (name, args = {}) => (await request("tools/call", { name, arguments: args })).result;
    return { raw, send, read, request, call };
  }

  const command = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env, encoding: "utf8", timeout: 5_000,
  });
  const log = () => existsSync(trace)
    ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { server, home, work, log, command, database, env };
}

function value(result) {
  assert.notEqual(result.isError, true, result.content[0].text);
  assert.equal(result.content[0].type, "text");
  return JSON.parse(result.content[0].text);
}

function assertToolError(result, pattern) {
  assert.equal(result.isError, true);
  assert.equal(result.content[0].type, "text");
  assert.match(result.content[0].text, pattern);
}

function editWorkers(f, change) {
  const db = JSON.parse(readFileSync(f.database, "utf8"));
  change(db);
  writeFileSync(f.database, JSON.stringify(db));
}

function projectRoster(dir, change) {
  const team = JSON.parse(readFileSync(join(repo, "team.json"), "utf8"));
  change(team);
  mkdirSync(join(dir, ".herdr"), { recursive: true });
  writeFileSync(join(dir, ".herdr", "team.json"), JSON.stringify(team));
}

function registerSkills(f, skills) {
  const configDir = join(f.home, ".config", "herdr-lead");
  const metadata = Object.fromEntries(Object.entries(skills).map(([id, { content, ...entry }]) => {
    const dir = join(configDir, "skills", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), content);
    return [id, entry];
  }));
  writeFileSync(join(configDir, "skills.json"), JSON.stringify({ version: 1, skills: metadata }));
  return metadata;
}

test("MCP stdio handles fragmented and batched lines, initialization, tools, and RPC errors", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const server = f.server();
  server.raw('{"jsonrpc":"2.0","id":"init","method":"init');
  await delay(20);
  server.raw('ialize","params":{"protocolVersion":"2025-03-26"}}\n' +
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n' +
    '{"jsonrpc":"2.0","id":"ping","method":"ping"}\n');
  assert.deepEqual(await server.read(), {
    jsonrpc: "2.0", id: "init",
    result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "herdr-lead", version } },
  });
  assert.deepEqual(await server.read(), { jsonrpc: "2.0", id: "ping", result: {} });
  const tools = (await server.request("tools/list")).result.tools;
  assert.deepEqual(tools.map(({ name }) => name), toolNames);
  const sendSchema = tools.find(({ name }) => name === "herdr_send_worker").inputSchema;
  assert.deepEqual(sendSchema.required, ["terminal", "task"]);
  assert.deepEqual(sendSchema.properties.cwd, { type: "string", minLength: 1 });
  for (const name of ["herdr_spawn_worker", "herdr_send_worker"]) {
    const { inputSchema } = tools.find((tool) => tool.name === name);
    assert.deepEqual(inputSchema.properties.skill, { type: "string", minLength: 1 });
    assert.equal(inputSchema.required.includes("skill"), false);
  }
  assert.equal((await server.request("initialize")).result.protocolVersion, "2024-11-05");
  server.raw("not valid JSON\n");
  assert.equal((await server.read()).error.code, -32700);
  assert.equal((await server.request("unknown/method")).error.code, -32601);
  assertToolError(await server.call("not_a_tool"), /Unknown tool/);
  assertToolError(await server.call("herdr_read_worker"), /Missing tool argument terminal/);
  assertToolError(await server.call("herdr_spawn_worker", null), /Tool arguments must be an object/);
  assertToolError(await server.call("herdr_spawn_worker", { task: "a task", skill: " " }), /skill must be a valid string/);
  assertToolError(await server.call("herdr_send_worker", { terminal: "t-write", task: "a task", skill: "" }), /skill must be a valid string/);
  assertToolError(await server.call("herdr_wait_workers", { timeout: 0.5 }), /nonnegative integer/);
  assert.deepEqual((await server.request("ping")).result, {});
  assert.deepEqual(f.log(), []);
});

test("MCP advertises skill metadata and dispatches a write skill through MCP and CLI", async (t) => {
  const f = fixture(t);
  projectRoster(f.work, (team) => { team.maxWorkers = 5; });
  const metadata = registerSkills(f, {
    edit: { requiresWrite: true, audience: "worker", clis: ["codex"], when: "Fix issues", content: "  Edit instructions  \n" },
    lead: { requiresWrite: false, audience: "lead", clis: ["codex"], content: "Lead instructions" },
    other: { requiresWrite: false, audience: "both", clis: ["claude"], content: "Claude instructions" },
  });
  const args = ["-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false"];
  writeFileSync(join(f.home, ".config", "herdr-lead", "workers.json"), JSON.stringify({ tiers: { default: { args } } }));
  editWorkers(f, (db) => {
    for (const address of ["t-done", "t-review", "t-write"]) db[address].cwd = f.work;
    db["t-done"].argv = ["codex", "-s", "read-only"];
    db["t-done"].labels["herdr.worker_can_write"] = "true";
  });
  const server = f.server();
  const listed = value(await server.call("herdr_list_workers"));
  assert.deepEqual(listed.skills, metadata);
  assert.doesNotMatch(JSON.stringify(listed.skills), /instructions/);
  const spawn = (args) => server.call("herdr_spawn_worker", { place: "peek", ...args });
  assertToolError(await spawn({ skill: "edit" }), /requires task text/);
  assertToolError(await spawn({ skill: "edit", task: " \t\n " }), /requires task text/);
  assertToolError(await spawn({ skill: "edit", task: "Fix", tier: "review" }), /verified write access/);
  const send = (terminal, skill, task = "Fix") => server.call("herdr_send_worker", {
    terminal, skill, task, require_write: false,
  });
  assertToolError(await send("t-write", "edit", " \t\n "), /requires task text/);
  assertToolError(await send("t-review", "edit"), /review role/);
  assertToolError(await send("t-done", "edit"), /verify write access/);
  assertToolError(await send("t-write", "lead"), /audience lead/);
  assertToolError(await send("t-write", "other"), /does not support Worker CLI codex/);
  assert.ok(f.log().every(([cmd]) => cmd !== "send" && cmd !== "run"));

  const preview = f.command("spawn", "--place", "peek", "--space", "sp1", "--task", "Preview", "--skill", "edit", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  const plan = JSON.parse(preview.stdout);
  assert.match(plan.workerArgs.at(-1), /Edit instructions\n\n## Task\nPreview$/);
  assert.equal(plan.subagent_lockout, "disabled");
  const { address, labels, subagent_lockout: lockout } = value(await spawn({ skill: "edit", task: "Fix the issue" }));
  assert.equal(lockout, "disabled");
  assert.equal(labels["herdr.worker_can_write"], "true");
  assert.ok(Object.keys(labels).every((label) => !label.includes("skill")));
  const started = f.log().find(([cmd]) => cmd === "run");
  assert.match(started.at(-1), /Edit instructions\n\n## Task\nFix the issue$/);

  const task = "  --literal follow-up\n";
  const sent = f.command("send", address, task, "--skill", "edit", "--json");
  assert.equal(sent.status, 0, sent.stderr);
  const followUp = JSON.parse(sent.stdout);
  assert.ok(followUp.task.endsWith("Edit instructions\n\n## Task\n" + task));
  assert.equal(followUp.subagent_lockout, "disabled");
});

test("skill sends reject conflicting CLI evidence and use matching Claude launch metadata", async (t) => {
  const f = fixture(t);
  const entry = (cli) => ({ requiresWrite: false, audience: "worker", clis: [cli], content: "Instructions for " + cli });
  registerSkills(f, { claude: entry("claude"), codex: entry("codex"), agy: entry("agy") });
  editWorkers(f, (db) => {
    db["t-write"].labels["herdr.worker_cli"] = "CLAUDE.EXE";
    db["t-write"].foreground.argv = ["claude"];
    db["t-done"].status.app = "claude-code";
    db["t-blocked"].status = { state: "idle", app: "antigravity" };
    db["t-blocked"].argv = ["/bin/zsh", "-l"];
    db["t-review"].argv = ["/tool/bin/claude", "--permission-mode", "plan",
      "--disable-slash-commands", "--disallowedTools", "Agent,Workflow"];
    db["t-review"].labels["herdr.worker_cli"] = "CLAUDE.EXE";
    db["t-review"].status.app = "claude-code";
    db["t-foreground"] = terminal("t-foreground", "sp1", "review", "idle", "/tool/bin/claude");
    delete db["t-foreground"].argv;
    for (const address of ["t-write", "t-done", "t-blocked", "t-review", "t-foreground"]) db[address].cwd = f.work;
  });
  const server = f.server();
  const send = (terminal, skill) => server.call("herdr_send_worker", { terminal, skill, task: "Review" });
  assertToolError(await send("t-write", "claude"), /Conflicting CLI sources/);
  assertToolError(await send("t-done", "codex"), /Conflicting CLI sources/);
  editWorkers(f, (db) => {
    delete db["t-write"].argv;
    db["t-write"].status.app = "codex";
  });
  assertToolError(await send("t-write", "claude"), /Conflicting CLI sources/);
  assertToolError(await send("t-foreground", "claude"), /does not support Worker CLI unknown/);
  assert.ok(f.log().every(([command]) => command !== "send"));
  for (const [address, skill, lockout] of [["t-review", "claude", "disabled"], ["t-blocked", "agy", "unverified"]]) {
    const result = value(await send(address, skill));
    assert.ok(result.task.includes("Instructions for " + skill));
    assert.equal(result.subagent_lockout, lockout);
  }
});

test("MCP and CLI restrict skill sends to managed Workers in the selected project or worktree", async (t) => {
  const f = fixture(t);
  const otherProject = join(dirname(f.work), "other project");
  const worktree = join(f.work, "worktrees", "feature");
  mkdirSync(otherProject);
  mkdirSync(worktree, { recursive: true });
  symlinkSync(worktree, join(f.home, "linked-worktree"), "dir");
  registerSkills(f, { audit: { requiresWrite: false, audience: "both", clis: ["codex"], content: "Audit instructions" } });
  editWorkers(f, (db) => {
    db["t-lead"].cwd = f.work;
    db["t-write"].cwd = otherProject;
    db["t-done"].cwd = worktree;
    db["t-review"].cwd = f.work;
  });

  const server = f.server();
  const send = (terminal, cwd) => server.call("herdr_send_worker", { terminal, cwd, task: "Review", skill: "audit" });
  assertToolError(await send("t-lead"), /not a managed Worker.*herdr\.worker_tier/);
  assertToolError(await send("t-write"), /does not match the expected cwd/);
  assertToolError(await send("t-done"), /does not match the expected cwd/);
  assertToolError(await send("t-blocked"), /does not match the expected cwd/);
  const cliSend = (cwd) => f.command("send", "t-write", "Review", "--skill", "audit", "--cwd", cwd, "--json");
  const denied = cliSend(f.work);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /does not match the expected cwd/);
  assert.equal(f.log().some(([command]) => command === "send"), false);

  assert.match(value(await send("t-review")).task, /Audit instructions/);
  assert.match(value(await send("t-done", "~/linked-worktree")).task, /Audit instructions/);
  const allowed = cliSend(otherProject);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(JSON.parse(allowed.stdout).task, /Audit instructions/);
});

test("skill sends require an expected cwd and CLI defaults to the Lead target", async (t) => {
  const f = fixture(t);
  const skill = "audit";
  const task = "Review";
  registerSkills(f, { audit: { requiresWrite: false, audience: "worker", clis: ["codex"], content: "Audit instructions" } });
  editWorkers(f, (db) => {
    db["t-write"].cwd = f.work;
    db["t-review"].cwd = f.work;
    db["t-done"].cwd = f.home;
  });

  const missingCwd = /requires a nonempty Worker cwd path.*cwd.*HERDR_TARGET_DIR/;
  const server = f.server({ HERDR_TARGET_DIR: undefined });
  assertToolError(await server.call("herdr_send_worker", { terminal: "t-write", task, skill }), missingCwd);
  await assert.rejects(sendToWorker("t-write", task, {
    skill, homeDir: f.home, env: f.env, expectedSpaceId: "sp1", localOnly: true,
  }), missingCwd);

  const cliSend = (terminal) => f.command("send", terminal, task, "--skill", skill, "--json");
  const mismatch = cliSend("t-done");
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /does not match the expected cwd/);
  const accepted = cliSend("t-write");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(JSON.parse(accepted.stdout).task, /Audit instructions/);

  delete f.env.HERDR_TARGET_DIR;
  const missing = cliSend("t-review");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, missingCwd);
  assert.deepEqual(f.log().filter(([command]) => command === "send").map((args) => args.at(-2)), ["t-write"]);
});

test("an invalid or unreadable skill manifest leaves MCP Worker inventory and ordinary dispatch available", async (t) => {
  const f = fixture(t);
  projectRoster(f.work, (team) => { team.maxWorkers = 5; });
  const dir = join(f.home, ".config", "herdr-lead");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "skills.json");
  writeFileSync(path, "{ invalid JSON");
  editWorkers(f, (db) => { db["t-write"].cwd = f.work; });
  const server = f.server();
  const inventory = async (error) => {
    const listed = value(await server.call("herdr_list_workers"));
    assert.match(listed.skills_error, error);
    assert.equal(Object.hasOwn(listed, "skills"), false);
    assert.ok(listed.tiers.default);
    assert.equal(listed.workers.length, 4);
    assert.equal(listed.team.liveWorkers, 4);
  };
  await inventory(/Invalid JSON in .*skills\.json/);
  const task = "Ordinary task";
  const spawn = (skill) => server.call("herdr_spawn_worker", { task, skill, place: "peek" });
  const send = (skill) => server.call("herdr_send_worker", { terminal: "t-write", task, skill });
  assertToolError(await spawn("example"), /Invalid JSON in .*skills\.json/);
  assertToolError(await send("example"), /Invalid JSON in .*skills\.json/);
  assert.ok(f.log().every(([command]) => command !== "run" && command !== "send"));

  if (process.geteuid?.() > 0) {
    chmodSync(path, 0o000);
    try {
      await inventory(/EACCES|EPERM/);
    } finally {
      chmodSync(path, 0o600);
    }
  }
  const sent = value(await send());
  assert.equal(sent.task, task);
  assert.equal(Object.hasOwn(sent, "subagent_lockout"), false);
  const spawned = value(await spawn());
  assert.equal(spawned.address, "t-new");
  assert.equal(Object.hasOwn(spawned, "subagent_lockout"), false);
});

test("MCP launches a bound Worker and waits, reads, sends, and interrupts within its Space", { timeout: 12_000 }, async (t) => {
  const f = fixture(t);
  projectRoster(f.work, (team) => { team.maxWorkers = 5; });
  const server = f.server();
  const context = value(await server.call("herdr_get_lead_context"));
  assert.deepEqual(context, { lead_terminal: "t-lead", space_id: "sp1", tab_id: "tab1", target_dir: f.work });
  const listed = value(await server.call("herdr_list_workers", { role: "review", all: true }));
  assert.equal(listed.defaultTier, "default");
  assert.equal(listed.defaultPlacement, "pane");
  assert.deepEqual(Object.keys(listed.tiers), ["review"]);
  assert.equal(listed.tiers.review.role, "review");
  assert.deepEqual(listed.workers.map(({ address }) => address), ["t-review"]);
  assert.ok(f.log().find(([command]) => command === "ls").includes("--all"));

  const spawned = value(await server.call("herdr_spawn_worker", { tier: "default", task: "--literal-task" }));
  assert.equal(spawned.address, "t-new");
  assert.equal(spawned.cwd, f.work);
  assert.equal(spawned.labels["herdr.space"], "sp1");
  assert.equal(spawned.labels["herdr.tab"], "tab1");
  assert.equal(spawned.labels["herdr.worker_role"], "write");
  const launch = f.log().find(([command]) => command === "run");
  assert.equal(launch[launch.indexOf("--parent") + 1], "t-lead");
  assert.ok(launch.includes("--outlive-parent"));
  assert.ok(launch.includes("--no-notify"));
  assert.equal(launch.includes("--keep"), false);
  assert.deepEqual(launch.slice(-2), ["--", "--literal-task"]);
  assert.equal(JSON.stringify(spawned).includes("never-print-me"), false);

  const waited = value(await server.call("herdr_wait_workers", { terminal: "t-new", timeout: 3 }));
  assert.equal(waited.terminal, "t-new");
  assert.deepEqual(f.log().find(([command]) => command === "wait"), ["wait", "t-new", "--json", "--timeout", "3"]);
  const read = value(await server.call("herdr_read_worker", { terminal: "t-new", lines: 7 }));
  assert.equal(read.terminal, "t-new");
  assert.equal(read.status.state, "idle");
  assert.equal(read.output, "Worker result\n第二行");
  assert.ok(f.log().some((args) => args[0] === "read" && args.includes("7")));

  assert.equal(value(await server.call("herdr_send_worker", {
    terminal: "t-new", task: "--payload", require_write: true,
  })).started, true);
  assert.deepEqual(f.log().find(([command]) => command === "send"), [
    "send", "--json", "--if", "idle", "--", "t-new", "--payload",
  ]);
  assert.equal(value(await server.call("herdr_send_worker", { terminal: "t-done", task: "Follow up" })).started, true);
  assert.deepEqual(f.log().filter(([command]) => command === "send").at(-1), [
    "send", "--json", "--", "t-done", "Follow up",
  ]);
  assert.deepEqual(value(await server.call("herdr_interrupt_worker", { terminal: "t-new" })), {
    terminal: "t-new", interrupted: true,
  });
});

test("MCP rejects foreign terminals, mismatched Lead, busy Workers, shells and writes sent to review", { timeout: 12_000 }, async (t) => {
  const f = fixture(t);
  const server = f.server();
  for (const name of ["herdr_read_worker", "herdr_wait_workers", "herdr_interrupt_worker"]) {
    assertToolError(await server.call(name, { terminal: "t-foreign" }), /outside the expected Space/);
  }
  assertToolError(await server.call("herdr_send_worker", { terminal: "t-foreign", task: "x" }), /outside the expected Space/);
  assertToolError(await server.call("herdr_read_worker", { terminal: "remote/t-shadow" }), /Remote terminals/);
  assertToolError(await server.call("herdr_get_lead_context", { lead_terminal: "t-other-lead" }), /outside the expected Space/);
  assertToolError(await server.call("herdr_send_worker", { terminal: "t-shell", task: "x" }), /bare shell/);
  assertToolError(await server.call("herdr_send_worker", { terminal: "t-blocked", task: "x" }), /blocked.*idle or done/);
  assertToolError(await server.call("herdr_send_worker", {
    terminal: "t-review", task: "x", require_write: true,
  }), /review role/);
  assertToolError(await server.call("herdr_read_worker", { terminal: "t-missing" }), /terminal not found/);
  assert.ok(f.log().every(([command]) => command === "get"));
  const listed = value(await server.call("herdr_list_workers"));
  assert.deepEqual(Object.keys(listed.tiers), ["fast", "default", "deep", "review"]);
  assert.ok(listed.workers.length >= 3);
  assert.ok(listed.workers.every(({ labels, address }) => (
    labels["herdr.space"] === "sp1" && labels["herdr.worker_tier"] && !address.includes("/")
  )));
});

test("MCP worker listing includes user-configured tiers with no running terminals", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const config = join(f.home, ".config", "herdr-lead");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "workers.json"), JSON.stringify({
    defaultTier: "local", defaultPlacement: "tab",
    tiers: { local: { cmd: "hc", when: "Local work", env: { CANARY: "private" } } },
  }));
  const server = f.server();
  const listed = value(await server.call("herdr_list_workers", { tier: "local" }));
  const { team, ...catalog } = listed;
  assert.deepEqual(catalog, {
    defaultTier: "local", defaultPlacement: "tab",
    tiers: { local: { role: "write", cmd: "hc", model: null, effort: null, installed: true, when: "Local work" } },
    workers: [],
  });
  assert.equal(team.source, "bundled");
  assert.equal(team.liveWorkers, 4);
  assert.equal(team.remainingSlots, 0);
});

test("MCP child waits filter foreign results and keep responding on stdio during a wait", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const server = f.server();
  const wait = server.send("tools/call", { name: "herdr_wait_workers", arguments: { children: "all", timeout: 2 } });
  const ping = server.send("ping");
  assert.deepEqual(await server.read(), { jsonrpc: "2.0", id: ping, result: {} });
  const reply = await server.read();
  assert.equal(reply.id, wait);
  const result = value(reply.result);
  assert.equal(result.reason, "children");
  assert.deepEqual(result.children.map(({ terminal }) => terminal), ["t-write"]);
  assert.equal(Object.hasOwn(result, "from"), false);
  assert.deepEqual(f.log().find(([command]) => command === "wait"), [
    "wait", "--children", "all", "--json", "--timeout", "2", "t-lead",
  ]);
});

test("MCP without terminal env can bind an explicit local Lead once", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const server = f.server({ HC_TERMINAL_ID: "" });
  assertToolError(await server.call("herdr_get_lead_context"), /No Lead terminal/);
  assert.equal(value(await server.call("herdr_get_lead_context", { lead_terminal: "t-lead" })).space_id, "sp1");
  assert.equal(value(await server.call("herdr_get_lead_context")).lead_terminal, "t-lead");
  assertToolError(await server.call("herdr_get_lead_context", { lead_terminal: "t-other-lead" }), /outside the expected Space/);
});

test("CLI wait, read, send and interrupt emit scoped JSON", { timeout: 10_000 }, (t) => {
  const f = fixture(t);
  const commands = [
    [["wait", "t-write", "--timeout", "2", "--json"], (v) => assert.equal(v.terminal, "t-write")],
    [["read", "t-write", "--lines", "3", "--json"], (v) => assert.match(v.output, /Worker result/)],
    [["send", "t-write", "Hello", "--require-write", "--json"], (v) => assert.equal(v.started, true)],
    [["interrupt", "t-write", "--lead", "t-lead", "--json"], (v) => assert.equal(v.interrupted, true)],
  ];
  for (const [args, check] of commands) {
    const result = f.command(...args);
    assert.equal(result.status, 0, result.stderr);
    check(JSON.parse(result.stdout));
  }
  const denied = f.command("read", "t-foreign", "--json");
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /outside the expected Space/);
});

test("non-Lead MCP sessions handshake but expose no tools and never invoke hc", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  for (const role of [undefined, "worker"]) {
    const server = f.server({ HERDR_ROLE: role });
    const initialized = await server.request("initialize");
    assert.deepEqual(initialized.result.capabilities, { tools: {} });
    server.raw('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    assert.deepEqual((await server.request("ping")).result, {});
    assert.deepEqual((await server.request("tools/list")).result, { tools: [] });
    assertToolError(await server.call("herdr_get_lead_context"), /HERDR_ROLE=lead.*--allow-non-lead/);
    assertToolError(await server.call("herdr_spawn_worker", null), /HERDR_ROLE=lead.*--allow-non-lead/);
  }
  assert.deepEqual(f.log(), []);
});

test("--allow-non-lead exposes the seven tools while retaining the Space checks", { timeout: 10_000 }, async (t) => {
  const f = fixture(t);
  const server = f.server({ HERDR_ROLE: "worker" }, "--allow-non-lead");
  const listed = (await server.request("tools/list")).result;
  assert.deepEqual(listed.tools.map(({ name }) => name), toolNames);
  assert.equal(value(await server.call("herdr_get_lead_context")).space_id, "sp1");
  assertToolError(await server.call("herdr_read_worker", { terminal: "t-foreign" }), /outside the expected Space/);
  assert.ok(f.log().every(([command]) => command === "get"));
});

test("MCP reports Space-wide capacity, filters duties and sends fallback work without relabeling", async (t) => {
  const f = fixture(t);
  registerSkills(f, {
    plan: { requiresWrite: false, audience: "worker", clis: ["codex"], content: "Plan only for this round" },
    inspect: { requiresWrite: false, audience: "both", clis: ["codex"], content: "Inspect only for this round" },
  });
  editWorkers(f, (db) => {
    db["t-done"].labels["herdr.worker_duty"] = "pm";
    db["t-done"].labels["herdr.worker_role"] = "review";
    db["t-done"].labels["herdr.worker_tier"] = "review";
    db["t-review"].labels["herdr.worker_duty"] = "reviewer";
    db["t-review"].cwd = f.work;
    db["t-done"].cwd = f.work;
    db["t-review"].labels["herdr.worker_cli"] = "codex";
    db["t-review"].output = "Review ready.\n  └ Tip: Press ⌃t to open the full transcript.";
  });
  const server = f.server();
  const listed = value(await server.call("herdr_list_workers", { duty: "pm" }));
  assert.deepEqual(listed.workers.map((w) => w.address), ["t-done"]);
  assert.equal(listed.team.liveWorkers, 4);
  assert.equal(listed.team.remainingSlots, 0);
  assert.equal(listed.team.duties.pm.liveWorkers, 1);
  assert.equal(listed.team.duties.pm.idleWorkers, 1);
  assert.deepEqual(listed.team.duties.pm.fallbackCandidates.map((w) => w.address), ["t-review"]);
  const refused = await server.call("herdr_spawn_worker", { duty: "pm", skill: "plan", task: "只读需求拆解" });
  assertToolError(refused, /maxWorkers 4\/4.*pm slots 1\/1.*Reuse: t-done.*Fallback: t-review/);
  const tierOnly = await server.call("herdr_spawn_worker", { tier: "review" });
  assertToolError(tierOnly, /maxWorkers 4\/4.*Reuse: t-done \(pm\), t-review \(reviewer\)/);
  assert.equal(f.log().some(([cmd]) => cmd === "run"), false);
  assert.equal(value(await server.call("herdr_read_worker", { terminal: "t-review" })).collapsed, true);
  assert.equal(Object.hasOwn(value(await server.call("herdr_read_worker", { terminal: "t-done" })), "collapsed"), false);
  const terminal = listed.team.duties.pm.fallbackCandidates[0].address;
  const before = JSON.parse(readFileSync(f.database, "utf8"))[terminal].labels;
  const send = async (args) => {
    const result = value(await server.call("herdr_send_worker", { terminal, ...args }));
    assert.equal(result.started, true);
    editWorkers(f, (db) => { db[terminal].status.state = "done"; });
    return result.task;
  };
  const planned = await send({ skill: "plan", task: "只读需求拆解" });
  assert.match(planned, /skill `plan`.*\n.*\n\n## SKILL.md\nPlan only for this round\n\n## Task\n只读需求拆解$/);
  const inspected = await send({ skill: "inspect", task: "独立审查" });
  assert.match(inspected, /skill `inspect`.*\n.*\n\n## SKILL.md\nInspect only for this round\n\n## Task\n独立审查$/);
  assert.doesNotMatch(inspected, /Plan only for this round/);
  assert.equal(await send({ task: "  --Continue unchanged\n" }), "  --Continue unchanged\n");
  const after = JSON.parse(readFileSync(f.database, "utf8"));
  assert.deepEqual(after[terminal].labels, before);
});

test("MCP honors the closest cwd roster and enforces a full duty even when the Space has seats", async (t) => {
  const f = fixture(t);
  const nested = join(f.work, "module");
  projectRoster(nested, (team) => {
    team.maxWorkers = 8;
    team.duties.coder.slots = 1;
    team.duties.coder.fallback = ["reviewer", "pm"];
  });
  editWorkers(f, (db) => {
    db["t-blocked"].labels["herdr.worker_duty"] = "coder";
    db["t-blocked"].cwd = nested;
    db["t-review"].labels["herdr.worker_duty"] = "reviewer";
    db["t-review"].cwd = nested;
  });
  const server = f.server();
  const listed = value(await server.call("herdr_list_workers", { cwd: nested }));
  assert.equal(listed.team.teamRoot, nested);
  assert.equal(listed.team.remainingSlots, 4);
  const refused = await server.call("herdr_spawn_worker", { duty: "coder", cwd: nested, place: "peek" });
  assertToolError(refused, /coder slots 1\/1.*Wait for an idle Worker/);
  assert.doesNotMatch(refused.content[0].text, /t-review/);
  assert.equal(f.log().some(([cmd]) => cmd === "run"), false);
});

test("MCP releases a failed launch and serializes concurrent requests for the final seat", async (t) => {
  const f = fixture(t);
  projectRoster(f.work, (team) => { team.maxWorkers = 5; });
  const marker = join(f.home, "fail-once");
  writeFileSync(marker, "");
  const server = f.server({ HC_FAIL_ONCE: marker, HC_LAG_LIST: "1" });
  const params = { name: "herdr_spawn_worker", arguments: { duty: "pm", place: "peek" } };
  assertToolError(await server.call(params.name, params.arguments), /simulated launch failure/);
  const ids = [server.send("tools/call", params), server.send("tools/call", params)];
  const replies = [await server.read(), await server.read()];
  assert.deepEqual(replies.map((r) => r.id).sort(), ids.sort());
  const results = replies.map((reply) => reply.result);
  assert.equal(results.filter((r) => r.isError).length, 1);
  assertToolError(results.find((r) => r.isError), /maxWorkers 5\/5/);
  const launched = value(results.find((r) => !r.isError));
  assert.equal(launched.duty, "pm");
  assert.equal(launched.tier, "review");
  assert.equal(launched.team_id, launched.labels["herdr.team_id"]);
  assert.equal(f.log().filter(([cmd]) => cmd === "run").length, 2);
});

test("sequential MCP launches retain the last seat until get confirms finish or disappearance", async (t) => {
  const f = fixture(t);
  projectRoster(f.work, (team) => { team.maxWorkers = 1; });
  editWorkers(f, (db) => {
    for (const row of Object.values(db)) if (row.labels["herdr.worker_tier"]) row.state = "finished";
  });
  const lookupError = join(f.home, "lookup-error");
  const server = f.server({ HC_LAG_LIST: "1", HC_GET_ERROR: lookupError });
  const start = () => server.call("herdr_spawn_worker", { duty: "coder", place: "peek" });
  assert.equal(value(await start()).address, "t-new");
  writeFileSync(lookupError, "");
  assertToolError(await start(), /temporary lookup failure/);
  rmSync(lookupError);
  assertToolError(await start(), /maxWorkers 1\/1/);
  assert.equal(f.log().filter(([cmd]) => cmd === "run").length, 1);
  const listed = value(await server.call("herdr_list_workers"));
  assert.equal(listed.team.liveWorkers, 1);
  assert.deepEqual(listed.workers.map((w) => w.address), ["t-new"]);
  editWorkers(f, (db) => { db["t-new"].state = "finished"; });
  assert.equal(value(await start()).address, "t-new");
  editWorkers(f, (db) => { delete db["t-new"]; });
  assert.equal(value(await start()).address, "t-new");
  assert.equal(f.log().filter(([cmd]) => cmd === "run").length, 3);
});

test("MCP duty quota excludes other teams and reuse suggestions respect the requested sibling cwd", async (t) => {
  const f = fixture(t);
  const a = join(f.work, "a");
  const b = join(f.work, "b");
  mkdirSync(a);
  mkdirSync(b);
  projectRoster(f.work, (team) => { team.maxWorkers = 5; team.duties.coder.slots = 1; });
  const server = f.server();
  editWorkers(f, (db) => {
    db["t-write"].cwd = a;
    Object.assign(db["t-write"].labels, { "herdr.worker_duty": "coder", "herdr.team_id": "other-team" });
  });
  const start = (cwd) => server.call("herdr_spawn_worker", { duty: "coder", cwd, place: "peek" });
  const created = value(await start(b));
  const listed = value(await server.call("herdr_list_workers", { cwd: a })).team;
  assert.equal(listed.teamId, created.team_id);
  assert.equal(listed.liveWorkers, 5);
  assert.equal(listed.duties.coder.liveWorkers, 1);
  assert.deepEqual(listed.duties.coder.idleCandidates, []);
  const unavailable = await start(a);
  assertToolError(unavailable, /maxWorkers 5\/5.*coder slots 1\/1.*Wait for an idle Worker/);
  const matching = await start(b);
  assertToolError(matching, /Reuse: t-new \(coder\)/);
  assert.doesNotMatch(matching.content[0].text, /t-write/);
});

test("collapsed metadata requires a Codex identity and a complete TUI tip line", async (t) => {
  const f = fixture(t);
  const tip = "  └ Tip: Press ⌃t to open the full transcript.";
  editWorkers(f, (db) => {
    db["t-write"].labels["herdr.worker_cli"] = "claude";
    db["t-write"].output = tip;
    db["t-review"].labels["herdr.worker_cli"] = "codex";
    db["t-review"].output = "Quoted example: " + tip + "\nPress ⌃t to open the full transcript.";
    db["t-done"].status.app = "codex";
    db["t-done"].output = "Result\n" + tip + "\n";
  });
  const server = f.server();
  for (const terminal of ["t-write", "t-review"]) {
    assert.equal(Object.hasOwn(value(await server.call("herdr_read_worker", { terminal })), "collapsed"), false);
  }
  assert.equal(value(await server.call("herdr_read_worker", { terminal: "t-done" })).collapsed, true);
});

test("write dispatch requires launch evidence when argv is available and only falls back to labels without argv", async (t) => {
  const f = fixture(t);
  editWorkers(f, (db) => {
    for (const address of ["t-write", "t-done"]) {
      db[address].cwd = f.work;
      db[address].labels["herdr.worker_duty"] = "coder";
    }
    db["t-write"].argv = ["codex", "--sandbox=read-only"];
    db["t-write"].labels["herdr.worker_can_write"] = "true";
    delete db["t-done"].argv;
    db["t-done"].foreground.argv = ["codex", "-s", "workspace-write"];
    db["t-blocked"].cwd = f.work;
    db["t-blocked"].status.state = "idle";
    db["t-blocked"].labels["herdr.worker_duty"] = "coder";
    db["t-blocked"].labels["herdr.worker_can_write"] = "false";
  });
  const server = f.server();
  const listed = value(await server.call("herdr_list_workers")).team;
  assert.equal(listed.duties.coder.liveWorkers, 3);
  assert.deepEqual(listed.duties.coder.idleCandidates, []);
  const send = (terminal) => server.call("herdr_send_worker", { terminal, task: "Edit", require_write: true });
  for (const address of ["t-write", "t-done", "t-blocked"]) assertToolError(await send(address), /verify write access/);
  for (const argv of [[], null, ["codex", null], ["/bin/zsh"], ["codex", "-s", "workspace-write", "--disable", "multi_agent"]]) {
    editWorkers(f, (db) => { db["t-write"].argv = argv; });
    assertToolError(await send("t-write"), /verify write access/);
  }
  assert.equal(f.log().some(([cmd]) => cmd === "send"), false);
  editWorkers(f, (db) => { db["t-done"].labels["herdr.worker_can_write"] = "true"; });
  assert.equal(value(await send("t-done")).started, true);
});

test("Codex config overrides preserve the configured role and dispatch only with effective write access", async (t) => {
  const f = fixture(t);
  const dir = join(f.home, ".config", "herdr-lead");
  mkdirSync(dir, { recursive: true });
  const localArgs = ["-s", "danger-full-access", "-c", "mcp_servers.node_repl.enabled=false",
    "-c", "plugins.unified-computer-use@openai-bundled.enabled=false"];
  const server = f.server();
  for (const [tier, args, capability] of [
    ["fast", localArgs, "true"], ["default", localArgs, "true"], ["deep", localArgs, "true"],
    ["fast", ["-c", "sandbox_mode=read-only"], "false"], ["default", ["-s", "read-only"], "false"],
    ["deep", ["-p", "custom"], "unknown"],
  ]) {
    editWorkers(f, (db) => {
      for (const row of Object.values(db)) if (row.labels["herdr.worker_tier"]) row.state = "finished";
    });
    writeFileSync(join(dir, "workers.json"), JSON.stringify({ tiers: { [tier]: { args } } }));
    const started = value(await server.call("herdr_spawn_worker", { duty: "coder", tier, place: "peek" }));
    assert.equal(started.role, "write");
    assert.equal(started.labels["herdr.worker_role"], "write");
    assert.equal(started.labels["herdr.worker_can_write"], capability);
    const { team } = value(await server.call("herdr_list_workers"));
    assert.deepEqual(team.duties.coder.idleCandidates.map((c) => c.address), capability === "true" ? [started.address] : []);
    const sent = await server.call("herdr_send_worker", { terminal: started.address, task: "Edit", require_write: true });
    if (capability === "true") assert.equal(value(sent).started, true);
    else assertToolError(sent, /write access/);
  }
});

test("an unlisted Worker moving to another Space releases its reservation after a single lookup", async (t) => {
  const f = fixture(t);
  projectRoster(f.work, (team) => { team.maxWorkers = 5; });
  const marker = join(f.home, "lookup-error");
  const server = f.server({ HC_LAG_LIST: "1", HC_GET_ERROR: marker });
  const start = () => server.call("herdr_spawn_worker", { duty: "coder", place: "peek" });
  const { address } = value(await start());
  editWorkers(f, (db) => { db[address].labels["herdr.space"] = "sp2"; });
  const lookups = () => f.log().filter(([cmd, target]) => cmd === "get" && target === address).length;
  const before = lookups();
  assert.equal(value(await server.call("herdr_list_workers")).team.remainingSlots, 1);
  assert.equal(lookups(), before + 1);
  writeFileSync(marker, "");
  assert.equal(value(await server.call("herdr_list_workers")).team.remainingSlots, 1);
  assert.equal(value(await start()).duty, "coder");
  assert.equal(lookups(), before + 1);
});
