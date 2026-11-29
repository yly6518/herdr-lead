import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { expandHome, interpolate, validateModelEffort } from "./config.mjs";

export function findExecutable(cmd, pathEnv = process.env.PATH ?? "") {
  if (!cmd) return undefined;
  const windows = process.platform === "win32";
  const direct = isAbsolute(cmd) || cmd.includes("/") || (windows && cmd.includes("\\"));
  const candidates = direct ? [cmd] : pathEnv.split(delimiter).map((dir) => join(dir, cmd));
  const extensions = windows && !extname(cmd) ? ["", ".exe", ".com"] : [""];
  for (const candidate of candidates) {
    for (const extension of extensions) {
      const file = candidate + extension;
      try {
        if (!statSync(file).isFile()) continue;
        accessSync(file, constants.X_OK);
        return resolve(file);
      } catch {
        // Missing and non-executable candidates both leave PATH search to continue.
      }
    }
  }
  return undefined;
}

export function isCommandInstalled(cmd, pathEnv) {
  return findExecutable(cmd, pathEnv) !== undefined;
}

export function resolveHerdrLeadBin({ herdrLeadBin, env = process.env, homeDir = homedir() } = {}) {
  if (herdrLeadBin) return herdrLeadBin;
  const path = env.PATH ?? (process.platform === "win32" ? env.Path : undefined);
  const onPath = path === undefined ? undefined : findExecutable("herdr-lead", path);
  return onPath ?? findExecutable(join(homeDir, ".local", "bin", "herdr-lead"), "") ?? "herdr-lead";
}

export function cliName(cmd) {
  return basename(cmd).toLowerCase().replace(/\.exe$/, "");
}

export function assertNoAgyAgentFlag(args) {
  if (args.some((arg) => arg === "--agent" || arg.startsWith("--agent="))) {
    throw new Error("Antigravity uses the standard quota and does not accept --agent.");
  }
}

export function buildModelEffortArgs(cmd, { model, effort, args = [] }) {
  validateModelEffort({ model: model ?? undefined, effort: effort ?? undefined }, cmd);
  const cli = cliName(cmd);
  if (cli === "codex") {
    const flags = ["--no-daemon"];
    if (model != null) flags.push("-m", model);
    if (effort != null) flags.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
    return [...flags, ...args.filter((arg) => arg !== "--no-daemon")];
  }
  if (cli === "agy" || cli === "claude") {
    const flags = [];
    if (model != null) flags.push("--model", model);
    if (effort != null) flags.push("--effort", effort);
    const result = [...flags, ...args];
    if (cli === "agy") assertNoAgyAgentFlag(result);
    return result;
  }
  if (model != null || effort != null) {
    throw new Error(cmd + " does not support configured model or effort. Put its CLI-specific flags in args.");
  }
  return args;
}

function hasOption(args, ...options) {
  return args.some((arg) => options.some((option) => (
    arg === option || arg.startsWith(option + "=") ||
    (option.length === 2 && arg.startsWith(option))
  )));
}

export function buildWorkerRoleArgs(cmd, { role, args = [] }) {
  const separator = args.indexOf("--");
  const options = separator === -1 ? args : args.slice(0, separator);
  const review = role === "review";
  const cli = cliName(cmd);
  if (cli === "codex") {
    const flags = [];
    if (!hasOption(options, "-s", "--sandbox")) {
      flags.push("-s", review ? "read-only" : "workspace-write");
    }
    if (!hasOption(
      options, "-a", "--ask-for-approval", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox",
    )) {
      flags.push("-a", "never");
    }
    return [...flags, ...args];
  }
  if (cli === "agy" && !hasOption(options, "--mode")) {
    return ["--mode", review ? "plan" : "accept-edits", ...args];
  }
  if (cli === "claude" && !hasOption(options, "--permission-mode")) {
    return ["--permission-mode", review ? "plan" : "acceptEdits", ...args];
  }
  return args;
}

export function resolveLaunchSpec({
  config,
  agentKey,
  targetDir = process.cwd(),
  extraArgs = [],
  env = process.env,
  homeDir = homedir(),
  herdrLeadBin,
}) {
  if (!Object.hasOwn(config.agents, agentKey)) {
    throw new Error("Unknown agent " + JSON.stringify(agentKey) + ". Run herdr-lead list.");
  }

  const agent = config.agents[agentKey];
  const workspace = resolve(expandHome(config.workspace, homeDir));
  const target = resolve(expandHome(targetDir, homeDir));
  const vars = { target_dir: target, workspace };
  const configuredArgs = buildModelEffortArgs(agent.cmd, {
    model: agent.model, effort: agent.effort, args: agent.args.map((arg) => interpolate(arg, vars)),
  });
  const agentEnv = Object.fromEntries(
    Object.entries(agent.env ?? {}).map(([key, value]) => [key, interpolate(value, vars)]),
  );
  const launchEnv = { ...env, ...agentEnv };
  const cli = cliName(agent.cmd);
  const mcpPrefix = "mcp_servers.herdr-lead";
  const mcpArgs = [];
  if (cli === "codex" && ![...configuredArgs, ...extraArgs].some((arg) => arg.includes(mcpPrefix))) {
    const mcpConfig = {
      command: resolveHerdrLeadBin({ herdrLeadBin, env: launchEnv, homeDir }),
      args: ["mcp"],
      env_vars: ["HERDR_ROLE", "HC_TERMINAL_ID", "HERDR_TARGET_DIR", "HERDR_LEAD_WORKSPACE", "HERDR_LEAD_AGENT"],
      tool_timeout_sec: 600,
    };
    for (const [key, value] of Object.entries(mcpConfig)) {
      mcpArgs.push("-c", mcpPrefix + "." + key + "=" + JSON.stringify(value));
    }
  }
  const args = [...configuredArgs, ...mcpArgs, ...extraArgs];
  if (agentKey === "agy" || cli === "agy") assertNoAgyAgentFlag(args);

  return {
    cmd: agent.cmd,
    args,
    cwd: workspace,
    env: {
      ...launchEnv,
      HERDR_ROLE: "lead",
      HERDR_TARGET_DIR: target,
      HERDR_LEAD_WORKSPACE: workspace,
      HERDR_LEAD_AGENT: agentKey,
    },
  };
}

export function spawnWithSignals(cmd, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: "inherit" });
    const forwarding = new Map();
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const forward = () => child.kill(signal);
      forwarding.set(signal, forward);
      process.on(signal, forward);
    }

    function stopForwarding() {
      for (const [signal, forward] of forwarding) process.off(signal, forward);
    }

    child.once("error", (error) => {
      stopForwarding();
      reject(new Error("Cannot launch " + cmd + ": " + error.message, { cause: error }));
    });
    child.once("exit", (code, signal) => {
      stopForwarding();
      resolve({ code, signal });
    });
  });
}

export function launchLead(spec) {
  return spawnWithSignals(spec.cmd, spec.args, { cwd: spec.cwd, env: spec.env });
}
