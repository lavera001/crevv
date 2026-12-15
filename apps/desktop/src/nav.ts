// v4 information architecture (AC-DSK-3).
//
// Three sidebar groups plus the bottom block. `implemented: false` pages
// render "Coming soon" until their own card lands.

export type NavItem = {
  id: string;
  label: string;
  implemented: boolean;
};

export type NavGroup = {
  id: string;
  label: string;
  items: NavItem[];
};

export const NAV_GROUPS: NavGroup[] = [
  {
    id: "create",
    label: "Create",
    items: [
      { id: "home", label: "Home", implemented: true },
      { id: "canvas", label: "Canvas", implemented: false },
      { id: "studio", label: "Studio", implemented: false },
    ],
  },
  {
    id: "assets",
    label: "Assets & schedule",
    items: [
      { id: "library", label: "Library", implemented: false },
      { id: "calendar", label: "Calendar", implemented: false },
      { id: "campaigns", label: "Campaigns", implemented: false },
      { id: "persona", label: "Persona", implemented: false },
    ],
  },
  {
    id: "automation",
    label: "Automation & ecosystem",
    items: [
      { id: "workflows", label: "Workflows", implemented: false },
      { id: "community", label: "Community", implemented: false },
      { id: "plugins", label: "Plugins", implemented: false },
    ],
  },
];

export const NAV_BOTTOM = {
  projects: "Projects in space",
  workspace: "工作空间与账号",
} as const;

export type PageId = (typeof NAV_GROUPS)[number]["items"][number]["id"];

/// Home's four middle steps (AC-DSK-3).
export const HOME_STEPS = [
  { id: "tools", label: "Your tools", detail: "接入本机 CLI 与 MCP 工具" },
  { id: "draft", label: "Draft", detail: "起草内容与素材" },
  { id: "destinations", label: "Destinations", detail: "选择发布目的地" },
  { id: "finalise", label: "Finalise", detail: "核对并定稿（发送始终需人工确认）" },
] as const;

export function findNavItem(id: string): NavItem | undefined {
  for (const group of NAV_GROUPS) {
    const item = group.items.find((candidate) => candidate.id === id);
    if (item) return item;
  }
  return undefined;
}
