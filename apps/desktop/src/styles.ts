// Global styles injected once at startup. Every rule the shell and the pages
// use lives in a `*.css.ts` module next to its component (prototype CSS moved
// verbatim); this function is the single place that mounts them, so nothing is
// fetched from the network and nothing depends on import order side effects.
import { shellCss } from "./components/shell.css";
import { homeCss } from "./components/views/home.css";
import { projectCss } from "./components/views/project.css";
import { canvasCss } from "./components/views/canvas.css";
import { studioCss } from "./components/views/studio.css";
import { libraryCss } from "./components/views/library.css";
import { calendarCss } from "./components/views/calendar.css";
// m1-ui-visual-b3 只增：campaigns / persona / workflows 三页样式挂载。
import { campaignsCss } from "./components/views/campaigns.css";
import { personaCss } from "./components/views/persona.css";
import { workflowsCss } from "./components/views/workflows.css";
// m1-ui-visual-b4 只增：community / settings 两页与 AuthGate 样式挂载。
import { communityCss } from "./components/views/community.css";
import { settingsCss } from "./components/views/settings.css";
import { authGateCss } from "./components/authGate.css";

const pageCss = [shellCss, homeCss, projectCss, canvasCss, studioCss, libraryCss, calendarCss, campaignsCss, personaCss, workflowsCss, communityCss, settingsCss, authGateCss];

export function installGlobalStyles(): void {
  const style = document.createElement("style");
  style.setAttribute("data-crevv-styles", "global");
  style.textContent = pageCss.join("\n");
  document.head.appendChild(style);
}
