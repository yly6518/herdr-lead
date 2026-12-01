import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadSkillsConfig, loadTrustedSkill } from "../src/config.mjs";
import { resolveWorkerSpawnSpec } from "../src/worker.mjs";

const cli = fileURLToPath(new URL("../bin/herdr-lead.mjs", import.meta.url));
const audit = { requiresWrite: false, audience: "both", clis: ["codex"] };
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(t) {
  const homeDir = mkdtempSync(join(realpathSync(tmpdir()), "herdr-lead-skills-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const configDir = join(homeDir, ".config", "herdr-lead");
  const configPath = join(configDir, "skills.json");
  const skillsDir = join(configDir, "skills");
  const writeManifest = (config) => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config));
  };
  const writeSkill = (id, body) => {
    const dir = join(skillsDir, id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "SKILL.md");
    writeFileSync(path, body);
    return path;
  };
  const command = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: homeDir, env: { HOME: homeDir, USERPROFILE: homeDir, PATH: dirname(process.execPath) },
    encoding: "utf8", timeout: 5_000,
  });
  return {
    homeDir, configPath, skillsDir, writeManifest, writeSkill, command,
    load: () => loadSkillsConfig({ homeDir }),
  };
}

test("local skill registration is optional and only uses own skill IDs", (t) => {
  const f = fixture(t);
  assert.deepEqual(f.load(), {
    version: 1, skills: {}, configPath: f.configPath, skillsDir: f.skillsDir, exists: false,
  });
  assert.throws(() => loadTrustedSkill(f.load(), "constructor"), /Unknown local skill constructor/);
  for (const id of ["../audit", "audit\n", "Audit", "a".repeat(33)]) {
    assert.throws(() => loadTrustedSkill(f.load(), id), /Invalid skill ID/);
  }

  f.writeManifest({ version: 1, skills: { constructor: audit } });
  f.writeSkill("constructor", "Registered explicitly");
  assert.equal(loadTrustedSkill(f.load(), "constructor").id, "constructor");

  const config = loadSkillsConfig({ homeDir: f.homeDir, skillsConfigPath: "~/registry.json", skillsDir: "~/registry" });
  assert.equal(config.configPath, join(f.homeDir, "registry.json"));
  assert.equal(config.skillsDir, join(f.homeDir, "registry"));
  assert.equal(config.exists, false);
});

test("skills.json enforces the top-level and per-skill allowlists and types", (t) => {
  const f = fixture(t);
  for (const [manifest, error] of [
    [[], /must be an object/],
    [{ version: 1, skills: {}, skillsDir: "project" }, /unknown field skillsDir/],
    [{ version: "1", skills: {} }, /version must be 1/],
    [{ version: 1, skills: [] }, /skills must be an object/],
    [{ version: 1, skills: { "../audit": audit } }, /Invalid skill ID/],
  ]) {
    f.writeManifest(manifest);
    assert.throws(f.load, error);
  }
  for (const [entry, error] of [
    [[], /skills.audit must be an object/],
    [{ ...audit, path: "other.md" }, /unknown field path/],
    [{ ...audit, requiresWrite: undefined }, /requiresWrite must be a boolean/],
    [{ ...audit, requiresWrite: "false" }, /requiresWrite must be a boolean/],
    [{ ...audit, audience: undefined }, /audience must be lead, worker, or both/],
    [{ ...audit, audience: "any" }, /audience must be lead, worker, or both/],
    [{ ...audit, requiresWrite: true }, /audience must be worker/],
    [{ ...audit, requiresWrite: true, audience: "lead" }, /audience must be worker/],
    [{ ...audit, clis: undefined }, /clis must be a nonempty list/],
    [{ ...audit, clis: [] }, /clis must be a nonempty list/],
    [{ ...audit, clis: ["codex", "codex"] }, /clis must be a nonempty list/],
    [{ ...audit, clis: ["opencode"] }, /clis must be a nonempty list/],
    [{ ...audit, sha256: "A".repeat(64) }, /sha256 must be 64 lowercase/],
    [{ ...audit, sha256: "ab" }, /sha256 must be 64 lowercase/],
    [{ ...audit, when: " \t" }, /when must be a nonempty string/],
  ]) {
    f.writeManifest({ version: 1, skills: { audit: entry } });
    assert.throws(f.load, error);
  }
});

test("a present skills.json must be readable, regular and valid JSON", (t) => {
  const f = fixture(t);
  const manifest = { version: 1, skills: {} };
  f.writeManifest(manifest);
  if (process.geteuid?.() > 0) {
    chmodSync(f.configPath, 0o000);
    try {
      assert.throws(f.load, /EACCES|EPERM/);
    } finally {
      chmodSync(f.configPath, 0o600);
    }
  }
  writeFileSync(f.configPath, "{ invalid JSON");
  assert.throws(f.load, /Invalid JSON in .*skills\.json/);
  unlinkSync(f.configPath);
  const other = join(f.homeDir, "other.json");
  writeFileSync(other, JSON.stringify(manifest));
  symlinkSync(other, f.configPath, "file");
  assert.throws(f.load, /regular file.*no symbolic link/);
  unlinkSync(other);
  assert.throws(f.load, /regular file.*no symbolic link/);
  unlinkSync(f.configPath);
  mkdirSync(f.configPath);
  assert.throws(f.load, /regular file/);
});

test("skills.json is capped at 65536 bytes", (t) => {
  const f = fixture(t);
  const manifest = { version: 1, skills: { audit } };
  f.writeManifest(manifest);
  const limit = JSON.stringify(manifest).padEnd(65_536);
  writeFileSync(f.configPath, limit);
  assert.deepEqual(f.load().skills, manifest.skills);
  writeFileSync(f.configPath, limit + " ");
  assert.throws(f.load, /skills\.json must contain 1 to 65536 bytes/);
});

test("both skill files are read completely even when readSync returns short chunks", (t) => {
  const f = fixture(t);
  const body = "  Verified instructions\n";
  f.writeManifest({ version: 1, skills: { audit: { ...audit, sha256: digest(body) } } });
  f.writeSkill("audit", body);
  const read = fs.readSync;
  let shortReads = 0;
  fs.readSync = (fd, buffer, offset, length, position) => {
    if (length > 7) shortReads += 1;
    return read(fd, buffer, offset, Math.min(length, 7), position);
  };
  syncBuiltinESMExports();
  try {
    const config = f.load();
    assert.ok(shortReads > 0);
    const manifestReads = shortReads;
    assert.equal(loadTrustedSkill(config, "audit").content, "Verified instructions");
    assert.ok(shortReads > manifestReads);
  } finally {
    fs.readSync = read;
    syncBuiltinESMExports();
  }
});

test("the path must still name the opened inode for both the manifest and the skill", (t) => {
  const f = fixture(t);
  const manifest = { version: 1, skills: { audit } };
  f.writeManifest(manifest);
  const body = "Verified instructions";
  const path = f.writeSkill("audit", body);
  const config = f.load();
  const open = fs.openSync;
  for (const [target, contents, load] of [
    [f.configPath, JSON.stringify(manifest), f.load],
    [path, body, () => loadTrustedSkill(config, "audit")],
  ]) {
    const replacement = join(f.homeDir, "replacement");
    writeFileSync(replacement, contents);
    fs.openSync = (file, ...args) => {
      const fd = open(file, ...args);
      if (file === target) renameSync(replacement, file);
      return fd;
    };
    syncBuiltinESMExports();
    try {
      assert.throws(load, /changed before read/);
    } finally {
      fs.openSync = open;
      syncBuiltinESMExports();
    }
  }
});

test("the default skill paths reject symlinked .config and herdr-lead ancestors", (t) => {
  for (const relativePath of [".config", ".config/herdr-lead"]) {
    const f = fixture(t);
    f.writeManifest({ version: 1, skills: { audit } });
    f.writeSkill("audit", "Instructions");
    const config = f.load();
    const ancestor = join(f.homeDir, relativePath);
    const relocated = join(f.homeDir, "relocated");
    renameSync(ancestor, relocated);
    symlinkSync(relocated, ancestor, "dir");
    assert.throws(f.load, /directory.*no symbolic link/);
    assert.throws(() => loadTrustedSkill(config, "audit"), /directory.*no symbolic link/);
  }
});

test("trusted skills reject symbolic links in the root, entry directory and SKILL.md", (t) => {
  const f = fixture(t);
  f.writeManifest({ version: 1, skills: { audit } });
  const config = f.load();
  const external = join(f.homeDir, "external");
  mkdirSync(external);
  const dir = join(f.skillsDir, "audit");
  const path = join(dir, "SKILL.md");
  const target = join(external, "SKILL.md");
  writeFileSync(target, "External text");

  symlinkSync(external, f.skillsDir, "dir");
  assert.throws(() => loadTrustedSkill(config, "audit"), /directory.*no symbolic link/);
  unlinkSync(f.skillsDir);
  mkdirSync(f.skillsDir);
  symlinkSync(external, dir, "dir");
  assert.throws(() => loadTrustedSkill(config, "audit"), /directory.*no symbolic link/);
  unlinkSync(dir);
  mkdirSync(dir);
  symlinkSync(target, path, "file");
  assert.throws(() => loadTrustedSkill(config, "audit"), /only one regular SKILL\.md/);
});

test("a skill directory contains only a single regular SKILL.md file", (t) => {
  const f = fixture(t);
  f.writeManifest({ version: 1, skills: { audit } });
  const config = f.load();
  const path = f.writeSkill("audit", "Instructions");
  const dir = dirname(path);
  const extra = join(dir, "notes.md");
  writeFileSync(extra, "Extra file");
  assert.throws(() => loadTrustedSkill(config, "audit"), /only one regular SKILL\.md/);
  unlinkSync(extra);
  const hooks = join(dir, "hooks");
  mkdirSync(hooks);
  assert.throws(() => loadTrustedSkill(config, "audit"), /only one regular SKILL\.md/);
  rmSync(hooks, { recursive: true });
  unlinkSync(path);
  mkdirSync(path);
  assert.throws(() => loadTrustedSkill(config, "audit"), /only one regular SKILL\.md/);
});

test("trusted skills verify the original bytes before trimming validated UTF-8", (t) => {
  const f = fixture(t);
  const bytes = Buffer.from(" \r\n审查说明\n\t ");
  const entry = { ...audit, sha256: digest(bytes), when: "Inspect changes" };
  f.writeManifest({ version: 1, skills: { audit: entry } });
  const path = f.writeSkill("audit", bytes);
  assert.deepEqual(loadTrustedSkill(f.load(), "audit"), { id: "audit", ...entry, path, content: "审查说明" });
  writeFileSync(path, "审查说明");
  assert.throws(() => loadTrustedSkill(f.load(), "audit"), /sha256 mismatch/);
});

test("skill text must be nonempty UTF-8 without NUL bytes and no larger than 65536 bytes", (t) => {
  const f = fixture(t);
  f.writeManifest({ version: 1, skills: { audit } });
  const config = f.load();
  for (const [body, error] of [
    ["", /1 to 65536 bytes/], [Buffer.alloc(65_537, 97), /1 to 65536 bytes/],
    ["  \r\n\t  ", /nonempty skill text/], [Buffer.from([0xc0, 0x80]), /valid UTF-8/], ["foo\0bar", /NUL bytes/],
  ]) {
    f.writeSkill("audit", body);
    assert.throws(() => loadTrustedSkill(config, "audit"), error);
  }
  f.writeSkill("audit", "a".repeat(65_536));
  assert.equal(loadTrustedSkill(config, "audit").content.length, 65_536);
});

test("the skills CLI lists metadata and verifies the registered file and digest", (t) => {
  const f = fixture(t);
  const absent = f.command("skills", "--json");
  assert.equal(absent.status, 0, absent.stderr);
  assert.deepEqual(JSON.parse(absent.stdout), f.load());

  const body = "Private example instructions";
  f.writeManifest({ version: 1, skills: { audit: { ...audit, sha256: digest(body) } } });
  const path = f.writeSkill("audit", body);
  const listed = f.command("skills", "--json");
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), f.load());
  assert.doesNotMatch(listed.stdout, /Private example instructions/);
  const human = f.command("skills");
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /audit\s+audience=both\s+clis=codex/);
  writeFileSync(path, "Tampered text");
  const refused = f.command("skills", "--json");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /sha256 mismatch/);
  assert.equal(refused.stdout, "");
  writeFileSync(path, "With\0NUL");
  const nul = f.command("skills", "--json");
  assert.equal(nul.status, 1);
  assert.match(nul.stderr, /NUL bytes/);
  assert.equal(nul.stdout, "");
});

test("spawn validates each requested skill against the task, audience, CLI and actual write access", (t) => {
  const f = fixture(t);
  const skills = {
    audit,
    edit: { ...audit, audience: "worker", requiresWrite: true },
    lead: { ...audit, audience: "lead" },
    claude_only: { ...audit, clis: ["claude"] },
  };
  f.writeManifest({ version: 1, skills });
  for (const id of Object.keys(skills)) f.writeSkill(id, "  Instructions for " + id + "  \n");
  const config = {
    defaultTier: "default", defaultPlacement: "peek",
    tiers: { default: { cmd: "/tool/bin/codex", role: "write" }, review: { cmd: "codex", role: "review" } },
  };
  const base = { config, skillsConfig: f.load(), homeDir: f.homeDir, spaceId: "sp", env: {} };
  for (const task of [undefined, "", " \n\t "]) {
    assert.throws(() => resolveWorkerSpawnSpec({ ...base, task, skill: "edit" }), /requires task text/);
  }
  const task = "  Check the implementation\n";
  for (const [options, error] of [
    [{ skill: "unknown" }, /Unknown local skill/],
    [{ skill: "lead" }, /audience lead/],
    [{ skill: "claude_only" }, /does not support Worker CLI codex/],
    [{ skill: "edit", tier: "review" }, /verified write access/],
    [{ skill: "edit", extraArgs: ["-s", "read-only"] }, /verified write access/],
    [{ skill: "edit", extraArgs: ["--disable", "multi_agent"] }, /verified write access/],
  ]) {
    assert.throws(() => resolveWorkerSpawnSpec({ ...base, task, ...options }), error);
  }
  const plain = resolveWorkerSpawnSpec({ ...base, task });
  const skilled = resolveWorkerSpawnSpec({ ...base, task, skill: "edit" });
  assert.equal(plain.workerArgs.at(-1), task);
  assert.deepEqual(skilled.labels, plain.labels);
  assert.deepEqual(skilled.env, plain.env);
  const prompt = skilled.workerArgs.at(-1);
  assert.match(prompt, /local trusted skill `edit` for this turn only.*replaces skill instructions from prior turns/);
  assert.match(prompt, /single Agent\. Do not spawn sub-agents/);
  assert.ok(prompt.endsWith("## SKILL.md\nInstructions for edit\n\n## Task\n" + task));
  const review = resolveWorkerSpawnSpec({ ...base, task, skill: "audit", tier: "review" });
  assert.match(review.workerArgs.at(-1), /Instructions for audit/);
  assert.equal(review.labels["herdr.worker_can_write"], "false");
});
