import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initTeamConfig, loadTeamConfig, loadWorkersConfig } from "../src/config.mjs";
import { resolveWorkerSpawnSpec, summarizeTeam } from "../src/worker.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const template = readFileSync(join(repoRoot, "team.json"), "utf8");
const workersConfig = loadWorkersConfig({ repoRoot, userConfigPath: null });

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "herdr-team-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const homeDir = join(root, "home");
  for (const dir of [project, homeDir]) mkdirSync(dir);
  function writeTeam(dir, contents = template) {
    mkdirSync(join(dir, ".herdr"), { recursive: true });
    writeFileSync(join(dir, ".herdr", "team.json"), contents);
  }
  const load = (options = {}) => loadTeamConfig({ repoRoot, workersConfig, targetDir: project, homeDir, ...options });
  const cli = (...args) => spawnSync(process.execPath, [join(repoRoot, "bin", "herdr-lead.mjs"), ...args], {
    cwd: project, env: { HOME: homeDir, USERPROFILE: homeDir, PATH: dirname(process.execPath) },
    encoding: "utf8", timeout: 5000,
  });
  return { root, homeDir, project, load, cli, writeTeam };
}

test("team schema rejects unknown fields at either level and never substitutes the template for invalid JSON", (t) => {
  const f = fixture(t);
  for (const field of ["cmd", "args", "env", "cwd", "model", "effort", "role", "script", "unknown", "__proto__"]) {
    for (const level of ["top", "duty"]) {
      const team = JSON.parse(template);
      Object.defineProperty(level === "top" ? team : team.duties.coder, field, { value: "bad", enumerable: true });
      f.writeTeam(f.project, JSON.stringify(team));
      assert.throws(() => f.load(), /unknown field/, level + "." + field);
    }
  }
  f.writeTeam(f.project, "{");
  assert.throws(() => f.load(), /Invalid JSON.*team.json/);
});

test("team validates capacities, duty names, local tier references, fallback order and guide boundaries", (t) => {
  const f = fixture(t);
  for (const [fields, error] of [
    [{ version: 2 }, /version/], [{ duties: {} }, /duties/], [{ duties: { "Bad Name": {} } }, /duty name/],
    [{ maxWorkers: 0 }, /maxWorkers/], [{ maxWorkers: 2 ** 53 }, /maxWorkers/],
    [{ guide: "../guide.md" }, /guide/], [{ guide: f.root }, /guide/], [{ guide: null }, /guide/],
  ]) {
    f.writeTeam(f.project, JSON.stringify({ ...JSON.parse(template), ...fields }));
    assert.throws(() => f.load(), error);
  }
  for (const [fields, error] of [
    [{ slots: 1.2 }, /slots/], [{ tier: "missing" }, /tier/], [{ allowedTiers: [] }, /allowedTiers/],
    [{ allowedTiers: ["default", "missing"] }, /allowedTiers/], [{ allowedTiers: ["fast"] }, /allowedTiers/],
    [{ allowedTiers: null }, /allowedTiers/], [{ when: " " }, /when/],
    [{ fallback: ["coder"] }, /fallback/], [{ fallback: ["none"] }, /fallback/],
    [{ fallback: ["pm", "pm"] }, /fallback/], [{ fallback: null }, /fallback/],
  ]) {
    const team = JSON.parse(template);
    Object.assign(team.duties.coder, fields);
    f.writeTeam(f.project, JSON.stringify(team));
    assert.throws(() => f.load(), error);
  }
});

test("team lookup prefers cwd, walks only up to the target, then falls back to the bundled roster", (t) => {
  const f = fixture(t);
  const sub = join(f.project, "sub");
  const child = join(sub, "child");
  const outside = join(f.root, "other");
  mkdirSync(child, { recursive: true });
  mkdirSync(outside);
  f.writeTeam(f.root, "{}"); // An invalid ancestor beyond the target must never be loaded.
  const bundled = f.load({ cwd: child });
  assert.equal(bundled.teamRoot, f.project);
  assert.equal(bundled.source, "bundled");
  assert.equal(bundled.guidePath, null);
  assert.match(bundled.teamId, /^[a-f0-9]{12}$/);
  assert.deepEqual(Object.keys(bundled.duties), ["coder", "pm", "reviewer"]);
  assert.deepEqual(Object.values(bundled.duties).map(({ slots }) => slots), [2, 1, 1]);
  f.writeTeam(f.project);
  writeFileSync(join(f.project, ".herdr", "team.md"), "Local instructions");
  const atTarget = f.load({ cwd: child });
  assert.equal(atTarget.teamId, bundled.teamId);
  assert.equal(atTarget.configPath, join(f.project, ".herdr", "team.json"));
  assert.equal(atTarget.guidePath, join(f.project, ".herdr", "team.md"));
  assert.deepEqual(f.load({ cwd: outside }), atTarget);
  f.writeTeam(sub);
  assert.equal(f.load({ cwd: child }).teamRoot, sub);
  const cwdOnly = f.load({ cwd: child, targetDir: undefined });
  assert.equal(cwdOnly.source, "bundled");
  assert.equal(cwdOnly.teamRoot, child);
  f.writeTeam(child);
  assert.equal(f.load({ cwd: child }).teamRoot, child);
  f.writeTeam(outside);
  assert.equal(f.load({ cwd: outside }).teamRoot, outside);
  assert.equal(f.load({ cwd: child, targetDir: undefined }).teamRoot, child);
});

test("guide paths and init writes stay inside the team root across symlinks", (t) => {
  const f = fixture(t);
  const team = { ...JSON.parse(template), guide: "guide.md" };
  f.writeTeam(f.project, JSON.stringify(team));
  writeFileSync(join(f.root, "outside.md"), "outside");
  symlinkSync(join(f.root, "outside.md"), join(f.project, "guide.md"));
  assert.throws(() => f.load(), /escapes teamRoot/);
  rmSync(join(f.project, "guide.md"));
  symlinkSync(join(f.root, "missing.md"), join(f.project, "guide.md"));
  assert.throws(() => f.load(), /Cannot resolve symbolic link.*guide\.md/);
  rmSync(join(f.project, "guide.md"));
  assert.equal(f.load().guidePath, null);
  writeFileSync(join(f.project, "guide.md"), "inside");
  assert.equal(f.load().guidePath, join(f.project, "guide.md"));

  const external = join(f.root, "external");
  mkdirSync(external);
  symlinkSync(external, join(f.project, "linked-dir"), "dir");
  f.writeTeam(f.project, JSON.stringify({ ...team, guide: "linked-dir/missing.md" }));
  assert.throws(() => f.load(), /escapes teamRoot/);
  writeFileSync(join(external, "team.json"), "untouched");
  rmSync(join(f.project, ".herdr"), { recursive: true });
  symlinkSync(external, join(f.project, ".herdr"), "dir");
  assert.throws(() => f.load(), /escapes teamRoot/);
  assert.throws(() => initTeamConfig({ repoRoot, cwd: f.project, force: true }), /escapes teamRoot/);
  assert.equal(readFileSync(join(external, "team.json"), "utf8"), "untouched");
});

test("spawn specs resolve explicit duties, permitted overrides and ambiguous or unique tiers", (t) => {
  const f = fixture(t);
  const teamConfig = f.load();
  const spec = (args) => resolveWorkerSpawnSpec({ config: workersConfig, teamConfig, spaceId: "s", place: "peek", ...args });
  for (const duty of ["pm", "reviewer"]) {
    const worker = spec({ duty });
    assert.equal(worker.tier, "review");
    assert.equal(worker.labels["herdr.worker_duty"], duty);
    assert.equal(worker.labels["herdr.team_id"], teamConfig.teamId);
  }
  for (const tier of ["fast", "default", "deep"]) assert.equal(spec({ tier }).duty, "coder");
  assert.equal(spec({ duty: "coder", tier: "deep" }).tier, "deep");
  assert.equal(spec({ tier: "review" }).duty, undefined);
  assert.equal(Object.hasOwn(spec({ tier: "review" }).labels, "herdr.worker_duty"), false);
  assert.throws(() => spec({ duty: "unknown" }), /Unknown team duty/);
  assert.throws(() => spec({ duty: "pm", tier: "deep" }), /not allowed/);
});

test("team summary counts live legacy windows and orders compatible idle replacements by fallback", (t) => {
  const f = fixture(t);
  const roster = JSON.parse(template);
  roster.duties.coder.fallback = ["reviewer", "helper", "backup"];
  for (const name of ["helper", "backup"]) roster.duties[name] = { tier: "fast", slots: 1 };
  f.writeTeam(f.project, JSON.stringify(roster));
  const team = f.load();
  const row = (address, duty, role, status = "idle") => ({
    address, cwd: f.project, state: "live", status, argv: ["codex", "-s", role === "write" ? "workspace-write" : "read-only"], labels: {
      "herdr.worker_tier": "default", "herdr.worker_duty": duty, "herdr.worker_role": role, "herdr.team_id": team.teamId,
    },
  });
  const rows = [
    row("last", "backup", "write"), row("readonly", "reviewer", "review"), row("first", "helper", "write", "done"),
    row("busy", "helper", "write", "working"), row("same", "coder", "write"), row("legacy", undefined, "write"),
    { ...row("old", "coder", "write"), state: "finished" }, { address: "lead", state: "live", labels: {} },
  ];
  const summary = summarizeTeam(team, workersConfig, rows);
  assert.equal(summary.liveWorkers, 6);
  assert.equal(summary.remainingSlots, 0);
  const coder = summary.duties.coder;
  assert.equal(coder.liveWorkers, 1);
  assert.equal(coder.remainingSlots, 1);
  assert.equal(coder.idleWorkers, 1);
  assert.deepEqual(coder.idleCandidates.map((w) => w.address), ["same"]);
  assert.deepEqual(coder.fallbackCandidates.map((w) => w.address), ["first", "last"]);
});

test("only Workers with writable final launch arguments qualify for write reuse or fallback", (t) => {
  const f = fixture(t);
  const team = f.load();
  team.duties.coder.fallback = ["helper"];
  team.duties.helper = { ...team.duties.coder, fallback: [] };
  for (const [cmd, args, writable] of [
    ["codex", [], true], ["codex", ["-s", "read-only"], false], ["codex", ["--sandbox=read-only"], false],
    ["codex", ["-sread-only"], false], ["codex", ["-s=workspace-write"], true], ["codex", ["--yolo"], true],
    ["codex", ["--profile", "custom"], false], ["codex", ["-c", 'sandbox_mode="read-only"'], false],
    ["codex", ["--yolo", "--config=mcp_servers.node_repl.enabled=false"], true],
    ["codex", ["-cplugins.example.enabled=false", "--config", 'mcp_servers.x.args=["sandbox_mode=read-only"]'], true],
    ["codex", ["-c", "sandbox_mode=workspace-write"], true],
    ["codex", ["--config", "mcp_servers.example.sandbox_mode=read-only"], true],
    ["codex", ["--config", '"sandbox_mode" = "read-only"'], false],
    ["codex", ["--yolo", "-c", "sandbox_mode=read-only"], false],
    ["codex", ["-c", "sandbox_extra.enabled=false"], false],
    ["codex", ["-c", 'profile="custom"'], false],
    ["codex", ["-c", 'permissions.custom.filesystem="/"'], false],
    ["codex", ["--sandbox=unknown"], false], ["codex", ["--", "--sandbox=read-only"], true],
    ["agy", ["-mode=plan"], false], ["agy", ["--mode", "plan"], false], ["agy", ["-mode", "accept-edits"], true],
    ["agy", ["-dangerously-skip-permissions=1"], true], ["agy", ["-i", "--mode=plan"], true],
    ["claude", ["--permission-mode", "plan"], false], ["claude", ["--permission-mode=plan"], false],
    ["claude", ["--permission-mode=acceptEdits"], true], ["claude", ["--settings", "custom.json"], false],
    ["unrecognized-cli", [], false],
  ]) {
    const config = structuredClone(workersConfig);
    Object.assign(config.tiers.default, { cmd, args, model: null, effort: null });
    const rows = ["coder", "helper"].map((duty) => {
      const spec = resolveWorkerSpawnSpec({ config, teamConfig: team, duty, cwd: f.project, place: "peek", spaceId: "s" });
      assert.equal(spec.role, "write");
      assert.equal(spec.labels["herdr.worker_role"], "write");
      assert.equal(spec.labels["herdr.worker_can_write"] === "true", writable, cmd + " " + args.join(" "));
      assert.ok(spec.hcArgs.includes("herdr.worker_role=" + spec.role));
      return { address: duty, cwd: spec.cwd, labels: spec.labels, status: "idle", state: "live" };
    });
    const { coder } = summarizeTeam(team, config, rows).duties;
    assert.deepEqual(coder.idleCandidates.map((w) => w.address), writable ? ["coder"] : []);
    assert.deepEqual(coder.fallbackCandidates.map((w) => w.address), writable ? ["helper"] : []);
  }
});

test("Space seats, team duty seats and exact worktree candidates use distinct scopes", (t) => {
  const f = fixture(t);
  const team = f.load();
  const a = join(f.project, "a");
  const b = join(f.project, "b");
  mkdirSync(a);
  mkdirSync(b);
  symlinkSync(a, join(f.root, "worktree-alias"), "dir");
  const row = (address, cwd, teamId = team.teamId) => ({ address, cwd, state: "live", status: "idle", argv: ["codex", "--yolo"],
    labels: { "herdr.worker_tier": "default", "herdr.worker_role": "write", "herdr.worker_duty": "coder",
      "herdr.team_id": teamId },
  });
  const listed = summarizeTeam(team, workersConfig, [
    row("matching", join(f.root, "worktree-alias")), row("sibling", b), row("unknown-cwd", undefined),
    row("other-team", a, "another-team"), { address: "old", labels: { "herdr.worker_tier": "default" } },
  ], a);
  assert.equal(listed.liveWorkers, 5);
  assert.equal(listed.duties.coder.liveWorkers, 3);
  assert.equal(listed.duties.coder.idleWorkers, 3);
  assert.deepEqual(listed.duties.coder.idleCandidates.map((w) => w.address), ["matching"]);
});

test("team CLI displays and initializes the effective roster, protects existing files and previews duties", (t) => {
  const f = fixture(t);
  const run = (...args) => {
    const result = f.cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(run("team", "--json").source, "bundled");
  const { configPath } = run("team", "init", "--cwd", f.project, "--json");
  assert.equal(readFileSync(configPath, "utf8"), template);
  const custom = { ...JSON.parse(template), maxWorkers: 2 };
  writeFileSync(configPath, JSON.stringify(custom));
  const existing = f.cli("team", "init");
  assert.notEqual(existing.status, 0);
  assert.match(existing.stderr, /--force/);
  assert.equal(run("team", "--json").maxWorkers, 2);
  assert.equal(run("team", "--json").source, "project");
  assert.match(f.cli("team").stdout, /coder.*slots=2/);
  run("team", "init", "--force", "--json");
  assert.equal(readFileSync(configPath, "utf8"), template);
  const spec = run("spawn", "--duty", "pm", "--dry-run", "--place", "peek", "--space", "space");
  assert.equal(spec.duty, "pm");
  assert.equal(spec.tier, "review");
  assert.equal(spec.labels["herdr.team_id"], run("team", "--json").teamId);
});
