import { describe, expect, it } from "vitest";
import { cliLoginCommand } from "../src/lib/cliLogin";

// Seeded random-click / UX-order: simulate user clicking Test on CLIs in
// random order; banner must show verified command or honest no-command.
describe("cliLogin random-click UX order", () => {
  it("200 seeded clicks never guess a login command", () => {
    const ids = ["claude","codex","cursor-agent","copilot","kimi","grok","opencode","antigravity","pi","qwen","aider","unknown-cli"];
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 200; i++) {
      const id = ids[Math.floor(rand() * ids.length)];
      const cmd = cliLoginCommand(id);
      if (["qwen","aider","unknown-cli"].includes(id)) expect(cmd).toBeUndefined();
      else expect(cmd).toBeTruthy();
      expect(cmd ?? "").not.toContain("undefined");
    }
    expect(cliLoginCommand("codex")).toBe("codex login --device-auth");
    expect(cliLoginCommand("QWEN")).toBeUndefined();
  });
});
