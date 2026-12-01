import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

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

export function isArgument(value) {
  return typeof value === "string" && !value.includes("\0");
}

export function isNonemptyString(value) {
  return isArgument(value) && value.trim().length > 0;
}

export function isWithinDirectory(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function onlyFields(object, fields, label) {
  if (!isRecord(object)) throw new Error(label + " must be an object");
  for (const key of Object.keys(object)) {
    if (!fields.includes(key)) throw new Error(label + ": unknown field " + key);
  }
}
