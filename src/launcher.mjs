import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { expandHome, interpolate } from "./config.mjs";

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
  const args = [...agent.args.map((arg) => interpolate(arg, vars)), ...extraArgs];

  const isAgy = agentKey === "agy" || /^agy(?:\.exe)?$/i.test(basename(agent.cmd));
  if (isAgy && args.some((arg) => arg === "--agent" || arg.startsWith("--agent="))) {
    throw new Error("Antigravity Lead uses the standard quota and does not accept --agent.");
  }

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

export function launchLead(spec) {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: "inherit",
    });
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
      reject(new Error("Cannot launch " + spec.cmd + ": " + error.message, { cause: error }));
    });
    child.once("exit", (code, signal) => {
      stopForwarding();
      resolve({ code, signal });
    });
  });
}
