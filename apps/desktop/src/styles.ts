// Global styles injected once at startup (no external CSS files needed and
// nothing loads from the network).
import { colors, fonts } from "./tokens";

export function installGlobalStyles(): void {
  const style = document.createElement("style");
  style.textContent = `
    html, body, #root { height: 100%; margin: 0; }
    body {
      background: ${colors.bg};
      color: ${colors.textPrimary};
      font-family: ${fonts.ui};
      -webkit-font-smoothing: antialiased;
    }
    button { font-family: inherit; }
  `;
  document.head.appendChild(style);
}
