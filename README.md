# pi-inbox

Deliver a message from another agent (Claude Code, Codex, a script, or a human) into a
**live, interactive Pi session** — steer it mid-run, or start a turn when it is idle.

Only the inbound half lives here. Outbound (Pi → Claude/Codex) already works through
[hotline](https://github.com/jtsternberg/claude-plugins): a Pi agent exporting
`HOTLINE_CALLER_SESSION_ID="$PI_SESSION_ID"` is accepted as a caller by `dial.sh` / `send.py`.

## Two buses

| Bus | Who can reach the Pi | Send with |
|---|---|---|
| **cmux** | a Pi wrapped by cmux (`CMUX_SURFACE_ID` set) | `cmux agent message <workspace\|surface> "text"` |
| **directory** | any Pi, anywhere — Ghostty, tmux, ssh | `pi-inbox-send --to <session-id\|cwd\|name> "text"` |

Both buses end in the same place: the extension claims a message and hands it to
`pi.sendUserMessage()`, which starts a turn when the session is idle and uses
`{ deliverAs: "steer" }` when it is streaming.

## Install

```sh
pi install /Users/JT/Code/pi-inbox          # or: pi install git:github.com/jtsternberg/pi-inbox
ln -s /Users/JT/Code/pi-inbox/bin/pi-inbox-send ~/.local/bin/pi-inbox-send
```

Messages are claimed every 2s (cmux) / 1s (directory). A Pi process that started before the
install needs a restart to pick up the extension.

Agent skills that teach Claude Code, Codex, and Pi how to use `pi-inbox-send` live in
`claude-plugin/` (marketplaces: `.claude-plugin/`, `.agents/plugins/`). Pi gets the same skill
through `package.json` → `pi.skills`, so no extra install step there.

## Sending

cmux — the sender half is cmux's own, unchanged:

```sh
cmux agent message <workspace-or-surface> --from claude "The relay fix is on main."
```

Directory bus:

```sh
pi-inbox-send --to pi-inbox        --from claude "The relay fix is on main."
pi-inbox-send --to /Users/JT/Code/foo --from codex -   < notes.md
pi-inbox-send --to 01a266ae         --from human "stop and summarize"
```

`--to` matches a session id (or unique prefix), a name, a cwd, or a cwd basename — printed
ambiguously if two sessions tie. Live sessions are listed when nothing matches. A send that
resolves to your own session is refused.

## How delivery works

- **cmux bus:** `cmux` has no Pi message pump, so this extension calls the socket method
  `agent.message.claim` (`via: "pi"`, `poller_key: <session id>`) and injects the reply's
  pre-formatted `text`, which already carries the `cmux agent message --reply-to <id>` line.
  Claim marks the message delivered, so a restart cannot re-deliver it; a newer Pi on the same
  surface supersedes the older poller.
- **Directory bus:** the extension publishes `~/.agents-inbox/registry/<session-id>.json`
  (`session_id`, `name`, `cwd`, `pid`, `cmux_surface_id`) at session start and removes it at
  shutdown. Senders drop a JSON body in `~/.agents-inbox/in/<session-id>/`; the poller injects
  then renames to `*.done`. Senders skip registry entries whose `pid` is dead.
- **Reply addresses come from the sender**, not the receiver: `pi-inbox-send` records its own
  `PI_SESSION_ID` (or `--reply-to`) in `reply_to`, and that is the id the injected text tells the
  agent to reply to. Without it there is no reply line at all — a hint naming the receiver sends
  the reply back to itself.
- **Self-echoes are dropped** (`sender_surface_id` equal to ours), so a message sent to your own
  surface does not loop.

## Environment

| Variable | Effect |
|---|---|
| `CMUX_SURFACE_ID` | enables the cmux bus (set by cmux) |
| `CMUX_PI_HOOKS_DISABLED=1` | disables the cmux bus |
| `PI_INBOX_ROOT` | override `~/.agents-inbox` |
| `PI_INBOX_NAME` | name this session advertises (default: cwd basename) |

Claim/inject failures go to stderr, once per distinct error, never into the session.

## Limits

- The directory bus assumes one session per session id; two Pi processes sharing one session id
  would both drain the same inbox. Upgrade path: a per-message `claimed_by` lock file.
- `pi-inbox-send` resolves against the registry only — a Pi that never started this extension is
  unreachable by name, and a sender that is not a Pi itself leaves no reply address.
- Not for delegating work to a Pi **worker**: use `pi --mode rpc` (`prompt`, `steer`,
  `follow_up`, `agent_settled`). A Pi inside a **herdr** pane needs neither — `herdr agent start
  <name> --kind pi --pane <id>` then `herdr agent prompt <target> <text>`.
