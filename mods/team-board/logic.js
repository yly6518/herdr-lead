import { MODEL_PROFILES } from "./pixel-avatars.js";
import { absoluteDirectory, nativeDirectory, pathPlatform } from "./config.js";

const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8(string) {
  const bytes = [];
  for (const char of string) {
    let n = char.codePointAt(0);
    if (n >= 0xd800 && n <= 0xdfff) n = 0xfffd;
    if (n < 0x80) bytes.push(n);
    else if (n < 0x800) bytes.push(0xc0 | n >> 6, 0x80 | n & 63);
    else if (n < 0x10000) bytes.push(0xe0 | n >> 12, 0x80 | n >> 6 & 63, 0x80 | n & 63);
    else bytes.push(0xf0 | n >> 18, 0x80 | n >> 12 & 63, 0x80 | n >> 6 & 63, 0x80 | n & 63);
  }
  return bytes;
}

const rotate = (x, n) => (x >>> n) | (x << (32 - n));

// FIPS 180-4 SHA-256 over the dispatcher's native canonical path, truncated to 48 bits.
export function computeTeamId(teamRoot) {
  const bytes = utf8(teamRoot);
  const buffer = new ArrayBuffer(Math.ceil((bytes.length + 9) / 64) * 64);
  const view = new DataView(buffer);
  new Uint8Array(buffer).set(bytes);
  view.setUint8(bytes.length, 0x80);
  view.setUint32(buffer.byteLength - 8, Math.floor(bytes.length / 0x20000000));
  view.setUint32(buffer.byteLength - 4, bytes.length * 8);
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < buffer.byteLength; offset += 64) {
    let [a,b,c,d,e,f,g,h] = hash;
    for (let i = 0; i < 64; i++) {
      if (i < 16) words[i] = view.getUint32(offset + 4 * i);
      else {
        const x = words[i-15], y = words[i-2];
        words[i] = words[i-16] + (rotate(x,7) ^ rotate(x,18) ^ x >>> 3) +
          words[i-7] + (rotate(y,17) ^ rotate(y,19) ^ y >>> 10);
      }
      const t1 = h + (rotate(e,6) ^ rotate(e,11) ^ rotate(e,25)) +
        ((e & f) ^ (~e & g)) + roundConstants[i] + words[i];
      const t2 = (rotate(a,2) ^ rotate(a,13) ^ rotate(a,22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    [a,b,c,d,e,f,g,h].forEach((word, i) => { hash[i] += word; });
  }
  return Array.from(hash.slice(0, 2), word => word.toString(16).padStart(8, "0")).join("").slice(0, 12);
}

const profiles = [
  ["agy", "Antigravity", "AG", "ansi6", "antigravity"],
  ["codex", "Codex", "CX", "ansi4"],
  ["claude", "Claude", "CL", "ansi3", "claude-code"],
  ["hermes", "Hermes", "HM", "ansi5", "hermes-agent"],
  ["opencode", "OpenCode", "OC", "ansi2"],
  ["cursor", "Cursor", "CU", "accent", "cursor-agent"],
  ["qodercli", "Qoder", "QD", "ansi1", "qoder"],
];
const byAlias = new Map();
for (const [key, name, badge, accent, ...aliases] of profiles) {
  const identity = Object.freeze({ key, name, badge, accent });
  for (const alias of [key, "lead-" + key, ...aliases]) byAlias.set(alias, identity);
}

function basename(value, platform) {
  if (typeof value !== "string") return "";
  // An unknown remote platform may use the command's own path syntax, never the viewer's OS.
  const nativePlatform = platform === "unknown" ? pathPlatform(value) : platform ?? globalThis.process?.platform;
  const windows = nativePlatform === "windows" || nativePlatform === "win32" ||
    (platform == null && /^(?:[a-z]:\\|\\\\)/i.test(value));
  const path = windows ? value.replace(/^[a-z]:/i, "").replace(/\\/g, "/") : value;
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

function executableKey(value, platform) {
  return basename(value, platform).toLowerCase().replace(/\.(?:exe|cmd|bat|mjs|js)$/, "");
}

function commandPath(argv, platform) {
  const index = executableKey(argv?.[0], platform) === "node" && argv[1] && !argv[1].startsWith("-") ? 1 : 0;
  return argv?.[index];
}

export function agentIdentity(t, agent, launcherKey, platform) {
  const labels = t.labels ?? {};
  const reported = [
    labels["herdr.lead_agent"], labels["herdr.worker_cli"], labels["herdr.lead_cli"], launcherKey,
    agent?.app, t.report?.app, t.status?.app,
  ];
  const foreground = commandPath(t.foreground?.argv, platform) || t.foreground?.name;
  const launch = commandPath(t.argv, platform);
  const names = [...reported, agent?.program?.key, t.program?.key, foreground, launch];
  for (const name of names) {
    const identity = byAlias.get(executableKey(name, platform));
    if (identity) return identity;
  }
  const reportedName = reported.map(value => basename(value, platform)).find(Boolean);
  const name = reportedName || basename(foreground, platform) || agent?.program?.name || t.program?.name ||
    basename(launch, platform) || t.name || "Unknown";
  return { key: "unknown", name, badge: name.slice(0, 2).toUpperCase(), accent: "muted" };
}

const familyPatterns = [
  ["gemini", /^gemini/i], ["gpt", /^(?:gpt|o[134]|chatgpt)/i],
  ["claude", /^(?:claude|opus|sonnet|haiku)/i], ["deepseek", /^(?:deepseek|(?:r1|v3)(?:$|[-.:]))/i],
  ["qwen", /^(?:qwen|qwq|tongyi)/i], ["grok", /^(?:grok|xai)/i],
  ["glm", /^(?:glm|chatglm|zhipu)/i], ["kimi", /^(?:kimi|moonshot)/i],
  ["minimax", /^(?:minimax|abab)/i],
];
const cliDefaults = { agy: "gemini", codex: "gpt", claude: "claude", qodercli: "qwen" };

// The installed Mod runs without the Node launcher. Keep the CLI value arities in sync
// with explicitModel / workerWriteCapability, including values that look like options.
const optionSet = names => new Set(names.split(/\s+/));
const valueOptions = {
  codex: optionSet(`-c --config -m --model -i --image -C --cd -a --ask-for-approval --add-dir --enable --disable
    --remote --remote-auth-token-env --local-provider -p --profile -s --sandbox -o --output-last-message
    --output-schema --color --thread-source --cyber-access-program`),
  agy: optionSet(`--i --p --r --add-dir --agent --conversation --effort --input-format --json-schema
    --log-file --mode --model --output-format --print --print-timeout --project --prompt --prompt-interactive
    --resume --settings`),
  claude: optionSet(`-n --add-dir --agent --agents --allowedTools --allowed-tools --append-system-prompt
    --append-system-prompt-file --autocompact --betas --debug-file --disallowedTools --disallowed-tools
    --effort --environment --fallback-model --file --input-format --json-schema --max-budget-usd --mcp-config
    --model --name --output-format --permission-mode --permission-prompts --plugin-dir --plugin-url
    --remote-control-session-name-prefix --session-id --setting-sources --settings --system-prompt
    --system-prompt-file --system-prompt-snapshot --tools`),
};
const modelValueOptions = optionSet(`-m --model -i --interactive -p --prompt -c --config --cwd -C --add-dir
  --target -s --sandbox --permission-mode --effort`);

function* cliArguments(cli, args, forModel = false) {
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === "--") break;
    if (!raw.startsWith("-") || raw === "-") {
      yield {operand:raw};
      continue;
    }
    const token = cli === "agy" && !raw.startsWith("--") && !(forModel && raw === "-m") ? "-" + raw : raw;
    const name = token.startsWith("--") ? token.split("=", 1)[0] : token.slice(0, 2);
    const separate = (Object.hasOwn(valueOptions, cli) && valueOptions[cli].has(token)) || (forModel && modelValueOptions.has(raw));
    const value = separate ? args[++i] : token.slice(name.length).replace(/^=/, "");
    yield {token, name, value, next:args[i + 1]};
  }
}

function argumentModel(argv, platform) {
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === "string")) return null;
  const index = executableKey(argv[0], platform) === "node" ? 1 : 0;
  let cli = executableKey(argv[index], platform);
  let start = index + 1;
  if (cli === "herdr-lead") {
    cli = executableKey(argv[start], platform);
    const delimiter = argv.indexOf("--", start + 1);
    start = delimiter < 0 ? start + 1 : delimiter + 1;
  }
  let model = null;
  for (const {token, value} of cliArguments(cli, argv.slice(start), true)) {
    if ((token === "-m" || token === "--model") && value?.trim() && !value.startsWith("-")) model = value.trim();
    if (token?.startsWith("--model=") && value.trim()) model = value.trim();
  }
  return model;
}

function titleModel(title) {
  if (typeof title !== "string") return null;
  return title.match(/\b(?:gemini\s+\d+(?:\.\d+)*(?:\s+(?:carbon|pro|flash|ultra))?|(?:gemini|gpt|chatgpt|o[134]|claude|opus|sonnet|haiku|deepseek|qwen|qwq|tongyi|grok|xai|chatglm|glm|zhipu|kimi|moonshot|(?:minimax\/)?(?:minimax|abab)|r1|v3)[\w.:-]*)\b/i)?.[0];
}

// Current launchers label the final effective model; argv is a compatibility source.
export function modelIdentity(t, agent, cliIdentity, platform) {
  const labels = t.labels ?? {};
  const labeled = [labels["herdr.worker_model"], labels["herdr.lead_model"]]
    .find(value => typeof value === "string" && value.trim());
  const model = labeled?.trim() ?? argumentModel(t.foreground?.argv, platform) ?? argumentModel(t.argv, platform) ??
    [agent?.model, t.report?.model, t.status?.model, titleModel(t.title || agent?.title)]
      .find(value => typeof value === "string" && value.trim())?.trim() ?? null;
  const id = model?.split("/").pop();
  const identity = cliIdentity ?? agentIdentity(t, agent, undefined, platform);
  const family = id ? familyPatterns.find(([, pattern]) => pattern.test(id))?.[0] : cliDefaults[identity.key];
  const key = family || "default";
  return { key, name: MODEL_PROFILES[key].name, model };
}

function expression(state) {
  if (state === "working" || state === "spawning") return "working";
  if (state === "blocked" || state === "error") return "blocked";
  return state === "done" ? "done" : "idle";
}

export function avatarPath(key, state) {
  const family = Object.hasOwn(MODEL_PROFILES, key) ? key : "default";
  return `mods/team-board/avatars/${family}-${expression(state)}.svg`;
}

function inSpace(t, space) {
  if (!space?.id || !t.address || t.state === "finished") return false;
  const prefix = space.machine ? space.machine + "/" : "";
  const owner = t.address.slice(0, t.address.lastIndexOf("/") + 1);
  const label = t.labels?.["herdr.space"];
  return owner === prefix && (label === space.id || prefix + label === space.id);
}

function legacyLaunch(t, platform) {
  for (const argv of [t.foreground?.argv, t.argv]) {
    if (!Array.isArray(argv)) continue;
    const index = executableKey(argv[0], platform) === "node" ? 1 : 0;
    if (executableKey(argv[index], platform) === "herdr-lead") {
      const key = executableKey(argv[index + 1], platform);
      if (key && byAlias.get(key)?.key === key) {
        const args = argv.slice(index + 2);
        const end = args.indexOf("--");
        const options = end < 0 ? args : args.slice(0, end);
        const targetFlag = options.indexOf("--target");
        return { key, target: targetFlag < 0 ? null : options[targetFlag + 1] };
      }
    }
  }
  return null;
}

const reportedStates = new Set(["working", "blocked", "error", "done", "idle", "spawning"]);

export const DONE_HOLD_MS = 180_000;

export class CompletionTracker {
  #entries = new Map();

  constructor({ holdMs = DONE_HOLD_MS } = {}) {
    this.holdMs = holdMs;
  }

  prune(liveAddresses) {
    const live = new Set(liveAddresses);
    for (const address of this.#entries.keys()) {
      if (!live.has(address)) this.#entries.delete(address);
    }
  }

  acknowledge(address, turn) {
    const entry = this.#entries.get(address) ?? {};
    entry.doneUntil = null;
    entry.settledTurn = Number.isSafeInteger(turn) ? turn : "no-turn";
    entry.acknowledgedByClick = true;
    this.#entries.set(address, entry);
  }

  observe(address, { baseState, coreState, nativeDone, turn }, now) {
    const previous = this.#entries.get(address);
    const advanced = turn != null && previous?.lastTurn != null && turn > previous.lastTurn;
    const entry = { ...previous, lastBase: baseState, lastTurn: turn };
    this.#entries.set(address, entry);
    const active = baseState !== "idle" && baseState !== "done";
    if (active || advanced) {
      entry.settledTurn = null;
      entry.acknowledgedByClick = false;
    }
    if (active) {
      entry.doneUntil = null;
      return { state: baseState, expiresAt: null };
    }

    const turnKey = turn ?? "no-turn";
    const settled = entry.settledTurn === turnKey;
    const idle = { state: "idle", expiresAt: null };
    if (baseState === "done" && nativeDone) {
      if (settled && entry.acknowledgedByClick) return idle;
      // Keep the fallback deadline for when the host reports idle again.
      if (advanced || entry.doneUntil == null) entry.doneUntil = now + this.holdMs;
      return { state: "done", expiresAt: null };
    }
    if (settled) {
      entry.doneUntil = null;
      return idle;
    }

    const completed = previous?.lastBase === "working" || (!previous && coreState === "done") ||
      (baseState === "done" && previous?.lastBase !== "done");
    if (advanced || (completed && entry.doneUntil == null)) entry.doneUntil = now + this.holdMs;
    if (entry.doneUntil == null) return idle;
    if (now < entry.doneUntil) return { state: "done", expiresAt: entry.doneUntil };

    entry.doneUntil = null;
    entry.settledTurn = turnKey;
    return idle;
  }
}

function terminalStates(t, agent) {
  const coreState = [t.status?.state, t.status, t.report?.state].find(value => reportedStates.has(value));
  const baseState = t.state === "error" ? "error" :
    [agent?.status, coreState, t.state].find(value => reportedStates.has(value)) ?? "spawning";
  return { baseState, coreState, nativeDone: agent?.status === "done", turn: Number.isSafeInteger(t.turn) ? t.turn : null };
}

function terminalNode(t, agent, { pane, tabSize, launcherKey, platform, state, turn }) {
  const identity = agentIdentity(t, agent, launcherKey, platform);
  const character = modelIdentity(t, agent, identity, platform);
  return {
    address: t.address, pane: pane?.pane ?? null, tab: pane?.tab ?? t.labels["herdr.tab"] ?? null,
    placement: pane ? (tabSize > 1 ? "pane" : "tab") : "peek",
    state, turn, expression: expression(state), identity, modelIdentity: character,
    model: character.model, avatar: avatarPath(character.key, state),
  };
}

const defaultDuties = {
  pm: { slots: 1, tier: "review", fallback: ["reviewer"], when: "需求拆解与调研" },
  coder: { slots: 2, tier: "default", fallback: [], when: "开发、测试与返修" },
  reviewer: { slots: 1, tier: "review", fallback: ["pm"], when: "独立只读审查" },
};

function positive(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function tierRole(tier, config) {
  return config?.tiers?.[tier]?.role ?? (tier === "review" ? "review" : "write");
}

function directoryKey(path, physicalPaths) {
  const absolute = absoluteDirectory(path);
  const resolved = physicalPaths ? physicalPaths.get(absolute) : absolute;
  if (!resolved) return null;
  return resolved.startsWith("/") ? resolved : resolved.toLowerCase();
}

function sameTeam(tag, teamId, cwd, root) {
  if (tag) return tag === teamId;
  if (!cwd || !root) return false;
  const separator = root.startsWith("/") ? "/" : "\\";
  return cwd === root || cwd.startsWith(root.endsWith(separator) ? root : root + separator);
}

function activeDirectory(space, panes) {
  const active = space?.tabs?.find(tab => tab.active) ?? space?.tabs?.[0];
  const visible = active ? panes.filter(p => p.tab === active.id && p.cwd) : [];
  return nativeDirectory(visible.find(p => p.focused)?.cwd || visible[0]?.cwd || space?.folder);
}

const shells = new Set(["sh", "bash", "dash", "zsh", "fish", "ksh", "csh", "tcsh", "nu", "cmd", "powershell", "pwsh"]);

function terminalIsShell(t, platform) {
  const foreground = t.foreground?.argv?.[0] || t.foreground?.name || t.argv?.[0];
  return t.program?.shell === true || shells.has(executableKey(foreground, platform).replace(/^-/, ""));
}

// Mirror the dispatcher's positive launch-evidence rules. A model, a prompt or an
// unfamiliar permission option cannot establish that a Worker can accept edits.
const neutralWriteOptions = {
  codex: optionSet("-m --model -a --ask-for-approval -i --image --add-dir --search --no-daemon"),
  agy: optionSet("--model --effort --add-dir --i --p --print --prompt --prompt-interactive"),
  claude: optionSet("--model --effort --add-dir --append-system-prompt --system-prompt -n --name"),
};
const codexNonExec = optionSet(`agents app app-server apply a archive cloud completion debug delete doctor exec-server
  features fork help login logout mcp migrate-nfs-db migrate-rollouts plugin queue remote-control resume review
  sandbox unarchive update`);
const codexBypass = optionSet("--approve-for-me --dangerously-bypass-approvals-and-sandbox --yolo");
const writableSandbox = optionSet("workspace-write danger-full-access");
const safeDisallowedTools = optionSet("Agent Task Workflow");
const goTrue = optionSet("1 t T TRUE true True");
const goFalse = optionSet("0 f F FALSE false False");

// true = evidence, false = disqualifying/unknown, null = unrelated config.
function codexConfigEvidence(assignment = "") {
  const equals = assignment.indexOf("=");
  if (equals < 1) return false;
  const root = /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*(\.|$)/.exec(assignment.slice(0, equals).trim());
  if (!root) return false;
  const name = root[1] ?? root[2] ?? root[3];
  if (name === "sandbox_mode" && !root[4]) {
    const mode = assignment.slice(equals + 1).trim().replace(/^(["'])(.*?)\1$/, "$2");
    return writableSandbox.has(mode);
  }
  if (name.startsWith("sandbox") || ["permissions", "default_permissions", "profile", "profiles"].includes(name)) return false;
  return null;
}

function hasVerifiedWriteCapability(t, platform) {
  const labels = t.labels;
  if (labels["herdr.worker_role"] !== "write") return false;
  const labeled = labels["herdr.worker_can_write"] === "true";
  if (Object.hasOwn(labels, "herdr.worker_can_write") && !labeled) return false;
  if (t.argv === undefined) return labeled;
  if (!Array.isArray(t.argv) || !t.argv.every(arg => typeof arg === "string")) return false;
  const cli = basename(t.argv[0], platform).toLowerCase().replace(/\.(exe|cmd)$/, "");
  if (!Object.hasOwn(neutralWriteOptions, cli)) return false;
  let writable = false;
  let agySkip = false;
  for (const {operand, name, token, value, next} of cliArguments(cli, t.argv.slice(1))) {
    if (operand !== undefined) {
      if (cli === "agy" || (cli === "codex" && codexNonExec.has(operand))) return false;
    } else if (neutralWriteOptions[cli].has(name)) {
      continue;
    } else if (cli === "codex" && (name === "-s" || name === "--sandbox")) {
      if (!writableSandbox.has(value)) return false;
      writable = true;
    } else if (cli === "codex" && (name === "-c" || name === "--config")) {
      const evidence = codexConfigEvidence(value);
      if (evidence === false) return false;
      writable ||= evidence === true;
    } else if (cli === "codex" && codexBypass.has(token)) {
      writable = true;
    } else if (cli === "claude" && name === "--permission-mode") {
      if (!["acceptEdits", "auto", "bypassPermissions"].includes(value)) return false;
      writable = true;
    } else if (cli === "claude" && (name === "--disallowedTools" || name === "--disallowed-tools")) {
      if (!value || (next !== undefined && (!next.startsWith("-") || next === "-"))) return false;
      if (!value.split(",").every(tool => safeDisallowedTools.has(tool.trim()))) return false;
    } else if (cli === "claude" && token === "--disable-slash-commands") {
      continue;
    } else if (cli === "claude" && token === "--dangerously-skip-permissions") {
      writable = true;
    } else if (cli === "agy" && name === "--mode") {
      if (value !== "accept-edits" && value !== "auto") return false;
      writable = true;
    } else if (cli === "agy" && name === "--dangerously-skip-permissions") {
      agySkip = token === name || goTrue.has(value);
      if (!agySkip && !goFalse.has(value)) return false;
    } else {
      return false;
    }
  }
  return writable || agySkip;
}

function dutyRoster(team, workersConfig, workers, target) {
  const duties = team?.duties ?? defaultDuties;
  const configured = new Set([...Object.keys(defaultDuties).filter(name => Object.hasOwn(duties, name)),
    ...Object.keys(duties)]);
  const names = new Set([...configured, ...workers.map(w => w.duty).filter(Boolean)]);
  return Array.from(names, name => {
    const spec = configured.has(name) ? duties[name] ?? {} : {};
    const capacity = positive(spec.slots, configured.has(name) ? 1 : 0);
    const occupants = workers.filter(w => w.duty === name);
    const tier = spec.tier ?? workersConfig?.defaultTier ?? "default";
    const role = tierRole(tier, workersConfig);
    const fallback = Array.isArray(spec.fallback) ? spec.fallback.filter(other => other !== name) : [];
    const candidates = fallback.flatMap(other => workers
      .filter(w => w.duty === other && w.labeledRole === role && !w.shell && (w.state === "idle" || w.state === "done") &&
        (role !== "write" || w.canWrite) && w.cwd && w.cwd === target)
      .map(({ address, duty }) => ({ address, duty })));
    const visible = Math.max(occupants.length, Math.min(capacity, 8));
    const hiddenStandby = Math.max(0, capacity - visible);
    const slots = Array.from({ length: visible }, (_, i) => ({
      label: `${name.toUpperCase()} #${i + 1}`,
      ...(occupants[i] ?? { state: "standby", tier, role, candidates }),
    }));
    return { name, capacity, occupied: occupants.length, slots, hiddenStandby, fallback, when: spec.when };
  });
}

function pipeline(lead, workers, counts) {
  if (!lead && !workers.length) return "OFFLINE";
  if (counts.blocked) return "BLOCKED";
  const working = workers.filter(w => w.state === "working");
  if (working.some(w => w.duty === "reviewer" || w.role === "review")) return "REVIEWING";
  if (lead?.state === "working" || working.some(w => w.duty === "coder" || w.role === "write")) return "EXECUTING";
  return counts.done ? "READY" : "STANDBY";
}

export function projectContext({ space, terminals = [], panes = [], platform: windowPlatform }) {
  const live = terminals.filter(t => inSpace(t, space));
  const activeCwd = activeDirectory(space, panes);
  const platform = space?.machine
    ? pathPlatform(activeCwd) ?? pathPlatform(space.folder) ?? live.map(t => pathPlatform(t.cwd)).find(Boolean) ?? "unknown"
    : windowPlatform;
  const leadTerminal = live.find(t => t.labels["herdr.role"] === "lead") ?? live.find(t => legacyLaunch(t, platform));
  const launch = leadTerminal && legacyLaunch(leadTerminal, platform);
  const leadTarget = leadTerminal && (leadTerminal.labels["herdr.lead_target"] || launch?.target || leadTerminal.cwd);
  const targetCwd = nativeDirectory(leadTarget) || activeCwd;
  const workerCwds = live.filter(t => t.labels["herdr.worker_duty"] || t.labels["herdr.worker_tier"]).map(t => t.cwd);
  return {live, leadTerminal, launch, activeCwd, targetCwd, workerCwds, platform};
}

export function buildTeamBoardModel(input, context = projectContext(input)) {
  const {space, terminals = [], agents = [], panes = [], teamConfig, workersConfig, completionTracker, now = Date.now()} = input;
  completionTracker?.prune(terminals.filter(t => t.address && t.state !== "finished").map(t => t.address));
  const {live, leadTerminal, launch, activeCwd, targetCwd, platform} = context;
  const agentByAddress = new Map(agents.map(a => [a.address, a]));
  const paneByAddress = new Map(panes.map(p => [p.terminal, p]));
  const tabSizes = new Map();
  for (const p of panes) tabSizes.set(p.tab, (tabSizes.get(p.tab) ?? 0) + 1);
  for (const tab of space?.tabs ?? []) {
    if (tab.panes != null) tabSizes.set(tab.id, tab.panes);
  }
  let nextDoneExpiry = null;
  const node = t => {
    const agent = agentByAddress.get(t.address);
    const pane = paneByAddress.get(t.address);
    const states = terminalStates(t, agent);
    const completion = completionTracker?.observe(t.address, states, now);
    if (completion?.expiresAt != null) {
      nextDoneExpiry = Math.min(nextDoneExpiry ?? Infinity, completion.expiresAt);
    }
    return terminalNode(t, agent, {
      pane, tabSize: tabSizes.get(pane?.tab), launcherKey: t === leadTerminal && launch?.key, platform,
      state: completion?.state ?? states.baseState, turn: states.turn,
    });
  };
  const lead = leadTerminal ? {
    ...node(leadTerminal),
    target: targetCwd,
  } : null;
  const teamRoot = nativeDirectory(teamConfig?.teamRoot) || targetCwd;
  const teamId = teamRoot && computeTeamId(teamRoot);
  const target = directoryKey(targetCwd || teamRoot, teamConfig?.physicalPaths);
  const root = directoryKey(teamRoot);
  const workers = [], otherTeamWorkers = [];
  for (const t of live) {
    if (t === leadTerminal || !Object.hasOwn(t.labels, "herdr.worker_tier")) continue;
    const labels = t.labels;
    const duty = labels["herdr.worker_duty"] ?? null;
    const tier = labels["herdr.worker_tier"] || (teamConfig?.duties ?? defaultDuties)[duty]?.tier ||
      workersConfig?.defaultTier || "default";
    const cwd = directoryKey(t.cwd, teamConfig?.physicalPaths);
    const group = sameTeam(labels["herdr.team_id"], teamId, cwd, root) ? workers : otherTeamWorkers;
    const labeledRole = labels["herdr.worker_role"];
    group.push({
      ...node(t), duty, tier, cwd, shell: terminalIsShell(t, platform),
      canWrite: hasVerifiedWriteCapability(t, platform),
      labeledRole, role: labeledRole ?? tierRole(tier, workersConfig),
      effort: labels["herdr.worker_effort"] ?? null,
    });
  }
  const counts = { idle: 0, working: 0, blocked: 0, done: 0 };
  if (lead) counts[lead.expression]++;
  for (const w of workers) counts[w.expression]++;
  return {
    space, lead, activeCwd, targetCwd, teamRoot, teamId, counts, otherTeamWorkers, nextDoneExpiry,
    stage: pipeline(lead, workers, counts),
    liveWorkers: workers.length + otherTeamWorkers.length, maxWorkers: positive(teamConfig?.maxWorkers, 4),
    duties: dutyRoster(teamConfig, workersConfig, workers, target), adhocWorkers: workers.filter(w => !w.duty),
  };
}

export function focusTerminal(node, run) {
  if (!node.pane) return run("terminal.peek", { terminal: node.address });
  if (node.tab) run("tab.select", { id: node.tab });
  run("pane.focus", { pane: node.pane });
}
