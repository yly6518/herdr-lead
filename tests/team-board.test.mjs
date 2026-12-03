import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { join, posix, win32 } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as board from "../mods/team-board/logic.js";

const identities = [
  ["agy", "Antigravity", ["agy", "antigravity", "lead-agy"]],
  ["codex", "Codex", ["codex", "lead-codex"]],
  ["claude", "Claude", ["claude", "claude-code", "lead-claude"]],
  ["hermes", "Hermes", ["hermes", "hermes-agent", "lead-hermes"]],
  ["opencode", "OpenCode", ["opencode", "lead-opencode"]],
  ["cursor", "Cursor", ["cursor", "cursor-agent", "lead-cursor"]],
  ["qodercli", "Qoder", ["qoder", "qodercli", "lead-qodercli"]],
];

const modelKeys = ["gemini", "gpt", "claude", "deepseek", "qwen", "grok", "glm", "kimi", "minimax", "default"];
const expressions = ["idle", "working", "blocked", "done"];

const GRID_SIZES = Object.freeze([32, 36, 40, 48, 64, 80, 96, 128]);
const MAX_SVG_BYTES = 1024 * 1024;
const svgHeader = /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="([1-9]\d{0,2})" height="\1" viewBox="0 0 ([1-9]\d{0,2}) \2" shape-rendering="crispEdges">$/;
const svgRect = /^<rect x="(0|[1-9]\d{0,2})" y="(0|[1-9]\d{0,2})" width="([1-9]\d{0,2})" height="1" fill="(#[0-9a-f]{6})"\/>$/;

function isAvatarSvg(svg) {
  if (typeof svg !== "string" || svg.length > MAX_SVG_BYTES) return false;
  const lines = svg.split("\n");
  if (lines.pop() !== "" || lines.pop() !== "</svg>") return false;
  const first = lines.shift();
  const header = svgHeader.exec(first);
  if (!header || header[0] !== first || +header[1] > 512 || !GRID_SIZES.includes(+header[2])) return false;
  const size = +header[2];
  let x = 0, y = 0, previous;
  for (const line of lines) {
    const rect = svgRect.exec(line);
    if (!rect || rect[0] !== line || +rect[1] !== x || +rect[2] !== y || y >= size ||
        x + +rect[3] > size || rect[4] === previous) return false;
    x += +rect[3];
    previous = rect[4];
    if (x === size) {
      x = 0;
      y++;
      previous = undefined;
    }
  }
  return y === size;
}

function avatarPixels(svg, label) {
  assert.ok(isAvatarSvg(svg), label + " must be a complete horizontal RLE SVG");
  const [, size] = /viewBox="0 0 (\d+) \1"/.exec(svg);
  const pixels = Array.from({ length: Number(size) }, () => []);
  const rect = /<rect x="\d+" y="(\d+)" width="(\d+)" height="1" fill="(#[0-9a-f]{6})"\/>/g;
  for (const [, y, width, color] of svg.matchAll(rect)) pixels[+y].push(...Array(+width).fill(color));
  return pixels;
}

test("the built-in renderer generates 40 deterministic 32×32 SVGs with distinct eyes and mouths", async () => {
  const { MODEL_PROFILES, renderAvatarSvg } = await import("../mods/team-board/pixel-avatars.js");
  assert.deepEqual(Object.keys(MODEL_PROFILES).sort(), [...modelKeys].sort());
  const all = new Set();
  for (const key of modelKeys) {
    const eyes = new Set(), mouths = new Set();
    for (const state of expressions) {
      const svg = renderAvatarSvg(key, state);
      assert.equal(renderAvatarSvg(key, state), svg, key + "-" + state);
      assert.match(svg, /width="64" height="64" viewBox="0 0 32 32"/);
      const pixels = avatarPixels(svg, key + "-" + state);
      eyes.add(JSON.stringify(pixels.slice(15, 20).map(row => row.slice(10, 14))));
      mouths.add(JSON.stringify(pixels.slice(22, 24).map(row => row.slice(14, 17))));
      all.add(svg);
    }
    assert.equal(eyes.size, 4, key + " eye expressions");
    assert.equal(mouths.size, 4, key + " mouth expressions");
  }
  assert.equal(all.size, 40);
});

function assertAvatarDirectory(directory) {
  const expected = modelKeys.flatMap((key) => expressions.map((state) => key + "-" + state + ".svg"));
  assert.deepEqual(readdirSync(directory).sort(), expected.sort());
  for (const filename of expected) {
    const svg = readFileSync(join(directory, filename), "utf8");
    assert.ok(isAvatarSvg(svg), filename + " must be a complete horizontal RLE SVG");
  }
}

test("disk avatars have the 40 expected names and valid RLE pixels", () => {
  assertAvatarDirectory(fileURLToPath(new URL("../mods/team-board/avatars/", import.meta.url)));
});

test("agent identity follows labels, reports and program aliases across model changes", () => {
  for (const [key, name, aliases] of identities) {
    for (const alias of aliases) {
      for (const terminal of [
        { labels: { "herdr.lead_agent": alias } },
        { labels: { "herdr.lead_cli": alias } },
        { labels: { "herdr.worker_cli": alias, "herdr.worker_model": "another-model" } },
        { status: { app: alias } }, { report: { app: alias } }, { program: { key: alias } },
      ]) {
        const identity = board.agentIdentity(terminal);
        assert.equal(identity.key, key);
        assert.equal(identity.name, name);
        assert.ok(identity.badge && identity.accent);
      }
    }
  }
  assert.equal(board.agentIdentity({ labels: { "herdr.lead_agent": "agy" }, program: { key: "codex" } }).key, "agy");
  const custom = board.agentIdentity({ labels: { "herdr.worker_cli": "/bin/custom" } });
  assert.equal(custom.key, "unknown");
  assert.equal(custom.name, "custom");
  assert.equal(board.agentIdentity({ foreground: { name: "vim" } }).name, "vim");
});

test("each model family has exactly four SVG paths and unrecognized models use the generic character", () => {
  for (const key of modelKeys) {
    for (const [state, expression] of Object.entries({
      working: "working", spawning: "working", error: "blocked", blocked: "blocked",
      done: "done", idle: "idle", standby: "idle",
    })) {
      assert.equal(board.avatarPath(key, state), `mods/team-board/avatars/${key}-${expression}.svg`);
      assert.equal(board.avatarPath("unknown", state), `mods/team-board/avatars/default-${expression}.svg`);
    }
  }
});

const space = { id: "s1", name: "Studio", folder: "/repo", tabs: [{ id: "tab1", panes: 2 }] };
const model = (terminals, options = {}) => board.buildTeamBoardModel({ space, terminals, ...options });
function terminal(address, labels = {}, fields = {}) {
  return { address, state: "running", labels: { "herdr.space": space.id, ...labels }, ...fields };
}
const launcher = ["node", "/bin/herdr-lead.mjs", "agy"];

test("lead selection prefers a live role label; legacy launchers must actually invoke a known agent", () => {
  const legacy = terminal("t2", {}, { foreground: { argv: launcher } });
  const labeled = terminal("t1", { "herdr.role": "lead", "herdr.lead_cli": "claude", "herdr.lead_target": "/work/app" });
  const outside = terminal("t9", { "herdr.role": "lead", "herdr.space": "s2" });
  const ended = { ...labeled, address: "t8", state: "finished" };
  const panes = [{ pane: "p1", tab: "tab1", terminal: "t1" }];
  const agents = [{ address: "t1", status: "done", app: "codex" }];
  const { lead } = model([ended, outside, legacy, labeled], { panes, agents });
  assert.equal(lead.address, "t1");
  assert.equal(lead.identity.key, "claude");
  assert.equal(lead.target, "/work/app");
  assert.equal(lead.tab, "tab1");
  assert.equal(lead.pane, "p1");
  assert.equal(lead.state, "done");
  assert.equal(lead.avatar, board.avatarPath("claude", "done"));
  assert.equal(model([legacy]).lead.identity.key, "agy");
  assert.equal(model([terminal("t3", {}, { argv: ["/usr/bin/herdr-lead", "cursor"] })]).lead.identity.key, "cursor");
  for (const arg of "mcp list workers skills team spawn wait read send interrupt rebalance install uninstall".split(" ")) {
    assert.equal(model([terminal("t4", {}, { argv: ["herdr-lead", arg, "agy"] })]).lead, null);
  }
  assert.equal(model([terminal("t5", {}, { argv: ["echo", "/bin/herdr-lead", "codex"] })]).lead, null);
  assert.equal(model([ended, outside]).lead, null);
  assert.equal(model([labeled], { space: null }).lead, null);
});

test("machine-qualified spaces isolate equal local space IDs", () => {
  const remote = terminal("lab/t1", { "herdr.role": "lead" });
  const local = terminal("t1", { "herdr.role": "lead" });
  assert.equal(model([remote, local]).lead.address, "t1");
  const remoteSpace = { ...space, id: "lab/s1", machine: "lab" };
  assert.equal(model([local, remote], { space: remoteSpace }).lead.address, "lab/t1");
});

test("offline roster preserves built-in order, numbering, role defaults and custom quotas", () => {
  const empty = model([]);
  assert.equal(empty.maxWorkers, 4);
  assert.deepEqual(empty.duties.map(d => [d.name, d.capacity, d.occupied]), [
    ["pm", 1, 0], ["coder", 2, 0], ["reviewer", 1, 0],
  ]);
  assert.deepEqual(empty.duties[1].slots.map(s => [s.label, s.state, s.tier, s.role]), [
    ["CODER #1", "standby", "default", "write"], ["CODER #2", "standby", "default", "write"],
  ]);
  const teamConfig = { maxWorkers: 8, duties: {
    design: { slots: 3, tier: "audit", when: "Verify flows", fallback: ["pm"] }, coder: { slots: 1 },
  } };
  const workersConfig = { tiers: { audit: { role: "review" } } };
  const configured = model([], { teamConfig, workersConfig });
  assert.equal(configured.maxWorkers, 8);
  assert.deepEqual(configured.duties.map(d => d.name), ["coder", "design"]);
  assert.equal(configured.duties[0].capacity, 1);
  const design = configured.duties[1];
  assert.equal(design.slots.length, 3);
  assert.equal(design.slots[2].role, "review");
  assert.equal(design.when, "Verify flows");
  assert.deepEqual(design.fallback, ["pm"]);
});

function worker(address, duty, status, extra = {}) {
  const labels = { "herdr.worker_tier": "default", "herdr.worker_cli": "codex", ...extra };
  if (duty) labels["herdr.worker_duty"] = duty;
  return terminal(address, labels, { status, cwd: space.folder });
}

function trackedWorker(holdMs) {
  const completionTracker = new board.CompletionTracker({ holdMs });
  function observe(now, status, turn, agentStatus) {
    const agents = agentStatus === undefined ? [] : [{ address: "worker", status: agentStatus }];
    const result = model([{ ...worker("worker", null, status), turn }], { completionTracker, now, agents });
    return [result.adhocWorkers[0].state, result.nextDoneExpiry];
  }
  return { observe, completionTracker };
}

test("completion tracker leaves initial idle alone and holds a working-to-idle transition for three minutes", () => {
  assert.equal(board.DONE_HOLD_MS, 180_000);
  const { observe } = trackedWorker();
  assert.deepEqual(observe(0, "idle"), ["idle", null]);
  assert.deepEqual(observe(10, "working"), ["working", null]);
  const expiry = 20 + board.DONE_HOLD_MS;
  assert.deepEqual(observe(20, "idle"), ["done", expiry]);
  assert.deepEqual(observe(expiry - 1, "idle"), ["done", expiry]);
  assert.deepEqual(observe(expiry, "idle"), ["idle", null]);
  assert.deepEqual(observe(expiry + 1, "idle"), ["idle", null]);
});

test("completion tracker uses a native DONE to bridge a subsequent idle report without extending the deadline", () => {
  const { observe } = trackedWorker();
  assert.deepEqual(observe(0, "working", 1, "working"), ["working", null]);
  assert.deepEqual(observe(1_000, "done", 1, "done"), ["done", null]);
  const expiry = 1_000 + board.DONE_HOLD_MS;
  assert.deepEqual(observe(10_000, "done", 1, "idle"), ["done", expiry]);
  assert.deepEqual(observe(expiry, "done", 1, "idle"), ["idle", null]);
});

test("completion tracker refreshes the idle deadline when a new native DONE skips working", () => {
  const { observe } = trackedWorker();
  assert.deepEqual(observe(0, "done", 1, "done"), ["done", null]);
  assert.deepEqual(observe(200_000, "done", 2, "done"), ["done", null]);
  assert.deepEqual(observe(200_001, "idle", 2, "idle"), ["done", 380_000]);
  assert.deepEqual(observe(380_000, "idle", 2, "idle"), ["idle", null]);
});

test("completion tracker expires core-only DONE in Peek and settles the turn on expiry or click", () => {
  const completionTracker = new board.CompletionTracker();
  const peek = { ...worker("peek", null, "done"), turn: 3 };
  const expiry = board.DONE_HOLD_MS;
  const snapshot = (now, terminal = peek) => model([terminal], { completionTracker, now });
  const initial = snapshot(0);
  assert.equal(initial.adhocWorkers[0].placement, "peek");
  assert.equal(initial.adhocWorkers[0].state, "done");
  assert.equal(initial.nextDoneExpiry, expiry);
  assert.equal(snapshot(expiry - 1).nextDoneExpiry, expiry);
  for (const now of [expiry, expiry + 1]) {
    const result = snapshot(now);
    assert.equal(result.adhocWorkers[0].state, "idle");
    assert.equal(result.nextDoneExpiry, null);
  }

  const nextTurn = { ...peek, turn: 4 };
  assert.equal(snapshot(expiry + 2, nextTurn).nextDoneExpiry, 2 * expiry + 2);
  completionTracker.acknowledge("peek", 4);
  const clicked = snapshot(expiry + 3, nextTurn);
  assert.equal(clicked.adhocWorkers[0].state, "idle");
  assert.equal(clicked.nextDoneExpiry, null);
  assert.equal(model([peek], { now: 2 * expiry }).adhocWorkers[0].state, "done");
});

test("completion tracker catches a skipped working frame when the turn advances", () => {
  const { observe } = trackedWorker(100);
  assert.deepEqual(observe(0, "idle", 10), ["idle", null]);
  assert.deepEqual(observe(5, "idle", 11), ["done", 105]);
  assert.deepEqual(observe(6, "idle", 11), ["done", 105]);
  assert.deepEqual(observe(105, "idle", 11), ["idle", null]);
  assert.deepEqual(observe(110, "idle", 12), ["done", 210]);
});

test("completion tracker honors a first-load core DONE under an idle agent only once", () => {
  const { observe } = trackedWorker(100);
  const core = { state: "done" };
  assert.deepEqual(observe(5, core, 7, "idle"), ["done", 105]);
  assert.deepEqual(observe(105, core, 7, "idle"), ["idle", null]);
  assert.deepEqual(observe(120, core, 7, "idle"), ["idle", null]);

  const result = model([{ ...worker("worker", null, core), turn: Number.MAX_SAFE_INTEGER + 1 }], {
    agents: [{ address: "worker", status: "idle" }],
  });
  assert.equal(result.adhocWorkers[0].state, "idle");
  assert.equal(result.adhocWorkers[0].turn, null);
  assert.equal(result.nextDoneExpiry, null);
});

test("completion tracker keeps native unread DONE past the hold and acknowledges only the current turn", () => {
  const { observe, completionTracker } = trackedWorker();
  const afterHold = board.DONE_HOLD_MS + 1;
  assert.deepEqual(observe(0, "done", 4, "done"), ["done", null]);
  assert.deepEqual(observe(afterHold, "done", 4, "done"), ["done", null]);
  completionTracker.acknowledge("worker", 4);
  assert.deepEqual(observe(afterHold, "done", 4, "done"), ["idle", null]);
  assert.deepEqual(observe(afterHold + 1, "idle", 4), ["idle", null]);
  assert.deepEqual(observe(afterHold + 2, "done", 4, "done"), ["idle", null]);
  assert.deepEqual(observe(afterHold + 3, "done", 5, "done"), ["done", null]);
});

test("completion tracker clears a synthetic hold on click and resets on active states", () => {
  const { observe, completionTracker } = trackedWorker(100);
  assert.deepEqual(observe(0, "working"), ["working", null]);
  assert.deepEqual(observe(1, "idle"), ["done", 101]);
  completionTracker.acknowledge("worker", null);
  assert.deepEqual(observe(2, "idle"), ["idle", null]);
  assert.deepEqual(observe(3, "done"), ["idle", null]);
  assert.deepEqual(observe(4, "working"), ["working", null]);
  assert.deepEqual(observe(5, "idle"), ["done", 105]);
  for (const [index, status] of ["blocked", "error", "spawning"].entries()) {
    const now = 6 + index * 4;
    assert.deepEqual(observe(now, status), [status, null]);
    assert.deepEqual(observe(now + 1, "idle"), ["idle", null]);
    observe(now + 2, "working");
    assert.deepEqual(observe(now + 3, "idle"), ["done", now + 103]);
  }
});

test("completion tracker prunes finished terminals across Spaces and schedules the earliest visible hold", () => {
  const completionTracker = new board.CompletionTracker({ holdMs: 100 });
  const lead = terminal("lead", { "herdr.role": "lead" }, { status: "done", turn: 6 });
  const early = worker("early", "coder", "working");
  const late = worker("late", null, "idle");
  const foreign = worker("foreign", "coder", "working", { "herdr.team_id": "another" });
  const idleEarly = { ...early, status: "idle" };
  const idleForeign = { ...foreign, status: "idle" };
  const idleLate = { ...late, status: "idle" };
  const snapshot = (now, terminals, currentSpace = space) => model([lead, ...terminals], {
    completionTracker, now, space: currentSpace, agents: [{ address: "lead", status: "done" }],
  });

  assert.equal(snapshot(0, [early, late, foreign]).nextDoneExpiry, null);
  assert.equal(snapshot(10, [idleEarly, { ...late, status: "working" }, foreign]).nextDoneExpiry, 110);
  const held = snapshot(20, [idleEarly, { ...late, status: "working" }, idleForeign]);
  assert.equal(held.lead.turn, 6);
  assert.equal(held.lead.state, "done");
  assert.equal(held.otherTeamWorkers[0].state, "done");
  assert.equal(held.nextDoneExpiry, 110);
  assert.equal(snapshot(30, [idleEarly, idleLate, idleForeign]).nextDoneExpiry, 110);
  assert.equal(snapshot(40, [idleEarly, idleLate, idleForeign], { ...space, id: "s2" }).nextDoneExpiry, null);
  assert.equal(snapshot(45, [idleEarly, idleLate, idleForeign]).nextDoneExpiry, 110);
  const finishedEarly = { ...idleEarly, state: "finished" };
  assert.equal(snapshot(50, [finishedEarly, idleLate, idleForeign], { ...space, id: "s2" }).nextDoneExpiry, null);
  const reused = snapshot(60, [idleEarly, idleLate, idleForeign]);
  assert.equal(reused.duties.find(d => d.name === "coder").slots[0].state, "idle");
  assert.equal(reused.nextDoneExpiry, 120);
  assert.equal(snapshot(120, [idleEarly, idleLate, idleForeign]).nextDoneExpiry, 130);
  assert.equal(snapshot(130, [idleEarly, idleLate, idleForeign]).nextDoneExpiry, null);
});

function boardHostResolver(boardUrl, hostStub) {
  return function resolve(specifier, context, nextResolve) {
    if (context.parentURL === boardUrl && ["gpui-kit", "gpui-base", "herdr"].includes(specifier)) {
      return { url: hostStub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  };
}

function assertBoardRendering(renderBoard, boardModel, commands) {
  const acknowledged = [];
  const theme = {
    border: "border-color", idle: "idle-color", working: "working-color", done: "done-color",
    raised: "raised-color", background: "background-color", muted: "muted-color",
  };
  const tree = renderBoard(boardModel, new Set(), [], theme, (node, cx) => {
    acknowledged.push([node.address, node.turn, cx]);
  });
  const body = tree.nodes.find(node => node.props.id === "team-board-scroll");
  const cardFor = address => body.nodes.find(node => node.props.id === "team-card-" + address);
  const descendants = node => typeof node === "string" ? [] : [node, ...node.nodes.flatMap(descendants)];
  for (const [address, cardBorder, portraitBorder, label, bg, text] of [
    ["t1", theme.border, theme.border, "IDLE", theme.raised, theme.muted],
    ["t2", theme.done, theme.done, "✓ DONE", theme.done, theme.background],
    ["t3", theme.border, theme.working, "WORKING", theme.raised, theme.working],
  ]) {
    const card = cardFor(address);
    const nodes = descendants(card);
    const avatar = nodes.find(node => node.kind === "avatar");
    const chip = nodes.find(node => node.nodes.some(child => child.nodes?.includes(label)));
    assert.equal(card.props.border_color, cardBorder, address);
    assert.deepEqual([avatar.props.w, avatar.props.h], [68, 68], address);
    assert.deepEqual([avatar.props.rounded, avatar.props.border, avatar.props.border_color], [8, 2, portraitBorder], address);
    assert.equal(avatar.props.fallback.props.text_size, 22, address);
    assert.deepEqual([chip.props.bg, chip.props.text_color], [bg, text], label);
    assert.equal(chip.nodes.find(child => child.nodes?.includes(label)).props.text_color, text, label);
  }
  let stopped = false;
  const cx = { stop_propagation: () => { stopped = true; } };
  cardFor("t1").props.on_click(null, cx);
  assert.deepEqual(acknowledged, []);
  cardFor("t2").props.on_click(null, cx);
  const peek = descendants(cardFor("t2")).find(node => node.props.id === "team-peek-t2");
  peek.props.on_click(null, cx);
  assert.equal(stopped, true);
  assert.deepEqual(acknowledged, [["t2", 4, cx], ["t2", 4, cx]]);
  assert.deepEqual(commands, [
    ["terminal.peek", { terminal: "t1" }],
    ["tab.select", { id: "tab1" }], ["pane.focus", { pane: "p2" }],
    ["terminal.peek", { terminal: "t2" }],
  ]);
}

function assertDoneTimer(TeamBoard) {
  const view = new TeamBoard();
  let notifications = 0;
  const timers = [];
  const cx = {
    notify: () => { notifications++; },
    timer: { after(delay, handler) {
      const task = { delay, handler, cancelled: false, cancel() { this.cancelled = true; } };
      timers.push(task);
      return task;
    } },
  };
  view.scheduleDoneExpiry(100, 20, cx);
  view.scheduleDoneExpiry(100, 25, cx);
  assert.deepEqual(timers.map(task => task.delay), [80]);
  view.scheduleDoneExpiry(55, 30, cx);
  assert.equal(timers[0].cancelled, true);
  assert.equal(timers[1].delay, 25);
  timers[1].handler(cx);
  assert.equal(notifications, 1);
  assert.equal(view.doneTimer, null);
  assert.equal(view.doneTimerDeadline, null);
  view.scheduleDoneExpiry(65, 65, cx);
  assert.equal(timers[2].delay, 1);
  view.scheduleDoneExpiry(null, 65, cx);
  assert.equal(timers[2].cancelled, true);
  view.scheduleDoneExpiry(90, 65, cx);
  view.close();
  assert.equal(timers[3].cancelled, true);
}

function assertDonePalette(renderBoard, boardModel) {
  const descendants = node => typeof node === "string" ? [] : [node, ...node.nodes.flatMap(descendants)];
  const readyModel = { ...boardModel, stage: "READY" };
  const baseTheme = { done: "#0000ff", background: "#101419", foreground: "#ffffff", chrome: "#101419" };
  for (const [theme, color, text, headerText = color] of [
    [{ ...baseTheme, ansi2: "#aedbaa" }, "#aedbaa", "#000000"],
    [baseTheme, "#0000ff", "#ffffff", "#ffffff"],
    [{ ...baseTheme, done: undefined }, "#22c55e", "#000000"],
  ]) {
    const [header, body] = renderBoard(readyModel, new Set(), [], theme).nodes;
    const headerNodes = descendants(header);
    const title = headerNodes.find(node => node.nodes.includes("READY"));
    const segment = headerNodes.find(node => node.nodes.some(child => child.nodes?.includes("DONE")));
    const bar = segment.nodes.find(node => node.props.h === 2);
    const label = segment.nodes.find(node => node.nodes.includes("DONE"));
    const count = headerNodes.find(node => node.nodes.includes("Done 1"));
    assert.deepEqual([title.props.text_color, label.props.text_color, bar.props.bg, count.props.bg, count.props.text_color],
      [headerText, headerText, color, color, text], "READY and DONE labels, rail and count");

    const card = body.nodes.find(node => node.props.id === "team-card-t2");
    const nodes = descendants(card);
    const avatar = nodes.find(node => node.kind === "avatar");
    const chip = nodes.find(node => node.nodes.some(child => child.nodes?.includes("✓ DONE")));
    const chipLabel = chip.nodes.find(node => node.nodes.includes("✓ DONE"));
    assert.deepEqual([card.props.border_color, avatar.props.border_color, chip.props.bg], [color, color, color]);
    assert.deepEqual([chip.props.text_color, chipLabel.props.text_color], [text, text]);
  }
}

function assertDoneHeaderContrast(renderBoard, boardModel) {
  const descendants = node => typeof node === "string" ? [] : [node, ...node.nodes.flatMap(descendants)];
  const luminance = hex => {
    assert.match(hex, /^#[\da-f]{6}$/i, "opaque sRGB color");
    const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
      const channel = parseInt(pair, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (text, fill) => {
    const [light, dark] = [luminance(text), luminance(fill)].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  };
  const win98 = {
    ansi2: "#00aa00", raised: "#dfdfdf", chrome: "#c0c0c0",
    surface: "#171717", background: "#000000", foreground: "#ffffff", muted: "#606060",
  };
  const findLabel = (nodes, text) => nodes.find(node => node.nodes.includes(text));
  for (const [ansi2, fill] of [["#00aa00", "#00aa00"], ["#00aa0000", "#c0c0c0"], ["#00aa0080", "#60b560"]]) {
    const theme = { ...win98, ansi2 };
    const header = renderBoard({ ...boardModel, stage: "READY" }, new Set(), [], theme).nodes[0];
    const nodes = descendants(header);
    const count = findLabel(nodes, "Done 1");
    const segment = nodes.find(node => node.nodes.includes(findLabel(nodes, "DONE")));
    assert.equal(segment.nodes.find(node => node.props.h === 2).props.bg, ansi2);
    assert.equal(count.props.bg, fill, "badge fill is opaque over chrome");
    assert.ok(contrast(count.props.text_color, count.props.bg) >= 4.5, "Done count text");
    for (const text of ["READY", "DONE"]) {
      assert.ok(contrast(findLabel(nodes, text).props.text_color, theme.chrome) >= 4.5, text);
    }
  }
  const empty = { ...boardModel, stage: "STANDBY", counts: { ...boardModel.counts, done: 0 } };
  const nodes = descendants(renderBoard(empty, new Set(), [], win98).nodes[0]);
  const count = findLabel(nodes, "Done 0");
  assert.deepEqual([count.props.bg, count.props.text_color], [win98.raised, win98.muted]);
  assert.ok(contrast(findLabel(nodes, "DONE").props.text_color, win98.chrome) >= 4.5, "inactive DONE label");
}

function assertDoneContrast(renderBoard, boardModel) {
  const findDoneChip = node => {
    if (typeof node === "string") return null;
    if (node.nodes.some(child => child.nodes?.includes("✓ DONE"))) return node;
    return node.nodes.map(findDoneChip).find(Boolean);
  };
  for (const [theme, expected, fill = theme.done] of [
    [{ done: "#aedbaa", background: "#101419", foreground: "#fff" }, "#000000"],
    [{ done: "#0000ff", background: "#000000", foreground: "#ffffff" }, "#ffffff"],
    [{ done: "#00f", background: "#fff", foreground: "#000" }, "#fff"],
    [{ done: "#0000ffff", background: "#000000", foreground: "#ffffff" }, "#ffffff"],
    [{ done: "#ffffff00", surface: "#000", background: "#000", foreground: "#fff" }, "#fff", "#000000"],
  ]) {
    const tree = renderBoard(boardModel, new Set(), [], theme);
    const chip = findDoneChip(tree);
    assert.equal(chip.props.text_color, expected, theme.done);
    assert.equal(chip.props.bg, fill, theme.done);
  }

  const theme = { done: "#ffffff70", surface: "#000000", hover: "#333333", background: "#000000", foreground: "#ffffff" };
  const tree = renderBoard(boardModel, new Set(), [], theme);
  const body = tree.nodes.find(node => node.props.id === "team-board-scroll");
  const card = body.nodes.find(node => node.props.id === "team-card-t2");
  const chip = findDoneChip(card);
  assert.deepEqual([chip.props.bg, chip.props.text_color], ["#707070", "#ffffff"]);
  card.props.hover(card);
  assert.equal(card.props.bg, theme.hover);
  assert.deepEqual([chip.props.bg, chip.props.text_color], ["#707070", "#ffffff"]);
  const channel = Number.parseInt(chip.props.bg.slice(1, 3), 16) / 255;
  const luminance = ((channel + 0.055) / 1.055) ** 2.4;
  const contrast = 1.05 / (luminance + 0.05);
  assert.ok(contrast >= 4.5, "white text on the composited gray fill");
}

async function checkBoardRendering(hostStub, boardModel) {
  // A dedicated URL keeps the stubbed module instance out of other imports of main.js.
  const boardUrl = new URL("../mods/team-board/main.js?avatar-frame-test", import.meta.url).href;
  if (nodeModule.registerHooks) {
    const hooks = nodeModule.registerHooks({ resolve: boardHostResolver(boardUrl, hostStub) });
    try {
      const { renderBoard, default: TeamBoard } = await import(boardUrl);
      const { commands } = await import(hostStub);
      assertBoardRendering(renderBoard, boardModel, commands);
      assertDoneHeaderContrast(renderBoard, boardModel);
      assertDonePalette(renderBoard, boardModel);
      assertDoneContrast(renderBoard, boardModel);
      assertDoneTimer(TeamBoard);
    } finally {
      hooks.deregister();
    }
    return;
  }
  // The asynchronous loader lives only as long as the child process.
  const loader = `
    export const resolve = (${boardHostResolver})(${JSON.stringify(boardUrl)}, ${JSON.stringify(hostStub)});
  `;
  const loaderUrl = "data:text/javascript," + encodeURIComponent(loader);
  const child = `
    import assert from "node:assert/strict";
    const { renderBoard, default: TeamBoard } = await import(${JSON.stringify(boardUrl)});
    const { commands } = await import(${JSON.stringify(hostStub)});
    const boardModel = JSON.parse(process.argv[1]);
    (${assertBoardRendering})(renderBoard, boardModel, commands);
    (${assertDoneHeaderContrast})(renderBoard, boardModel);
    (${assertDonePalette})(renderBoard, boardModel);
    (${assertDoneContrast})(renderBoard, boardModel);
    (${assertDoneTimer})(TeamBoard);
  `;
  const args = nodeModule.register
    ? ["--input-type=module", "--eval", `import { register } from "node:module"; register(${JSON.stringify(loaderUrl)}); ${child}`]
    : ["--loader", loaderUrl, "--input-type=module", "--eval", child];
  execFileSync(process.execPath, [...args, JSON.stringify(boardModel)], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
}

test("renderBoard uses 68×68 avatar frames, distinguishes DONE from IDLE and acknowledges completion", async () => {
  const hostStub = "data:text/javascript," + encodeURIComponent(`
    function view(kind) {
      const node = { kind, nodes: [], props: {} };
      const proxy = new Proxy(node, {
        get(target, key) {
          if (key in target) return target[key];
          return (value) => {
            if (key === "child") target.nodes.push(value);
            else if (key === "children") target.nodes.push(...value);
            else target.props[key] = value;
            return proxy;
          };
        },
      });
      return proxy;
    }
    export class View {}
    export const div = () => view("div"), h_flex = div, v_flex = div;
    export const Avatar = { new: () => view("avatar") };
    export const AvatarFallback = { new: () => view("fallback") };
    export const AvatarImage = { new: () => view("image") };
    export const commands = [];
    export const run = (...args) => commands.push(args);
    export const agents = null, appHome = null, checking = null, exec = null, home = null, panes = null,
      readTextFile = null, spaces = null, terminals = null, theme = null, watchFolder = null, window = null;
  `);
  const lead = terminal("t1", { "herdr.role": "lead" }, { status: "idle" });
  const done = { ...worker("t2", "coder", "done"), turn: 4 };
  await checkBoardRendering(hostStub, model([lead, done, worker("t3", "coder", "working")], {
    panes: [{ terminal: "t2", pane: "p2", tab: "tab1" }],
  }));
});

test("all live workers occupy exactly one slot or ad hoc row, including overflow and retired duties", () => {
  const terminals = [
    worker("t2", "coder", "idle", { "herdr.worker_model": "gpt-6.2-sol", "herdr.worker_effort": "max" }),
    worker("t3", "coder", { app: "codex", state: "done" }), worker("t4", "coder", null),
    worker("t5", null, "blocked", { "herdr.worker_role": "review" }), worker("t6", "retired", "idle"),
    { ...worker("t7", "coder", "blocked"), state: "finished" },
    worker("t8", "coder", "blocked", { "herdr.space": "elsewhere" }), terminal("t9"),
  ];
  const panes = [{ terminal: "t2", pane: "p1", tab: "tab1" }, { terminal: "t3", pane: "p2", tab: "tab2" }];
  const agents = [{ address: "t2", status: "working" }];
  const result = model(terminals, { panes, agents });
  const coder = result.duties.find(d => d.name === "coder");
  assert.equal(result.liveWorkers, 5);
  assert.deepEqual([coder.occupied, coder.capacity], [3, 2]);
  assert.deepEqual(coder.slots.map(s => [s.label, s.address, s.state, s.placement]), [
    ["CODER #1", "t2", "working", "pane"], ["CODER #2", "t3", "done", "tab"],
    ["CODER #3", "t4", "spawning", "peek"],
  ]);
  const first = coder.slots[0];
  assert.equal(first.tier, "default");
  assert.equal(first.role, "write");
  assert.equal(first.model, "gpt-6.2-sol");
  assert.equal(first.effort, "max");
  assert.equal(first.avatar, board.avatarPath("gpt", "working"));
  assert.equal(result.duties.find(d => d.name === "retired").slots[0].address, "t6");
  assert.deepEqual(result.adhocWorkers.map(w => [w.address, w.state, w.role]), [["t5", "blocked", "review"]]);
});

test("worker status accepts host words or core reports; a missing report is spawning", () => {
  const t = worker("t1", "coder", null);
  for (const [fields, state] of [
    [{ status: { app: "codex" } }, "spawning"], [{ report: { state: "error" } }, "error"],
    [{ state: "error" }, "error"], [{ status: "idle" }, "idle"], [{ status: "blocked" }, "blocked"],
  ]) {
    assert.equal(model([{ ...t, ...fields }]).duties[1].slots[0].state, state);
  }
});

test("empty slots list eligible idle or done borrowers in configured duty order", () => {
  const teamConfig = { duties: {
    pm: { tier: "review", fallback: ["audit", "reviewer"] }, coder: { slots: 2 }, reviewer: { tier: "review" },
  } };
  const review = { "herdr.worker_role": "review" };
  const terminals = [worker("t1", "reviewer", "idle", review), worker("t2", "audit", "done", review),
    worker("t3", "reviewer", "blocked", review), worker("t4", "reviewer", "working", review),
    worker("t5", "audit", "idle", { "herdr.worker_role": "write" }), worker("t6", null, "idle", review),
    worker("t7", "reviewer", null, review), worker("t8", "coder", "idle", review)];
  const result = model(terminals.map(t => ({ ...t, cwd:"/repo" })), { teamConfig });
  assert.deepEqual(result.duties[0].slots[0].candidates, [
    { address: "t2", duty: "audit" }, { address: "t1", duty: "reviewer" },
  ]);
  assert.deepEqual(result.duties[1].slots[1].candidates, []);
  assert.equal(result.duties[2].slots[0].candidates, undefined);
});

test("pipeline priority follows blocked, review, execution, ready and standby across live nodes", () => {
  const lead = status => terminal("t1", { "herdr.role": "lead" }, { status });
  const coder = worker("t2", "coder", "working");
  const review = worker("t3", "reviewer", "working");
  const done = worker("t4", "coder", "done");
  for (const [expected, terminals] of [
    ["OFFLINE", [terminal("t1")]], ["STANDBY", [lead("idle")]], ["STANDBY", [worker("t2", "coder", null)]],
    ["READY", [done, lead("idle")]], ["EXECUTING", [coder, done]], ["EXECUTING", [lead("working")]],
    ["EXECUTING", [worker("t7", null, "working")]], ["REVIEWING", [worker("t7", null, "working", { "herdr.worker_role": "review" })]],
    ["REVIEWING", [review, coder, lead("working"), done]], ["BLOCKED", [review, lead("blocked"), coder]],
    ["BLOCKED", [worker("t6", null, "error"), done]],
  ]) assert.equal(model(terminals).stage, expected);
  assert.deepEqual(model([lead("working"), worker("t2", null, null), worker("t3", "pm", "idle"),
    worker("t4", "coder", "error"), done]).counts, { idle: 1, working: 2, blocked: 1, done: 1 });
  assert.deepEqual(model([]).counts, { idle: 0, working: 0, blocked: 0, done: 0 });
});

test("legacy target follows launcher --target and ignores arguments passed to the agent", () => {
  const launch = args => terminal("t1", {}, { cwd: "/workspace", argv: [...launcher, ...args] });
  assert.equal(model([launch(["--target", "/business", "--", "--target", "/agent"])]).lead.target, "/business");
  assert.equal(model([launch(["--", "--target", "/agent"])]).lead.target, "/workspace");
});

test("focusing a real pane selects its tab first; detached terminals open a peek", () => {
  const actions = [];
  const run = (...args) => actions.push(args);
  board.focusTerminal({ address: "t2", pane: "p2", tab: "tab2" }, run);
  board.focusTerminal({ address: "t3", pane: null, tab: "tab3" }, run);
  assert.deepEqual(actions, [
    ["tab.select", { id: "tab2" }], ["pane.focus", { pane: "p2" }], ["terminal.peek", { terminal: "t3" }],
  ]);
});

test("configuration watches follow edits, discard superseded reads and release on close", async () => {
  const { ConfigFile } = await import("../mods/team-board/config.js");
  const reads = [];
  const watches = [];
  const published = [];
  const file = new ConfigFile({
    read(path, on) {
      return new Promise(resolve => reads.push({ path, on, resolve }));
    },
    watch(directory) {
      let wake;
      const pending = new Promise(resolve => { wake = resolve; });
      pending.cancel = () => wake([]);
      watches.push({ directory, wake });
      return pending;
    },
  });
  const spawn = action => action({ notify: () => published.push(file.value) });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  file.select("/one/.herdr", "team.json", null, spawn);
  file.select("/one/.herdr", "team.json", null, spawn);
  assert.equal(reads.length, 1);
  assert.equal(watches[0].directory, "/one/.herdr");
  file.select("/two/.herdr", "team.json", null, spawn);
  reads[1].resolve('{"maxWorkers":9}');
  reads[0].resolve('{"maxWorkers":2}');
  await flush();
  assert.deepEqual(published, [{ maxWorkers: 9 }]);
  watches[1].wake(["/two/.herdr/team.json"]);
  await flush();
  reads[2].resolve("invalid");
  await flush();
  assert.equal(file.value, null);
  assert.ok(file.problem);
  watches[2].wake(["/two/.herdr"]);
  await flush();
  reads[3].resolve(null);
  await flush();
  assert.equal(file.problem, null);
  file.select("/remote/.herdr", "team.json", "lab", spawn);
  assert.equal(reads[4].path, "/remote/.herdr/team.json");
  assert.equal(reads[4].on, "lab");
  assert.equal(watches.length, 4);
  file.close();
  reads[4].resolve('{"maxWorkers":12}');
  await flush();
  assert.equal(file.value, null);
  assert.equal(published.length, 3);
});

test("explicit rosters replace defaults, preserve retired occupants and do not inherit fallbacks", () => {
  const teamConfig = { duties: { "24": { slots: 2, tier: "review" }, pm: { tier: "review" } } };
  const duties = model([worker("t2", "reviewer", "done")], { teamConfig }).duties;
  assert.deepEqual(duties.map(d => d.name), ["pm", "24", "reviewer"]);
  assert.deepEqual(duties[0].fallback, []);
  assert.deepEqual([duties[2].capacity, duties[2].occupied], [0, 1]);
  assert.deepEqual(model([], { teamConfig: { duties: {} } }).duties, []);
});

test("a terminal-level error takes precedence over a stale working report", () => {
  const t = { ...worker("t1", "coder", "working"), state: "error" };
  const result = model([t], { agents: [{ address: "t1", status: "working" }] });
  assert.equal(result.stage, "BLOCKED");
  assert.equal(result.duties[1].slots[0].avatar, board.avatarPath("gpt", "error"));
});

test("absent identity uses the fallback and an unknown hosted program keeps its display name", () => {
  assert.equal(board.avatarPath(undefined, "working"), board.avatarPath("default", "working"));
  const t = terminal("t1", { "herdr.role": "lead" }, { argv: ["node"] });
  const agents = [{ address: "t1", status: "working", program: { key: "agent", name: "Navigator" } }];
  assert.equal(model([t], { agents }).lead.identity.name, "Navigator");
});

test("Windows executable suffixes preserve CLI and legacy Lead identity", () => {
  for (const suffix of ["CMD", "EXE", "bat", "js", "mjs"]) {
    assert.equal(board.agentIdentity({ argv: ["C:\\tools\\Codex." + suffix] }).key, "codex");
  }
  const t = terminal("t1", {}, { argv: ["NODE.EXE", "C:\\bin\\herdr-lead.CMD", "AGY"] });
  assert.equal(model([t]).lead.identity.key, "agy");
});

test("large capacity bounds standby rows and never hides an occupant", () => {
  for (const capacity of [100, 4294967296]) {
    const teamConfig = { duties: { coder: { slots: capacity } } };
    const duty = model([], { teamConfig }).duties.find(d => d.name === "coder");
    assert.equal(duty.capacity, capacity);
    assert.equal(duty.slots.length, 8);
    assert.equal(duty.hiddenStandby, capacity - 8);
    const busy = Array.from({length: 12}, (_, i) => worker("t" + i, "coder", "idle"));
    const staffed = model(busy, { teamConfig }).duties.find(d => d.name === "coder");
    assert.deepEqual(staffed.slots.map(w => w.address), busy.map(t => t.address));
    assert.equal(staffed.hiddenStandby, capacity - 12);
  }
});

test("the project root determines membership while every live managed Worker consumes Space quota", () => {
  const root = "/repo/项目";
  const lead = terminal("lead", {"herdr.role":"lead", "herdr.lead_target":root + "///", "herdr.team_id":"wrong"});
  const local = worker("local", "coder", "idle", {"herdr.team_id":dispatchId(root)});
  const legacy = {...worker("legacy", "retired", "done"), cwd:root + "/sub"};
  const foreign = {...worker("foreign", "coder", "blocked", {"herdr.team_id":"wrong"}), cwd:root};
  const foreignAdHoc = worker("foreign-adhoc", null, "working", {"herdr.team_id":"another"});
  const terminals = [lead, local, legacy, foreign, foreignAdHoc, terminal("shell"),
    terminal("unmanaged", {"herdr.worker_duty":"coder"}),
    {...foreign, state:"finished"}, worker("outside", "coder", "blocked", {"herdr.space":"s2"})];
  const result = model(terminals);
  assert.equal(result.teamId, dispatchId(root));
  assert.equal(result.liveWorkers, 4);
  assert.equal(result.stage, "READY");
  assert.equal(result.duties[1].occupied, 1);
  assert.deepEqual(result.otherTeamWorkers.map(w => w.address), ["foreign", "foreign-adhoc"]);
  assert.deepEqual(result.counts, {idle:1, working:1, blocked:0, done:1});
  const nested = model(terminals, {teamConfig:{teamRoot:root + "/sub/", teamId:"wrong"}});
  assert.equal(nested.teamId, dispatchId(root + "/sub"));
  assert.equal(nested.duties[1].occupied, 0);
  assert.deepEqual(nested.otherTeamWorkers.map(w => w.address), ["local","foreign","foreign-adhoc"]);
});

test("without a Lead the active Space pane supplies the native root for hashing", () => {
  const space = {id:"s1", folder:"C:/old", tabs:[{id:"inactive"}, {id:"active", active:true}]};
  const root = String.raw`C:\Work\Case`;
  const panes = [{tab:"inactive", focused:true, cwd:"C:/wrong"}, {tab:"active", cwd:"C:/unfocused"},
    {tab:"active", focused:true, cwd:root + "/"}];
  const result = model([worker("one","coder","working",{"herdr.team_id":dispatchId(root)})], {space,panes});
  assert.equal(result.teamId, dispatchId(root));
  assert.equal(result.duties[1].occupied, 1);
});

test("one-shot watch rearms through unrelated changes and coalesces edits during a slow read", async () => {
  const { ConfigFile } = await import("../mods/team-board/config.js");
  const reads = [], watches = [], values = [];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const file = new ConfigFile({
    read: () => new Promise(resolve => reads.push(resolve)),
    watch() {
      let wake;
      const watch = new Promise(resolve => { wake = resolve; });
      watches.push(wake);
      watch.cancel = () => wake([]);
      return watch;
    },
  });
  file.select("/project", "team.json", null, action => action({ notify: () => values.push(file.value) }));
  watches[0](["/project/other"]);
  await flush();
  assert.equal(watches.length, 2);
  watches[1](["/project/team.json"]);
  await flush();
  watches[2](["/project"]);
  await flush();
  assert.equal(reads.length, 1);
  reads[0]('{"v":1}');
  await flush();
  assert.equal(reads.length, 2);
  reads[1]('{"v":2}');
  await flush();
  assert.deepEqual(values.at(-1), {v:2});
  file.close();
});

test("explicit models travel with the workload across CLIs and outrank CLI defaults", () => {
  const families = {
    gemini: ["gemini-4-carbon"], gpt: ["GPT-6.2-Sol", "o1", "o3-mini", "o4", "chatgpt-latest"],
    claude: ["claude-sonnet-4-6", "opus", "sonnet-4", "haiku"], deepseek: ["deepseek-r1", "r1", "v3"],
    qwen: ["qwen3", "qwq", "tongyi-max"], grok: ["grok-4", "xai-2"],
    glm: ["glm-5", "chatglm3", "zhipu-4"], kimi: ["kimi-k2", "moonshot-v1"],
    minimax: ["MiniMax-M1", "MiniMax-M2", "MiniMax-Text-01", "minimax/minimax-m1", "minimax/minimax-m2", "abab6.5s"],
    default: ["unlisted-model"],
  };
  for (const [key, ids] of Object.entries(families)) for (const id of ids) {
    const t = worker("w", "coder", "working", { "herdr.worker_model": id });
    const slot = model([t]).duties[1].slots[0];
    assert.equal(slot.identity.name, "Codex");
    assert.equal(slot.modelIdentity.key, key, id);
    assert.equal(slot.model, id);
    assert.equal(slot.avatar, board.avatarPath(key, "working"));
  }
  for (const [cli, key] of Object.entries({ agy:"gemini", codex:"gpt", claude:"claude", qodercli:"qwen",
    opencode:"default", hermes:"default", cursor:"default", custom:"default" })) {
    const t = worker("w", null, "done", { "herdr.worker_cli":cli });
    assert.equal(model([t]).adhocWorkers[0].modelIdentity.key, key);
  }
});

test("lead models resolve in label, foreground/launch arguments, report and title order", () => {
  const t = terminal("t1", { "herdr.role":"lead", "herdr.lead_cli":"OpenCode.EXE" }, {
    foreground:{ argv:["opencode", "-m", "deepseek/r1"] }, argv:["opencode","--model","glm-5"],
    title:"Studio • Gemini 4 Carbon", report:{model:"kimi-k2"}, status:{model:"qwen3"},
  });
  const lead = (changes, agent = {}) => model([{...t, ...changes}], {agents:[{address:"t1", ...agent}]}).lead;
  const labels = {...t.labels, "herdr.lead_model":"gpt-6.2-astra"};
  assert.equal(lead({labels}).modelIdentity.key, "gpt");
  assert.equal(lead({labels, foreground:null, argv:[]}).modelIdentity.key, "gpt");
  assert.equal(lead({}).modelIdentity.key, "deepseek");
  assert.equal(lead({foreground:null}).model, "glm-5");
  assert.equal(lead({foreground:null, argv:["opencode","--model=opus"]}).modelIdentity.key, "claude");
  assert.equal(lead({foreground:null, argv:[]},{model:"grok-4"}).model, "grok-4");
  assert.equal(lead({foreground:null, argv:[]}).model, "kimi-k2");
  assert.equal(lead({foreground:null, argv:[],report:null}).model, "qwen3");
  for (const [title, id] of [["Studio • Gemini 4 Carbon","Gemini 4 Carbon"], ["Model GPT-6.2-Sol","GPT-6.2-Sol"],
    ["Active: claude-sonnet-4-6","claude-sonnet-4-6"], ["Chat [deepseek-r1]","deepseek-r1"],
    ["Studio • MiniMax-M2","MiniMax-M2"], ["Model minimax/minimax-m2","minimax/minimax-m2"], ["Chat [abab6.5s]","abab6.5s"]]) {
    assert.equal(lead({foreground:null,argv:[],report:null,status:null,title}).model,id);
  }
});

test("a worker identified only in another project cannot become the active team", () => {
  const lead = terminal("lead", {"herdr.role":"lead","herdr.lead_target":"/project"});
  const other = {...worker("other", "coder", "blocked", {"herdr.team_id":"elsewhere"}), cwd:"/other"};
  const current = {...worker("local", "coder", "idle"), cwd:"/project/sub"};
  assert.equal(model([lead, other, current]).liveWorkers, 2);
  assert.deepEqual(model([lead, other]).otherTeamWorkers.map(w => w.address), ["other"]);
  assert.equal(model([lead, other, current]).stage, "STANDBY");
});

test("legacy Lead launchers forward model options; worker prompt arguments stay opaque", () => {
  const lead = terminal("t1", {}, {argv: [...launcher, "--target", "/repo", "--", "--model", "kimi-k2"]});
  assert.equal(model([lead]).lead.modelIdentity.key, "kimi");
  const w = {...worker("w", null, "done"), argv:["codex","--","--model","kimi-k2"]};
  assert.equal(model([w]).adhocWorkers[0].modelIdentity.key, "gpt");
  assert.equal(board.agentIdentity({foreground:{argv:["node.exe","C:\\tools\\cursor-agent.JS"]}}).key, "cursor");
});

const dispatchId = root => createHash("sha256").update(root).digest("hex").slice(0, 12);

test("team IDs match dispatcher UTF-8 SHA-256, including multi-block paths and padding boundaries", () => {
  for (const root of ["", "/", "/work/星河/🚀/e\u0301", "C:\\Dev\\Case", "/invalid/\ud800",
    ...[55, 56, 63, 64, 65, 119, 120, 128, 1025].map(n => "/".padEnd(n, "x"))]) {
    assert.equal(board.computeTeamId(root), dispatchId(root), root);
  }
});

test("without an effective model label the last CLI model override before the prompt wins", () => {
  const base = worker("t1", null, "working", {"herdr.worker_model":"  "});
  const argv = ["codex", "-m", "gemini-pro", "--model=qwen3", "--model", "claude-sonnet", "--", "-m", "kimi"];
  for (const fields of [{argv}, {argv:["codex", "-m", "gpt"], foreground:{argv}},
    {argv:["codex", "-m", "gemini", "--model=claude-sonnet"]}]) {
    const w = model([{...base, ...fields}]).adhocWorkers[0];
    assert.deepEqual([w.model, w.modelIdentity.name], ["claude-sonnet", "Claude"]);
  }
});

test("folder watcher matches Windows drive paths by component across slash, case and trailing separators", async () => {
  const {ConfigFile} = await import("../mods/team-board/config.js");
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let wake, reads = 0;
  const file = new ConfigFile({
    read: async () => JSON.stringify({revision: ++reads}),
    watch() {
      const event = new Promise(resolve => { wake = resolve; });
      event.cancel = () => wake([]);
      return event;
    },
  });
  file.select("C:/Repo/.herdr/", "team.json", null, action => action({notify() {}}));
  await flush();
  for (const [path, expected] of [
    [String.raw`C:\repo\.herdr\team.json.old`, 1], [String.raw`C:\repo\.herdr\team.json`, 2],
    ["c:/REPO/.HERDR/", 3], ["C:/Repo/.herdr/team.json/", 4],
  ]) {
    wake([path]);
    await flush();
    assert.equal(file.value.revision, expected, path);
  }
  file.close();
});

test("fallback requires the same normalized directory for write and review roles", () => {
  const teamConfig = {duties:{coder:{fallback:["ops"]}, ops:{slots:1}}};
  const cases = [
    ["ok","true","/repo/"], ["sub","true","/repo/src/"], ["legacy",undefined,"/repo"],
    ["dot","true","/repo//src/../."], ["sibling","true","/repo-worktree"],
    ["denied","false","/repo"], ["unknown","unknown","/repo"], ["empty","","/repo"],
    ["bool",true,"/repo"], ["null",null,"/repo"], ["no-cwd","true",null],
    ["outside","true","/repo-other"], ["traversal","true","/repo/../other"], ["relative","true","repo"],
  ];
  const terminals = cases.map(([id, capability, cwd]) => ({
    ...worker(id, "ops", "idle", {"herdr.worker_role":"write",
      ...(capability !== undefined && {"herdr.worker_can_write":capability})}), cwd,
    ...(id === "legacy" && {argv:["codex", "-s", "workspace-write"]}),
  }));
  const candidates = options => model(terminals, {teamConfig, ...options}).duties[0].slots[0].candidates.map(c => c.address);
  assert.deepEqual(candidates({}), ["ok","legacy","dot"]);
  assert.deepEqual(candidates({space:{id:"s1"}}), []);
  const review = {...worker("r","ops","done",{"herdr.worker_role":"review","herdr.worker_can_write":"false"}), cwd:"/repo/sub"};
  const options = {teamConfig:{duties:{pm:{tier:"review",fallback:["ops"]}}}};
  assert.deepEqual(model([review], options).duties[0].slots[0].candidates, []);
  assert.deepEqual(model([{...review, cwd:"/repo/"}], options).duties[0].slots[0].candidates, [{address:"r",duty:"ops"}]);
});

test("project config follows the nearest loaded file, falls back to the target, and ignores stale canonical roots", async () => {
  const {ProjectConfig} = await import("../mods/team-board/config.js");
  const files = new Map([["/link/nested/.herdr/team.json", '{"maxWorkers":7,"teamRoot":"/forged"}']]);
  const lookedUp = [];
  const canon = new Map();
  const config = new ProjectConfig({
    read: async path => { lookedUp.push(path); return files.get(path) ?? null; },
    watch: () => { throw Error("remote test must not watch"); },
    resolveRoot: (root, machine) => new Promise(resolve => { assert.equal(machine,"lab"); canon.set(root, resolve); }),
  });
  const spawn = action => action({ notify() {} });
  const select = (cwd, target) => config.select(cwd, target, "lab", spawn);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  select("/link/nested/src", "/link/");
  await flush();
  let snapshot = select("/link/nested/src", "/link/");
  assert.deepEqual(lookedUp, ["/link/nested/src/.herdr/team.json","/link/nested/.herdr/team.json","/link/.herdr/team.json"]);
  assert.equal(snapshot.maxWorkers, 7);
  canon.get("/link/nested")("/physical/nested");
  await flush();
  snapshot = select("/link/nested/src", "/link/");
  assert.equal(snapshot.teamRoot, "/physical/nested");
  assert.equal(model([], {teamConfig:snapshot}).teamId, dispatchId("/physical/nested"));
  select("/different", "/next/");
  await flush();
  canon.get("/next")("/physical/next");
  canon.get("/link")("/late");
  await flush();
  const fallback = select("/different", "/next/");
  assert.equal(fallback.teamRoot, "/physical/next");
  assert.equal(model([], {teamConfig:fallback}).duties[1].capacity, 2);
  config.close();
});

test("physical project root matches dispatch through a symlink and a not-yet-created descendant", async t => {
  if (process.platform === "win32") return t.skip("POSIX physical-directory command");
  const {resolveProjectRoot} = await import("../mods/team-board/config.js");
  const {execFile} = await import("node:child_process");
  const {realpathSync} = await import("node:fs");
  const {tmpdir} = await import("node:os");
  const run = (program, args, {cwd}) => new Promise(resolve => {
    execFile(program, args, {cwd}, (error, stdout) => resolve({code:error ? 1 : 0, stdout}));
  });
  const logical = process.platform === "darwin" ? "/tmp" : tmpdir();
  const missing = logical + "/not-yet-created-team-board-root";
  assert.equal(await resolveProjectRoot(logical, null, run), realpathSync(logical));
  assert.equal(await resolveProjectRoot(missing, null, run), realpathSync(logical) + "/not-yet-created-team-board-root");
});

test("fallback through a directory alias agrees with dispatcher reuseCandidates", async t => {
  const { ProjectConfig } = await import("../mods/team-board/config.js");
  const { summarizeTeam } = await import("../src/worker.mjs");
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const base = mkdtempSync(join(tmpdir(), "board-cwd-"));
  t.after(() => rmSync(base, {recursive:true, force:true}));
  const target = join(base, "project"), alias = join(base, "alias"), sub = join(target, "sub");
  mkdirSync(sub, {recursive:true});
  symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  const workersConfig = {tiers:{review:{role:"review"}}};
  const duties = {pm:{slots:1, tier:"review", fallback:["ops"]}, ops:{slots:2, tier:"review", fallback:[]}};
  const team = {duties, teamRoot:realpathSync(target), teamId:dispatchId(realpathSync(target))};
  const terminals = [alias, sub].map((cwd, i) => ({...worker("t" + i, "ops", "done",
    {"herdr.worker_role":"review","herdr.worker_tier":"review","herdr.team_id":team.teamId}), cwd}));
  const expected = summarizeTeam(team, workersConfig, terminals, target).duties.pm.fallbackCandidates;
  assert.deepEqual(expected.map(w => w.address), ["t0"]);
  const config = new ProjectConfig({read:async () => JSON.stringify({duties}), resolveRoot:async p => realpathSync(p)});
  t.after(() => config.close());
  const tasks = [];
  const select = () => config.select(target, target, "lab", task => tasks.push(task({notify() {}})), [alias,sub]);
  select();
  await Promise.all(tasks);
  const teamConfig = select();
  const result = model(terminals, {space:{...space,folder:target}, teamConfig, workersConfig});
  assert.deepEqual(result.duties[0].slots[0].candidates.map(w => w.address), expected.map(w => w.address));
});

test("legacy membership uses canonical directory boundaries, independently of Space quota", () => {
  for (const [root, inside, sibling] of [["/project", "/project/sub", "/project-dev"],
    ["/", "/sub", "C:/other"], ["C:\\Work", "c:/WORK/src", "c:/workbench"]]) {
    const terminals = [root, inside, sibling, null, "../relative"].map((cwd, i) =>
      ({...worker("w" + i, "coder", i < 2 ? "idle" : "blocked"), cwd}));
    const result = model(terminals, {teamConfig:{teamRoot:root}});
    assert.equal(result.liveWorkers, 5);
    assert.deepEqual(result.duties[1].slots.map(w => w.address), ["w0","w1"]);
    assert.deepEqual(result.otherTeamWorkers.map(w => w.address), ["w2","w3","w4"]);
    assert.equal(result.stage, "STANDBY");
  }
  const physicalPaths = new Map([["/outside/alias", "/repo/worktree"], ["/repo/escape", "/elsewhere"]]);
  const ts = [...physicalPaths.keys()].map((cwd, i) => ({...worker("w" + i, null, "idle"), cwd}));
  const result = model(ts, {teamConfig:{teamRoot:"/repo", physicalPaths}});
  assert.deepEqual(result.adhocWorkers.map(w => w.address), ["w0"]);
  assert.deepEqual(result.otherTeamWorkers.map(w => w.address), ["w1"]);
});

test("a terminal back at a shell retains its seat but cannot be borrowed", () => {
  const teamConfig = {duties:{pm:{tier:"review", fallback:["ops"]}, ops:{tier:"review"}}};
  const live = {...worker("agent","ops","idle", {"herdr.worker_role":"review"}), argv:["claude"]};
  const shells = ["sh","bash","zsh","fish","dash","ksh","csh","tcsh","nu","pwsh","powershell","cmd"];
  const terminals = [live, ...shells.map(name => ({...live,address:name,status:"done",foreground:{argv:["/bin/" + name]}})),
    {...live,address:"login",foreground:{name:"-zsh"}}, {...live,address:"win",foreground:{argv:["C:\\bin\\CMD.EXE"]}},
    {...live,address:"program",program:{shell:true}}, {...live,address:"launch",argv:["bash","-l"]}];
  const result = model(terminals, {teamConfig});
  assert.equal(result.liveWorkers, terminals.length);
  assert.equal(result.duties[1].occupied, terminals.length);
  assert.deepEqual(result.duties[0].slots[0].candidates.map(w => w.address), ["agent"]);
});

test("model option scanning skips opaque values and yields to effective labels", () => {
  const slot = (argv, labels = {}, extra = {}) => model([{...worker("w", "coder", "idle", labels), argv, ...extra}])
    .duties[1].slots[0];
  for (const option of ["-i","--interactive","-p","--prompt","-c","--config","--cwd","-C",
    "--add-dir","--target","-s","--sandbox","--permission-mode","--effort","-prompt-interactive"]) {
    assert.equal(slot(["agy","--model=gemini-pro",option,"--model=claude-sonnet"]).model, "gemini-pro", option);
    assert.equal(slot(["agy",option,"--model=claude-sonnet"]).model, null, option);
  }
  assert.equal(slot(["agy","-i","--","--model=qwen3","--","--model=grok"]).model, "qwen3");
  const foreground = {argv:["codex","--model","gpt-6"]};
  assert.equal(slot(["agy","-m","gemini"], {"herdr.worker_model":"  deepseek-r1  "}, {foreground}).model,"deepseek-r1");
  assert.equal(slot(["agy","-m","gemini"], {"herdr.worker_model":" ", "herdr.lead_model":"kimi-k2"}, {foreground}).model,"kimi-k2");
});

test("fallback write evidence matches the dispatcher for actual launch options and missing labels", async () => {
  const {summarizeTeam} = await import("../src/worker.mjs");
  const {realpathSync} = await import("node:fs");
  const teamRoot = realpathSync(".");
  const teamConfig = {teamRoot, teamId:dispatchId(teamRoot), duties:{
    coder:{slots:1,tier:"default",fallback:["ops"]}, ops:{slots:1,tier:"default",fallback:[]},
  }};
  const workersConfig = {tiers:{default:{role:"write"}}};
  const cases = [
    [true, ["codex","-s","workspace-write"]], [true, ["codex","--sandbox=danger-full-access"]],
    [true, ["codex","-c",'sandbox_mode="workspace-write"']], [true, ["codex","--yolo"]],
    [true, ["claude","--permission-mode","acceptEdits","--disallowedTools","Agent,Task,Workflow"]],
    [true, ["agy","-mode","auto","-i","--mode=plan"]],
    [true, ["agy","--dangerously-skip-permissions=true"]],
    [false, ["codex"]], [false, ["codex","-s","read-only"]],
    [false, ["codex","--sandbox","read-only","--yolo"]], [false, ["codex","--sandbox=read-only"]],
    [false, ["codex","-s","workspace-write","-c","sandbox_mode=read-only"]],
    [false, ["codex","--yolo","--unknown-policy"]], [false, ["codex","--yolo","review"]],
    [false, ["codex","-m","--yolo"]], [false, ["codex","--","-s","workspace-write"]],
    [false, ["claude","--permission-mode","plan"]], [false, ["claude","--permission-mode=dontAsk"]],
    [false, ["claude","--permission-mode","auto","--disallowedTools","Write"]],
    [false, ["agy","-i","--dangerously-skip-permissions"]], [false, ["agy","-mode=plan"]],
    [false, ["agy","-dangerously-skip-permissions","-dangerously-skip-permissions=false"]],
    [false, ["other","--sandbox","workspace-write"]], [false, ["bash","-c","codex --yolo"]],
    [false, undefined], [true, undefined, "true"], [false, ["codex","--yolo"], "unknown"],
    [false, ["codex","--sandbox=read-only"], "true"],
  ];
  const terminals = cases.map(([,argv,tag],i) => ({...worker("w"+i, "ops","done",{
    "herdr.worker_role":"write","herdr.worker_cli":argv?.[0] ?? "codex",
    ...(tag !== undefined && {"herdr.worker_can_write":tag})}), cwd:teamRoot, argv}));
  const expected = terminals.filter((_, i) => cases[i][0]).map(t => t.address);
  const dispatched = summarizeTeam(teamConfig,workersConfig,terminals).duties.coder.fallbackCandidates;
  assert.deepEqual(dispatched.map(w => w.address), expected);
  const board = model(terminals,{teamConfig, workersConfig, space:{...space,folder:teamRoot}});
  assert.deepEqual(board.duties[0].slots[0].candidates.map(w => w.address), expected);
});

test("project directory resolution includes legacy ad hoc workers without pulling in unrelated terminals", async t => {
  const { ProjectConfig } = await import("../mods/team-board/config.js");
  const paths = new Map([["/repo", "/repo"], ["/alias", "/repo/src"], ["/external", "/other"]]);
  const config = new ProjectConfig({read:async () => null, resolveRoot:async path => {
    assert.ok(paths.has(path), path);
    return paths.get(path);
  }});
  t.after(() => config.close());
  const input = {space, terminals:[
    {...worker("legacy", null, "idle"), cwd:"/alias"},
    {...worker("outside", null, "idle"), cwd:"/external"},
    terminal("shell", {}, {cwd:"/unmanaged"}),
    {...worker("finished", null, "idle"), cwd:"/finished", state:"finished"},
  ]};
  const context = board.projectContext(input);
  const tasks = [];
  const select = () => config.select(context.activeCwd, context.targetCwd, "lab",
    action => tasks.push(action({notify() {}})), context.workerCwds);
  select();
  await Promise.all(tasks);
  const result = board.buildTeamBoardModel({...input, teamConfig:select()}, context);
  assert.deepEqual(result.adhocWorkers.map(w => w.address), ["legacy"]);
  assert.deepEqual(result.otherTeamWorkers.map(w => w.address), ["outside"]);
});

test("write evidence strips only exe and cmd suffixes", () => {
  const teamConfig = {duties:{coder:{fallback:["ops"]}, ops:{slots:6}}};
  const commands = ["codex", "/bin/CODEX.EXE", "C:\\bin\\Codex.CmD", "codex.BAT", "codex.js", "codex.mjs"];
  const terminals = commands.map((cmd, i) => ({
    ...worker("w" + i, "ops", "idle", {"herdr.worker_role":"write"}), argv:[cmd, "-s", "workspace-write"],
  }));
  const [coder, ops] = model(terminals, {teamConfig}).duties;
  assert.equal(ops.occupied, 6);
  assert.deepEqual(coder.slots[0].candidates.map(w => w.address), ["w0","w1","w2"]);
});

test("an inferred review role is displayed but only a labeled reviewer is eligible for fallback", () => {
  const teamConfig = {duties:{pm:{tier:"review", fallback:["ops"]}, ops:{tier:"review", slots:2}}};
  const inferred = worker("old", "ops", "done", {"herdr.worker_tier":"review"});
  const explicit = worker("new", "ops", "done", {"herdr.worker_tier":"review", "herdr.worker_role":"review"});
  const [pm, ops] = model([inferred, explicit], {teamConfig}).duties;
  assert.deepEqual(ops.slots.map(w => [w.address, w.role]), [["old","review"],["new","review"]]);
  assert.deepEqual(pm.slots[0].candidates, [{address:"new", duty:"ops"}]);
});

test("worker write evidence follows native basename separators on each platform", () => {
  const teamConfig = {duties:{coder:{fallback:["ops"]}, ops:{slots:1}}};
  for (const cmd of [String.raw`/opt/agents/vendor\codex`, String.raw`C:\bin\Codex.CMD`,
    String.raw`\\server\share\codex`, "/bin/codex/", "C:codex"]) {
    const t = {...worker("w", "ops", "idle", {"herdr.worker_role":"write", "herdr.worker_cli":cmd}),
      argv:[cmd, "-s", "workspace-write"]};
    const guessed = /^[A-Za-z]:\\|^\\\\/.test(cmd) || process.platform === "win32" ? win32 : posix;
    for (const [platform, path] of [["linux", posix], ["macos", posix], ["windows", win32], [undefined, guessed]]) {
      const [coder] = model([t], {teamConfig, platform}).duties;
      const recognized = path.basename(cmd).toLowerCase().replace(/\.(exe|cmd)$/, "") === "codex";
      assert.deepEqual(coder.slots[0].candidates.map(w => w.address), recognized ? ["w"] : [], `${platform}: ${cmd}`);
    }
  }
});

test("CLI identity, legacy leads, model options and shell detection use the board platform", () => {
  const cmd = String.raw`/opt/agents/vendor\codex`;
  const shell = String.raw`/opt/agents/vendor\bash`;
  const wrapper = String.raw`/opt/agents/vendor\herdr-lead`;
  const t = {...worker("w", "ops", "idle", {"herdr.worker_role":"review", "herdr.worker_cli":cmd}),
    argv:[cmd, "--remote", "--model=qwen3"], foreground:{argv:[shell]}};
  const teamConfig = {duties:{pm:{tier:"review", fallback:["ops"]}, ops:{tier:"review"}}};
  for (const platform of ["macos", "windows"]) {
    const windows = platform === "windows";
    const result = model([t, terminal("lead", {}, {argv:[wrapper, "agy"]})], {platform, teamConfig});
    const slot = result.duties[1].slots[0];
    assert.equal(slot.identity.key, windows ? "codex" : "unknown");
    assert.equal(slot.model, windows ? null : "qwen3");
    assert.equal(result.lead?.address ?? null, windows ? "lead" : null);
    assert.deepEqual(result.duties[0].slots[0].candidates.map(w => w.address), windows ? [] : ["w"]);
  }
});

const remoteCases = [
  {viewer:"windows", cwd:"/srv/project", cmd:String.raw`/opt/agents/vendor\codex`, key:"unknown"},
  {viewer:"macos", cwd:String.raw`C:\project`, cmd:String.raw`C:\bin\Codex.CMD`, key:"codex"},
];
for (const {viewer, cwd, cmd, key} of remoteCases) {
  test(`remote Space uses its own directory syntax for ${cmd} in a ${viewer} window`, () => {
    const teamConfig = {duties:{coder:{fallback:["ops"]}, ops:{slots:1}}};
    const t = {...worker("lab/w", "ops", "idle", {"herdr.worker_role":"write", "herdr.worker_cli":cmd}),
      cwd, argv:[cmd, "-s", "workspace-write"]};
    for (const folder of [cwd, ""]) {
      const remote = {...space, id:"lab/s1", machine:"lab", folder};
      const result = model([t], {space:remote, platform:viewer, teamConfig:{...teamConfig,teamRoot:cwd}});
      const slot = result.duties[1].slots[0];
      assert.equal(slot.identity.key, key);
      assert.equal(slot.canWrite, key === "codex");
      assert.deepEqual(result.duties[0].slots[0].candidates.map(w => w.address), key === "codex" ? ["lab/w"] : []);
    }
  });
}

test("remote Space with no directory hints uses the absolute launch path, never the viewer OS", () => {
  const remote = {...space, id:"lab/s1", machine:"lab", folder:""};
  for (const [cmd, key] of [[String.raw`/opt/agents/vendor\codex`, "unknown"],
    [String.raw`\\host\share\codex`, "codex"], [String.raw`C:\bin\Codex.CMD`, "codex"]]) {
    const lead = terminal("lab/lead", {"herdr.role":"lead"}, {argv:[cmd]});
    for (const platform of ["windows", "macos"]) {
      assert.equal(model([lead], {space:remote, platform}).lead.identity.key, key, cmd);
    }
  }
});
