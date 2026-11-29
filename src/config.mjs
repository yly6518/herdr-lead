import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const WORKER_PLACEMENTS = Object.freeze(["pane", "tab", "peek"]);
export const WORKER_ROLES = Object.freeze(["write", "review"]);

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

export function validateModelEffort({ model, effort }, label) {
  if (model !== undefined && !isNonemptyString(model)) {
    throw new Error(label + ".model must be a nonempty string");
  }
  if (effort !== undefined && (!isNonemptyString(effort) || /\s/.test(effort))) {
    throw new Error(label + ".effort must be a nonempty string without whitespace");
  }
}

function validateProfile(profile, label, requiredFields) {
  if (!isRecord(profile)) throw new Error(label + " must be an object");
  for (const field of requiredFields) {
    if (!isNonemptyString(profile[field])) {
      throw new Error(label + "." + field + " must be a nonempty string");
    }
  }
  if (!Array.isArray(profile.args) || !profile.args.every(isArgument)) {
    throw new Error(label + ".args must be an array of strings");
  }
  if (profile.env !== undefined && (
    !isRecord(profile.env) || !Object.entries(profile.env).every(
      ([name, value]) => name.length > 0 && !/[=\0]/.test(name) && isArgument(value),
    )
  )) {
    throw new Error(label + ".env must be an object of environment names and string values");
  }
  validateModelEffort(profile, label);
}

function validateAgentsConfig(config, source) {
  if (!isNonemptyString(config.workspace)) {
    throw new Error(source + ": workspace must be a nonempty path");
  }
  if (!isRecord(config.agents)) throw new Error(source + ": agents must be an object");

  for (const [key, agent] of Object.entries(config.agents)) {
    const label = source + ": agents." + key;
    validateProfile(agent, label, ["name", "cmd", "icon"]);
    if (typeof agent.tint !== "boolean") throw new Error(label + ".tint must be a boolean");
  }
}

function validateWorkersConfig(config, source) {
  if (!isRecord(config.tiers) || Object.keys(config.tiers).length === 0) {
    throw new Error(source + ": tiers must be a nonempty object");
  }
  if (!isNonemptyString(config.defaultTier) || !Object.hasOwn(config.tiers, config.defaultTier)) {
    throw new Error(source + ": defaultTier must name a configured tier");
  }
  if (!WORKER_PLACEMENTS.includes(config.defaultPlacement)) {
    throw new Error(source + ": defaultPlacement must be pane, tab, or peek");
  }
  for (const [key, tier] of Object.entries(config.tiers)) {
    const label = source + ": tiers." + key;
    if (isRecord(tier)) {
      if (tier.args === undefined) tier.args = [];
      if (tier.role === undefined) tier.role = "write";
    }
    validateProfile(tier, label, ["cmd", "when"]);
    if (!WORKER_ROLES.includes(tier.role)) throw new Error(label + ".role must be write or review");
  }
}

function loadProfiles(
  { repoRoot, homeDir = homedir(), userConfigPath },
  filename, group, validate,
) {
  const bundledPath = join(repoRoot, filename);
  const bundled = readJson(bundledPath);
  if (!isRecord(bundled)) throw new Error(bundledPath + " must contain a JSON object");
  validate(bundled, bundledPath);
  if (userConfigPath === null) return bundled;

  const overridePath = expandHome(
    userConfigPath ?? join(homeDir, ".config", "herdr-lead", filename), homeDir,
  );
  const override = readJson(overridePath, { optional: true });
  if (override === undefined) return bundled;
  if (!isRecord(override)) throw new Error(overridePath + " must contain a JSON object");
  if (Object.hasOwn(override, group) && !isRecord(override[group])) {
    throw new Error(overridePath + ": " + group + " must be an object");
  }

  const defaults = bundled[group];
  const changes = Object.entries(override[group] ?? {}).map(([key, profile]) => {
    if (!isRecord(profile)) throw new Error(overridePath + ": " + group + "." + key + " must be an object");
    const base = Object.hasOwn(defaults, key) ? defaults[key] : undefined;
    const merged = { ...base, ...profile };
    if (profile.model === null) delete merged.model;
    if (profile.effort === null) delete merged.effort;
    return [key, merged];
  });
  const config = { ...bundled, ...override, [group]: { ...defaults, ...Object.fromEntries(changes) } };
  validate(config, overridePath);
  return config;
}

export function loadAgentsConfig(options) {
  return loadProfiles(options, "agents.json", "agents", validateAgentsConfig);
}

export function loadWorkersConfig(options) {
  return loadProfiles(options, "workers.json", "tiers", validateWorkersConfig);
}

export function interpolate(str, vars) {
  return str.replace(/\{(target_dir|workspace)\}/g, (match, name) => (
    Object.hasOwn(vars, name) ? vars[name] : match
  ));
}
