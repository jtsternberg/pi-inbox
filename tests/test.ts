import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDirPoller, createPoller, formatDirMessage, forUs, inject } from "../index.ts";

const ctx = (idle: boolean) => ({ isIdle: () => idle }) as any;
const quiet = () => {};

// idle: plain user message; streaming: steer mode is mandatory
{
  const calls: any[][] = [];
  const pi = { sendUserMessage: (...args: any[]) => void calls.push(args) };
  inject(pi as any, true, "hi");
  inject(pi as any, false, "mid-run");
  assert.deepEqual(calls, [["hi"], ["mid-run", { deliverAs: "steer" }]]);
}

// our own messages are never re-injected
{
  const own = { id: "1", body: "x", sender_name: "me", sender_surface_id: "S1" };
  const other = { id: "2", body: "y", sender_name: "you", sender_surface_id: "S2" };
  assert.deepEqual(forUs([own, other], "S1"), [other]);
}

// one claim in flight at a time, and one injection per claim
{
  const calls: any[][] = [];
  const rpcCalls: string[] = [];
  let release: (v: unknown) => void = () => {};
  const slow = new Promise((r) => (release = r));
  const pi = { sendUserMessage: (...args: any[]) => void calls.push(args) };
  const poller = createPoller(pi as any, {
    surface: "S1",
    key: "k",
    stderr: quiet,
    call: (method) => {
      rpcCalls.push(method);
      if (method !== "agent.message.claim") return Promise.resolve({ read: [] });
      return slow;
    },
  });
  const first = poller.poll(ctx(true));
  const second = poller.poll(ctx(true));
  assert.equal(first, second, "second poll must reuse the in-flight claim");
  release({ messages: [{ id: "m", body: "go", sender_name: "boss", sender_surface_id: "S2" }], text: "text" });
  assert.equal(await first, 1);
  assert.deepEqual(rpcCalls.filter((m) => m === "agent.message.claim").length, 1);
  assert.deepEqual(calls, [["text"]]);
}

// a failed claim is reported once and does not throw
{
  const lines: string[] = [];
  const poller = createPoller({ sendUserMessage: () => {} } as any, {
    surface: "S1",
    key: "k",
    stderr: (l) => void lines.push(l),
    call: () => Promise.reject(new Error("socket down")),
  });
  assert.equal(await poller.poll(ctx(true)), 0);
  assert.equal(await poller.poll(ctx(true)), 0);
  assert.equal(lines.length, 1);
}

// formatDirMessage advertises a reply address only when the sender gave one
{
  assert.match(formatDirMessage({ id: "1", from: "boss", body: "hi", reply_to: "S9" }), /--to S9/);
  assert.doesNotMatch(formatDirMessage({ id: "1", from: "boss", body: "hi" }), /--to /);
}

// directory bus: each file is injected exactly once, even across restarts
{
  const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
  const inbox = join(dir, "in", "sess");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(
    join(inbox, `1-${randomUUID()}.json`),
    JSON.stringify({ id: "m1", from: "boss", body: "hello", reply_to: "S1" }),
  );
  const calls: any[][] = [];
  const pi = { sendUserMessage: (...args: any[]) => void calls.push(args) };
  const poller = createDirPoller(pi as any, { dir: inbox, sessionId: "sess", stderr: quiet });
  assert.equal(await poller.poll(ctx(false)), 1);
  assert.equal(await poller.poll(ctx(false)), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], formatDirMessage({ id: "m1", from: "boss", body: "hello", reply_to: "S1" }));
  assert.deepEqual(calls[0][1], { deliverAs: "steer" }, "streaming sessions get steer");

  // a message addressed back to us (our own reply) is consumed, not injected
  writeFileSync(
    join(inbox, `2-${randomUUID()}.json`),
    JSON.stringify({ id: "m2", from: "me", body: "my own reply", reply_to: "sess" }),
  );
  assert.equal(await poller.poll(ctx(true)), 0);
  assert.equal(calls.length, 1);
  rmSync(dir, { recursive: true, force: true });
}

// a malformed file is parked, not left to wedge the queue behind it
{
  const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
  const inbox = join(dir, "in", "sess");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "1-bad.json"), "{not json");
  writeFileSync(join(inbox, "2-good.json"), JSON.stringify({ id: "g", from: "boss", body: "still here" }));
  const calls: any[][] = [];
  const bad: string[] = [];
  const poller = createDirPoller({ sendUserMessage: (...a: any[]) => void calls.push(a) } as any, {
    dir: inbox,
    sessionId: "sess",
    stderr: (l) => void bad.push(l),
  });
  assert.equal(await poller.poll(ctx(true)), 1, "the good message behind the bad one is delivered");
  assert.equal(bad.length, 1);
  assert.deepEqual(
    readdirSync(inbox).sort(),
    ["1-bad.json.bad", "2-good.json.done"],
    "bad file renamed, good file consumed",
  );
  assert.equal(await poller.poll(ctx(true)), 0, "and it is skipped, not re-parked");
  assert.equal(bad.length, 1, "no second complaint for the same parked file");
  assert.deepEqual(readdirSync(inbox).sort(), ["1-bad.json.bad", "2-good.json.done"], "name unchanged");
  rmSync(dir, { recursive: true, force: true });
}

// a batch is checked for idleness per message: the first injection starts a turn
{
  const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
  const inbox = join(dir, "in", "sess");
  mkdirSync(inbox, { recursive: true });
  for (const n of [1, 2])
    writeFileSync(join(inbox, `${n}.json`), JSON.stringify({ id: `m${n}`, from: "boss", body: `m${n}` }));
  const calls: any[][] = [];
  let idle = true;
  const poller = createDirPoller({ sendUserMessage: (...a: any[]) => {
    calls.push(a);
    idle = false; // the first send starts a turn
  } } as any, { dir: inbox, sessionId: "sess", stderr: quiet });
  assert.equal(await poller.poll({ isIdle: () => idle } as any), 2);
  assert.equal(calls[0].length, 1, "first message sent while idle");
  assert.deepEqual(calls[1][1], { deliverAs: "steer" }, "second message must steer, not be rejected");
  rmSync(dir, { recursive: true, force: true });
}

// a batch steers even when isIdle() never observes the turn the first message started
{
  const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
  const inbox = join(dir, "in", "sess");
  mkdirSync(inbox, { recursive: true });
  for (const n of [1, 2])
    writeFileSync(join(inbox, `${n}.json`), JSON.stringify({ id: `m${n}`, from: "boss", body: `m${n}` }));
  const calls: any[][] = [];
  const poller = createDirPoller({ sendUserMessage: (...a: any[]) => void calls.push(a) } as any, {
    dir: inbox,
    sessionId: "sess",
    stderr: quiet,
  });
  // A Pi that rejects a streamed send without deliverAs, and whose isIdle() lags.
  assert.equal(await poller.poll(ctx(true)), 2);
  assert.deepEqual(calls[1][1], { deliverAs: "steer" }, "steer does not depend on isIdle() timing");
  rmSync(dir, { recursive: true, force: true });
}

// an injection failure leaves the message queued: only unparseable bodies are parked
{
  const dir = mkdtempSync(join(tmpdir(), "pi-inbox-"));
  const inbox = join(dir, "in", "sess");
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "1.json"), JSON.stringify({ id: "m1", from: "boss", body: "retry me" }));
  const lines: string[] = [];
  const poller = createDirPoller(
    {
      sendUserMessage: () => {
        throw new Error("pi rejected the message");
      },
    } as any,
    { dir: inbox, sessionId: "sess", stderr: (l) => void lines.push(l) },
  );
  assert.equal(await poller.poll(ctx(true)), 0, "nothing was delivered");
  assert.equal(lines.length, 1, "the failure is reported");
  assert.deepEqual(readdirSync(inbox), ["1.json"], "still queued for the next tick");
  rmSync(dir, { recursive: true, force: true });
}

console.log("ok");
