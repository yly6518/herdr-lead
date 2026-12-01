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
  if (hasOption(findAgyOptions(args), "--agent")) {
    throw new Error("Antigravity uses the standard quota and does not accept --agent.");
  }
}

function isOption(arg) {
  return arg !== "-" && arg.startsWith("-");
}

function readOption(args, index, token = args[index]) {
  const name = token.startsWith("--") ? token.split("=", 1)[0] : token.slice(0, 2);
  const value = name === token ? args[index + 1] : token.slice(name.length).replace(/^=/, "");
  return { name, value };
}

function normalizeAgyOption(arg) {
  // Go accepts either dash prefix for the same flag name.
  return isOption(arg) && !arg.startsWith("--") ? "-" + arg : arg;
}

function findOptionIndices(args, optionsWithValue, onOperand) {
  const indices = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    if (!isOption(arg)) {
      onOperand?.(arg);
      continue;
    }
    indices.push(index);
    // A required value can start with a dash. Attached values are part of the option token.
    if (optionsWithValue.has(arg)) index += 1;
  }
  return indices;
}

export function hasWorkerArgDelimiter(cmd, args) {
  const cli = cliName(cmd);
  const takesValue = cli === "codex" ? CODEX_OPTIONS_WITH_VALUE : WORKER_MODE_DEFAULTS.get(cli)?.optionsWithValue;
  if (!takesValue) return args.includes("--");
  const lastOption = findOptionIndices(args, takesValue).at(-1) ?? -1;
  // A required option value can itself be "--".
  return args.includes("--", lastOption + (takesValue.has(args[lastOption]) ? 2 : 1));
}

function findAgyOptions(args) {
  const matchingArgs = args.map(normalizeAgyOption);
  return findOptionIndices(matchingArgs, AGY_OPTIONS_WITH_VALUE).map((index) => matchingArgs[index]);
}

function agySkipsPermissions(options) {
  const prefix = SKIP_PERMISSIONS_OPTION + "=";
  // Go's flag parser uses the last supplied value.
  const option = options.findLast((arg) => arg === SKIP_PERMISSIONS_OPTION || arg.startsWith(prefix));
  return option === SKIP_PERMISSIONS_OPTION || AGY_TRUE_VALUES.has(option?.slice(prefix.length));
}

export function buildModelEffortArgs(cmd, { model, effort, args = [] }) {
  validateModelEffort({ model: model ?? undefined, effort: effort ?? undefined }, cmd);
  const cli = cliName(cmd);
  if (cli === "codex") {
    const flags = ["--no-daemon"];
    if (model != null) flags.push("-m", model);
    if (effort != null) flags.push("-c", "model_reasoning_effort=" + JSON.stringify(effort));
    const optionIndices = new Set(findOptionIndices(args, CODEX_OPTIONS_WITH_VALUE));
    return [...flags, ...args.filter((arg, index) => arg !== "--no-daemon" || !optionIndices.has(index))];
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

function sandboxWriteCapability(value) {
  if (value === "read-only") return "false";
  if (value === "workspace-write" || value === "danger-full-access") return "true";
  return "unknown";
}

function codexConfigWriteCapability(assignment = "") {
  const equals = assignment.indexOf("=");
  if (equals < 1) return "unknown";
  const key = assignment.slice(0, equals).trim();
  const root = CODEX_CONFIG_ROOT.exec(key);
  if (!root) return "unknown";
  const name = root[1] ?? root[2] ?? root[3];
  if (name === "sandbox_mode" && !root[4]) {
    const value = assignment.slice(equals + 1).trim().replace(/^(["'])(.*?)\1$/, "$2");
    return sandboxWriteCapability(value);
  }
  if (name.startsWith("sandbox") || ["permissions", "default_permissions", "profile", "profiles"].includes(name)) {
    return "unknown";
  }
  // A different root (e.g. mcp_servers or plugins) does not set the session's sandbox.
  return undefined;
}

function codexOptionWriteCapability(name, token, value) {
  if (name === "-s" || name === "--sandbox") return sandboxWriteCapability(value);
  if (name === "-c" || name === "--config") return codexConfigWriteCapability(value);
  if (CODEX_SANDBOX_AND_APPROVAL_OPTIONS.includes(token)) return "true";
  return SAFE_WORKER_OPTIONS.codex.has(name) ? undefined : "unknown";
}

function claudeDisallowedTools(args, index, { name, value }) {
  const next = args[index + (args[index] === name ? 2 : 1)];
  // A second operand can also be consumed by Claude's variadic option.
  if (value === undefined || (next !== undefined && !isOption(next))) return [];
  const tools = value.split(",").map((tool) => tool.trim());
  return tools.every(Boolean) ? tools : [];
}

export function workerWriteCapability(cmd, args) {
  const cli = cliName(cmd);
  const mode = WORKER_MODE_DEFAULTS.get(cli);
  if (cli !== "codex" && !mode) return "unknown";
  const tokens = cli === "agy" ? args.map(normalizeAgyOption) : args;
  const takesValue = cli === "codex" ? CODEX_OPTIONS_WITH_VALUE :
    cli === "agy" ? AGY_OPTIONS_WITH_VALUE : mode.optionsWithValue;
  let sessionCommand = false;
  const indices = findOptionIndices(tokens, takesValue, (arg) => {
    if (cli === "agy" || (cli === "codex" && CODEX_NON_EXEC_COMMANDS.has(arg))) sessionCommand = true;
  });
  let writable = false;
  let uncertain = sessionCommand;
  for (const index of indices) {
    const token = tokens[index];
    const option = readOption(args, index, token);
    const { name, value } = option;
    if (cli === "codex") {
      const capability = codexOptionWriteCapability(name, token, value);
      if (capability === "false") return "false";
      if (capability === "unknown") uncertain = true;
      if (capability === "true") writable = true;
    } else if (name === mode.option) {
      if (value === "plan") return "false";
      if (mode.writeModes.includes(value)) writable = true;
      else uncertain = true;
    } else if (name === SKIP_PERMISSIONS_OPTION) {
      if (cli === "claude") {
        if (token === name) writable = true;
        else uncertain = true;
      } else if (token !== name && !AGY_TRUE_VALUES.has(value) && !AGY_FALSE_VALUES.has(value)) {
        uncertain = true;
      }
      // Go boolean flags can be repeated. Evaluate their final value below.
    } else if (cli === "claude" && CLAUDE_DISALLOWED_TOOLS_OPTIONS.has(name)) {
      const tools = claudeDisallowedTools(args, index, option);
      if (!tools.length || !tools.every((tool) => SAFE_CLAUDE_DISALLOWED_TOOLS.has(tool))) uncertain = true;
    } else if (!SAFE_WORKER_OPTIONS[cli].has(name) || (name === CLAUDE_DISABLE_SLASH_COMMANDS && token !== name)) {
      uncertain = true;
    }
  }
  if (uncertain) return "unknown";
  if (writable || (cli === "agy" && agySkipsPermissions(indices.map((index) => tokens[index])))) return "true";
  return "unknown";
}

export function workerCanWrite(cmd, args) {
  return workerWriteCapability(cmd, args) === "true";
}

function codexSubagentsDisabled(args) {
  const disabled = new Set();
  for (const index of findOptionIndices(args, CODEX_OPTIONS_WITH_VALUE)) {
    const { name, value } = readOption(args, index);
    if (name === "--enable" || name === "-p" || name === "--profile") return false;
    if (name !== "-c" && name !== "--config") continue;
    const equals = value?.indexOf("=") ?? -1;
    if (equals < 1) return false;
    const key = value.slice(0, equals).trim();
    if (!CODEX_SUBAGENT_FEATURE_KEYS.has(key)) {
      const root = CODEX_CONFIG_ROOT.exec(key);
      if (!root || (root[1] ?? root[2] ?? root[3]) === "features") return false;
      continue;
    }
    const setting = value.slice(equals + 1).trim();
    if (setting === "false") disabled.add(key);
    else if (setting === "true") disabled.delete(key);
    else return false;
  }
  return disabled.size === CODEX_SUBAGENT_FEATURE_KEYS.size;
}

function claudeSubagentsDisabled(args) {
  let slashCommandsDisabled = false;
  let disallowed = [];
  for (const index of findOptionIndices(args, WORKER_MODE_DEFAULTS.get("claude").optionsWithValue)) {
    const option = readOption(args, index);
    if (option.name === CLAUDE_DISABLE_SLASH_COMMANDS) {
      if (args[index] !== CLAUDE_DISABLE_SLASH_COMMANDS) return false;
      slashCommandsDisabled = true;
    } else if (CLAUDE_DISALLOWED_TOOLS_OPTIONS.has(option.name)) {
      disallowed = claudeDisallowedTools(args, index, option);
    }
  }
  return slashCommandsDisabled && disallowed.includes("Agent") && disallowed.includes("Workflow");
}

export function workerSubagentLockout(cmd, args) {
  const cli = cliName(cmd);
  const disabled = (cli === "codex" && codexSubagentsDisabled(args)) || (cli === "claude" && claudeSubagentsDisabled(args));
  return disabled ? "disabled" : "unverified";
}

const CODEX_CONFIG_ROOT = /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*(\.|$)/;
const CODEX_SUBAGENT_FEATURE_KEYS = new Set(["features.multi_agent", "features.multi_agent_v2"]);
const CLAUDE_DISABLE_SLASH_COMMANDS = "--disable-slash-commands";
const CLAUDE_DISALLOWED_TOOLS_OPTIONS = new Set(["--disallowedTools", "--disallowed-tools"]);
const SAFE_CLAUDE_DISALLOWED_TOOLS = new Set(["Agent", "Task", "Workflow"]);
const SAFE_WORKER_OPTIONS = {
  codex: new Set(["--no-daemon", "-m", "--model", "-a", "--ask-for-approval", "-i", "--image", "--add-dir", "--search"]),
  agy: new Set(["--model", "--effort", "--add-dir", "--i", "--p", "--print", "--prompt", "--prompt-interactive"]),
  claude: new Set([
    "--model", "--effort", "--add-dir", "--append-system-prompt", "--system-prompt", "-n", "--name",
    CLAUDE_DISABLE_SLASH_COMMANDS,
  ]),
};

export function buildWorkerRoleArgs(cmd, { role, args = [] }) {
  const review = role === "review";
  const cli = cliName(cmd);
  if (cli === "codex") {
    const options = findOptionIndices(args, CODEX_OPTIONS_WITH_VALUE).map((index) => args[index]);
    if (CODEX_SANDBOX_AND_APPROVAL_OPTIONS.some((option) => options.includes(option))) return args;

    const flags = [];
    if (!hasOption(options, "-s", "--sandbox")) {
      flags.push("-s", review ? "read-only" : "workspace-write");
    }
    if (!hasOption(options, "-a", "--ask-for-approval")) {
      flags.push("-a", "never");
    }
    return [...flags, ...args];
  }
  const mode = WORKER_MODE_DEFAULTS.get(cli);
  if (!mode) return args;
  const agy = cli === "agy";
  const options = agy
    ? findAgyOptions(args)
    : findOptionIndices(args, mode.optionsWithValue).map((index) => args[index]);
  const skipPermissions = agy ? agySkipsPermissions(options) : options.includes(SKIP_PERMISSIONS_OPTION);
  if (skipPermissions || hasOption(options, mode.option)) return args;
  return [mode.option, review ? "plan" : mode.write, ...args];
}

const SKIP_PERMISSIONS_OPTION = "--dangerously-skip-permissions";
const AGY_TRUE_VALUES = new Set(["1", "t", "T", "TRUE", "true", "True"]);
const AGY_FALSE_VALUES = new Set(["0", "f", "F", "FALSE", "false", "False"]);
const AGY_OPTIONS_WITH_VALUE = new Set([
  "--i", "--p", "--r", "--add-dir", "--agent", "--conversation", "--effort", "--input-format", "--json-schema",
  "--log-file", "--mode", "--model", "--output-format", "--print", "--print-timeout", "--project",
  "--prompt", "--prompt-interactive", "--resume", "--settings",
]);

const WORKER_MODE_DEFAULTS = new Map([
  ["agy", {
    option: "--mode",
    write: "accept-edits",
    writeModes: ["accept-edits", "auto"],
  }],
  ["claude", {
    option: "--permission-mode",
    write: "acceptEdits",
    writeModes: ["acceptEdits", "auto", "bypassPermissions"],
    optionsWithValue: new Set([
      "-n", "--add-dir", "--agent", "--agents", "--allowedTools", "--allowed-tools", "--append-system-prompt",
      "--append-system-prompt-file", "--autocompact", "--betas", "--debug-file", "--disallowedTools",
      "--disallowed-tools", "--effort", "--environment", "--fallback-model", "--file", "--input-format",
      "--json-schema", "--max-budget-usd", "--mcp-config", "--model", "--name", "--output-format",
      "--permission-mode", "--permission-prompts", "--plugin-dir", "--plugin-url",
      "--remote-control-session-name-prefix", "--session-id", "--setting-sources", "--settings", "--system-prompt",
      "--system-prompt-file", "--system-prompt-snapshot", "--tools",
    ]),
  }],
]);

const LEGACY_CODEX_LEAD_ARGS = ["--no-daemon", "--add-dir", "{target_dir}"];
const CODEX_SANDBOX_AND_APPROVAL_OPTIONS = [
  "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox", "--yolo",
];
const CODEX_PERMISSION_OPTIONS = new Set([
  "-s", "--sandbox", ...CODEX_SANDBOX_AND_APPROVAL_OPTIONS, "-p", "--profile",
]);
const CODEX_PERMISSION_CONFIG = /^(?:sandbox_mode|default_permissions|permissions)(?:\..+)?$/;
const CODEX_INFORMATION_OPTIONS = new Set(["-h", "--help", "-V", "--version"]);
const CODEX_OPTIONS_WITH_VALUE = new Set([
  "-c", "--config", "-m", "--model", "-i", "--image", "-C", "--cd", "-a", "--ask-for-approval",
  "--add-dir", "--enable", "--disable", "--remote", "--remote-auth-token-env", "--local-provider",
  "-p", "--profile", "-s", "--sandbox",
  "-o", "--output-last-message", "--output-schema", "--color", "--thread-source", "--cyber-access-program",
]);
const CODEX_NON_EXEC_COMMANDS = new Set([
  "agents", "app", "app-server", "apply", "a", "archive", "cloud", "completion", "debug", "delete",
  "doctor", "exec-server", "features", "fork", "help", "login", "logout", "mcp", "migrate-nfs-db",
  "migrate-rollouts", "plugin", "queue", "remote-control", "resume", "review", "sandbox", "unarchive", "update",
]);
const CODEX_EXEC_SUBCOMMANDS = new Set(["resume", "fork", "review", "help"]);
const CODEX_LEAD_MCP_PREFIX = "mcp_servers.herdr-lead";

function definesLeadMcpServer(value) {
  if (!value.trimStart().startsWith("{")) return false;
  const field = /^(?:\s|#[^\r\n]*\r?\n)*(?:herdr-lead|"herdr-lead"|'herdr-lead')\s*[.=]/;
  // Skip TOML strings and comments when counting inline-table delimiters.
  const tokens = value.matchAll(/"""(?:\\.|"(?!"")|[^"\\])*"{3,5}|'''.*?'{3,5}|"(?:\\.|[^"\\])*"|'[^']*'|#[^\r\n]*|[{}[\],]/gs);
  let depth = 0;
  for (const { 0: token, index } of tokens) {
    if (token === "{" || token === "[") depth += 1;
    else if (token === "}" || token === "]") depth -= 1;
    if (depth === 0) break;
    if (depth === 1 && (token === "{" || token === ",") && field.test(value.slice(index + 1))) return true;
  }
  return false;
}

function normalizeCodexLeadMcpKey(key) {
  const path = key.split(".").map((segment) => segment.trim().replace(/^(["'])(.*)\1$/, "$2"));
  if (path[0] !== "mcp_servers") return undefined;
  if (path.length === 1 || path[1] === "herdr-lead") return path.join(".");
}

function parseCodexLeadArgs(configuredArgs, extraArgs) {
  const args = [...configuredArgs, ...extraArgs];
  let useDefaultSandbox = true;
  let subcommands = CODEX_NON_EXEC_COMMANDS;
  let trailingImageScope;
  const configOptions = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    if (!isOption(arg)) {
      if (subcommands.has(arg)) useDefaultSandbox = false;
      if (arg === "exec" || arg === "e") subcommands = CODEX_EXEC_SUBCOMMANDS;
      continue;
    }

    const option = arg.startsWith("--") ? arg.split("=", 1)[0] : arg.slice(0, 2);
    if (CODEX_PERMISSION_OPTIONS.has(option) || CODEX_INFORMATION_OPTIONS.has(option)) useDefaultSandbox = false;
    if (!CODEX_OPTIONS_WITH_VALUE.has(option)) continue;

    const start = index;
    const attachedValue = arg.slice(option.length);
    const image = option === "-i" || option === "--image";
    // Injected options terminate a configured image list before the forwarded arguments.
    const valuesEnd = image && index < configuredArgs.length ? configuredArgs.length : args.length;
    const separateValue = attachedValue === "" && index + 1 < valuesEnd && !isOption(args[index + 1]);
    const value = separateValue ? args[++index] : attachedValue.replace(/^=/, "");
    if (image && separateValue) {
      while (index + 1 < valuesEnd && !isOption(args[index + 1])) index += 1;
      if (index + 1 === configuredArgs.length) {
        trailingImageScope = subcommands === CODEX_EXEC_SUBCOMMANDS ? "exec" : "root";
      }
    }
    if (option !== "-c" && option !== "--config") continue;
    const equals = value.indexOf("=");
    if (equals === -1) continue;
    const key = value.slice(0, equals).trim();
    if (CODEX_PERMISSION_CONFIG.test(key)) useDefaultSandbox = false;

    const valuePrefix = separateValue ? "" : arg.slice(0, arg.length - value.length);
    configOptions.push({ start, end: index + 1, key, assignment: value.slice(equals), valuePrefix });
  }
  return { args, useDefaultSandbox, configOptions, trailingImageScope };
}

function applyCodexMcpOverrides(args, configOptions) {
  const mcpOverrides = new Set();
  let mcpParentOverrideEnd = 0;
  for (const { end, key, assignment, valuePrefix } of configOptions) {
    const mcpKey = normalizeCodexLeadMcpKey(key);
    if (mcpKey === undefined) continue;
    if (mcpKey === "mcp_servers") {
      // A parent assignment replaces all earlier server settings.
      mcpOverrides.clear();
      mcpParentOverrideEnd = end;
      if (definesLeadMcpServer(assignment.slice(1))) mcpOverrides.add(CODEX_LEAD_MCP_PREFIX);
    } else {
      mcpOverrides.add(mcpKey);
    }
    if (mcpKey !== key) {
      // Codex treats quotes in CLI override paths as part of the key name.
      args[end - 1] = valuePrefix + mcpKey + assignment;
    }
  }
  return { mcpOverrides, mcpParentOverrideEnd };
}

function terminateConfiguredImageList({ args, configOptions, trailingImageScope }, insertionIndex) {
  let start = args.indexOf("--no-daemon");
  if (start < 0 || start >= insertionIndex) return;
  let end = start + 1;
  if (trailingImageScope === "exec") {
    // --no-daemon belongs to the root command. Move the closest config option while preserving config order.
    const option = configOptions.findLast(({ end }) => end <= insertionIndex) ??
      configOptions.find(({ start }) => start >= insertionIndex);
    if (!option) return;
    ({ start, end } = option);
  }
  const existing = args.splice(start, end - start);
  const destination = start < insertionIndex ? insertionIndex - existing.length : insertionIndex;
  args.splice(destination, 0, ...existing);
}

function buildCodexLeadArgs(configuredArgs, extraArgs, binOptions) {
  const parsed = parseCodexLeadArgs(configuredArgs, extraArgs);
  const { args, useDefaultSandbox, configOptions, trailingImageScope } = parsed;
  const { mcpOverrides, mcpParentOverrideEnd } = applyCodexMcpOverrides(args, configOptions);
  const mcpArgs = [];
  if (!mcpOverrides.has(CODEX_LEAD_MCP_PREFIX)) {
    const stdioDefaults = mcpOverrides.has(CODEX_LEAD_MCP_PREFIX + ".url") ? {} : {
      command: resolveHerdrLeadBin(binOptions),
      args: ["mcp"],
      env_vars: ["HERDR_ROLE", "HC_TERMINAL_ID", "HERDR_TARGET_DIR", "HERDR_LEAD_WORKSPACE", "HERDR_LEAD_AGENT"],
    };
    for (const [field, value] of Object.entries({ ...stdioDefaults, tool_timeout_sec: 600 })) {
      const key = CODEX_LEAD_MCP_PREFIX + "." + field;
      if (!mcpOverrides.has(key)) mcpArgs.push("-c", key + "=" + JSON.stringify(value));
    }
  }
  const separator = configuredArgs.indexOf("--");
  const insertionIndex = separator === -1 ? configuredArgs.length : separator;
  const defaults = useDefaultSandbox ? ["-s", "workspace-write"] : [];
  if (mcpParentOverrideEnd > insertionIndex) args.splice(mcpParentOverrideEnd, 0, ...mcpArgs);
  else defaults.push(...mcpArgs);
  if (defaults.length > 0) args.splice(insertionIndex, 0, ...defaults);
  else if (trailingImageScope && extraArgs.length > 0 && !isOption(extraArgs[0])) {
    terminateConfiguredImageList(parsed, insertionIndex);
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
  const cli = cliName(agent.cmd);
  const workspace = resolve(expandHome(config.workspace, homeDir));
  const target = resolve(expandHome(targetDir, homeDir));
  const vars = { target_dir: target, workspace };
  const isLegacyCodexArgs = agentKey === "codex" && cli === "codex" &&
    agent.args.length === LEGACY_CODEX_LEAD_ARGS.length &&
    LEGACY_CODEX_LEAD_ARGS.every((arg, index) => agent.args[index] === arg);
  const agentArgs = isLegacyCodexArgs ? ["--no-daemon"] : agent.args.map((arg) => interpolate(arg, vars));
  const configuredArgs = buildModelEffortArgs(agent.cmd, {
    model: agent.model, effort: agent.effort, args: agentArgs,
  });
  const agentEnv = Object.fromEntries(
    Object.entries(agent.env ?? {}).map(([key, value]) => [key, interpolate(value, vars)]),
  );
  const launchEnv = { ...env, ...agentEnv };
  const args = cli === "codex"
    ? buildCodexLeadArgs(configuredArgs, extraArgs, { herdrLeadBin, env: launchEnv, homeDir })
    : [...configuredArgs, ...extraArgs];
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
