---
name: using-pi-inbox
description: Sends a message into a live, interactive Pi session — steer a running Pi agent or start a turn on an idle one — using the pi-inbox-send CLI or the cmux bus. Use when you need another Pi session to pick up work, answer a question, or stop what it is doing, and when a Pi session asks you to reply to an inbox message.
---

# Using pi-inbox

`pi-inbox-send` delivers text into a running Pi session. The receiving Pi's extension
claims it and hands it to `sendUserMessage()`: a mid-run Pi gets it as a steer, an idle Pi
gets a new turn. Nothing is queued for a Pi that is not running — sends fail with no match.

Only the inbound (→ Pi) half. Pi → Claude/Codex already works through
[hotline](https://github.com/jtsternberg/claude-plugins): export
`HOTLINE_CALLER_SESSION_ID="$PI_SESSION_ID"` and use `dial.sh` / `send.py`.

## Send

```bash
pi-inbox-send --to <session-id|prefix|cwd|name> [--from <name>] [--reply-to <session-id>] "text"
pi-inbox-send --to <target> - < notes.md          # or: cat notes.md | pi-inbox-send --to <target>
```

- `--from` is the name the receiver sees; default `unnamed`. Set it to yourself (`claude`, `codex`, `human`).
- `--reply-to` defaults to `$PI_SESSION_ID`, so a message sent from a Pi is already replyable.
  A sender that is not a Pi leaves no reply address at all — pass `--reply-to` explicitly if
  you want one.
- Success prints `queued for <session-id> (<name>)` and exits 0.

## Target resolution

`--to` is scored, best match wins: exact session id (100) → unique id prefix (80) → name (70)
→ exact cwd (60) → cwd basename (50) → cwd suffix (40) → name substring (10, min 3 chars).
`--to pi-inbox` is usually the repo-name match you want.

Failures exit 1 with the reason on stderr:

- **no live Pi session matches** — the error lists every live session; pick one of those.
- **ambiguous** — two targets tie; re-send with the full session id.
- **resolves to your own session** — self-delivery is refused. Do not retry with another
  spelling of your own name; you are trying to talk to yourself.

Exit 2 means bad usage (missing `--to`, empty message).

## Receiving and replying

An injected message arrives with a `[inbox] from <name>` header. When the sender gave a reply
address, the text also carries a ready-made line:

```
Reply with: pi-inbox-send --to <sender-session-id> --from pi "<text>"
```

Use that line verbatim. Do not substitute the sending agent's name for its session id — the
reply address is the sender's session id, and a hint naming the receiver sends the reply back
to itself.

## cmux bus

A Pi wrapped by cmux (`CMUX_SURFACE_ID` set) is also reachable through cmux itself:

```bash
cmux agent message <workspace-or-surface> --from claude "The relay fix is on main."
```

Prefer `pi-inbox-send` when you can: it works for any Pi, not only cmux-wrapped ones.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Send reports no live session | The Pi is not running, or started before the extension was installed. It needs a restart. |
| Receiver never acts on the message | It arrived as a steer mid-turn; wait for its turn to finish. |
| Send fails offline but a session is listed | A dead `pid` in `~/.agents-inbox/registry/` — sends prune those, so check `PI_INBOX_ROOT` matches on both sides. |
| `PI_INBOX_ROOT` mismatch | Sender and receiver resolve different roots. Set it in both, or neither. |

## Not for

Delegating work to a Pi **worker**: use `pi --mode rpc` (`prompt`, `steer`, `follow_up`,
`agent_settled`). A Pi in a **herdr** pane needs neither — `herdr agent start <name> --kind pi
--pane <id>`, then `herdr agent prompt <target> <text>`.
