import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildBalancedTabRoot, rebalanceTabLayout } from "../src/layout.mjs";

const cli = fileURLToPath(new URL("../bin/herdr-lead.mjs", import.meta.url));

function block(terminal, id = "pane-" + terminal) {
  return { id, type: "block", content: { terminal }, size: { px: 124 } };
}

function row(children, id = "tab1") {
  return { id, type: "row", children };
}

function leaves(node) {
  return node.type === "block" ? [node] : node.children.flatMap(leaves);
}

function terminals(node) {
  return leaves(node).map((pane) => pane.content.terminal);
}

test("balanced tab geometry uses equal sibling weights for one through ten panes", () => {
  const widths = [[1], [2], [1, 2], [2, 2], [2, 3], [3, 3], [2, 2, 3], [2, 3, 3], [3, 3, 3], [3, 3, 4]];
  for (const [index, expectedWidths] of widths.entries()) {
    const count = index + 1;
    const original = Array.from({ length: count }, (_, i) => block("t" + i));
    const root = buildBalancedTabRoot(row(original), { tabId: "tab1" });
    assert.equal(root.id, "tab1");
    assert.equal(Object.hasOwn(root, "size"), false);
    assert.deepEqual(leaves(root).map((pane) => pane.id), original.map((pane) => pane.id));

    if (count === 1) {
      assert.equal(root.type, "row");
      assert.equal(Object.hasOwn(root.children[0], "size"), false);
      continue;
    }
    if (count <= 2) {
      assert.equal(root.type, "row");
      assert.equal(root.children.length, 2);
    } else if (count === 3) {
      assert.equal(root.type, "row");
      assert.equal(root.children[0].type, "block");
      assert.equal(root.children[1].type, "column");
      assert.match(root.children[1].id, /^s[a-f0-9]{32}$/);
      assert.deepEqual(root.children.map((child) => child.children?.length ?? 1), expectedWidths);
    } else {
      assert.equal(root.type, "column");
      assert.deepEqual(root.children.map((child) => child.children.length), expectedWidths);
      for (const child of root.children) {
        assert.equal(child.type, "row");
        assert.match(child.id, /^s[a-f0-9]{32}$/);
      }
    }

    function verifyWeights(node) {
      for (const child of node.children ?? []) {
        assert.deepEqual(child.size, { weight: 1 }, "pane count " + count);
        verifyWeights(child);
      }
    }
    verifyWeights(root);
  }
});

test("Lead moves first while existing panes, mod contents and reusable split IDs survive", () => {
  const lead = { ...block("t-lead"), name: "Lead", min: 220, custom: { pinned: true } };
  const mod = { id: "weather", type: "block", content: { mod: "weather", unit: "C" }, size: { weight: 4 } };
  const one = block("t-one");
  const two = block("t-two");
  const original = row([
    row([one, mod], "first-split"),
    { id: "second-split", type: "column", children: [lead, two], size: { px: 90 } },
  ], "previous-root");
  const previous = structuredClone(original);
  const balanced = buildBalancedTabRoot(original, {
    tabId: "tab1",
    leadTerminalId: "t-lead",
    idGenerator() { assert.fail("all split IDs can be reused"); },
  });
  const expectedPanes = [lead, one, mod, two].map((pane) => ({ ...pane, size: { weight: 1 } }));
  assert.deepEqual(leaves(balanced), expectedPanes);
  assert.deepEqual(balanced.children.map((node) => node.id), ["first-split", "second-split"]);
  assert.deepEqual(original, previous);
});

test("adding a Worker allocates a pane once and reuses its ID on later passes", () => {
  const old = row([block("t-lead"), block("t-one")]);
  const options = { tabId: "tab1", leadTerminalId: "t-lead", addTerminalId: "t-new" };
  const idGenerator = (prefix) => prefix + "a".repeat(32);
  const newRoot = buildBalancedTabRoot(old, { ...options, idGenerator });
  assert.deepEqual(terminals(newRoot), ["t-lead", "t-one", "t-new"]);
  assert.equal(leaves(newRoot).at(-1).id, "p" + "a".repeat(32));
  assert.deepEqual(buildBalancedTabRoot(newRoot, {
    ...options,
    idGenerator() { assert.fail("no replacement IDs are needed"); },
  }), newRoot);
});

test("unsupported nodes, malformed children and an empty layout are left alone", () => {
  for (const root of [
    null, row([]), { type: "row", children: null }, row([null]),
    row([block("t-lead"), { type: "stack", children: [block("hidden")] }]),
    row([{ ...block("t-lead"), children: "unexpected" }]),
  ]) {
    assert.equal(buildBalancedTabRoot(root, { tabId: "tab1" }), null);
  }
  assert.equal(buildBalancedTabRoot(row([{ type: "unknown" }]), {
    tabId: "tab1", addTerminalId: "t-new",
  }), null);
});

function document(root = row([block("t-one"), block("t-lead"), block("t-two")])) {
  return {
    otherField: { key: "kept" },
    spaces: [
      { id: "sp1", metadata: "kept", tabs: [
        { id: "tab1", label: "Target", root },
        { id: "sibling", root: row([block("t-sibling")], "sibling") },
      ] },
      { id: "sp2", tabs: [{ id: "tab1", label: "Foreign", root: row([block("t-foreign")]) }] },
    ],
  };
}

function fixture(t, overrides = {}) {
  const tmp = mkdtempSync(join(realpathSync(tmpdir()), "herdr-lead-layout-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const home = join(tmp, "home");
  mkdirSync(home);
  const hcBin = join(tmp, "hc");
  const statePath = join(tmp, "document.json");
  const trace = join(tmp, "trace.jsonl");
  const initial = { value: document(), version: 8, conflicts: 0, ...overrides };
  writeFileSync(statePath, JSON.stringify(initial));
  const env = {
    HOME: home, USERPROFILE: home,
    PATH: [tmp, dirname(process.execPath)].join(delimiter),
    HERDR_ROLE: "lead",
    HC_TERMINAL_ID: "t-lead", HC_LAYOUT_DB: statePath, HC_LAYOUT_TRACE: trace,
  };

  writeFileSync(hcBin, String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const [command, ...args] = process.argv.slice(2);
function trace(value) {
  fs.appendFileSync(process.env.HC_LAYOUT_TRACE, JSON.stringify({ pid: process.pid, ...value }) + "\n");
}
function state() {
  return JSON.parse(fs.readFileSync(process.env.HC_LAYOUT_DB, "utf8"));
}
function persist(value) {
  fs.writeFileSync(process.env.HC_LAYOUT_DB, JSON.stringify(value));
}
function output(value) {
  console.log(JSON.stringify(value));
}
trace({ command, args });
if (command === "get") {
  const address = args[0];
  if (address !== "t-lead" && address !== "t-foreign") process.exit(3);
  output({ address, labels: { "herdr.space": address === "t-lead" ? "sp1" : "sp2", "herdr.tab": "tab1" } });
} else if (command === "ls") {
  output({ terminals: [] });
} else if (command === "run") {
  if (state().mode === "run-error") {
    console.error("hc mock could not start worker");
    process.exit(27);
  }
  if (args.includes("--json")) output({ address: "t-new", launchMarker: true });
  else console.log("legacy t-new");
} else if (command === "connect") {
  if (state().mode === "no-connect") {
    console.error("unknown command connect");
    process.exit(40);
  }
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("close", () => trace({ eof: true }));
  input.on("line", (line) => {
    const request = JSON.parse(line);
    trace({ method: request.method, params: request.params });
    const { id, method, params } = request;
    const db = state();
    const response = { jsonrpc: "2.0", id };
    if (db.mode === "hang") {
      setInterval(() => {}, 10_000);
      return;
    }
    if (db.mode === "invalid-json") {
      console.log("not valid JSON");
      return;
    }
    if (request.jsonrpc !== "2.0" || params.name !== "herdr-app") process.exit(41);
    if (method === "doc.get") {
      output({ jsonrpc: "2.0", method: "event", params: {} });
      const line = JSON.stringify({ ...response, result: { value: db.value, version: db.version } }) + "\n";
      process.stdout.write(line.slice(0, 17));
      process.stdout.write(line.slice(17));
      return;
    }
    if (method !== "doc.set") process.exit(42);
    if (db.conflicts > 0) {
      db.conflicts--;
      db.version++;
      db.value.spaces[1].tabs[0].label = "Changed concurrently";
      if (db.adoptOnConflict) {
        db.value.spaces[0].tabs[0].root.children.push({
          id: "pane-adopted", type: "block", content: { terminal: "t-new" },
        });
        db.adoptOnConflict = false;
      }
      persist(db);
      output({ ...response, error: { code: -32000, message: "conflict", data: { kind: "conflict" } } });
      return;
    }
    if (params.version !== db.version) process.exit(43);
    db.value = params.value;
    db.version++;
    persist(db);
    output({ ...response, result: { version: db.version } });
  });
} else {
  process.exit(40);
}
`, { mode: 0o755 });

  function logged() {
    if (!existsSync(trace)) return [];
    return readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  }
  return {
    initial, logged,
    state: () => JSON.parse(readFileSync(statePath, "utf8")),
    apply: (overrides) => rebalanceTabLayout({
      ...overrides, spaceId: "sp1", tabId: "tab1", leadTerminalId: "t-lead", hcBin, env,
    }),
    command: (args, input) => spawnSync(process.execPath, [cli, ...args], {
      input, cwd: tmp, env, encoding: "utf8", timeout: 8_000,
    }),
  };
}

test("conditional rebalance changes only the target tab and skips a second write", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.apply({ addTerminalId: "t-new" }), { applied: true, changed: true, panes: 4 });
  const next = f.state();
  const root = next.value.spaces[0].tabs[0].root;
  assert.equal(next.version, 9);
  assert.deepEqual(terminals(root), ["t-lead", "t-one", "t-two", "t-new"]);
  assert.deepEqual(next.value.spaces[0].tabs[1], f.initial.value.spaces[0].tabs[1]);
  assert.deepEqual(next.value.spaces[1], f.initial.value.spaces[1]);
  assert.deepEqual(next.value.otherField, f.initial.value.otherField);
  const requests = f.logged().filter(({ method }) => method);
  assert.deepEqual(requests.map(({ method }) => method), ["doc.get", "doc.set"]);
  assert.equal(new Set(requests.map(({ pid }) => pid)).size, 1);
  assert.equal(requests[1].params.version, 8);
  assert.ok(f.logged().some(({ eof }) => eof));
  assert.deepEqual(await f.apply({ addTerminalId: "t-new" }), { applied: true, changed: false, panes: 4 });
  assert.equal(f.logged().filter(({ method }) => method === "doc.set").length, 1);
});

test("reordered JSON object keys do not trigger a layout write", async (t) => {
  const root = {
    children: [{ content: { terminal: "t-lead" }, type: "block", id: "kept" }],
    type: "row", id: "tab1",
  };
  const f = fixture(t, { value: document(root) });
  assert.deepEqual(await f.apply(), { applied: true, changed: false, panes: 1 });
  assert.deepEqual(f.logged().filter(({ method }) => method).map(({ method }) => method), ["doc.get"]);
});

test("layout conflicts retry on one connection and preserve concurrent adoption and other edits", async (t) => {
  const f = fixture(t, { conflicts: 1, adoptOnConflict: true });
  assert.deepEqual(await f.apply({ addTerminalId: "t-new" }), { applied: true, changed: true, panes: 4 });
  const state = f.state();
  const requests = f.logged().filter(({ method }) => method);
  assert.deepEqual(requests.map(({ method }) => method), ["doc.get", "doc.set", "doc.get", "doc.set"]);
  assert.equal(new Set(requests.map(({ pid }) => pid)).size, 1);
  assert.deepEqual(requests.filter(({ method }) => method === "doc.set").map(({ params }) => params.version), [8, 9]);
  assert.equal(state.value.spaces[1].tabs[0].label, "Changed concurrently");
  const target = state.value.spaces[0].tabs[0].root;
  assert.deepEqual(terminals(target), ["t-lead", "t-one", "t-two", "t-new"]);
  assert.equal(leaves(target).at(-1).id, "pane-adopted");
});

test("exhausted conflicts, missing documents and unsupported layouts degrade without writing a layout", async (t) => {
  const conflicts = fixture(t, { conflicts: 4 });
  assert.deepEqual(await conflicts.apply({ maxAttempts: 2 }), { applied: false, reason: "conflict" });
  assert.deepEqual(conflicts.state().value.spaces[0], conflicts.initial.value.spaces[0]);
  assert.equal(conflicts.logged().filter(({ method }) => method === "doc.set").length, 2);

  for (const [value, reason] of [
    [null, "no-layout-doc"],
    [{ spaces: [] }, "tab-not-found"],
    [document({ id: "tab1", type: "stack", children: [block("t-lead")] }), "unsupported-layout"],
  ]) {
    const f = fixture(t, { value });
    assert.deepEqual(await f.apply(), { applied: false, reason });
    assert.equal(f.logged().some(({ method }) => method === "doc.set"), false);
  }
});

test("transport errors are best effort by default and strict mode reports the cause", async (t) => {
  const malformed = fixture(t, { mode: "invalid-json" });
  assert.deepEqual(await malformed.apply(), { applied: false, reason: "invalid-json" });
  await assert.rejects(malformed.apply({ strict: true }), /hc connect returned invalid JSON/);
  const unsupported = fixture(t, { mode: "no-connect" });
  assert.deepEqual(await unsupported.apply(), { applied: false, reason: "hc-connect-failed" });
  const unversioned = fixture(t, { version: null });
  assert.deepEqual(await unversioned.apply(), { applied: false, reason: "invalid-version" });
  assert.equal(unversioned.logged().some(({ method }) => method === "doc.set"), false);
});

test("a hung connection observes the total deadline and exits on cleanup", async (t) => {
  const f = fixture(t, { mode: "hang" });
  const start = performance.now();
  assert.deepEqual(await f.apply({ timeout: 400 }), { applied: false, reason: "timeout" });
  assert.ok(performance.now() - start < 2_000);
  const child = f.logged().find(({ command }) => command === "connect");
  assert.ok(child, "mock hc connect started");
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
});

test("rebalance CLI honors local Lead scope, explicit tab, and JSON status", (t) => {
  const f = fixture(t);
  const applied = f.command(["rebalance", "--lead", "t-lead", "--space", "sp1", "--tab", "tab1", "--json"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(JSON.parse(applied.stdout), { applied: true, changed: true, panes: 3 });
  const repeat = f.command(["rebalance"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /already balanced/);
  const missing = f.command(["rebalance", "--tab", "missing", "--json"]);
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout), { applied: false, reason: "tab-not-found" });
  const previousConnections = f.logged().filter(({ command }) => command === "connect").length;
  const foreign = f.command(["rebalance", "--space", "sp2", "--tab", "tab1", "--json"]);
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /outside the Lead's Space/);
  assert.equal(f.logged().filter(({ command }) => command === "connect").length, previousConnections);
});

test("CLI pane spawn captures its address and automatically balances the layout", (t) => {
  const f = fixture(t);
  const plain = f.command(["spawn"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, "t-new\n");
  assert.deepEqual(terminals(f.state().value.spaces[0].tabs[0].root), ["t-lead", "t-one", "t-two", "t-new"]);
  const first = f.logged().find(({ command }) => command === "run");
  assert.ok(first.args.includes("--json"));
  const json = f.command(["spawn", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { address: "t-new", launchMarker: true });
  assert.equal(f.logged().filter(({ method }) => method === "doc.set").length, 1);

  const peek = f.command(["spawn", "--place", "peek"]);
  assert.equal(peek.status, 0, peek.stderr);
  assert.equal(peek.stdout, "legacy t-new\n");
  assert.equal(f.logged().filter(({ command }) => command === "connect").length, 2);
});

test("CLI preserves native spawn errors and tolerates unavailable layout transport", (t) => {
  const failure = fixture(t, { mode: "run-error" });
  const error = failure.command(["spawn"]);
  assert.equal(error.status, 27);
  assert.equal(error.stderr, "hc mock could not start worker\n");
  assert.equal(failure.logged().some(({ command }) => command === "connect"), false);

  const unsupported = fixture(t, { mode: "no-connect" });
  const success = unsupported.command(["spawn"]);
  assert.equal(success.status, 0);
  assert.equal(success.stdout, "t-new\n");
  assert.equal(success.stderr, "");
});

test("MCP pane spawn balances its tab while preserving the success payload", (t) => {
  const f = fixture(t);
  const request = {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "herdr_spawn_worker", arguments: {} },
  };
  const response = f.command(["mcp"], JSON.stringify(request) + "\n");
  assert.equal(response.status, 0, response.stderr);
  const reply = JSON.parse(response.stdout);
  assert.equal(reply.id, 1);
  const result = JSON.parse(reply.result.content[0].text);
  assert.deepEqual(Object.keys(result), ["address", "cwd", "tier", "role", "place", "labels", "duty", "team_id"]);
  assert.equal(result.duty, "coder");
  assert.equal(result.team_id, result.labels["herdr.team_id"]);
  assert.equal(result.address, "t-new");
  assert.deepEqual(terminals(f.state().value.spaces[0].tabs[0].root), ["t-lead", "t-one", "t-two", "t-new"]);
});
