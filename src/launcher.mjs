import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { expandHome, interpolate, validateModelEffort } from "./config.mjs";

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

export function resolveLaunchSpec({
  config,
  agentKey,
  targetDir = process.cwd(),
  extraArgs = [],
  env = process.env,
  homeDir = homedir(),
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
  const args = [...configuredArgs, ...extraArgs];
  if (agentKey === "agy" || cliName(agent.cmd) === "agy") assertNoAgyAgentFlag(args);

  const agentEnv = Object.fromEntries(
    Object.entries(agent.env ?? {}).map(([key, value]) => [key, interpolate(value, vars)]),
  );
  return {
    cmd: agent.cmd,
    args,
    cwd: workspace,
    env: {
      ...env,
      ...agentEnv,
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
