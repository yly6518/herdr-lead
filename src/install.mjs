import { randomUUID } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expandHome, isRecord, loadAgentsConfig, loadWorkersConfig, readJson } from "./config.mjs";
import { isCommandInstalled } from "./launcher.mjs";

export { isCommandInstalled };

function installPaths({
  homeDir = homedir(),
  binDir = join(homeDir, ".local", "bin"),
  herdrAppHome = join(homeDir, ".config", "herdr-app"),
}) {
  const configDir = resolve(homeDir, ".config", "herdr-lead");
  return {
    workspace: join(configDir, "workspace"),
    config: join(configDir, "agents.json"),
    workers: join(configDir, "workers.json"),
    keys: join(configDir, "installed-keys.json"),
    link: resolve(expandHome(binDir, homeDir), "herdr-lead"),
    programs: resolve(expandHome(herdrAppHome, homeDir), "programs.json"),
  };
}

function planDirectory(plan, path) {
  const existing = statSync(path, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error(path + " must be a directory");
  if (!existing && !plan.some((item) => item.action === "mkdir" && item.path === path)) {
    plan.push({ action: "mkdir", path, apply: () => mkdirSync(path, { recursive: true }) });
  }
}

function replaceAtomically(path, write) {
  const temporary = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  try {
    write(temporary);
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function planCopy(plan, source, path, force, render) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing && !force) {
    plan.push({ action: "preserve", path, reason: "File already exists" });
    return;
  }
  if (existing && !existing.isFile() && !existing.isSymbolicLink()) {
    throw new Error("Cannot replace " + path + " with a file");
  }
  const contents = render?.(source);
  plan.push({
    action: existing ? "replace" : "copy",
    path,
    source,
    apply: () => {
      function copy(destination) {
        if (contents === undefined) copyFileSync(source, destination, constants.COPYFILE_EXCL);
        else writeFileSync(destination, contents, { flag: "wx", mode: 0o600 });
      }
      if (existing) replaceAtomically(path, copy);
      else copy(path);
    },
  });
}

function planWorkspace(plan, source, path, force, render) {
  planDirectory(plan, path);
  const info = statSync(source, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isDirectory()) throw new Error(source + " must be a directory");

  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(path, entry.name);
    if (entry.isDirectory()) planWorkspace(plan, from, to, force, render);
    if (entry.isFile()) planCopy(plan, from, to, force, render);
  }
}

function linkTarget(path) {
  return resolve(dirname(path), readlinkSync(path));
}

function planLink(plan, source, path, force) {
  if (!isCommandInstalled(source)) throw new Error(source + " is missing or not executable");

  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() && linkTarget(path) === source) {
    plan.push({ action: "preserve", path, reason: "Already linked to " + source });
    return;
  }
  if (existing && !existing.isSymbolicLink() && (!force || !existing.isFile())) {
    throw new Error("Refusing to replace " + path + (existing.isFile() ? " without --force" : ""));
  }

  planDirectory(plan, dirname(path));
  plan.push({
    action: existing ? "replace-link" : "link",
    path,
    target: source,
    apply: () => {
      const link = (destination) => symlinkSync(source, destination, "file");
      if (existing) replaceAtomically(path, link);
      else link(path);
    },
  });
}

function readPrograms(path) {
  const value = readJson(path, { optional: true });
  if (value !== undefined && (!isRecord(value) || (
    Object.hasOwn(value, "programs") && !isRecord(value.programs)
  ))) {
    throw new Error(path + " must contain a JSON object with an optional programs object");
  }
  return value;
}

function readKeys(path) {
  const value = readJson(path, { optional: true });
  if (value !== undefined && (
    !Array.isArray(value) || !value.every((key) => typeof key === "string" && key.startsWith("lead-"))
  )) {
    throw new Error(path + " must contain an array of lead-* program keys");
  }
  return value;
}

function isLeadProgram(key, program) {
  return key.startsWith("lead-") && Array.isArray(program?.run) && program.run[0] === "herdr-lead";
}

function planJson(plan, path, before, after, details) {
  const previous = JSON.stringify(before);
  if (JSON.stringify(after) === previous) return;
  planDirectory(plan, dirname(path));
  plan.push({
    ...details,
    path,
    apply: () => {
      if (JSON.stringify(readJson(path, { optional: true })) !== previous) {
        throw new Error(path + " changed during setup. Rerun the command to reconcile changes.");
      }
      const contents = JSON.stringify(after, null, 2) + "\n";
      replaceAtomically(path, (temporary) => {
        writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
      });
    },
  });
}

function selectedAgents(agents, agentsFilter, installedOnly, pathEnv) {
  if (agentsFilter !== undefined) {
    if (!Array.isArray(agentsFilter)) throw new Error("Agent filter must be an array of agent keys");
    for (const key of agentsFilter) {
      if (!Object.hasOwn(agents, key)) throw new Error("Unknown agent " + JSON.stringify(key));
    }
    return [...new Set(agentsFilter)];
  }
  return Object.keys(agents).filter((key) => (
    !installedOnly || isCommandInstalled(agents[key].cmd, pathEnv)
  ));
}

function applyPlan(plan, dryRun) {
  if (!dryRun) {
    for (const { apply } of plan) apply?.();
  }
  return plan.map(({ apply, ...action }) => action);
}

export function installLead({
  repoRoot,
  homeDir = homedir(),
  binDir,
  herdrAppHome,
  agentsFilter,
  installedOnly = true,
  force = false,
  dryRun = false,
  pathEnv,
}) {
  const paths = installPaths({ homeDir, binDir, herdrAppHome });
  const root = resolve(repoRoot);
  const config = loadAgentsConfig({
    repoRoot: root,
    homeDir,
    userConfigPath: force ? null : paths.config,
  });
  loadWorkersConfig({ repoRoot: root, homeDir, userConfigPath: null });
  const selected = selectedAgents(config.agents, agentsFilter, installedOnly, pathEnv);
  const plan = [];
  const workspaceSource = join(root, "workspace");
  const mcpTemplates = new Set([
    join(workspaceSource, ".mcp.json"),
    join(workspaceSource, ".agents", "plugins", "herdr-lead", "mcp_config.json"),
  ]);
  planWorkspace(plan, workspaceSource, paths.workspace, force, (source) => {
    if (!mcpTemplates.has(source)) return undefined;
    const document = readJson(source);
    const server = document?.mcpServers?.["herdr-lead"];
    if (!isRecord(server)) throw new Error(source + " must declare the herdr-lead MCP server.");
    server.command = paths.link;
    return JSON.stringify(document, null, 2) + "\n";
  });
  planDirectory(plan, join(paths.workspace, "skills", "herdr-orchestrate"));
  planCopy(plan, join(root, "agents.json"), paths.config, force);
  planCopy(plan, join(root, "workers.json"), paths.workers, force);
  planLink(plan, join(root, "bin", "herdr-lead.mjs"), paths.link, force);

  const document = readPrograms(paths.programs);
  const programs = { ...document?.programs };
  const previousKeys = readKeys(paths.keys);
  const managed = new Set(previousKeys);
  const agents = [];
  const changed = [];
  for (const key of selected) {
    const programKey = "lead-" + key;
    const existing = programs[programKey];
    if (Object.hasOwn(programs, programKey) && !isLeadProgram(programKey, existing)) {
      plan.push({
        action: "preserve", path: paths.programs, key: programKey, reason: "User program",
      });
      continue;
    }

    const { name, icon, tint } = config.agents[key];
    const program = { ...existing, name, icon, tint, run: ["herdr-lead", key] };
    if (JSON.stringify(existing) !== JSON.stringify(program)) {
      programs[programKey] = program;
      changed.push(programKey);
    }
    managed.add(programKey);
    agents.push(key);
  }

  // Record ownership first so an interrupted install can still be uninstalled.
  if (managed.size > 0) {
    planJson(plan, paths.keys, previousKeys, [...managed], { action: "record-keys" });
  }
  if (changed.length > 0) {
    planJson(plan, paths.programs, document, { ...document, programs }, {
      action: "register", keys: changed,
    });
  }
  return { agents, actions: applyPlan(plan, dryRun) };
}

export function uninstallLead({ homeDir = homedir(), binDir, herdrAppHome, dryRun = false } = {}) {
  const paths = installPaths({ homeDir, binDir, herdrAppHome });
  const plan = [];
  const keys = readKeys(paths.keys);
  const document = readPrograms(paths.programs);
  const programs = { ...document?.programs };
  const removed = [];
  for (const key of keys ?? Object.keys(programs)) {
    if (Object.hasOwn(programs, key) && isLeadProgram(key, programs[key])) {
      delete programs[key];
      removed.push(key);
    }
  }
  if (removed.length > 0) {
    planJson(plan, paths.programs, document, { ...document, programs }, {
      action: "unregister", keys: removed,
    });
  }
  if (lstatSync(paths.link, { throwIfNoEntry: false })?.isSymbolicLink() &&
      basename(linkTarget(paths.link)) === "herdr-lead.mjs") {
    plan.push({ action: "unlink", path: paths.link, apply: () => unlinkSync(paths.link) });
  }
  if (keys !== undefined || removed.length > 0) {
    // An empty manifest distinguishes a completed uninstall from a legacy install.
    planJson(plan, paths.keys, keys, [], { action: "clear-keys" });
  }

  return {
    actions: applyPlan(plan, dryRun),
    note: "User workspace preserved at " + paths.workspace,
  };
}
