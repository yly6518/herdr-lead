import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expandHome, isRecord, loadAgentsConfig, loadWorkersConfig, readJson } from "./config.mjs";
import { isCommandInstalled } from "./launcher.mjs";

export { isCommandInstalled };

const mcpKey = "herdr-lead";
const agyWorkspaceMcp = join(".agents", "mcp_config.json");
const bundledRepoRoot = fileURLToPath(new URL("../", import.meta.url));

function installPaths({
  repoRoot = bundledRepoRoot,
  homeDir = homedir(),
  binDir = join(homeDir, ".local", "bin"),
  herdrAppHome = join(homeDir, ".config", "herdr-app"),
  agyConfigDir = join(homeDir, ".gemini", "config"),
}) {
  const configDir = resolve(homeDir, ".config", "herdr-lead");
  return {
    configDir,
    repoRoot: resolve(repoRoot),
    workspace: join(configDir, "workspace"),
    config: join(configDir, "agents.json"),
    workers: join(configDir, "workers.json"),
    keys: join(configDir, "installed-keys.json"),
    mcpManifest: join(configDir, "installed-mcp.json"),
    modsManifest: join(configDir, "installed-mods.json"),
    agyMcp: resolve(expandHome(agyConfigDir, homeDir), "mcp_config.json"),
    link: resolve(expandHome(binDir, homeDir), "herdr-lead"),
    programs: resolve(expandHome(herdrAppHome, homeDir), "programs.json"),
    modsDest: resolve(expandHome(herdrAppHome, homeDir), "mods"),
    defaultModsDest: resolve(homeDir, ".config", "herdr-app", "mods"),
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
    verify?.(temporary);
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

function verifyJson(path, expected, read) {
  if (JSON.stringify(read(path, { optional: true })) !== expected) throw setupFileChanged(path);
}

function planJson(plan, path, before, after, { read = readJson, ...details }) {
  const previous = JSON.stringify(before);
  if (JSON.stringify(after) === previous) return;
  plan.push({
    ...details,
    path,
    apply: () => {
      const verify = () => verifyJson(path, previous, read);
      verify();
      mkdirSync(dirname(path), { recursive: true });
      const contents = JSON.stringify(after, null, 2) + "\n";
      replaceAtomically(path, (temporary) => {
        writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
      }, verify);
    },
  });
}

const excludedModEntries = new Set(["RECIPE.md", "preview.png", ".DS_Store"]);
const isModHash = (hash) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
const MOD_MANIFEST_VERSION = 1;

function isModManifestEntry([key, hash]) {
  const segments = key.split("/");
  if (segments.length < 2 || segments.some((name) => !name || name === "." || name === ".." || name.includes("\0"))) {
    return false;
  }
  if (process.platform === "win32" && segments.some((name) => /[:\\]|[. ]$/.test(name))) return false;
  return isModHash(hash) || (Array.isArray(hash) && hash.length === 2 && hash.every(isModHash));
}

const isModEntries = (entries) => isRecord(entries) && Object.entries(entries).every(isModManifestEntry);

function isVersionedModsManifest(document) {
  return document?.version === MOD_MANIFEST_VERSION && isRecord(document.roots) &&
    Object.entries(document.roots).every(([root, entries]) => (
      isAbsolute(root) && root === resolve(root) && !root.includes("\0") && isModEntries(entries)
    )) && (!Object.hasOwn(document, "legacy") || isModEntries(document.legacy));
}

function readModsManifest(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(path + " must be a regular Mod manifest file");
  const { contents } = readRegularFile(path, info);
  let entries;
  try {
    entries = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new Error("Invalid JSON in " + path);
  }
  if (!isModEntries(entries) && !isVersionedModsManifest(entries)) {
    throw new Error(path + " must contain relative Mod paths and SHA-256 hashes");
  }
  return entries;
}

function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error.code !== "ENOENT" || lstatSync(path, { throwIfNoEntry: false })) throw error;
    return join(canonicalPath(dirname(path)), basename(path));
  }
}

function isWithin(root, path) {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function canonicalModsRoot({ repoRoot, modsDest }) {
  const root = canonicalPath(modsDest);
  if (isWithin(repoRoot, modsDest) || isWithin(canonicalPath(repoRoot), root) ||
      root === canonicalPath(join(repoRoot, "mods"))) {
    throw new Error(modsDest + " cannot be a Mod deployment inside the source repository");
  }
  return root;
}

function modOwnership(paths) {
  const root = canonicalModsRoot(paths);
  const previous = readModsManifest(paths.modsManifest);
  const roots = previous?.roots;
  const legacy = roots ? previous.legacy : previous;
  const migrate = legacy !== undefined && root === canonicalPath(paths.defaultModsDest);
  const entries = roots?.[root] ?? (migrate ? legacy : undefined);

  function manifestFor(files) {
    const hasFiles = Object.keys(files).length > 0;
    if (!hasFiles && entries === undefined) return previous;
    const updated = { ...roots };
    if (hasFiles) updated[root] = files;
    else delete updated[root];
    return {
      version: MOD_MANIFEST_VERSION, roots: updated,
      ...(legacy !== undefined && !migrate && { legacy }),
    };
  }
  return { root, previous, entries, manifestFor };
}

function* bundledModFiles(directory, prefix = "") {
  const atModRoot = /^[^/]+\/$/.test(prefix);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (excludedModEntries.has(entry.name)) continue;
    if (atModRoot && entry.name === "assets" && entry.isDirectory()) continue;
    const source = join(directory, entry.name);
    const key = prefix + entry.name;
    if (entry.isDirectory()) yield* bundledModFiles(source, key + "/");
    if (prefix && entry.isFile()) yield [key, source];
  }
}

function inspectModFile(root, key) {
  const segments = key.split("/");
  const path = join(root, ...segments);
  let parent = root;
  for (const segment of segments) {
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (!info) return { path, directory: parent === root ? undefined : dirname(parent) };
    if (!info.isDirectory()) return { path, blocked: parent };
    parent = join(parent, segment);
  }
  return { path, directory: dirname(path), info: lstatSync(path, { throwIfNoEntry: false }) };
}

function modHash(path, info) {
  const contents = info ? readRegularFile(path, info).contents : readFileSync(path);
  return createHash("sha256").update(contents).digest("hex");
}

function modHashMatches(hash, recorded) {
  return Array.isArray(recorded) ? recorded.includes(hash) : recorded === hash;
}

function matchingModHash({ path, info }, recorded) {
  if (recorded === undefined || !info?.isFile()) return undefined;
  const hash = modHash(path, info);
  return modHashMatches(hash, recorded) ? hash : undefined;
}

function modDestination(paths, root, expected) {
  return {
    root,
    verifyOwnership: () => {
      if (canonicalModsRoot(paths) !== root) throw setupFileChanged(paths.modsDest);
      verifyJson(paths.modsManifest, JSON.stringify(expected()), readModsManifest);
    },
  };
}

function verifyModFile({ root, verifyOwnership }, key, before) {
  const { path, info, blocked } = inspectModFile(root, key);
  const expected = before.info;
  if (blocked || info?.dev !== expected?.dev || info?.ino !== expected?.ino ||
      info?.size !== expected?.size || info?.ctimeMs !== expected?.ctimeMs ||
      (before.hash !== undefined && modHash(path, info) !== before.hash)) {
    throw setupFileChanged(path);
  }
  verifyOwnership();
}

function planModCopy(plan, destination, { key, source, hash, before }) {
  const { path } = before;
  plan.push({
    action: before.info ? "replace" : "copy", path, source,
    apply: () => {
      verifyModFile(destination, key, before);
      mkdirSync(dirname(path), { recursive: true });
      replaceAtomically(path, (temporary) => {
        copyFileSync(source, temporary, constants.COPYFILE_EXCL);
      }, (temporary) => {
        if (modHash(temporary) !== hash) throw setupFileChanged(source);
        verifyModFile(destination, key, before);
      });
    },
  });
}

function canPruneModDirectory(directory, retired) {
  if (![...retired].some((file) => file.startsWith(directory + sep))) return false;
  return readdirSync(directory, { withFileTypes: true }).every((entry) => {
    const path = join(directory, entry.name);
    return retired.has(path) || (entry.isDirectory() && canPruneModDirectory(path, retired));
  });
}

function isReplaceableModFile(info) {
  return info.isFile() || info.isSymbolicLink();
}

function planBundledMod(plan, destination, { key, source, recorded, retired, force }) {
  const current = inspectModFile(destination.root, key);
  const replacedByCleanup = retired.has(current.blocked) ||
    (current.info?.isDirectory() && canPruneModDirectory(current.path, retired));
  const before = replacedByCleanup ? { path: current.path } : current;
  const { path, info, blocked } = before;
  if (force && blocked) throw new Error(blocked + " must be a regular Mod directory");
  if (force && info && !isReplaceableModFile(info)) {
    throw new Error("Cannot replace " + path + " with a file");
  }
  const ownedHash = matchingModHash(before, recorded);
  if (blocked || (info && !force && ownedHash === undefined)) {
    const reason = recorded === undefined ? "File already exists" : "User modified mod file";
    plan.push({ action: "preserve", path, reason });
    return;
  }
  const hash = modHash(source);
  if (!force && hash === ownedHash) return { hash, staged: recorded };

  planModCopy(plan, destination, { key, source, hash, before: { ...before, hash: ownedHash } });
  // Either digest may still be on disk if the upgrade stops before it commits.
  return { hash, staged: ownedHash && ownedHash !== hash ? [ownedHash, hash] : hash };
}

function pruneModDirectories(root, directory) {
  for (let dir = directory; dir !== root; dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      if (error.code === "ENOTEMPTY" || error.code === "EEXIST") return;
      throw error;
    }
  }
}

function planModRemoval(plan, destination, { key, recorded, isSuperseded }) {
  const { root } = destination;
  const before = inspectModFile(root, key);
  const { path, info, blocked, directory } = before;
  if (blocked && isSuperseded?.(blocked)) return true;
  const hash = matchingModHash(before, recorded);
  if (blocked || (info && hash === undefined)) {
    plan.push({ action: "preserve", path, reason: "User modified mod file" });
    return false;
  }
  if (directory && directory !== root) {
    plan.push({
      action: info ? "remove-mod" : "prune-mod",
      path: info ? path : directory,
      apply: () => {
        verifyModFile(destination, key, { ...before, hash });
        if (info) unlinkSync(path);
        pruneModDirectories(root, directory);
      },
    });
  }
  return true;
}

function modSupersessionCheck(root, { bundled, entries, force }) {
  const checks = new Map();
  return (path) => {
    if (checks.has(path)) return checks.get(path);
    const key = relative(root, path).split(sep).join("/");
    const source = bundled?.get(key);
    const recorded = entries?.[key];
    const superseded = (source !== undefined || recorded !== undefined) &&
      isModReplacement(inspectModFile(root, key), { source, recorded, force });
    checks.set(path, superseded);
    return superseded;
  };
}

function isModReplacement({ path, info }, { source, recorded, force }) {
  if (!info) return false;
  if (source && force && isReplaceableModFile(info)) return true;
  if (!info.isFile()) return false;
  // The staged digest survives an interrupted replacement even when the next bundle retires the parent.
  const hash = modHash(path, info);
  return modHashMatches(hash, recorded) || (source !== undefined && hash === modHash(source));
}

function planBundledMods(plan, paths, { source, force }) {
  const { root, previous, entries, manifestFor } = modOwnership(paths);
  const staged = { ...entries };
  const next = { ...entries };
  const destination = modDestination(paths, root, () => manifestFor(staged));
  const changes = [];
  const sourceExists = lstatSync(source, { throwIfNoEntry: false })?.isDirectory();
  const bundled = new Map(sourceExists ? bundledModFiles(source) : []);
  const isSuperseded = modSupersessionCheck(root, { bundled, entries, force });
  const retired = new Set();
  for (const [key, recorded] of Object.entries(entries ?? {})) {
    if (!bundled.has(key) && planModRemoval(changes, destination, { key, recorded, isSuperseded })) {
      delete next[key];
      retired.add(join(root, key));
    }
  }
  for (const [key, file] of bundled) {
    const update = planBundledMod(changes, destination, { key, source: file, recorded: entries?.[key], retired, force });
    if (!update) continue;
    staged[key] = update.staged;
    next[key] = update.hash;
  }
  const recorded = manifestFor(staged);
  planJson(plan, paths.modsManifest, previous, recorded, { action: "record-mods", read: readModsManifest });
  plan.push(...changes);
  planJson(plan, paths.modsManifest, recorded, manifestFor(next), { action: "finalize-mods", read: readModsManifest });
}

function planUninstallMods(plan, paths) {
  const { root, previous, entries, manifestFor } = modOwnership(paths);
  if (entries === undefined) return;
  const destination = modDestination(paths, root, () => previous);
  const isSuperseded = modSupersessionCheck(root, { entries });
  for (const [key, recorded] of Object.entries(entries)) {
    planModRemoval(plan, destination, { key, recorded, isSuperseded });
  }
  planJson(plan, paths.modsManifest, previous, manifestFor({}), { action: "clear-mods", read: readModsManifest });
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

  return readRegularFile(path, info);
}

function readRegularFile(path, info) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const { dev, ino, mode } = fstatSync(fd);
    if (dev !== info.dev || ino !== info.ino) throw setupFileChanged(path);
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

function setupFileChanged(path) {
  return new Error(path + " changed during setup. Rerun the command to reconcile changes.");
}

function verifyMcpFile(path, homeDir, before) {
  if (!isDeepStrictEqual(readMcpFile(path, homeDir), before)) throw setupFileChanged(path);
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

const SETUP_LOCK_STALE_MS = 60_000;
const INCOMPLETE_LOCK_GRACE_MS = 2_000;
const SETUP_LOCK_OWNER = /^owner-[\da-f-]{36}\.json$/;

function setupLocked(path) {
  return new Error("Another herdr-lead install or uninstall holds " + path + ". Retry when it finishes.");
}

function sameLock(a, b) {
  return a?.dev === b.dev && a.ino === b.ino;
}

function staleSetupLock(path, info) {
  if (!info?.isFile()) return false;
  const age = Date.now() - info.mtimeMs;
  if (age < INCOMPLETE_LOCK_GRACE_MS) return false;
  let pid;
  try {
    const { contents } = readRegularFile(path, info);
    pid = JSON.parse(contents.toString("utf8"))?.pid;
  } catch (error) {
    if (error instanceof SyntaxError) return true;
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) return true;
  if (age < SETUP_LOCK_STALE_MS) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function unlinkSetupLockFile(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code)) throw error;
  }
}

function removeEmptyLockDirectory(path) {
  try {
    rmdirSync(path);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
  }
}

function reapSetupLockFile(path, info) {
  if (!staleSetupLock(path, info)) return false;
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (!sameLock(current, info) || current.mtimeMs !== info.mtimeMs) return false;
  unlinkSetupLockFile(path);
  return true;
}

function reapSetupLock(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isDirectory()) {
    reapSetupLockFile(path, info);
    return;
  }
  let entries;
  try {
    entries = readdirSync(path);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return;
    throw error;
  }
  if (entries.length === 1 && SETUP_LOCK_OWNER.test(entries[0])) {
    const file = join(path, entries[0]);
    if (!reapSetupLockFile(file, lstatSync(file, { throwIfNoEntry: false }))) return;
  } else if (entries.length > 0 || Date.now() - info.mtimeMs < INCOMPLETE_LOCK_GRACE_MS) {
    return;
  }
  // An active replacement has its own owner marker, so rmdir cannot remove it.
  removeEmptyLockDirectory(path);
}

function removeSetupLockDirectory(path, owner) {
  unlinkSetupLockFile(join(path, owner));
  removeEmptyLockDirectory(path);
}

function publishSetupLock(staging, path) {
  // rename cannot replace another owner's nonempty directory.
  try {
    renameSync(staging, path);
  } catch (error) {
    if (["EEXIST", "ENOTEMPTY", "EISDIR", "ENOTDIR"].includes(error.code) ||
        (error.code === "EPERM" && lstatSync(path, { throwIfNoEntry: false }))) {
      throw setupLocked(path);
    }
    throw error;
  }
}

function acquireSetupLock(path) {
  reapSetupLock(path);
  const staging = mkdtempSync(path + ".tmp-");
  const owner = "owner-" + randomUUID() + ".json";
  try {
    writeFileSync(join(staging, owner), JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + "\n", {
      flag: "wx", mode: 0o600,
    });
    publishSetupLock(staging, path);
  } catch (error) {
    removeSetupLockDirectory(staging, owner);
    throw error;
  }
  return () => removeSetupLockDirectory(path, owner);
}

function cleanSetupLockArtifacts(path) {
  const directory = dirname(path);
  const name = basename(path);
  for (const entry of readdirSync(directory)) {
    if (entry.startsWith(name + ".reap-") || entry.startsWith(name + ".tmp-")) {
      reapSetupLock(join(directory, entry));
    }
  }
}

function applyPlan(paths, dryRun, prepare) {
  function execute() {
    const { plan, ...result } = prepare();
    if (!dryRun) for (const { apply } of plan) apply?.();
    return { ...result, actions: plan.map(({ apply, ...action }) => action) };
  }
  if (dryRun) return execute();
  mkdirSync(paths.configDir, { recursive: true });
  const path = join(paths.configDir, ".install.lock");
  const release = acquireSetupLock(path);
  try {
    cleanSetupLockArtifacts(path);
    return execute();
  } finally {
    release();
  }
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
  const paths = installPaths({ repoRoot: resolve(repoRoot), homeDir, binDir, herdrAppHome, agyConfigDir });
  return applyPlan(paths, dryRun, () => planInstall(paths, {
    homeDir, agentsFilter, installedOnly, agyGlobalMcp, force, pathEnv,
  }));
}

function planInstall(paths, { homeDir, agentsFilter, installedOnly, agyGlobalMcp, force, pathEnv }) {
  const root = paths.repoRoot;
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
  planBundledMods(plan, paths, { source: join(root, "mods"), force });
  return { agents, plan };
}

export function uninstallLead({
  repoRoot, homeDir = homedir(), binDir, herdrAppHome, agyConfigDir, dryRun = false,
} = {}) {
  const paths = installPaths({ repoRoot, homeDir, binDir, herdrAppHome, agyConfigDir });
  return applyPlan(paths, dryRun, () => planUninstall(paths, resolve(homeDir)));
}

function planUninstall(paths, home) {
  const plan = [];
  const manifest = readMcpManifest(paths.mcpManifest, home);
  if (manifest.agyGlobal !== false) {
    const global = readMcpConfig(paths.agyMcp, home);
    const source = join(bundledRepoRoot, "workspace", agyWorkspaceMcp);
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
  planUninstallMods(plan, paths);

  return {
    plan,
    note: "User workspace preserved at " + paths.workspace,
  };
}
