// Remote Space paths belong to the machine running the terminal.
export function pathPlatform(path) {
  if (typeof path !== "string") return undefined;
  if (/^[a-z]:|^\\\\/i.test(path)) return "windows";
  if (path.startsWith("/")) return "posix";
  return undefined;
}

// Preserve the native spelling for hashing. Comparison keys may fold case separately.
export function nativeDirectory(path) {
  if (typeof path !== "string" || !path) return null;
  const drive = /^[a-z]:[\\/]/i.test(path);
  if (drive || path.startsWith("\\\\")) {
    const native = path.replace(/\//g, "\\").replace(/\\+$/, "");
    return /^[a-z]:$/i.test(native) ? native + "\\" : native;
  }
  if (!path.startsWith("/")) return null;
  return path.replace(/\/+$/, "") || "/";
}

// Resolve lexical components before looking up symlinks, as path.resolve does.
export function absoluteDirectory(path) {
  const native = nativeDirectory(path);
  if (!native) return null;
  const windows = !native.startsWith("/");
  const sep = windows ? "\\" : "/";
  const root = windows ? native.match(/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/i)?.[0] : "/";
  if (!root) return null;
  const parts = [];
  for (const part of native.slice(root.length).split(sep)) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return root + (parts.length && !root.endsWith(sep) ? sep : "") + parts.join(sep);
}

// Comparison keys never feed the team hash, which retains native case and separators.
export function pathKey(path) {
  const slashes = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return /^(?:[a-z]:|\/\/)/i.test(slashes) ? slashes.toLowerCase() : slashes;
}

// One subscription per file and view. A read may finish after a Space switch.
export class ConfigFile {
  constructor({ read, watch }) {
    this.read = read;
    this.watch = watch;
    this.close();
  }

  close() {
    this.key = null;
    this.subscription?.pending?.cancel();
    this.subscription = null;
    this.value = null;
    this.problem = null;
  }

  select(directory, filename, machine, spawn) {
    const key = JSON.stringify([directory && pathKey(directory), filename, machine]);
    if (this.key === key) return false;
    this.close();
    this.key = key;
    if (!directory) return true;
    const subscription = {};
    this.subscription = subscription;
    const path = directory.replace(/[\\/]+$/, "") + "/" + filename;
    const watchedPaths = new Set([pathKey(directory), pathKey(path)]);
    const active = () => this.subscription === subscription;
    let dirty = true;
    let wake;
    let watching = !machine;
    if (watching) spawn(async () => {
      try {
        while (active()) {
          subscription.pending = this.watch(directory);
          const paths = await subscription.pending;
          if (!paths.length) break;
          if (paths.some(changed => watchedPaths.has(pathKey(changed)))) {
            dirty = true;
            wake?.();
          }
        }
      } catch {
        // A missing directory can still have a readable configuration later on re-entry.
      } finally {
        watching = false;
        wake?.();
      }
    });
    spawn(async cx => {
      while (active()) {
        if (!dirty) {
          if (!watching) return;
          await new Promise(resolve => { wake = resolve; });
          wake = null;
          continue;
        }
        dirty = false;
        let value = null;
        let problem = null;
        try {
          const raw = await this.read(path, machine);
          if (raw != null) {
            value = JSON.parse(raw);
            if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected an object");
          }
        } catch {
          value = null;
          problem = filename + " unavailable";
        }
        if (!active()) return;
        if (dirty) continue;
        this.value = value;
        this.problem = problem;
        cx.notify();
      }
    });
    return true;
  }
}

function projectRoots(cwd, target) {
  const start = nativeDirectory(cwd);
  const end = nativeDirectory(target);
  if (!start) return end ? [end] : [];
  const roots = [start];
  if (!end || pathKey(start) === pathKey(end)) return roots;
  const boundary = pathKey(end).replace(/\/$/, "") + "/";
  if (pathKey(start).startsWith(boundary)) {
    for (let dir = start; ; ) {
      const cut = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"));
      const parent = dir.slice(0, cut);
      if (!parent || pathKey(parent) === pathKey(end)) break;
      roots.push(parent);
      dir = parent;
    }
  }
  roots.push(end);
  return roots;
}

// Open "." using the working directory supplied by Herdr. No path enters shell source.
// Windows' normal Get-Location retains the alias when an ancestor is a junction.
const windowsPhysicalDirectory = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -Name DirectoryPath -Namespace Herdr -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, uint access, uint share, System.IntPtr security, uint disposition, uint flags, System.IntPtr template);
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
public static extern uint GetFinalPathNameByHandleW(Microsoft.Win32.SafeHandles.SafeFileHandle handle, System.Text.StringBuilder path, uint length, uint flags);
'@
$dir = [Herdr.DirectoryPath]::CreateFileW('.',0,7,[IntPtr]::Zero,3,0x02000000,[IntPtr]::Zero)
try {
  if ($dir.IsInvalid) { exit 1 }
  $buf = New-Object Text.StringBuilder 32768
  $n = [Herdr.DirectoryPath]::GetFinalPathNameByHandleW($dir,$buf,$buf.Capacity,0)
  if (!$n -or $n -ge $buf.Capacity) { exit 1 }
  [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
  [Console]::Write($buf.ToString())
} finally { $dir.Dispose() }`;

export async function resolveProjectRoot(root, machine, exec) {
  const windows = pathPlatform(root) === "windows";
  const separator = windows ? "\\" : "/";
  const missing = [];
  let cwd = root;
  while (cwd) {
    let result;
    try {
      result = windows
        ? await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsPhysicalDirectory], {cwd, on:machine})
        : await exec("pwd", ["-P"], {cwd, on:machine});
    } catch {
      // Herdr can reject the call before launch when cwd does not exist.
    }
    if (result?.code === 0) {
      let physical = result.stdout.replace(/\r?\n$/, "");
      if (windows) physical = physical.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
      if (physical) {
        if (!missing.length) return nativeDirectory(physical);
        return physical.replace(/[\\/]+$/, "") + separator + missing.reverse().join(separator);
      }
    }
    const cut = cwd.lastIndexOf(separator);
    if (cut < 0 || cut === cwd.length - 1) break;
    missing.push(cwd.slice(cut + 1));
    const parent = cwd.slice(0, cut) || "/";
    cwd = windows && /^[a-z]:$/i.test(parent) ? parent + separator : parent;
  }
  return root;
}

// Keep the file's provenance outside its JSON. Switching Spaces retires the whole search.
export class ProjectConfig {
  constructor(io) {
    this.io = io;
    this.sources = [];
  }

  close() {
    for (const {file} of this.sources) file.close();
    this.sources = [];
    this.key = null;
    this.paths = new Map();
  }

  select(cwd, target, machine, spawn, workerCwds = []) {
    const roots = projectRoots(cwd, target);
    const key = JSON.stringify([machine, roots]);
    if (this.key !== key) {
      this.close();
      this.key = key;
      this.sources = roots.map(root => {
        const file = new ConfigFile(this.io);
        const directory = root.replace(/[\\/]+$/, "") + "/.herdr";
        file.select(directory, "team.json", machine, spawn);
        return {file, root};
      });
    }
    const source = this.sources.find(({file}) => file.value);
    this.problem = this.sources.find(({file}) => file.problem)?.file.problem;
    const root = source?.root ?? nativeDirectory(target) ?? nativeDirectory(cwd);
    if (!root) return null;
    // Resolve on the Space machine once per active path. Retired requests cannot publish into a new Space.
    const paths = this.paths;
    const activePaths = new Set([root, target, ...workerCwds].map(absoluteDirectory).filter(Boolean));
    for (const path of paths.keys()) if (!activePaths.has(path)) paths.delete(path);
    for (const path of activePaths) {
      if (paths.has(path)) continue;
      const entry = {physical:null};
      paths.set(path, entry);
      spawn(async cx => {
        const physical = await this.io.resolveRoot(path, machine);
        if (this.paths !== paths || paths.get(path) !== entry) return;
        entry.physical = absoluteDirectory(physical);
        cx.notify();
      });
    }
    const physicalPaths = new Map(Array.from(paths, ([path, entry]) => [path, entry.physical]));
    return {...source?.file.value, teamRoot:physicalPaths.get(absoluteDirectory(root)) ?? root, physicalPaths};
  }
}
