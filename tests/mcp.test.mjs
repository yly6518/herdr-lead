import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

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
  return { address, state: "live", labels, foreground: { argv: [cmd] }, status: { state }, turn: 3 };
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
    if (!db[address]) missing();
    emit(db[address]);
    break;
  case "ls":
    emit({ terminals: Object.values(db).map(({ address, state, status, turn }) => ({
      address, state, status: status.state, turn,
    })) });
    break;
  case "run": {
    if (!args.includes("--json")) process.exit(42);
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
    emit({ text: "Worker result\n第二行", complete: true, how: "history" });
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
  return { server, home, work, log, command };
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
  assert.deepEqual(tools.find(({ name }) => name === "herdr_send_worker").inputSchema.required, ["terminal", "task"]);
  assert.equal((await server.request("initialize")).result.protocolVersion, "2024-11-05");
  server.raw("not valid JSON\n");
  assert.equal((await server.read()).error.code, -32700);
  assert.equal((await server.request("unknown/method")).error.code, -32601);
  assertToolError(await server.call("not_a_tool"), /Unknown tool/);
  assertToolError(await server.call("herdr_read_worker"), /Missing tool argument terminal/);
  assertToolError(await server.call("herdr_spawn_worker", null), /Tool arguments must be an object/);
  assertToolError(await server.call("herdr_wait_workers", { timeout: 0.5 }), /nonnegative integer/);
  assert.deepEqual((await server.request("ping")).result, {});
  assert.deepEqual(f.log(), []);
});

test("MCP launches a bound Worker and waits, reads, sends, and interrupts within its Space", { timeout: 12_000 }, async (t) => {
  const f = fixture(t);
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
  assert.deepEqual(listed, {
    defaultTier: "local", defaultPlacement: "tab",
    tiers: { local: { role: "write", cmd: "hc", model: null, effort: null, installed: true, when: "Local work" } },
    workers: [],
  });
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
