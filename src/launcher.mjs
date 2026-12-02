import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expandHome, interpolate, isRecord, validateModelEffort } from "./config.mjs";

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
  return basename(cmd).toLowerCase().replace(/\.(exe|cmd)$/, "");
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

export function explicitModel(cmd, args = []) {
  const cli = cliName(cmd);
  const cliOptions = cli === "codex" ? CODEX_OPTIONS_WITH_VALUE :
    cli === "agy" ? AGY_OPTIONS_WITH_VALUE : WORKER_MODE_DEFAULTS.get(cli)?.optionsWithValue ?? [];
  const takesValue = new Set([...cliOptions, "-m", "--model"]);
  const tokens = cli === "agy" ? args.map((arg) => arg === "-m" ? arg : normalizeAgyOption(arg)) : args;
  let model;
  for (const index of findOptionIndices(tokens, takesValue)) {
    const token = tokens[index];
    if (token !== "-m" && token !== "--model" && !token.startsWith("--model=")) continue;
    const { name, value } = readOption(args, index, token);
    if (value?.trim() && (name !== token || !isOption(value))) model = value;
  }
  return model;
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
  const model = explicitModel(agent.cmd, args) ?? agent.model;
  if (model) launchEnv.HERDR_LEAD_MODEL = model;
  else delete launchEnv.HERDR_LEAD_MODEL;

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

const SESSION_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

function watchSessionSignals() {
  let child;
  let pending;
  function handle(signal) {
    if (!child?.kill(signal)) pending ??= signal;
  }
  for (const signal of SESSION_SIGNALS) process.on(signal, handle);
  return {
    get pending() { return pending; },
    track: (running) => { child = running; },
    close: () => {
      for (const signal of SESSION_SIGNALS) process.off(signal, handle);
    },
  };
}

function spawnSession(cmd, args, { signals, ...options }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: "inherit" });
    signals.track(child);
    child.once("error", (error) => {
      signals.track(undefined);
      reject(new Error("Cannot launch " + cmd + ": " + error.message, { cause: error }));
    });
    child.once("exit", (code, signal) => {
      signals.track(undefined);
      resolve({ code, signal });
    });
  });
}

export async function spawnWithSignals(cmd, args, options) {
  const signals = watchSessionSignals();
  try {
    return await spawnSession(cmd, args, { ...options, signals });
  } finally {
    signals.close();
  }
}

export const LEAD_TERMINAL_LABELS = Object.freeze({
  role: "herdr.role",
  agent: "herdr.lead_agent",
  cli: "herdr.lead_cli",
  target: "herdr.lead_target",
  model: "herdr.lead_model",
  session: "herdr.lead_session",
});
const LEAD_LABEL_TIMEOUT_MS = 3000;
const LEAD_LABEL_LOCK_WAIT_MS = 1500;
const LEAD_LABEL_LOCK_RETRY_MS = 30;
const LEAD_LABEL_LOCK_STALE_MS = 2000;

function removeEmptyLabelLock(path) {
  try {
    rmdirSync(path);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function removeLabelLock(path, owner) {
  removeEmptyLabelLock(join(path, owner));
  removeEmptyLabelLock(path);
}

function reapLabelLock(path) {
  let owners;
  try {
    owners = readdirSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (owners.length === 0) return removeEmptyLabelLock(path);
  if (owners.length !== 1) return;
  const [owner] = owners;
  const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(owner);
  if (!match || isLivePid(Number(match[1]))) return;
  const info = lstatSync(join(path, owner), { throwIfNoEntry: false });
  if (info?.isDirectory() && Date.now() - info.mtimeMs >= LEAD_LABEL_LOCK_STALE_MS) {
    removeLabelLock(path, owner);
  }
}

async function acquireLabelLock({ id, homeDir }, cancelled) {
  if (cancelled?.()) return;
  const uid = process.getuid?.();
  const directory = join(resolve(homeDir), ".config", "herdr-lead", ".terminal-locks");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o022)))) return;

  const path = join(directory, createHash("sha256").update(id).digest("hex"));
  const owner = process.pid + "-" + randomUUID();
  const staging = mkdtempSync(path + ".tmp-");
  const deadline = performance.now() + LEAD_LABEL_LOCK_WAIT_MS;
  const canWait = () => !cancelled?.() && performance.now() < deadline;
  let acquired = false;
  try {
    mkdirSync(join(staging, owner));
    while (canWait()) {
      try {
        // Publishing a populated directory cannot replace another owner's populated directory.
        renameSync(staging, path);
        acquired = true;
        return () => removeLabelLock(path, owner);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code) &&
            !(error.code === "EPERM" && lstatSync(path, { throwIfNoEntry: false }))) throw error;
      }
      reapLabelLock(path);
      if (!lstatSync(path, { throwIfNoEntry: false })) continue;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return;
      await delay(Math.min(remaining, LEAD_LABEL_LOCK_RETRY_MS));
    }
  } finally {
    if (!acquired) removeLabelLock(staging, owner);
  }
}

async function withLabelLock(terminal, operation, cancelled) {
  const release = await acquireLabelLock(terminal, cancelled).catch(() => undefined);
  if (!release) return;
  try {
    return await operation();
  } finally {
    try {
      release();
    } catch {
      // The PID and expiry allow a later process to reclaim an abandoned lock.
    }
  }
}

function runLeadHc({ hcCmd, env, id }, command, args) {
  return new Promise((resolve) => {
    execFile(hcCmd, [command, id, ...args], {
      env, timeout: LEAD_LABEL_TIMEOUT_MS, killSignal: "SIGKILL",
    }, (error, stdout) => resolve(error ? undefined : stdout));
  }).catch(() => {});
}

async function getLeadLabels(terminal) {
  const output = await runLeadHc(terminal, "get", ["--json"]);
  if (output === undefined) return undefined;
  try {
    const labels = JSON.parse(output)?.labels;
    if (isRecord(labels)) return labels;
  } catch {
    // An unreadable terminal cannot confirm who owns its labels.
  }
}

function setLeadLabels(terminal, labels) {
  const args = Object.values(LEAD_TERMINAL_LABELS).map((key) => (
    key + "=" + (typeof labels?.[key] === "string" ? labels[key] : "")
  ));
  return runLeadHc(terminal, "label", args);
}

function isLivePid(pid) {
  if (pid < 1 || pid > 0x7fffffff) return false;
  try {
    return process.kill(pid, 0);
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function isLiveLeadSession(session) {
  const match = typeof session === "string" && /^([1-9]\d*):[^:]+$/.exec(session);
  return !!match && isLivePid(Number(match[1]));
}

function restoreLeadLabels(terminal, session, previous) {
  return withLabelLock(terminal, async () => {
    const { role, session: sessionKey } = LEAD_TERMINAL_LABELS;
    // Retry once when an unreadable response leaves the current owner unknown.
    const current = await getLeadLabels(terminal) ?? await getLeadLabels(terminal);
    if (current?.[sessionKey] !== session) return;
    const liveOuter = previous[role] === "lead" && isLiveLeadSession(previous[sessionKey]);
    await setLeadLabels(terminal, liveOuter ? previous : undefined);
  });
}

function claimLeadLabels(terminal, { cmd, session }, signals) {
  const { env } = terminal;
  const keys = LEAD_TERMINAL_LABELS;
  return withLabelLock(terminal, async () => {
    if (signals.pending) return;
    const previous = await getLeadLabels(terminal);
    if (signals.pending || previous === undefined) return;
    await setLeadLabels(terminal, {
      [keys.role]: "lead",
      [keys.agent]: env.HERDR_LEAD_AGENT,
      [keys.cli]: cliName(cmd),
      [keys.target]: env.HERDR_TARGET_DIR,
      [keys.model]: env.HERDR_LEAD_MODEL,
      [keys.session]: session,
    });
    return previous;
  }, () => signals.pending);
}

async function launchLabeledLead({ cmd, args, cwd }, terminal, signals) {
  const session = process.pid + ":" + randomUUID();
  const previous = await claimLeadLabels(terminal, { cmd, session }, signals);
  try {
    if (!signals.pending) return await spawnSession(cmd, args, { cwd, env: terminal.env, signals });
  } finally {
    if (previous !== undefined) await restoreLeadLabels(terminal, session, previous);
  }
}

export async function launchLead(spec, options = {}) {
  const { cmd, args, cwd } = spec;
  const model = explicitModel(cmd, args) ?? spec.env?.HERDR_LEAD_MODEL;
  const env = model ? { ...(spec.env ?? process.env), HERDR_LEAD_MODEL: model } : spec.env;
  const id = spec.env?.HC_TERMINAL_ID;
  if (typeof id !== "string" || !id) {
    return spawnWithSignals(cmd, args, { cwd, env });
  }

  const signals = watchSessionSignals();
  const terminal = { id, hcCmd: options.hcCmd ?? "hc", env, homeDir: options.homeDir ?? homedir() };
  try {
    const result = await launchLabeledLead(spec, terminal, signals).catch((error) => {
      if (!signals.pending) throw error;
    });
    return signals.pending ? { code: null, signal: signals.pending } : result;
  } finally {
    signals.close();
  }
}
