import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { MemberTurnQueue } from "../src/teams/member-turn-queue.ts";

function deferredTurn() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return { promise, resolve, reject };
}

function setup(maxConcurrency: number, maxBatchSize?: number) {
  const turns: { member: string; messages: readonly string[]; signal: AbortSignal; completion: ReturnType<typeof deferredTurn> }[] = [];
  const queue = new MemberTurnQueue<string>({
    members: ["a", "b", "c", "idle"],
    maxConcurrency,
    ...(maxBatchSize === undefined ? {} : { maxBatchSize }),
    execute(member, messages, signal) {
      const completion = deferredTurn();
      turns.push({ member, messages, signal, completion });
      return completion.promise;
    },
  });
  const started = () => turns.map(({ member, messages }) => [member, messages]);
  const close = () => {
    queue.close();
    for (const { completion } of turns) completion.resolve();
  };
  return { queue, turns, started, close };
}

test("wakes only recipients, caps concurrency, and batches each busy member's messages in order", async (t) => {
  const { queue, turns, started, close } = setup(2);
  t.after(close);

  queue.enqueue("a", "first");
  queue.enqueue("a", "second");
  queue.enqueue("b", "parallel");
  queue.enqueue("c", "waiting");
  queue.enqueue("a", "third");
  await setImmediate();
  assert.deepEqual(started(), [["a", ["first"]], ["b", ["parallel"]]]);

  turns[1]!.completion.resolve();
  await setImmediate();
  assert.deepEqual(started().slice(2), [["c", ["waiting"]]]);

  turns[0]!.completion.reject(new Error("turn failed"));
  await setImmediate();
  assert.deepEqual(started().slice(3), [["a", ["second", "third"]]]);
});

for (const { name, maxBatchSize, limit } of [
  { name: "default", maxBatchSize: undefined, limit: 8 },
  { name: "custom", maxBatchSize: 2, limit: 2 },
  { name: "one message", maxBatchSize: 1, limit: 1 },
]) {
  test(`delivers FIFO chunks with the ${name} batch limit`, async (t) => {
    const { queue, turns, started, close } = setup(1, maxBatchSize);
    t.after(close);
    const backlog = Array.from({ length: limit + 1 }, (_, index) => `message ${index}`);

    queue.enqueue("a", "running");
    for (const message of backlog) queue.enqueue("a", message);
    assert.deepEqual(started(), [["a", ["running"]]]);

    turns[0]!.completion.resolve();
    await setImmediate();
    assert.deepEqual(started(), [["a", ["running"]], ["a", backlog.slice(0, limit)]]);

    turns[1]!.completion.reject(new Error("turn failed"));
    await setImmediate();
    assert.deepEqual(started().slice(2), [["a", backlog.slice(limit)]]);
  });
}

test("close aborts running turns and discards queued messages", async (t) => {
  const { queue, turns, started, close } = setup(2, 1);
  t.after(close);

  queue.enqueue("a", "running");
  queue.enqueue("b", "also running");
  queue.enqueue("a", "next for busy member");
  queue.enqueue("a", "remainder for busy member");
  turns[0]!.completion.resolve();
  await setImmediate();
  queue.enqueue("c", "queued for idle member");
  await setImmediate();
  assert.equal(turns.length, 3);
  assert.ok(turns.slice(1).every(({ signal }) => !signal.aborted));

  queue.close();
  queue.close();
  assert.ok(turns.slice(1).every(({ signal }) => signal.aborted));
  assert.throws(() => queue.enqueue("idle", "too late"), /closed/);

  close();
  await setImmediate();
  assert.deepEqual(started(), [["a", ["running"]], ["b", ["also running"]], ["a", ["next for busy member"]]]);
});

test("rejects unknown recipients without starting a turn", async (t) => {
  const { queue, started, close } = setup(1);
  t.after(close);

  assert.throws(() => queue.enqueue("unknown", "misaddressed"), /Unknown team member: unknown/);
  await setImmediate();
  assert.deepEqual(started(), []);
});

for (const maxBatchSize of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
  test(`rejects invalid batch size ${maxBatchSize}`, () => {
    assert.throws(() => setup(1, maxBatchSize), /batch size must be a positive integer/);
  });
}

for (const maxConcurrency of [0, -1, 1.5, Infinity, NaN]) {
  test(`rejects invalid concurrency ${maxConcurrency}`, () => {
    assert.throws(() => setup(maxConcurrency), /positive integer/);
  });
}
