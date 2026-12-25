import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

/** Scope directory leak assertions to this test file, not other running hosts. */
export function isolateTempDirectory(): void {
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const previous = process.env[key];
  const root = mkdtempSync(join(tmpdir(), "pi-runtime-test-"));
  process.env[key] = root;
  after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    rmSync(root, { recursive: true, force: true });
  });
}
