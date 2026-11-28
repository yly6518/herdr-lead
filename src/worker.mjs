import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { expandHome, interpolate, isRecord, WORKER_PLACEMENTS } from "./config.mjs";
import { assertNoAgyAgentFlag, buildModelEffortArgs, cliName, spawnWithSignals } from "./launcher.mjs";

export const LEAD_ENV_KEYS = Object.freeze([
  "HERDR_ROLE", "HERDR_TARGET_DIR", "HERDR_LEAD_WORKSPACE", "HERDR_LEAD_AGENT",
]);

export function readTerminalLabels(terminalId, { hcBin = "hc", env = process.env } = {}) {
  const result = spawnSync(hcBin, ["get", terminalId, "--json"], {
    env, encoding: "utf8", timeout: 5_000,
  });
  const context = "Cannot read Herdr terminal " + JSON.stringify(terminalId);
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr?.trim() || "hc exited with " + (result.signal ?? result.status);
    throw new Error(context + ": " + detail);
  }

  let terminal;
  try {
    terminal = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(context + ": invalid JSON from hc get", { cause: error });
  }
  if (!isRecord(terminal) || (terminal.labels !== undefined && !isRecord(terminal.labels))) {
    throw new Error(context + ": expected a terminal object with a labels map");
  }
  const labels = terminal.labels ?? {};
  return { spaceId: labels["herdr.space"], tabId: labels["herdr.tab"] };
}

function requireLayoutId(value, place, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Worker placement " + place + " requires --" + label + " <id> or a labeled Herdr terminal.");
  }
}

export function resolveWorkerSpawnSpec({
  config,
  tier = config.defaultTier,
  model,
  effort,
  place = config.defaultPlacement,
  cwd,
  spaceId,
  tabId,
  task,
  extraArgs = [],
  env = process.env,
  homeDir = homedir(),
  newTabId,
}) {
  if (!Object.hasOwn(config.tiers, tier)) {
    throw new Error("Unknown worker tier " + JSON.stringify(tier) + ". Run herdr-lead workers.");
  }
  if (!WORKER_PLACEMENTS.includes(place)) {
    throw new Error("Unknown worker placement " + JSON.stringify(place) + ". Use pane, tab, or peek.");
  }
  requireLayoutId(spaceId, place, "space");
  if (place === "tab") tabId = tabId ?? newTabId ?? ("worker-" + randomUUID().slice(0, 8));
  if (place !== "peek") requireLayoutId(tabId, place, "tab");

  const tierConfig = config.tiers[tier];
  const workerCmd = tierConfig.cmd;
  model = model === undefined ? tierConfig.model : model;
  effort = effort === undefined ? tierConfig.effort : effort;
  const workerArgs = [
    ...buildModelEffortArgs(workerCmd, { model, effort, args: tierConfig.args }), ...extraArgs,
  ];
  const agy = cliName(workerCmd) === "agy";
  if (task !== undefined) {
    if (typeof task !== "string") throw new Error("Worker task must be a string");
    if (agy) workerArgs.push("-i");
    workerArgs.push(task);
  }
  if (agy) assertNoAgyAgentFlag(workerArgs);

  const targetCwd = resolve(expandHome(cwd ?? env.HERDR_TARGET_DIR ?? process.cwd(), homeDir));
  const labels = { "herdr.space": spaceId };
  if (place !== "peek") labels["herdr.tab"] = tabId;
  labels["herdr.worker_tier"] = tier;
  labels["herdr.worker_cli"] = basename(workerCmd);
  if (model != null) labels["herdr.worker_model"] = model;
  if (effort != null) labels["herdr.worker_effort"] = effort;

  const hcArgs = ["run", "--bg"];
  if (place !== "peek") hcArgs.push("--no-parent");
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
    tier, place, cwd: targetCwd, labels, hcCmd: "hc", hcArgs, workerCmd, workerArgs,
    env: spawnEnv, strippedEnv: LEAD_ENV_KEYS,
  };
}

export function spawnWorker(spec, { hcBin = spec.hcCmd } = {}) {
  return spawnWithSignals(hcBin, spec.hcArgs, { env: spec.env });
}
