import { View, div } from "gpui-kit";
import { Avatar, AvatarFallback, AvatarImage, h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, exec, home, panes, readTextFile, run, spaces, terminals,
  theme, watchFolder, window } from "herdr";
import { buildTeamBoardModel, CompletionTracker, focusTerminal, projectContext } from "./logic.js";
import { ConfigFile, ProjectConfig, resolveProjectRoot } from "./config.js";

const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const stages = [
  ["STANDBY", "IDLE", "idle"], ["EXECUTING", "WORK", "working"],
  ["REVIEWING", "REVIEW", "accent"], ["READY", "DONE", "done"],
];
const statusNames = { idle: "Idle", working: "Work", blocked: "Block", done: "Done" };
const portraitSize = 68;

function stateTone(token, t) {
  return token === "done" ? (t.ansi2 || t.done || "#22c55e") : t[token];
}

function line(value, size, color) {
  return div().min_w(0).truncate().text_size(size).text_color(color).child(value);
}

function pill(value, color, t, background = t.raised) {
  return line(value, 10, color).font_semibold().px(5).py(1).rounded(4).bg(background);
}

function countPill(state, count, t) {
  const label = statusNames[state] + " " + count;
  if (state !== "done") return pill(label, stateTone(state, t), t);
  if (count === 0) return pill(label, t.muted, t);
  const { background, textColor } = donePillColors(t, t.chrome);
  return pill(label, textColor, t, background);
}

function header(model, t) {
  const blocked = model.stage === "BLOCKED";
  const token = stages.find(s => s[0] === model.stage)?.[2];
  const tone = blocked ? t.blocked : stateTone(token, t) ?? t.dim;
  const color = token === "done" ? doneHeaderTextColor(tone, t) : tone;
  return v_flex().flex_none().p(9).gap(5).bg(t.chrome).border_b(1).border_color(t.border)
    .child(h_flex().items_center().gap(5)
      .child(line(model.space?.name || "No active space", 15, t.foreground).font_bold().flex_1())
      .child(pill(`${model.liveWorkers} / ${model.maxWorkers}`, t.foreground, t)))
    .child(line(model.stage, 10, color).font_bold())
    .child(h_flex().gap(3).children(stages.map(([stage, label, token]) => {
      const active = model.stage === stage;
      const tone = stateTone(token, t);
      const textColor = active ? tone : t.muted;
      return v_flex().flex_1().min_w(0).gap(2)
        .child(div().h(2).rounded(1).bg(blocked ? t.blocked : active ? tone : t.border))
        .child(line(label, 9, token === "done" ? doneHeaderTextColor(textColor, t) : textColor).font_semibold());
    })))
    .child(h_flex().gap(3).flex_wrap().children(Object.entries(model.counts)
      .map(([state, count]) => countPill(state, count, t))));
}

function portrait(node, available, t) {
  const identity = node?.identity;
  const frame = Avatar.new().w(portraitSize).h(portraitSize).flex_none().rounded(8).overflow_hidden()
    .border(2).border_color(node && node.expression !== "idle" ? stateTone(node.expression, t) : t.border)
    .fallback(AvatarFallback.new().size_full().flex().items_center().justify_center()
      .bg(t.raised).text_color(t[identity?.accent] ?? t.muted).font_bold()
      .text_size(22).child(identity?.badge ?? "LD"));
  if (node?.avatar && available?.has(node.avatar)) frame.image(AvatarImage.new(node.avatar).size_full());
  return frame;
}

function parseHexColor(value) {
  if (typeof value !== "string" || !/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return null;
  const hex = value.length === 4 ? value.slice(1).replace(/./g, digit => digit + digit) : value.slice(1);
  const [red, green, blue, alpha = 1] = hex.match(/../g).map(pair => Number.parseInt(pair, 16) / 255);
  return { rgb: [red, green, blue], alpha };
}

function compositeColor({ rgb, alpha }, background) {
  return rgb.map((channel, index) => channel * alpha + background[index] * (1 - alpha));
}

function relativeLuminance(rgb) {
  const [red, green, blue] = rgb.map(channel =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function surfaceRgb(surface, t) {
  const canvas = parseHexColor(t.canvas) ?? parseHexColor(t.background);
  const backdrop = canvas?.rgb ?? [0, 0, 0];
  return surface ? compositeColor(surface, backdrop) : backdrop;
}

function textContrast(color, fill, fillLuminance) {
  const luminance = relativeLuminance(compositeColor(color, fill));
  return (Math.max(luminance, fillLuminance) + 0.05) / (Math.min(luminance, fillLuminance) + 0.05);
}

function bestTextColor(fill, candidates) {
  const fillLuminance = relativeLuminance(fill);
  let best = candidates[0], bestContrast = 0;
  for (const candidate of candidates) {
    const color = parseHexColor(candidate);
    if (!color) continue;
    const contrast = textContrast(color, fill, fillLuminance);
    if (contrast > bestContrast) {
      best = candidate;
      bestContrast = contrast;
    }
  }
  return best;
}

function doneHeaderTextColor(tone, t) {
  const color = parseHexColor(tone);
  const chrome = parseHexColor(t.chrome);
  if (!color || !chrome) return tone;
  const fill = surfaceRgb(chrome, t);
  return textContrast(color, fill, relativeLuminance(fill)) < 4.5
    ? bestTextColor(fill, [t.foreground, "#000000", "#ffffff"])
    : tone;
}

function donePillColors(t, backdrop) {
  let background = stateTone("done", t);
  const done = parseHexColor(background);
  if (!done) return { background, textColor: t.background };
  let fill = done.rgb;
  if (done.alpha < 1) {
    const channels = compositeColor(done, surfaceRgb(parseHexColor(backdrop), t))
      .map(channel => Math.round(channel * 255));
    // Keep the rendered fill fixed when the card's surface changes on hover.
    background = "#" + channels.map(channel => channel.toString(16).padStart(2, "0")).join("");
    fill = channels.map(channel => channel / 255);
  }
  return { background, textColor: bestTextColor(fill, [t.background, t.foreground, t.canvas, "#ffffff", "#000000"]) };
}

function statePill(node, t) {
  const done = node.expression === "done";
  const { background, textColor } = done ? donePillColors(t, t.surface) : {
    background: t.raised,
    textColor: node.expression === "idle" ? t.muted : t[node.expression],
  };
  const chip = h_flex().items_center().gap(2).px(4).py(1).rounded(4).bg(background).text_color(textColor);
  if (node.expression === "working") chip.child(div().text_size(10).frames(frames, 90));
  return chip.child(line(done ? "✓ DONE" : node.state.toUpperCase(), 10, textColor).font_semibold());
}

function card(node, isLead, available, t, onAcknowledge) {
  const highlighted = node?.expression === "blocked" || node?.expression === "done";
  const slot = v_flex().flex_none().min_w(0).gap(5).p(7).rounded(7).bg(t.surface)
    .border(1).border_color(highlighted ? stateTone(node.expression, t) : t.border);
  const banner = h_flex().items_center().gap(4).flex_wrap()
    .child(line(isLead ? "LEAD · 主理人" : node.label ?? "AD HOC", 10, t.accent).font_bold());
  if (node) banner.child(pill(node.identity.name, t[node.identity.accent], t));
  if (node && !isLead) banner.child(pill(node.role === "review" ? "READ" : "WRITE", t.muted, t));
  slot.child(banner);
  const identity = v_flex().min_w(0).flex_1().gap(2)
    .child(line(node?.modelIdentity.name ?? "Offline", isLead ? 16 : 14, t.foreground).font_bold());
  if (node) {
    slot.id("team-card-" + node.address).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click((_event, cx) => {
        if (node.expression === "done") onAcknowledge?.(node, cx);
        focusTerminal(node, run);
      });
    identity.child(line(node.address + " · " + node.placement, 11, t.muted))
      .child(h_flex().child(statePill(node, t)));
  }
  slot.child(h_flex().items_center().gap(7).child(portrait(node, available, t)).child(identity));
  if (!node) return slot;
  if (node.model) slot.child(line(node.model, 11, t.foreground));
  if (isLead) {
    const target = node.target?.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || node.target;
    if (target) slot.child(line(target, 11, t.muted));
    return slot;
  }
  const shortModel = node.model?.replace(/^gpt-[\d.]+-/i, "");
  const profile = [node.tier, [shortModel, node.effort].filter(Boolean).join("·")].filter(Boolean).join(" · ");
  return slot.child(h_flex().items_center().gap(5)
    .child(line(profile, 11, t.muted).flex_1())
    .child(pill("Peek", t.accent, t).id("team-peek-" + node.address).flex_none().cursor_pointer()
      .hover(s => s.bg(t.selected)).on_click((_event, cx) => {
        cx.stop_propagation();
        if (node.expression === "done") onAcknowledge?.(node, cx);
        run("terminal.peek", { terminal: node.address });
      })));
}

function standby(slot, t) {
  const row = v_flex().flex_none().gap(3).px(7).py(5).rounded(6)
    .border(1).border_dashed().border_color(t.border)
    .child(h_flex().items_center().gap(4).flex_wrap()
      .child(line(slot.label, 11, t.muted).font_semibold()).child(line("STANDBY", 9, t.dim)))
    .child(line(slot.tier + " · " + slot.role, 11, t.muted));
  for (const c of slot.candidates) {
    row.child(div().text_size(11).text_color(t.accent).child(`Fallback → ${c.address} (${c.duty})`));
  }
  return row;
}

export function renderBoard(model, available, problems, t, onAcknowledge) {
  const body = v_flex().id("team-board-scroll").min_h(0).flex_1().overflow_y_scrollbar()
    .p(8).gap(6);
  for (const problem of problems) body.child(line(problem, 11, t.blocked));
  body.child(card(model.lead, true, available, t, onAcknowledge))
    .child(h_flex().items_center().gap(5).flex_none()
      .child(line("LEAD ▾ DISPATCH & GATES", 10, t.dim).font_semibold())
      .child(div().h(1).flex_1().bg(t.border)));
  for (const duty of model.duties) {
    body.child(h_flex().items_center().gap(4).mt(4).flex_none()
      .child(line(duty.name.toUpperCase(), 12, t.foreground).font_bold().flex_1())
      .child(line(`${duty.occupied}/${duty.capacity}`, 11, t.accent)));
    if (duty.when) body.child(div().flex_none().text_size(11).text_color(t.muted).child(duty.when));
    if (duty.fallback.length) body.child(line("Fallback · " + duty.fallback.join(", "), 10, t.dim).flex_none());
    for (const slot of duty.slots) {
      body.child(slot.address ? card(slot, false, available, t, onAcknowledge) : standby(slot, t));
    }
    if (duty.hiddenStandby) body.child(line(`+${duty.hiddenStandby} standby slots`, 11, t.muted).flex_none());
  }
  if (model.adhocWorkers.length) {
    body.child(line("AD HOC · 临时工位", 12, t.foreground).font_bold().flex_none());
    for (const worker of model.adhocWorkers) body.child(card(worker, false, available, t, onAcknowledge));
  }
  if (model.otherTeamWorkers.length) {
    body.child(line("OTHER TEAM · 其他队伍", 12, t.foreground).font_bold().flex_none());
    for (const worker of model.otherTeamWorkers) {
      body.child(card({ ...worker, label: worker.duty?.toUpperCase() ?? "AD HOC" }, false, available, t, onAcknowledge));
    }
  }
  return v_flex().id("team-board-root").size_full().min_w(0).bg(t.canvas).text_color(t.foreground)
    .child(header(model, t)).child(body);
}

const configIO = {
  read: (path, on) => readTextFile(path, {on}),
  watch: watchFolder,
  resolveRoot: (root, machine) => resolveProjectRoot(root, machine, exec),
};

export default class TeamBoard extends View {
  init(_props, cx) {
    if (checking()) return;
    this.completions = new CompletionTracker();
    this.team = new ProjectConfig(configIO);
    this.workers = new ConfigFile(configIO);
    this.workers.select(home() + "/.config/herdr-lead", "workers.json", null, task => cx.spawn(task));
    // GPUI chooses the image slot when supplied. Only fill it for files on disk.
    const directory = appHome() + "/mods/team-board/avatars";
    cx.spawn(async cx => {
      const windows = window()?.platform === "windows";
      const result = await exec(windows ? "cmd.exe" : "ls",
        windows ? ["/d", "/c", "dir /b /a-d *.svg"] : ["-1"], { cwd: directory }).catch(() => null);
      if (result?.code !== 0) return;
      this.available = new Set(result.stdout.split(/\r?\n/).filter(n => n.endsWith(".svg"))
        .map(n => "mods/team-board/avatars/" + n));
      cx.notify();
    });
  }

  close() {
    this.doneTimer?.cancel();
    this.doneTimer = null;
    this.doneTimerDeadline = null;
    this.team?.close();
    this.workers?.close();
  }

  scheduleDoneExpiry(deadline, now, cx) {
    if ((this.doneTimerDeadline ?? null) === deadline) return;
    this.doneTimer?.cancel();
    this.doneTimerDeadline = deadline;
    this.doneTimer = deadline === null ? null : cx.timer.after(Math.max(1, deadline - now), cx => {
      this.doneTimer = null;
      this.doneTimerDeadline = null;
      cx.notify();
    });
  }

  render(cx) {
    const space = spaces().find(s => s.active);
    const input = { space, platform: space?.machine ? undefined : window()?.platform, terminals: terminals(), agents: agents(), panes: panes(), workersConfig: this.workers?.value };
    const context = projectContext(input);
    const teamConfig = this.team?.select(context.activeCwd, context.targetCwd, space?.machine, task => cx.spawn(task), context.workerCwds);
    const now = Date.now();
    const model = buildTeamBoardModel({...input, teamConfig, completionTracker: this.completions, now}, context);
    this.scheduleDoneExpiry(model.nextDoneExpiry, now, cx);
    return renderBoard(model, this.available, [this.team?.problem, this.workers?.problem].filter(Boolean), theme(), (node, cx) => {
      this.completions?.acknowledge(node.address, node.turn);
      cx.notify();
    });
  }
}
