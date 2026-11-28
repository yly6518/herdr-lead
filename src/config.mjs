import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function expandHome(path, homeDir = homedir()) {
  if (path === "~") return homeDir;
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    return join(homeDir, path.slice(2));
  }
  return path;
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readJson(path, { optional = false } = {}) {
  let contents;
  try {
    contents = readFileSync(path, "utf8");
  } catch (error) {
    if (optional && error.code === "ENOENT") return undefined;
    throw new Error("Cannot read " + path + ": " + error.message, { cause: error });
  }

  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error("Invalid JSON in " + path + ": " + error.message, { cause: error });
  }
}

function isArgument(value) {
  return typeof value === "string" && !value.includes("\0");
}

function isNonemptyString(value) {
  return isArgument(value) && value.trim().length > 0;
}

function validateConfig(config, source) {
  if (!isRecord(config)) throw new Error(source + " must contain a JSON object");
  if (!isNonemptyString(config.workspace)) {
    throw new Error(source + ": workspace must be a nonempty path");
  }
  if (!isRecord(config.agents)) throw new Error(source + ": agents must be an object");

  for (const [key, agent] of Object.entries(config.agents)) {
    const label = source + ": agents." + key;
    if (!isRecord(agent)) throw new Error(label + " must be an object");
    for (const field of ["name", "cmd", "icon"]) {
      if (!isNonemptyString(agent[field])) {
        throw new Error(label + "." + field + " must be a nonempty string");
      }
    }
    if (!Array.isArray(agent.args) || !agent.args.every(isArgument)) {
      throw new Error(label + ".args must be an array of strings");
    }
    if (typeof agent.tint !== "boolean") throw new Error(label + ".tint must be a boolean");
    if (agent.env !== undefined && (
      !isRecord(agent.env) || !Object.entries(agent.env).every(
        ([name, value]) => name.length > 0 && !/[=\0]/.test(name) && isArgument(value),
      )
    )) {
      throw new Error(label + ".env must be an object of environment names and string values");
    }
  }
  return config;
}

export function loadAgentsConfig({
  repoRoot,
  homeDir = homedir(),
  userConfigPath = join(homeDir, ".config", "herdr-lead", "agents.json"),
}) {
  const bundledPath = join(repoRoot, "agents.json");
  const bundled = validateConfig(readJson(bundledPath), bundledPath);
  if (userConfigPath === null) return bundled;

  const overridePath = expandHome(userConfigPath, homeDir);
  const override = readJson(overridePath, { optional: true });
  if (override === undefined) return bundled;
  if (!isRecord(override)) throw new Error(overridePath + " must contain a JSON object");
  if (Object.hasOwn(override, "agents") && !isRecord(override.agents)) {
    throw new Error(overridePath + ": agents must be an object");
  }

  const changes = Object.entries(override.agents ?? {}).map(([key, agent]) => {
    if (!isRecord(agent)) throw new Error(overridePath + ": agents." + key + " must be an object");
    const base = Object.hasOwn(bundled.agents, key) ? bundled.agents[key] : undefined;
    return [key, { ...base, ...agent }];
  });
  const agents = { ...bundled.agents, ...Object.fromEntries(changes) };
  return validateConfig({ ...bundled, ...override, agents }, overridePath);
}

export function interpolate(str, vars) {
  return str.replace(/\{(target_dir|workspace)\}/g, (match, name) => (
    Object.hasOwn(vars, name) ? vars[name] : match
  ));
}
