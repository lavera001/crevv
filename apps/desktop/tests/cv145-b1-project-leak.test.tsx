import { describe, expect, it } from "vitest";
import { workbenchReducer } from "../src/components/state/reducer";
import { createEmptyStudio, createInitialWorkbenchUi } from "../src/components/state/initial";
import { createSampleWorkbenchData } from "./sample-fixture";
import type { WorkbenchStore } from "../src/components/state/types";

const SENTINEL = "SENTINEL_OLD_PROJECT_CV145";
const SENTINEL_TAG = "#sentinel_cv145_old";
const SENTINEL_PROMPT = "SENTINEL_REFINE_PROMPT_CV145";

function createSeededStore(): WorkbenchStore {
  const data = createSampleWorkbenchData();
  const seededStudio = {
    ...data.studio,
    draftId: "draft-old-sentinel",
    customTitle: `${SENTINEL} custom`,
    title: `${SENTINEL} title`,
    body: `${SENTINEL} body text`,
    hashtags: [SENTINEL_TAG],
    audioTranscript: `${SENTINEL} audio`,
    musicPrompt: `${SENTINEL} music`,
    pictureGallery: [
      {
        ...(data.studio.pictureGallery[0] ?? {
          id: "pic-sentinel",
          libId: "lib-sentinel",
          title: `${SENTINEL} frame`,
          imageSrc: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>",
          w: 1080,
          h: 1350,
          ratio: "4:5",
          mime: "image/svg+xml",
          bytes: 0,
          kind: "image" as const,
          source: "library" as const,
          createdAt: "2027-01-02T00:00:00Z",
          alt: `${SENTINEL} alt`,
          caption: `${SENTINEL} caption`,
        }),
        id: "pic-sentinel",
        title: `${SENTINEL} frame`,
      },
    ],
    genPrompts: {
      write: SENTINEL_PROMPT,
      picture: `${SENTINEL_PROMPT}_pic`,
      video: `${SENTINEL_PROMPT}_vid`,
      audio: `${SENTINEL_PROMPT}_aud`,
      music: `${SENTINEL_PROMPT}_mus`,
    },
    lastChecks: {
      [`${SENTINEL}_check`]: true,
    },
  };
  return {
    data: {
      ...data,
      activeProjectId: "prj-1",
      studio: seededStudio,
      studioByProject: { "prj-1": seededStudio },
    },
    ui: createInitialWorkbenchUi(),
    past: [],
    future: [],
    dirty: false,
    hydrated: false,
  };
}

function assertNoSentinel(studio: WorkbenchStore["data"]["studio"], label: string): void {
  const serialized = JSON.stringify(studio);
  expect(serialized, `${label}: leaked sentinel`).not.toContain(SENTINEL);
  expect(serialized, `${label}: leaked tag`).not.toContain(SENTINEL_TAG);
  expect(serialized, `${label}: leaked prompt`).not.toContain(SENTINEL_PROMPT);
}

function assertEmptyStudioFields(studio: WorkbenchStore["data"]["studio"]): void {
  const empty = createEmptyStudio();
  expect(studio.title).toBe(empty.title);
  expect(studio.body).toBe(empty.body);
  expect(studio.hashtags).toEqual([]);
  expect(studio.pictureGallery).toEqual([]);
  expect(studio.videoShots).toEqual([]);
  expect(studio.audioTranscript).toBe("");
  expect(studio.musicPrompt).toBe("");
  expect(studio.lastChecks).toBeNull();
  expect(studio.genPrompts).toEqual(empty.genPrompts);
  expect((studio as { draftId?: string }).draftId).toBeUndefined();
  expect((studio as { customTitle?: string }).customTitle).toBeUndefined();
}

describe("CV-145 B1 cross-project studio state isolation", () => {
  it("AC1+AC2: chat/send (Home -> New Project) isolates new project studio and restores old on switch back", () => {
    const s0 = createSeededStore();
    const s1 = workbenchReducer(s0, {
      type: "chat/send",
      intent: "project",
      message: { id: "m-new-1", role: "user", text: "New Bluesky project" },
      project: {
        id: "prj-home-new",
        workspaceId: s0.data.activeWorkspaceId,
        personaId: s0.data.activePersonaId,
        name: "Fresh Home Project",
        icon: "edit",
        updated: "Just now",
        threadId: "th-home-new",
        boardId: "brd-home-new",
        habit: "text-pics",
        brief: "Fresh brief",
      },
      projectThread: {
        id: "th-home-new",
        workspaceId: s0.data.activeWorkspaceId,
        title: "Fresh Home Project",
        updated: "Just now",
        messages: [],
      },
      board: {
        id: "brd-home-new",
        workspaceId: s0.data.activeWorkspaceId,
        name: "Fresh Home Board",
        panX: 0,
        panY: 0,
        zoom: 1,
        tool: "select",
        snapToGrid: true,
        nodes: [],
        wires: [],
        frames: [],
        selectedNodeIds: [],
      },
    });

    expect(s1.data.activeProjectId).toBe("prj-home-new");
    assertNoSentinel(s1.data.studio, "chat/send new project");
    assertEmptyStudioFields(s1.data.studio);

    // Switching back restores old project studio intact.
    const s2 = workbenchReducer(s1, { type: "project/switch", projectId: "prj-1" });
    expect(s2.data.studio.body).toContain(SENTINEL);
    expect(s2.data.studio.hashtags).toContain(SENTINEL_TAG);
    expect(s2.data.studio.genPrompts?.write).toBe(SENTINEL_PROMPT);
  });

  it("AC1+AC2: project/create isolates new project studio and saves old studio", () => {
    const s0 = createSeededStore();
    const s1 = workbenchReducer(s0, { type: "project/create", name: "Created via dialog" });
    expect(s1.data.activeProjectId).not.toBe("prj-1");
    assertNoSentinel(s1.data.studio, "project/create");
    assertEmptyStudioFields(s1.data.studio);

    const s2 = workbenchReducer(s1, { type: "project/switch", projectId: "prj-1" });
    expect(s2.data.studio.title).toContain(SENTINEL);
  });

  it("AC1+AC2: reply/toProject isolates new project studio and saves old studio", () => {
    const s0 = createSeededStore();
    const s1 = workbenchReducer(s0, {
      type: "reply/toProject",
      messageId: "m-reply-1",
      project: {
        id: "prj-reply-new",
        workspaceId: s0.data.activeWorkspaceId,
        personaId: s0.data.activePersonaId,
        name: "Reply Project",
        icon: "edit",
        updated: "Just now",
        threadId: "th-reply-new",
        boardId: "brd-reply-new",
        habit: "text-pics",
        brief: "Reply brief",
      },
      thread: {
        id: "th-reply-new",
        workspaceId: s0.data.activeWorkspaceId,
        title: "Reply Project",
        updated: "Just now",
        messages: [],
      },
      board: {
        id: "brd-reply-new",
        workspaceId: s0.data.activeWorkspaceId,
        name: "Reply Board",
        panX: 0,
        panY: 0,
        zoom: 1,
        tool: "select",
        snapToGrid: true,
        nodes: [],
        wires: [],
        frames: [],
        selectedNodeIds: [],
      },
    });
    expect(s1.data.activeProjectId).toBe("prj-reply-new");
    assertNoSentinel(s1.data.studio, "reply/toProject");
    assertEmptyStudioFields(s1.data.studio);

    const s2 = workbenchReducer(s1, { type: "project/switch", projectId: "prj-1" });
    expect(s2.data.studio.body).toContain(SENTINEL);
  });

  it("AC1+AC2: project/switch to project without studioByProject entry starts empty", () => {
    const s0 = createSeededStore();
    const s1 = workbenchReducer(s0, { type: "project/switch", projectId: "prj-2" });
    expect(s1.data.activeProjectId).toBe("prj-2");
    assertNoSentinel(s1.data.studio, "project/switch prj-2");
    expect(s1.data.studio.title).toBe("");
    expect(s1.data.studio.body).toBe("");
    expect(s1.data.studio.hashtags).toEqual([]);
    expect(s1.data.studio.pictureGallery).toEqual([]);
    expect(s1.data.studio.lastChecks).toBeNull();
    expect(s1.data.studio.genPrompts?.write).toBe("");

    const s2 = workbenchReducer(s1, { type: "project/switch", projectId: "prj-1" });
    expect(s2.data.studio.body).toContain(SENTINEL);
  });

  it("AC3: project/delete falling back to project without entry does not leak deleted studio", () => {
    const s0 = createSeededStore();
    const withoutEntry = { ...s0.data.studioByProject };
    delete withoutEntry["prj-2"];
    const store = { ...s0, data: { ...s0.data, studioByProject: withoutEntry } };
    const s1 = workbenchReducer(store, { type: "project/delete", projectId: "prj-1" });
    expect(s1.data.activeProjectId).toBe("prj-2");
    assertNoSentinel(s1.data.studio, "project/delete fallback");
    expect(s1.data.studioByProject["prj-1"]).toBeUndefined();
    expect(s1.data.studio.body).toBe("");
  });

  it("AC3: deleting the last project resets active studio to empty", () => {
    const s0 = createSeededStore();
    const onlyOne = {
      ...s0,
      data: {
        ...s0.data,
        projects: s0.data.projects.filter((p) => p.id === "prj-1"),
        studioByProject: { "prj-1": s0.data.studio },
      },
    };
    const s1 = workbenchReducer(onlyOne, { type: "project/delete", projectId: "prj-1" });
    expect(s1.data.activeProjectId).toBe("");
    assertNoSentinel(s1.data.studio, "project/delete last project");
    assertEmptyStudioFields(s1.data.studio);
  });

  it("studio/bindDraft targeting another project without entry does not leak active studio", () => {
    const s0 = createSeededStore();
    const s1 = workbenchReducer(s0, {
      type: "studio/bindDraft",
      projectId: "prj-2",
      draftId: "draft-prj-2",
      title: "Project 2 Draft",
      body: "Clean body for project 2",
    });
    const prj2Studio = s1.data.studioByProject["prj-2"];
    expect(prj2Studio).toBeDefined();
    expect(prj2Studio.draftId).toBe("draft-prj-2");
    expect(prj2Studio.body).toBe("Clean body for project 2");
    assertNoSentinel(prj2Studio, "studio/bindDraft target prj-2");
    // Active project studio remains untouched.
    expect(s1.data.studio.body).toContain(SENTINEL);
  });

  it("persona/setActive resolving back to the active project does not wipe unsaved studio edits", () => {
    const s0 = createSeededStore();
    const unsaved = { ...s0.data.studio, body: "UNSAVED_LIVE_BODY" };
    const store: WorkbenchStore = {
      ...s0,
      data: {
        ...s0.data,
        activeProjectId: "prj-1",
        activeWorkspaceId: "ws-personal",
        activePersonaId: "per-maya",
        projects: s0.data.projects.filter((p) => p.id === "prj-1"),
        personas: [
          ...s0.data.personas,
          {
            ...s0.data.personas[0],
            id: "per-same-ws",
            workspaceId: "ws-personal",
            name: "Same Workspace Persona",
            accounts: {},
          },
        ],
        studio: unsaved,
        studioByProject: {},
      },
    };
    const s1 = workbenchReducer(store, { type: "persona/setActive", personaId: "per-same-ws" });
    expect(s1.data.activeProjectId).toBe("prj-1");
    expect(s1.data.studio.body).toBe("UNSAVED_LIVE_BODY");
  });

  it("AC4: seeded random-click/action sequence (>=60 steps) stays crash-free with zero cross-project leak", () => {
    let seed = 145202701;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    let store = createSeededStore();
    const oldProjectId = "prj-1";
    const freshProjectIds: string[] = [];

    for (let step = 0; step < 80; step++) {
      const roll = nextRand();
      if (roll < 0.2 && freshProjectIds.length < 4) {
        const pid = `prj-rand-${step}`;
        freshProjectIds.push(pid);
        store = workbenchReducer(store, {
          type: "chat/send",
          intent: "project",
          message: { id: `m-${step}`, role: "user", text: `Prompt ${step}` },
          project: {
            id: pid,
            workspaceId: store.data.activeWorkspaceId,
            personaId: store.data.activePersonaId,
            name: `Rand ${step}`,
            icon: "edit",
            updated: "Just now",
            threadId: `th-rand-${step}`,
            boardId: `brd-rand-${step}`,
            habit: "text-pics",
            brief: `Brief ${step}`,
          },
          projectThread: {
            id: `th-rand-${step}`,
            workspaceId: store.data.activeWorkspaceId,
            title: `Rand ${step}`,
            updated: "Just now",
            messages: [],
          },
          board: {
            id: `brd-rand-${step}`,
            workspaceId: store.data.activeWorkspaceId,
            name: `Board ${step}`,
            panX: 0,
            panY: 0,
            zoom: 1,
            tool: "select",
            snapToGrid: true,
            nodes: [],
            wires: [],
            frames: [],
            selectedNodeIds: [],
          },
        });
      } else if (roll < 0.45) {
        store = workbenchReducer(store, { type: "nav/set", nav: roll < 0.32 ? "home" : "studio" });
      } else if (roll < 0.7) {
        const allIds = store.data.projects.map((p) => p.id);
        const pick = allIds[Math.floor(nextRand() * allIds.length)];
        if (pick) store = workbenchReducer(store, { type: "project/switch", projectId: pick });
      } else if (roll < 0.85 && freshProjectIds.length > 0) {
        const targetPid = freshProjectIds[Math.floor(nextRand() * freshProjectIds.length)];
        store = workbenchReducer(store, {
          type: "studio/bindDraft",
          projectId: targetPid,
          draftId: `draft-${targetPid}`,
          title: `Title ${targetPid}`,
          body: `Generated body for ${targetPid}`,
        });
      } else {
        store = workbenchReducer(store, { type: "nav/set", nav: "project" });
      }

      if (store.data.activeProjectId !== oldProjectId) {
        assertNoSentinel(store.data.studio, `step ${step} active=${store.data.activeProjectId}`);
      }
      for (const pid of freshProjectIds) {
        const st = store.data.studioByProject[pid];
        if (st) assertNoSentinel(st, `step ${step} studioByProject[${pid}]`);
      }
    }
    expect(store.data.projects.some((p) => p.id === oldProjectId)).toBe(true);
    const back = workbenchReducer(store, { type: "project/switch", projectId: oldProjectId });
    expect(back.data.studio.body).toContain(SENTINEL);
  });
});
