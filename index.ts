// Inbound bridge: claim messages addressed to this Pi surface and inject them as user turns.
// Outbound (Pi -> Claude/Codex) already works through hotline; see README.
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface InboxMessage {
  id: string;
  body: string;
  sender_name: string;
  sender_surface_id: string | null;
}

interface ClaimResult {
  messages?: InboxMessage[];
  text?: string;
}

export type Rpc = (method: string, params: unknown) => Promise<unknown>;

function rpc(method: string, params: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile("cmux", ["rpc", method, JSON.stringify(params)], { timeout: 10_000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim()));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`cmux rpc ${method}: non-JSON reply: ${stdout.trim().slice(0, 200)}`));
      }
    });
  });
}

/** Drop messages we sent ourselves so a self-addressed message cannot loop back. */
export function forUs(messages: InboxMessage[], surface: string): InboxMessage[] {
  return messages.filter((m) => m.sender_surface_id !== surface);
}

/** Pi rejects sendUserMessage while streaming unless the delivery mode is named. */
export function inject(pi: Pick<ExtensionAPI, "sendUserMessage">, idle: boolean, text: string): void {
  if (idle) pi.sendUserMessage(text);
  else pi.sendUserMessage(text, { deliverAs: "steer" });
}

export interface PollerOptions {
  surface: string;
  key: string;
  intervalMs?: number;
  call?: Rpc;
  stderr?: (line: string) => void;
}

export interface Poller {
  start(ctx: ExtensionContext): void;
  stop(): void;
  /** Claim once and inject. Returns how many messages reached the agent. */
  poll(ctx: ExtensionContext): Promise<number>;
}

export function createPoller(pi: Pick<ExtensionAPI, "sendUserMessage">, opts: PollerOptions): Poller {
  const call = opts.call ?? rpc;
  const intervalMs = opts.intervalMs ?? 2000;
  const stderr = opts.stderr ?? ((line) => process.stderr.write(`pi-inbox: ${line}\n`));
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<number> | undefined;
  const reported = new Set<string>();

  // One claim at a time: a slow claim must not be raced by the next tick, or the
  // same batch could be injected twice.
  async function claimOnce(ctx: ExtensionContext): Promise<number> {
    const reply = (await call("agent.message.claim", {
      surface_id: opts.surface,
      via: "pi",
      poller_key: opts.key,
    })) as ClaimResult;
    const mine = forUs(reply.messages ?? [], opts.surface);
    if (mine.length === 0) return 0;
    inject(pi, ctx.isIdle(), reply.text || mine.map((m) => m.body).join("\n\n"));
    // claim() marks delivered; read_at is what the cmux inbox UI shows as handled.
    call("agent.message.mark_read", { surface_id: opts.surface, ids: mine.map((m) => m.id) }).catch(
      () => {},
    );
    return mine.length;
  }

  function poll(ctx: ExtensionContext): Promise<number> {
    if (!inFlight) {
      inFlight = claimOnce(ctx)
        .catch((err) => {
          const line = err instanceof Error ? err.message : String(err);
          if (!reported.has(line)) {
            reported.add(line);
            stderr(`claim failed (${line})`);
          }
          return 0;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }
    return inFlight;
  }

  return {
    start(ctx) {
      this.stop();
      void poll(ctx);
      timer = setInterval(() => void poll(ctx), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    poll,
  };
}

export interface DirMessage {
  id: string;
  from: string;
  body: string;
  /** The sender's own session id, when it had one. Replying to it comes back to the sender. */
  reply_to?: string | null;
  created_at?: number;
}

/** Text the agent sees for a message that came off the directory bus. */
export function formatDirMessage(msg: DirMessage): string {
  return [
    `[inbox] from ${msg.from}`,
    // Only advertise a reply address we actually have; a wrong one sends the reply to ourselves.
    ...(msg.reply_to
      ? [`Reply with: pi-inbox-send --to ${msg.reply_to} --from pi "<text>"`]
      : ["(No reply address: the sender is not a registered Pi session. Do not guess one.)"]),
    "---",
    msg.body,
    "---",
  ].join("\n");
}

export interface DirPollerOptions {
  dir: string;
  sessionId: string;
  intervalMs?: number;
  stderr?: (line: string) => void;
}

/** Directory bus: messages are JSON files another process dropped in `dir`. */
export function createDirPoller(
  pi: Pick<ExtensionAPI, "sendUserMessage">,
  opts: DirPollerOptions,
): Poller {
  const intervalMs = opts.intervalMs ?? 1000;
  const stderr = opts.stderr ?? ((line) => process.stderr.write(`pi-inbox: ${line}\n`));
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<number> | undefined;

  async function drain(ctx: ExtensionContext): Promise<number> {
    let names: string[];
    try {
      names = await readdir(opts.dir);
    } catch {
      return 0; // no inbox dir yet
    }
    let count = 0;
    let started = false; // an earlier message in THIS batch may already have begun a turn
    for (const name of names.sort()) {
      if (name.startsWith(".") || name.endsWith(".done") || name.endsWith(".bad")) continue;
      const file = join(opts.dir, name);
      let msg: DirMessage;
      try {
        msg = JSON.parse(await readFile(file, "utf8")) as DirMessage;
      } catch (err) {
        // Park a body we cannot parse, or it is re-read and re-failed every tick. Only
        // parse errors: an injection failure must leave the message queued for a retry.
        await rename(file, `${file}.bad`).catch(() => {});
        stderr(`bad message ${name} (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      // Our own reply routed back to us: consume it, do not turn it into a turn.
      if (msg.reply_to === opts.sessionId) {
        await rename(file, `${file}.done`);
        continue;
      }
      // The first message may start a turn, and isIdle() is not guaranteed to have flipped
      // before the next one is sent, so anything after the first in a batch must steer.
      inject(pi, !started && ctx.isIdle(), formatDirMessage(msg));
      started = true;
      await rename(file, `${file}.done`);
      count++;
    }
    return count;
  }

  function poll(ctx: ExtensionContext): Promise<number> {
    inFlight ??= drain(ctx)
      .catch((err) => {
        stderr(`inbox drain failed (${err instanceof Error ? err.message : String(err)})`);
        return 0;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  }

  return {
    start(ctx) {
      this.stop();
      void poll(ctx);
      timer = setInterval(() => void poll(ctx), intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    poll,
  };
}

export function inboxRoot(): string {
  return process.env.PI_INBOX_ROOT || join(homedir(), ".agents-inbox");
}

/** Publish this session so senders can address it; returns the registry file path. */
async function register(ctx: ExtensionContext, surface: string | undefined): Promise<string> {
  const root = inboxRoot();
  const sessionId = ctx.sessionManager.getSessionId();
  const file = join(root, "registry", `${sessionId}.json`);
  await mkdir(join(root, "registry"), { recursive: true });
  await mkdir(join(root, "in", sessionId), { recursive: true });
  await writeFile(
    file,
    JSON.stringify(
      {
        session_id: sessionId,
        name: process.env.PI_INBOX_NAME || basename(ctx.cwd),
        cwd: ctx.cwd,
        pid: process.pid,
        cmux_surface_id: surface ?? null,
        updated_at: Date.now(),
      },
      null,
      2,
    ),
  );
  return file;
}

export default function (pi: ExtensionAPI) {
  const surface = process.env.CMUX_SURFACE_ID;
  const pollers: Poller[] = [];
  let registryFile: string | undefined;

  pi.on("session_start", async (_event, ctx) => {
    // cmux bus: `cmux agent message` already queues; we do the claim + inject half.
    if (surface && process.env.CMUX_PI_HOOKS_DISABLED !== "1") {
      const poller = createPoller(pi, {
        surface,
        // A newer Pi on the same surface supersedes the older poller's claims.
        key: process.env.PI_SESSION_ID ?? `pid-${process.pid}`,
      });
      poller.start(ctx);
      pollers.push(poller);
    }
    // Directory bus: covers Pi in a plain terminal, tmux, or over ssh.
    const sessionId = ctx.sessionManager.getSessionId();
    const dirPoller = createDirPoller(pi, { dir: join(inboxRoot(), "in", sessionId), sessionId });
    dirPoller.start(ctx);
    pollers.push(dirPoller);
    registryFile = await register(ctx, surface).catch((err: Error) => {
      process.stderr.write(`pi-inbox: registry write failed (${err.message})\n`);
      return undefined;
    });
  });

  pi.on("session_shutdown", async () => {
    for (const poller of pollers.splice(0)) poller.stop();
    if (registryFile) await rm(registryFile, { force: true });
    registryFile = undefined;
  });
}
