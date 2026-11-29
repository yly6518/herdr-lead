import { randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readlinkSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expandHome, isRecord, loadAgentsConfig, loadWorkersConfig, readJson } from "./config.mjs";
import { isCommandInstalled } from "./launcher.mjs";

export { isCommandInstalled };

const mcpKey = "herdr-lead";
const agyWorkspaceMcp = join(".agents", "mcp_config.json");

function installPaths({
  homeDir = homedir(),
  binDir = join(homeDir, ".local", "bin"),
  herdrAppHome = join(homeDir, ".config", "herdr-app"),
  agyConfigDir = join(homeDir, ".gemini", "config"),
}) {
  const configDir = resolve(homeDir, ".config", "herdr-lead");
  return {
    workspace: join(configDir, "workspace"),
    config: join(configDir, "agents.json"),
    workers: join(configDir, "workers.json"),
    keys: join(configDir, "installed-keys.json"),
    mcpManifest: join(configDir, "installed-mcp.json"),
    agyMcp: resolve(expandHome(agyConfigDir, homeDir), "mcp_config.json"),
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

function replaceAtomically(path, write, verify) {
  const temporary = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  try {
    write(temporary);
    verify?.();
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

function planWorkspace(plan, source, path, force, render, excluded) {
  const info = statSync(source, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new Error(source + " must be a directory");
  const entries = info ? readdirSync(source, { withFileTypes: true }) : [];
  const included = entries.filter((entry) => join(source, entry.name) !== excluded);
  if (entries.length > 0 && included.length === 0) return;

  planDirectory(plan, path);
  for (const entry of included) {
    const from = join(source, entry.name);
    const to = join(path, entry.name);
    if (entry.isDirectory()) planWorkspace(plan, from, to, force, render, excluded);
    if (entry.isFile()) planCopy(plan, from, to, force, render);
  }
}

const legacyFiles = ["plugin.json", "mcp_config.json"];

function isHerdrLeadCommand(command, link) {
  return typeof command === "string" &&
    (command === mcpKey || command === link || /[/\\]herdr-lead$/.test(command));
}

function isBundledLegacyPlugin(path, link) {
  try {
    const marker = readJson(join(path, "plugin.json"));
    const config = readJson(join(path, "mcp_config.json"));
    const servers = config?.mcpServers;
    const server = servers?.["herdr-lead"];
    return isRecord(marker) && Object.keys(marker).length === 1 && marker.name === "herdr-lead" &&
      isRecord(config) && Object.keys(config).length === 1 &&
      isRecord(servers) && Object.keys(servers).length === 1 &&
      isRecord(server) && Object.keys(server).length === 2 &&
      Array.isArray(server.args) && server.args.length === 1 && server.args[0] === "mcp" &&
      isHerdrLeadCommand(server.command, link);
  } catch {
    return false;
  }
}

function planLegacyPluginCleanup(plan, paths, force) {
  const agents = join(paths.workspace, ".agents");
  const plugins = join(agents, "plugins");
  const path = join(plugins, "herdr-lead");

  function inspect() {
    // lstat each of the managed ancestors so cleanup never follows a plugin symlink.
    for (const directory of [paths.workspace, agents, plugins, path]) {
      const info = lstatSync(directory, { throwIfNoEntry: false });
      if (!info) return undefined;
      if (!info.isDirectory()) return { reason: "Legacy plugin path is not a regular directory" };
    }
    const entries = readdirSync(path, { withFileTypes: true });
    if (entries.some((entry) => !entry.isFile() || !legacyFiles.includes(entry.name))) {
      return { reason: "Legacy plugin contains user files or links" };
    }
    if (!force && (entries.length !== legacyFiles.length || !isBundledLegacyPlugin(path, paths.link))) {
      return { reason: "Legacy plugin configuration was modified" };
    }
    return { files: entries.map((entry) => entry.name) };
  }

  const legacy = inspect();
  if (!legacy) return;
  if (legacy.reason) {
    plan.push({ action: "preserve", path, reason: legacy.reason });
    return;
  }

  plan.push({
    action: "remove-legacy",
    path,
    apply: () => {
      // Recheck the directory after the new configuration and executable are in place.
      const current = inspect();
      if (!current) return;
      if (current.reason) throw new Error(path + " changed during setup. Rerun install to reconcile it.");
      for (const file of current.files) unlinkSync(join(path, file));
      rmdirSync(path);
      try {
        rmdirSync(plugins);
      } catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
      }
    },
  });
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

function readMcpFile(path, homeDir) {
  const parents = [];
  // Inspect the managed path from HOME down, including HOME itself.
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    parents.unshift(dir);
    if (dir === homeDir) break;
  }
  for (const dir of parents) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) return {};
    if (!info.isDirectory()) return { reason: "MCP parent is a symlink or is not a directory" };
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return {};
  if (!info.isFile()) return { reason: "MCP config is a symlink or is not a regular file" };

  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { dev, ino, mode } = fstatSync(fd);
    if (dev !== info.dev || ino !== info.ino) throw mcpFileChanged(path);
    return { contents: readFileSync(fd), mode: mode & 0o7777, dev, ino };
  } finally {
    closeSync(fd);
  }
}

function parseMcpObject(path, contents) {
  const input = contents?.toString("utf8");
  let value;
  try {
    value = input?.trim() ? JSON.parse(input) : {};
  } catch {
    // JSON.parse errors can include fragments of tokens or environment values.
    throw new Error("Invalid JSON in " + path);
  }
  if (!isRecord(value)) throw new Error(path + " must contain a JSON object");
  return value;
}

function parseMcpConfig(path, contents) {
  const document = parseMcpObject(path, contents);
  if (Object.hasOwn(document, "mcpServers") && !isRecord(document.mcpServers)) {
    throw new Error(path + " mcpServers must be a JSON object");
  }
  return document;
}

function readMcpConfig(path, homeDir, { strict = true } = {}) {
  const file = readMcpFile(path, homeDir);
  if (file.reason) return { file, reason: file.reason };
  try {
    const document = parseMcpConfig(path, file.contents);
    return { file, document, servers: document.mcpServers ?? {} };
  } catch (error) {
    if (strict) throw error;
    return { file, reason: error.message };
  }
}

function loadMcpTemplate(path, link) {
  const document = parseMcpConfig(path, readFileSync(path));
  const server = document.mcpServers?.[mcpKey];
  if (!isRecord(server)) throw new Error(path + " must declare the herdr-lead MCP server.");
  server.command = link;
  return document;
}

function readMcpManifest(path, homeDir) {
  const file = readMcpFile(path, homeDir);
  if (file.reason) throw new Error(path + ": " + file.reason);
  const { agyGlobal } = parseMcpObject(path, file.contents);
  if (agyGlobal !== undefined && typeof agyGlobal !== "boolean") {
    throw new Error(path + " agyGlobal must be a boolean");
  }
  return { file, agyGlobal };
}

function mcpAction(action, path, reason) {
  return { action, path, key: mcpKey, ...(reason && { reason }) };
}

function mcpFileChanged(path) {
  return new Error(path + " changed during setup. Rerun the command to reconcile changes.");
}

function verifyMcpFile(path, homeDir, before) {
  if (!isDeepStrictEqual(readMcpFile(path, homeDir), before)) throw mcpFileChanged(path);
}

function planMcpWrite(plan, path, homeDir, before, value, action, verify) {
  plan.push({
    ...mcpAction(action, path),
    apply: () => {
      verifyMcpFile(path, homeDir, before);
      mkdirSync(dirname(path), { recursive: true });
      replaceAtomically(path, (temporary) => {
        writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        chmodSync(temporary, before.mode ?? 0o600);
      }, () => {
        verify?.();
        verifyMcpFile(path, homeDir, before);
      });
    },
  });
}

function planMcpManifest(plan, path, homeDir, manifest, agyGlobal) {
  if (manifest.agyGlobal !== agyGlobal) {
    planMcpWrite(plan, path, homeDir, manifest.file, { agyGlobal }, "record-mcp");
  }
}

function isHerdrMcpLaunch(server, link) {
  return isRecord(server) && isHerdrLeadCommand(server.command, link) &&
    isDeepStrictEqual(server.args, ["mcp"]);
}

function isInstalledMcpCommand(command, link) {
  if (command === link || command === mcpKey) return true;
  try {
    return isAbsolute(command) && lstatSync(command, { throwIfNoEntry: false })?.isSymbolicLink() &&
      basename(linkTarget(command)) === "herdr-lead.mjs";
  } catch {
    return false;
  }
}

function isManagedGlobalMcp(server, expected, agyGlobal) {
  if (agyGlobal === false || !isHerdrMcpLaunch(server, expected.command) ||
      !isInstalledMcpCommand(server.command, expected.command)) return false;
  const bundled = { ...expected, command: server.command };
  // An older registration may only have the command and args.
  return Object.entries(server).every(([key, value]) => (
    Object.hasOwn(bundled, key) && isDeepStrictEqual(value, bundled[key])
  ));
}

function planRemoveGlobalMcp(plan, paths, homeDir, expected, manifest, global) {
  if (global.reason) {
    plan.push(mcpAction("preserve", paths.agyMcp, global.reason));
    return;
  }
  const servers = { ...global.servers };
  const managed = isManagedGlobalMcp(servers[mcpKey], expected, manifest.agyGlobal);
  if (managed) {
    delete servers[mcpKey];
    planMcpWrite(plan, paths.agyMcp, homeDir, global.file,
      { ...global.document, mcpServers: servers }, "unregister-mcp");
  } else if (Object.hasOwn(servers, mcpKey)) {
    plan.push(mcpAction("preserve", paths.agyMcp, "User MCP server"));
  }
  if (managed || manifest.agyGlobal) planMcpManifest(plan, paths.mcpManifest, homeDir, manifest, false);
}

function planWorkspaceMcp(plan, path, homeDir, workspace, template, force) {
  if (workspace.reason || (Object.hasOwn(workspace.servers, mcpKey) && !force)) {
    plan.push(mcpAction("preserve", path, workspace.reason ?? "Workspace MCP server already exists"));
    return;
  }
  const value = workspace.file.contents
    ? { ...workspace.document, mcpServers: { ...workspace.servers, [mcpKey]: template.mcpServers[mcpKey] } }
    : template;
  if (isDeepStrictEqual(value, workspace.document)) return;
  planMcpWrite(plan, path, homeDir, workspace.file, value, workspace.file.contents ? "replace" : "copy");
}

function canRemoveWorkspaceMcp(workspace, expected, force) {
  if (workspace.reason || Object.keys(workspace.document).length !== 1 ||
      Object.keys(workspace.servers).length !== 1) return false;
  const server = workspace.servers[mcpKey];
  if (!isHerdrMcpLaunch(server, expected.command)) return false;
  if (isDeepStrictEqual(server, { ...expected, command: server.command })) return true;
  if (!force) return false;

  const { command, args, timeoutSeconds, tools, ...custom } = server;
  return Object.keys(custom).length === 0 &&
    (timeoutSeconds === undefined || Number.isFinite(timeoutSeconds)) &&
    (tools === undefined || (isRecord(tools) && Object.entries(tools).every(([name, settings]) => (
      Object.hasOwn(expected.tools ?? {}, name) && isRecord(settings) &&
      Object.keys(settings).length === 1 && typeof settings.eager === "boolean"
    ))));
}

function planAgyMcpInstall(plan, paths, homeDir, template, { selected, agyGlobalMcp, force }) {
  const manifest = readMcpManifest(paths.mcpManifest, homeDir);
  if (!selected && manifest.agyGlobal) return;
  const path = join(paths.workspace, agyWorkspaceMcp);
  const workspace = readMcpConfig(path, homeDir, { strict: false });
  const expected = template.mcpServers[mcpKey];
  if (!selected || !agyGlobalMcp) {
    planWorkspaceMcp(plan, path, homeDir, workspace, template, force);
    if (selected && manifest.agyGlobal) {
      planRemoveGlobalMcp(plan, paths, homeDir, expected, manifest, readMcpConfig(paths.agyMcp, homeDir));
    }
    return;
  }

  const global = readMcpConfig(paths.agyMcp, homeDir);
  const existing = global.servers?.[mcpKey];
  const managed = isManagedGlobalMcp(existing, expected, manifest.agyGlobal);
  if (global.reason || (Object.hasOwn(global.servers, mcpKey) && !managed && !force)) {
    plan.push(mcpAction("preserve", paths.agyMcp, global.reason ?? "User MCP server"));
    planWorkspaceMcp(plan, path, homeDir, workspace, template, force);
    return;
  }

  const removable = canRemoveWorkspaceMcp(workspace, expected, force);
  const workspaceServer = Object.hasOwn(workspace.servers ?? {}, mcpKey);
  if (workspace.reason || (workspaceServer && !removable)) {
    plan.push(mcpAction("preserve", path, workspace.reason ?? "User workspace MCP configuration"));
    if (managed && workspaceServer) {
      planRemoveGlobalMcp(plan, paths, homeDir, expected, manifest, global);
    } else {
      plan.push(mcpAction("preserve", paths.agyMcp, "Workspace MCP configuration takes precedence"));
    }
    return;
  }

  // Record ownership before exposing the global server to Antigravity.
  planMcpManifest(plan, paths.mcpManifest, homeDir, manifest, true);
  if (!isDeepStrictEqual(existing, expected)) {
    planMcpWrite(plan, paths.agyMcp, homeDir, global.file, {
      ...global.document, mcpServers: { ...global.servers, [mcpKey]: expected },
    }, "register-mcp", () => verifyMcpFile(path, homeDir, workspace.file));
  }
  if (removable) {
    plan.push({
      ...mcpAction("remove-workspace-mcp", path),
      apply: () => {
        verifyMcpFile(path, homeDir, workspace.file);
        unlinkSync(path);
      },
    });
  }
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
  agyConfigDir,
  agentsFilter,
  installedOnly = true,
  agyGlobalMcp = true,
  force = false,
  dryRun = false,
  pathEnv,
}) {
  const paths = installPaths({ homeDir, binDir, herdrAppHome, agyConfigDir });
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
  const claudeTemplate = join(workspaceSource, ".mcp.json");
  const agyTemplate = join(workspaceSource, agyWorkspaceMcp);
  planWorkspace(plan, workspaceSource, paths.workspace, force, (source) => {
    if (source !== claudeTemplate) return undefined;
    return JSON.stringify(loadMcpTemplate(source, paths.link), null, 2) + "\n";
  }, agyTemplate);
  planDirectory(plan, join(paths.workspace, "skills", "herdr-orchestrate"));
  planCopy(plan, join(root, "agents.json"), paths.config, force);
  planCopy(plan, join(root, "workers.json"), paths.workers, force);
  planLink(plan, join(root, "bin", "herdr-lead.mjs"), paths.link, force);
  if (statSync(agyTemplate, { throwIfNoEntry: false })) {
    const template = loadMcpTemplate(agyTemplate, paths.link);
    planAgyMcpInstall(plan, paths, resolve(homeDir), template, {
      selected: selected.includes("agy"), agyGlobalMcp, force,
    });
  }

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
  planLegacyPluginCleanup(plan, paths, force);
  return { agents, actions: applyPlan(plan, dryRun) };
}

export function uninstallLead({
  homeDir = homedir(), binDir, herdrAppHome, agyConfigDir, dryRun = false,
} = {}) {
  const paths = installPaths({ homeDir, binDir, herdrAppHome, agyConfigDir });
  const plan = [];
  const home = resolve(homeDir);
  const manifest = readMcpManifest(paths.mcpManifest, home);
  if (manifest.agyGlobal !== false) {
    const global = readMcpConfig(paths.agyMcp, home);
    const source = join(fileURLToPath(new URL("../workspace/", import.meta.url)), agyWorkspaceMcp);
    const template = loadMcpTemplate(source, paths.link);
    planRemoveGlobalMcp(plan, paths, home, template.mcpServers[mcpKey], manifest, global);
  }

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
