import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "./config.mjs";
import { resolveHcBin } from "./worker.mjs";

const weight = (node) => ({ ...node, size: { weight: 1 } });

export function buildBalancedTabRoot(existingRoot, {
  tabId, leadTerminalId, addTerminalId, idGenerator = () => randomUUID().replaceAll("-", ""),
} = {}) {
  if (typeof tabId !== "string" || !tabId) return null;
  const blocks = [];
  const splitIds = [];
  const usedIds = new Set([tabId]);
  const seen = new Set();

  function collect(node, root = false) {
    if (!isRecord(node) || seen.has(node)) return false;
    seen.add(node);
    if (node.type === "block") {
      if (node.children !== undefined && (!Array.isArray(node.children) || node.children.length > 0)) {
        return false;
      }
      if (typeof node.id === "string") {
        if (usedIds.has(node.id)) return false;
        usedIds.add(node.id);
      }
      const { size, ...block } = node;
      blocks.push(block);
      return true;
    }
    if ((node.type !== "row" && node.type !== "column") || !Array.isArray(node.children)) return false;
    if (!root && typeof node.id === "string" && node.id) splitIds.push(node.id);
    for (const child of node.children) {
      if (!collect(child)) return false;
    }
    return true;
  }

  function createId(prefix) {
    const value = idGenerator(prefix);
    if (typeof value !== "string") return null;
    const id = /^[a-f0-9]{32}$/.test(value) ? prefix + value : value;
    if (!id.startsWith(prefix) || !/^[ps][a-f0-9]{32}$/.test(id) || usedIds.has(id)) return null;
    usedIds.add(id);
    return id;
  }
  let splitCursor = 0;
  function nextSplit() {
    while (splitCursor < splitIds.length) {
      const id = splitIds[splitCursor++];
      if (!usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
    return createId("s");
  }

  if (!collect(existingRoot, true)) return null;
  if (addTerminalId && !blocks.some(({ content }) => content?.terminal === addTerminalId)) {
    const id = createId("p");
    if (!id) return null;
    blocks.push({ id, type: "block", content: { terminal: addTerminalId } });
  }
  if (leadTerminalId) {
    const index = blocks.findIndex(({ content }) => content?.terminal === leadTerminalId);
    if (index > 0) blocks.unshift(...blocks.splice(index, 1));
  }

  const count = blocks.length;
  if (count === 0) return null;
  if (count === 1) return { id: tabId, type: "row", children: blocks };

  const cells = blocks.map(weight);
  if (count === 2) return { id: tabId, type: "row", children: cells };
  if (count === 3) {
    const id = nextSplit();
    if (!id) return null;
    return {
      id: tabId, type: "row",
      children: [cells[0], weight({ id, type: "column", children: cells.slice(1) })],
    };
  }

  const rows = Math.round(Math.sqrt(count));
  const base = Math.floor(count / rows);
  const extra = count % rows;
  const children = [];
  let offset = 0;
  for (let row = 0; row < rows; row++) {
    const id = nextSplit();
    if (!id) return null;
    const width = base + (row >= rows - extra ? 1 : 0);
    children.push(weight({ id, type: "row", children: cells.slice(offset, offset + width) }));
    offset += width;
  }
  return { id: tabId, type: "column", children };
}

function layoutError(reason, message, cause) {
  return Object.assign(new Error(message, { cause }), { reason });
}

function connectLayout({ hcBin, env, homeDir, timeout }) {
  const child = spawn(resolveHcBin({ hcBin, env, homeDir }), ["connect"], {
    env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
  const deadline = new AbortController();
  let sequence = 0;
  let waiting;
  let failure;
  let stderr = "";

  function fail(error) {
    failure ??= error;
    waiting?.reject(failure);
    waiting = undefined;
  }
  function connectionFailed(error) {
    fail(layoutError("hc-connect-failed", "hc connect: " + error.message, error));
  }

  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2_000);
  });
  child.on("error", connectionFailed);
  child.stdin.on("error", connectionFailed);
  child.stdout.on("error", connectionFailed);
  child.stderr.on("error", connectionFailed);
  lines.on("error", connectionFailed);
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      const detail = stderr.trim() || "exited (" + (signal ?? code) + ")";
      fail(layoutError("hc-connect-failed", "hc connect: " + detail));
      resolve();
    });
  });
  const timer = setTimeout(() => {
    const error = layoutError("timeout", "Herdr layout update timed out after " + timeout + " ms.");
    fail(error);
    deadline.abort(error);
  }, timeout);

  lines.on("line", (line) => {
    if (failure || !line.trim()) return;
    let reply;
    try {
      reply = JSON.parse(line);
    } catch (error) {
      fail(layoutError("invalid-json", "hc connect returned invalid JSON.", error));
      return;
    }
    if (!isRecord(reply) || reply.jsonrpc !== "2.0") {
      fail(layoutError("invalid-response", "hc connect returned an invalid JSON-RPC message."));
      return;
    }
    if (!waiting || reply.id !== waiting.id) return;
    if (!Object.hasOwn(reply, "result") && !Object.hasOwn(reply, "error")) {
      fail(layoutError("invalid-response", "hc connect returned a response without a result or error."));
      return;
    }
    const { resolve } = waiting;
    waiting = undefined;
    resolve(reply);
  });

  function request(method, params) {
    if (failure) return Promise.reject(failure);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      waiting = { id, resolve, reject };
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async function close() {
    clearTimeout(timer);
    lines.close();
    child.stdin.end();
    const stop = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }, 50);
    try {
      await closed;
    } finally {
      clearTimeout(stop);
    }
  }

  return { request, close, signal: deadline.signal };
}

function countPanes(node) {
  if (node.type === "block") return 1;
  return node.children.reduce((count, child) => count + countPanes(child), 0);
}

function rpcError(method, response) {
  const kind = response.error?.data?.kind;
  const message = response.error?.message || kind || "request failed";
  return layoutError("rpc-error", method + ": " + message);
}

export async function rebalanceTabLayout({
  spaceId, tabId, leadTerminalId, addTerminalId, hcBin, env = process.env, homeDir,
  maxAttempts = 6, timeout = 3_000, strict = false,
} = {}) {
  let connection;
  try {
    if (typeof spaceId !== "string" || !spaceId || typeof tabId !== "string" || !tabId) {
      throw layoutError("invalid-target", "A Space ID and Tab ID are required to rebalance.");
    }
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
        !Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
      throw layoutError("invalid-options", "Expected positive maxAttempts and timeout values.");
    }
    connection = connectLayout({ hcBin, env, homeDir, timeout });
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const reply = await connection.request("doc.get", { name: "herdr-app" });
      if (reply.error) throw rpcError("doc.get", reply);
      const { value, version } = reply.result ?? {};
      if (!Array.isArray(value?.spaces)) return { applied: false, reason: "no-layout-doc" };

      const nextDoc = structuredClone(value);
      const space = nextDoc.spaces.find((candidate) => candidate?.id === spaceId);
      const tab = Array.isArray(space?.tabs) ? space.tabs.find((candidate) => candidate?.id === tabId) : undefined;
      if (!tab) return { applied: false, reason: "tab-not-found" };
      const root = buildBalancedTabRoot(tab.root, { tabId, leadTerminalId, addTerminalId });
      if (!root) return { applied: false, reason: "unsupported-layout" };
      const panes = countPanes(root);
      // Core may reorder object keys when it serializes the document.
      if (isDeepStrictEqual(root, tab.root)) return { applied: true, changed: false, panes };

      if (!Number.isSafeInteger(version) || version < 0) {
        throw layoutError("invalid-version", "The Herdr layout document has no valid version for a conditional write.");
      }
      tab.root = root;
      const write = await connection.request("doc.set", { name: "herdr-app", value: nextDoc, version });
      if (!write.error) return { applied: true, changed: true, panes };
      if (write.error.data?.kind !== "conflict") throw rpcError("doc.set", write);
      if (attempt < maxAttempts) {
        await delay(20 + Math.floor(Math.random() * 41), undefined, { signal: connection.signal });
      }
    }
    throw layoutError("conflict", "Herdr layout kept changing during the update. Retry rebalance.");
  } catch (error) {
    const failure = connection?.signal.reason ?? error;
    if (strict) throw failure;
    return { applied: false, reason: failure.reason ?? "layout-error" };
  } finally {
    await connection?.close();
  }
}
