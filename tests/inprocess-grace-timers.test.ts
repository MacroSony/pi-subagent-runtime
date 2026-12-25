import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";

import { createFixturePiRuntime } from "./helpers/fixture-pi-runtime.ts";
import type { ExecutionIntent, PreparedConversation } from "../src/core/index.ts";
import { createExecutionRuntime } from "../src/runtime/index.ts";
import {
  PI_INPROCESS_BACKEND_ID,
  PiInProcessBackend,
} from "../src/backends/inprocess/index.ts";

const PROVIDER = "pi-subagent-runtime-grace-timer-fixture";
const MODEL_ID = "fixture-model";
const API = "pi-subagent-runtime-grace-timer-api";
const GRACE_MS = 3_000;

function intent(): ExecutionIntent {
  return {
    model: { provider: PROVIDER, id: MODEL_ID },
    thinkingLevel: "high",
    requestedTools: [],
    access: {
      level: "read-only",
      executionBoundary: "shared-user",
      workspaces: [{ handle: "project", mode: "read-only" }],
      workingDirectory: { workspaceHandle: "project", path: "." },
      network: "allow",
      allowProcess: false,
    },
    limits: { timeoutMs: { value: 30_000, enforcement: "best-effort" } },
  };
}

function conversation(): PreparedConversation {
  return {
    systemPrompt: "You are the grace-timer fixture worker.",
    messages: [{ role: "user", content: [{ type: "text", text: "Answer once." }] }],
  };
}

/**
 * Tracks the 3 s cleanup grace timers that are still pending. `delayMs`
 * shortens them so the timeout path can be exercised without a real 6 s wait.
 */
function trackGraceTimers(delayMs = GRACE_MS) {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const pending = new Set<unknown>();
  const counts = { started: 0, fired: 0 };
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== GRACE_MS) return originalSet(callback, ms, ...args);
    counts.started += 1;
    const handle = originalSet(() => {
      pending.delete(handle);
      counts.fired += 1;
      callback(...args);
    }, delayMs);
    pending.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: NodeJS.Timeout) => {
    pending.delete(handle);
    originalClear(handle);
  }) as typeof clearTimeout;
  return {
    counts,
    pending,
    restore() {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
      for (const handle of pending) originalClear(handle as NodeJS.Timeout);
    },
  };
}

async function fixture() {
  const { faux, modelRegistry } = await createFixturePiRuntime({
    provider: PROVIDER,
    api: API,
    modelId: MODEL_ID,
  });
  const backend = new PiInProcessBackend({ modelRegistry, cwd: process.cwd() });
  const runtime = createExecutionRuntime();
  runtime.registerBackend(backend);
  const prepare = () =>
    runtime.prepare({
      backendId: PI_INPROCESS_BACKEND_ID,
      intent: intent(),
      compile: async () => conversation(),
    });
  return { faux, backend, runtime, prepare };
}

test("finished, discarded, and cancelled runs leave no pending grace timer", async () => {
  const { faux, backend, runtime, prepare } = await fixture();
  const timers = trackGraceTimers();
  try {
    faux.setResponses([fauxAssistantMessage("done")]);
    assert.equal((await runtime.execute(await prepare()).result).status, "completed");
    assert.equal(timers.counts.started, 1, "stop() starts a grace timer");
    assert.equal(timers.pending.size, 0, "completed run");

    faux.setResponses([fauxAssistantMessage("never executed")]);
    await (await prepare()).discard();
    assert.equal(timers.counts.started, 2);
    assert.equal(timers.pending.size, 0, "discarded preparation");

    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    faux.setResponses([
      (_context, options) =>
        new Promise<ReturnType<typeof fauxAssistantMessage>>((_resolve, reject) => {
          started();
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    ]);
    const run = runtime.execute(await prepare());
    await providerStarted;
    await run.cancel("test cancellation");
    assert.equal((await run.result).status, "cancelled");
    assert.equal(timers.counts.started, 4, "terminate and stop each start one");
    assert.equal(timers.pending.size, 0, "cancelled run");
    assert.equal(timers.counts.fired, 0);
  } finally {
    await runtime.dispose();
    await backend.dispose();
    timers.restore();
  }
});

test("a provider that ignores abort is still released by both grace timeouts", async () => {
  const { faux, backend, runtime, prepare } = await fixture();
  const timers = trackGraceTimers(40);
  let release!: (message: ReturnType<typeof fauxAssistantMessage>) => void;
  try {
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    faux.setResponses([
      () =>
        new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => {
          release = resolve;
          started();
        }),
    ]);
    const run = runtime.execute(await prepare());
    await providerStarted;
    await run.cancel("stubborn provider");
    const result = await run.result;
    assert.equal(result.status, "cancelled");
    if (result.status === "cancelled") assert.equal(result.reason, "stubborn provider");
    assert.deepEqual(timers.counts, { started: 2, fired: 2 });
    assert.equal(timers.pending.size, 0);
  } finally {
    release?.(fauxAssistantMessage("late"));
    await runtime.dispose();
    await backend.dispose();
    timers.restore();
  }
});
