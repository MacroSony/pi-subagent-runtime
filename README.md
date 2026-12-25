# Pi Subagent Runtime

> A pure execution kernel for caller-prepared Pi agents.

**Status:** Experimental prerelease. The API may change before v0.1.0.

**Tested hosts:** Pi 0.87.0, Pi 1.0.x (development SDK 1.0.2) and Pi 1.11.0, Node.js 22.19+. Pi SDK peers stay unrestricted (`*`); other host versions are not verified. The Bubblewrap backends require Linux with `bwrap`.

Pi Subagent Runtime lets another extension or application execute an exact,
caller-compiled Pi conversation through an explicitly selected backend.

It does not discover agents, construct task prompts, choose a backend, register
a model-callable tool, or own workflows and UI.

## The boundary

```text
Pi Forge / review tool / workflow engine / custom host
        owns prompts, policy, approval, orchestration, UI
                              |
                              v
                 Pi Subagent Runtime
        owns preflight, preparation mediation, sealing,
               lifecycle, cancellation, receipts
                              |
                              v
             subprocess / RPC / sandbox / remote backend
```

The project targets a narrower gap than a general subagent package:

> Execute a caller-compiled, ordered Pi conversation without reinterpreting it,
> silently weakening its requirements, or overstating the enforced boundary.

## What the runtime provides

- portable execution-intent and prepared-message contracts;
- explicit backend registration and selection;
- capability negotiation before provider transport;
- exact or backend-assisted host compilation;
- runtime-generated conversation and execution fingerprints with sealed-plan
  binding;
- inspectable prepared plans for host-owned approval;
- evented run handles, cancellation, cleanup, and terminal results;
- enforcement receipts that distinguish tool policy from OS isolation;
- Linux Bubblewrap writers for direct git-backed edits and experimental reviewable proposals;
- reusable backend conformance tests.

An enforcement receipt is a backend attestation. The runtime validates
consistency, but callers remain responsible for trusting backend
implementations.

Backend cleanup failures can be retried by explicitly calling `dispose()` again
(one pass per call, no background retry). Failed per-run/discard cleanup remains
an error: a successful backend retry does not certify its recovery. Hosts must
surface final cleanup errors rather than promise unconditional release.

## What it does not provide

- a `subagent` tool or Pi command;
- agent personas, Markdown discovery, or prompt defaults;
- task-to-prompt construction or context inheritance;
- model routing or backend fallback;
- batch queues, background jobs, workflows, retries, or scheduling;
- broad worktree, container, or remote policy;
- approval UI, viewers, persistence, or product-specific artifacts.

Hosts and separately versioned backends may provide those features.

## Installation

Install the current prerelease by its exact version in production integrations:

```sh
npm install @zihanw/pi-subagent-runtime@0.1.0-beta.6
```

The portable `core`, `runtime`, and `testing` entry points contain no Pi SDK
imports. Pi core packages are wildcard optional peers: the process-backend
entry points use the modules supplied by the running Pi host instead of
installing a private, version-pinned copy. Exact Pi versions remain development
fixtures for reproducible verification, while backend startup checks the
runtime capabilities needed for authenticated exact preparation. Backend
options accept a minimal structural model-registry surface, so linked hosts are
not type-branded by the runtime's development Pi version.

## API overview

Preparation is two-phase because some exact Pi prompt inputs are available only
inside the backend's prompt lifecycle. In this example the host supplies
`modelRegistry` (for example `ctx.modelRegistry` in a Pi extension), an absolute
`workspaceRoot`, and the two `compileOwned*` functions:

```ts
import { createExecutionRuntime } from "@zihanw/pi-subagent-runtime";
import {
  PI_RPC_READONLY_BACKEND_ID,
  PiRpcBackend,
} from "@zihanw/pi-subagent-runtime/backends/rpc";

const runtime = createExecutionRuntime();
runtime.registerBackend(new PiRpcBackend({ modelRegistry, cwd: workspaceRoot }));
const preparationController = new AbortController();

const prepared = await runtime.prepare({
  backendId: PI_RPC_READONLY_BACKEND_ID, // "pi-rpc-readonly"
  signal: preparationController.signal,
  intent: {
    model: { provider: "example", id: "review-model" },
    thinkingLevel: "medium", // required; the model must support it
    requestedTools: ["read", "grep", "find", "ls"],
    access: {
      level: "read-only",
      executionBoundary: "shared-user",
      workspaces: [{ handle: "workspace", mode: "read-only" }],
      workingDirectory: { workspaceHandle: "workspace", path: "." },
      network: "allow",
    },
    limits: { timeoutMs: { value: 60_000, enforcement: "best-effort" } },
  },
  compile: async (promptRuntime, acceptedPreflight) => ({
    systemPrompt: compileOwnedSystemPrompt({
      promptRuntime,
      toolCatalog: acceptedPreflight.toolCatalog,
    }),
    messages: compileOwnedMessages(),
  }),
});

// The host may inspect prepared.snapshot() and obtain approval here.
const run = runtime.execute(prepared);
const result = await run.result;
```

If the registry does not expose its `ModelRuntime`, pass `modelRuntime` in the
backend options as well; construction fails otherwise.

The API is experimental and may change before v0.1.0. Its important invariants
are:

- the host owns compilation;
- the host compiler receives a cloned, validated accepted preflight;
- the backend is selected explicitly;
- the runtime computes and binds the execution fingerprint;
- faithful materialization of the compiled conversation is a required backend
  invariant tested by the conformance suite;
- unsupported guarantees are rejected before provider transport.

The optional preparation signal covers preflight and backend-assisted
preparation only. The runtime relays it to the backend, removes its listener
when `prepare()` settles, and does not let a later abort control an already
prepared run. Execution cancellation remains explicit through
`RunHandle.cancel()`.

The runtime can detect mutation of its sealed plan and inconsistent receipts.
It cannot prove that a malicious backend sent the same content to a provider,
so backend trust remains explicit.

## Simple in-process continuation

Only `PiInProcessBackend` advertises continuation. Opt in on the first intent with
`continuation: { retain: true }`; a successful result returns an opaque
`continuationId`. The next intent uses `continuation: { retain: true, id }` and its
compiler receives a third `continuation.history` argument containing the complete
approved history. Return that history plus exactly one new user task. Preparation
seals and approves that full conversation before the same in-memory `AgentSession`
is allowed a second provider request:

```ts
const first = await runtime.prepare({ ...request, intent: { ...intent,
  continuation: { retain: true },
} });
const firstResult = await runtime.execute(first).result;
if (firstResult.status === "completed" && firstResult.continuationId) {
  const next = await runtime.prepare({
    ...request,
    intent: { ...intent, continuation: { retain: true, id: firstResult.continuationId } },
    compile: async (runtime, preflight, continuation) => ({
      systemPrompt: continuation!.history.systemPrompt,
      messages: [...continuation!.history.messages, {
        role: "user", content: [{ type: "text", text: "The next task" }],
      }],
    }),
  });
  await runtime.execute(next).result;
  await runtime.releaseContinuation(firstResult.continuationId);
}
```

This is memory-only and local to the backend instance. It does not support restart
recovery, changed model/profile/system/tools/cwd, fork/steer, concurrent turns, or
process backends. Unsupported backends reject the intent before provider transport.

## Built-in backends

There is no default backend and no fallback: the host registers each backend it
wants and names one in every `prepare()` call.

| Backend ID | Class (entry point) | Use |
| --- | --- | --- |
| `pi-subprocess-readonly` | `PiSubprocessBackend` (`backends/subprocess`) | Read-only run in a fresh Pi process |
| `pi-rpc-readonly` | `PiRpcBackend` (`backends/rpc`) | Same scope, over Pi's RPC protocol |
| `pi-inprocess` | `PiInProcessBackend` (`backends/inprocess`) | Runs in the host process: host-registered providers, continuation |
| `pi-bwrap-write` | `PiBubblewrapWriteBackend` (`backends/bubblewrap`) | Optional, Linux: sandboxed direct workspace edits |
| `pi-bwrap-propose-write` | `PiBubblewrapBackend` (`backends/bubblewrap`) | Experimental, Linux: sandboxed edits to a copy, applied only on request |

### Process backends

The first backend, available at
`@zihanw/pi-subagent-runtime/backends/subprocess`, adapts Pi Forge's hybrid
implementation: Pi-SDK-backed preparation behind a provider gate, followed by
execution in a fresh Pi subprocess through the trusted prepared-message
bridge. It preserves bounded sanitized reporting, cancellation draining with
TERM-to-KILL escalation, and honest `shared-user` enforcement receipts.

The second backend, available at
`@zihanw/pi-subagent-runtime/backends/rpc`, launches a fresh `pi --mode rpc`
process per execution. It uses Pi's documented strict-LF JSONL protocol for
the marker prompt, lifecycle events, abort, and settlement, while sharing the
same SDK-backed preparation gate and the same trusted prepared-message bridge
as the subprocess backend. Both backends seal the identical compiled
conversation (equal conversation fingerprints) with distinct backend-bound
execution fingerprints. RPC process reuse, resume, fork, steering, and durable
sessions remain outside the initial scope.

Cancellation uses the documented RPC `abort` command first and escalates to
bounded TERM-to-KILL process termination when the run does not settle.

Both initial process backends report a shared-user boundary unless a separate
sandbox implementation launches the entire process under stronger
enforcement.

### In-process backend

`PiInProcessBackend` takes the same `modelRegistry`, `cwd`, and optional
`modelRuntime`. It executes the prepared `AgentSession` itself, so providers
registered only in the host's model runtime work without being loaded in a child
process. It accepts `read-only` or `workspace-write` access; `bash` also needs
`workspace-write` and `allowProcess: true`. The tool allowlist is its only
restriction: it has no process or OS isolation. Use `pi-bwrap-write` when writes
need a sandbox.

### Custom providers and `onPayload`

All built-in backends prepare through a Pi session and hold its provider request
until approval. That hold runs inside Pi's `onPayload` stream option. A custom
`streamSimple` provider must therefore await `options.onPayload` before sending,
let its errors stop the request, and use any payload it returns. Pi's built-in
APIs already await it. A provider that skips it is **not gated**: preparation
alone can send a request, before approval and even if the plan is then discarded.
The runtime does not detect this.

## Bubblewrap write-through writer

On Linux with a verified `bwrap` binary, the
`@zihanw/pi-subagent-runtime/backends/bubblewrap` entry point provides
`pi-bwrap-write` through `PiBubblewrapWriteBackend`. It accepts one writable
workspace at its root and runs Pi plus `bash` in a closed Bubblewrap namespace.
The real workspace is its only writable host mount, so edits appear immediately
while unrelated host paths and environment variables remain unavailable.

This mode deliberately uses git rather than a runtime apply protocol. Preflight
requires a git work tree by default and warns when it is dirty; set
`allowNonGitWorkspace: true` only when the host accepts direct writes without
that recovery boundary. A non-symlink top-level `.git` entry is overlaid
read-only so the child cannot mutate local repository metadata. Review or
revert the resulting files with normal git tooling after the run.

The child starts with `--clearenv`; pass static variables through `env`,
selected-model variables through `envForModel`, and an optional resolved model
credential through `apiKeyForModel` (forwarded as Pi's `--api-key`). Nothing is
inherited from the host environment. The backend requires `workspace-write`, one read-write root workspace, an isolated
boundary, `network: allow`, and `allowProcess: true`.

## Bubblewrap proposal writer

On Linux with a verified `bwrap` binary, the experimental
`@zihanw/pi-subagent-runtime/backends/bubblewrap` entry point provides
`pi-bwrap-propose-write`. It accepts exactly one writable workspace at its
root, runs Pi plus `bash` in Bubblewrap, and mounts a private copy of that
workspace instead of the original. This lets a writer edit files and run tests
without changing the host workspace during the agent run.

After a collectable terminal run, `result.workspaceChanges` holds the
path-sorted, bounded diff/manifest and the opaque proposal reference. The
host can either pass that reference in a fresh intent’s `workspaceProposal`
field for another review/fix turn, discard it, or explicitly apply it through
the same `PiBubblewrapBackend` instance:

```ts
if (result.status === "completed") {
  const changeSet = result.workspaceChanges?.[0];
  if (changeSet && approve(changeSet, result.output.text)) {
    const applied = await bubblewrapBackend.applyProposal(changeSet);
    // Handle applied, conflicted, busy, unavailable, or failed explicitly.
  }
}
```

`conflicted` means the original or retained proposal changed before apply and
no apply write was made. Apply is deliberately check-then-apply rather than a
filesystem transaction: hosts must serialize other source-workspace writers,
and a non-conflict `failed` result may be partially applied.

## Host independence

The runtime works from its published package surface alone.
[`examples/independent-host/`](./examples/independent-host/) contains a
complete minimal host — its own profile format, prompt compiler, approval
gate, and cancellation — driving both process backends with plan, receipt,
and report parity. The example is exercised directly by
`tests/independent-host.test.ts` (scripted children) and
`tests/independent-host.e2e.test.ts` (real `pi` children when a CLI is
available), so it cannot drift from the shipped API.

## Architecture and implementation plan

See [architecture.md](./architecture.md) for the maintained package map,
execution flow, and planned backend architecture. [VISION.md](./VISION.md)
records ownership boundaries, contract direction, backend semantics, safety
terminology, the first implementation sequence, and v0.1 completion criteria.

## Relationship to Pi Forge

The runtime was extracted from the experimental subagent adapter in
[`@zihanw/pi-forge`](https://github.com/MacroSony/pi-forge).

Pi Forge remains responsible for profiles, prompt stacks, trusted compiler
extensions, project trust, approval, and UI. It compiles through the runtime,
inspects the sealed plan, and executes it through an explicitly selected
backend.
