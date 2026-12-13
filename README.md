# agent-communicate

Everything machine-specific — agent roots, pin files, display names, aliases, the relay command,
the OpenCode service descriptor and the message cap — comes from config. Copy
`config.example.json` to `~/.config/agent-communicate/config.json` (or point `$AGENT_COMM_CONFIG`
at your own) and nothing in the code needs editing.


The one sanctioned way for one OpenCode agent on this box to message another.

An agent names the target and the message. The server delivers it into that agent's own
live session — its tmux/OpenCode session, wherever it is — and copies the message to the
owner's Telegram as `sender--> target: message`. Nothing is silent, nothing needs a raw
session id.

## Tools (MCP over stdio)

| tool | arguments | does |
|---|---|---|
| `message_agent` | `agent`, `message` | delivers into the target's session, forwards to the owner |
| `list_agents` | — | every agent this box can message, with pinned session ids |
| `whoami` | — | which agent this process speaks for |

## Install

No dependencies, no build step. Node 22+.

```sh
git clone https://github.com/ronisaguey-ux/agent-communicate
node agent-communicate/server.mjs        # speaks MCP on stdio
```

Under tool-call-compactor, add to `~/.config/tool-call-compactor/tcc.config.json`:

```json
"agent-communicate": {
  "type": "local",
  "command": ["/usr/bin/env", "node", "/path/to/agent-communicate/server.mjs"]
}
```

and list it in a group so agents can see it:

```json
"agents": { "title": "Agent messaging", "servers": ["agent-communicate"] }
```

## How it finds agents

Every directory under the configured roots that holds `state/session_id` (or
`state/attach_session`) is an agent; the directory name, first underscore segment, is the
agent name (`bugbounty_agent` -> `felicity`). Gideon is the default pin at
`~/.local/state/opencode/openbot_session`.

Env:

- `AGENT_NAME` — who is sending (the compactor wrapper exports it per agent)
- `AGENT_COMM_ROOTS` — colon-separated roots to scan (default: the Roni workspace)
- `AGENT_COMM_SERVICE` — path to the OpenCode service descriptor (url + password)
- `AGENT_COMM_TELE` — path to `tele-send-agent` (default `~/.local/bin/tele-send-agent`)

## Rules it enforces

- The message must be non-empty and at most 2000 chars.
- The owner copy rides the **sender's** bot: `felicity -> gideon` arrives on felicity's bot,
  `gideon -> felicity` on gideon's, so the chat itself says who spoke.
- Delivery is via the same session prompt endpoint a wake uses, so the target agent wakes
  and acts on it exactly as it would on a Telegram message.
- `oc2 send` refuses `agent -> other agent` sends outright; this MCP is the only path.

## Our stack

Built inside our own agent stack and recommended alongside it:

- [tool-call-compactor](https://github.com/ronisaguey-ux/tool-call-compactor) — one MCP entry point for the agent: grouped tools, budgeted results, a single config line.
- [wake-condom](https://github.com/ronisaguey-ux/wake-condom) — delivers a wake into a pinned agent session, budget-checked and quiet-hours aware.
- [commit-condom](https://github.com/ronisaguey-ux/commit-condom) — the pre-push gate these commits go through: file and line caps, conventional subjects, secret scan.

This project still runs standalone, but outside that stack you re-wire delivery, model fallback
and the commit gate yourself.
