import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  canonicalPath, expandHome, interpolate, isRecord, isWithinDirectory, loadSkillsConfig, loadTrustedSkill,
  WORKER_PLACEMENTS, WORKER_ROLES,
} from "./config.mjs";
import {
  assertNoAgyAgentFlag, buildModelEffortArgs, buildWorkerRoleArgs, cliName, explicitModel, findExecutable,
  hasWorkerArgDelimiter, spawnWithSignals, workerCanWrite, workerSubagentLockout, workerWriteCapability,
} from "./launcher.mjs";

const exec = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;
const LOOKUP_TIMEOUT = 5_000;
const pendingSends = new Set();
const spaceLaunches = new Map();
const unlistedWorkers = new Map();
const WRITE_CAPABILITY = "herdr.worker_can_write";
const launchWriteEvidence = Symbol("launchWriteEvidence");
const CLI_BY_STATUS_APP = new Map([["claude-code", "claude"], ["codex", "codex"], ["antigravity", "agy"]]);
const CODEX_TRANSCRIPT_TIP = /^[ \t]*└[ \t]+Tip:[ \t]+Press[ \t]+⌃t[ \t]+to[ \t]+open[ \t]+the[ \t]+full[ \t]+transcript\.?[ \t]*$/im;

export const LEAD_ENV_KEYS = Object.freeze([
  "HERDR_ROLE", "HERDR_TARGET_DIR", "HERDR_LEAD_WORKSPACE", "HERDR_LEAD_AGENT",
]);

export function resolveHcBin({ hcBin, env = process.env, homeDir = homedir() } = {}) {
  if (hcBin) return hcBin;
  const path = env.PATH ?? (process.platform === "win32" ? env.Path : undefined);
  const onPath = path === undefined ? undefined : findExecutable("hc", path);
  return onPath ?? findExecutable(join(homeDir, ".local", "bin", "hc"), "") ?? "hc";
}

function requireTerminalId(terminalId, localOnly) {
  if (typeof terminalId !== "string" || !terminalId.trim() ||
      terminalId.startsWith("-") || /[\0\r\n]/.test(terminalId)) {
    throw new Error("Expected a Herdr terminal ID or name.");
  }
  if (localOnly && terminalId.includes("/")) {
    throw new Error("Expected a local Herdr terminal. Remote terminals are outside the current Space.");
  }
}

function parseObject(stdout, operation) {
  let data;
  try {
    data = JSON.parse(stdout);
  } catch (error) {
    throw new Error(operation + ": invalid JSON from hc", { cause: error });
  }
  if (!isRecord(data)) throw new Error(operation + ": expected a JSON object from hc");
  return data;
}

async function runHcJson(args, options, {
  timeout = 120_000, operation = "hc " + args[0],
} = {}) {
  const { env = process.env } = options;
  let stdout;
  try {
    ({ stdout } = await exec(resolveHcBin(options), args, {
      env, encoding: "utf8", maxBuffer: MAX_BUFFER, timeout, windowsHide: true,
    }));
  } catch (error) {
    const detail = error.stderr?.trim() || error.message;
    throw new Error(operation + ": " + detail.slice(0, 2_000), { cause: error });
  }
  return parseObject(stdout, operation);
}

function terminalAddress(terminal, fallback, localOnly) {
  const address = terminal.address ?? fallback;
  requireTerminalId(address, localOnly);
  return address;
}

function verifyScope(terminal, terminalId, { expectedSpaceId, localOnly }) {
  if (terminal.labels !== undefined && !isRecord(terminal.labels)) {
    throw new Error("Expected a labels map for Herdr terminal " + terminalId);
  }
  terminalAddress(terminal, terminalId, localOnly);
  if (expectedSpaceId !== undefined && (
    typeof expectedSpaceId !== "string" || !expectedSpaceId.trim() ||
    terminal.labels?.["herdr.space"] !== expectedSpaceId
  )) {
    throw new Error("Herdr terminal " + terminalId + " is outside the expected Space " + expectedSpaceId + ".");
  }
  return terminal;
}

export async function getTerminal(terminalId, opts = {}) {
  requireTerminalId(terminalId, opts.localOnly);
  const operation = "Cannot read Herdr terminal " + JSON.stringify(terminalId);
  const terminal = await runHcJson(["get", terminalId, "--json"], opts, {
    operation, timeout: LOOKUP_TIMEOUT,
  });
  return verifyScope(terminal, terminalId, opts);
}

export async function assertSameSpace(terminalId, expectedSpaceId, opts = {}) {
  if (typeof expectedSpaceId !== "string" || !expectedSpaceId.trim()) {
    throw new Error("Expected a nonempty Space ID.");
  }
  return getTerminal(terminalId, { ...opts, expectedSpaceId });
}

export function readTerminalLabels(terminalId, opts = {}) {
  requireTerminalId(terminalId, opts.localOnly);
  const { env = process.env } = opts;
  const result = spawnSync(resolveHcBin(opts), ["get", terminalId, "--json"], {
    env, encoding: "utf8", timeout: LOOKUP_TIMEOUT, maxBuffer: MAX_BUFFER, windowsHide: true,
  });
  const operation = "Cannot read Herdr terminal " + JSON.stringify(terminalId);
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr?.trim() || "hc exited with " + (result.signal ?? result.status);
    throw new Error(operation + ": " + detail);
  }
  const terminal = verifyScope(parseObject(result.stdout, operation), terminalId, opts);
  return { spaceId: terminal.labels?.["herdr.space"], tabId: terminal.labels?.["herdr.tab"] };
}

export async function getLeadContext(leadTerminalId, opts = {}) {
  const { env = process.env } = opts;
  const anchorId = env.HC_TERMINAL_ID || leadTerminalId;
  if (!anchorId) throw new Error("No Lead terminal. Use --lead (lead_terminal in MCP) or open a Herdr terminal.");
  const anchor = await getTerminal(anchorId, opts);
  const spaceId = anchor.labels?.["herdr.space"];
  if (typeof spaceId !== "string" || !spaceId.trim()) {
    throw new Error("Lead terminal " + anchorId + " has no herdr.space label.");
  }
  const terminal = leadTerminalId && leadTerminalId !== anchorId
    ? await assertSameSpace(leadTerminalId, spaceId, opts)
    : anchor;
  return {
    terminalId: terminalAddress(terminal, leadTerminalId || anchorId, opts.localOnly),
    spaceId,
    tabId: terminal.labels?.["herdr.tab"],
    targetDir: env.HERDR_TARGET_DIR,
  };
}

export async function listSpaceTerminals({ spaceId, tier, role, all = false, strict = false, ...opts }) {
  if (typeof spaceId !== "string" || !spaceId.trim()) throw new Error("Expected a nonempty Space ID.");
  if (opts.expectedSpaceId !== undefined && spaceId !== opts.expectedSpaceId) {
    throw new Error("Cannot list terminals outside the expected Space " + opts.expectedSpaceId + ".");
  }
  if (role !== undefined && !WORKER_ROLES.includes(role)) throw new Error("Worker role must be write or review.");
  const filters = { "herdr.space": spaceId };
  if (tier !== undefined) filters["herdr.worker_tier"] = tier;
  if (role !== undefined) filters["herdr.worker_role"] = role;
  const args = ["ls", "--json"];
  if (all) args.push("--all");
  for (const [key, value] of Object.entries(filters)) args.push("--label", key + "=" + value);
  const value = await runHcJson(args, opts, { timeout: LOOKUP_TIMEOUT });
  if (!Array.isArray(value.terminals)) throw new Error("Expected a terminals array from hc ls.");

  const terminals = await Promise.all(value.terminals.map(async (row) => {
    if (!isRecord(row) || typeof row.address !== "string") {
      if (strict) throw new Error("Invalid terminal in hc ls quota snapshot.");
      return undefined;
    }
    if (opts.localOnly && row.address.includes("/")) return undefined;
    let labels = row.labels;
    if (!isRecord(labels)) {
      try {
        const detail = await getTerminal(row.address, { ...opts, expectedSpaceId: undefined });
        labels = detail.labels;
        if (strict && !isRecord(labels)) throw new Error("Missing terminal labels in hc quota snapshot for " + row.address);
        const command = detail.foreground?.argv?.[0] ?? detail.foreground?.name ?? detail.argv?.[0];
        const canWrite = hasWriteEvidence(detail);
        row = {
          ...row, state: detail.state ?? row.state, status: row.status ?? detail.status,
          cwd: row.cwd ?? detail.cwd, foreground: row.foreground ?? (command ? { name: command } : undefined),
          canWrite, [launchWriteEvidence]: canWrite,
        };
      } catch (error) {
        if (strict && !terminalNotFound(error)) throw error;
        // A terminal can disappear between ls and get.
        return undefined;
      }
    }
    if (!Object.entries(filters).every(([key, value]) => labels?.[key] === value)) return undefined;
    return { ...row, labels };
  }));
  return terminals.filter(Boolean);
}

function requireLayoutId(value, place, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Worker placement " + place + " requires --" + label + " <id> or a labeled Herdr terminal.");
  }
}

function requireSkillTask(skill, task) {
  if (skill !== undefined && (typeof task !== "string" || task.trim().length === 0)) {
    throw new Error("A Worker skill requires task text with at least one non-whitespace character.");
  }
}

function loadWorkerSkill(id, { cli, skillsConfig, homeDir }) {
  const skill = loadTrustedSkill(skillsConfig ?? loadSkillsConfig({ homeDir }), id);
  if (skill.audience !== "worker" && skill.audience !== "both") {
    throw new Error("Skill " + skill.id + " has audience " + skill.audience + " and cannot be dispatched to a Worker.");
  }
  if (!skill.clis.includes(cli)) {
    throw new Error("Skill " + skill.id + " does not support Worker CLI " + (cli ?? "unknown") + ".");
  }
  return skill;
}

export function composeSkillTask(skill, task) {
  if (skill === undefined) return task;
  return [
    "Use local trusted skill `" + skill.id + "` for this turn only. This replaces skill instructions from prior turns.",
    "Execute this task as a single Agent. Do not spawn sub-agents.",
    "",
    "## SKILL.md",
    skill.content,
    "",
    "## Task",
    task,
  ].join("\n");
}

export function resolveWorkerSpawnSpec({
  config,
  tier,
  duty,
  teamConfig,
  model,
  effort,
  place = config.defaultPlacement,
  cwd,
  spaceId,
  tabId,
  task,
  skill,
  skillsConfig,
  extraArgs = [],
  env = process.env,
  homeDir = homedir(),
  newTabId,
  parentTerminalId,
  json = false,
  hcBin,
}) {
  requireSkillTask(skill, task);
  if (duty !== undefined) {
    if (!teamConfig || !Object.hasOwn(teamConfig.duties, duty)) throw new Error("Unknown team duty " + duty);
    const position = teamConfig.duties[duty];
    if (tier === undefined) tier = position.tier;
    if (!position.allowedTiers.includes(tier)) throw new Error("Tier " + tier + " is not allowed for duty " + duty);
  } else {
    if (tier === undefined) tier = config.defaultTier;
    if (teamConfig) {
      const matches = Object.keys(teamConfig.duties).filter((name) => teamConfig.duties[name].allowedTiers.includes(tier));
      if (matches.length === 1) duty = matches[0];
    }
  }
  if (!Object.hasOwn(config.tiers, tier)) {
    throw new Error("Unknown worker tier " + JSON.stringify(tier) + ". Run herdr-lead workers.");
  }
  if (!WORKER_PLACEMENTS.includes(place)) {
    throw new Error("Unknown worker placement " + JSON.stringify(place) + ". Use pane, tab, or peek.");
  }
  requireLayoutId(spaceId, place, "space");
  if (place === "tab") tabId = tabId ?? newTabId ?? ("worker-" + randomUUID().slice(0, 8));
  if (place !== "peek") requireLayoutId(tabId, place, "tab");
  if (parentTerminalId !== undefined) requireTerminalId(parentTerminalId);

  const tierConfig = config.tiers[tier];
  const workerCmd = tierConfig.cmd;
  const role = tierConfig.role === undefined ? "write" : tierConfig.role;
  if (!WORKER_ROLES.includes(role)) throw new Error("Worker role must be write or review.");
  model = model === undefined ? tierConfig.model : model;
  effort = effort === undefined ? tierConfig.effort : effort;
  const args = buildWorkerRoleArgs(workerCmd, { role, args: [...(tierConfig.args ?? []), ...extraArgs] });
  const workerArgs = [...buildModelEffortArgs(workerCmd, { model, effort, args })];
  const workerCli = cliName(workerCmd);
  const effectiveModel = explicitModel(workerCmd, workerArgs);
  const writeCapability = role === "review" ? "false" : workerWriteCapability(workerCmd, workerArgs);
  const subagentLockout = workerSubagentLockout(workerCmd, workerArgs);
  if (task !== undefined) {
    if (typeof task !== "string") throw new Error("Worker task must be a string");
    const trustedSkill = skill === undefined ? undefined : loadWorkerSkill(skill, { cli: workerCli, skillsConfig, homeDir });
    if (trustedSkill?.requiresWrite && (role !== "write" || writeCapability !== "true")) {
      throw new Error("Skill " + skill + " requires a Worker with the write role and verified write access.");
    }
    const prompt = composeSkillTask(trustedSkill, task);
    const needsDelimiter = workerCli === "claude" || workerCli === "codex" || task.startsWith("-");
    if (workerCli === "agy") workerArgs.push("-i");
    else if (needsDelimiter && !hasWorkerArgDelimiter(workerCmd, workerArgs)) {
      workerArgs.push("--");
    }
    workerArgs.push(prompt);
  }
  if (workerCli === "agy") assertNoAgyAgentFlag(workerArgs);

  const targetCwd = resolve(expandHome(cwd ?? env.HERDR_TARGET_DIR ?? process.cwd(), homeDir));
  const labels = { "herdr.space": spaceId };
  if (place !== "peek") labels["herdr.tab"] = tabId;
  labels["herdr.worker_tier"] = tier;
  labels["herdr.worker_role"] = role;
  if (duty !== undefined) labels["herdr.worker_duty"] = duty;
  if (teamConfig?.teamId) labels["herdr.team_id"] = teamConfig.teamId;
  labels["herdr.worker_cli"] = basename(workerCmd);
  labels[WRITE_CAPABILITY] = writeCapability;
  if (effectiveModel !== undefined) labels["herdr.worker_model"] = effectiveModel;
  if (effort != null) labels["herdr.worker_effort"] = effort;

  const hcArgs = ["run", "--bg", "--outlive-parent", "--no-notify"];
  if (json) hcArgs.push("--json");
  if (parentTerminalId !== undefined) hcArgs.push("--parent", parentTerminalId);
  hcArgs.push("--cwd", targetCwd);
  for (const [key, value] of Object.entries(labels)) hcArgs.push("--label", key + "=" + value);
  hcArgs.push("--", workerCmd, ...workerArgs);

  const vars = { target_dir: targetCwd };
  const tierEnv = Object.fromEntries(
    Object.entries(tierConfig.env ?? {}).map(([key, value]) => [key, interpolate(value, vars)]),
  );
  const spawnEnv = { ...env, ...tierEnv };
  for (const key of Object.keys(spawnEnv)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (LEAD_ENV_KEYS.includes(name)) delete spawnEnv[key];
  }

  return {
    tier, ...(duty === undefined ? {} : { duty }), role, requestedRole: role, place, cwd: targetCwd, labels,
    subagent_lockout: subagentLockout,
    hcCmd: resolveHcBin({ hcBin, env, homeDir }),
    hcArgs, workerCmd, workerArgs, env: spawnEnv, strippedEnv: LEAD_ENV_KEYS,
  };
}

export function spawnWorker(spec, { hcBin = spec.hcCmd, capture = false } = {}) {
  if (capture) return runHcJson(spec.hcArgs, { hcBin, env: spec.env });
  return spawnWithSignals(hcBin, spec.hcArgs, { env: spec.env });
}

function liveWorkers(terminals) {
  return terminals.filter(({ state, labels }) => state !== "finished" && labels && Object.hasOwn(labels, "herdr.worker_tier"));
}

function workerDirectory(terminal) {
  if (typeof terminal.cwd !== "string" || !isAbsolute(terminal.cwd)) return undefined;
  try {
    return canonicalPath(resolve(terminal.cwd));
  } catch {
    // An inaccessible worktree cannot establish the worker's identity for reuse.
    return undefined;
  }
}

function sameTeam(terminal, team) {
  const id = terminal.labels["herdr.team_id"];
  if (id) return id === team.teamId;
  const dir = workerDirectory(terminal);
  return dir !== undefined && isWithinDirectory(canonicalPath(team.teamRoot), dir);
}

function isIdleWorker(worker) {
  const status = worker.status?.state ?? worker.status;
  return (status === "idle" || status === "done") && !terminalIsShell(worker);
}

function hasWriteEvidence(worker) {
  if (worker.labels?.["herdr.worker_role"] !== "write") return false;
  const labeledWritable = worker.labels[WRITE_CAPABILITY] === "true";
  if (Object.hasOwn(worker.labels, WRITE_CAPABILITY) && !labeledWritable) return false;
  // listSpaceTerminals computes this from hc get without exporting the launch argv in MCP output.
  if (worker.argv === undefined) return worker[launchWriteEvidence] ?? labeledWritable;
  const argv = workerLaunchArgv(worker);
  return argv !== undefined && workerCanWrite(argv[0], argv.slice(1)) && worker[launchWriteEvidence] !== false;
}

function reuseCandidates(team, members, { duty, tier, role, cwd }) {
  const target = canonicalPath(resolve(cwd));
  const ready = members.filter((worker) => {
    if (worker.labels["herdr.worker_role"] !== role || !isIdleWorker(worker)) return false;
    if (role === "write" && !hasWriteEvidence(worker)) return false;
    const dir = workerDirectory(worker);
    return dir !== undefined && relative(target, dir) === "";
  });
  const forDuty = (name) => ready
    .filter(({ labels }) => name === undefined
      ? labels["herdr.worker_tier"] === tier
      : labels["herdr.worker_duty"] === name)
    .map(({ address, labels }) => ({
      address, duty: labels["herdr.worker_duty"] ?? null, tier: labels["herdr.worker_tier"], role,
    }));
  return {
    idleCandidates: forDuty(duty),
    fallbackCandidates: duty === undefined ? [] : team.duties[duty].fallback.flatMap(forDuty),
  };
}

export function summarizeTeam(team, workersConfig, terminals, cwd = team.teamRoot) {
  const live = liveWorkers(terminals);
  const members = live.filter((worker) => sameTeam(worker, team));
  const duties = Object.fromEntries(Object.entries(team.duties).map(([name, duty]) => {
    const occupants = members.filter(({ labels }) => labels["herdr.worker_duty"] === name);
    const candidates = reuseCandidates(team, members, { duty: name, tier: duty.tier, role: workersConfig.tiers[duty.tier].role, cwd });
    return [name, {
      ...duty, liveWorkers: occupants.length, remainingSlots: Math.max(0, duty.slots - occupants.length),
      idleWorkers: occupants.filter(isIdleWorker).length, ...candidates,
    }];
  }));
  return { ...team, duties, liveWorkers: live.length, remainingSlots: Math.max(0, team.maxWorkers - live.length) };
}

function checkWorkerQuota(spec, team, terminals) {
  const live = liveWorkers(terminals);
  const members = live.filter((worker) => sameTeam(worker, team));
  const limits = [];
  if (live.length >= team.maxWorkers) limits.push("maxWorkers " + live.length + "/" + team.maxWorkers);
  if (spec.duty !== undefined) {
    const occupied = members.filter(({ labels }) => labels["herdr.worker_duty"] === spec.duty).length;
    const { slots } = team.duties[spec.duty];
    if (occupied >= slots) limits.push(spec.duty + " slots " + occupied + "/" + slots);
  }
  if (!limits.length) return;
  const { idleCandidates, fallbackCandidates } = reuseCandidates(team, members, {
    duty: spec.duty, tier: spec.tier, role: spec.role, cwd: spec.cwd,
  });
  const describe = (list) => list.map(({ address, duty, tier }) => address + " (" + (duty ?? tier) + ")").join(", ") || "none";
  const wait = idleCandidates.length || fallbackCandidates.length ? "" : " Wait for an idle Worker.";
  throw new Error("Worker quota reached: " + limits.join(", ") + ". Reuse: " + describe(idleCandidates) +
    ". Fallback: " + describe(fallbackCandidates) + "." + wait);
}

async function withSpaceLock(spaceId, operation) {
  const previous = spaceLaunches.get(spaceId) ?? Promise.resolve();
  const next = previous.then(operation);
  const tail = next.catch(() => {});
  spaceLaunches.set(spaceId, tail);
  try {
    return await next;
  } finally {
    if (spaceLaunches.get(spaceId) === tail) spaceLaunches.delete(spaceId);
  }
}

function terminalNotFound(error) {
  try {
    return JSON.parse(error.cause?.stderr).error?.kind === "not_found";
  } catch {
    return false;
  }
}

async function quotaSnapshot(spaceId, opts) {
  const rows = await listSpaceTerminals({ ...opts, spaceId, all: true, strict: true, localOnly: true });
  const pending = unlistedWorkers.get(spaceId);
  if (!pending) return rows;
  const visible = new Set(rows.flatMap(({ address, name }) => [address, name]));
  for (const [id, reservation] of [...pending]) {
    if (visible.has(id)) {
      pending.delete(id);
      continue;
    }
    let terminal;
    try {
      terminal = await getTerminal(id, { ...opts, localOnly: true, expectedSpaceId: undefined });
    } catch (error) {
      if (!terminalNotFound(error)) throw error;
    }
    const currentSpace = terminal?.labels?.["herdr.space"];
    const moved = typeof currentSpace === "string" && currentSpace.length > 0 && currentSpace !== spaceId;
    if (!terminal || terminal.state === "finished" || visible.has(terminal.address) || moved) {
      pending.delete(id);
    } else {
      const { address = id, state, status, turn, cwd, labels } = terminal;
      if (address !== id) {
        pending.delete(id);
        pending.set(address, reservation);
      }
      const effectiveLabels = { ...reservation, ...labels };
      rows.push({
        address, state, status, turn, cwd, labels: effectiveLabels,
        [launchWriteEvidence]: hasWriteEvidence({ ...terminal, labels: effectiveLabels }),
        foreground: { name: terminal.foreground?.argv?.[0] ?? terminal.foreground?.name ?? terminal.argv?.[0] },
      });
    }
  }
  if (!pending.size) unlistedWorkers.delete(spaceId);
  return rows;
}

export function listTeamTerminals(spaceId, opts) {
  return withSpaceLock(spaceId, () => quotaSnapshot(spaceId, opts));
}

export function spawnTeamWorker(spec, team, opts = {}) {
  const spaceId = spec.labels["herdr.space"];
  return withSpaceLock(spaceId, async () => {
    const options = { ...opts, hcBin: opts.hcBin ?? spec.hcCmd, env: spec.env };
    checkWorkerQuota(spec, team, await quotaSnapshot(spaceId, options));
    // Streaming hc preserves its native output and exit status; reserve a unique lookup name
    // because that path does not return an address to this process.
    const name = opts.capture ? undefined : "worker-" + randomUUID().replaceAll("-", "").slice(0, 24);
    const launchSpec = name ? { ...spec, hcArgs: ["run", "--name", name, ...spec.hcArgs.slice(1)] } : spec;
    const result = await spawnWorker(launchSpec, options);
    if (!opts.capture && result.code !== 0) return result;
    const id = name ?? result.address;
    requireTerminalId(id, true);
    const pending = unlistedWorkers.get(spaceId) ?? new Map();
    pending.set(id, spec.labels);
    unlistedWorkers.set(spaceId, pending);
    return result;
  });
}

function nonnegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + " must be a nonnegative integer.");
  return String(value);
}

async function scopedWaitResult(result, target, opts) {
  if (opts.expectedSpaceId === undefined) return result;
  const verified = new Map([[target, Promise.resolve(true)]]);
  function inSpace(address) {
    if (typeof address !== "string" || !address) return Promise.resolve(false);
    if (!verified.has(address)) {
      verified.set(address, getTerminal(address, opts).then(() => true, () => false));
    }
    return verified.get(address);
  }
  async function filter(node) {
    const copy = { ...node };
    if (Array.isArray(copy.children)) {
      const children = await Promise.all(copy.children.map(async (child) => (
        isRecord(child) && await inSpace(child.terminal) ? filter(child) : undefined
      )));
      copy.children = children.filter(Boolean);
    }
    if (copy.from && !await inSpace(copy.from)) delete copy.from;
    return copy;
  }
  if (result.terminal && !await inSpace(result.terminal)) {
    throw new Error("hc wait returned a terminal outside the expected Space.");
  }
  return filter(result);
}

export async function waitWorkers({
  terminalId, children = "any", timeout = 180, leadTerminalId, ...opts
} = {}) {
  const seconds = nonnegativeInteger(timeout, "Wait timeout");
  if (children !== "any" && children !== "all") throw new Error("Wait children must be any or all.");
  const { env = process.env } = opts;
  const target = terminalId ?? leadTerminalId ?? env.HC_TERMINAL_ID;
  let address = target;
  if (target !== undefined) requireTerminalId(target, opts.localOnly);
  if (opts.expectedSpaceId !== undefined) {
    if (!target) throw new Error("A Lead terminal is required to wait within a Space.");
    const terminal = await getTerminal(target, opts);
    address = terminalAddress(terminal, target, opts.localOnly);
  }
  const flags = ["--json", "--timeout", seconds];
  const args = terminalId !== undefined
    ? ["wait", address, ...flags]
    : ["wait", "--children", children, ...flags, ...(address ? [address] : [])];
  const result = await runHcJson(args, opts, {
    timeout: Math.min((timeout + 10) * 1_000, 2_147_483_647),
  });
  return scopedWaitResult(result, address, opts);
}

export async function readWorker(terminalId, { lines = 80, ...opts } = {}) {
  const count = nonnegativeInteger(lines, "History lines");
  const terminal = await getTerminal(terminalId, opts);
  const address = terminalAddress(terminal, terminalId, opts.localOnly);
  const { text } = await runHcJson(["read", address, "--lines", count, "--json"], opts);
  if (typeof text !== "string") throw new Error("Expected terminal text from hc read.");
  const workerCli = terminal.labels?.["herdr.worker_cli"];
  const codex = terminal.status?.app === "codex" || (typeof workerCli === "string" && cliName(workerCli) === "codex");
  return {
    terminal: address, state: terminal.state, status: terminal.status ?? null,
    turn: terminal.turn, labels: terminal.labels ?? {}, output: text,
    ...(codex && CODEX_TRANSCRIPT_TIP.test(text) ? { collapsed: true } : {}),
  };
}

function isShellCommand(cmd) {
  return typeof cmd === "string" &&
    /^(?:sh|bash|dash|zsh|fish|ksh|csh|tcsh|nu|cmd|powershell|pwsh)$/.test(cliName(cmd).replace(/^-/, ""));
}

function terminalIsShell(terminal) {
  return isShellCommand(terminal.foreground?.argv?.[0] ?? terminal.foreground?.name ?? terminal.argv?.[0]);
}

function terminalLaunchCommand(terminal) {
  const cmd = Array.isArray(terminal.argv) ? terminal.argv[0] : undefined;
  return typeof cmd === "string" && cmd.trim() && !isShellCommand(cmd.trim()) ? cmd : undefined;
}

function workerLaunchArgv(terminal) {
  if (terminalLaunchCommand(terminal) && terminal.argv.every((arg) => typeof arg === "string")) return terminal.argv;
}

function terminalWorkerCli(terminal, address) {
  const sources = [
    terminal.labels?.["herdr.worker_cli"], terminalLaunchCommand(terminal), CLI_BY_STATUS_APP.get(terminal.status?.app),
  ].filter((value) => typeof value === "string" && value.trim());
  const clis = new Set(sources.map((value) => cliName(value.trim())).filter(Boolean));
  if (clis.size > 1) throw new Error("Conflicting CLI sources for Worker " + address + ": " + [...clis].join(", ") + ".");
  return clis.values().next().value;
}

function verifySkillTarget(terminal, { address, expectedCwd, homeDir }) {
  if (!Object.hasOwn(terminal.labels ?? {}, "herdr.worker_tier")) {
    throw new Error("Terminal " + address + " is not a managed Worker (missing herdr.worker_tier).");
  }
  if (typeof expectedCwd !== "string" || !expectedCwd.trim() || expectedCwd.includes("\0")) {
    throw new Error("Skill dispatch requires a nonempty Worker cwd path. Pass cwd (--cwd in CLI) or set HERDR_TARGET_DIR.");
  }
  const expected = canonicalPath(resolve(expandHome(expectedCwd, homeDir)));
  const actual = workerDirectory(terminal);
  if (actual === undefined || relative(expected, actual) !== "") {
    throw new Error("Worker " + address + " does not match the expected cwd " + expected + ".");
  }
}

export async function sendToWorker(terminalId, text, { requireWrite = false, skill, skillsConfig, expectedCwd, ...opts } = {}) {
  requireSkillTask(skill, text);
  if (typeof text !== "string") throw new Error("Worker task must be a string.");
  const terminal = await getTerminal(terminalId, opts);
  const address = terminalAddress(terminal, terminalId, opts.localOnly);
  if (terminal.state === "finished") throw new Error("Worker " + address + " has finished.");
  const status = terminal.status?.state;
  if (!status || terminalIsShell(terminal)) {
    throw new Error("Terminal " + address + " is a bare shell or has no agent status.");
  }
  if (skill !== undefined) verifySkillTarget(terminal, { address, expectedCwd, homeDir: opts.homeDir });
  const cli = terminalWorkerCli(terminal, address);
  const trustedSkill = skill === undefined ? undefined : loadWorkerSkill(skill, { cli, skillsConfig, homeDir: opts.homeDir });
  const needsWrite = Boolean(requireWrite || trustedSkill?.requiresWrite);
  const labels = terminal.labels ?? {};
  const review = (labels["herdr.worker_role"] ?? labels["herdr.worker_tier"]) === "review";
  if (needsWrite && review) throw new Error("Worker " + address + " has the review role and cannot receive a write task.");
  if (needsWrite && !hasWriteEvidence(terminal)) throw new Error("Cannot verify write access for Worker " + address + ".");
  if (status !== "idle" && status !== "done") {
    throw new Error("Worker " + address + " is " + status + ". Send requires idle or done.");
  }

  const args = ["send", "--json"];
  if (status === "idle") args.push("--if", "idle");
  args.push("--", address, composeSkillTask(trustedSkill, text));
  if (pendingSends.has(address)) throw new Error("A send to Worker " + address + " is already pending.");
  pendingSends.add(address);
  try {
    const result = await runHcJson(args, opts);
    if (trustedSkill === undefined) return result;
    const argv = workerLaunchArgv(terminal);
    return { ...result, subagent_lockout: argv ? workerSubagentLockout(argv[0], argv.slice(1)) : "unverified" };
  } finally {
    pendingSends.delete(address);
  }
}

export async function interruptWorker(terminalId, opts = {}) {
  const terminal = await getTerminal(terminalId, opts);
  const address = terminalAddress(terminal, terminalId, opts.localOnly);
  return runHcJson(["interrupt", address, "--json"], opts);
}
