import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expandHome, isNonemptyString, isRecord, isWithinDirectory, onlyFields } from "./config-utils.mjs";

const SKILL_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SKILL_CLIS = ["codex", "claude", "agy"];
const SKILL_AUDIENCES = ["lead", "worker", "both"];
const SKILL_FILENAME = "SKILL.md";
const MAX_MANIFEST_BYTES = 65_536;
const MAX_SKILL_BYTES = 65_536;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function assertSkillId(id) {
  if (typeof id !== "string" || !SKILL_ID.test(id)) throw new Error("Invalid skill ID " + JSON.stringify(id));
}

function validateSkill(id, entry, configPath) {
  assertSkillId(id);
  const label = configPath + ": skills." + id;
  onlyFields(entry, ["requiresWrite", "audience", "clis", "sha256", "when"], label);
  const { requiresWrite, audience, clis, sha256, when } = entry;
  if (typeof requiresWrite !== "boolean") throw new Error(label + ".requiresWrite must be a boolean");
  if (!SKILL_AUDIENCES.includes(audience)) throw new Error(label + ".audience must be lead, worker, or both");
  if (requiresWrite && audience !== "worker") throw new Error(label + ".audience must be worker when requiresWrite is true");
  if (!Array.isArray(clis) || !clis.length || new Set(clis).size !== clis.length ||
      !clis.every((cli) => SKILL_CLIS.includes(cli))) {
    throw new Error(label + ".clis must be a nonempty list of distinct codex, claude, or agy values");
  }
  if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256))) {
    throw new Error(label + ".sha256 must be 64 lowercase hexadecimal characters");
  }
  if (when !== undefined && !isNonemptyString(when)) throw new Error(label + ".when must be a nonempty string");
}

function readRegularFile(path, maxBytes) {
  // A checked path can be replaced before open. Don't follow a link or block on a FIFO.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const current = lstatSync(path, { bigint: true });
    if (!opened.isFile() || !current.isFile()) throw new Error(path + " must be a regular file, with no symbolic link");
    if (opened.dev !== current.dev || opened.ino !== current.ino) throw new Error(path + " changed before read");

    const size = Number(opened.size);
    if (size === 0 || size > maxBytes) throw new Error(path + " must contain 1 to " + maxBytes + " bytes");
    // Allow one extra byte to detect growth without exceeding the read budget by more than one byte.
    const bytes = Buffer.alloc(size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    if (length !== size) throw new Error(path + " changed during read");
    return bytes.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

function parseManifest(path) {
  const bytes = readRegularFile(path, MAX_MANIFEST_BYTES);
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch (error) {
    throw new Error("Invalid JSON in " + path, { cause: error });
  }
}

function regularDirectory(path, { optional = false } = {}) {
  const entry = lstatSync(path, { throwIfNoEntry: !optional });
  if (!entry) return undefined;
  if (!entry.isDirectory()) throw new Error(path + " must be a directory, with no symbolic link");
  return realpathSync(path);
}

function checkManagedAncestors(configDir) {
  regularDirectory(dirname(configDir), { optional: true });
  regularDirectory(configDir, { optional: true });
}

export function loadSkillsConfig({ homeDir = homedir(), skillsConfigPath, skillsDir } = {}) {
  const configDir = resolve(homeDir, ".config", "herdr-lead");
  const configPath = resolve(expandHome(skillsConfigPath ?? join(configDir, "skills.json"), homeDir));
  const root = resolve(expandHome(skillsDir ?? join(configDir, "skills"), homeDir));
  if (isWithinDirectory(configDir, configPath) || isWithinDirectory(configDir, root)) checkManagedAncestors(configDir);
  const file = lstatSync(configPath, { throwIfNoEntry: false });
  if (!file) return { version: 1, skills: {}, configPath, skillsDir: root, exists: false };
  if (!file.isFile()) throw new Error(configPath + " must be a regular file, with no symbolic link");

  const manifest = parseManifest(configPath);
  onlyFields(manifest, ["version", "skills"], configPath);
  if (manifest.version !== 1) throw new Error(configPath + ": version must be 1");
  if (!isRecord(manifest.skills)) throw new Error(configPath + ": skills must be an object");
  for (const [id, entry] of Object.entries(manifest.skills)) validateSkill(id, entry, configPath);
  return { ...manifest, configPath, skillsDir: root, exists: true };
}

export function loadTrustedSkill(skillsConfig, id) {
  assertSkillId(id);
  if (!Object.hasOwn(skillsConfig.skills, id)) throw new Error("Unknown local skill " + id);
  const entry = skillsConfig.skills[id];
  const configDir = dirname(skillsConfig.skillsDir);
  if (basename(configDir) === "herdr-lead" && basename(dirname(configDir)) === ".config") {
    checkManagedAncestors(configDir);
  }
  const root = regularDirectory(skillsConfig.skillsDir);
  const dir = regularDirectory(join(root, id));
  if (dir === root || !isWithinDirectory(root, dir)) throw new Error(dir + " escapes skills directory " + root);
  const files = readdirSync(dir, { withFileTypes: true });
  if (files.length !== 1 || files[0].name !== SKILL_FILENAME || !files[0].isFile()) {
    throw new Error(dir + " must contain only one regular " + SKILL_FILENAME + " file");
  }
  const path = join(dir, SKILL_FILENAME);
  const bytes = readRegularFile(path, MAX_SKILL_BYTES);
  if (bytes.includes(0)) throw new Error(path + " must not contain NUL bytes");
  if (entry.sha256 !== undefined && createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
    throw new Error(path + ": sha256 mismatch");
  }
  let content;
  try {
    content = utf8.decode(bytes).trim();
  } catch (error) {
    throw new Error(path + " must contain valid UTF-8", { cause: error });
  }
  if (!content) throw new Error(path + " must contain nonempty skill text");
  return { id, ...entry, path, content };
}
