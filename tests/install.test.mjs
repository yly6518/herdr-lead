import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
  readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installLead, isCommandInstalled, uninstallLead } from "../src/install.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const keys = Object.keys(JSON.parse(readFileSync(join(project, "agents.json"), "utf8")).agents);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));
const pluginDir = join(".agents", "plugins", "herdr-lead");
const agyMcpFile = join(".agents", "mcp_config.json");
const mcpFiles = [".mcp.json", agyMcpFile];
const eagerTools = Object.fromEntries([
  "herdr_get_lead_context", "herdr_list_workers", "herdr_spawn_worker", "herdr_wait_workers",
  "herdr_read_worker", "herdr_send_worker", "herdr_interrupt_worker",
].map((name) => [name, { eager: true }]));
const agyServer = (command) => ({ command, args: ["mcp"], timeoutSeconds: 600, tools: eagerTools });

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "herdr-lead-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repoRoot = join(root, "repo");
  const homeDir = join(root, "home");
  const binDir = join(root, "tools");
  const herdrAppHome = join(root, "desktop");
  const pathEnv = join(root, "path");
  for (const dir of [homeDir, herdrAppHome, pathEnv, join(repoRoot, "workspace", "skills", "herdr-orchestrate")]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const dir of ["bin", "src"]) cpSync(join(project, dir), join(repoRoot, dir), { recursive: true });
  for (const filename of ["agents.json", "workers.json"]) {
    copyFileSync(join(project, filename), join(repoRoot, filename));
  }
  mkdirSync(join(repoRoot, "workspace", ".agents"), { recursive: true });
  for (const filename of mcpFiles) {
    copyFileSync(join(project, "workspace", filename), join(repoRoot, "workspace", filename));
  }
  const source = join(repoRoot, "bin", "herdr-lead.mjs");
  chmodSync(source, 0o755);
  writeFileSync(join(repoRoot, "workspace", "AGENTS.md"), "Bundled lead rules\n");
  writeFileSync(join(repoRoot, "workspace", "CLAUDE.md"), "Bundled Claude rules\n");
  writeFileSync(join(repoRoot, "workspace", "skills", "herdr-orchestrate", "SKILL.md"), "Bundled lead skill\n");

  const config = join(homeDir, ".config", "herdr-lead");
  const paths = {
    root, repoRoot, homeDir, binDir, herdrAppHome, pathEnv, source,
    workspace: join(config, "workspace"),
    agents: join(config, "agents.json"),
    workers: join(config, "workers.json"),
    lock: join(config, ".install.lock"),
    manifest: join(config, "installed-keys.json"),
    mcpManifest: join(config, "installed-mcp.json"),
    modsManifest: join(config, "installed-mods.json"),
    modsSource: join(repoRoot, "mods"),
    modsDest: join(herdrAppHome, "mods"),
    agyMcp: join(homeDir, ".gemini", "config", "mcp_config.json"),
    workspaceMcp: join(config, "workspace", agyMcpFile),
    programs: join(herdrAppHome, "programs.json"),
    link: join(binDir, "herdr-lead"),
  };
  const options = { repoRoot, homeDir, binDir, herdrAppHome, pathEnv };
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, HERDR_APP_HOME: herdrAppHome, PATH: pathEnv };
  return {
    ...paths,
    install: (overrides) => installLead({ ...options, ...overrides }),
    uninstall: (overrides) => uninstallLead({ ...options, ...overrides }),
    cli: (...args) => spawnSync(process.execPath, [source, ...args], {
      cwd: root, env, encoding: "utf8", timeout: 5000,
    }),
  };
}

const userPrograms = {
  version: 3,
  custom: { preserve: true },
  programs: {
    shell: { name: "My shell", run: ["fish"] },
    "lead-personal": { name: "Personal", run: ["herdr-lead", "opencode"] },
  },
};

test("PATH detection checks executable files and absolute paths", { skip: process.platform === "win32" }, (t) => {
  const { pathEnv } = fixture(t);
  const executable = join(pathEnv, "codex");
  writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(pathEnv, "agy"), "#!/bin/sh\n", { mode: 0o644 });
  mkdirSync(join(pathEnv, "directory"));
  assert.equal(isCommandInstalled("codex", pathEnv), true);
  assert.equal(isCommandInstalled(executable, ""), true);
  assert.equal(isCommandInstalled("agy", pathEnv), false);
  assert.equal(isCommandInstalled("directory", pathEnv), false);
  assert.equal(isCommandInstalled(join(pathEnv, "missing"), pathEnv), false);
});

test("dry-run plans the exact install actions without touching any files", (t) => {
  const f = fixture(t);
  writeJson(f.programs, userPrograms);
  const before = readFileSync(f.programs, "utf8");
  const plan = f.install({ dryRun: true, agentsFilter: ["agy"] });
  assert.deepEqual(plan.agents, ["agy"]);
  assert.ok(plan.actions.some(({ action, keys }) => action === "register" && keys[0] === "lead-agy"));
  assert.ok(plan.actions.some(({ action, path }) => action === "link" && path === f.link));
  assert.ok(plan.actions.some(({ action, path }) => action === "copy" && path === f.workers));
  assert.equal(readFileSync(f.programs, "utf8"), before);
  assert.equal(existsSync(f.binDir), false);
  assert.equal(existsSync(join(f.homeDir, ".config")), false);
  assert.deepEqual(f.install({ agentsFilter: ["agy"] }), plan);
});

const sha256 = (contents) => createHash("sha256").update(contents).digest("hex");

function assertModManifest(f, entries, deployment = f.modsDest) {
  const roots = Object.keys(entries).length === 0 ? {} : { [realpathSync.native(deployment)]: entries };
  assert.deepEqual(readJson(f.modsManifest), { version: 1, roots });
}

function writeBundledMod(f, name, contents) {
  const source = join(f.modsSource, name);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(source, contents);
}

test("a different Desktop deployment cannot uninstall Mod files owned by the original deployment", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  writeBundledMod(f, key, "bundled");
  f.install({ agentsFilter: ["codex"] });
  const alternate = join(f.root, "other-desktop");
  const personal = join(alternate, "mods", key);
  mkdirSync(dirname(personal), { recursive: true });
  writeFileSync(personal, "bundled");

  writeBundledMod(f, key, "upgrade");
  const added = "team-board/icon.svg";
  writeBundledMod(f, added, "<svg/>");
  const { actions } = f.install({ agentsFilter: ["codex"], herdrAppHome: alternate });
  assert.ok(actions.some(({ action, path }) => action === "preserve" && path === personal));
  assert.equal(readFileSync(personal, "utf8"), "bundled");
  assert.deepEqual(readJson(f.modsManifest), {
    version: 1, roots: {
      [f.modsDest]: { [key]: sha256("bundled") },
      [join(alternate, "mods")]: { [added]: sha256("<svg/>") },
    },
  });
  f.uninstall({ herdrAppHome: alternate });
  assert.equal(readFileSync(personal, "utf8"), "bundled");
  assert.equal(existsSync(join(alternate, "mods", added)), false);
  assertModManifest(f, { [key]: sha256("bundled") });
  assert.equal(readFileSync(join(f.modsDest, key), "utf8"), "bundled");
  f.uninstall();
  assert.equal(existsSync(join(f.modsDest, key)), false);
});

test("Desktop symlink and case aliases use the same canonical Mod root", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  const alias = join(f.root, "alias");
  symlinkSync(f.herdrAppHome, alias, "dir");
  writeBundledMod(f, key, "old");
  f.install({ agentsFilter: ["codex"], herdrAppHome: alias });
  assertModManifest(f, { [key]: sha256("old") });

  const uppercase = join(f.root, "DESKTOP");
  const alternate = existsSync(uppercase) ? uppercase : f.herdrAppHome;
  writeBundledMod(f, key, "new");
  f.install({ agentsFilter: ["codex"], herdrAppHome: alternate });
  assert.equal(readFileSync(join(f.modsDest, key), "utf8"), "new");
  assertModManifest(f, { [key]: sha256("new") });
  f.uninstall({ herdrAppHome: alias });
  assert.equal(existsSync(join(f.modsDest, key)), false);
});

test("a flat Mod manifest is migrated only at the default Desktop deployment", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  const asset = "team-board/icon.svg";
  const defaultMods = join(f.homeDir, ".config", "herdr-app", "mods");
  const legacy = { [key]: sha256("old") };
  for (const dir of [f.modsDest, defaultMods]) {
    mkdirSync(join(dir, "team-board"), { recursive: true });
    writeFileSync(join(dir, key), "old");
  }
  mkdirSync(dirname(f.modsManifest));
  writeJson(f.modsManifest, legacy);
  writeBundledMod(f, key, "new");
  writeBundledMod(f, asset, "<svg/>");

  f.uninstall();
  assert.deepEqual(readJson(f.modsManifest), legacy);
  f.install({ agentsFilter: ["codex"] });
  assert.equal(readFileSync(join(f.modsDest, key), "utf8"), "old");
  f.install({ agentsFilter: ["codex"], herdrAppHome: undefined });
  assert.equal(readFileSync(join(defaultMods, key), "utf8"), "new");
  assert.deepEqual(readJson(f.modsManifest), {
    version: 1, roots: {
      [f.modsDest]: { [asset]: sha256("<svg/>") },
      [defaultMods]: { [asset]: sha256("<svg/>"), [key]: sha256("new") },
    },
  });
});

test("install and uninstall refuse Mod destinations inside the source repository", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  const alias = join(f.root, "source-alias");
  symlinkSync(f.repoRoot, alias, "dir");
  const nested = join(f.repoRoot, "desktop");
  const forbidden = /Mod deployment inside the source repository/;
  assert.throws(() => f.install({ herdrAppHome: nested, dryRun: true }), forbidden);

  writeBundledMod(f, key, "source");
  mkdirSync(dirname(f.modsManifest), { recursive: true });
  writeJson(f.modsManifest, { version: 1, roots: { [f.modsSource]: { [key]: sha256("source") } } });
  assert.throws(() => f.uninstall({ herdrAppHome: alias }), forbidden);
  assert.throws(() => f.install({ herdrAppHome: alias, force: true }), forbidden);
  assert.equal(readFileSync(join(f.modsSource, key), "utf8"), "source");
});

test("install copies bundled Mod assets and records their hashes, skipping previews and recipes", (t) => {
  const f = fixture(t);
  const script = "export const version = 1;\n";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/bWQAAAAASUVORK5CYII=", "base64");
  const avatar = "team-board/avatars/lead.png";
  writeBundledMod(f, "team-board/main.js", script);
  writeBundledMod(f, avatar, png);
  for (const folder of ["", "team-board/", "team-board/avatars/"]) {
    for (const name of ["RECIPE.md", "preview.png", ".DS_Store"]) {
      writeBundledMod(f, folder + name, "ignored");
    }
  }
  writeBundledMod(f, "root-only.txt", "Mods must be directories");

  f.install({ agentsFilter: ["codex"], herdrAppHome: undefined });

  const modsDest = join(f.homeDir, ".config", "herdr-app", "mods");
  assert.deepEqual(readdirSync(modsDest), ["team-board"]);
  assert.deepEqual(readdirSync(join(modsDest, "team-board")).sort(), ["avatars", "main.js"]);
  assert.deepEqual(readdirSync(join(modsDest, "team-board/avatars")), ["lead.png"]);
  assert.equal(readFileSync(join(modsDest, "team-board/main.js"), "utf8"), script);
  assert.deepEqual(readFileSync(join(modsDest, avatar)), png);
  assertModManifest(f, {
    [avatar]: sha256(png), "team-board/main.js": sha256(script),
  }, modsDest);
});

test("install excludes only a Mod's top-level assets directory from deployment and its manifest", (t) => {
  const f = fixture(t);
  const privateFiles = ["team-board/assets/claude-ref.png", "another-mod/assets/nested/source.png"];
  const publicFiles = ["team-board/avatars/claude-idle.svg", "another-mod/ui/assets/icon.svg", "third-mod/assets"];
  for (const key of [...privateFiles, ...publicFiles]) writeBundledMod(f, key, key);
  f.install({ agentsFilter: ["codex"] });
  for (const mod of ["team-board", "another-mod"]) assert.equal(existsSync(join(f.modsDest, mod, "assets")), false);
  for (const key of publicFiles) assert.equal(readFileSync(join(f.modsDest, key), "utf8"), key);
  assertModManifest(f, Object.fromEntries(publicFiles.map((key) => [key, sha256(key)])));
});

test("install upgrades unchanged managed Mod files and preserves edited and unowned files", (t) => {
  const f = fixture(t);
  const files = {
    main: "team-board/main.js", edited: "team-board/settings.json",
    unchanged: "team-board/config.json", unowned: "team-board/local.js",
  };
  for (const name of Object.values(files)) writeBundledMod(f, name, "original");
  const mod = (name) => join(f.modsDest, files[name]);
  mkdirSync(dirname(mod("unowned")), { recursive: true });
  writeFileSync(mod("unowned"), "original");
  f.install({ agentsFilter: ["codex"] });
  const originalInode = lstatSync(mod("unchanged")).ino;

  writeFileSync(mod("edited"), "user settings");
  for (const name of ["main", "edited", "unowned"]) writeBundledMod(f, files[name], "updated");
  const result = f.install({ agentsFilter: ["codex"] });

  assert.equal(readFileSync(mod("main"), "utf8"), "updated");
  assert.equal(readFileSync(mod("edited"), "utf8"), "user settings");
  assert.equal(readFileSync(mod("unowned"), "utf8"), "original");
  assert.equal(lstatSync(mod("unchanged")).ino, originalInode);
  assert.ok(result.actions.some(({ action, path }) => action === "replace" && path === mod("main")));
  assert.deepEqual(result.actions.find(({ path }) => path === mod("edited")),
    { action: "preserve", path: mod("edited"), reason: "User modified mod file" },
  );
  assert.deepEqual(result.actions.find(({ path }) => path === mod("unowned")),
    { action: "preserve", path: mod("unowned"), reason: "File already exists" },
  );
  assertModManifest(f, {
    [files.main]: sha256("updated"), [files.edited]: sha256("original"), [files.unchanged]: sha256("original"),
  });
});

test("install --force replaces edited Mod files and symlinks", (t) => {
  const f = fixture(t);
  const main = "team-board/main.js";
  const asset = "team-board/icon.svg";
  writeBundledMod(f, main, "original");
  f.install({ agentsFilter: ["codex"] });
  writeFileSync(join(f.modsDest, main), "user edit");
  writeBundledMod(f, main, "upgrade");
  writeBundledMod(f, asset, "<svg/>");
  const userFile = join(f.root, "personal.svg");
  writeFileSync(userFile, "user artwork");
  symlinkSync(userFile, join(f.modsDest, asset), "file");

  const args = ["install", "--force", "--agents", "codex", "--bin-dir", f.binDir];
  const result = f.cli(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(f.modsDest, main), "utf8"), "upgrade");
  assert.equal(lstatSync(join(f.modsDest, asset)).isFile(), true);
  assert.equal(readFileSync(join(f.modsDest, asset), "utf8"), "<svg/>");
  assert.equal(readFileSync(userFile, "utf8"), "user artwork");
  assertModManifest(f, { [main]: sha256("upgrade"), [asset]: sha256("<svg/>") });
});

test("install --force refuses to replace a directory with a bundled Mod file", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  const target = join(f.modsDest, key);
  writeBundledMod(f, key, "script");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "notes.md"), "keep");

  assert.throws(() => f.install({ force: true, agentsFilter: ["codex"] }), /Cannot replace .*main\.js with a file/);
  assert.equal(readFileSync(join(target, "notes.md"), "utf8"), "keep");
  assert.equal(existsSync(f.modsManifest), false);
  assert.equal(existsSync(f.workspace), false);
});

test("install --dry-run previews Mod files without creating a destination or manifest", (t) => {
  const f = fixture(t);
  const file = "team-board/avatars/lead.png";
  writeBundledMod(f, file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]));
  const before = readdirSync(f.root).sort();
  const options = { agentsFilter: ["codex"] };
  const plan = f.install({ ...options, dryRun: true });
  assert.ok(plan.actions.some(({ action, path }) => action === "copy" && path === join(f.modsDest, file)));
  assert.ok(plan.actions.some(({ action, path }) => action === "record-mods" && path === f.modsManifest));
  assert.deepEqual(readdirSync(f.root).sort(), before);
  assert.deepEqual(readdirSync(f.herdrAppHome), []);
  assert.deepEqual(readdirSync(f.homeDir), []);
  assert.deepEqual(f.install(options), plan);
});

test("install prunes retired managed Mod files and preserves retired user edits", (t) => {
  const f = fixture(t);
  const retired = ["team-board/old/avatars/lead.png", "old-board/main.js"];
  const edited = "team-board/old/settings.json";
  const active = "team-board/main.js";
  for (const name of [...retired, edited, active]) writeBundledMod(f, name, "bundled");
  const options = { agentsFilter: ["codex"] };
  f.install(options);
  writeFileSync(join(f.modsDest, edited), "user settings");
  for (const name of [...retired, edited]) unlinkSync(join(f.modsSource, name));

  const result = f.install(options);
  assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === join(f.modsDest, edited)));
  assert.deepEqual(readdirSync(join(f.modsDest, "team-board/old")), ["settings.json"]);
  assert.equal(existsSync(join(f.modsDest, "old-board")), false);
  assert.equal(readFileSync(join(f.modsDest, edited), "utf8"), "user settings");
  assertModManifest(f, { [edited]: sha256("bundled"), [active]: sha256("bundled") });
});

test("install retires recorded Mod files when the entire bundled directory is missing", (t) => {
  const f = fixture(t);
  const key = "team-board/avatars/lead.png";
  writeBundledMod(f, key, "bundled");
  f.install({ agentsFilter: ["codex"] });
  fs.renameSync(f.modsSource, join(f.root, "retired-sources"));
  const result = f.install({ agentsFilter: ["codex"] });
  assert.ok(result.actions.some(({ action, path }) => action === "remove-mod" && path === join(f.modsDest, key)));
  assert.deepEqual(readdirSync(f.modsDest), []);
  assertModManifest(f, {});
});

test("install replaces a retired managed Mod directory with a file only after its contents are removed", (t) => {
  const f = fixture(t);
  const folder = "team-board/icons";
  const keys = [folder + "/lead.png", folder + "/nested/worker.png"];
  const options = { agentsFilter: ["codex"] };
  for (const key of keys) writeBundledMod(f, key, "old asset");
  f.install(options);
  fs.renameSync(join(f.modsSource, folder), join(f.root, "retired-assets"));
  writeBundledMod(f, folder, "new asset");
  const personal = join(f.modsDest, folder, "person.svg");
  writeFileSync(personal, "personal");

  const { actions } = f.install(options);
  assert.ok(actions.some(({ action, path }) => action === "preserve" && path === join(f.modsDest, folder)));
  assert.equal(readFileSync(personal, "utf8"), "personal");
  for (const key of keys) assert.equal(existsSync(join(f.modsDest, key)), false);
  unlinkSync(personal);

  // Recreate the old managed directories to verify conversion within a single install.
  for (const key of keys) {
    mkdirSync(dirname(join(f.modsDest, key)), { recursive: true });
    writeFileSync(join(f.modsDest, key), "old asset");
  }
  writeJson(f.modsManifest, { version: 1, roots: {
    [f.modsDest]: Object.fromEntries(keys.map((key) => [key, sha256("old asset")])),
  } });
  const final = f.install(options);
  const copy = final.actions.findIndex(({ action, path }) => action === "copy" && path === join(f.modsDest, folder));
  assert.ok(copy > final.actions.findLastIndex(({ action }) => action === "remove-mod"));
  assert.equal(readFileSync(join(f.modsDest, folder), "utf8"), "new asset");
  assertModManifest(f, { [folder]: sha256("new asset") });
});

test("install can replace a retired managed file with a Mod subdirectory", (t) => {
  const f = fixture(t);
  const folder = "team-board/icons";
  const avatar = folder + "/lead.png";
  const options = { agentsFilter: ["codex"] };
  writeBundledMod(f, folder, "legacy single file");
  f.install(options);
  unlinkSync(join(f.modsSource, folder));
  writeBundledMod(f, avatar, "new asset");

  f.install(options);
  assert.equal(readFileSync(join(f.modsDest, avatar), "utf8"), "new asset");
  assertModManifest(f, { [avatar]: sha256("new asset") });
});

function interruptedModDirectoryReplacement(t) {
  const f = fixture(t);
  const parent = "team-board/icons";
  const obsolete = [parent + "/old.png", parent + "/nested/icon.svg"];
  const options = { agentsFilter: ["codex"] };
  for (const key of obsolete) writeBundledMod(f, key, "old asset");
  f.install(options);
  fs.renameSync(join(f.modsSource, parent), join(f.root, "retired-assets"));
  writeBundledMod(f, parent, "new asset");

  const target = join(f.modsDest, parent);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (to === target) throw new Error("interrupted after publishing Mod file");
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.install(options), /interrupted after publishing Mod file/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(target, "utf8"), "new asset");
  assertModManifest(f, {
    [parent]: sha256("new asset"), ...Object.fromEntries(obsolete.map((key) => [key, sha256("old asset")])),
  });

  return { f, options, parent, target, obsolete };
}

test("retry forgets retired Mod children after an interrupted directory-to-file replacement", (t) => {
  const { f, options, parent, target, obsolete } = interruptedModDirectoryReplacement(t);
  const { actions } = f.install(options);
  assert.equal(actions.some(({ action, path }) => action === "preserve" && path.startsWith(target + "/")), false);
  assertModManifest(f, { [parent]: sha256("new asset") });

  unlinkSync(target);
  const userFile = join(f.modsDest, obsolete[0]);
  mkdirSync(dirname(userFile));
  writeFileSync(userFile, "old asset");
  f.uninstall();
  assert.equal(readFileSync(userFile, "utf8"), "old asset");
});

test("a later Mod release forgets old children even after retiring their replacement", (t) => {
  const { f, options, parent, target, obsolete } = interruptedModDirectoryReplacement(t);
  unlinkSync(join(f.modsSource, parent));
  const { actions } = f.install(options);
  assert.equal(actions.some(({ action, path }) => action === "preserve" && path.startsWith(target + "/")), false);
  assert.equal(existsSync(target), false);
  assertModManifest(f, {});

  const userFile = join(f.modsDest, obsolete[0]);
  mkdirSync(dirname(userFile), { recursive: true });
  writeFileSync(userFile, "old asset");
  f.uninstall();
  assert.equal(readFileSync(userFile, "utf8"), "old asset");
});

test("a later Mod release forgets old children when the parent matches the current bundle", (t) => {
  const { f, options, parent, target } = interruptedModDirectoryReplacement(t);
  writeBundledMod(f, parent, "newest asset");
  writeFileSync(target, "newest asset");

  const { actions } = f.install(options);
  assert.equal(actions.some(({ action, path }) => action === "preserve" && path.startsWith(target + "/")), false);
  assertModManifest(f, { [parent]: sha256("new asset") });
});

test("uninstall recognizes retired Mod children after an interrupted directory-to-file replacement", (t) => {
  const { f, target } = interruptedModDirectoryReplacement(t);
  const { actions } = f.uninstall();
  assert.equal(actions.some(({ action, path }) => action === "preserve" && path.startsWith(target + "/")), false);
  assert.equal(existsSync(target), false);
  assertModManifest(f, {});
});

test("forced Mod replacement forgets retired children blocked by a replaced link", (t) => {
  const f = fixture(t);
  const parent = "team-board/icons";
  const child = parent + "/old.png";
  const options = { agentsFilter: ["codex"] };
  writeBundledMod(f, child, "old asset");
  f.install(options);
  fs.renameSync(join(f.modsSource, parent), join(f.root, "retired-assets"));
  writeBundledMod(f, parent, "new asset");

  const target = join(f.modsDest, parent);
  const backup = join(f.root, "backup");
  fs.renameSync(target, backup);
  symlinkSync(backup, target, "dir");
  const { actions } = f.install({ ...options, force: true });
  assert.equal(actions.some(({ action, path }) => action === "preserve" && path === join(f.modsDest, child)), false);
  assertModManifest(f, { [parent]: sha256("new asset") });
  assert.equal(readFileSync(target, "utf8"), "new asset");
  assert.equal(readFileSync(join(backup, "old.png"), "utf8"), "old asset");
});

test("uninstall removes unchanged Mod assets and empty directories while preserving user files", (t) => {
  const f = fixture(t);
  const removed = ["team-board/main.js", "team-board/avatars/lead.png", "another-mod/icons/icon.svg"];
  const edited = "team-board/settings.json";
  for (const name of [...removed, edited]) writeBundledMod(f, name, "bundled");
  f.install({ agentsFilter: ["codex"] });
  writeFileSync(join(f.modsDest, edited), "user settings");
  writeFileSync(join(f.modsDest, "team-board/user.js"), "bundled");
  const manifestBefore = readFileSync(f.modsManifest, "utf8");

  const preview = f.cli("uninstall", "--dry-run", "--bin-dir", f.binDir);
  assert.equal(preview.status, 0, preview.stderr);
  const { actions } = JSON.parse(preview.stdout);
  for (const file of removed) {
    assert.ok(actions.some(({ action, path }) => action === "remove-mod" && path === join(f.modsDest, file)));
    assert.equal(readFileSync(join(f.modsDest, file), "utf8"), "bundled");
  }
  assert.ok(actions.some(({ action, path }) => action === "preserve" && path === join(f.modsDest, edited)));
  assert.ok(actions.some(({ action, path }) => action === "clear-mods" && path === f.modsManifest));
  assert.equal(readFileSync(f.modsManifest, "utf8"), manifestBefore);

  const result = f.cli("uninstall", "--bin-dir", f.binDir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(f.modsDest), ["team-board"]);
  assert.deepEqual(readdirSync(join(f.modsDest, "team-board")).sort(), ["settings.json", "user.js"]);
  assert.equal(readFileSync(join(f.modsDest, edited), "utf8"), "user settings");
  assert.equal(readFileSync(join(f.modsDest, "team-board/user.js"), "utf8"), "bundled");
  assertModManifest(f, {});
  assert.deepEqual(f.uninstall().actions, []);
});

test("uninstall resumes pruning ancestors of missing managed Mod files", (t) => {
  const f = fixture(t);
  const key = "team-board/avatars/lead.png";
  const target = join(f.modsDest, key);
  writeBundledMod(f, key, "bundled");
  f.install({ agentsFilter: ["codex"] });
  unlinkSync(target);
  fs.rmdirSync(dirname(target));

  f.uninstall();
  assert.deepEqual(readdirSync(f.modsDest), []);
  assertModManifest(f, {});
});

test("uninstall preserves matched Mod content behind a directory symlink", (t) => {
  const f = fixture(t);
  const file = "team-board/main.js";
  writeBundledMod(f, file, "bundled");
  f.install({ agentsFilter: ["codex"] });
  const modDir = join(f.modsDest, "team-board");
  const externalDir = join(f.root, "personal");
  fs.renameSync(modDir, externalDir);
  symlinkSync(externalDir, modDir, "dir");

  const { actions } = f.uninstall();
  assert.ok(actions.some(({ action, path }) => action === "preserve" && path === join(f.modsDest, file)));
  assert.equal(readFileSync(join(externalDir, "main.js"), "utf8"), "bundled");
  assert.equal(lstatSync(modDir).isSymbolicLink(), true);
  assertModManifest(f, {});
});

test("uninstall rejects a Mod manifest entry that escapes the Mods directory", (t) => {
  const f = fixture(t);
  const file = join(f.herdrAppHome, "personal.js");
  f.install({ agentsFilter: ["codex"] });
  writeFileSync(file, "personal");
  writeJson(f.modsManifest, { "../personal.js": sha256("personal") });

  assert.throws(() => f.uninstall(), /must contain relative Mod paths and SHA-256 hashes/);
  assert.equal(readFileSync(file, "utf8"), "personal");
  assert.ok(lstatSync(f.link).isSymbolicLink());
});

test("interrupted Mod upgrades can be retried or uninstalled on either side of replacement", async (t) => {
  for (const swapped of [false, true]) {
    for (const command of ["install", "uninstall"]) {
      await t.test((swapped ? "after" : "before") + " replacement, then " + command, (subtest) => {
        const f = fixture(subtest);
        const key = "team-board/main.js";
        const target = join(f.modsDest, key);
        const options = { agentsFilter: ["codex"] };
        writeBundledMod(f, key, "old");
        f.install(options);
        writeBundledMod(f, key, "new");

        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          if (to !== target || swapped) rename(from, to);
          if (to === target) throw new Error("interrupted Mod upgrade");
        };
        syncBuiltinESMExports();
        try {
          assert.throws(() => f.install(options), /interrupted Mod upgrade/);
        } finally {
          fs.renameSync = rename;
          syncBuiltinESMExports();
        }
        assert.equal(readFileSync(target, "utf8"), swapped ? "new" : "old");

        if (command === "install") {
          f.install(options);
          assert.equal(readFileSync(target, "utf8"), "new");
          assertModManifest(f, { [key]: sha256("new") });
        } else {
          f.uninstall();
          assert.equal(existsSync(dirname(target)), false);
          assertModManifest(f, {});
        }
      });
    }
  }
});

test("install and uninstall hold the same lock across Mod changes", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  const source = join(f.modsSource, key);
  const target = join(f.modsDest, key);
  writeBundledMod(f, key, "bundled");
  const options = { agentsFilter: ["codex"] };
  const copy = fs.copyFileSync;
  const unlink = fs.unlinkSync;
  const args = ["--bin-dir", f.binDir];
  function assertLocked(command) {
    const [owner] = readdirSync(f.lock);
    assert.equal(readJson(join(f.lock, owner)).pid, process.pid);
    const contender = f.cli(command, ...args);
    assert.equal(contender.status, 1, contender.stderr);
    assert.match(contender.stderr, /another herdr-lead (install or uninstall|setup).*\.install\.lock/i);
    const preview = f.cli(command, "--dry-run", ...args);
    assert.equal(preview.status, 0, preview.stderr);
  }
  fs.copyFileSync = (from, ...args) => {
    if (from === source) assertLocked("uninstall");
    return copy(from, ...args);
  };
  fs.unlinkSync = (path) => {
    if (path === target) assertLocked("install");
    return unlink(path);
  };
  syncBuiltinESMExports();
  try {
    f.install(options);
    assert.equal(existsSync(f.lock), false);
    assertModManifest(f, { [key]: sha256("bundled") });
    f.uninstall();
    assert.equal(existsSync(f.lock), false);
    assert.equal(existsSync(target), false);
    assertModManifest(f, {});
  } finally {
    fs.copyFileSync = copy;
    fs.unlinkSync = unlink;
    syncBuiltinESMExports();
  }
});

test("install reclaims an expired lock only after verifying that its PID exited", (t) => {
  const f = fixture(t);
  const inactive = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(inactive.status, 0);
  assert.throws(() => process.kill(inactive.pid, 0), { code: "ESRCH" });
  const old = new Date(Date.now() - 60 * 60 * 1000);
  mkdirSync(dirname(f.lock), { recursive: true });
  const options = { agentsFilter: ["codex"] };
  writeJson(f.lock, { pid: inactive.pid });
  assert.throws(() => f.install(options), /another herdr-lead .*\.install\.lock/i);
  writeJson(f.lock, { pid: process.pid });
  fs.utimesSync(f.lock, old, old);
  assert.throws(() => f.install(options), /another herdr-lead .*\.install\.lock/i);
  assert.equal(readJson(f.lock).pid, process.pid);
  assert.equal(existsSync(f.workspace), false);

  writeJson(f.lock, { pid: inactive.pid });
  fs.utimesSync(f.lock, old, old);
  f.install(options);
  assert.equal(existsSync(f.lock), false);
  assert.ok(existsSync(f.workspace));
});

test("setup publishes a complete PID lock without exposing an empty lock", (t) => {
  const f = fixture(t);
  const write = fs.writeFileSync;
  let observed = false;
  fs.writeFileSync = (path, contents, ...args) => {
    if (typeof contents === "string" && contents.startsWith('{"pid":')) {
      observed = true;
      assert.equal(existsSync(f.lock), false);
      const { pid, createdAt } = JSON.parse(contents);
      assert.equal(pid, process.pid);
      assert.ok(Number.isFinite(createdAt) && createdAt > 0);
    }
    return write(path, contents, ...args);
  };
  syncBuiltinESMExports();
  try {
    f.install({ agentsFilter: ["codex"] });
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
  }
  assert.equal(observed, true);
  assert.equal(existsSync(f.lock), false);
});

test("install and uninstall recover expired empty or damaged locks and reaper artifacts", (t) => {
  const f = fixture(t);
  const old = new Date(Date.now() - 10_000);
  mkdirSync(dirname(f.lock), { recursive: true });
  const options = { agentsFilter: ["codex"] };
  for (const [contents, run] of [["", () => f.install(options)], ["{invalid", () => f.uninstall()]]) {
    writeFileSync(f.lock, contents);
    assert.throws(run, /another herdr-lead .*\.install\.lock/i);
    assert.equal(readFileSync(f.lock, "utf8"), contents);
    fs.utimesSync(f.lock, old, old);
    const reap = f.lock + ".reap-" + lstatSync(f.lock).ino;
    const orphan = f.lock + ".reap-orphan";
    for (const path of [reap, orphan]) {
      writeFileSync(path, contents);
      fs.utimesSync(path, old, old);
    }
    run();
    for (const path of [f.lock, reap, orphan]) assert.equal(existsSync(path), false);
  }
});

test("setup recovers after a process dies before or after publishing the lock", {
  skip: process.platform === "win32",
}, async (t) => {
  const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { installLead } from ${JSON.stringify(new URL("../src/install.mjs", import.meta.url).href)};
const [options, lock, phase] = process.argv.slice(1);
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (to !== lock) return rename(from, to);
  if (phase === "after") rename(from, to);
  process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
installLead(JSON.parse(options));
`;
  for (const phase of ["before", "after"]) {
    await t.test(phase, (subtest) => {
      const f = fixture(subtest);
      const { repoRoot, homeDir, binDir, herdrAppHome, pathEnv } = f;
      const options = { repoRoot, homeDir, binDir, herdrAppHome, pathEnv, agentsFilter: ["codex"] };
      const result = spawnSync(process.execPath,
        ["--input-type=module", "-e", script, JSON.stringify(options), f.lock, phase], {
          cwd: f.root, env: { HOME: homeDir, USERPROFILE: homeDir }, encoding: "utf8", timeout: 5000,
        });
      assert.ifError(result.error);
      assert.equal(result.signal, "SIGKILL", result.stderr);
      const configDir = dirname(f.lock);
      const [entry] = readdirSync(configDir);
      assert.equal(existsSync(f.lock), phase === "after");
      const directory = join(configDir, entry);
      const [name] = readdirSync(directory);
      const owner = join(directory, name);
      assert.equal(readJson(owner).pid, result.pid);
      const old = new Date(Date.now() - 60 * 60 * 1000);
      fs.utimesSync(owner, old, old);

      f.install({ ...options, dryRun: true });
      assert.ok(existsSync(owner));
      f.install(options);
      assert.equal(readdirSync(configDir).some((name) => name.startsWith(".install.lock")), false);
      assert.ok(existsSync(f.workspace));
    });
  }
});

test("install rejects a Mod copy when ownership changes during setup", (t) => {
  const f = fixture(t);
  const key = "team-board/main.js";
  const source = join(f.modsSource, key);
  writeBundledMod(f, key, "bundled");
  const options = { agentsFilter: ["codex"] };
  const copy = fs.copyFileSync;
  fs.copyFileSync = (from, ...args) => {
    copy(from, ...args);
    if (from === source) writeJson(f.modsManifest, { version: 1, roots: {} });
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.install(options), /installed-mods\.json changed during setup/);
  } finally {
    fs.copyFileSync = copy;
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(join(f.modsDest, key)), false);
  assert.equal(existsSync(f.lock), false);
  assertModManifest(f, {});
  f.install(options);
  assert.equal(readFileSync(join(f.modsDest, key), "utf8"), "bundled");
});

test("repeat install preserves user programs, workspace edits, and agent overrides", (t) => {
  const f = fixture(t);
  writeJson(f.programs, userPrograms);
  const { agents } = f.install({ agentsFilter: ["agy"] });
  assert.deepEqual(agents, ["agy"]);
  assert.equal(readlinkSync(f.link), f.source);
  assert.equal(isCommandInstalled(f.link, ""), true);
  assert.equal(readFileSync(join(f.workspace, "skills", "herdr-orchestrate", "SKILL.md"), "utf8"),
    "Bundled lead skill\n");
  assert.deepEqual(readJson(f.programs), {
    ...userPrograms,
    programs: {
      ...userPrograms.programs,
      "lead-agy": {
        name: "Lead · Antigravity", icon: "icons/shell.svg", tint: true, run: ["herdr-lead", "agy"],
      },
    },
  });

  const rules = join(f.workspace, "AGENTS.md");
  writeFileSync(rules, "User edited\n");
  const override = { agents: { agy: { name: "Custom Lead" } } };
  writeJson(f.agents, override);
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === rules));
  assert.equal(readFileSync(rules, "utf8"), "User edited\n");
  assert.deepEqual(readJson(f.agents), override);
  assert.equal(readJson(f.programs).programs["lead-agy"].name, "Custom Lead");
  assert.deepEqual(readJson(f.manifest), ["lead-agy"]);
  assert.ok(f.install({ agentsFilter: ["agy"] }).actions.every(({ action }) => action === "preserve"));
});

test("CLI supports installed-only, explicit selection, all agents, and custom bin directory", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.pathEnv, "codex"), "#!/bin/sh\n", { mode: 0o755 });

  const run = (...args) => {
    const result = f.cli(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(run("list"), /codex\tcodex\tinstalled/);
  assert.match(run("list"), /agy\tagy\tmissing/);
  const installed = JSON.parse(run("install", "--installed-only", "--dry-run", "--bin-dir", f.binDir));
  assert.deepEqual(installed.agents, ["codex"]);
  assert.ok(installed.actions.some(({ action, path }) => action === "link" && path === f.link));
  assert.deepEqual(JSON.parse(run("install", "--agents", "agy,claude", "--dry-run")).agents, [
    "agy", "claude",
  ]);
  assert.deepEqual(JSON.parse(run("install", "--all", "--dry-run")).agents, keys);

  const bad = f.cli("install", "--agents", "unknown");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Unknown agent/);
  assert.equal(existsSync(f.programs), false);
  assert.equal(existsSync(f.workspace), false);

  run("install", "--agents", "agy", "--bin-dir", f.binDir);
  assert.deepEqual(readJson(f.agyMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.equal(existsSync(f.workspaceMcp), false);
  if (process.platform !== "win32") {
    const linked = spawnSync(f.link, ["list"], {
      cwd: f.root, encoding: "utf8", timeout: 5000,
      env: { HOME: f.homeDir, PATH: [dirname(process.execPath), f.pathEnv].join(delimiter) },
    });
    assert.equal(linked.status, 0, linked.stderr);
    assert.match(linked.stdout, /agy\tagy/);
  }

  const preview = JSON.parse(run("uninstall", "--dry-run", "--bin-dir", f.binDir));
  assert.ok(preview.actions.some(({ action, path }) => action === "unlink" && path === f.link));
  assert.ok(existsSync(f.link));
  assert.match(run("uninstall", "--bin-dir", f.binDir), /User workspace preserved/);
  assert.equal(existsSync(f.link), false);
  assert.equal(existsSync(join(f.workspace, "AGENTS.md")), true);
});

test("uninstall removes only active managed entries and leaves workspace and user programs", (t) => {
  const f = fixture(t);
  writeJson(f.programs, userPrograms);
  f.install({ agentsFilter: ["agy", "codex"] });
  const existing = readJson(f.programs);
  existing.programs["lead-codex"] = { run: ["user-custom-command"] };
  writeJson(f.programs, existing);
  const dryRun = f.uninstall({ dryRun: true });
  assert.match(dryRun.note, /workspace preserved/);
  assert.deepEqual(readJson(f.programs), existing);
  assert.deepEqual(f.uninstall(), dryRun);
  assert.deepEqual(readJson(f.programs), {
    ...userPrograms, programs: { ...userPrograms.programs, "lead-codex": { run: ["user-custom-command"] } },
  });
  assert.equal(existsSync(f.link), false);
  assert.deepEqual(readJson(f.manifest), []);
  assert.equal(existsSync(join(f.workspace, "AGENTS.md")), true);
  assert.equal(existsSync(f.agents), true);
  const uninstalled = readJson(f.programs);
  assert.deepEqual(f.uninstall().actions, []);
  assert.deepEqual(readJson(f.programs), uninstalled);
});

test("uninstall without a manifest detects only Lead programs and leaves other symlinks", (t) => {
  const f = fixture(t);
  writeJson(f.programs, {
    programs: {
      other: { run: ["herdr-lead", "agy"] },
      "lead-mine": { run: ["my-program"] },
      "lead-agy": { run: ["herdr-lead", "agy"] },
    },
  });
  mkdirSync(f.binDir);
  const target = join(f.root, "custom.mjs");
  writeFileSync(target, "");
  symlinkSync(target, f.link, "file");
  f.uninstall();
  assert.deepEqual(readJson(f.programs).programs, {
    other: { run: ["herdr-lead", "agy"] }, "lead-mine": { run: ["my-program"] },
  });
  assert.equal(readlinkSync(f.link), target);
});

test("force replaces a regular bin file and shipped workspace files while preserving other data", (t) => {
  const f = fixture(t);
  mkdirSync(f.binDir);
  writeFileSync(f.link, "existing executable");
  assert.throws(() => f.install({ agentsFilter: ["agy"] }), /Refusing to replace .* without --force/);
  assert.equal(existsSync(f.workspace), false);
  assert.equal(readFileSync(f.link, "utf8"), "existing executable");

  f.install({ force: true, agentsFilter: ["agy"] });
  assert.equal(lstatSync(f.link).isSymbolicLink(), true);
  writeFileSync(join(f.workspace, "AGENTS.md"), "Existing rules");
  writeFileSync(join(f.workspace, "notes.md"), "User notes");
  writeFileSync(f.agents, "invalid user JSON");
  f.install({ force: true, agentsFilter: ["agy"] });
  assert.equal(readFileSync(join(f.workspace, "AGENTS.md"), "utf8"), "Bundled lead rules\n");
  assert.equal(readFileSync(join(f.workspace, "notes.md"), "utf8"), "User notes");
  assert.deepEqual(readJson(f.agents), readJson(join(f.repoRoot, "agents.json")));
});

test("malformed Desktop config and unrelated program collisions do not destroy user data", (t) => {
  const f = fixture(t);
  writeFileSync(f.programs, "invalid Desktop JSON");
  assert.throws(() => f.install({ agentsFilter: ["agy"] }), /Invalid JSON in .*programs\.json/);
  assert.equal(existsSync(f.workspace), false);
  assert.equal(readFileSync(f.programs, "utf8"), "invalid Desktop JSON");

  const collision = { programs: { "lead-agy": { name: "My program", run: ["fish"] } } };
  writeJson(f.programs, collision);
  const result = f.install({ agentsFilter: ["agy"] });
  assert.deepEqual(result.agents, []);
  assert.ok(result.actions.some(({ action, key }) => action === "preserve" && key === "lead-agy"));
  assert.deepEqual(readJson(f.programs), collision);
});

test("install preserves worker overrides until forced and uninstall keeps workers.json", (t) => {
  const f = fixture(t);
  f.install({ agentsFilter: ["agy"] });
  const bundled = readJson(join(f.repoRoot, "workers.json"));
  assert.deepEqual(readJson(f.workers), bundled);

  const override = { defaultPlacement: "peek", tiers: { deep: { model: null } } };
  writeJson(f.workers, override);
  const repeat = f.install({ agentsFilter: ["agy"] });
  assert.ok(repeat.actions.some(({ action, path }) => action === "preserve" && path === f.workers));
  assert.deepEqual(readJson(f.workers), override);

  const forced = f.install({ agentsFilter: ["agy"], force: true });
  assert.ok(forced.actions.some(({ action, path }) => action === "replace" && path === f.workers));
  assert.deepEqual(readJson(f.workers), bundled);
  writeJson(f.workers, override);
  f.uninstall();
  assert.deepEqual(readJson(f.workers), override);
});

function seedLegacyPlugin(f, command = f.link) {
  const path = join(f.workspace, pluginDir);
  mkdirSync(path, { recursive: true });
  writeJson(join(path, "plugin.json"), { name: "herdr-lead" });
  writeJson(join(path, "mcp_config.json"), { mcpServers: { "herdr-lead": { command, args: ["mcp"] } } });
  return path;
}

test("installer renders workspace MCP configs and preserves edits until force", (t) => {
  const f = fixture(t);
  const options = { agentsFilter: ["agy"], agyGlobalMcp: false };
  const plan = f.install({ ...options, dryRun: true });
  for (const file of mcpFiles) {
    assert.ok(plan.actions.some(({ action, path }) => action === "copy" && path === join(f.workspace, file)));
  }
  assert.deepEqual(f.install(options), plan);
  assert.equal(existsSync(f.agyMcp), false);
  assert.equal(existsSync(join(f.workspace, pluginDir)), false);
  const expected = {
    ".mcp.json": { command: f.link, args: ["mcp"] },
    [agyMcpFile]: agyServer(f.link),
  };
  const custom = { mcpServers: { "herdr-lead": { command: "/personal/mcp", args: [] } } };
  for (const file of mcpFiles) {
    const target = join(f.workspace, file);
    assert.deepEqual(readJson(target).mcpServers["herdr-lead"], expected[file]);
    writeJson(target, custom);
  }
  f.install(options);
  for (const file of mcpFiles) assert.deepEqual(readJson(join(f.workspace, file)), custom);
  f.install({ ...options, force: true });
  for (const file of mcpFiles) {
    assert.deepEqual(readJson(join(f.workspace, file)).mcpServers["herdr-lead"], expected[file]);
  }
});

test("default agy install accepts empty global config and removes an unmodified workspace copy", (t) => {
  const f = fixture(t);
  const options = { agentsFilter: ["agy"] };
  f.install({ ...options, agyGlobalMcp: false });
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.equal(existsSync(f.agyMcp), false);
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeFileSync(f.agyMcp, "");

  const preview = f.install({ ...options, dryRun: true });
  const actions = preview.actions.map(({ action }) => action);
  assert.ok(actions.includes("record-mcp"));
  assert.ok(actions.indexOf("record-mcp") < actions.indexOf("register-mcp"));
  assert.ok(actions.indexOf("register-mcp") < actions.indexOf("remove-workspace-mcp"));
  assert.equal(readFileSync(f.agyMcp, "utf8"), "");
  assert.equal(existsSync(f.workspaceMcp), true);
  assert.equal(existsSync(f.mcpManifest), false);
  assert.deepEqual(f.install(options), preview);
  assert.deepEqual(readJson(f.agyMcp), { mcpServers: { "herdr-lead": agyServer(f.link) } });
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
  assert.deepEqual(readJson(f.manifest), ["lead-agy"]);
  assert.equal(existsSync(f.workspaceMcp), false);
});

test("global registration and uninstall preserve server data and permissions with redacted dry-runs", (t) => {
  const f = fixture(t);
  const document = {
    editor: { enabled: true },
    mcpServers: {
      private: {
        command: "private-server", env: { API_TOKEN: "never-print-me" },
        headers: { Authorization: "never-print-me" },
      },
    },
  };
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  const initial = JSON.stringify(document);
  writeFileSync(f.agyMcp, initial);
  chmodSync(f.agyMcp, 0o640);
  const mode = lstatSync(f.agyMcp).mode & 0o777;
  const args = ["--bin-dir", f.binDir];
  const install = f.cli("install", "--agents", "agy", ...args, "--dry-run");
  assert.equal(install.status, 0, install.stderr);
  assert.doesNotMatch(install.stdout + install.stderr, /never-print-me/);
  assert.deepEqual(JSON.parse(install.stdout).actions.find(({ path }) => path === f.agyMcp), {
    action: "register-mcp", path: f.agyMcp, key: "herdr-lead",
  });
  assert.equal(readFileSync(f.agyMcp, "utf8"), initial);
  assert.equal(existsSync(f.mcpManifest), false);
  assert.equal(existsSync(f.workspace), false);

  f.install({ agentsFilter: ["agy"] });
  assert.equal(lstatSync(f.agyMcp).mode & 0o777, mode);
  const installed = readFileSync(f.agyMcp, "utf8");
  assert.deepEqual(JSON.parse(installed), {
    ...document, mcpServers: { ...document.mcpServers, "herdr-lead": agyServer(f.link) },
  });
  const uninstall = f.cli("uninstall", ...args, "--dry-run");
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.doesNotMatch(uninstall.stdout + uninstall.stderr, /never-print-me/);
  assert.deepEqual(JSON.parse(uninstall.stdout).actions.find(({ path }) => path === f.agyMcp), {
    action: "unregister-mcp", path: f.agyMcp, key: "herdr-lead",
  });
  assert.equal(readFileSync(f.agyMcp, "utf8"), installed);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });

  f.uninstall();
  assert.deepEqual(readJson(f.agyMcp), document);
  assert.equal(lstatSync(f.agyMcp).mode & 0o777, mode);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
  assert.deepEqual(f.uninstall().actions, []);
});

test("CLI --no-agy-global-mcp switches an existing global registration back to the workspace", (t) => {
  const f = fixture(t);
  const args = ["install", "--agents", "agy", "--bin-dir", f.binDir];
  const run = (...invocation) => {
    const result = f.cli(...invocation);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(run("--help"), /--no-agy-global-mcp/);
  run(...args, "--no-agy-global-mcp");
  assert.equal(existsSync(f.agyMcp), false);
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  run(...args);
  assert.equal(existsSync(f.workspaceMcp), false);
  if (process.platform !== "win32") assert.equal(lstatSync(f.agyMcp).mode & 0o777, 0o600);

  const preview = JSON.parse(run(...args, "--no-agy-global-mcp", "--dry-run"));
  assert.ok(preview.actions.some(({ action, path }) => action === "unregister-mcp" && path === f.agyMcp));
  assert.equal(existsSync(f.workspaceMcp), false);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
  run(...args, "--no-agy-global-mcp");
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.deepEqual(readJson(f.agyMcp), { mcpServers: {} });
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
  f.uninstall();
  assert.equal(existsSync(f.workspaceMcp), true);
});

test("Codex-only install leaves absent, invalid and previously managed agy global configs alone", (t) => {
  const f = fixture(t);
  const options = { agentsFilter: ["codex"] };
  f.install(options);
  assert.equal(existsSync(dirname(f.agyMcp)), false);
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeFileSync(f.agyMcp, "user JSON still being edited");
  assert.ok(!f.install({ ...options, force: true }).actions.some(({ path }) => path === f.agyMcp));
  assert.equal(readFileSync(f.agyMcp, "utf8"), "user JSON still being edited");

  writeFileSync(f.agyMcp, " \n\t ");
  f.install({ agentsFilter: ["agy"] });
  const installed = readFileSync(f.agyMcp, "utf8");
  f.install({ ...options, agyGlobalMcp: false, force: true });
  assert.equal(readFileSync(f.agyMcp, "utf8"), installed);
  assert.equal(existsSync(f.workspaceMcp), false);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
});

test("agy global symlinks at the file or either config directory use workspace fallback", (t) => {
  for (const kind of ["file", "config-directory", "gemini-directory"]) {
    const f = fixture(t);
    const shared = join(f.root, "dotfiles");
    const configDir = dirname(f.agyMcp);
    const path = kind === "file" ? f.agyMcp : kind === "config-directory" ? configDir : dirname(configDir);
    const external = join(shared, "config", "mcp_config.json");
    const target = kind === "file" ? external : kind === "config-directory" ? dirname(external) : shared;
    mkdirSync(dirname(external), { recursive: true });
    const contents = "Invalid JSON in a linked file never-print-me";
    writeFileSync(external, contents);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path, kind === "file" ? "file" : "dir");

    const { actions } = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(actions.some(({ action, path }) => action === "preserve" && path === f.agyMcp));
    assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
    assert.equal(existsSync(f.mcpManifest), false);
    f.uninstall();
    assert.equal(readlinkSync(path), target);
    assert.equal(readFileSync(external, "utf8"), contents);
  }
});

test("custom global herdr-lead entry is preserved with workspace fallback until forced", (t) => {
  const f = fixture(t);
  const document = {
    version: 1,
    mcpServers: {
      "herdr-lead": { command: "/personal/herdr-lead", args: ["mcp"], env: { SECRET: "never-print-me" } },
      personal: { command: "mine" },
    },
  };
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeJson(f.agyMcp, document);
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === f.agyMcp));
  assert.doesNotMatch(JSON.stringify(result), /never-print-me/);
  assert.deepEqual(readJson(f.agyMcp), document);
  assert.deepEqual(readJson(f.workspaceMcp).mcpServers["herdr-lead"], agyServer(f.link));
  assert.equal(existsSync(f.mcpManifest), false);

  f.install({ agentsFilter: ["agy"], force: true });
  assert.deepEqual(readJson(f.agyMcp), {
    ...document, mcpServers: { ...document.mcpServers, "herdr-lead": agyServer(f.link) },
  });
  assert.equal(existsSync(f.workspaceMcp), false);
});

test("malformed global MCP config aborts safely without exposing parser snippets", (t) => {
  const cases = [
    ["never-print-me", /Invalid JSON in .*mcp_config\.json/],
    ["[]", /must contain a JSON object/],
    ["null", /must contain a JSON object/],
    ['{"mcpServers":[]}', /mcpServers must be a JSON object/],
    ['{"mcpServers":null}', /mcpServers must be a JSON object/],
  ];
  for (const [contents, message] of cases) {
    const f = fixture(t);
    mkdirSync(dirname(f.agyMcp), { recursive: true });
    writeFileSync(f.agyMcp, contents);
    const result = f.cli("install", "--agents", "agy", "--bin-dir", f.binDir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout + result.stderr, /never-print-me/);
    assert.equal(existsSync(f.workspace), false);
    assert.equal(existsSync(f.mcpManifest), false);
    assert.equal(existsSync(f.link), false);
    assert.equal(readFileSync(f.agyMcp, "utf8"), contents);
    f.install({ agentsFilter: ["agy"], agyGlobalMcp: false });
    assert.equal(existsSync(f.workspaceMcp), true);
    assert.equal(readFileSync(f.agyMcp, "utf8"), contents);
  }
});

test("workspace migrations preserve custom configs, other servers and symlinks", (t) => {
  for (const kind of ["server", "custom-tool", "mixed-servers", "symlink", "symlink-parent"]) {
    const f = fixture(t);
    f.install({ agentsFilter: ["agy"], agyGlobalMcp: false });
    const lead = agyServer(f.link);
    const document = { mcpServers: { "herdr-lead": lead } };
    if (kind === "server") lead.env = { KEEP: "yes" };
    if (kind === "custom-tool") lead.tools = { ...eagerTools, personal: { eager: true } };
    if (kind === "mixed-servers") document.mcpServers.personal = { command: "mine" };
    let target = f.workspaceMcp;
    if (kind === "symlink") {
      target = join(f.root, "workspace-dotfile.json");
      unlinkSync(f.workspaceMcp);
      symlinkSync(target, f.workspaceMcp, "file");
    }
    if (kind === "symlink-parent") {
      const shared = join(f.root, "workspace-dotfiles");
      mkdirSync(shared);
      target = join(shared, "mcp_config.json");
      rmSync(dirname(f.workspaceMcp), { recursive: true });
      symlinkSync(shared, dirname(f.workspaceMcp), "dir");
    }
    writeJson(target, document);
    const result = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === f.workspaceMcp));
    assert.equal(existsSync(f.agyMcp), false);
    assert.deepEqual(readJson(target), document);
    if (kind === "symlink") assert.equal(readlinkSync(f.workspaceMcp), target);
  }
});

test("an existing user workspace entry takes precedence over a prior managed global entry", (t) => {
  const f = fixture(t);
  f.install({ agentsFilter: ["agy"] });
  const custom = { mcpServers: { "herdr-lead": { command: "personal-mcp", args: [] } } };
  mkdirSync(dirname(f.workspaceMcp), { recursive: true });
  writeJson(f.workspaceMcp, custom);
  f.install({ agentsFilter: ["agy"] });
  assert.deepEqual(readJson(f.workspaceMcp), custom);
  assert.deepEqual(readJson(f.agyMcp), { mcpServers: {} });
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
});

test("force migrates an exclusive workspace entry with only bundled options", (t) => {
  const f = fixture(t);
  f.install({ agentsFilter: ["agy"], agyGlobalMcp: false });
  writeJson(f.workspaceMcp, { mcpServers: { "herdr-lead": { ...agyServer(f.link), timeoutSeconds: 480 } } });
  f.install({ agentsFilter: ["agy"] });
  assert.equal(existsSync(f.workspaceMcp), true);
  assert.equal(existsSync(f.agyMcp), false);
  f.install({ agentsFilter: ["agy"], force: true });
  assert.equal(existsSync(f.workspaceMcp), false);
  assert.deepEqual(readJson(f.agyMcp).mcpServers["herdr-lead"], agyServer(f.link));
});

test("uninstall recognizes a legacy global registration before or after recording ownership", (t) => {
  for (const recorded of [false, true]) {
    const f = fixture(t);
    const document = { extra: true, mcpServers: { personal: { command: "mine" } } };
    mkdirSync(dirname(f.agyMcp), { recursive: true });
    writeJson(f.agyMcp, {
      ...document, mcpServers: { ...document.mcpServers, "herdr-lead": { command: f.link, args: ["mcp"] } },
    });
    if (recorded) {
      mkdirSync(dirname(f.mcpManifest), { recursive: true });
      writeJson(f.mcpManifest, { agyGlobal: true });
    }
    f.uninstall();
    assert.deepEqual(readJson(f.agyMcp), document);
    assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
    assert.deepEqual(f.uninstall().actions, []);
  }
});

test("install and uninstall use a configured agy config directory", (t) => {
  const f = fixture(t);
  const agyConfigDir = "~/.gemini/personal config";
  const custom = join(f.homeDir, ".gemini", "personal config", "mcp_config.json");
  f.install({ agentsFilter: ["agy"], agyConfigDir });
  assert.equal(existsSync(f.agyMcp), false);
  assert.deepEqual(readJson(custom).mcpServers["herdr-lead"], agyServer(f.link));
  f.uninstall({ agyConfigDir });
  assert.deepEqual(readJson(custom), { mcpServers: {} });
});

test("uninstall preserves a custom replacement even with a positive manifest", (t) => {
  for (const change of [
    { env: { KEEP: "yes" } }, { headers: { KEEP: "yes" } },
    { command: "/personal/herdr-lead" }, { timeoutSeconds: 42 },
  ]) {
    const f = fixture(t);
    f.install({ agentsFilter: ["agy"] });
    const document = { mcpServers: { "herdr-lead": { ...agyServer(f.link), ...change } } };
    writeJson(f.agyMcp, document);
    const result = f.uninstall();
    assert.ok(result.actions.some(({ action, path }) => action === "preserve" && path === f.agyMcp));
    assert.deepEqual(readJson(f.agyMcp), document);
    assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
    assert.deepEqual(f.uninstall().actions, []);
  }
});

test("global write records ownership first and rejects a byte-only concurrent edit", (t) => {
  const f = fixture(t);
  const previous = '{"mcpServers":{}}';
  const concurrentEdit = previous + "\n";
  mkdirSync(dirname(f.agyMcp), { recursive: true });
  writeFileSync(f.agyMcp, previous);

  const write = fs.writeFileSync;
  fs.writeFileSync = (path, ...args) => {
    write(path, ...args);
    if (typeof path === "string" && dirname(path) === dirname(f.agyMcp) && path !== f.agyMcp) {
      assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: true });
      write(f.agyMcp, concurrentEdit);
    }
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.install({ agentsFilter: ["agy"] }), /mcp_config\.json changed during setup/);
  } finally {
    fs.writeFileSync = write;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(f.agyMcp, "utf8"), concurrentEdit);
  assert.deepEqual(readdirSync(dirname(f.agyMcp)), ["mcp_config.json"]);
  f.uninstall();
  assert.equal(readFileSync(f.agyMcp, "utf8"), concurrentEdit);
  assert.deepEqual(readJson(f.mcpManifest), { agyGlobal: false });
});

test("dry-run plans removal of untouched legacy plugins and preserves their files until install", (t) => {
  for (const command of [undefined, "herdr-lead", "/old/bin/herdr-lead", "C:\\tools\\herdr-lead"]) {
    const f = fixture(t);
    const path = seedLegacyPlugin(f, command);
    const preview = f.install({ agentsFilter: ["agy"], dryRun: true });
    assert.ok(preview.actions.some((action) => action.action === "remove-legacy" && action.path === path));
    assert.equal(existsSync(join(path, "plugin.json")), true);
    assert.equal(existsSync(join(path, "mcp_config.json")), true);
    assert.equal(existsSync(join(f.workspace, agyMcpFile)), false);
    assert.equal(existsSync(f.link), false);
    assert.deepEqual(f.install({ agentsFilter: ["agy"] }), preview);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(dirname(path)), false);
    assert.equal(existsSync(f.workspaceMcp), false);
    assert.equal(readJson(f.agyMcp).mcpServers["herdr-lead"].command, f.link);
    assert.ok(!f.install({ agentsFilter: ["agy"] }).actions.some((action) => action.action === "remove-legacy"));
  }
});

test("modified legacy configurations are preserved unless forced, and sibling plugins survive", (t) => {
  const f = fixture(t);
  const path = seedLegacyPlugin(f);
  const sibling = join(dirname(path), "personal");
  mkdirSync(sibling);
  writeFileSync(join(sibling, "notes.md"), "keep me");
  const old = join(path, "mcp_config.json");
  writeJson(old, {
    mcpServers: {
      "herdr-lead": { command: f.link, args: ["mcp"], env: { CUSTOM: "yes" } },
    },
  });
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
  assert.equal(readJson(old).mcpServers["herdr-lead"].env.CUSTOM, "yes");
  const forced = f.install({ agentsFilter: ["agy"], force: true });
  assert.ok(forced.actions.some((action) => action.action === "remove-legacy" && action.path === path));
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(join(sibling, "notes.md"), "utf8"), "keep me");
});

test("malformed legacy JSON is preserved by default", (t) => {
  const f = fixture(t);
  const path = seedLegacyPlugin(f);
  const old = join(path, "plugin.json");
  writeFileSync(old, "{not valid JSON");
  const result = f.install({ agentsFilter: ["agy"] });
  assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
  assert.equal(readFileSync(old, "utf8"), "{not valid JSON");
});

test("force leaves legacy plugins containing unknown files, directories or links intact", (t) => {
  for (const extra of ["file", "directory", "link"]) {
    const f = fixture(t);
    const path = seedLegacyPlugin(f);
    const target = join(path, extra === "link" ? "plugin.json" : "personal");
    const external = join(f.root, "shared.json");
    if (extra === "file") writeFileSync(target, "private note");
    if (extra === "directory") mkdirSync(target);
    if (extra === "link") {
      writeJson(external, { name: "herdr-lead" });
      unlinkSync(target);
      symlinkSync(external, target, "file");
    }
    const result = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
    assert.equal(existsSync(target), true);
    assert.equal(existsSync(join(path, "mcp_config.json")), true);
    if (extra === "link") assert.equal(readlinkSync(target), external);
  }
});

test("legacy cleanup never follows a plugin directory or ancestor symlink", (t) => {
  for (const symlinkParent of [false, true]) {
    const f = fixture(t);
    const path = join(f.workspace, pluginDir);
    const external = join(f.root, "other-plugins");
    const target = symlinkParent ? join(external, "herdr-lead") : external;
    const link = symlinkParent ? dirname(path) : path;
    mkdirSync(target, { recursive: true });
    mkdirSync(dirname(link), { recursive: true });
    writeJson(join(target, "plugin.json"), { name: "herdr-lead" });
    writeJson(join(target, "mcp_config.json"), {
      mcpServers: { "herdr-lead": { command: "herdr-lead", args: ["mcp"] } },
    });
    symlinkSync(external, link, "dir");
    const result = f.install({ agentsFilter: ["agy"], force: true });
    assert.ok(result.actions.some((action) => action.action === "preserve" && action.path === path));
    assert.equal(readlinkSync(link), external);
    assert.equal(existsSync(join(target, "mcp_config.json")), true);
  }
});
