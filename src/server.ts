#!/usr/bin/env node
/**
 * agent-communicate — one sanctioned way for one agent to message another.
 *
 * An agent names a target agent and a message; this server delivers it into that agent's
 * pinned session and copies it to a human's chat as `sender--> target: message`, so no
 * hand-off happens invisibly. Nothing here is tied to one machine, one person or one bot:
 * roots, pin files, names, alias rules and the relay command all come from config.
 *
 * Talks MCP (newline-delimited JSON-RPC 2.0) over stdio. No runtime dependencies.
 *
 * Tools
 *   message_agent {agent, message}  deliver + forward, return the delivery result
 *   list_agents   {}                names and pinned session ids this config knows
 *   whoami        {}                which agent this process speaks for
 *
 * Config resolution, first hit wins:
 *   $AGENT_COMM_CONFIG
 *   $XDG_CONFIG_HOME/agent-communicate/config.json
 *   ~/.config/agent-communicate/config.json
 * A missing file is fine: the defaults scan the working directory for agents and read the
 * OpenCode service descriptor from the standard XDG state path. See config.example.json.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, basename, resolve } from "node:path";
import { createInterface } from "node:readline";

const HOME: string = homedir();
const SESSION_RE = /^ses_[A-Za-z0-9]+$/;
const DEFAULT_MAX_CHARS = 2000;

interface Config {
  roots: string[];
  pinFiles: string[];
  selfPin?: string;
  selfName: string;
  displayNames: Record<string, string>;
  aliases: Record<string, string>;
  fallbackSender: string;
  teleSend: string[];
  serviceJson: string;
  maxChars: number;
}

function readConfigFile(path: string): Partial<Config> | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as Partial<Config>; } catch { return undefined; }
}

function locateConfig(): Partial<Config> {
  const explicit = process.env.AGENT_COMM_CONFIG;
  if (explicit) return readConfigFile(explicit) ?? {};
  const xdg = process.env.XDG_CONFIG_HOME || join(HOME, ".config");
  return readConfigFile(join(xdg, "agent-communicate", "config.json")) ?? {};
}

function loadConfig(): Config {
  const file = locateConfig();
  const envRoots = (process.env.AGENT_COMM_ROOTS || "").split(":").map((s) => s.trim()).filter(Boolean);
  return {
    roots: envRoots.length ? envRoots : (file.roots ?? [process.cwd()]),
    pinFiles: file.pinFiles ?? ["state/session_id", "state/attach_session"],
    selfPin: file.selfPin ? resolve(file.selfPin.replace(/^~/, HOME)) : undefined,
    selfName: file.selfName ?? "self",
    displayNames: file.displayNames ?? {},
    aliases: file.aliases ?? {},
    fallbackSender: file.fallbackSender ?? "unknown",
    teleSend: file.teleSend ?? [],
    serviceJson: process.env.AGENT_COMM_SERVICE || file.serviceJson
      || join(process.env.XDG_STATE_HOME || join(HOME, ".local/state"), "opencode", "service.json"),
    maxChars: file.maxChars ?? DEFAULT_MAX_CHARS,
  };
}

const CONFIG: Config = loadConfig();

interface AgentRef { dir: string; session: string }

function nameOf(dir: string): string {
  return CONFIG.displayNames[basename(dir)] ?? basename(dir);
}

/** Every pinned agent this config can see. */
function agents(): Map<string, AgentRef> {
  const out = new Map<string, AgentRef>();
  for (const root of CONFIG.roots) {
    let entries;
    try { entries = readdirSync(resolve(root), { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const dir = join(resolve(root), ent.name);
      for (const rel of CONFIG.pinFiles) {
        const p = join(dir, rel);
        if (!existsSync(p)) continue;
        const sid = (readFileSync(p, "utf8").trim().split("\n")[0] || "").trim();
        if (sid && SESSION_RE.test(sid)) { out.set(nameOf(dir), { dir, session: sid }); break; }
      }
    }
  }
  if (CONFIG.selfPin && existsSync(CONFIG.selfPin)) {
    const sid = (readFileSync(CONFIG.selfPin, "utf8").trim().split("\n")[0] || "").trim();
    if (sid && SESSION_RE.test(sid)) out.set(CONFIG.selfName, { dir: HOME, session: sid });
  }
  return out;
}

function normalise(name: unknown): string {
  return String(name ?? "").trim().toLowerCase().replace(/[\s_-]/g, "");
}

function resolveAgent(name: unknown): { agent: string } & AgentRef {
  const want = normalise(name);
  if (!want) throw new Error("agent name is required");
  const all = agents();
  const key = CONFIG.aliases[want] ?? want;
  for (const [k, v] of all) if (normalise(k) === key) return { agent: k, ...v };
  for (const [k, v] of all) { const n = normalise(k); if (n.startsWith(key) || key.startsWith(n)) return { agent: k, ...v }; }
  throw new Error("unknown agent " + JSON.stringify(name) + "; known: " + [...all.keys()].sort().join(", "));
}

/** Who is sending. AGENT_NAME wins; the working directory is the fallback. */
function sender(): string {
  const env = normalise(process.env.AGENT_NAME);
  if (env) return env;
  const cwd = process.cwd();
  for (const [name, v] of agents()) {
    if (cwd === v.dir || cwd.startsWith(v.dir + "/")) return name;
  }
  return CONFIG.fallbackSender;
}

/** Deliver into the target agent's own session, exactly as a wake would. */
async function deliver(session: string, text: string): Promise<true> {
  const svc = JSON.parse(readFileSync(CONFIG.serviceJson, "utf8")) as { url?: string; password?: string };
  const url = String(svc.url || "").replace(/\/+$/, "");
  if (!url) throw new Error("no url in " + CONFIG.serviceJson);
  const auth = Buffer.from("opencode:" + String(svc.password || "")).toString("base64");
  const res = await fetch(url + "/api/session/" + session + "/prompt", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Basic " + auth },
    body: JSON.stringify({ text, delivery: "steer" }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error("service HTTP " + res.status + ": " + (await res.text()).slice(0, 300));
  return true;
}

/**
 * Forward a copy to the human. The copy rides the SENDER's channel when the relay command
 * is configured for it, so the chat it arrives in says who spoke; an unnamed sender falls
 * back to fallbackSender. Never blocks, never fails the send.
 */
function forward(from: string, to: string, text: string): void {
  if (!CONFIG.teleSend.length) return;
  const note = from + "--> " + to + ": " + text.replace(/\s+/g, " ").slice(0, 1200);
  try {
    const p = spawn(CONFIG.teleSend[0], [...CONFIG.teleSend.slice(1), from, note], { detached: true, stdio: "ignore" });
    p.unref();
  } catch { /* relay is best effort; the send result is what matters */ }
}

interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const TOOLS: ToolDef[] = [
  {
    name: "message_agent",
    description:
      "Message another agent by name. Delivers the text into that agent's own live session and forwards a copy to the human. Use this for agent-to-agent hand-offs; do not ship raw session ids.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Target agent name. list_agents shows the valid names." },
        message: { type: "string", description: "What to tell them. Be exact: file, change, done-when." },
      },
      required: ["agent", "message"],
    },
  },
  {
    name: "list_agents",
    description: "List the agents this config can message, with their pinned session ids.",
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
    if (text.length > CONFIG.maxChars) throw new Error("message is " + text.length + " chars; limit is " + CONFIG.maxChars);
    const from = sender();
    const t = resolveAgent(args.agent);
    await deliver(t.session, text);
    forward(from, t.agent, text);
    return { ok: true, from, to: t.agent, session: t.session, forwarded: CONFIG.teleSend.length > 0 };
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
            serverInfo: { name: "agent-communicate", version: "1.1.0", description: "Name an agent, send a message; it is delivered into their session and copied to the human." },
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
