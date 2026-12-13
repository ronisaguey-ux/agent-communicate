#!/usr/bin/env node
/**
 * agent-communicate — the one sanctioned way for one agent to message another.
 *
 * Owner rule (2026-12-13): an agent names the target agent and the message; this server
 * delivers it into that agent's pinned tmux/OpenCode session AND forwards a copy to the
 * owner's Telegram, so a hand-off can never happen invisibly.
 *
 * Talks MCP (newline-delimited JSON-RPC 2.0) over stdio, no runtime dependencies.
 *
 * Tools
 *   message_agent {agent, message}  deliver + forward, return the delivery result
 *   list_agents   {}                names and pinned session ids this box knows
 *   whoami        {}                which agent this process speaks for
 *
 * Sender identity comes from $AGENT_NAME (the compactor wrapper exports it for every
 * agent) and from the working directory as a fallback.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { createInterface } from "node:readline";

const HOME: string = homedir();
const SERVICE_JSON: string = process.env.AGENT_COMM_SERVICE || join(HOME, ".local/state/opencode/service.json");
const GIDEON_PIN: string = join(HOME, ".local/state/opencode/openbot_session");
const TELE_SENDER: string = process.env.AGENT_COMM_TELE || join(HOME, ".local/bin/tele-send-agent");
const MAX_CHARS = 2000;
const SESSION_RE = /^ses_[A-Za-z0-9]+$/;

// Every place a pinfile can live on this box. Overridable for another machine.
const ROOTS: string[] = (process.env.AGENT_COMM_ROOTS || [
  "/home/roni/Roni_workspace",
  "/home/roni/Roni_workspace/agents",
  "/home/roni/Roni_workspace/agents/live",
].join(":")).split(":").filter(Boolean);
const PIN_FILES: string[] = ["state/session_id", "state/attach_session"];

const ALIASES: Record<string, string> = {
  felicity: "felicity", bugbounty: "felicity", dave: "george", george: "george",
  rory: "mick", mickrory: "mick", mick: "mick", krabs: "mrkrabs",
};

// Directory -> the name the owner and the agents actually use.
const DISPLAY: Record<string, string> = {
  bugbounty: "felicity", frank: "frank", gary: "gary", george: "george", jimmy: "jimmy",
  mick: "mick", mr: "mrkrabs", roz: "roz", shrek: "shrek", acer: "acer",
};

interface AgentRef { dir: string; session: string }

function nameOf(dir: string): string {
  const base = basename(dir).replace(/_agent$/, "").toLowerCase();
  const key = base.split("_")[0];
  return DISPLAY[key] || key;
}

/** agent name -> session for every pinned agent on the box, plus gideon. */
function agents(): Map<string, AgentRef> {
  const out = new Map<string, AgentRef>();
  for (const root of ROOTS) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const dir = join(root, ent.name);
      for (const rel of PIN_FILES) {
        const p = join(dir, rel);
        if (!existsSync(p)) continue;
        const sid = (readFileSync(p, "utf8").trim().split("\n")[0] || "").trim();
        if (sid && SESSION_RE.test(sid)) { out.set(nameOf(dir), { dir, session: sid }); break; }
      }
    }
  }
  try {
    const sid = readFileSync(GIDEON_PIN, "utf8").trim().split("\n")[0].trim();
    if (sid && SESSION_RE.test(sid)) out.set("gideon", { dir: HOME, session: sid });
  } catch { /* no pin */ }
  return out;
}

function resolveAgent(name: unknown): { agent: string } & AgentRef {
  const want = String(name ?? "").trim().toLowerCase().replace(/_agent$/, "").replace(/[\s_-]/g, "");
  if (!want) throw new Error("agent name is required");
  const all = agents();
  const key = ALIASES[want] ?? want;
  const exact = all.get(key);
  if (exact) return { agent: key, ...exact };
  for (const [k, v] of all) if (k.startsWith(key) || key.startsWith(k)) return { agent: k, ...v };
  throw new Error("unknown agent " + JSON.stringify(name) + "; known: " + [...all.keys()].sort().join(", "));
}

/** Who is sending. AGENT_NAME wins; the working directory is the fallback. */
function sender(): string {
  const env = (process.env.AGENT_NAME || "").trim().toLowerCase();
  if (env) return env;
  const cwd = process.cwd();
  for (const [name, v] of agents()) {
    if (cwd === v.dir || cwd.startsWith(v.dir + "/")) return name;
  }
  return "unknown";
}

function service(): { url: string; password: string } {
  const d = JSON.parse(readFileSync(SERVICE_JSON, "utf8")) as { url?: string; password?: string };
  return { url: String(d.url || "").replace(/\/+$/, ""), password: String(d.password || "") };
}

/** Deliver into the target agent's own session, exactly as a wake would. */
async function deliver(session: string, text: string): Promise<true> {
  const svc = service();
  if (!svc.url) throw new Error("no service url in " + SERVICE_JSON);
  const res = await fetch(svc.url + "/api/session/" + session + "/prompt", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Basic " + Buffer.from("opencode:" + svc.password).toString("base64"),
    },
    body: JSON.stringify({ text, delivery: "steer" }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error("service HTTP " + res.status + ": " + (await res.text()).slice(0, 300));
  return true;
}

/**
 * Forward a copy to the owner. Never blocks, never fails the send.
 *
 * Owner rule (2026-12-13): the alert rides the SENDER's bot, so he can tell who spoke by
 * which chat it arrived on. felicity -> gideon lands on felicity's bot; gideon -> felicity
 * lands on gideon's. A sender with no bot of its own (a system caller) falls back to mine.
 */
function forward(from: string, to: string, text: string): void {
  const note = from + "--> " + to + ": " + text.replace(/\s+/g, " ").slice(0, 1200);
  const bot = from === "unknown" ? "gideon" : from;
  try {
    const p = spawn(TELE_SENDER, [bot, note], { detached: true, stdio: "ignore" });
    p.unref();
  } catch { /* relay is best effort; the send result is what matters */ }
}

interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const TOOLS: ToolDef[] = [
  {
    name: "message_agent",
    description:
      "Message another agent by name. Delivers the text into that agent's own live session and forwards a copy to the owner's Telegram. Use this for every agent-to-agent hand-off; do not ship raw session ids.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Target agent name, e.g. felicity, frank, gary, george, jimmy, mick, gideon." },
        message: { type: "string", description: "What to tell them. Be exact: file, change, done-when. Under 2000 chars." },
      },
      required: ["agent", "message"],
    },
  },
  {
    name: "list_agents",
    description: "List the agents this box can message, with their pinned session ids.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "whoami",
    description: "Which agent this process speaks for.",
    inputSchema: { type: "object", properties: {} },
  },
];

async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === "list_agents") {
    const list = [...agents()].map(([agent, v]) => ({ agent, session: v.session, dir: v.dir }));
    return { ok: true, agents: list.sort((a, b) => a.agent.localeCompare(b.agent)) };
  }
  if (name === "whoami") return { ok: true, agent: sender() };
  if (name === "message_agent") {
    const text = String(args.message || "").trim();
    if (!text) throw new Error("message is required");
    if (text.length > MAX_CHARS) throw new Error("message is " + text.length + " chars; limit is " + MAX_CHARS);
    const from = sender();
    const t = resolveAgent(args.agent);
    await deliver(t.session, text);
    forward(from, t.agent, text);
    return { ok: true, from, to: t.agent, session: t.session, forwarded_to_owner: from !== t.agent };
  }
  throw new Error("unknown tool " + name);
}

function send(out: unknown): void { process.stdout.write(JSON.stringify(out) + "\n"); }

const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  let msg: { id?: unknown; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> } };
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || msg.id === null) return; // notification
  void (async () => {
    try {
      if (msg.method === "initialize") {
        send({
          jsonrpc: "2.0", id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion || "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "agent-communicate", version: "1.0.0", description: "Name an agent, send a message; it is delivered into their session and copied to the owner." },
          },
        });
        return;
      }
      if (msg.method === "tools/list") { send({ jsonrpc: "2.0", id: msg.id, result: { tools: TOOLS } }); return; }
      if (msg.method === "tools/call") {
        const result = await call(String(msg.params?.name), msg.params?.arguments || {});
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown method " + msg.method } });
    } catch (e) {
      send({ jsonrpc: "2.0", id: msg.id, result: { isError: true, content: [{ type: "text", text: String((e as Error).message || e) }] } });
    }
  })();
});
