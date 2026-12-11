# pi-inbox Plugin

Skill for messaging a live Pi session with the `pi-inbox-send` CLI. One skill,
`using-pi-inbox`, covering sending, target resolution, reply addresses, the cmux bus, and
troubleshooting. The CLI itself lives in this repo's `bin/` and the receiving half in `index.ts`.

## Install

Prerequisites: `pi-inbox-send` on `PATH`.

```sh
ln -s /path/to/pi-inbox/bin/pi-inbox-send ~/.local/bin/pi-inbox-send
```

Claude Code:

```
/plugin marketplace add jtsternberg/pi-inbox        # or a local clone's path
/plugin install pi-inbox@pi-inbox-marketplace
```

Codex:

```sh
codex plugin marketplace add jtsternberg/pi-inbox
codex plugin add pi-inbox@pi-inbox-marketplace
```

Pi: the repo is already a Pi package — `pi install /path/to/pi-inbox` picks up the same
`claude-plugin/skills/` directory through `package.json` → `pi.skills`.

Restart the agent afterwards.
