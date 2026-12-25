import assert from "node:assert/strict";
import test from "node:test";
import {
  createAssistantMessageEventStream,
  InMemoryCredentialStore,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { ExecutionIntent, PreparedConversation } from "../src/core/index.ts";
import { createExecutionRuntime } from "../src/runtime/index.ts";
import {
  PI_INPROCESS_BACKEND_ID,
  PiInProcessBackend,
} from "../src/backends/inprocess/index.ts";

const PROVIDER = "pi-subagent-runtime-stopped-transport-fixture";
const MODEL_ID = "fixture-model";
const API = "pi-subagent-runtime-stopped-transport-api";

function intent(overrides: Partial<ExecutionIntent> = {}): ExecutionIntent {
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
    ...overrides,
  };
}

function conversation(): PreparedConversation {
  return {
    systemPrompt: "You are the stopped-transport fixture worker.",
    messages: [{ role: "user", content: [{ type: "text", text: "Answer once." }] }],
  };
}

/** Awaits onPayload like Pi's built-in APIs, but never looks at the abort signal. */
async function fixture() {
  const stats = { parked: 0, sent: 0, refused: [] as string[] };
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider(PROVIDER, {
    api: API,
    baseUrl: "https://fixture.invalid",
    apiKey: "fixture-key",
    streamSimple: (model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      void (async () => {
        try {
          stats.parked += 1;
          await options?.onPayload?.({ fixture: true }, model);
          stats.sent += 1;
          stream.push({ type: "done", reason: "stop", message });
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          stats.refused.push(errorMessage);
          stream.push({
            type: "error",
            reason: "error",
            error: { ...message, content: [], stopReason: "error", errorMessage },
          });
        }
      })();
      return stream;
    },
    models: [
      {
        id: MODEL_ID,
        name: "Fixture model",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32_000,
        maxTokens: 4_000,
      },
    ],
  });
  const backend = new PiInProcessBackend({
    modelRegistry: new ModelRegistry(modelRuntime),
    cwd: process.cwd(),
  });
  const runtime = createExecutionRuntime();
  runtime.registerBackend(backend);
  const prepare = async (overrides?: Partial<ExecutionIntent>) => {
    const before = stats.parked;
    const prepared = await runtime.prepare({
      backendId: PI_INPROCESS_BACKEND_ID,
      intent: intent(overrides),
      compile: async (_runtime, _preflight, continuation) => ({
        systemPrompt: conversation().systemPrompt,
        messages: [
          ...(continuation?.history.messages ?? []),
          ...conversation().messages,
        ],
      }),
    });
    if (overrides?.continuation?.id === undefined) {
      while (stats.parked === before) await new Promise((resolve) => setTimeout(resolve, 1));
    }
    return prepared;
  };
  return { stats, backend, runtime, prepare };
}

const REFUSED = "Pi preparation was stopped before provider transport.";

test("discarding a prepared run refuses the provider call parked before approval", async () => {
  const { stats, backend, runtime, prepare } = await fixture();
  try {
    await (await prepare()).discard();
    assert.deepEqual(stats, { parked: 1, sent: 0, refused: [REFUSED] });
  } finally {
    await runtime.dispose();
    await backend.dispose();
  }
});

test("disposing the runtime refuses the provider call parked before approval", async () => {
  const { stats, backend, runtime, prepare } = await fixture();
  try {
    await prepare();
    await runtime.dispose();
    await backend.dispose();
    assert.deepEqual(stats, { parked: 1, sent: 0, refused: [REFUSED] });
  } finally {
    await runtime.dispose();
    await backend.dispose();
  }
});

test("approved and continued runs still reach the provider with usage intact", async () => {
  const { stats, backend, runtime, prepare } = await fixture();
  try {
    const first = await runtime.execute(await prepare({ continuation: { retain: true } })).result;
    assert.equal(first.status, "completed");
    assert.equal(first.usage?.tokens?.total, 15);
    const id = first.status === "completed" ? first.continuationId : undefined;
    assert.ok(id);

    // Discarding an unapproved follow-up turn must leave the child usable.
    await (await prepare({ continuation: { id, retain: true } })).discard();
    const second = await runtime.execute(
      await prepare({ continuation: { id, retain: true } }),
    ).result;
    assert.equal(second.status, "completed");
    assert.equal(second.usage?.tokens?.total, 15);
    assert.deepEqual(stats, { parked: 2, sent: 2, refused: [] });
    await runtime.releaseContinuation(id);
  } finally {
    await runtime.dispose();
    await backend.dispose();
  }
});
