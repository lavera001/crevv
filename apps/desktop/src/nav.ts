// v4 information architecture (AC-DSK-3).
//
// Three sidebar groups plus the bottom block. T0 opened all 12 views at once:
// every item is `implemented: true`, so navigation reaches every page. The
// `implemented` field is kept for the established NavItem contract; page
// content is filled in later under components/ only (nav.ts is frozen).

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
      { id: "project", label: "Project", implemented: true },
      { id: "canvas", label: "Canvas", implemented: true },
      { id: "studio", label: "Studio", implemented: true },
    ],
  },
  {
    id: "assets",
    label: "Assets & schedule",
    items: [
      { id: "library", label: "Library", implemented: true },
      { id: "calendar", label: "Calendar", implemented: true },
      { id: "campaigns", label: "Campaigns", implemented: true },
      { id: "persona", label: "Persona", implemented: true },
    ],
  },
  {
    id: "automation",
    label: "Automation & ecosystem",
    items: [
      { id: "workflows", label: "Workflows", implemented: true },
      { id: "community", label: "Community", implemented: true },
      { id: "plugins", label: "Plugins", implemented: true },
      { id: "settings", label: "Settings", implemented: true },
    ],
  },
];

export const NAV_BOTTOM = {
  projects: "Projects in space",
  workspace: "Workspace & Account",
} as const;

export type PageId = (typeof NAV_GROUPS)[number]["items"][number]["id"];

/// Home's four middle steps (AC-DSK-3).
export const HOME_STEPS = [
  { id: "tools", label: "Your tools", detail: "Connect local CLI and MCP tools" },
  { id: "draft", label: "Draft", detail: "Draft content and media assets" },
  { id: "destinations", label: "Destinations", detail: "Choose publishing destinations" },
  { id: "finalise", label: "Finalise", detail: "Review and finalize (sending always requires confirmation)" },
] as const;

export function findNavItem(id: string): NavItem | undefined {
  for (const group of NAV_GROUPS) {
    const item = group.items.find((candidate) => candidate.id === id);
    if (item) return item;
  }
  return undefined;
}
