# Tunnels

A popup that lists the dev servers you run on a remote Linux machine and forwards
any of them to the same port on your computer with one switch, so
`http://localhost:3100` here is the app running on the server. Tunnels keep running
after the popup closes and after Herdr quits.

![Tunnels](preview.png)

## What you see

A 380 × 340 popup (`cmd-shift-t`, or `mod.open:tunnels` from the palette):

- **Header**, 56px: a plug icon, "Tunnels" in semibold 13px, and under it
  "Dev servers on <machine>" in 11.5px `dim`. On the right, "All on" when more than
  one server can be started, and "All off" when any tunnel is live (26px outline
  buttons, `border`, 6px radius).
- **Machine picker**, only with more than one usable machine: a wrapping row of 24px
  chips, the shown one on `selected`.
- **Rows**, 52px each, 8px radius, `hover` background:
  - a 32 × 18 switch (`accent` with an `accent_foreground` knob when on, `input` when off),
    or a spinning ring while it connects or stops;
  - the project and app in 13px ("atlas-desk · app", app in `muted`), and under it in
    11.5px `dim`: `localhost:<port> · <tool>` (vite, astro, next, wrangler, or the
    program's name);
  - the port number on the right, `foreground` when live, `dim` otherwise;
  - when live, a 26px external-link button that opens `http://localhost:<port>`.
- Up to 8 rows show, then the list scrolls.

## How it behaves

- Every 5 seconds while open it asks the machine which TCP ports **your** processes
  listen on (other users' and system services' are not shown: only processes whose
  folder is under your home), and which tunnels are running here. It redraws only
  when something changed.
- Switching a row on starts
  `ssh -N -o BatchMode=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:<port>:localhost:<port> <ssh host>`
  in an hc background terminal named `tunnel-<machine>-<port>`. Off kills and removes it.
- The local side binds to `127.0.0.1` only.
- A port already in use on this computer by something else: the switch is disabled and
  the row says so in `ansi1`.
- A tunnel whose ssh exited: the row shows ssh's last output line in `ansi1`; switching
  it on removes the old terminal and starts again.
- A tunnel whose server stopped stays listed as "Server stopped" so it can be switched off.
- The shared value `tunnels.live` holds the number of live tunnels on every machine,
  for a tab-bar button to show as a count.
- No usable machine: the popup says to add the server under Settings > Machines.

## Built from

- One mod, `mods/tunnels` (`main.js`, `mod.json` with
  `"overlay": {"width": 380, "height": 340}`), opened as an overlay with `mod.open`.
- `hc(["machine", "ls", "--json"])`: the machines, keeping those not `temporary`, not
  `via` and with a `target`. `name` is where commands run (`exec(..., { on: name })`),
  `target` is the ssh host the tunnel connects to. The choice is kept in
  `localStorage` (`tunnels.machine`).
- On the machine, `sh -c` with `ss -ltnpH`, then each pid's `/proc/<pid>/cwd` and
  `/proc/<pid>/cmdline`, one line per port (`port\tfolder\tcommand`, `sort -un`).
- Here: `hc ls --all --json` (the `tunnel-*` terminals), `hc read <name> --lines 5`
  (why one ended), `hc run --bg --no-notify --name ...`, `hc kill`, `hc rm`,
  `lsof -nP -iTCP:<port> -sTCP:LISTEN -t` (taken ports), `open <url>`.
- `setShared("tunnels.live", n)`.
- Icons: Lucide `plug` and `external-link` (ISC), and Herdr's own
  `mods/workspace-chrome/spinner.svg`.

## Watch out

- The remote side must be Linux: discovery uses `ss` and `/proc`.
- Herdr's machine must be a plain ssh host (`hc machine add <host>`), and the same host
  must work for `ssh` from a terminal with key auth: tunnels use `BatchMode`, so a
  password or passphrase prompt fails fast instead of waiting unseen.
- Inside a content-sized popup a `flex_1` list collapses to nothing: give the rows real
  heights and the list a `max_h`.
- A popup opens at the pointer. Opened from a tab-bar button, pass
  `at: { x, y }` from the button's `e.bounds` in `on_mouse_down` so it hangs under the
  button instead of over it.
- A key name can clash: change `cmd-shift-t` in `keys.json` if it's taken.
- Two people on one server can't both forward the same port to the same computer, but
  each sees only their own servers.

## Done when

- `herdr-app check mods/tunnels` passes.
- With a dev server running on the machine, the popup lists it with its port and tool.
- Switching it on makes `curl http://localhost:<port>` answer with what the server
  answers there, and `hc ls` shows `tunnel-<machine>-<port>`.
- Closing the popup leaves the tunnel running; switching it off frees the local port.
- Starting something on that port locally first disables the row's switch.
