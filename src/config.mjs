import { createHash, randomUUID } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";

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

export function isWithinDirectory(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function onlyFields(object, fields, label) {
  if (!isRecord(object)) throw new Error(label + " must be an object");
  for (const key of Object.keys(object)) {
    if (!fields.includes(key)) throw new Error(label + ": unknown field " + key);
  }
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(label + " must be a positive safe integer");
}

function validateDuty(name, duty, duties, tiers) {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) throw new Error("Invalid duty name " + name);
  const label = "duties." + name;
  onlyFields(duty, ["slots", "tier", "allowedTiers", "fallback", "when"], label);
  positiveInteger(duty.slots, label + ".slots");
  const tierExists = (tier) => isNonemptyString(tier) && Object.hasOwn(tiers, tier);
  if (!tierExists(duty.tier)) throw new Error(label + ".tier must name a local Worker tier");
  const { allowedTiers = [duty.tier], fallback = [] } = duty;
  if (!Array.isArray(allowedTiers) || !allowedTiers.includes(duty.tier) || !allowedTiers.every(tierExists)) {
    throw new Error(label + ".allowedTiers must contain the default tier and only existing Worker tiers");
  }
  if (!Array.isArray(fallback) || new Set(fallback).size !== fallback.length ||
      !fallback.every((other) => typeof other === "string" && other !== name && Object.hasOwn(duties, other))) {
    throw new Error(label + ".fallback must name distinct other duties");
  }
  if (duty.when !== undefined && !isNonemptyString(duty.when)) throw new Error(label + ".when must be nonempty");
  return { ...duty, allowedTiers, fallback };
}

export function canonicalPath(path) {
  // A preview directory or optional guide may not exist yet. Resolve its existing ancestors.
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry) {
    try {
      return realpathSync(path);
    } catch (error) {
      if (!entry.isSymbolicLink()) throw error;
      throw new Error("Cannot resolve symbolic link " + path + ": " + error.message, { cause: error });
    }
  }
  const parent = dirname(path);
  return parent === path ? path : join(canonicalPath(parent), basename(path));
}

function checkedRealpath(root, path) {
  const actual = canonicalPath(path);
  if (!isWithinDirectory(canonicalPath(root), actual)) throw new Error(path + " escapes teamRoot " + root);
  return actual;
}

function teamGuide(root, guide) {
  if (!isNonemptyString(guide) || isAbsolute(guide) || win32.isAbsolute(guide) || !isWithinDirectory(root, resolve(root, guide))) {
    throw new Error("guide must be a relative path inside teamRoot");
  }
  const actual = checkedRealpath(root, resolve(root, guide));
  return statSync(actual, { throwIfNoEntry: false })?.isFile() ? actual : null;
}

function teamSearchRoots(cwd, target) {
  if (!cwd) return [target ?? process.cwd()];
  const roots = [cwd];
  if (target && isWithinDirectory(target, cwd)) {
    while (relative(target, roots.at(-1)) !== "") roots.push(dirname(roots.at(-1)));
  } else if (target) {
    roots.push(target);
  }
  return roots;
}

export function loadTeamConfig({ repoRoot, workersConfig, cwd, targetDir, homeDir }) {
  const start = cwd == null ? undefined : resolve(expandHome(cwd, homeDir));
  const target = targetDir == null ? undefined : resolve(expandHome(targetDir, homeDir));
  let teamRoot = target ?? start ?? process.cwd();
  let configPath = join(repoRoot, "team.json");
  let source = "bundled";
  for (const root of teamSearchRoots(start, target)) {
    const path = join(root, ".herdr", "team.json");
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const actual = checkedRealpath(root, path);
    if (!statSync(actual).isFile()) throw new Error(path + " must be a regular file");
    teamRoot = root;
    configPath = actual;
    source = "project";
    break;
  }
  const team = readJson(configPath);
  try {
    onlyFields(team, ["version", "maxWorkers", "duties", "guide"], "team");
    if (team.version !== 1) throw new Error("version must be 1");
    positiveInteger(team.maxWorkers, "maxWorkers");
    if (!isRecord(team.duties) || !Object.keys(team.duties).length) throw new Error("duties must be a nonempty object");
    const duties = Object.fromEntries(Object.entries(team.duties).map(([name, duty]) => [
      name, validateDuty(name, duty, team.duties, workersConfig.tiers),
    ]));
    const { guide = ".herdr/team.md" } = team;
    const guidePath = teamGuide(teamRoot, guide);
    const teamId = createHash("sha256").update(canonicalPath(teamRoot)).digest("hex").slice(0, 12);
    return { ...team, duties, guide, source, configPath, teamRoot, teamId, guidePath };
  } catch (error) {
    throw new Error(configPath + ": " + error.message, { cause: error });
  }
}

export function initTeamConfig({ repoRoot, cwd, force = false }) {
  const root = resolve(cwd);
  const dir = join(root, ".herdr");
  mkdirSync(dir, { recursive: true });
  const actualDir = checkedRealpath(root, dir);
  const path = join(actualDir, "team.json");
  const template = join(repoRoot, "team.json");
  if (!force) {
    try {
      copyFileSync(template, path, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === "EEXIST") throw new Error(path + " already exists. Use --force to replace it.", { cause: error });
      throw error;
    }
  } else {
    // Replace the directory entry atomically, including when the previous file was a link.
    const temporary = join(actualDir, ".team-" + randomUUID() + ".tmp");
    copyFileSync(template, temporary, constants.COPYFILE_EXCL);
    try {
      renameSync(temporary, path);
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
  }
  return path;
}

export function interpolate(str, vars) {
  return str.replace(/\{(target_dir|workspace)\}/g, (match, name) => (
    Object.hasOwn(vars, name) ? vars[name] : match
  ));
}
