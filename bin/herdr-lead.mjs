#!/usr/bin/env node
import { statSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome, loadAgentsConfig } from "../src/config.mjs";
import { isCommandInstalled, installLead, uninstallLead } from "../src/install.mjs";
import { launchLead, resolveLaunchSpec } from "../src/launcher.mjs";

const HELP = "Usage:\n" +
  "  herdr-lead list\n" +
  "  herdr-lead install [--agents a,b | --installed-only | --all] [--force] [--dry-run] [--bin-dir <dir>]\n" +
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
    if (allowed[flag] === "value") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(flag + " requires a value");
      options[flag] = value;
    } else {
      options[flag] = true;
    }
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

async function main([command, ...args]) {
  if (command === undefined || command === "-h" || command === "--help") {
    console.log(HELP);
    return;
  }
  if (command === "install" || command === "uninstall") {
    runSetup(command, args);
    return;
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
      ["HERDR_ROLE", "HERDR_TARGET_DIR", "HERDR_LEAD_WORKSPACE", "HERDR_LEAD_AGENT"]
        .map((name) => [name, spec.env[name]]),
    );
    console.log(JSON.stringify({ ...spec, env }, null, 2));
    return;
  }

  const { code, signal } = await launchLead(spec);
  if (signal) {
    process.exitCode = 128 + (constants.signals[signal] ?? 0);
    process.kill(process.pid, signal);
  } else {
    process.exitCode = code;
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error("herdr-lead: " + error.message);
  process.exitCode = 1;
}
