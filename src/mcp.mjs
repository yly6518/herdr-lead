import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  expandHome, isRecord, loadSkillsConfig, loadTeamConfig, loadWorkersConfig, readJson, WORKER_PLACEMENTS, WORKER_ROLES,
} from "./config.mjs";
import { isCommandInstalled } from "./launcher.mjs";
import { rebalanceTabLayout } from "./layout.mjs";
import {
  getLeadContext, interruptWorker, listTeamTerminals, readWorker, resolveHcBin,
  resolveWorkerSpawnSpec, sendToWorker, spawnTeamWorker, summarizeTeam, waitWorkers,
} from "./worker.mjs";

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const text = { type: "string" };
const id = { type: "string", minLength: 1 };
const flag = { type: "boolean" };
const count = { type: "integer", minimum: 0 };

function tool(name, description, properties = {}, required = []) {
  return {
    name, description,
    inputSchema: {
      type: "object", properties: { lead_terminal: id, ...properties },
      required, additionalProperties: false,
    },
  };
}

const tools = [
  tool("herdr_get_lead_context", "Resolve the Lead's terminal, Space, Tab and target directory."),
  tool("herdr_list_workers", "List Worker tiers, terminals, team quotas and idle candidates in the Lead's Space.", {
    tier: id, role: { ...id, enum: WORKER_ROLES }, duty: id, cwd: id, all: flag,
  }),
  tool("herdr_spawn_worker", "Start a child Worker in the Lead's Space.", {
    tier: id, duty: id, model: id, effort: id, place: { ...id, enum: WORKER_PLACEMENTS }, cwd: id, task: text,
    skill: id,
  }),
  tool("herdr_wait_workers", "Wait for a Worker or for the Lead's children to change state.", {
    terminal: id, children: { ...id, enum: ["any", "all"] }, timeout: count,
  }),
  tool("herdr_read_worker", "Read a terminal's output and status within the Lead's Space.", {
    terminal: id, lines: count,
  }, ["terminal"]),
  tool("herdr_send_worker", "Send a task to an idle or done Worker in the Lead's Space.", {
    terminal: id, task: text, require_write: flag, skill: id, cwd: id,
  }, ["terminal", "task"]),
  tool("herdr_interrupt_worker", "Interrupt a Worker within the Lead's Space.", {
    terminal: id,
  }, ["terminal"]),
];

function validateArguments(args, { properties, required }) {
  if (!isRecord(args)) throw new Error("Tool arguments must be an object.");
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new Error("Missing tool argument " + key + ".");
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw new Error("Unknown tool argument " + key + ".");
    const schema = properties[key];
    if (schema.enum && !schema.enum.includes(value)) {
      throw new Error(key + " must be one of " + schema.enum.join(", ") + ".");
    }
    if (schema.type === "integer") {
      if (!Number.isSafeInteger(value) || value < schema.minimum) {
        throw new Error(key + " must be a nonnegative integer.");
      }
    } else if (typeof value !== schema.type || (
      schema.minLength && value.trim().length < schema.minLength
    )) {
      throw new Error(key + " must be a valid " + schema.type + ".");
    }
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolResult(value, isError = false) {
  return {
    content: [{ type: "text", text: isError ? String(value) : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

function createTools({ repoRoot, homeDir, env, hcBin }) {
  const options = { homeDir, env, hcBin: resolveHcBin({ hcBin, env, homeDir }), localOnly: true };
  let implicitAnchor;
  async function context(terminalId) {
    if (env.HC_TERMINAL_ID) return getLeadContext(terminalId, options);
    if (!implicitAnchor) {
      const attempt = getLeadContext(terminalId, options);
      implicitAnchor = attempt;
      try {
        return await attempt;
      } catch (error) {
        implicitAnchor = undefined;
        throw error;
      }
    }
    const anchor = await implicitAnchor;
    return getLeadContext(terminalId, {
      ...options, env: { ...env, HC_TERMINAL_ID: anchor.terminalId },
      expectedSpaceId: anchor.spaceId,
    });
  }

  return async function call(name, args) {
    const definition = tools.find((entry) => entry.name === name);
    if (!definition) throw new Error("Unknown tool " + JSON.stringify(name) + ".");
    validateArguments(args, definition.inputSchema);
    const lead = await context(args.lead_terminal);
    const opts = {
      ...options,
      env: { ...env, HC_TERMINAL_ID: lead.terminalId },
      expectedSpaceId: lead.spaceId,
    };

    switch (name) {
      case "herdr_get_lead_context":
        return {
          lead_terminal: lead.terminalId, space_id: lead.spaceId,
          tab_id: lead.tabId ?? null, target_dir: lead.targetDir ?? null,
        };
      case "herdr_list_workers": {
        const config = loadWorkersConfig({ repoRoot, homeDir });
        const team = loadTeamConfig({ repoRoot, workersConfig: config, homeDir, cwd: args.cwd, targetDir: lead.targetDir });
        let skillMetadata;
        try {
          const { exists, skills } = loadSkillsConfig({ homeDir });
          if (exists) skillMetadata = { skills };
        } catch (error) {
          skillMetadata = { skills_error: error.message };
        }
        const tiers = Object.fromEntries(Object.entries(config.tiers)
          .filter(([key, { role }]) => (
            (args.tier === undefined || key === args.tier) &&
            (args.role === undefined || role === args.role)
          ))
          .map(([key, { role, cmd, model, effort, when }]) => [
            key,
            { role, cmd, model: model ?? null, effort: effort ?? null, installed: isCommandInstalled(cmd, env.PATH), when },
          ]));
        const terminals = await listTeamTerminals(lead.spaceId, opts);
        const targetCwd = resolve(expandHome(args.cwd ?? lead.targetDir ?? process.cwd(), homeDir));
        const workers = terminals.filter(({ labels, state }) => labels["herdr.worker_tier"] &&
          (args.all || state !== "finished") &&
          (args.tier === undefined || args.tier === labels["herdr.worker_tier"]) &&
          (args.role === undefined || args.role === labels["herdr.worker_role"]) &&
          (args.duty === undefined || args.duty === labels["herdr.worker_duty"]));
        return {
          defaultTier: config.defaultTier, defaultPlacement: config.defaultPlacement, tiers, workers,
          team: summarizeTeam(team, config, terminals, targetCwd),
          ...skillMetadata,
        };
      }
      case "herdr_spawn_worker": {
        const config = loadWorkersConfig({ repoRoot, homeDir });
        const team = loadTeamConfig({ repoRoot, workersConfig: config, homeDir, cwd: args.cwd, targetDir: lead.targetDir });
        const place = args.place ?? config.defaultPlacement;
        const spec = resolveWorkerSpawnSpec({
          ...opts, config, teamConfig: team, duty: args.duty, tier: args.tier, model: args.model, effort: args.effort, place,
          cwd: args.cwd, task: args.task, skill: args.skill, spaceId: lead.spaceId,
          tabId: place === "pane" ? lead.tabId : undefined,
          parentTerminalId: lead.terminalId, json: true,
        });
        const started = await spawnTeamWorker(spec, team, { ...opts, capture: true });
        if (typeof started.address !== "string" || !started.address || started.address.includes("/")) {
          throw new Error("Expected a local terminal address from hc run.");
        }
        if (place === "pane") {
          await rebalanceTabLayout({
            spaceId: lead.spaceId, tabId: lead.tabId,
            leadTerminalId: lead.terminalId, addTerminalId: started.address,
            hcBin: opts.hcBin, env: opts.env, homeDir,
          });
        }
        return {
          address: started.address, cwd: spec.cwd, tier: spec.tier, role: spec.role,
          place: spec.place, labels: spec.labels,
          ...(spec.duty === undefined ? {} : { duty: spec.duty }), team_id: team.teamId,
          ...(args.skill === undefined ? {} : { subagent_lockout: spec.subagent_lockout }),
          ...(started.first_message ? { first_message: started.first_message } : {}),
        };
      }
      case "herdr_wait_workers":
        return waitWorkers({
          ...opts, terminalId: args.terminal, children: args.children, timeout: args.timeout,
          leadTerminalId: lead.terminalId,
        });
      case "herdr_read_worker":
        return readWorker(args.terminal, { ...opts, lines: args.lines });
      case "herdr_send_worker":
        return sendToWorker(args.terminal, args.task, {
          ...opts, requireWrite: args.require_write, skill: args.skill,
          expectedCwd: args.cwd ?? (args.skill !== undefined ? lead.targetDir || undefined : undefined),
        });
      case "herdr_interrupt_worker":
        return interruptWorker(args.terminal, opts);
      default:
        throw new Error("Unknown tool " + JSON.stringify(name) + ".");
    }
  };
}

export async function runMcpServer({
  repoRoot, homeDir = homedir(), env = process.env, input = process.stdin, output = process.stdout, hcBin,
  allowNonLead = false,
}) {
  const { version } = readJson(join(repoRoot, "package.json"));
  const callTool = allowNonLead || env.HERDR_ROLE === "lead"
    ? createTools({ repoRoot, homeDir, env, hcBin })
    : undefined;

  async function dispatch(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, "Parse error");
    }
    if (!isRecord(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return rpcError(null, -32600, "Invalid Request");
    }
    if (!Object.hasOwn(request, "id")) return undefined;
    const { id, method, params } = request;
    if (typeof id !== "string" && !Number.isSafeInteger(id)) {
      return rpcError(null, -32600, "Invalid Request ID");
    }

    let result;
    switch (method) {
      case "initialize":
        result = {
          protocolVersion: typeof params?.protocolVersion === "string" && params.protocolVersion
            ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "herdr-lead", version },
        };
        break;
      case "notifications/initialized":
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: callTool ? tools : [] };
        break;
      case "tools/call":
        if (!callTool) {
          result = toolResult("Herdr tools require HERDR_ROLE=lead or an explicit --allow-non-lead flag.", true);
          break;
        }
        try {
          const args = params?.arguments;
          result = toolResult(await callTool(params?.name, args === undefined ? {} : args));
        } catch (error) {
          result = toolResult(error.message, true);
        }
        break;
      default:
        return rpcError(id, -32601, "Method not found");
    }
    return { jsonrpc: "2.0", id, result };
  }

  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const pending = new Set();
  for await (const line of lines) {
    if (!line.trim()) continue;
    const request = dispatch(line).then((response) => {
      if (response) output.write(JSON.stringify(response) + "\n");
    });
    pending.add(request);
    request.then(() => pending.delete(request), () => pending.delete(request));
  }
  await Promise.all(pending);
}
