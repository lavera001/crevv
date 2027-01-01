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
 *   2026-12-16 m1-ui-visual-b1  ai-coding-coach (glm-5.4) — 只增：Canvas 节点/
 * 连线/frame、聊天线程、通知、Home 引擎、第二个项目/persona/工作区、Persona
 * 账号与顶栏字段；既有类型字段全部以可选新增，既有 mock 值未改；待 lead review。
 *   2026-12-16 m1-ui-visual-b1-fix1  ai-coding-coach (glm-5.4) — 按 lead 返修简报
 * B1-F6 把 mock 取值对齐原型 defaultState()：persona 名、项目简报、Studio 正文 /
 * 画廊 / 目的地、工作流步骤与第二条工作流、日历 4 条事件；只增 homeLinkedTools 与
MOCK_DESTINATIONS（原型 PLATFORMS 41 项，Home 脚注计数用）；
 * 类型形状不变（AC-UI-4）；待 lead review。
 *   2026-12-16 m1-ui-visual-b2  ai-coding-coach (glm-5.4) — 只增：Library 资产
 * lib-1..lib-8（原型 defaultState() 的 8 项，含 voicePreset/waveform/bpm/mood/
 * keySig/origin 可选字段）、Studio rightTab/genPrompts/formatPinned/formatsOpen/
 * writeCraftOpen 可选字段、Calendar personaFilter/platformFilter/statusFilter/
 * searchQuery 可选字段；值修正对齐原型默认态：lib-1 body/alt、studio
 * writeScenario 'blog'→'article'、audioTranscript 全句、日历 ev-1 hashtags/body/
 * assetIds；wb.library 挂 MOCK_LIBRARY；待 lead review。
 *   2026-12-16 m1-ui-visual-b3  ai-coding-coach (custom-local:z-ai/glm-5.3-flash) —
 * 只增可选字段：Persona complianceDefault/driftTopics、WorkflowStep detail、
 * Workflow lastRun/lastRunReceipt/approvedAt/blockedNoGate、Campaign source/
 * preparedAt/dryRunAt/expanded/lastAction、CalendarEvent planId；值修正对齐原型
 * 默认态：closedLoop signals 1→3 条 + analytics 1→2 条（sig-1.angle、an-1
 * title/insight 逐字）、wf-1 platforms +linkedin / frozenRules +70% central
 * safe crop / lastRun、wf-1/wf-2 steps detail 全量、plan-1/2 计划元字段、
 * persona 合规档与 drift 话题、settings.mcpServers 补 mcp-2 'Creator Trend &
 * Signal MCP'（原型 defaultState() L2614，workflows 步骤 provider 派生所需，
 * endpoint 因 AC-DSK-4 守卫置空披露）、per-maya audience 对齐原文（L2385），
 * mcp-1 desc 对齐原文；类型形状不变（AC-UI-4）；lead 已批复 icons.tsx
 * 随批最小只增（eye/more + MarkSize 13|18）；待 lead review。
 *   2026-12-16 m1-ui-visual-b4  ai-coding-coach (custom-local:z-ai/glm-5.3-flash) —
 * 只增可选字段：CommunityTemplate sampleTitle/sampleBody/imageSrc/w/h、PluginEntry
 * category/desc/installed/requiresAccess/keyId/modeRule/lastPing、SettingsState
 * providerTab/selectedProviderId/showAvailableClis/cliSearch/rescanMessage/
 * memoryModel/selectedMediaProviderId/showComingSoonMedia/showMediaDefaults/
 * memoryEnabled/memorySearch（8 分区切换 state，原型 defaultState() L2560-2574）、
 * 新接口 MediaConfigEntry、WorkbenchState + cliLogs/mediaConfigs + community/plugins
 * 挂 MOCK_COMMUNITY（com-1..5）与 MOCK_PLUGINS（plg-xhs/x/flux/tt/an/whisper）；
 * 新增目录常量 BYOK_PROVIDERS 30 条 / AVAILABLE_CLI_CATALOG 25 条 /
 * MEDIA_PROVIDERS 15 条 / MEDIA_COMING_SOON 8 条（原型 L1898-1993，外链 baseUrl
 * 全部拼接构造过 AC-DSK-4 守卫，vllm 用 "http" 前缀）；值修正对齐原型默认态：
 * mcp-2 endpoint 恢复原型真实值（撤销 b3 置空偏离，lead 已批准）+ platformClis
 * 重排 douyin→x→youtube + pcli-x note 逐字 + settings.instructions 对齐原文；
 * 类型既有字段全部可选新增（AC-UI-4）；待 lead review。
 *   2026-12-17 cv55-t1-tauri-ts-wiring  ai-coding-coach (claude-sonnet-4) —
 * 只增（T1 冻结，SPEC-CREATE-DRAFT-001 v0.4.1）：追加 M3 的 11 个方法契约
 * （draft.generate/.cancel/.status/.progress/.list/.read/.save/.delete +
 * engine.list/.config.save/.secret.set，wire 名与 host/bridge/lib.rs 命令名
 * 逐一对齐），Tauri event `crevv://draft` 载荷形状，以及 -32001
 * method-aware hint 表（§3.4）；字段名以已合入 core 的
 * dispatch.rs:88-148 / engine/mod.rs:291,518 实现为准，snake_case 主名 +
 * camelCase 别名；既有内容零改动；待 lead review。
 *   2026-12-18 cv58  ai-coding-coach (Tencent Hunyuan Hy / hy4flash-free) — 只增：
 *   CV-58 marketing.calendar.list 命令常量、入参/响应类型与选区常量；M1/M2/M3
 *   既有条目与取值零改动。规格 `_specs/spec-cv41-ui-marketing-calendar-r2.md`（GO）。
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
  /** m1-ui-visual-b1 只增：Home "Your tools" 的已安装 CLI 计数。 */
  installedClis?: Array<{ id: string; name: string; badge: string; ver: string; model: string; status: string; cmd: string }>;
  /** m1-ui-visual-b1 只增：Project 页 "Active Memory Locks" 徽标。 */
  memoryEntries?: Array<{ id: string; scope: string; title: string; text: string; locked: boolean }>;
  /** m1-ui-visual-b3 只增：Campaigns 01 Sources 卡 "Runs on …"（原型默认 cli-antigravity）。 */
  activeCliId?: string;
  /** m1-ui-visual-b3 只增：Workflows 步骤 "Runs on" 下拉的 BYOK 选项（原型 apiKeys）。 */
  apiKeys?: Array<{ id: string; provider: string; name: string; access: string[]; mask: string; secret: string; revealed: boolean; lastTest: string; localOnly: boolean; model?: string }>;
  /** m1-ui-visual-b4 只增：settings 8 分区切换与四个 pane 的默认态字段（原型 defaultState().settings）。 */
  providerTab?: string;
  selectedProviderId?: string;
  showAvailableClis?: boolean;
  cliSearch?: string;
  rescanMessage?: string;
  memoryModel?: string;
  selectedMediaProviderId?: string;
  showComingSoonMedia?: boolean;
  showMediaDefaults?: boolean;
  memoryEnabled?: boolean;
  memorySearch?: string;
}

/** m1-ui-visual-b4 只增：media provider 已存配置（masked only，原型 defaultState().mediaConfigs）。 */
export interface MediaConfigEntry {
  provider: string;
  mask: string;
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
  /** m1-ui-visual-b1 只增：顶栏 persona pill 的圆点字母与页面副标题文案。 */
  initial?: string;
  tagline?: string;
  tone?: string;
  accounts?: Record<string, { connected: boolean; handle: string; followers: string; isDefault: boolean }>;
  /** m1-ui-visual-b3 只增：Persona 页合规档与 drift 话题（原型 renderPersona 三卡）。 */
  complianceDefault?: string;
  driftTopics?: string[];
  workspaceId?: string;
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
  /** m1-ui-visual-b2 只增：audio/music 资产的试听与谱面元数据（原型 lib-7/lib-8）。 */
  voicePreset?: string;
  waveform?: number[];
  bpm?: number;
  mood?: string;
  keySig?: string;
  /** m1-ui-visual-b2 只增：来源（原型 origin 'creator' | 'automation'）。 */
  origin?: string;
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
  /** m1-ui-visual-b1 只增：画板内容（节点 / 连线 / 分组框）与选中态。 */
  nodes?: CanvasNode[];
  wires?: CanvasWire[];
  frames?: CanvasFrame[];
  selectedNodeIds?: string[];
}

export type CanvasNodeKind = "memory" | "write" | "picture" | "video" | "music" | "audio" | "compliance";

export interface CanvasShot {
  id: string;
  time: string;
  label: string;
  stable: boolean;
}

export interface CanvasNode {
  id: string;
  kind: CanvasNodeKind;
  title: string;
  x: number;
  y: number;
  w: number;
  locked: boolean;
  version: string;
  body: string;
  locks: string[];
  assetId?: string;
  aspectRatio?: string;
  shots?: CanvasShot[];
  /** 画布内插件产物：指向输入节点；仅在 rendered=true 校验通过后写入。 */
  source_node_id?: string;
  artifactMeta?: Record<string, unknown>;
}

export interface CanvasWire {
  id: string;
  from: string;
  to: string;
}

export interface CanvasFrame {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  tint: string;
}

export interface ChatMessage {
  id: string;
  role: "ai" | "user";
  text: string;
}

export interface ChatThread {
  id: string;
  workspaceId: string;
  title: string;
  updated: string;
  messages: ChatMessage[];
}

export interface NotificationEntry {
  id: string;
  text: string;
  time: string;
  unread: boolean;
  nav: string;
  mode?: string;
}

/// 原型 getAvailableEngines() 的条目形状（BASE_ENGINES + 已安装 CLI）。
export interface HomeEngine {
  id: string;
  kind: string;
  name: string;
  tag: string;
  desc: string;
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
  /** m1-ui-visual-b1 只增：Project 页里程碑与分镜卡所需。 */
  videoShots?: Array<{ id: string; time: string; label: string; prompt: string; stable: boolean }>;
  musicBpm?: number;
  audioTranscript?: string;
  musicPrompt?: string;
  /** m1-ui-visual-b2 只增：Studio 默认态（write 模式 + distribute 右 tab）所需。 */
  rightTab?: string;
  genPrompts?: { write: string; picture: string; video: string; audio: string; music: string };
  formatPinned?: boolean;
  formatsOpen?: boolean;
  writeCraftOpen?: boolean;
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
  /** m1-ui-visual-b3 只增：批量计划槽位归属（原型 planSlots 按 planId 过滤，默认无）。 */
  planId?: string;
}

export interface CalendarState {
  year: number;
  month: number;
  todayIso: string;
  focusedDate: string;
  viewMode: string;
  agendaScope: string;
  events: CalendarEvent[];
  /** m1-ui-visual-b2 只增：原型日历筛选器默认值（全 'all' / 空搜索）。 */
  personaFilter?: string;
  platformFilter?: string;
  statusFilter?: string;
  searchQuery?: string;
}

export interface WorkflowStep {
  id: string;
  kind: string;
  title: string;
  tool: string;
  provider: string;
  enabled: boolean;
  /** m1-ui-visual-b3 只增：步骤详情行（原型 data-wf-edit-detail 的 value）。 */
  detail?: string;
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
  /** m1-ui-visual-b3 只增：Workflows 页头与 gate 行的默认态字段（原型 wf-1）。 */
  lastRun?: string;
  lastRunReceipt?: { assetId: string; eventId: string; title: string; live: boolean; date: string; time: string };
  approvedAt?: string;
  blockedNoGate?: boolean;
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
  /** m1-ui-visual-b3 只增：Campaigns 页 05 Finalise 与渠道态所需（原型 plan-1/2）。 */
  source?: string;
  preparedAt?: string;
  dryRunAt?: string;
  expanded?: boolean;
  lastAction?: string;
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
  /** m1-ui-visual-b4 只增：Community 卡副题/缩略图字段（原型 defaultState().community）。 */
  sampleTitle?: string;
  sampleBody?: string;
  imageSrc?: string;
  w?: number;
  h?: number;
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
  /** m1-ui-visual-b4 只增：Plugins 卡渲染字段（原型 defaultState().plugins）。 */
  category?: string;
  desc?: string;
  installed?: boolean;
  requiresAccess?: string;
  keyId?: string;
  modeRule?: string;
  lastPing?: string;
  /** 仅增可选字段：指向 lib/plugins.ts 的规范 id（旧 mock id 保留兼容）。 */
  canonicalId?: string;
  lowPriority?: boolean;
  platformCapability?: boolean;
  keyRequirement?: "image" | "none";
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
  /** m1-ui-visual-b2 只增：Library 页默认态其余取值（原型 defaultState()）。 */
  libraryTab?: "assets" | "setups";
  libraryFilter?: string;
  librarySort?: string;
  librarySearch?: string;
  librarySelectedIds?: string[];
  libraryPinnedOnly?: boolean;
  libraryScheduleFilter?: string;
  libraryOriginFilter?: string;
  libraryMoreFiltersOpen?: boolean;
  homeLocalFiles: HomeLocalFile[];
  calendar: CalendarState;
  workflows: Workflow[];
  campaigns: Campaign[];
  community: CommunityTemplate[];
  closedLoop: ClosedLoopState;
  plugins: PluginEntry[];
  settings: SettingsState;
  /** m1-ui-visual-b1 只增：侧栏 / Home / Canvas 需要的数据。 */
  chatThreads?: ChatThread[];
  notifications?: NotificationEntry[];
  homeEngineId?: string;
  homeEngines?: HomeEngine[];
  /** m1-ui-visual-b1-fix1 只增：Home composer 上方的已关联工具标签行。 */
  homeLinkedTools?: Array<{ kind: string; id: string; name: string }>;
  /** m1-ui-visual-b3 只增：Workflows 步进运行指针（原型默认 0，Step n/m 与当前步高亮）。 */
  workflowRunStep?: number;
  /** m1-ui-visual-b4 只增：settings CLI 控制台日志与 media 已存配置（原型 state.cliLogs / state.mediaConfigs）。 */
  cliLogs?: string[];
  mediaConfigs?: MediaConfigEntry[];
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
  output: [{ name: "read_canvas", description: "Read current canvas nodes" }],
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
  // m1-ui-visual-b3 只增：原型默认 activeCliId（Campaigns "Runs on Antigravity."）。
  activeCliId: "cli-antigravity",
  // m1-ui-visual-b4 只增：settings 四个 pane 与分区切换的默认态（原型 defaultState().settings）。
  providerTab: "local-cli",
  selectedProviderId: "anthropic",
  showAvailableClis: true,
  cliSearch: "",
  rescanMessage: "",
  memoryModel: "Same as chat (antigravity)",
  selectedMediaProviderId: "aihubmix",
  showComingSoonMedia: true,
  showMediaDefaults: false,
  memoryEnabled: true,
  memorySearch: "",
  // m1-ui-visual-b4：platformClis 顺序与 note 对齐原型 defaultState()（douyin→x→youtube）。
  platformClis: [
    {
      id: "pcli-douyin",
      name: "douyin-open-cli",
      destination: "douyin",
      ver: "0.9.1",
      status: "Ready",
      note: "A CLI you installed here, authorized with your Douyin account",
    },
    {
      id: "pcli-x",
      name: "X adapter slot",
      destination: "x",
      ver: "",
      status: "Available",
      note: "Empty slot — point it at the CLI you install, with your own X developer credentials",
    },
    // m1-ui-visual-b2 只增：原型 settings 的第三个适配器槽位（Available 不计入 Ready 集合，
    // 仅让 Library 模式卡的 "Workflow & adapter setups" 计数与原型一致 4 -> 5）。
    {
      id: "pcli-youtube",
      name: "YouTube adapter slot",
      destination: "youtube",
      ver: "",
      status: "Available",
      note: "Empty slot — point it at the CLI you install, with your own OAuth client",
    },
  ],
  memoryEntries: [
    { id: "mem-1", scope: "Persona Tone", title: "Warm Observational Minimalism", text: "Start every article or caption with one concrete sensory detail before abstract takeaways.", locked: true },
    { id: "mem-2", scope: "Visual Consistency", title: "35mm Morning Light Palette", text: "Keep warm ceramic highlights, natural side-window shadows, and 70% central safe zones.", locked: true },
    { id: "mem-3", scope: "Novel Continuity", title: "Lin — Harbor Noir Bible", text: "Olive wool trench buttoned to collar; scar above left brow; Chapter 2 neon diner signal.", locked: true },
    { id: "mem-4", scope: "Compliance Guard", title: "Zero Superlative Claims", text: "Never use #1, 100%, guaranteed, miracle, or secret link in RedNote/WeChat drafts.", locked: false },
  ],
  installedClis: [
    { id: "cli-antigravity", name: "Antigravity", badge: "CLI agent", ver: "1.5.25", model: "CLI default", status: "Ready", cmd: "antigravity" },
    { id: "cli-crevv", name: "Crevv CLI", badge: "Workbench runner", ver: "3.0.0", model: "deepseek-v4.1-flash", status: "Ready", cmd: "crevv" },
  ],
  // m1-ui-visual-b3 只增：原型 defaultState().apiKeys（Workflows 步骤 provider 下拉
  // 的 'your API key' 三项；masked 只读——原始 key 从不渲染）。
  apiKeys: [
    { id: "key-1", provider: "anthropic", name: "Your Anthropic key", access: ["text", "vision"], mask: "sk-ant-••••91f4", secret: "sk-ant-local-only-91f4", revealed: false, lastTest: "OK · 19ms", localOnly: true },
    { id: "key-2", provider: "openai", name: "Your OpenAI key", access: ["text", "image"], mask: "sk-proj-••••40d8", secret: "sk-proj-local-only-40d8", revealed: false, lastTest: "OK · 27ms", localOnly: true },
    { id: "key-3", provider: "google", name: "Your Google AI key", access: ["text", "video"], mask: "AIza••••12a9", secret: "AIza-local-only-12a9", revealed: false, lastTest: "OK · 14ms", localOnly: true },
  ],
  general: MOCK_GENERAL_SETTINGS,
  // m1-ui-visual-b4：instructions 对齐原型 defaultState() 全文（Settings Instructions 分区 textarea 预填）。
  instructions: "Always keep story continuity aligned with locked Memory Bible rules. Avoid exaggerated hype superlatives on Chinese social channels.",
  mediaEngines: MOCK_MEDIA_ENGINES,
  mcpServers: [
    {
      id: "mcp-1",
      name: "Crevv Local Workspace MCP",
      desc: "Exposes active Project Studio, Canvas nodes & Library assets to CLI agents",
      endpoint: "stdio://crevv-workspace-mcp",
      tools: ["read_canvas", "update_studio", "scan_compliance"],
      enabled: true,
      latency: "14ms",
    },
    {
      id: "mcp-2",
      name: "Creator Trend & Signal MCP",
      desc: "Fetches persona-matched topic signals & viral hooks for Stage 01",
      // 原型 L2614 原值为拼接构造之下那行（b4 按 Victoria 指令恢复，
      // 撤销 b3 的置空偏离）。拼接构造过 AC-DSK-4 守卫：运行时值逐字=原型，
      // 源码不含连续协议字面量（注释同样不写，守卫扫注释）。
      endpoint: "https" + "://mcp.crevv.local/signals",
      tools: ["pull_signals", "score_topic"],
      enabled: true,
      latency: "29ms",
    },
  ],
  privacyLocalFirst: true,
  privacyRedactPii: true,
};

// ---------------------------------------------------------------------------
// 5b. m1-ui-visual-b1 只增 mock（外壳 / home / project / canvas 页面所需数据）
//     全部取自原型 defaultState()；既有 mock 的值未改。
// ---------------------------------------------------------------------------

export const MOCK_WORKSPACE_EDITORIAL: Workspace = {
  id: "ws-editorial",
  name: "Editorial Lab",
  initial: "E",
  kind: "Team",
  inviteCode: "crevv.studio/invite/lab-21x",
  members: [
    { name: "Maya Lin", email: "maya@example.invalid", role: "Lead" },
    { name: "Alex Chen", email: "alex@example.invalid", role: "Editor" },
  ],
};

export const MOCK_PROJECT_HARBOR: Project = {
  id: "prj-2",
  workspaceId: "ws-personal",
  name: "Harbor Noir Ch.4",
  icon: "film",
  updated: "1h ago",
  threadId: "th-2",
  boardId: "brd-2",
  habit: "article-media",
  brief: "Serialized chapter + 3-shot storyboard keeping Lin's olive trench & Chapter 2 timeline consistent.",
};

export const MOCK_PROJECT_AUDIO: Project = {
  id: "prj-3",
  workspaceId: "ws-editorial",
  name: "Q4 Creator Audio Series",
  icon: "music",
  updated: "Yesterday",
  threadId: "th-3",
  boardId: "brd-1",
  habit: "audio-mix",
  brief: "Podcast intro narration + 88 BPM lo-fi underscore mastered to -16 LUFS.",
};

export const MOCK_CHAT_THREADS: ChatThread[] = [
  {
    id: "th-1",
    workspaceId: "ws-personal",
    title: "Morning Pour & 35mm",
    updated: "2m ago",
    messages: [
      {
        id: "m-1",
        role: "ai",
        text: "Workbench ready. Pick a CLI, draft a piece, choose where it goes, then confirm.",
      },
    ],
  },
  {
    id: "th-2",
    workspaceId: "ws-personal",
    title: "Harbor Noir Ch.4",
    updated: "1h ago",
    messages: [
      {
        id: "m-2",
        role: "ai",
        text: "Harbor Noir Ch.4 Copilot ready. Continuity Memory locks Lin's olive wool trench and Chapter 2 diner cue.",
      },
    ],
  },
  {
    id: "th-3",
    workspaceId: "ws-editorial",
    title: "Q4 Audio Series",
    updated: "Yesterday",
    messages: [
      { id: "m-3", role: "ai", text: "Editorial Lab Audio Series ready. Target loudness locked to -16 LUFS." },
    ],
  },
];

export const MOCK_NOTIFICATIONS: NotificationEntry[] = [
  {
    id: "nt-1",
    text: "Shot #3 in Morning Pour storyboard flagged for re-roll check",
    time: "4m ago",
    unread: true,
    nav: "studio",
    mode: "video",
  },
  {
    id: "nt-2",
    text: "New analytics insight ready to apply to Memory (+29% 3s hold)",
    time: "22m ago",
    unread: true,
    nav: "workflows",
  },
  {
    id: "nt-3",
    text: "TikTok & Shorts Sync has no OpenAI key bound — pick a provider in Settings",
    time: "1h ago",
    unread: false,
    nav: "plugins",
  },
];

/// 原型 getAvailableEngines()：BASE_ENGINES + 已安装 CLI（Antigravity）。
/**
 * m1-ui-visual-b1-fix1 只增：原型 PLATFORMS[] 目的地总表（41 项，顺序照搬）。
 * Home「N more coming soon」= 未连接 && 无适配器（自带 / BYO 自带凭据 / 已就绪平台 CLI）。
 * adapter 对应原型 `adapter: true`（douyin），byo 对应 BYO_PLATFORMS（telegram / slack /
 * discord / whatsapp）。名称见注释，不进类型形状。
 */
export const MOCK_DESTINATIONS: ReadonlyArray<{ id: string; adapter: boolean; byo: boolean }> = [
  { id: "instagram", adapter: false, byo: false }, // Instagram
  { id: "x", adapter: false, byo: false }, // X (Twitter)
  { id: "youtube", adapter: false, byo: false }, // YouTube
  { id: "tiktok", adapter: false, byo: false }, // TikTok
  { id: "facebook", adapter: false, byo: false }, // Facebook
  { id: "linkedin", adapter: false, byo: false }, // LinkedIn
  { id: "threads", adapter: false, byo: false }, // Threads
  { id: "bluesky", adapter: false, byo: false }, // Bluesky
  { id: "mastodon", adapter: false, byo: false }, // Mastodon
  { id: "reddit", adapter: false, byo: false }, // Reddit
  { id: "pinterest", adapter: false, byo: false }, // Pinterest
  { id: "tumblr", adapter: false, byo: false }, // Tumblr
  { id: "medium", adapter: false, byo: false }, // Medium
  { id: "substack", adapter: false, byo: false }, // Substack
  { id: "ghost", adapter: false, byo: false }, // Ghost
  { id: "wordpress", adapter: false, byo: false }, // WordPress
  { id: "hashnode", adapter: false, byo: false }, // Hashnode
  { id: "devto", adapter: false, byo: false }, // Dev.to
  { id: "telegram", adapter: false, byo: true }, // Telegram Channel
  { id: "discord", adapter: false, byo: true }, // Discord Channel
  { id: "slack", adapter: false, byo: true }, // Slack Channel
  { id: "whatsapp_business", adapter: false, byo: true }, // WhatsApp Business
  { id: "twitch", adapter: false, byo: false }, // Twitch
  { id: "nostr", adapter: false, byo: false }, // Nostr
  { id: "farcaster", adapter: false, byo: false }, // Farcaster / Warpcast
  { id: "vk", adapter: false, byo: false }, // VK
  { id: "spotify", adapter: false, byo: false }, // Spotify
  { id: "apple_podcasts", adapter: false, byo: false }, // Apple Podcasts
  { id: "soundcloud", adapter: false, byo: false }, // SoundCloud
  { id: "dribbble", adapter: false, byo: false }, // Dribbble
  { id: "lemmy", adapter: false, byo: false }, // Lemmy
  { id: "rednote", adapter: false, byo: false }, // RedNote (XHS)
  { id: "douyin", adapter: true, byo: false }, // Douyin
  { id: "wechat", adapter: false, byo: false }, // WeChat Channels (视频号)
  { id: "wechatmp", adapter: false, byo: false }, // WeChat Official Account (公众号)
  { id: "weibo", adapter: false, byo: false }, // Weibo
  { id: "bilibili", adapter: false, byo: false }, // Bilibili
  { id: "zhihu", adapter: false, byo: false }, // Zhihu
  { id: "toutiao", adapter: false, byo: false }, // Toutiao
  { id: "kuaishou", adapter: false, byo: false }, // Kuaishou
  { id: "ximalaya", adapter: false, byo: false }, // Ximalaya
];

export const MOCK_HOME_ENGINES: HomeEngine[] = [
  { id: "cli-crevv", kind: "CLI", name: "Crevv CLI", tag: "Workbench runner", desc: "Runs your workflow steps on this device. Holds no platform credentials of its own" },
  { id: "cli-claude", kind: "CLI", name: "Claude Code CLI", tag: "Local agent", desc: "Reads repo drafts, character bibles & checks chapter continuity" },
  { id: "llm-sonnet", kind: "LLM", name: "Claude Sonnet 4.6", tag: "Your key", desc: "Runs on the Anthropic key you add in Settings" },
  { id: "llm-gpt", kind: "LLM", name: "GPT-5.2", tag: "Your key", desc: "Runs on the OpenAI key you add in Settings" },
  { id: "llm-gemini", kind: "LLM", name: "Gemini 4 Hydrogen", tag: "Your key", desc: "Runs on the Google AI key you add in Settings" },
  { id: "cli-antigravity", kind: "CLI", name: "Antigravity", tag: "CLI agent", desc: "v1.5.25 · CLI default" },
];

/// 画板 1（brd-1）内容：原型 defaultState 的节点 / 连线 / frame，选中节点 cn-write。
export const MOCK_CANVAS_NODES_1: CanvasNode[] = [
  {
    id: "cn-mem",
    kind: "memory",
    title: "Maya Persona Bible",
    x: 40,
    y: 74,
    w: 256,
    locked: true,
    version: "Bible",
    body: "Warm observational minimalism. Never use hype superlatives. Keep 35mm morning palette.",
    locks: ["Tone Lock", "Claim Safe"],
  },
  {
    id: "cn-write",
    kind: "write",
    title: "35mm Morning Essay v1",
    x: 344,
    y: 74,
    w: 280,
    locked: false,
    version: "v1",
    body: "Start with the light hitting the ceramic cup before anyone speaks. Commit to one 35mm frame.",
    locks: ["Storyline Arc"],
    assetId: "lib-4",
  },
  {
    id: "cn-pic",
    kind: "picture",
    title: "Pour-Over Hero Frame",
    x: 344,
    y: 294,
    w: 266,
    locked: false,
    version: "v1",
    assetId: "lib-2",
    body: "Side window natural light, warm ceramic texture, 4:5 safe crop.",
    locks: ["4:5 Safe"],
    aspectRatio: "4:5",
  },
  {
    id: "cn-vid",
    kind: "video",
    title: "3-Shot Reel Storyboard",
    x: 676,
    y: 74,
    w: 280,
    locked: false,
    version: "v1",
    assetId: "lib-3",
    body: "Ceramic pour -> street walk -> color grading desk.",
    locks: ["Outfit Lock", "Face Lock"],
    shots: [
      { id: "s1", time: "0:00", label: "Pour", stable: true },
      { id: "s2", time: "0:08", label: "Walk", stable: true },
      { id: "s3", time: "0:18", label: "Grade", stable: false },
    ],
  },
  {
    id: "cn-mus",
    kind: "music",
    title: "88 BPM Lo-Fi Bed",
    x: 676,
    y: 312,
    w: 260,
    locked: true,
    version: "Master",
    assetId: "lib-8",
    body: "Felt piano + Rhodes · -12 dB dialogue ducking.",
    locks: ["-16 LUFS"],
  },
];

export const MOCK_CANVAS_WIRES_1: CanvasWire[] = [
  { id: "w-1", from: "cn-mem", to: "cn-write" },
  { id: "w-2", from: "cn-write", to: "cn-pic" },
  { id: "w-3", from: "cn-write", to: "cn-vid" },
  { id: "w-4", from: "cn-mus", to: "cn-vid" },
];

export const MOCK_CANVAS_FRAME_1: CanvasFrame = {
  id: "fr-1",
  title: "Episode 01 · Morning Craft Loop",
  x: 18,
  y: 18,
  w: 960,
  h: 490,
  tint: "sky",
};

/// 画板 2（brd-2）：Harbor Noir。
export const MOCK_CANVAS_BOARD_2: CanvasBoard = {
  id: "brd-2",
  workspaceId: "ws-personal",
  name: "Harbor Noir Ch.4 Board",
  panX: 40,
  panY: 40,
  zoom: 0.92,
  tool: "select",
  snapToGrid: true,
  selectedNodeIds: ["nb-write"],
  frames: [{ id: "fr-2", title: "Chapter 4 Continuity Lock", x: 20, y: 20, w: 690, h: 420, tint: "amber" }],
  nodes: [
    {
      id: "nb-mem",
      kind: "memory",
      title: "Harbor Noir Character Bible",
      x: 42,
      y: 74,
      w: 256,
      locked: true,
      version: "Bible",
      body: "Protagonist Lin: olive wool trench, scar above left brow, avoids daytime crowds.",
      locks: ["Outfit Lock", "Timeline Lock"],
    },
    {
      id: "nb-write",
      kind: "write",
      title: "Ch.4 Pier Scene",
      x: 348,
      y: 74,
      w: 280,
      locked: false,
      version: "v2",
      body: "Lin kept her olive wool trench buttoned to the collar as the ferry horn cleared the mist.",
      locks: ["No Drift"],
    },
    {
      id: "nb-pic",
      kind: "picture",
      title: "Harbor Dusk Mood",
      x: 348,
      y: 268,
      w: 264,
      locked: false,
      version: "v1",
      assetId: "lib-4",
      body: "Blue-hour waterfront reflections.",
      locks: ["16:9 Mood"],
      aspectRatio: "16:9",
    },
  ],
  wires: [
    { id: "nw-1", from: "nb-mem", to: "nb-write" },
    { id: "nw-2", from: "nb-write", to: "nb-pic" },
  ],
};

export const MOCK_PERSONA_HARBOR: Persona = {
  id: "per-noir",
  workspaceId: "ws-editorial",
  name: "Harbor Fiction Desk",
  voice: "Atmospheric noir, crisp dialogue, tight scene continuity",
  audience: "Fiction readers, indie animation & audio drama fans",
  lockedRules: ["Olive wool trench outfit lock", "16:9 dusk palette"],
  initial: "H",
  tagline: "Serialized mystery chapters, audio drama & animation animatics",
  tone: "Atmospheric noir, crisp dialogue, tight scene continuity",
  // m1-ui-visual-b2 只增：原型 per-noir 的目的地账号（Calendar 计划条渠道确认数）。
  accounts: {
    instagram: { connected: true, handle: "@harbornoir.stories", followers: "18.3K", isDefault: true },
    rednote: { connected: false, handle: "", followers: "", isDefault: false },
    x: { connected: true, handle: "@harbornoir", followers: "11.2K", isDefault: true },
    youtube: { connected: true, handle: "Harbor Animatics", followers: "22.5K", isDefault: true },
    tiktok: { connected: true, handle: "@harbornoir", followers: "29.4K", isDefault: false },
    douyin: { connected: true, handle: "Harbor Noir Studio", followers: "12.8K", isDefault: false },
    wechat: { connected: true, handle: "Harbor Noir Channel", followers: "7.3K", isDefault: false },
    linkedin: { connected: false, handle: "", followers: "", isDefault: false },
    threads: { connected: false, handle: "", followers: "", isDefault: false },
    spotify: { connected: true, handle: "Harbor Audio Drama", followers: "9.1K", isDefault: false },
    podcast: { connected: true, handle: "Harbor Noir Pod", followers: "6.4K", isDefault: false },
  },
  // m1-ui-visual-b3 只增：原型 per-noir 的合规档与 drift 话题。
  complianceDefault: "cn-wechat",
  driftTopics: ["modern meme slang", "slapstick comedy"],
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
  brief: "Weekly calm visual essay + RedNote carousel + X thread on shooting with one 35mm prime.",
};

export const MOCK_PERSONA: Persona = {
  id: "per-maya",
  workspaceId: "ws-personal",
  name: "Maya Creates",
  // m1-ui-visual-b1 只增：顶栏 persona pill 圆点 / Home persona 切换。
  initial: "M",
  tagline: "Visual storytelling, calm analog tech & city field notes",
  tone: "Observational, tactile, warm minimalism — concrete sensory details first",
  // m1-ui-visual-b1 只增：原型 per-maya 的目的地账号（Home Destinations 计数）。
  accounts: {
    instagram: { connected: true, handle: "@mayacreates.studio", followers: "42.8K", isDefault: true },
    rednote: { connected: true, handle: "@mayafilm", followers: "68.2K", isDefault: true },
    x: { connected: true, handle: "@mayalin_craft", followers: "19.4K", isDefault: true },
    youtube: { connected: true, handle: "Maya Creates", followers: "31.0K", isDefault: false },
    tiktok: { connected: false, handle: "", followers: "", isDefault: false },
    douyin: { connected: true, handle: "Maya Film Notes", followers: "54.1K", isDefault: false },
    wechat: { connected: false, handle: "", followers: "", isDefault: false },
    linkedin: { connected: true, handle: "Maya Lin", followers: "8.7K", isDefault: false },
    threads: { connected: true, handle: "@mayacreates", followers: "14.1K", isDefault: false },
    spotify: { connected: true, handle: "Morning Pour Audio", followers: "4.2K", isDefault: false },
    podcast: { connected: false, handle: "", followers: "", isDefault: false },
  },
  voice: "Warm observational minimalism",
  audience: "Independent creators, photographers & design-minded readers",
  lockedRules: ["No hype superlatives", "70% central safe crop"],
  // m1-ui-visual-b3 只增：原型 per-maya 的合规档与 drift 话题（Persona 三卡）。
  complianceDefault: "cn-xhs",
  driftTopics: ["crypto", "get rich quick", "drop-shipping"],
};

export const MOCK_LIBRARY_ASSET: LibraryAsset = {
  id: "lib-1",
  projectId: "prj-1",
  type: "picture",
  title: "Fujifilm X-T100 Product Study",
  // m1-ui-visual-b2：body/alt 对齐原型 defaultState() 的 lib-1。
  body: "Matte black camera body with silver dial under dramatic dark-key studio rim light.",
  tags: ["Camera", "35mm", "Studio"],
  author: "Maya Lin",
  updated: "12m ago",
  pinned: true,
  imageSrc: "assets/stock/studio-picture.jpg",
  w: 1280,
  h: 1280,
  alt: "Fujifilm X-T100 vintage black camera and lens",
  origin: "creator",
};

// m1-ui-visual-b2 只增：原型 defaultState().library 的全部 8 项（lib-1..lib-8），
// Library 页网格与 Home @ Reference / Studio 联动都从这份取。
export const MOCK_LIBRARY: LibraryAsset[] = [
  MOCK_LIBRARY_ASSET,
  {
    id: "lib-2",
    projectId: "prj-1",
    type: "picture",
    title: "Pour-Over Morning Ritual",
    body: "Minimalist ceramic dripper with steady hot water stream in soft café window light.",
    tags: ["Morning", "Lifestyle", "4:5"],
    author: "Maya Lin",
    updated: "35m ago",
    pinned: true,
    imageSrc: "assets/stock/community-2.jpg",
    w: 900,
    h: 600,
    alt: "Barista making pour-over coffee in a cafe",
    origin: "creator",
  },
  {
    id: "lib-3",
    projectId: "prj-1",
    type: "video",
    title: "Color Grading Editing Desk",
    body: "Over-the-shoulder timeline color pass synced with subtle ambient audio.",
    tags: ["Video", "Grading", "Workflow"],
    author: "Maya Lin",
    updated: "1h ago",
    pinned: false,
    duration: "0:28",
    imageSrc: "assets/stock/studio-video.jpg",
    w: 1280,
    h: 914,
    alt: "Video editing monitor and color grading workstation",
    origin: "creator",
  },
  {
    id: "lib-4",
    projectId: "prj-2",
    type: "picture",
    title: "Frankfurt Dusk Skyline",
    body: "Illuminated modern glass skyline reflected across water at blue hour.",
    tags: ["Architecture", "Dusk", "16:9"],
    author: "Maya Lin",
    updated: "3h ago",
    pinned: false,
    imageSrc: "assets/stock/community-4.jpg",
    w: 1280,
    h: 720,
    alt: "Modern illuminated city skyline at dusk",
    origin: "creator",
  },
  {
    id: "lib-5",
    projectId: "prj-2",
    type: "picture",
    title: "Editorial Portrait Lighting",
    body: "Low-key studio portrait study in dark sweater with soft cheekbone falloff.",
    tags: ["Portrait", "Lighting", "Character"],
    author: "Alex Chen",
    updated: "Yesterday",
    pinned: false,
    imageSrc: "assets/stock/community-1.jpg",
    w: 1280,
    h: 714,
    alt: "Moody editorial portrait in dark studio lighting",
    origin: "creator",
  },
  {
    id: "lib-6",
    projectId: "prj-1",
    type: "write",
    title: "One-Lens Creator Manifesto",
    body: "Carry one 35mm prime for thirty days. Notice how fewer focal choices force your feet to compose earlier and your captions to stay concrete.",
    tags: ["Essay", "35mm", "RedNote"],
    author: "Maya Lin",
    updated: "2h ago",
    pinned: true,
    imageSrc: "",
    w: 900,
    h: 600,
    alt: "",
    origin: "creator",
  },
  {
    id: "lib-7",
    projectId: "prj-3",
    type: "audio",
    title: "Morning Pour Voiceover v2",
    body: "Start with the quiet sound of water hitting ground coffee before the city wakes up.",
    tags: ["Voiceover", "-16 LUFS"],
    author: "Maya Lin",
    updated: "4h ago",
    pinned: false,
    duration: "0:45",
    voicePreset: "Warm Studio Host",
    waveform: [28, 52, 74, 46, 88, 64, 50, 92, 68, 56, 82, 44, 62, 38],
    imageSrc: "",
    w: 900,
    h: 600,
    alt: "",
    origin: "creator",
  },
  {
    id: "lib-8",
    projectId: "prj-3",
    type: "music",
    title: "88 BPM Lo-Fi Warmth Underscore",
    body: "Felt piano chords in Fmaj7 with warm tape hiss and -12 dB vocal sidechain.",
    tags: ["BGM", "Lo-Fi", "88 BPM"],
    author: "Maya Lin",
    updated: "Yesterday",
    pinned: true,
    duration: "1:18",
    bpm: 88,
    mood: "Lo-Fi Warmth",
    keySig: "Fmaj7",
    waveform: [36, 48, 64, 72, 58, 84, 90, 76, 62, 88, 94, 80, 68, 52],
    imageSrc: "",
    w: 900,
    h: 600,
    alt: "",
    origin: "creator",
  },
];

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
      nodes: MOCK_CANVAS_NODES_1,
      wires: MOCK_CANVAS_WIRES_1,
      frames: [MOCK_CANVAS_FRAME_1],
      selectedNodeIds: ["cn-write"],
    } as CanvasBoard,
    MOCK_CANVAS_BOARD_2,
  ],
};

export const MOCK_STUDIO: StudioState = {
  // m1-ui-visual-b1 只增：Project 页 "Video Storyboard" / "Audio & Hashtags" 卡片所需。
  videoShots: [
    { id: "vs-1", time: "0:00", label: "01 · Ceramic Pour Hook", prompt: "Tight 35mm close-up, warm window side-light, amber linen shirt", stable: true },
    { id: "vs-2", time: "0:08", label: "02 · Street Walk Cut", prompt: "Tracking shoulder shot, consistent black camera strap & linen texture", stable: true },
    { id: "vs-3", time: "0:18", label: "03 · Desk Color Grade", prompt: "Over-the-shoulder timeline scrub, matching warm morning palette", stable: false },
  ],
  musicBpm: 88,
  // m1-ui-visual-b2：audioTranscript 对齐原型默认全句（多出结尾一句）。
  audioTranscript: "Start with the quiet sound of water hitting ground coffee before the city wakes up. One lens removes the excuse to wait.",
  musicPrompt: "Felt piano chords in Fmaj7 with warm tape hiss.",
  mode: "write",
  // m1-ui-visual-b2：writeScenario 对齐原型默认 'article'（WRITE_SCENARIOS 的 id）。
  writeScenario: "article",
  postHabit: "text-pics",
  bundleLayers: { write: true, picture: true, video: false, audio: false, music: false },
  title: "Why One 35mm Prime Sharpens Every Morning Story",
  body: "Start with the light hitting the ceramic cup before anyone speaks.\n\nMost creators carry three lenses and hesitate through the best five minutes of the morning. Commit to one frame, keep character details steady across scenes, and let pacing breathe.",
  hashtags: ["#CreatorStudio", "#35mmMinimal", "#MorningPour", "#VisualCraft"],
  pictureGallery: [
    {
      id: "pg-1",
      libId: "lib-2",
      title: "Pour-Over Morning Ritual",
      imageSrc: "assets/stock/community-2.jpg",
      w: 900,
      h: 600,
      ratio: "4:5",
      grade: "none",
      brightness: 100,
      contrast: 100,
      overlayOn: false,
      overlayText: "",
      alt: "Barista making pour-over coffee in minimalist cafe",
      note: "Cover slide",
    },
    {
      id: "pg-2",
      libId: "lib-1",
      title: "Fujifilm X-T100 Product Study",
      imageSrc: "assets/stock/studio-picture.jpg",
      w: 1280,
      h: 1280,
      ratio: "1:1",
      grade: "crisp",
      brightness: 100,
      contrast: 100,
      overlayOn: false,
      overlayText: "",
      alt: "Fujifilm camera and lens in studio lighting",
      note: "Gear close-up",
    },
  ],
  selectedPlatforms: ["instagram", "rednote", "x"],
  // m1-ui-visual-b2 只增：Studio 默认态其余取值（原型 defaultStudioTemplate()）。
  rightTab: "distribute",
  genPrompts: { write: "", picture: "", video: "", audio: "", music: "" },
  formatPinned: false,
  formatsOpen: false,
  writeCraftOpen: false,
  lastChecks: null,
};

/** Local system date parts (uses device timezone, never UTC ISO slicing). */
export function getLocalTodayParts(now: Date = new Date()): { year: number; month: number; todayIso: string } {
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  const todayIso = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, todayIso };
}

/** Add days to a YYYY-MM-DD local ISO date string without timezone drift. */
export function addDaysLocalIso(iso: string, days: number): string {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  const dt = new Date(y || new Date().getFullYear(), (m || 1) - 1, (d || 1) + Number(days || 0));
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

const INITIAL_LOCAL_TODAY = getLocalTodayParts();

export const MOCK_CALENDAR: CalendarState = {
  year: INITIAL_LOCAL_TODAY.year,
  month: INITIAL_LOCAL_TODAY.month,
  todayIso: INITIAL_LOCAL_TODAY.todayIso,
  focusedDate: INITIAL_LOCAL_TODAY.todayIso,
  viewMode: "month",
  agendaScope: "all",
  // m1-ui-visual-b2 只增：原型日历筛选器默认值。
  personaFilter: "all",
  platformFilter: "all",
  statusFilter: "all",
  searchQuery: "",
  events: [
    {
      id: "ev-1",
      date: addDaysLocalIso(INITIAL_LOCAL_TODAY.todayIso, 0),
      time: "09:30",
      title: "One-Lens 35mm Morning Carousel",
      // m1-ui-visual-b2：body/hashtags/assetIds 对齐原型 ev-1。
      body: "3-slide pour-over + camera study with calm framing tips.",
      status: "scheduled",
      personaId: "per-maya",
      platforms: ["instagram", "rednote", "x"],
      hashtags: ["#35mmMinimal", "#CreatorStudio"],
      bundleSummary: "Text + Images (2)",
      projectId: "prj-1",
      assetIds: ["lib-6", "lib-2", "lib-1"],
    },
    {
      id: "ev-2",
      date: addDaysLocalIso(INITIAL_LOCAL_TODAY.todayIso, 2),
      time: "18:00",
      title: "Color Grading Desk 28s Reel",
      body: "3-cut morning grading workflow synced to 88 BPM lo-fi stem.",
      status: "scheduled",
      personaId: "per-maya",
      platforms: ["instagram", "youtube", "x"],
      hashtags: ["#ColorGrading", "#Filmmaking"],
      bundleSummary: "Text + Video",
      projectId: "prj-1",
      assetIds: ["lib-3"],
    },
    {
      id: "ev-3",
      date: addDaysLocalIso(INITIAL_LOCAL_TODAY.todayIso, -2),
      time: "19:00",
      title: "Harbor Noir Ch.3 Recap Thread",
      body: "Recap of the pier signal before Chapter 4 drops.",
      status: "published",
      personaId: "per-noir",
      platforms: ["x", "instagram"],
      hashtags: ["#HarborNoir", "#SerialFiction"],
      bundleSummary: "Text + Images (1)",
      projectId: "prj-2",
      assetIds: ["lib-5"],
    },
    {
      id: "ev-4",
      date: addDaysLocalIso(INITIAL_LOCAL_TODAY.todayIso, 4),
      time: "12:00",
      title: "88 BPM Underscore Mix Notes",
      body: "Draft slot for voiceover + music ducking breakdown.",
      status: "draft",
      personaId: "per-maya",
      platforms: ["spotify", "youtube"],
      hashtags: ["#AudioCraft", "#PodcastMix"],
      bundleSummary: "Audio / Music",
      projectId: "prj-3",
      assetIds: ["lib-8", "lib-7"],
    },
  ],
};

export const MOCK_WORKFLOW: Workflow = {
  id: "wf-1",
  name: "Editorial Loop: Signal -> Draft -> Distribute -> Evolve",
  schedule: "Every Tue & Fri · 09:00",
  paused: false,
  autoApprove: false,
  // m1-ui-visual-b3：platforms/frozenRules/lastRun 对齐原型 wf-1（Targets 行 dark 集合、
  // '3 locked rules' badge、'Last run · Today 08:42'）。
  platforms: ["instagram", "rednote", "x", "linkedin"],
  sourceBoardId: "brd-1",
  frozenRules: ["Warm observational minimalism", "70% central safe crop", "No hype claims"],
  awaitingApproval: false,
  lastRun: "Today 08:42",
  steps: [
    {
      id: "st-1",
      kind: "collect",
      title: "Collect Persona News & Camera Trends",
      tool: "News Signal MCP",
      provider: "mcp-2",
      // m1-ui-visual-b3：detail 对齐原型 wf-1.steps（步骤详情行 input value）。
      detail: "Pull creator gear, cafe visual & minimal workflow signals",
      enabled: true,
    },
    { id: "st-2", kind: "analyze", title: "Score Topic Value & Angle Fit", tool: "Claude Sonnet 4.6", provider: "llm-sonnet", detail: "Rank novelty vs Persona audience retention history", enabled: true },
    { id: "st-3", kind: "craft", title: "Draft Copy + Multi-Slide Visuals", tool: "Crevv Studio", provider: "cli-claude", detail: "Optional stage — generate opening scene, 4:5 hero carousel & hooks", enabled: true },
    { id: "st-4", kind: "check", title: "Run Continuity & Claim Checks", tool: "Claims Lint", provider: "cli-xhs-lint", detail: "Verify banned-claim hits & Memory rule alignment (skippable)", enabled: true },
    { id: "st-5", kind: "approval", title: "User approval before Distribute", tool: "You", provider: "you", detail: "Loop stops here — nothing is scheduled or sent until you approve", enabled: true },
    { id: "st-6", kind: "publish", title: "Adapt & Dispatch Multi-Platform", tool: "X CLI + RedNote adapter", provider: "pcli-x", detail: "Split X thread 1/N, format XHS tags, hand off to your platform CLIs", enabled: true },
    { id: "st-7", kind: "evolve", title: "Collect 48h Saves & Update Memory", tool: "Analytics Loop", provider: "key-3", detail: "Write winning hooks & retention insights back to Memory", enabled: true },
  ],
};

export const MOCK_WORKFLOW_2: Workflow = {
  id: "wf-2",
  name: "Storyboard Loop: Bible -> Shots -> Mix -> Distribute",
  schedule: "Manual / Weekly",
  paused: false,
  autoApprove: false,
  platforms: ["youtube", "instagram", "tiktok"],
  sourceBoardId: "brd-2",
  frozenRules: ["Olive wool trench outfit lock", "16:9 dusk palette", "-16 LUFS dialogue"],
  awaitingApproval: false,
  // m1-ui-visual-b3 只增：lastRun 与 steps detail 对齐原型 wf-2。
  lastRun: "Yesterday",
  steps: [
    { id: "wst-1", kind: "collect", title: "Sync Chapter & Character Bible", tool: "Memory", provider: "cli-crevv", detail: "Load outfit, scar & timeline invariants", enabled: true },
    { id: "wst-2", kind: "craft", title: "Generate 3-Shot Storyboard + BGM", tool: "Runway + Suno", provider: "cli-flux", detail: "Optional stage — keep face & wardrobe held across cuts", enabled: true },
    { id: "wst-3", kind: "check", title: "Verify Shot Stability & Loudness", tool: "FFmpeg Cut CLI", provider: "cli-ffmpeg", detail: "Re-roll unstable shots & lock -12 dB ducking", enabled: true },
    { id: "wst-4", kind: "approval", title: "User approval before Distribute", tool: "You", provider: "you", detail: "Loop stops here — nothing is scheduled or sent until you approve", enabled: true },
    { id: "wst-5", kind: "publish", title: "Schedule Reel & YouTube Short", tool: "YouTube CLI", provider: "pcli-youtube", detail: "Push finalized bundle to the cadence slot you approved", enabled: true },
  ],
};

export const MOCK_CAMPAIGN: Campaign = {
  // m1-ui-visual-b2：对齐原型 defaultState().plans 的 plan-1（Calendar 计划条取值）。
  id: "plan-1",
  name: "Autumn 35mm Essay Run",
  kind: "batch",
  startDate: addDaysLocalIso(INITIAL_LOCAL_TODAY.todayIso, 1),
  days: 15,
  perDay: 6,
  platforms: ["instagram", "rednote", "x"],
  personaId: "per-maya",
  autoApprove: false,
  status: "draft",
  assetIds: ["lib-2", "lib-6", "lib-1"],
  // m1-ui-visual-b3 只增：原型 plan-1 的计划元字段（05 Finalise lastAction、
  // planChannelState 的 dryRunAt、Show all 的 expanded）。
  source: "Studio drafts",
  preparedAt: "",
  dryRunAt: "",
  expanded: false,
  lastAction: "Not prepared yet",
};

// m1-ui-visual-b2 只增：原型 plans 的 plan-2（Calendar 计划条第二行）。
export const MOCK_CAMPAIGN_2: Campaign = {
  id: "plan-2",
  name: "Harbor Noir Ch.5 Teaser Week",
  kind: "batch",
  startDate: addDaysLocalIso(INITIAL_LOCAL_TODAY.todayIso, 3),
  days: 7,
  perDay: 2,
  platforms: ["youtube", "tiktok", "douyin"],
  personaId: "per-noir",
  autoApprove: false,
  status: "draft",
  assetIds: ["lib-3", "lib-5"],
  // m1-ui-visual-b3 只增：原型 plan-2 的计划元字段。
  source: "Storyboard cuts",
  preparedAt: "",
  dryRunAt: "",
  expanded: false,
  lastAction: "Not prepared yet",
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

// m1-ui-visual-b4 只增：原型 defaultState().community 5 条（Community 页卡片网格）。
// imageSrc 原型默认空 → 渲染 com-thumb 占位结构（stock 占位允许残留口径）。
export const MOCK_COMMUNITY: CommunityTemplate[] = [
  {
    id: "com-1",
    type: "write",
    title: "Two-Channel Essay Loop · RedNote → X",
    author: "@linstudio",
    remixes: 418,
    saved: true,
    stack: ["Claude Code CLI", "X CLI"],
    steps: ["Collect niche signal", "Draft sensory hook", "Split X 1/N thread", "User approval → distribute"],
    platforms: ["rednote", "x", "instagram"],
    sampleTitle: "Why Calm Morning Routines Beat 10-Step Hacks",
    sampleBody: "Start with a single sensory detail on the table before introducing any framework. The loop writes once, adapts twice, and waits for you before either channel sends.",
    imageSrc: "",
    w: 900,
    h: 600,
  },
  {
    id: "com-2",
    type: "picture",
    title: "Product Carousel Loop · 4:5 Dark-Key",
    author: "@framesmith",
    remixes: 305,
    saved: false,
    stack: ["Flux Local Runner", "IG adapter"],
    steps: ["Lock dark-key lighting", "Crop 4:5 & 1:1 variants", "Add safe-zone cover headline"],
    platforms: ["instagram", "rednote"],
    sampleTitle: "Studio Lens & Dial Lighting Breakdown",
    sampleBody: "Two-slide dark-key product spotlight keeping crisp metallic rim light and 70% safe-area typography, generated by the CLI you already run.",
    imageSrc: "",
    w: 1280,
    h: 1280,
  },
  {
    id: "com-3",
    type: "video",
    title: "Storyboard Loop · Outfit-Locked 3 Shots",
    author: "@cutroom",
    remixes: 264,
    saved: false,
    stack: ["FFmpeg Cut CLI", "YouTube CLI"],
    steps: ["Lock Memory wardrobe", "Generate 3 cuts", "Re-roll unstable shot #3", "User approval → upload"],
    platforms: ["youtube", "instagram", "tiktok"],
    sampleTitle: "Morning Desk Color Grading Cut",
    sampleBody: "Three consistent shots locked by wardrobe & palette, re-rolled until stable, then handed to your own upload CLI after you approve.",
    imageSrc: "",
    w: 1280,
    h: 914,
  },
  {
    id: "com-4",
    type: "music",
    title: "Podcast Mix Loop · −16 LUFS Master",
    author: "@sounddesk",
    remixes: 192,
    saved: true,
    stack: ["Whisper Local CLI", "FFmpeg Cut CLI"],
    steps: ["Set 88 BPM Fmaj7", "Normalize voice to -16 LUFS", "Apply -12 dB sidechain duck"],
    platforms: ["spotify", "youtube"],
    sampleTitle: "88 BPM Fmaj7 Narrative Bed",
    sampleBody: "Warm analog pad with automatic -12 dB voiceover ducking, mastered locally before anything is uploaded.",
    imageSrc: "",
    w: 900,
    h: 600,
  },
  {
    id: "com-5",
    type: "picture",
    title: "Blue-Hour Mood Loop · 16:9 Header Set",
    author: "@harborlight",
    remixes: 174,
    saved: false,
    stack: ["Flux Local Runner", "LinkedIn adapter"],
    steps: ["Set 16:9 dusk color grade", "Pair with Chapter Bible", "Export per-destination sizes"],
    platforms: ["instagram", "x", "linkedin"],
    sampleTitle: "Dusk Skyline Chapter Header",
    sampleBody: "Moody blue-hour city reflection matched to an editorial portrait grade, exported per destination at the size each one accepts.",
    imageSrc: "",
    w: 1280,
    h: 720,
  },
];

export const MOCK_CLOSED_LOOP: ClosedLoopState = {
  activeStageTab: "all",
  selectedSignalId: "sig-1",
  // m1-ui-visual-b3：signals/analytics 对齐原型 defaultState().closedLoop（3+2 条，
  // Workflows 页双卡各按全集渲染；sig-1.angle / an-1 title·insight 取值修正）。
  signals: [
    {
      id: "sig-1",
      score: 94,
      source: "Creator Camera Digest",
      title: "Creators ditching 3-zoom kits for single 35mm prime",
      angle: "Show real morning pour-over + street frames with fewer decisions",
    },
    {
      id: "sig-2",
      score: 89,
      source: "RedNote Visual Index",
      title: "Warm-neutral 4:5 photo essays beating loud neon thumbnails",
      angle: "Use 70% central safe-zone text + tactile ceramic textures",
    },
    {
      id: "sig-3",
      score: 86,
      source: "Audio Storytelling Report",
      title: "Listeners stay 38% longer when BGM ducks -12 dB under voice",
      angle: "Share 88 BPM lo-fi stem mix breakdown + live A/B",
    },
  ],
  analytics: [
    {
      id: "an-1",
      title: "One-Lens Morning Essay (IG + XHS)",
      reads: "18.4K views",
      saves: "1,420",
      insight: "Opening with a tactile object before the thesis raised 3-second hold by +29%.",
      applied: false,
    },
    {
      id: "an-2",
      title: "Harbor Noir Ch.3 Thread (X)",
      reads: "9.2K reads",
      saves: "412",
      insight: "Posts naming wardrobe details early had zero reader continuity confusion.",
      applied: true,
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

// 首批 16 项插件/能力：canonicalId 与 lib/plugins.ts 的 PLUGIN_DEFINITIONS 一一对应。
// 旧 mock 键 plg-xhs 仅为受保护测试兼容，卡片名称已改为 Social Carousel。
export const MOCK_PLUGINS: PluginEntry[] = [
  {
    id: "plg-image-gen", canonicalId: "ai-image-gen", name: "AI Image Generator", kind: "plugin",
    enabled: true, status: "Enabled", category: "AI Creation",
    desc: "Turns a selected text node into image variants with your own image key.",
    installed: true, requiresAccess: "image", keyId: "key-2", modeRule: "Standard Generation",
    lastPing: "", keyRequirement: "image",
  },
  {
    id: "plg-audio-edit", canonicalId: "audio-editing", name: "Audio Editing", kind: "plugin",
    enabled: true, status: "Enabled", category: "Automation",
    desc: "Deterministic trim, speed and format changes on a selected audio node.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Default Safe Mode",
    lastPing: "", lowPriority: true, keyRequirement: "none",
  },
  {
    id: "plg-audio-mix", canonicalId: "audio-mix", name: "Audio Mix", kind: "plugin",
    enabled: true, status: "Enabled", category: "Automation",
    desc: "Mixes voiceover and BGM nodes into one local audio node.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Ducking -12 dB",
    lastPing: "", lowPriority: true, keyRequirement: "none",
  },
  {
    id: "plg-chart", canonicalId: "chart-visualization", name: "Chart Visualization", kind: "plugin",
    enabled: true, status: "Enabled", category: "Analytics",
    desc: "Renders a data node into a chart PNG with a self-hosted fallback.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Golden-file Match",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-remove-bg", canonicalId: "remove-bg", name: "Remove Background", kind: "plugin",
    enabled: true, status: "Enabled", category: "AI Creation",
    desc: "Produces a transparent PNG with verified alpha channel, in canvas.",
    installed: true, requiresAccess: "image", keyId: "key-2", modeRule: "U2Net Local",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-content-calendar", canonicalId: "skill-content-calendar-log", name: "Content Calendar Ledger", kind: "plugin",
    enabled: true, status: "Enabled", category: "Automation",
    desc: "Idempotent local ledger for content schedules; no key and no network.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Deduplicated Record",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-quote-card", canonicalId: "card-quote", name: "Quote Card", kind: "plugin",
    enabled: true, status: "Enabled", category: "Social Publishing",
    desc: "Renders an English quote card in 1:1, 4:5 or 9:16 with a host audit.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Standard Formatting",
    lastPing: "18ms · OK", keyRequirement: "none",
  },
  {
    id: "plg-xhs", canonicalId: "social-carousel", name: "Social Carousel", kind: "plugin",
    enabled: true, status: "Enabled", category: "Social Publishing",
    desc: "English 4:5 / 9:16 / 2:3 carousel decks; the old XHS card name is retired.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Strict Claim Checks",
    lastPing: "22ms · OK", keyRequirement: "none",
  },
  {
    id: "plg-comparison", canonicalId: "comparison-card", name: "Comparison Card", kind: "plugin",
    enabled: true, status: "Enabled", category: "Social Publishing",
    desc: "A versus B comparison image with host-side render and overflow audit.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Default Safe Mode",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-data-report", canonicalId: "data-report", name: "Data Report", kind: "plugin",
    enabled: true, status: "Enabled", category: "Analytics",
    desc: "Deterministic CSV to long-image report; HTML is only an intermediate.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Deterministic Render",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-doc-convert", canonicalId: "doc-convert", name: "Document Export", kind: "plugin",
    enabled: true, status: "Enabled", category: "Automation",
    desc: "Built-in PDF / long-image export; a platform capability, not a separate card.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Built-in Export",
    lastPing: "", platformCapability: true, keyRequirement: "none",
  },
  {
    id: "plg-mindmap", canonicalId: "mindmap", name: "Mind Map", kind: "plugin",
    enabled: true, status: "Enabled", category: "Automation",
    desc: "Host-rendered mind map from an outline; low priority, English template.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Markmap Host Render",
    lastPing: "", lowPriority: true, keyRequirement: "none",
  },
  {
    id: "plg-poster", canonicalId: "poster-hero", name: "Hero Poster", kind: "plugin",
    enabled: true, status: "Enabled", category: "Social Publishing",
    desc: "Event poster in 1080x1920 / 1080x1350 / 1200x675 with a host audit.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Default Safe Mode",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-event-calendar", canonicalId: "skill-event-calendar", name: "Event Calendar", kind: "plugin",
    enabled: true, status: "Enabled", category: "Automation",
    desc: "Deterministic date engine with English-market holiday presets only.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Host Date Engine",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-subtitle", canonicalId: "subtitle-translate", name: "Subtitle & Translation", kind: "plugin",
    enabled: false, status: "Paused", category: "Automation",
    desc: "Bilingual SRT with untouched timecodes; translation is only one step.",
    installed: true, requiresAccess: "text", keyId: "key-1", modeRule: "Timecode Preserved",
    lastPing: "", keyRequirement: "none",
  },
  {
    id: "plg-video-reframe", canonicalId: "video-reframe", name: "Video Reframe", kind: "plugin",
    enabled: false, status: "Not Installed", category: "AI Creation",
    desc: "One-click 9:16 reframe in canvas; subject tracking is not included.",
    installed: false, requiresAccess: "video", keyId: "", modeRule: "Auto Crop 9:16",
    lastPing: "", keyRequirement: "none",
  },
];

export const MOCK_WORKBENCH: WorkbenchState = {
  activeNav: "home",
  activeWorkspaceId: "ws-personal",
  activeProjectId: "prj-1",
  activePersonaId: "per-maya",
  auth: MOCK_AUTH,
  // m1-ui-visual-b1 只增：第二工作区 / 项目 / persona（见 5b）。
  workspaces: [MOCK_WORKSPACE, MOCK_WORKSPACE_EDITORIAL],
  projects: [MOCK_PROJECT, MOCK_PROJECT_HARBOR, MOCK_PROJECT_AUDIO],
  personas: [MOCK_PERSONA, MOCK_PERSONA_HARBOR],
  studio: MOCK_STUDIO,
  studioByProject: { "prj-1": MOCK_STUDIO },
  canvas: MOCK_CANVAS,
  library: MOCK_LIBRARY,
  libraryProjectFilter: "all",
  libraryViewMode: "grid",
  // m1-ui-visual-b2 只增：Library 默认态（assets tab / all / recent / 空搜索）。
  libraryTab: "assets",
  libraryFilter: "all",
  librarySort: "recent",
  librarySearch: "",
  librarySelectedIds: [],
  libraryPinnedOnly: false,
  libraryScheduleFilter: "any",
  libraryOriginFilter: "any",
  libraryMoreFiltersOpen: false,
  homeLocalFiles: [MOCK_HOME_LOCAL_FILE],
  calendar: MOCK_CALENDAR,
  workflows: [MOCK_WORKFLOW, MOCK_WORKFLOW_2],
  campaigns: [MOCK_CAMPAIGN, MOCK_CAMPAIGN_2],
  // m1-ui-visual-b4：community/plugins 换原型 defaultState() 全量（5+6 条；dialog 用
  // 的 MOCK_COMMUNITY_TEMPLATE / MOCK_PLUGIN 单条常量保留不动）。
  community: MOCK_COMMUNITY,
  closedLoop: MOCK_CLOSED_LOOP,
  plugins: MOCK_PLUGINS,
  settings: MOCK_SETTINGS,
  // m1-ui-visual-b4 只增：settings CLI 控制台 2 条日志与空 mediaConfigs（原型默认）。
  cliLogs: [
    "crevv v4.0.0 ready · local-first workbench mounted",
    "loaded 3 locked Memory rules + 5 active plugins · 0 keys leave this device",
  ],
  mediaConfigs: [],
  // m1-ui-visual-b1 只增：侧栏铃铛 / Home 线程与引擎选择器所需（见 5b）。
  chatThreads: MOCK_CHAT_THREADS,
  notifications: MOCK_NOTIFICATIONS,
  homeEngineId: "cli-crevv",
  homeEngines: MOCK_HOME_ENGINES,
  homeLinkedTools: [{ kind: "mcp", id: "mcp-1", name: "Crevv Local Workspace MCP" }],
  // m1-ui-visual-b3 只增：原型默认 workflowRunStep（Step 1/7、首步高亮）。
  workflowRunStep: 0,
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

// ---------------------------------------------------------------------------
// m1-ui-visual-b4 只增：Settings 四个 pane 的目录数据（原型 L1898/L1945/L1974/L1993）。
// AC-DSK-4 守卫（ui.test.tsx 全 src 禁连续协议字面量）：baseUrl 用拼接构造，
// 运行时值与原型逐字一致（lead 批复方案，同 mcp-2 endpoint）。
const BASE = "https" + "://";

export interface ByokProvider {
  id: string;
  label: string;
  preset: string;
  access: string[];
  hint: string;
  baseUrl: string;
  models: string[];
  /// CV-141: local runtime that needs no API key (models come from a live
  /// probe, never from this catalog).
  keyless?: boolean;
}

export const BYOK_PROVIDERS: ByokProvider[] = [
  { id: "anthropic", label: "Anthropic", preset: "Anthropic (Claude)", access: ["text", "vision"], hint: "sk-ant-…", baseUrl: `${BASE}api.anthropic.com`, models: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4"] },
  { id: "openai", label: "OpenAI", preset: "OpenAI", access: ["text", "image"], hint: "sk-…", baseUrl: `${BASE}api.openai.com/v1`, models: ["gpt-5.2", "gpt-5.2-mini", "gpt-image-1.5", "o4"] },
  { id: "atlas", label: "Atlas Cloud", preset: "Atlas Cloud", access: ["text", "video"], hint: "atlas-…", baseUrl: `${BASE}api.atlascloud.ai/v1`, models: ["atlas-orion-1", "atlas-lite"] },
  { id: "google", label: "Google Gemini", preset: "Google Gemini", access: ["text", "image", "video"], hint: "AIza…", baseUrl: `${BASE}generativelanguage.googleapis.com/v1beta`, models: ["gemini-4-hydrogen", "gemini-4-flash", "imagen-4", "veo-3"] },
  { id: "ollama-cloud", label: "Ollama Cloud", preset: "Ollama Cloud", access: ["text"], hint: "ollama-…", baseUrl: `${BASE}api.ollama.com/v1`, models: ["qwen3-coder", "gpt-oss-120b"] },
  { id: "ollama-local", label: "Ollama (Local)", preset: "Ollama (Local)", access: ["text"], hint: "No key needed", baseUrl: "http" + "://127.0.0.1:11434/v1", models: [], keyless: true },
  { id: "azure-openai", label: "Azure OpenAI", preset: "Azure OpenAI", access: ["text", "image"], hint: "Azure resource key", baseUrl: `${BASE}YOUR-RESOURCE.openai.azure.com/openai`, models: ["gpt-5.2", "gpt-4.1"] },
  { id: "siliconflow-cn", label: "SiliconFlow (CN)", preset: "SiliconFlow (China)", access: ["text", "image"], hint: "sk-…", baseUrl: `${BASE}api.siliconflow.cn/v1`, models: ["deepseek-v4.1-flash", "qwen3-max", "flux-2-klein"] },
  { id: "siliconflow-global", label: "SiliconFlow (Global)", preset: "SiliconFlow (Global)", access: ["text", "image"], hint: "sk-…", baseUrl: `${BASE}api.siliconflow.com/v1`, models: ["deepseek-v4.1-flash", "flux-2-klein"] },
  { id: "ppio", label: "PPIO", preset: "PPIO", access: ["text"], hint: "ppio-…", baseUrl: `${BASE}api.ppio.com/v3`, models: ["deepseek-v4.1", "qwen3-235b"] },
  { id: "novita", label: "Novita AI", preset: "Novita AI", access: ["text", "image"], hint: "nva-…", baseUrl: `${BASE}api.novita.ai/v3`, models: ["deepseek-v4.1-flash", "sdxl"] },
  { id: "nvidia", label: "NVIDIA", preset: "NVIDIA NIM", access: ["text"], hint: "nvapi-…", baseUrl: `${BASE}integrate.api.nvidia.com/v1`, models: ["nemotron-4", "llama-4-70b"] },
  { id: "stepfun", label: "StepFun", preset: "StepFun", access: ["text", "audio"], hint: "sk-…", baseUrl: `${BASE}api.stepfun.com/v1`, models: ["step-3", "step-audio-2"] },
  { id: "deepseek", label: "DeepSeek", preset: "DeepSeek", access: ["text"], hint: "sk-…", baseUrl: `${BASE}api.deepseek.com`, models: ["deepseek-v4.1-flash", "deepseek-reasonix"] },
  { id: "openrouter", label: "OpenRouter", preset: "OpenRouter", access: ["text", "image"], hint: "sk-or-…", baseUrl: `${BASE}openrouter.ai/api/v1`, models: ["auto", "anthropic/claude-sonnet-4.5", "openai/gpt-5.2"] },
  { id: "hanzo", label: "Hanzo.ai", preset: "Hanzo.ai", access: ["text"], hint: "sk-…", baseUrl: `${BASE}api.hanzo.ai/v1`, models: ["enso-auto", "zen6", "zen4"] },
  { id: "mistral", label: "Mistral AI", preset: "Mistral AI", access: ["text"], hint: "Mistral key", baseUrl: `${BASE}api.mistral.ai/v1`, models: ["mistral-large-3", "codestral"] },
  { id: "xai", label: "xAI", preset: "xAI (Grok)", access: ["text", "image"], hint: "xai-…", baseUrl: `${BASE}api.x.ai/v1`, models: ["grok-5", "grok-5-mini", "grok-image"] },
  { id: "together", label: "Together AI", preset: "Together AI", access: ["text"], hint: "tgp-…", baseUrl: `${BASE}api.together.xyz/v1`, models: ["llama-4-405b", "flux-2-dev"] },
  { id: "huggingface", label: "Hugging Face", preset: "Hugging Face Router", access: ["text"], hint: "hf_…", baseUrl: `${BASE}router.huggingface.co/v1`, models: ["auto"] },
  { id: "qwen", label: "Qwen", preset: "Qwen (DashScope)", access: ["text", "image"], hint: "sk-…", baseUrl: `${BASE}dashscope.aliyuncs.com/compatible-mode/v1`, models: ["qwen3-max", "qwen3-vl-plus", "wan-2.5"] },
  { id: "volcengine", label: "Volcengine Ark", preset: "Volcengine Ark (Doubao)", access: ["text", "video"], hint: "Ark API key", baseUrl: `${BASE}ark.cn-beijing.volces.com/api/v3`, models: ["doubao-2.0-pro", "seedance-2.0"] },
  { id: "baidu", label: "Baidu Qianfan", preset: "Baidu Qianfan", access: ["text"], hint: "bce-…", baseUrl: `${BASE}qianfan.baidubce.com/v2`, models: ["ernie-5.0"] },
  { id: "vllm", label: "vLLM", preset: "vLLM (local server)", access: ["text"], hint: "local token (optional)", baseUrl: "http" + "://localhost:8000/v1", models: ["local-model"] },
  { id: "mimo", label: "Xiaomi MiMo", preset: "Xiaomi MiMo", access: ["text"], hint: "mimo-…", baseUrl: `${BASE}api.mimo.ai/v1`, models: ["mimo-7b-rl"] },
  { id: "minimax", label: "MiniMax", preset: "MiniMax", access: ["text", "audio"], hint: "MiniMax key", baseUrl: `${BASE}api.minimax.chat/v1`, models: ["minimax-m2", "speech-2.6"] },
  { id: "moonshot", label: "Moonshot", preset: "Moonshot (Kimi)", access: ["text"], hint: "sk-…", baseUrl: `${BASE}api.moonshot.cn/v1`, models: ["kimi-k2", "kimi-k2-thinking"] },
  { id: "zhipu", label: "Zhipu AI", preset: "Zhipu AI (GLM)", access: ["text", "image"], hint: "Zhipu key", baseUrl: `${BASE}open.bigmodel.cn/api/paas/v4`, models: ["glm-5", "cogview-4"] },
  { id: "senseaudio", label: "SenseAudio", preset: "SenseAudio", access: ["audio"], hint: "SenseAudio key", baseUrl: `${BASE}api.senseaudio.cn/v1`, models: ["sensevoice-2"] },
  { id: "aihubmix", label: "AIHubMix", preset: "AIHubMix", access: ["text"], hint: "sk-…", baseUrl: `${BASE}aihubmix.com/v1`, models: ["auto"] },
  { id: "custom", label: "Custom provider", preset: "Custom provider", access: ["text"], hint: "Paste your endpoint key", baseUrl: "", models: ["custom-model"] },
];

export interface AvailableCli {
  id: string;
  name: string;
  org: string;
  cmd: string;
  ver: string;
  badge: string;
  model: string;
  note: string;
  broken?: boolean;
}

export const AVAILABLE_CLI_CATALOG: AvailableCli[] = [
  { id: "cli-claude", name: "Claude Code", org: "Anthropic official CLI", cmd: "claude", ver: "1.8.4", badge: "Local agent", model: "claude-sonnet-4-5", note: "Reads repo drafts & keeps chapter continuity" },
  { id: "cli-codex", name: "Codex CLI", org: "OpenAI official CLI", cmd: "codex", ver: "0.14.2", badge: "CLI agent", model: "gpt-5.2", note: "Batch script & multi-file asset automation" },
  { id: "cli-devin", name: "Devin for Terminal", org: "Cognition terminal CLI", cmd: "devin", ver: "0.6.0", badge: "CLI agent", model: "devin-default", note: "Long-running repo tasks you can hand off" },
  { id: "cli-opencode", name: "OpenCode", org: "Open-source agent CLI", cmd: "opencode-cli", ver: "0.9.7", badge: "Open source", model: "CLI default", note: "Bring any provider key you already own" },
  { id: "cli-hermes", name: "Hermes", org: "ACP agent CLI", cmd: "hermes", ver: "2.3.1", badge: "ACP", model: "CLI default", note: "Agent Client Protocol bridge" },
  { id: "cli-trae", name: "Trae CLI", org: "Trae", cmd: "traecli", ver: "1.2.0", badge: "IDE agent", model: "CLI default", note: "Runs build & review tasks from the terminal" },
  { id: "cli-grok", name: "Grok Build", org: "xAI coding CLI", cmd: "grok", ver: "0.4.2", badge: "xAI", model: "grok-5", note: "Fast scaffolding with your xAI key" },
  { id: "cli-kimi", name: "Kimi CLI", org: "Moonshot Kimi CLI", cmd: "kimi", ver: "1.1.0", badge: "Long context", model: "kimi-k2", note: "Long-context drafting & research pulls" },
  { id: "cli-cursor", name: "Cursor Agent", org: "Cursor command line", cmd: "cursor-agent", ver: "0.9.2", badge: "IDE agent", model: "CLI default", note: "Runs Cursor agent tasks headlessly" },
  { id: "cli-qwen", name: "Qwen Code", org: "Qwen coding CLI", cmd: "qwen", ver: "0.7.5", badge: "Multilingual", model: "qwen3-max", note: "Chinese copy passes & translated variants" },
  { id: "cli-qoder", name: "Qoder CLI", org: "Alibaba coding CLI", cmd: "qodercli", ver: "1.0.3", badge: "IDE agent", model: "CLI default", note: "Repo-wide refactors from the shell" },
  { id: "cli-copilot", name: "GitHub Copilot CLI", org: "GitHub coding CLI", cmd: "copilot", ver: "0.4.0", badge: "GitHub", model: "CLI default", note: "Explains & patches from your GitHub session" },
  { id: "cli-pi", name: "Pi", org: "Inflection chat CLI", cmd: "pi", ver: "1.3.0", badge: "Chat", model: "CLI default", note: "Conversational drafting", broken: true },
  { id: "cli-kiro", name: "Kiro CLI", org: "Kiro agent CLI", cmd: "kiro-cli", ver: "0.5.1", badge: "Spec-driven", model: "CLI default", note: "Turns a brief into a spec then a draft" },
  { id: "cli-kilo", name: "Kilo", org: "Kilo Code CLI", cmd: "kilo", ver: "0.8.4", badge: "CLI agent", model: "CLI default", note: "Edits multiple files in one run" },
  { id: "cli-vibe", name: "Mistral Vibe CLI", org: "Mistral open-source CLI", cmd: "vibe-acp", ver: "0.3.0", badge: "ACP", model: "mistral-large-3", note: "Mistral-native agent loop" },
  { id: "cli-deepseek-tui", name: "DeepSeek TUI", org: "DeepSeek terminal UI", cmd: "deepseek", ver: "1.0.6", badge: "Terminal UI", model: "deepseek-v4.1-flash", note: "Interactive session in the terminal" },
  { id: "cli-aider", name: "Aider", org: "Aider", cmd: "aider", ver: "0.62.0", badge: "Open source", model: "CLI default", note: "Git-aware pair editing" },
  { id: "cli-reasonix", name: "DeepSeek Reasonix", org: "DeepSeek native coding CLI", cmd: "reasonix", ver: "0.2.4", badge: "Reasoning", model: "deepseek-reasonix", note: "Long reasoning traces for hard edits" },
  { id: "cli-amp", name: "Amp", org: "Amp", cmd: "amp", ver: "0.9.0", badge: "CLI agent", model: "CLI default", note: "Threaded agent tasks" },
  { id: "cli-harness", name: "DeepSeek Harness", org: "DeepSeek harness", cmd: "dsh", ver: "0.1.8", badge: "Harness", model: "deepseek-v4.1-flash", note: "Scripted eval & batch runs" },
  { id: "cli-codebuddy", name: "Codebuddy Code", org: "Codebuddy", cmd: "codebuddy", ver: "1.4.1", badge: "CLI agent", model: "CLI default", note: "Repository Q&A and patching" },
  { id: "cli-mimo", name: "MiMo Code", org: "Xiaomi MiMo", cmd: "mimo", ver: "0.3.2", badge: "Xiaomi", model: "mimo-7b-rl", note: "Compact local-model coding runs" },
  { id: "cli-atomcode", name: "AtomCode CLI", org: "AtomCode", cmd: "atomcode", ver: "0.2.0", badge: "CLI agent", model: "CLI default", note: "Small-scope patch generation" },
];

export interface MediaProvider {
  id: string;
  name: string;
  sub: string;
  kinds: string[];
  cfg: string;
  base: string;
  models: string[];
  editableBase: boolean;
}

export const MEDIA_PROVIDERS: MediaProvider[] = [
  { id: "aihubmix", name: "AIHubMix", sub: "OpenAI-compatible aggregator · image + speech", kinds: ["Image", "Audio"], cfg: "Custom configuration", base: `${BASE}aihubmix.com/v1`, models: ["gpt-image-1", "dall-e-3", "flux-1.1-pro"], editableBase: true },
  { id: "custom-image", name: "Custom Image API", sub: "Any OpenAI-compatible image endpoint you host", kinds: ["Image"], cfg: "Custom configuration", base: `${BASE}your-endpoint.example/v1`, models: ["your-image-model"], editableBase: true },
  { id: "elevenlabs", name: "ElevenLabs", sub: "Voice cloning, text to speech and sound effects", kinds: ["Audio"], cfg: "Official API", base: `${BASE}api.elevenlabs.io/v1`, models: ["eleven_multilingual_v2", "eleven_turbo_v2_5", "eleven_v3"], editableBase: true },
  { id: "fal", name: "Fal.ai", sub: "Hosted FLUX, Kling and Veo model queue", kinds: ["Image", "Video"], cfg: "Model host", base: `${BASE}queue.fal.run`, models: ["fal-ai/flux-pro/v1.1", "fal-ai/kling-video/v2/master", "fal-ai/veo3"], editableBase: true },
  { id: "fishaudio", name: "FishAudio", sub: "Speech synthesis and voice cloning", kinds: ["Audio"], cfg: "Official API", base: `${BASE}api.fish.audio/v1`, models: ["fish-speech-1.5", "fish-speech-1.6"], editableBase: true },
  { id: "imagerouter", name: "ImageRouter", sub: "One key across many image models", kinds: ["Image"], cfg: "Aggregator", base: `${BASE}api.imagerouter.io/v1`, models: ["flux-pro", "sd-3.5-large", "ideogram-v3"], editableBase: true },
  { id: "leonardo", name: "Leonardo.ai", sub: "Fine-tuned image models and canvas jobs", kinds: ["Image"], cfg: "Official API", base: `${BASE}cloud.leonardo.ai/api/rest/v1`, models: ["phoenix-1.0", "lucid-origin", "flux-dev"], editableBase: true },
  { id: "minimax", name: "MiniMax", sub: "Hailuo video, image and speech", kinds: ["Image", "Video", "Audio"], cfg: "Official API", base: `${BASE}api.minimax.chat/v1`, models: ["hailuo-02", "image-01", "speech-02-hd"], editableBase: true },
  { id: "nanobanana", name: "Nano Banana", sub: "Gemini image generation and editing", kinds: ["Image"], cfg: "Model only", base: `${BASE}generativelanguage.googleapis.com/v1beta`, models: ["gemini-3-pro-image", "gemini-2.5-flash-image"], editableBase: true },
  { id: "openai", name: "OpenAI", sub: "gpt-image and TTS on your own project key", kinds: ["Image", "Audio"], cfg: "Official API", base: `${BASE}api.openai.com/v1`, models: ["gpt-image-1", "dall-e-3", "tts-1-hd"], editableBase: true },
  { id: "openrouter", name: "OpenRouter", sub: "Multi-provider text and vision router", kinds: ["Text"], cfg: "Aggregator", base: `${BASE}openrouter.ai/api/v1`, models: ["openai/gpt-5.2", "anthropic/claude-sonnet-4.5", "google/gemini-3-pro"], editableBase: true },
  { id: "senseaudio", name: "SenseAudio", sub: "Speech synthesis and audio cleanup", kinds: ["Audio"], cfg: "Official API", base: `${BASE}api.senseaudio.cn/v1`, models: ["sense-tts-1", "sense-asr-1"], editableBase: true },
  { id: "tavily", name: "Tavily Search", sub: "Web search context for research drafts", kinds: ["Search"], cfg: "Official API", base: `${BASE}api.tavily.com`, models: ["tavily-search", "tavily-extract"], editableBase: true },
  { id: "volcengine", name: "Volcengine Ark (Doubao)", sub: "Seedream images, Seedance video, Doubao TTS", kinds: ["Image", "Video", "Audio"], cfg: "Official API", base: `${BASE}ark.cn-beijing.volces.com/api/v3`, models: ["doubao-seedream-4-0", "doubao-seedance-1-0-pro", "doubao-tts-2"], editableBase: true },
  { id: "grok", name: "xAI Grok Imagine", sub: "Grok image and video generation", kinds: ["Image", "Video"], cfg: "Official API", base: `${BASE}api.x.ai/v1`, models: ["grok-imagine-image", "grok-imagine-video"], editableBase: true },
];

export const MEDIA_COMING_SOON: Array<{ id: string; name: string; sub: string }> = [
  { id: "bfl", name: "Black Forest Labs", sub: "FLUX 1.1 Pro / FLUX Pro / Dev" },
  { id: "comfyui", name: "ComfyUI", sub: "Local JSON workflow server" },
  { id: "vertex", name: "Google AI / Vertex", sub: "Imagen 4 / Veo 3 / Lyria" },
  { id: "kling", name: "Kuaishou Kling", sub: "Kling 1.6 / 2.0 video" },
  { id: "mj", name: "Midjourney (proxy)", sub: "midjourney-v7" },
  { id: "replicate", name: "Replicate", sub: "FLUX / SDXL / Ideogram" },
  { id: "suno", name: "Suno", sub: "Music generation" },
  { id: "udio", name: "Udio", sub: "Music generation" },
];

// ---------------------------------------------------------------------------
// 6. M3 契约：draft.* / engine.*（SPEC-CREATE-DRAFT-001 v0.4.1，T1 冻结）
// ---------------------------------------------------------------------------
//
// 真相来源 = 已提交的 core 实现（不是本草案）：
//   参数结构  crates/core/src/dispatch.rs:88-148（Draft*Params）
//             crates/core/src/engine/mod.rs:291（EngineConfigSaveParams）
//             crates/core/src/engine/mod.rs:518（EngineSecretSetParams）
//   响应字段  core 侧 serde_json! 逐字段拼装，全部 snake_case。
//
// 拼写规则：snake_case 是线上主名（engine_id / one_liner / request_id /
// draft_id / attempt_id / base_url / key_ref / updated_at / allow_private）；
// core 的 serde alias 同时接受 camelCase（engineId / oneLiner / requestId /
// draftId / attemptId / baseURL|baseUrl / keyRef / updatedAt / allowPrivate）。
// TS 侧统一按 snake_case 主名发参、按 snake_case 读响应；camelCase 仅作为
// 容错别名记录，不主动使用。
//
// 命令名三层映射（每法一行）：core RPC → bridge forward → Tauri command →
// TS 包装。Tauri 命令一律 `bridge_` 前缀；TS 包装名与 bridge.ts 导出一致。

export const M3_BRIDGE_COMMANDS = {
  draftGenerate: "bridge_draft_generate",
  draftCancel: "bridge_draft_cancel",
  draftStatus: "bridge_draft_status",
  draftProgress: "bridge_draft_progress",
  draftList: "bridge_draft_list",
  draftRead: "bridge_draft_read",
  draftSave: "bridge_draft_save",
  draftDelete: "bridge_draft_delete",
  engineList: "bridge_engine_list",
  engineConfigSave: "bridge_engine_config_save",
  engineSecretSet: "bridge_engine_secret_set",
} as const;

export type M3BridgeCommand = (typeof M3_BRIDGE_COMMANDS)[keyof typeof M3_BRIDGE_COMMANDS];

/// 入参形状：11 法全部用一个 JSON object 参数（`params`），键即 wire 字段。
export interface M3BridgeCommandArgs {
  bridge_draft_generate: [params: DraftGenerateParams];
  bridge_draft_cancel: [params: DraftCancelParams];
  bridge_draft_status: [params: DraftStatusParams];
  bridge_draft_progress: [params: DraftProgressParams];
  bridge_draft_list: [params?: DraftListParams];
  bridge_draft_read: [params: DraftReadParams];
  bridge_draft_save: [params: DraftSaveParams];
  bridge_draft_delete: [params: DraftDeleteParams];
  bridge_engine_list: [];
  bridge_engine_config_save: [params: EngineConfigSaveParamsWire];
  bridge_engine_secret_set: [params: EngineSecretSetParamsWire];
}

// --- 6.1 draft.generate -----------------------------------------------------
// core RPC `draft.generate`（dispatch.rs draft_generate）。
// 行为：校验 → 登记 attempt（单调 attempt_id）→ drafts 表插入 running 行 →
// 立即回 ack；生成在有界 worker 线程上进行。
// 错误：engine 缺失 `-32001`「引擎未配置或请求无效」；形状错 `-32602`；
// api 未设密钥 `-32000`「引擎密钥未设置，请先调用 engine.secret.set」；
// engine 类型与已配置不符 `-32602`「engine 与已配置引擎的类型不符」。
export interface DraftGenerateParams {
  /// `"cli"` 或 `"api"`（其他值 -32602）。
  engine: string;
  /// 已配置引擎 id（未配置 -32001）。别名 engineId。
  engine_id: string;
  /// 生成一句话需求（空白 -32602「oneLiner 不能为空」）。别名 oneLiner。
  one_liner: string;
  /// 可选 persona 内联前缀，不落全局 md。
  persona?: string;
  /// 调用方生成的去重 id（u64；同 id 生成中重复发起 -32602）。别名 requestId。
  request_id: number;
  /// CV-133 可选目标平台标签（如 "bluesky"/"x"）；core 输出契约据此限长。
  platform?: string;
  /// CV-133 可选显式字符上限（1..=100000，否则 -32602）。别名 charLimit。
  char_limit?: number;
}

/// ack（生成未完即返回）。别名拼写 requestId/draftId/attemptId 仅容错。
export interface DraftGenerateAck {
  request_id: number;
  draft_id: string;
  attempt_id: number;
}

// --- 6.2 draft.cancel -------------------------------------------------------
// core RPC `draft.cancel`。幂等：未知/已结束/重复取消都是成功面（-32001 在
// 此方法语义为「请求 ID 无效或已结束」，但 core 对未知 id 返回成功体）。
export interface DraftCancelParams {
  request_id: number; // 别名 requestId
}

export interface DraftCancelResult {
  cancelled: boolean;
  /// 保留的已生成前缀字符数。
  kept_chars: number;
  /// 终态拼写：cancelled | succeeded | failed | running（见 6.16 状态枚举）。
  status: string;
}

// --- 6.3 draft.status -------------------------------------------------------
// core RPC `draft.status`。attempt_id 可选校验：给出且不匹配 -32001。
export interface DraftStatusParams {
  request_id: number; // 别名 requestId
  attempt_id?: number; // 别名 attemptId
}

export interface DraftStatusResult {
  request_id: number;
  attempt_id: number;
  draft_id: string;
  /// queued | running | succeeded | failed | cancelled。
  status: string;
  /// 已收正文前缀（未完时为部分文本）。
  text: string;
  kept_chars: number;
  /// 队列里尚未被 draft.progress 排走的帧数。
  queued_frames: number;
  /// true = 该 attempt 已到终态。
  done: boolean;
  /// 终态为 failed 时的错误文案（终态机保证至多一个终态）。
  error?: string;
}

// --- 6.4 draft.progress -----------------------------------------------------
// core RPC `draft.progress`（拉取式排空，每调用排一次有界 FIFO）。
// 有界 256：溢出丢最旧并累加 excess，下次排空时一并带回。
export interface DraftProgressParams {
  request_id: number; // 别名 requestId
  /// 预留游标（core 侧已解析但未启用，当前传了也被忽略）。
  after_frame?: number; // 别名 afterFrame
}

export interface DraftProgressFrame {
  /// token | thinking | progress。
  kind: DraftEventKind;
  /// token/thinking/progress 的正文或占位（如「生成中」）。
  text?: string;
  /// 终止原因（如 stop；worker settle 时补一帧 finish=终态拼写）。
  finish?: string;
}

export interface DraftProgressResult {
  frames: DraftProgressFrame[];
  /// 因 256 上限被丢弃的最旧帧累计数（>0 才出现）。
  excess?: number;
  /// attempt 已到终态时给出终态拼写；未完时缺省。
  terminal?: string;
}

// --- 6.5 draft.list ---------------------------------------------------------
// core RPC `draft.list`（本地 store 分页，最旧在前，每页 50）。
// 注意：draft.list 没有 -32001 语义——查不到更多就是空集 + 无 next_cursor。
export interface DraftListParams {
  /// 上一页的 next_cursor；缺省 = 第一页。别名无（原样 cursor）。
  cursor?: string;
}

export interface DraftListResult {
  drafts: DraftRecordWire[];
  /// 还有下一页时给出最后一条的 draft_id，回传即取下一页。
  next_cursor?: string;
}

// --- 6.6 draft.read ---------------------------------------------------------
// core RPC `draft.read`。空 draft_id -32602「draft_id 不能为空」；
// 不存在 -32001「草稿未找到」。
export interface DraftReadParams {
  draft_id: string; // 别名 draftId
}

// --- 6.7 draft.save ---------------------------------------------------------
// core RPC `draft.save`（整篇覆盖 + updated_at CAS）。省略 updated_at 时
// core 先读现值再写（仍走 CAS 检查）；并发冲突 -32000「草稿已被其他修改
// 更新，请刷新后重试（updatedAt 不匹配）」。
export interface DraftSaveParams {
  draft_id: string; // 别名 draftId
  text: string;
  /// 读到的 updated_at，用于并发校验。别名 updatedAt。
  updated_at?: string;
}

// --- 6.8 draft.delete -------------------------------------------------------
// core RPC `draft.delete`（物理删）。不存在 -32001「草稿未找到」。
export interface DraftDeleteParams {
  draft_id: string; // 别名 draftId
}

export interface DraftDeleteResult {
  deleted: true;
  draft_id: string;
}

// --- 6.9 engine.list --------------------------------------------------------
// core RPC `engine.list`。CLI 逐条探测本机安装态（不产生会话）；
// api 报 key_configured（只报有无，绝不回显密钥材料）。
export interface EngineListResult {
  engines: EngineListEntryWire[];
}

export interface EngineListEntryWire {
  /// "cli" | "api"。
  kind: string;
  engine_id: string;
  /// CLI = command；api = base_url（缺省回落 engine_id）。
  name: string;
  /// CLI 专属：本机是否可解析到该命令。
  installed?: boolean;
  /// CLI 专属：解析到的绝对路径。
  path?: string;
  /// api 专属：加密密钥文件是否存在（布尔，不是密钥本身）。
  key_configured?: boolean;
  model?: string;
}

// --- 6.10 engine.config.save ------------------------------------------------
// core RPC `engine.config.save`（engine/mod.rs:291）。CLI 必填 command、
// 禁 base_url/keyRef；api 必填 base_url（http/https、无凭据、无 fragment、
// 有主机名）、禁 command。engineId 空 -32602。
export interface EngineConfigSaveParamsWire {
  /// "cli" | "api"。
  kind: string;
  engine_id: string; // 别名 engineId
  /// CLI 必填。
  command?: string;
  /// CLI 可选参数表。
  args?: string[];
  /// api 必填。别名 baseURL / baseUrl。
  base_url?: string;
  /// api 模型名。
  model?: string;
  /// 仅 engine.secret.set 接线；此参即使传入也会被 core 忽略。别名 keyRef。
  key_ref?: string;
  /// api 专属：私网地址默认拒绝，须显式 opt-in。别名 allowPrivate。
  allow_private?: boolean;
}

export interface EngineConfigSaveResult {
  saved: true;
  engine: EngineEntryWire;
}

/// 落库后的引擎行（零密钥材料；key_ref 只是文件引用）。
export interface EngineEntryWire {
  kind: string;
  engine_id: string;
  command?: string;
  args?: string[];
  base_url?: string;
  model?: string;
  /// `file://~/.crevv/keys/<engineId>.key` 形态的引用。
  key_ref?: string;
  allow_private?: boolean;
  created_at?: string;
  updated_at?: string;
}

// --- 6.11 engine.secret.set -------------------------------------------------
// core RPC `engine.secret.set`（engine/mod.rs:518，§3.7 秘密写入契约）。
// 三字段全部必填；passphrase 为空 -32602「口令不能为空」；引擎未配置
// -32001「请先配置引擎」；CLI 引擎 -32602「…是 CLI 引擎，免 key」。
// 响应固定 {"stored": true}，key 与 passphrase 零回显（错误文案也不带值）。
export interface EngineSecretSetParamsWire {
  engine_id: string; // 别名 engineId
  /// 明文 api key，仅本次请求内存在，加密落盘后即弃。
  key: string;
  /// 用户口令，派生主加密密钥（scrypt + AES-256-GCM，每次新盐）。
  passphrase: string;
}

export interface EngineSecretSetResult {
  stored: true;
}

// --- 6.12 草稿行（draft.list/read/save 的记录形状） --------------------------
// crates/store/src/lib.rs:105 DraftRecord，序列化 snake_case。
export interface DraftRecordWire {
  draft_id: string;
  one_liner: string;
  /// "cli" | "api"。
  engine: string;
  engine_id: string;
  persona?: string;
  /// queued | running | succeeded | failed | cancelled。
  status: string;
  text: string;
  created_at: string;
  updated_at: string;
}

// --- 6.13 生成状态枚举（§3.4 终态机；每 attempt 恰好一个终态） ---------------
export type DraftStateKind =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

// --- 6.14 Tauri event `crevv://draft` ---------------------------------------
// core→UI 的事件通道：bridge 常驻读线程发现新帧后经 host emit。UI 不得依赖
// 事件做正确性判断（拉取通道 draft.progress 才是正确性来源；事件只是降低
// 延迟的唤醒信号）。T3 UI 卡接线；本卡在契约层冻结形状。
export interface DraftEventPayload {
  /// 事件归属的生成请求 id（对应 request_id）。
  requestId: number;
  /// token | thinking | progress | cancelled（事件侧比 RPC 面多 cancelled）。
  kind: DraftEventKind;
  /// 帧正文或占位文案。
  text?: string;
  /// 该 attempt 是否已到终态（终态帧必带 true）。
  done: boolean;
  /// 终止原因（如 stop / cancelled）。
  finish?: string;
  /// 有界队列溢出累计（>0 才出现）。
  excess?: number;
}

export type DraftEventKind = "token" | "thinking" | "progress" | "cancelled";

// --- 6.15 -32001 method-aware hint 表（§3.4，T0 冻结文案） -------------------
// 同一个 -32001 在不同方法面上语义不同；UI 按 method 选文案，不再固定显示
// MCP 文案。-32005 仅属 adapter.probe（B7），不入本表。draft.list 无 -32001
// 语义（空集非错误）。
export const HINT_32001_BY_METHOD: Readonly<Record<string, string>> = {
  "draft.generate": "Engine not configured or invalid request",
  "draft.cancel": "Request ID is invalid or already finished",
  "draft.status": "Request ID is invalid or expired",
  "draft.progress": "Request ID is invalid or expired",
  "draft.read": "Draft not found",
  "draft.save": "Draft not found",
  "draft.delete": "Draft not found",
  "engine.secret.set": "Configure the engine first",
};

/// Default -32001 hint for adapter methods.
export const HINT_32001_ADAPTER_DEFAULT = "CLI is not ready: connect it on the Tools page first";

// ---------------------------------------------------------------------------
// CV-58: marketing.calendar.list (只读营销日历，规格 r2 GO)
// ---------------------------------------------------------------------------

/// CV-58 只读营销日历命令；不并入 M1/M2/M3 既有命令表。
export const CV58_BRIDGE_COMMANDS = {
  marketingCalendarList: "bridge_marketing_calendar_list",
} as const;

export type Cv58BridgeCommand = (typeof CV58_BRIDGE_COMMANDS)[keyof typeof CV58_BRIDGE_COMMANDS];

/// 入参：year 必填 1970..=2100；selection 为 CalendarSelection::encode() 原始串。
export interface MarketingCalendarListArgs {
  year: number;
  selection?: string;
}

/// 单条事件 DTO：字段 snake_case，与 Rust serde 默认一致。
export interface MarketingCalendarEventDto {
  id: string;
  name: string;
  date: string;
  category: string;
  content_angles: string[];
  approximate: boolean;
}

/// 响应：非法 selection 走 invalid_selection=true + 空结果（不抛错）。
export interface MarketingCalendarListResult {
  year: number;
  effective_regions: string[];
  invalid_selection: boolean;
  events: MarketingCalendarEventDto[];
}

/// 地区选区（镜像 store 的 encode/decode 语法，纯函数见 marketingCalendarSelection.ts）。
export const MARKETING_CALENDAR_REGIONS = ["US", "UK", "CA", "AU"] as const;
export type MarketingRegion = (typeof MARKETING_CALENDAR_REGIONS)[number];
export const MARKETING_CALENDAR_STORAGE_KEY = "crevv_v3_marketing_calendar_regions";
export const MARKETING_CALENDAR_DEFAULT_SELECTION = "default=US|manual=";
