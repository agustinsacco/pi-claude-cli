import { describe, expect, it } from "vitest";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";

// The suite once wrote 3,500 files to the real ~/.pi/agent/pi-claude-cli.
describe("test environment", () => {
  it("keeps provider state out of the user's agent directory", () => {
    const dir = process.env.PI_CLAUDE_CLI_STATE_DIR ?? "";
    expect(dir).not.toBe("");
    expect(realpathSync(dir).startsWith(realpathSync(tmpdir()))).toBe(true);
    expect(dir.startsWith(join(homedir(), ".pi"))).toBe(false);
  });

  it("restores the isolated state dir after a test removes it", () => {
    delete process.env.PI_CLAUDE_CLI_STATE_DIR;
  });

  it("still has it in the next test", () => {
    expect(process.env.PI_CLAUDE_CLI_STATE_DIR).toBeTruthy();
  });
});
