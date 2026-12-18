// SSH tunnels to the dev servers on your Herdr machines (Settings > Machines). Lists every
// port a process of yours listens on there and forwards the ones you switch on to the same
// port here, one `ssh -N -L` per port, through the machine's own ssh host. Each runs in an
// hc background terminal named tunnel-<machine>-<port>, so a tunnel outlives this popup
// and Herdr itself; `hc ls` shows them too. The server side needs Linux (ss, /proc).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, hc, theme, setShared } from "herdr";

const POLL = 5000;

// Port, folder and command of every listening process you own (ss only names those),
// one line per port. Processes outside your home folder are system services.
const FIND = [
  "ss -ltnpH 2>/dev/null | while read -r _ _ _ addr _ users; do",
  "  pid=$(printf '%s' \"$users\" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)",
  "  [ -n \"$pid\" ] || continue",
  "  dir=$(readlink /proc/$pid/cwd)",
  "  case \"$dir\" in \"$HOME\"/*) ;; *) continue ;; esac",
  "  printf '%s\\t%s\\t%s\\n' \"${addr##*:}\" \"$dir\" \"$(tr '\\0' ' ' < /proc/$pid/cmdline | cut -c1-120)\"",
  "done | sort -un",
].join("\n");

// "atlas-desk · app" from .../atlas-desk/apps/app, else the folder's own name.
function describe(dir, cmd) {
  const m = /([^/]+)\/apps\/([^/]+)/.exec(dir);
  const project = m ? m[1] : dir.split("/").filter(Boolean).pop() ?? dir;
  const tool = /\bvite\b/.test(cmd) ? "vite" : /\bastro\b/.test(cmd) ? "astro" : /\bnext\b/.test(cmd) ? "next"
    : /\bwrangler\b/.test(cmd) ? "wrangler" : cmd.split(" ")[0].split("/").pop();
  return { project, app: m ? m[2] : null, tool };
}

const tunnelName = (machine, port) => `tunnel-${machine}-${port}`;
// tunnel-<machine>-<port>; a bare tunnel-<port> (an older build's name) belongs to whichever machine is shown.
const TUNNEL = /^tunnel-(?:(.+)-)?(\d+)$/;

export default class Tunnels extends View {
  init(_props, cx) {
    this.servers = null; this.tunnels = {}; this.inUse = new Set(); this.pending = new Set();
    this.error = null; this.sig = null;
    this.machines = null; this.machine = localStorage.getItem("tunnels.machine");
    this.load(cx);
    cx.timer.every(POLL, (cx) => this.load(cx));
  }

  // The machine shown: the one picked last, else the first. Only plain ssh machines:
  // a machine reached through a command (--via) has no host ssh could forward through.
  current() {
    return this.machines?.find((m) => m.name === this.machine) ?? this.machines?.[0] ?? null;
  }

  pick(name, cx) {
    if (name === this.current()?.name) return;
    this.machine = name; localStorage.setItem("tunnels.machine", name);
    this.servers = null; this.sig = null; this.error = null;
    this.load(cx); cx.notify();
  }

  load(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        if (!this.machines) {
          const r = await hc(["machine", "ls", "--json"]);
          this.machines = r.code === 0 ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary && !m.via && m.target) : [];
          cx.notify();
        }
        const machine = this.current();
        if (!machine) return;
        if (machine.state !== "connected") throw new Error(`${machine.name} isn't connected (${(machine.state ?? "away").replace(/_/g, " ")}).`);
        const [found, ls] = await Promise.all([
          exec("sh", ["-c", FIND], { on: machine.name }),
          exec("hc", ["ls", "--all", "--json"]),
        ]);
        if (found.code !== 0) throw new Error((found.stderr || `can't list ${machine.name}'s servers`).trim());
        const servers = found.stdout.split("\n").filter(Boolean).map((line) => {
          const [port, dir, cmd = ""] = line.split("\t");
          return { port: Number(port), dir, cmd: cmd.trim(), ...describe(dir, cmd) };
        }).filter((s) => s.port > 0);
        const tunnels = {};
        let liveAnywhere = 0;
        for (const t of JSON.parse(ls.stdout).terminals ?? []) {
          const m = TUNNEL.exec(t.name ?? "");
          if (!m) continue;
          if (t.state === "live") liveAnywhere++;
          if (!m[1] || m[1] === machine.name) tunnels[m[2]] = { name: t.name, live: t.state === "live", state: t.state };
        }
        // A tunnel that ended says why: ssh's last line.
        await Promise.all(Object.entries(tunnels).filter(([, t]) => !t.live).map(async ([port, t]) => {
          const r = await exec("hc", ["read", t.name, "--lines", "5"]).catch(() => null);
          t.why = r?.stdout.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "ssh exited";
        }));
        // A port taken on this Mac by something else can't be forwarded.
        const inUse = new Set();
        await Promise.all(servers.filter((s) => !tunnels[s.port]?.live).map(async (s) => {
          const r = await exec("lsof", ["-nP", `-iTCP:${s.port}`, "-sTCP:LISTEN", "-t"]).catch(() => null);
          if (r?.code === 0 && r.stdout.trim()) inUse.add(s.port);
        }));
        const sig = JSON.stringify([servers, tunnels, [...inUse]]);
        if (sig !== this.sig || this.error) {
          this.sig = sig; this.servers = servers; this.tunnels = tunnels; this.inUse = inUse; this.error = null;
          setShared("tunnels.live", liveAnywhere);
          setShared("tunnels.rows", servers.length + Object.keys(tunnels).filter((port) => !servers.some((s) => String(s.port) === port)).length);
          cx.notify();
        }
      } catch (e) {
        const error = String(e?.message ?? e);
        if (error !== this.error) { this.error = error; this.servers ??= []; cx.notify(); }
      } finally { this.loading = false; }
    });
  }

  start(port, cx) {
    const machine = this.current();
    if (!machine || this.pending.has(port) || this.tunnels[port]?.live) return;
    this.pending.add(port);
    cx.spawn(async (cx) => {
      try {
        if (this.tunnels[port]) await exec("hc", ["rm", this.tunnels[port].name]).catch(() => null);
        // Bound to this computer only. BatchMode: fail instead of waiting on a prompt nobody sees.
        await exec("hc", ["run", "--bg", "--no-notify", "--name", tunnelName(machine.name, port), "--",
          "ssh", "-N", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ExitOnForwardFailure=yes",
          "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=3",
          "-L", `127.0.0.1:${port}:localhost:${port}`, machine.target]);
      } finally { this.pending.delete(port); this.load(cx); cx.notify(); }
    });
    cx.notify();
  }

  stop(port, cx) {
    const machine = this.current();
    if (!machine || this.pending.has(port)) return;
    this.pending.add(port);
    cx.spawn(async (cx) => {
      try {
        const name = this.tunnels[port]?.name ?? tunnelName(machine.name, port);
        await exec("hc", ["kill", name]).catch(() => null);
        await exec("hc", ["rm", name]).catch(() => null);
      } finally { this.pending.delete(port); this.load(cx); cx.notify(); }
    });
    cx.notify();
  }

  // ---------- drawing ----------

  toggle(id, on, enabled, t, onClick) {
    return div().id(id).w(32).h(18).flex_none().p(2).rounded_full().flex().items_center()
      .bg(on ? t.accent : t.input).when(on, (e) => e.justify_end())
      .when(!enabled, (e) => e.opacity(0.4))
      .when(enabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.85))
        .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }))
      .child(div().size(14).rounded_full().bg(on ? t.accent_foreground : t.background));
  }

  button(id, label, t, onClick, enabled = true) {
    return div().id(id).h(26).px(9).flex().items_center().rounded(6).text_size(12).border_1().border_color(t.border)
      .text_color(enabled ? t.foreground : t.dim).when(!enabled, (e) => e.opacity(0.5))
      .when(enabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); }))
      .child(label);
  }

  row(s, t) {
    const tun = this.tunnels[s.port], live = Boolean(tun?.live), busy = this.pending.has(s.port);
    const blocked = !live && this.inUse.has(s.port);
    const sub = busy ? (live ? "Stopping…" : "Connecting…")
      : blocked ? `Port ${s.port} is already in use on this computer`
      : tun && !live ? tun.why
      : `localhost:${s.port} · ${s.tool}`;
    const subColor = blocked || (tun && !live && !busy) ? t.ansi1 : t.dim;
    return h_flex().id(`srv-${s.port}`).h(52).flex_none().mx(6).px(10).gap(12).items_center().rounded(8).hover((st) => st.bg(t.hover))
      .child(busy
        ? div().w(32).flex().justify_center().child(svg("mods/workspace-chrome/spinner.svg").size(14).spin(900).text_color(t.muted))
        : this.toggle(`tg-${s.port}`, live, !blocked, t, (cx) => (live ? this.stop(s.port, cx) : this.start(s.port, cx))))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().min_w(0).gap(6).items_center().text_size(13)
          .child(div().min_w(0).truncate().child(s.project))
          .when(Boolean(s.app), (e) => e.child(div().flex_none().text_color(t.muted).child(`· ${s.app}`))))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(subColor).child(sub)))
      .child(div().flex_none().text_size(12).text_color(live ? t.foreground : t.dim).child(String(s.port)))
      .when(live, (e) => e.child(div().id(`open-${s.port}`).size(26).flex_none().flex().items_center().justify_center().rounded(6)
        .text_color(t.muted).cursor_pointer().hover((st) => st.bg(t.selected).text_color(t.foreground)).tooltip(`Open http://localhost:${s.port}`)
        .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [`http://localhost:${s.port}`]).catch(() => {}); })
        .child(svg("mods/tunnels/external.svg").size(14))));
  }

  render() {
    const t = theme(), machine = this.current();
    if (this.machines && !machine) {
      return v_flex().id("tunnels").w_full().p(18).gap(8).bg(t.background).text_color(t.foreground).text_size(13)
        .child(h_flex().gap(10).items_center().child(svg("mods/tunnels/plug.svg").size(15).text_color(t.muted)).child(div().font_semibold().child("Tunnels")))
        .child(div().text_color(t.dim).child("Add the server as an SSH machine first (Settings > Machines). Tunnels lists the dev servers you run there."));
    }
    const servers = this.servers, where = machine?.name ?? "…";
    const live = (servers ?? []).filter((s) => this.tunnels[s.port]?.live);
    const startable = (servers ?? []).filter((s) => !this.tunnels[s.port]?.live && !this.inUse.has(s.port));
    // Tunnels whose server stopped: still forwarding to nothing, so they're offered for stopping.
    const orphans = Object.entries(this.tunnels).filter(([port]) => !(servers ?? []).some((s) => String(s.port) === port)).map(([port]) => Number(port));
    return v_flex().id("tunnels").size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .child(h_flex().h(56).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(svg("mods/tunnels/plug.svg").size(15).text_color(t.muted))
        .child(v_flex().flex_1().min_w(0)
          .child(div().font_semibold().child("Tunnels"))
          .child(div().text_size(11.5).text_color(t.dim).child(`Dev servers on ${where}`)))
        .when(startable.length > 1, (e) => e.child(this.button("all-on", "All on", t, (cx) => startable.forEach((s) => this.start(s.port, cx)))))
        .when(live.length > 0, (e) => e.child(this.button("all-off", "All off", t, (cx) => Object.keys(this.tunnels).forEach((p) => this.stop(Number(p), cx))))))
      // More than one server: pick which one's dev servers to show.
      .when((this.machines?.length ?? 0) > 1, (e) => e.child(h_flex().flex_none().px(14).py(8).gap(4).flex_wrap().border_b(1).border_color(t.border)
        .children(this.machines.map((m) => div().id(`m-${m.name}`).h(24).px(9).flex().items_center().rounded(6).text_size(12).cursor_pointer()
          .bg(m.name === machine?.name ? t.selected : t.background).text_color(m.name === machine?.name ? t.foreground : t.muted)
          .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => this.pick(m.name, cx)).child(m.name)))))
      .when(Boolean(this.error), (e) => e.child(div().px(14).py(8).text_size(12).text_color(t.ansi1).child(this.error)))
      .child(!servers
        ? h_flex().h(53).px(20).gap(8).items_center().text_color(t.dim)
          .child(svg("mods/workspace-chrome/spinner.svg").size(13).spin(900)).child("Looking for servers…")
        : !servers.length && !orphans.length
          ? div().px(20).py(16).text_color(t.dim).child(`Nothing of yours is listening on ${where}. Start a dev server there first.`)
          : v_flex().id("srv-list").max_h(8 * 53).overflow_y_scrollbar().py(6).gap(1)
            .children(servers.map((s) => this.row(s, t)))
            .children(orphans.map((port) => this.row({ port, project: "Server stopped", app: null, tool: "nothing listening", dir: "", cmd: "" }, t))));
  }
}
