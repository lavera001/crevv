// CV-131: verified CLI login commands only; never guess .
export const CLI_LOGIN_COMMANDS: Record<string, string> = {
  claude: "claude auth login",
  codex: "codex login --device-auth",
  "cursor-agent": "cursor-agent login",
  copilot: "copilot login",
  kimi: "kimi login",
  grok: "grok login --device-code",
  opencode: "opencode auth login",
  antigravity: "agy auth login",
  pi: "pi auth login",
};
export function cliLoginCommand(cliId: string): string | undefined {
  return CLI_LOGIN_COMMANDS[cliId.toLowerCase()];
}
