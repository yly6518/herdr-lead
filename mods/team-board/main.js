import { View, div } from "gpui-kit";
import { Avatar, AvatarFallback, AvatarImage, h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, exec, home, panes, readTextFile, run, spaces, terminals,
  theme, watchFolder, window } from "herdr";
import { buildTeamBoardModel, focusTerminal, projectContext } from "./logic.js";
import { ConfigFile, ProjectConfig, resolveProjectRoot } from "./config.js";

const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const stages = [
  ["STANDBY", "IDLE", "idle"], ["EXECUTING", "WORK", "working"],
  ["REVIEWING", "REVIEW", "accent"], ["READY", "DONE", "done"],
];
const statusNames = { idle: "Idle", working: "Work", blocked: "Block", done: "Done" };

function line(value, size, color) {
  return div().min_w(0).truncate().text_size(size).text_color(color).child(value);
}

function pill(value, color, t) {
  return line(value, 10, color).font_semibold().px(5).py(1).rounded(4).bg(t.raised);
}

function header(model, t) {
  const blocked = model.stage === "BLOCKED";
  const color = blocked ? t.blocked : t[stages.find(s => s[0] === model.stage)?.[2]] ?? t.dim;
  return v_flex().flex_none().p(9).gap(5).bg(t.chrome).border_b(1).border_color(t.border)
    .child(h_flex().items_center().gap(5)
      .child(line(model.space?.name || "No active space", 15, t.foreground).font_bold().flex_1())
      .child(pill(`${model.liveWorkers} / ${model.maxWorkers}`, t.foreground, t)))
    .child(line(model.stage, 10, color).font_bold())
    .child(h_flex().gap(3).children(stages.map(([stage, label, token]) => {
      const active = model.stage === stage;
      return v_flex().flex_1().min_w(0).gap(2)
        .child(div().h(2).rounded(1).bg(blocked ? t.blocked : active ? t[token] : t.border))
        .child(line(label, 9, active ? t[token] : t.muted).font_semibold());
    })))
    .child(h_flex().gap(3).flex_wrap().children(Object.entries(model.counts)
      .map(([state, count]) => pill(statusNames[state] + " " + count, t[state], t))));
}

function portrait(node, size, available, t) {
  const identity = node?.identity;
  const frame = Avatar.new().w(size).h(size).flex_none().rounded(8).overflow_hidden()
    .border(2).border_color(node ? t[node.expression] : t.border)
    .fallback(AvatarFallback.new().size_full().flex().items_center().justify_center()
      .bg(t.raised).text_color(t[identity?.accent] ?? t.muted).font_bold()
      .text_size(size >= 60 ? 22 : 18).child(identity?.badge ?? "LD"));
  if (node?.avatar && available?.has(node.avatar)) frame.image(AvatarImage.new(node.avatar).size_full());
  return frame;
}

function statePill(node, t) {
  const tone = t[node.expression];
  const chip = h_flex().items_center().gap(2).px(4).py(1).rounded(4).bg(t.raised).text_color(tone);
  if (node.expression === "working") chip.child(div().text_size(10).frames(frames, 90));
  return chip.child(line(node.state.toUpperCase(), 10, tone).font_semibold());
}

function card(node, isLead, available, t) {
  const slot = v_flex().flex_none().min_w(0).gap(5).p(7).rounded(7).bg(t.surface)
    .border(1).border_color(node?.expression === "blocked" ? t.blocked : t.border);
  const banner = h_flex().items_center().gap(4).flex_wrap()
    .child(line(isLead ? "LEAD · 主理人" : node.label ?? "AD HOC", 10, t.accent).font_bold());
  if (node) banner.child(pill(node.identity.name, t[node.identity.accent], t));
  if (node && !isLead) banner.child(pill(node.role === "review" ? "READ" : "WRITE", t.muted, t));
  slot.child(banner);
  const identity = v_flex().min_w(0).flex_1().gap(2)
    .child(line(node?.modelIdentity.name ?? "Offline", isLead ? 16 : 14, t.foreground).font_bold());
  if (node) {
    slot.id("team-card-" + node.address).cursor_pointer().hover(s => s.bg(t.hover))
      .on_click(() => focusTerminal(node, run));
    identity.child(line(node.address + " · " + node.placement, 11, t.muted))
      .child(h_flex().child(statePill(node, t)));
  }
  slot.child(h_flex().items_center().gap(7).child(portrait(node, isLead ? 68 : 52, available, t)).child(identity));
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

export function renderBoard(model, available, problems, t) {
  const body = v_flex().id("team-board-scroll").min_h(0).flex_1().overflow_y_scrollbar()
    .p(8).gap(6);
  for (const problem of problems) body.child(line(problem, 11, t.blocked));
  body.child(card(model.lead, true, available, t))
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
      body.child(slot.address ? card(slot, false, available, t) : standby(slot, t));
    }
    if (duty.hiddenStandby) body.child(line(`+${duty.hiddenStandby} standby slots`, 11, t.muted).flex_none());
  }
  if (model.adhocWorkers.length) {
    body.child(line("AD HOC · 临时工位", 12, t.foreground).font_bold().flex_none());
    for (const worker of model.adhocWorkers) body.child(card(worker, false, available, t));
  }
  if (model.otherTeamWorkers.length) {
    body.child(line("OTHER TEAM · 其他队伍", 12, t.foreground).font_bold().flex_none());
    for (const worker of model.otherTeamWorkers) {
      body.child(card({ ...worker, label: worker.duty?.toUpperCase() ?? "AD HOC" }, false, available, t));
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
    this.team?.close();
    this.workers?.close();
  }

  render(cx) {
    const space = spaces().find(s => s.active);
    const input = { space, platform: space?.machine ? undefined : window()?.platform, terminals: terminals(), agents: agents(), panes: panes(), workersConfig: this.workers?.value };
    const context = projectContext(input);
    const teamConfig = this.team?.select(context.activeCwd, context.targetCwd, space?.machine, task => cx.spawn(task), context.workerCwds);
    const model = buildTeamBoardModel({...input, teamConfig}, context);
    return renderBoard(model, this.available, [this.team?.problem, this.workers?.problem].filter(Boolean), theme());
  }
}
