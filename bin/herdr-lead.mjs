#!/usr/bin/env node
import { statSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expandHome, initTeamConfig, loadAgentsConfig, loadSkillsConfig, loadTeamConfig, loadTrustedSkill, loadWorkersConfig,
  WORKER_PLACEMENTS,
} from "../src/config.mjs";
import { isCommandInstalled, installLead, uninstallLead } from "../src/install.mjs";
import { launchLead, resolveLaunchSpec } from "../src/launcher.mjs";
import { rebalanceTabLayout } from "../src/layout.mjs";
import { runMcpServer } from "../src/mcp.mjs";
import {
  getLeadContext, interruptWorker, LEAD_ENV_KEYS, readWorker, resolveWorkerSpawnSpec,
  sendToWorker, spawnTeamWorker, waitWorkers,
} from "../src/worker.mjs";

const HELP = "Usage:\n" +
  "  herdr-lead list\n" +
  "  herdr-lead workers [--json]\n" +
  "  herdr-lead skills [--json]\n" +
  "  herdr-lead team [init] [--cwd <dir>] [--force] [--json]\n" +
  "  herdr-lead spawn [--duty <name>] [--tier <name>] [--model <m>] [--effort <e>] [--place pane|tab|peek]\n" +
  "                   [--cwd <dir>] [--space <id>] [--tab <id>] [--parent <id>] [--task <text>] [--skill <id>]\n" +
  "                   [--json] [--dry-run] [-- <extra-args...>]\n" +
  "  herdr-lead wait [<terminal>] [--children any|all] [--timeout <sec>] [--lead <id>] [--json]\n" +
  "  herdr-lead read <terminal> [--lines <n>] [--lead <id>] [--json]\n" +
  "  herdr-lead send <terminal> <text> [--skill <id>] [--cwd <dir>] [--require-write] [--lead <id>] [--json]\n" +
  "  herdr-lead interrupt <terminal> [--lead <id>] [--json]\n" +
  "  herdr-lead rebalance [--lead <id>] [--space <id>] [--tab <id>] [--json]\n" +
  "  herdr-lead mcp [--allow-non-lead]\n" +
  "  herdr-lead install [--agents a,b | --installed-only | --all] [--no-agy-global-mcp]\n" +
  "                     [--force] [--dry-run] [--bin-dir <dir>]\n" +
  "  herdr-lead uninstall [--dry-run] [--bin-dir <dir>]\n" +
  "  herdr-lead <agent-key> [--target <dir>] [--dry-run] [-- <extra-args...>]\n" +
  "  herdr-lead --help\n\n" +
  "Install registers agents found on PATH by default. Launch uses the current directory as its target.";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const homeDir = homedir();

function readOptions(args, allowed, passthrough = false) {
  const options = {};
  let extraArgs = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--" && passthrough) {
      extraArgs = args.slice(i + 1);
      break;
    }
    if (!Object.hasOwn(allowed, flag)) {
      throw new Error("Unknown option " + JSON.stringify(flag) + ". Run herdr-lead --help.");
    }
    const kind = allowed[flag];
    if (kind === "flag") {
      options[flag] = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined || (kind === "value" && (!value || value.startsWith("--")))) {
      throw new Error(flag + " requires a value");
    }
    options[flag] = value;
  }
  return { options, extraArgs };
}

function printActions(result, dryRun) {
  if (dryRun) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const { action, path, target, keys, key, reason } of result.actions) {
    const detail = target ?? keys?.join(", ") ?? [key, reason].filter(Boolean).join(" ");
    console.log([action, path, detail].filter(Boolean).join(" "));
  }
  if (result.note) console.log(result.note);
}

function runSetup(command, args) {
  const allowed = { "--dry-run": "flag", "--bin-dir": "value" };
  if (command === "install") {
    Object.assign(allowed, {
      "--agents": "value", "--all": "flag", "--installed-only": "flag", "--force": "flag",
      "--no-agy-global-mcp": "flag",
    });
  }
  const { options } = readOptions(args, allowed);
  const setup = {
    homeDir,
    binDir: options["--bin-dir"],
    herdrAppHome: process.env.HERDR_APP_HOME || undefined,
    dryRun: options["--dry-run"],
  };

  if (command === "uninstall") {
    printActions(uninstallLead(setup), setup.dryRun);
    return;
  }
  if (options["--all"] && options["--installed-only"]) {
    throw new Error("Choose either --all or --installed-only.");
  }
  const agentsFilter = options["--agents"]?.split(",").map((key) => key.trim());
  if (agentsFilter?.includes("")) throw new Error("--agents expects comma-separated agent keys");
  printActions(installLead({
    ...setup,
    repoRoot,
    agentsFilter,
    installedOnly: !options["--all"],
    agyGlobalMcp: !options["--no-agy-global-mcp"],
    force: options["--force"],
  }), setup.dryRun);
}

function launchWorkspace(config) {
  const configured = resolve(expandHome(config.workspace, homeDir));
  if (statSync(configured, { throwIfNoEntry: false })?.isDirectory()) return configured;
  const bundled = join(repoRoot, "workspace");
  if (statSync(bundled, { throwIfNoEntry: false })?.isDirectory()) return bundled;
  throw new Error("Lead workspace is unavailable at " + configured + ". Run herdr-lead install.");
}

function listWorkers(args) {
  const { options } = readOptions(args, { "--json": "flag" });
  const { defaultTier, defaultPlacement, tiers } = loadWorkersConfig({ repoRoot, homeDir });
  const entries = Object.entries(tiers).map(([name, { cmd, model, effort, role, when }]) => [
    name,
    { cmd, role, model: model ?? null, effort: effort ?? null, installed: isCommandInstalled(cmd), when },
  ]);
  if (options["--json"]) {
    console.log(JSON.stringify({ defaultTier, defaultPlacement, tiers: Object.fromEntries(entries) }, null, 2));
    return;
  }

  console.log("Default tier: " + defaultTier);
  console.log("Default placement: " + defaultPlacement);
  const rows = [
    ["TIER", "ROLE", "CMD", "MODEL", "EFFORT", "STATUS", "WHEN"],
    ...entries.map(([name, { cmd, role, model, effort, installed, when }]) => [
      name, role, cmd, model ?? "-", effort ?? "-", installed ? "installed" : "missing", when,
    ]),
  ];
  const widths = rows[0].slice(0, -1).map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) {
    console.log(row.map((value, column) => value.padEnd(widths[column] ?? value.length)).join("  "));
  }
}

function listSkills(args) {
  const { options } = readOptions(args, { "--json": "flag" });
  const config = loadSkillsConfig({ homeDir });
  const entries = Object.entries(config.skills);
  for (const [id] of entries) loadTrustedSkill(config, id);
  if (options["--json"]) {
    console.log(JSON.stringify(config, null, 2));
    return;
  }
  if (!entries.length) console.log("No local skills registered.");
  for (const [id, { audience, clis, requiresWrite, when }] of entries) {
    console.log([id, "audience=" + audience, "clis=" + clis.join(","), "requiresWrite=" + requiresWrite, when ?? ""].join("\t"));
  }
}

function exitWithResult({ code, signal }) {
  if (signal) {
    process.exitCode = 128 + (constants.signals[signal] ?? 0);
    process.kill(process.pid, signal);
  } else {
    process.exitCode = code;
  }
}

function runTeam(args) {
  const init = args[0] === "init";
  const allowed = { "--cwd": "value", "--json": "flag" };
  if (init) allowed["--force"] = "flag";
  const { options } = readOptions(init ? args.slice(1) : args, allowed);
  const cwd = options["--cwd"];
  if (init) {
    const configPath = initTeamConfig({
      repoRoot, cwd: expandHome(cwd ?? process.cwd(), homeDir), force: options["--force"],
    });
    console.log(options["--json"] ? JSON.stringify({ configPath }) : configPath);
    return;
  }
  const team = loadTeamConfig({
    repoRoot, homeDir, cwd, targetDir: process.env.HERDR_TARGET_DIR, workersConfig: loadWorkersConfig({ repoRoot, homeDir }),
  });
  if (options["--json"]) {
    console.log(JSON.stringify(team, null, 2));
    return;
  }
  console.log("Team: " + team.teamRoot + " (" + team.source + ", " + team.configPath + ")");
  console.log("Max workers: " + team.maxWorkers);
  for (const [name, duty] of Object.entries(team.duties)) {
    console.log([name, "slots=" + duty.slots, "tier=" + duty.tier, "allowed=" + duty.allowedTiers.join(","),
      "fallback=" + (duty.fallback.join(",") || "-"), duty.when ?? ""].join("\t"));
  }
  if (team.guidePath) console.log("Guide: " + team.guidePath);
}

async function runWorker(args) {
  const { options, extraArgs } = readOptions(args, {
    "--duty": "value", "--tier": "value", "--model": "value", "--effort": "value", "--place": "value",
    "--cwd": "value", "--space": "value", "--tab": "value", "--parent": "value",
    "--task": "text", "--skill": "value", "--dry-run": "flag", "--json": "flag",
  }, true);
  const config = loadWorkersConfig({ repoRoot, homeDir });
  const team = loadTeamConfig({
    repoRoot, homeDir, workersConfig: config, cwd: options["--cwd"], targetDir: process.env.HERDR_TARGET_DIR,
  });
  const place = options["--place"] ?? config.defaultPlacement;
  let spaceId = options["--space"];
  let tabId = options["--tab"];
  let parentTerminalId = options["--parent"];
  const missingLayout = !spaceId || (place === "pane" && !tabId);
  if (WORKER_PLACEMENTS.includes(place) && (parentTerminalId || process.env.HC_TERMINAL_ID) &&
      (missingLayout || (parentTerminalId && !options["--dry-run"]))) {
    const parent = await getLeadContext(parentTerminalId, { homeDir });
    if (spaceId !== undefined && spaceId !== parent.spaceId) {
      throw new Error("Parent terminal is outside the requested Space " + spaceId + ".");
    }
    spaceId ??= parent.spaceId;
    if (place === "pane") tabId ??= parent.tabId;
    if (parentTerminalId !== undefined) parentTerminalId = parent.terminalId;
  }

  const shouldRebalance = place === "pane" && !options["--dry-run"];
  const spec = resolveWorkerSpawnSpec({
    config, teamConfig: team, duty: options["--duty"],
    tier: options["--tier"],
    model: options["--model"],
    effort: options["--effort"],
    place,
    cwd: options["--cwd"],
    spaceId,
    tabId,
    task: options["--task"],
    skill: options["--skill"],
    parentTerminalId,
    json: options["--json"] || shouldRebalance,
    extraArgs,
    homeDir,
  });
  if (options["--dry-run"]) {
    const { env, ...plan } = spec;
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  if (!shouldRebalance) {
    exitWithResult(await spawnTeamWorker(spec, team));
    return;
  }

  let started;
  try {
    started = await spawnTeamWorker(spec, team, { capture: true });
  } catch (error) {
    const cause = error.cause;
    if (!Number.isInteger(cause?.code) && !cause?.signal) throw error;
    if (cause.stdout) process.stdout.write(cause.stdout);
    if (cause.stderr) process.stderr.write(cause.stderr);
    exitWithResult(cause);
    return;
  }
  if (typeof started.address !== "string" || !started.address) {
    throw new Error("hc run did not return a terminal address.");
  }
  await rebalanceTabLayout({
    spaceId, tabId, leadTerminalId: parentTerminalId ?? process.env.HC_TERMINAL_ID,
    addTerminalId: started.address, hcBin: spec.hcCmd, env: spec.env, homeDir,
  });
  console.log(options["--json"] ? JSON.stringify(started) : started.address);
}

async function runRebalance(args) {
  const { options } = readOptions(args, {
    "--lead": "value", "--space": "value", "--tab": "value", "--json": "flag",
  });
  const lead = await getLeadContext(options["--lead"], { homeDir, localOnly: true });
  const spaceId = options["--space"] ?? lead.spaceId;
  if (spaceId !== lead.spaceId) throw new Error("Cannot rebalance outside the Lead's Space " + lead.spaceId + ".");
  const tabId = options["--tab"] ?? lead.tabId;
  if (!tabId) throw new Error("Lead terminal has no herdr.tab label. Use --tab <id>.");

  const result = await rebalanceTabLayout({
    spaceId, tabId, leadTerminalId: lead.terminalId, homeDir, strict: true,
  });
  if (options["--json"]) console.log(JSON.stringify(result));
  else if (!result.applied) console.error("Could not rebalance Tab " + tabId + " (" + result.reason + ").");
  else if (result.changed) console.log("Balanced " + result.panes + " panes in Tab " + tabId + ".");
  else console.log("Tab " + tabId + " is already balanced (" + result.panes + " panes).");
  if (!result.applied) process.exitCode = 1;
}

const CONTROL_OPTIONS = {
  wait: { "--children": "value", "--timeout": "value" },
  read: { "--lines": "value" },
  send: { "--require-write": "flag", "--skill": "value", "--cwd": "value" },
  interrupt: {},
};

async function runControl(command, args) {
  const rest = [...args];
  const terminal = rest[0] && !rest[0].startsWith("--") ? rest.shift() : undefined;
  if (command !== "wait" && !terminal) throw new Error(command + " requires a terminal.");
  const text = command === "send" ? rest.shift() : undefined;
  if (command === "send" && text === undefined) throw new Error("send requires task text.");
  const { options } = readOptions(rest, { ...CONTROL_OPTIONS[command], "--lead": "value", "--json": "flag" });
  const lead = await getLeadContext(options["--lead"], { homeDir, localOnly: true });
  const opts = {
    homeDir, localOnly: true, expectedSpaceId: lead.spaceId,
    env: { ...process.env, HC_TERMINAL_ID: lead.terminalId },
  };

  let result;
  if (command === "wait") {
    result = await waitWorkers({
      ...opts, terminalId: terminal, leadTerminalId: lead.terminalId,
      children: options["--children"],
      timeout: options["--timeout"] === undefined ? undefined : Number(options["--timeout"]),
    });
  } else if (command === "read") {
    result = await readWorker(terminal, {
      ...opts, lines: options["--lines"] === undefined ? undefined : Number(options["--lines"]),
    });
  } else if (command === "send") {
    result = await sendToWorker(terminal, text, {
      ...opts, requireWrite: options["--require-write"], skill: options["--skill"],
      expectedCwd: options["--cwd"] ?? lead.targetDir,
    });
  } else {
    result = await interruptWorker(terminal, opts);
  }

  if (options["--json"]) console.log(JSON.stringify(result));
  else if (command === "read") console.log(result.output);
  else if (command === "wait") {
    for (const state of [result, ...(result.children ?? [])]) {
      console.log([state.terminal, state.reason, state.status].filter(Boolean).join(" "));
    }
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}

async function main([command, ...args]) {
  if (command === undefined || command === "-h" || command === "--help") {
    console.log(HELP);
    return;
  }
  if (command === "install" || command === "uninstall") {
    runSetup(command, args);
    return;
  }

  if (command === "workers") return listWorkers(args);
  if (command === "skills") return listSkills(args);
  if (command === "team") return runTeam(args);
  if (command === "spawn") return runWorker(args);
  if (command === "rebalance") return runRebalance(args);
  if (Object.hasOwn(CONTROL_OPTIONS, command)) return runControl(command, args);
  if (command === "mcp") {
    const { options } = readOptions(args, { "--allow-non-lead": "flag" });
    return runMcpServer({ repoRoot, homeDir, allowNonLead: options["--allow-non-lead"] });
  }

  const config = loadAgentsConfig({ repoRoot, homeDir });
  if (command === "list") {
    readOptions(args, {});
    console.log("Workspace: " + resolve(expandHome(config.workspace, homeDir)));
    for (const [key, { cmd }] of Object.entries(config.agents)) {
      console.log(key + "\t" + cmd + "\t" + (isCommandInstalled(cmd) ? "installed" : "missing"));
    }
    return;
  }
  if (!Object.hasOwn(config.agents, command)) {
    throw new Error("Unknown agent " + JSON.stringify(command) + ". Run herdr-lead list.");
  }

  const { options, extraArgs } = readOptions(args, {
    "--target": "value", "--dry-run": "flag",
  }, true);
  const spec = resolveLaunchSpec({
    config: { ...config, workspace: launchWorkspace(config) },
    agentKey: command,
    targetDir: options["--target"],
    extraArgs,
    homeDir,
  });
  if (options["--dry-run"]) {
    const env = Object.fromEntries(
      LEAD_ENV_KEYS.map((name) => [name, spec.env[name]]),
    );
    console.log(JSON.stringify({ ...spec, env }, null, 2));
    return;
  }

  exitWithResult(await launchLead(spec));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error("herdr-lead: " + error.message);
  process.exitCode = 1;
}
