import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PI_BUBBLEWRAP_PROPOSE_WRITE_BACKEND_ID, PI_BUBBLEWRAP_WRITE_BACKEND_ID } from "../src/backends/bubblewrap/index.ts";
import { PI_INPROCESS_BACKEND_ID } from "../src/backends/inprocess/index.ts";
import { PI_RPC_READONLY_BACKEND_ID, PiRpcBackend } from "../src/backends/rpc/index.ts";
import { PI_SUBPROCESS_READONLY_BACKEND_ID } from "../src/backends/subprocess/index.ts";
import { createExecutionRuntime } from "../src/index.ts";
import { createFixturePiRuntime } from "./helpers/fixture-pi-runtime.ts";

const README = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  .replaceAll("\r\n", "\n");

test("README API overview prepares a plan with the real RPC backend, offline", async () => {
  const block = /## API overview[\s\S]*?```ts\n([\s\S]*?)```/.exec(README)?.[1];
  assert.ok(block);
  const [preparation, execution] = block.split("// The host may inspect");
  assert.ok(preparation && execution, "example keeps its approval point");
  // Run the documented code up to approval; executing would launch a real Pi.
  const body = preparation.replace(/^import [\s\S]*?;\n/gm, "");
  const { faux, modelRegistry } = await createFixturePiRuntime({
    provider: "example",
    api: "readme-example-api",
    modelId: "review-model",
  });
  const scope = {
    createExecutionRuntime,
    PI_RPC_READONLY_BACKEND_ID,
    PiRpcBackend,
    modelRegistry,
    workspaceRoot: process.cwd(),
    compileOwnedSystemPrompt: () => "README system prompt",
    compileOwnedMessages: () => [
      { role: "user", content: [{ type: "text", text: "README task" }] },
    ],
  };
  const { runtime, prepared } = await new Function(
    ...Object.keys(scope),
    `return (async () => {${body}\nreturn { runtime, prepared }; })();`,
  )(...Object.values(scope));
  try {
    assert.equal(prepared.backendId, "pi-rpc-readonly");
    assert.equal(prepared.snapshot().conversation.systemPrompt, "README system prompt");
    assert.equal(faux.state.callCount, 0);
  } finally {
    await prepared.discard();
    await runtime.dispose();
    modelRegistry.unregisterProvider("example");
  }
});

test("README backend table lists the exported backend IDs", () => {
  const ids = [...README.matchAll(/^\| `(pi-[\w-]+)` \|/gm)].map((match) => match[1]);
  assert.deepEqual(ids, [
    PI_SUBPROCESS_READONLY_BACKEND_ID,
    PI_RPC_READONLY_BACKEND_ID,
    PI_INPROCESS_BACKEND_ID,
    PI_BUBBLEWRAP_WRITE_BACKEND_ID,
    PI_BUBBLEWRAP_PROPOSE_WRITE_BACKEND_ID,
  ]);
});
