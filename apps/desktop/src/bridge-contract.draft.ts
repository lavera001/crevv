/**
 * bridge-contract.draft.ts — M1 草案 → M2 冻结
 *
 * 变更记录约定（本文件头即记录表，按轮次在下方追加，一行一变更）：
 *   M1 草案  : 本文件是唯一起草载体。TS 类型 / mock 可改；不改 bridge.ts、
 *              tokens.ts、Rust 侧任何文件，不加外部依赖。
 *   M2 冻结  : owner review 通过后，方法名 / 数据形状 / 错误码收敛写入
 *              bridge.ts（M1 线一次性）+ lib.rs / commands.rs（M2 线）；
 *              冻结后至联调前三个实现文件与本草案不得改。
 *   记录行格式: [轮次] [日期] [真实 agent] — 变更摘要；审批人。
 *
 *   2026-12-16 r1  ai-coding-coach — 初稿：6 个 M1 命令 + 3 个 M2 reserved
 *   槽位 + 12 页数据形状与逐类 mock；待 lead review 后进入 M2 冻结。
 *
 * 独立性：本文件故意不 import bridge.ts。DraftBridgeResult 与 BridgeResult
 * 形状对齐，但草案自持类型，避免 M1 起草期与 M2 冻结期互相耦合；冻结时由
 * owner 逐条核对后收敛到 bridge.ts。
 */

// ---------------------------------------------------------------------------
// 1. 命令清单
// ---------------------------------------------------------------------------

/// M1 现有 6 个 Rust 命令（名字与 host/src/commands.rs 一致，不得改名）。
export const M1_BRIDGE_COMMANDS = {
  ping: "bridge_ping",
  adapterStatus: "bridge_adapter_status",
  adapterMcpEnsure: "bridge_adapter_mcp_ensure",
  adapterMcpTools: "bridge_adapter_mcp_tools",
  adapterMcpListChanged: "bridge_adapter_mcp_list_changed",
  shutdown: "bridge_shutdown",
} as const;

export type M1BridgeCommand = (typeof M1_BRIDGE_COMMANDS)[keyof typeof M1_BRIDGE_COMMANDS];

/// 入参形状。`bridge_adapter_mcp_tools` 是唯一带参数的命令，cursor 可省略。
export interface BridgeCommandArgs {
  bridge_ping?: undefined;
  bridge_adapter_status?: undefined;
  bridge_adapter_mcp_ensure?: undefined;
  bridge_adapter_mcp_tools?: { cursor?: string };
  bridge_adapter_mcp_list_changed?: undefined;
  bridge_shutdown?: undefined;
}

// M2 reserved —— 与 M2 冻结稿（_briefs/bridge-contract.draft.ts）逐条一致：
//   adapter.probe         -> bridge_adapter_probe
//   adapter.config.list   -> bridge_adapter_config_list
//   adapter.config.save   -> bridge_adapter_config_save
// 只占槽位，M1 不实现、不调用。
// 12 页的其余数据命令缺口（R-UI-1）须走 owner 审批另卡，本草案不单方加命令。
export const M2_RESERVED_COMMANDS = {
  adapterProbe: "bridge_adapter_probe",
  adapterConfigList: "bridge_adapter_config_list",
  adapterConfigSave: "bridge_adapter_config_save",
} as const;

export type M2ReservedCommand = (typeof M2_RESERVED_COMMANDS)[keyof typeof M2_RESERVED_COMMANDS];
export type BridgeCommand = M1BridgeCommand | M2ReservedCommand;

// ---------------------------------------------------------------------------
// 2. 响应包络与 M1 命令结果形状
// ---------------------------------------------------------------------------

/// 与 bridge.ts 的 BridgeResult 对齐的独立草案定义。
export interface DraftBridgeResult<T = unknown> {
  ok: boolean;
  result?: T;
  code?: number;
  message?: string;
  data?: unknown;
}

export interface PingResult {
  pong: true;
}

export interface AdapterWarmState {
  warm: boolean;
}

export interface AdapterStatusResult {
  cli?: AdapterWarmState;
  mcp?: AdapterWarmState;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
}

export interface McpToolsResult {
  output: McpToolDescriptor[];
  nextCursor?: string;
}

export interface McpListChangedResult {
  changed?: boolean;
}

export interface ShutdownResult {
  stopped?: boolean;
}

// ---------------------------------------------------------------------------
// 3. 页面数据形状（字段名对齐原型 defaultState / loadState）
// ---------------------------------------------------------------------------

export interface AuthUser {
  name: string;
  email: string;
  plan: string;
  initial: string;
  quotaUsed: number;
  quotaLimit: number;
}

export interface AuthState {
  signedIn: boolean;
  user: AuthUser;
}

export interface GeneralSettings {
  language: string;
  defaultMode: string;
  timezone: string;
  dateFormat: string;
  density: string;
  fontScale: string;
  autoSave: boolean;
}

export interface MediaEngines {
  picture: string;
  pictureRatio: string;
  video: string;
  videoLockStrictness: string;
  audio: string;
  audioLufs: string;
  music: string;
  fallbackProvider: boolean;
}

export interface McpServerEntry {
  id: string;
  name: string;
  desc: string;
  endpoint: string;
  tools: string[];
  enabled: boolean;
  latency: string;
}

export interface SettingsState {
  section: string;
  platformClis: Array<{
    id: string;
    name: string;
    destination: string;
    ver: string;
    status: string;
    note: string;
  }>;
  general: GeneralSettings;
  instructions: string;
  mediaEngines: MediaEngines;
  mcpServers: McpServerEntry[];
  privacyLocalFirst: boolean;
  privacyRedactPii: boolean;
}

export interface Workspace {
  id: string;
  name: string;
  initial: string;
  kind: string;
  inviteCode: string;
  members: Array<{ name: string; email: string; role: string }>;
}

export interface Project {
  id: string;
  workspaceId: string;
  name: string;
  icon: string;
  updated: string;
  threadId: string;
  boardId: string;
  habit: string;
  brief: string;
}

export interface Persona {
  id: string;
  name: string;
  voice: string;
  audience: string;
  lockedRules: string[];
}

export interface LibraryAsset {
  id: string;
  projectId: string;
  type: string;
  title: string;
  body: string;
  tags: string[];
  author: string;
  updated: string;
  pinned: boolean;
  imageSrc: string;
  w: number;
  h: number;
  alt: string;
  duration?: string;
}

export interface HomeLocalFile {
  id: string;
  name: string;
  previewUrl: string;
  kind: string;
}

export interface CanvasBoard {
  id: string;
  workspaceId: string;
  name: string;
  panX: number;
  panY: number;
  zoom: number;
  tool: string;
  snapToGrid: boolean;
}

export interface CanvasState {
  activeBoardId: string;
  sideTab: string;
  inspectorOpen: boolean;
  searchQuery: string;
  nodeComposerPreset: string;
  skills: Array<{ id: string; name: string; desc: string; enabled: boolean }>;
  boards: CanvasBoard[];
}

export interface StudioPictureFrame {
  id: string;
  libId: string;
  title: string;
  imageSrc: string;
  w: number;
  h: number;
  ratio: string;
  grade: string;
  brightness: number;
  contrast: number;
  overlayOn: boolean;
  overlayText: string;
  alt: string;
  note: string;
}

export interface StudioState {
  mode: string;
  writeScenario: string;
  postHabit: string;
  bundleLayers: { write: boolean; picture: boolean; video: boolean; audio: boolean; music: boolean };
  title: string;
  body: string;
  hashtags: string[];
  pictureGallery: StudioPictureFrame[];
  selectedPlatforms: string[];
  lastChecks: Record<string, boolean> | null;
}

export interface CalendarEvent {
  id: string;
  date: string;
  time: string;
  title: string;
  body: string;
  status: string;
  personaId: string;
  platforms: string[];
  hashtags: string[];
  bundleSummary: string;
  projectId: string;
  assetIds: string[];
}

export interface CalendarState {
  year: number;
  month: number;
  todayIso: string;
  focusedDate: string;
  viewMode: string;
  agendaScope: string;
  events: CalendarEvent[];
}

export interface WorkflowStep {
  id: string;
  kind: string;
  title: string;
  tool: string;
  provider: string;
  enabled: boolean;
}

export interface Workflow {
  id: string;
  name: string;
  schedule: string;
  paused: boolean;
  autoApprove: boolean;
  platforms: string[];
  sourceBoardId: string;
  frozenRules: string[];
  awaitingApproval: boolean;
  steps: WorkflowStep[];
}

export interface Campaign {
  id: string;
  name: string;
  kind: string;
  startDate: string;
  days: number;
  perDay: number;
  platforms: string[];
  personaId: string;
  autoApprove: boolean;
  status: string;
  assetIds: string[];
}

export interface CommunityTemplate {
  id: string;
  type: string;
  title: string;
  author: string;
  remixes: number;
  saved: boolean;
  stack: string[];
  steps: string[];
  platforms: string[];
}

export interface ClosedLoopSignal {
  id: string;
  score: number;
  source: string;
  title: string;
  angle: string;
}

export interface ClosedLoopState {
  activeStageTab: string;
  selectedSignalId: string;
  signals: ClosedLoopSignal[];
  analytics: Array<{
    id: string;
    title: string;
    reads: string;
    saves: string;
    insight: string;
    applied: boolean;
  }>;
}

export interface PluginEntry {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  status: string;
}

/// 顶层工作台快照：M1 假数据按此形状产出，M2 联调只换数据源。
export interface WorkbenchState {
  activeNav: string;
  activeWorkspaceId: string;
  activeProjectId: string;
  activePersonaId: string;
  auth: AuthState;
  workspaces: Workspace[];
  projects: Project[];
  personas: Persona[];
  studio: StudioState;
  studioByProject: Record<string, StudioState>;
  canvas: CanvasState;
  library: LibraryAsset[];
  libraryProjectFilter: string;
  libraryViewMode: "grid" | "list";
  homeLocalFiles: HomeLocalFile[];
  calendar: CalendarState;
  workflows: Workflow[];
  campaigns: Campaign[];
  community: CommunityTemplate[];
  closedLoop: ClosedLoopState;
  plugins: PluginEntry[];
  settings: SettingsState;
}

// ---------------------------------------------------------------------------
// 4. M2 reserved 数据形状（只定义、不调用）
// ---------------------------------------------------------------------------

export type ProbeStatus = "logged_in" | "logged_out" | "unreachable";

export interface ProbeParams {
  tool_id: string;
}

export interface ProbeResult {
  status: ProbeStatus;
  checked_at: string;
  tool_id: string;
  reason?: string;
}

export interface CliEngineEntry {
  id: string;
  name: string;
  command: string;
  args: string[];
  configured: true;
}

export interface McpConfigEntry {
  id: string;
  name: string;
  command?: string;
  args?: string[];
  endpoint?: string;
  configured: true;
}

export interface AdapterConfigList {
  engines: CliEngineEntry[];
  servers: McpConfigEntry[];
  error?: string;
}

export interface AdapterConfigFile {
  version: 1;
  cli_engines: Array<{ id: string; name: string; command: string; args: string[] }>;
  mcp_servers: Array<{
    id: string;
    name: string;
    command?: string;
    args?: string[];
    endpoint?: string;
  }>;
}

// ---------------------------------------------------------------------------
// 5. 逐类 mock（每类形状一份；全部离线，不含真实账号或真实端点）
// ---------------------------------------------------------------------------

export const MOCK_BRIDGE_RESULT: DraftBridgeResult<PingResult> = {
  ok: true,
  result: { pong: true },
};

export const MOCK_PING_RESULT: PingResult = { pong: true };

export const MOCK_ADAPTER_STATUS: AdapterStatusResult = {
  cli: { warm: false },
  mcp: { warm: false },
};

export const MOCK_MCP_TOOLS: McpToolsResult = {
  output: [{ name: "read_canvas", description: "读取当前画布节点" }],
  nextCursor: "cursor-1",
};

export const MOCK_MCP_LIST_CHANGED: McpListChangedResult = { changed: false };

export const MOCK_SHUTDOWN: ShutdownResult = { stopped: true };

export const MOCK_AUTH: AuthState = {
  signedIn: false,
  user: {
    name: "Maya Lin",
    email: "maya@example.invalid",
    plan: "Local workspace",
    initial: "M",
    quotaUsed: 0,
    quotaLimit: 0,
  },
};

export const MOCK_GENERAL_SETTINGS: GeneralSettings = {
  language: "English (UI)",
  defaultMode: "write",
  timezone: "Asia/Taipei (UTC+8)",
  dateFormat: "24-hour (YYYY-MM-DD)",
  density: "standard",
  fontScale: "standard",
  autoSave: true,
};

export const MOCK_MEDIA_ENGINES: MediaEngines = {
  picture: "",
  pictureRatio: "4:5 Portrait",
  video: "",
  videoLockStrictness: "High (Outfit + Face Lock)",
  audio: "",
  audioLufs: "-16 LUFS (Podcast Standard)",
  music: "",
  fallbackProvider: true,
};

export const MOCK_SETTINGS: SettingsState = {
  section: "models",
  platformClis: [
    {
      id: "pcli-x",
      name: "X adapter slot",
      destination: "x",
      ver: "",
      status: "Available",
      note: "Empty slot — user supplies their own credentials",
    },
  ],
  general: MOCK_GENERAL_SETTINGS,
  instructions: "Keep story continuity aligned with locked Memory Bible rules.",
  mediaEngines: MOCK_MEDIA_ENGINES,
  mcpServers: [
    {
      id: "mcp-1",
      name: "Crevv Local Workspace MCP",
      desc: "Exposes active Project Studio, Canvas nodes and Library assets",
      endpoint: "stdio://crevv-workspace-mcp",
      tools: ["read_canvas", "update_studio", "scan_compliance"],
      enabled: true,
      latency: "14ms",
    },
  ],
  privacyLocalFirst: true,
  privacyRedactPii: true,
};

export const MOCK_WORKSPACE: Workspace = {
  id: "ws-personal",
  name: "Maya Space",
  initial: "M",
  kind: "Personal",
  inviteCode: "crevv.studio/invite/maya-84k",
  members: [{ name: "Maya Lin", email: "maya@example.invalid", role: "Owner" }],
};

export const MOCK_PROJECT: Project = {
  id: "prj-1",
  workspaceId: "ws-personal",
  name: "Morning Pour & 35mm",
  icon: "image",
  updated: "2m ago",
  threadId: "th-1",
  boardId: "brd-1",
  habit: "text-pics",
  brief: "Weekly calm visual essay + carousel + thread on one 35mm prime.",
};

export const MOCK_PERSONA: Persona = {
  id: "per-maya",
  name: "Maya Lin",
  voice: "Warm observational minimalism",
  audience: "Creators using one-lens workflows",
  lockedRules: ["No hype superlatives", "70% central safe crop"],
};

export const MOCK_LIBRARY_ASSET: LibraryAsset = {
  id: "lib-1",
  projectId: "prj-1",
  type: "picture",
  title: "Fujifilm X-T100 Product Study",
  body: "Matte black camera body under dark-key studio rim light.",
  tags: ["Camera", "35mm", "Studio"],
  author: "Maya Lin",
  updated: "12m ago",
  pinned: true,
  imageSrc: "assets/stock/studio-picture.jpg",
  w: 1280,
  h: 1280,
  alt: "Vintage black camera and lens",
};

export const MOCK_HOME_LOCAL_FILE: HomeLocalFile = {
  id: "file-1",
  name: "draft-notes.md",
  previewUrl: "",
  kind: "text",
};

export const MOCK_CANVAS: CanvasState = {
  activeBoardId: "brd-1",
  sideTab: "craft",
  inspectorOpen: true,
  searchQuery: "",
  nodeComposerPreset: "",
  skills: [
    { id: "sk-1", name: "Claim & Term Lint", desc: "Check superlative claims", enabled: true },
  ],
  boards: [
    {
      id: "brd-1",
      workspaceId: "ws-personal",
      name: "Morning Pour Craft Board",
      panX: 36,
      panY: 36,
      zoom: 0.9,
      tool: "select",
      snapToGrid: true,
    },
  ],
};

export const MOCK_STUDIO: StudioState = {
  mode: "write",
  writeScenario: "blog",
  postHabit: "text-pics",
  bundleLayers: { write: true, picture: true, video: false, audio: false, music: false },
  title: "Why One 35mm Prime Sharpens Every Morning Story",
  body: "Start with the light hitting the ceramic cup before anyone speaks.",
  hashtags: ["#35mmMinimal", "#CreatorStudio"],
  pictureGallery: [
    {
      id: "pg-1",
      libId: "lib-1",
      title: "Fujifilm X-T100 Product Study",
      imageSrc: "assets/stock/studio-picture.jpg",
      w: 1280,
      h: 1280,
      ratio: "1:1",
      grade: "dusk",
      brightness: 100,
      contrast: 104,
      overlayOn: false,
      overlayText: "",
      alt: "Camera under rim light",
      note: "Hero frame",
    },
  ],
  selectedPlatforms: ["instagram", "x"],
  lastChecks: null,
};

export const MOCK_CALENDAR: CalendarState = {
  year: 2026,
  month: 11,
  todayIso: "2026-12-16",
  focusedDate: "2026-12-16",
  viewMode: "month",
  agendaScope: "all",
  events: [
    {
      id: "ev-1",
      date: "2026-12-16",
      time: "09:30",
      title: "One-Lens 35mm Morning Carousel",
      body: "3-slide pour-over + camera study.",
      status: "scheduled",
      personaId: "per-maya",
      platforms: ["instagram", "rednote", "x"],
      hashtags: ["#35mmMinimal"],
      bundleSummary: "Text + Images (2)",
      projectId: "prj-1",
      assetIds: ["lib-1"],
    },
  ],
};

export const MOCK_WORKFLOW: Workflow = {
  id: "wf-1",
  name: "Editorial Loop: Signal -> Draft -> Distribute -> Evolve",
  schedule: "Every Tue & Fri · 09:00",
  paused: false,
  autoApprove: false,
  platforms: ["instagram", "rednote", "x"],
  sourceBoardId: "brd-1",
  frozenRules: ["Warm observational minimalism", "No hype claims"],
  awaitingApproval: false,
  steps: [
    {
      id: "st-1",
      kind: "collect",
      title: "Collect Persona News & Camera Trends",
      tool: "News Signal MCP",
      provider: "mcp-2",
      enabled: true,
    },
  ],
};

export const MOCK_CAMPAIGN: Campaign = {
  id: "plan-1",
  name: "One-Lens 35mm Week",
  kind: "sequence",
  startDate: "2026-12-16",
  days: 7,
  perDay: 1,
  platforms: ["instagram", "x"],
  personaId: "per-maya",
  autoApprove: false,
  status: "draft",
  assetIds: ["lib-1"],
};

export const MOCK_COMMUNITY_TEMPLATE: CommunityTemplate = {
  id: "com-1",
  type: "write",
  title: "Two-Channel Essay Loop",
  author: "@linstudio",
  remixes: 418,
  saved: true,
  stack: ["CLI writer", "X adapter"],
  steps: ["Collect niche signal", "Draft sensory hook", "User approval before send"],
  platforms: ["rednote", "x"],
};

export const MOCK_CLOSED_LOOP: ClosedLoopState = {
  activeStageTab: "all",
  selectedSignalId: "sig-1",
  signals: [
    {
      id: "sig-1",
      score: 94,
      source: "Creator Camera Digest",
      title: "Creators ditching 3-zoom kits for single 35mm prime",
      angle: "Show a real morning pour-over with fewer decisions",
    },
  ],
  analytics: [
    {
      id: "an-1",
      title: "One-Lens Morning Essay",
      reads: "18.4K views",
      saves: "1,420",
      insight: "Opening with a tactile object raised 3-second hold by +29%.",
      applied: false,
    },
  ],
};

export const MOCK_PLUGIN: PluginEntry = {
  id: "plug-1",
  name: "Local Workspace MCP",
  kind: "mcp",
  enabled: true,
  status: "Ready",
};

export const MOCK_WORKBENCH: WorkbenchState = {
  activeNav: "home",
  activeWorkspaceId: "ws-personal",
  activeProjectId: "prj-1",
  activePersonaId: "per-maya",
  auth: MOCK_AUTH,
  workspaces: [MOCK_WORKSPACE],
  projects: [MOCK_PROJECT],
  personas: [MOCK_PERSONA],
  studio: MOCK_STUDIO,
  studioByProject: { "prj-1": MOCK_STUDIO },
  canvas: MOCK_CANVAS,
  library: [MOCK_LIBRARY_ASSET],
  libraryProjectFilter: "all",
  libraryViewMode: "grid",
  homeLocalFiles: [MOCK_HOME_LOCAL_FILE],
  calendar: MOCK_CALENDAR,
  workflows: [MOCK_WORKFLOW],
  campaigns: [MOCK_CAMPAIGN],
  community: [MOCK_COMMUNITY_TEMPLATE],
  closedLoop: MOCK_CLOSED_LOOP,
  plugins: [MOCK_PLUGIN],
  settings: MOCK_SETTINGS,
};

export const MOCK_PROBE_RESULT: ProbeResult = {
  status: "logged_out",
  checked_at: "2026-12-16T00:00:00Z",
  tool_id: "mcp:crevv-local",
};

export const MOCK_ADAPTER_CONFIG_LIST: AdapterConfigList = {
  engines: [{ id: "cli", name: "Crevv CLI", command: "crevv", args: [], configured: true }],
  servers: [
    {
      id: "mcp:crevv-local",
      name: "Crevv Local Workspace MCP",
      command: "crevv-workspace-mcp",
      args: [],
      configured: true,
    },
  ],
};

export const MOCK_ADAPTER_CONFIG_FILE: AdapterConfigFile = {
  version: 1,
  cli_engines: [{ id: "cli", name: "Crevv CLI", command: "crevv", args: [] }],
  mcp_servers: [
    { id: "mcp:crevv-local", name: "Crevv Local Workspace MCP", command: "crevv-workspace-mcp", args: [] },
  ],
};
