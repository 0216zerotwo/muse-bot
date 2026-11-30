import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatInstructionsSheet, INSTRUCTION_TEMPLATES } from "@/companion/ChatInstructionsSheet";
import { ChatModelBar } from "@/companion/ChatModelBar";
import { ChatThread, EmptyThread } from "@/companion/ChatThread";
import { CompanionScreen } from "@/companion/CompanionScreen";
import { CompanionShell } from "@/companion/CompanionShell";
import { Composer } from "@/companion/Composer";
import { CreationsView } from "@/companion/Creations";
import { KnowledgeVault } from "@/companion/KnowledgeVault";
import { PromptsPanel } from "@/companion/PromptsPanel";
import { ConnectionsView, IdeasView } from "@/companion/TabViews";
import {
  CREATIONS_CHANGED_EVENT,
  expandSnippetTemplate,
  fetchChatContext,
  regenerateReply,
  resolveSnippetTemplate,
  setChatInstructions,
  type ChatContextUsage,
  type CompanionState,
  type CreationsPayload,
  type KnowledgeDocument,
  type KnowledgePayload,
  type ModelsPayload,
  type PromptSnippet,
} from "@/companion/companion-api";
import { artifactFormatForLanguage, fileExtensionForLanguage } from "@/companion/fileKinds";
import { ArtifactProvider, inferArtifactType, useArtifact } from "@/companion/muse/ArtifactContext";
import { ArtifactPane } from "@/companion/muse/ArtifactPane";
import { SideChatSheet } from "@/companion/muse/SideChatSheet";
import { chatItems, replyRoute } from "@/companion/presentation";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import { listSessions, parseWebuiThreadPayload } from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { ChatSummary, UIMessage } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

const {
  requestMutationMock,
  streamState,
  sessionsState,
  historyState,
  fetchApprovalsMock,
  fetchAllApprovalsMock,
  fetchModelsMock,
  fetchComputerMock,
  fetchFeedMock,
  fetchCompanionStateMock,
  fetchHelpersMock,
  searchChatsMock,
  fetchSnippetsMock,
  fetchBookmarksMock,
  fetchChatContextMock,
  fetchCreationsMock,
  fetchKnowledgeMock,
  fetchMcpPresetsMock,
  fetchIdeasMock,
} = vi.hoisted(() => ({
  requestMutationMock: vi.fn(),
  streamState: {
    messages: [] as UIMessage[],
    isStreaming: false,
    goalState: null,
    send: vi.fn<(...args: unknown[]) => unknown>(() => ({
      messageId: "m-sent",
      turnId: "t-sent",
      delivery: Promise.resolve(),
    })),
    stop: vi.fn(),
    transcribeAudio: vi.fn(async () => ""),
    streamError: null,
    dismissStreamError: vi.fn(),
    beginTurnRegenerate: vi.fn<(_turnId: string) => () => void>(() => vi.fn()),
    forgetLiveTurn: vi.fn(),
  },
  sessionsState: {
    sessions: [] as ChatSummary[],
    refresh: vi.fn(async () => undefined),
    createChat: vi.fn(async () => "side-new"),
  },
  historyState: {
    messages: [] as UIMessage[],
    loading: false,
    version: 1,
    hasPendingToolCalls: false,
    refresh: vi.fn(),
  },
  fetchApprovalsMock: vi.fn(),
  fetchAllApprovalsMock: vi.fn(),
  fetchModelsMock: vi.fn(),
  fetchComputerMock: vi.fn(),
  fetchFeedMock: vi.fn(),
  fetchCompanionStateMock: vi.fn(),
  fetchHelpersMock: vi.fn(),
  searchChatsMock: vi.fn(),
  fetchSnippetsMock: vi.fn(),
  fetchBookmarksMock: vi.fn(),
  fetchChatContextMock: vi.fn(),
  fetchCreationsMock: vi.fn(),
  fetchKnowledgeMock: vi.fn(),
  fetchMcpPresetsMock: vi.fn(),
  fetchIdeasMock: vi.fn(),
}));

const mockClient = {
  status: "open" as const,
  onStatus: vi.fn(() => () => undefined),
  onApprovalUpdate: vi.fn(() => () => undefined),
  onFeedUpdate: vi.fn(() => () => undefined),
  onThreadEvent: vi.fn(() => () => undefined),
  subscribe: vi.fn(() => () => undefined),
  requestMutation: requestMutationMock,
} as unknown as NanobotClient;

vi.mock("@/providers/ClientProvider", async (original) => {
  const actual = await original<typeof import("@/providers/ClientProvider")>();
  return {
    ...actual,
    useClient: () => ({ client: mockClient, token: "tok-w7" }),
  };
});

vi.mock("@/companion/Pet", async (original) => {
  const actual = await original<typeof import("@/companion/Pet")>();
  return {
    ...actual,
    PetLibraryProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

vi.mock("@/hooks/useNanobotStream", () => ({
  useNanobotStream: () => streamState,
}));

vi.mock("@/hooks/useSessions", () => ({
  useSessions: () => sessionsState,
  useSessionHistory: () => historyState,
}));

vi.mock("@/lib/api", async (original) => {
  const actual = await original<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchMcpPresets: (...args: unknown[]) => fetchMcpPresetsMock(...args),
  };
});

vi.mock("@/companion/companion-api", async (original) => {
  const actual = await original<typeof import("@/companion/companion-api")>();
  return {
    ...actual,
    fetchApprovals: (...args: unknown[]) => fetchApprovalsMock(...args),
    fetchAllApprovals: (...args: unknown[]) => fetchAllApprovalsMock(...args),
    fetchModels: (...args: unknown[]) => fetchModelsMock(...args),
    fetchComputer: (...args: unknown[]) => fetchComputerMock(...args),
    fetchFeed: (...args: unknown[]) => fetchFeedMock(...args),
    fetchCompanionState: (...args: unknown[]) => fetchCompanionStateMock(...args),
    fetchHelpers: (...args: unknown[]) => fetchHelpersMock(...args),
    searchChats: (...args: unknown[]) => searchChatsMock(...args),
    fetchSnippets: (...args: unknown[]) => fetchSnippetsMock(...args),
    fetchBookmarks: (...args: unknown[]) => fetchBookmarksMock(...args),
    fetchChatContext: (...args: unknown[]) => fetchChatContextMock(...args),
    fetchCreations: (...args: unknown[]) => fetchCreationsMock(...args),
    fetchKnowledge: (...args: unknown[]) => fetchKnowledgeMock(...args),
    fetchIdeas: (...args: unknown[]) => fetchIdeasMock(...args),
  };
});

const baseCompanion: CompanionState = {
  name: "小橘",
  avatar: "pet:orange-cat",
  chat_id: "main",
  tone: "warm",
  user_name: null,
  style_note: null,
  onboarded: true,
  timezone: "Asia/Shanghai",
  updated_at: null,
};

const sampleModels: ModelsPayload = {
  presets: [
    {
      name: "gpt-4o",
      model: "gpt-4o-2026",
      provider: "openai",
      vendor: "openai",
      reasoning_effort: null,
      max_tokens: 8192,
      temperature: 0.2,
      context_window_tokens: 128000,
    },
    {
      name: "claude-sonnet",
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      vendor: "anthropic",
      reasoning_effort: "high",
      max_tokens: 8192,
      temperature: 0.2,
      context_window_tokens: 200000,
    },
  ],
  max_tool_iterations: 40,
  default: "gpt-4o",
  fallbacks: ["claude-sonnet"],
  settings: { enabled: false, router: null, fixed: null, models: {} },
  health: {},
  decisions: [],
};

function makeKnowledgeDoc(idx: number, overrides: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    id: `kb-${idx}`,
    title: `知识文档 ${idx}`,
    filename: `doc-${idx}.md`,
    collection: idx % 2 === 0 ? "工程" : "默认",
    mime: "text/markdown",
    size_bytes: 2048,
    char_count: 600 + idx * 50,
    chunk_count: 2,
    content_sha256: `sha-${idx}`,
    origin: "upload",
    created_at: 1_700_000_000 + idx * 10,
    updated_at: 1_700_000_000 + idx * 10,
    ...overrides,
  };
}

function renderWithClient(ui: ReactNode) {
  return render(
    <ClientProvider client={mockClient} token="tok-w7">
      {ui}
    </ClientProvider>,
  );
}

function stubViewportMedia(options: { width1024?: boolean; width1280?: boolean; coarse?: boolean } = {}) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("1280px")
        ? Boolean(options.width1280)
        : query.includes("1024px")
          ? Boolean(options.width1024)
          : query.includes("coarse")
            ? Boolean(options.coarse)
            : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

function createFileDragEventData(files: File[]) {
  return {
    types: ["Files"],
    files,
    items: files.map((file) => ({
      kind: "file",
      type: file.type,
      getAsFile: () => file,
    })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  stubViewportMedia({ width1024: true, width1280: false });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async () => undefined),
      readText: vi.fn(async () => "剪贴板里的代码片段"),
    },
  });
  requestMutationMock.mockResolvedValue({ ok: true });
  fetchApprovalsMock.mockResolvedValue([]);
  fetchAllApprovalsMock.mockResolvedValue([]);
  fetchModelsMock.mockResolvedValue(sampleModels);
  fetchComputerMock.mockResolvedValue({
    running: false,
    since: null,
    page: null,
    hold: null,
    handoff: null,
    last_action: null,
  });
  fetchFeedMock.mockResolvedValue({
    instructions: "",
    daily: false,
    time: "08:00",
    generated_at: null,
    posts: [],
  });
  fetchCompanionStateMock.mockResolvedValue(baseCompanion);
  fetchHelpersMock.mockResolvedValue({
    helpers: [],
    templates: [],
    max: 12,
    groups: [],
    max_group: 6,
  });
  searchChatsMock.mockResolvedValue([]);
  fetchSnippetsMock.mockResolvedValue({ snippets: [], reserved_commands: ["stop", "retry"] });
  fetchBookmarksMock.mockResolvedValue({ bookmarks: [], total: 0 });
  fetchChatContextMock.mockResolvedValue({
    key: "websocket:main",
    model: "gpt-4o-2026",
    model_preset: "gpt-4o",
    reasoning_effort: null,
    context_window: 128000,
    estimated_tokens: 1200,
    message_count: 2,
    usage_ratio: 0.01,
    system_instructions: null,
    pinned_knowledge: [],
  } satisfies ChatContextUsage);
  fetchCreationsMock.mockResolvedValue({
    items: [],
    counts: { image: 0, video: 0, document: 0, audio: 0 },
  } satisfies CreationsPayload);
  fetchKnowledgeMock.mockResolvedValue({
    documents: [],
    collections: [],
    stats: { doc_count: 0, chunk_count: 0, total_bytes: 0 },
  } satisfies KnowledgePayload);
  fetchMcpPresetsMock.mockResolvedValue({ presets: [] });
  fetchIdeasMock.mockResolvedValue({ ideas: [], generated_at: Date.now(), pending: false });

  streamState.messages = [];
  streamState.isStreaming = false;
  streamState.streamError = null;
  streamState.send = vi.fn(() => ({
    messageId: "m-sent",
    turnId: "t-sent",
    delivery: Promise.resolve(),
  }));
  streamState.transcribeAudio = vi.fn(async () => "");
  sessionsState.sessions = [
    {
      key: "websocket:main",
      channel: "websocket",
      chatId: "main",
      createdAt: 1,
      updatedAt: 2,
      title: "主要聊天",
      preview: "",
    },
    {
      key: "websocket:side-1",
      channel: "websocket",
      chatId: "side-1",
      createdAt: 1,
      updatedAt: 3,
      title: "重构旁聊",
      preview: "讨论架构",
    },
  ];
  historyState.messages = [];
  historyState.loading = false;
  historyState.version = 1;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as { PersonalBotAndroid?: unknown }).PersonalBotAndroid;
});

describe("Wave 7 Bug 1: No duplicate orange cat in empty chat & semantic icons in empty states", () => {
  it("omits second PetStage inside EmptyThread when header pet is already visible, while keeping helper face", () => {
    const { rerender } = render(
      <EmptyThread avatar="pet:orange-cat" hasHeaderPet hint="有事尽管说" />,
    );
    const emptyEl = screen.getByTestId("empty-thread");
    expect(emptyEl.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);
    expect(emptyEl).toHaveTextContent("有事尽管说");

    rerender(
      <EmptyThread
        avatar="pet:orange-cat"
        face={<span data-testid="helper-custom-face">H</span>}
        hasHeaderPet
      />,
    );
    expect(screen.getByTestId("helper-custom-face")).toBeInTheDocument();
  });

  it("renders only the single header pet in an empty CompanionScreen on narrow viewports", async () => {
    stubViewportMedia({ width1024: false, width1280: false, coarse: true });
    const { container } = renderWithClient(
      <CompanionScreen
        companion={baseCompanion}
        session={sessionsState.sessions[0]}
        tab="chat"
        onTab={vi.fn()}
        onOpenMenu={vi.fn()}
        onUpdateCompanion={vi.fn(async () => undefined)}
      />,
    );
    const emptyThread = await screen.findByTestId("empty-thread");
    expect(emptyThread.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-pet-view="true"]')).toHaveLength(1);
  });

  it("replaces duplicate CompanionPet with semantic icons in Creations, KnowledgeVault, Connections, and Ideas empty states", async () => {
    const { container: c1 } = renderWithClient(<CreationsView active />);
    expect(await within(c1).findByTestId("creations-empty-state")).toBeInTheDocument();
    expect(c1.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);

    const { container: c2 } = renderWithClient(<KnowledgeVault active />);
    expect(await within(c2).findByTestId("knowledge-empty-state")).toBeInTheDocument();
    expect(c2.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);

    const { container: c3 } = renderWithClient(<ConnectionsView active />);
    expect(await within(c3).findByTestId("tab-empty-state")).toHaveTextContent("还没有连接任何服务");
    expect(c3.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);

    const { container: c4 } = renderWithClient(<IdeasView active onPick={vi.fn()} />);
    expect(await within(c4).findByTestId("ideas-empty-state")).toHaveTextContent("暂时还没有新点子");
    expect(c4.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);
  });
});

describe("Wave 7 Bug 2: ArtifactPane 2.0 split view at 1024px, Viewer->Canvas order, save clears dirty + Ctrl+S, and fileKinds", () => {
  function OpenArtifactHarness() {
    const { openArtifact } = useArtifact();
    return (
      <button
        type="button"
        onClick={() =>
          openArtifact({
            type: "html",
            title: "分屏原型",
            code: "<h1>初版</h1>",
            language: "html",
          })
        }
      >
        打开画布
      </button>
    );
  }

  it("enables 预览 | 编辑 | 分屏 at 1024px, toggles wide expand, clears dirty & fires CREATIONS_CHANGED_EVENT on Ctrl+S save", async () => {
    // 1024px desktop (below old 1280px gate!)
    stubViewportMedia({ width1024: true, width1280: false });
    requestMutationMock.mockResolvedValue({
      ok: true,
      saved_id: "文档/split-demo.html",
      version_count: 0,
    });

    const creationsChangedListener = vi.fn();
    window.addEventListener(CREATIONS_CHANGED_EVENT, creationsChangedListener);
    try {
      renderWithClient(
        <ArtifactProvider>
          <OpenArtifactHarness />
          <CreationsView active />
          <ArtifactPane />
        </ArtifactProvider>,
      );

      await waitFor(() => expect(fetchCreationsMock).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByRole("button", { name: "打开画布" }));
      const pane = await screen.findByTestId("artifact-pane-desktop");
      expect(pane).toHaveAttribute("data-artifact-pane", "true");

      // All three tabs appear at 1024px!
      expect(within(pane).getByRole("tab", { name: "预览" })).toBeInTheDocument();
      expect(within(pane).getByRole("tab", { name: "编辑" })).toBeInTheDocument();
      const splitTab = within(pane).getByRole("tab", { name: "分屏" });
      fireEvent.click(splitTab);
      expect(within(pane).getByTestId("artifact-split-view")).toBeInTheDocument();

      // Wide expand toggle switches outer wrapper data-expanded & button aria-pressed
      const expandBtn = within(pane).getByTestId("artifact-expand-toggle");
      expect(pane.parentElement).toHaveAttribute("data-expanded", "false");
      expect(expandBtn).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(expandBtn);
      expect(pane.parentElement).toHaveAttribute("data-expanded", "true");
      expect(within(pane).getByRole("button", { name: "退出宽屏" })).toHaveAttribute("aria-pressed", "true");

      // Edit makes it dirty, then Ctrl+S saves, clears dirty badge, and triggers CreationsView reload
      const editor = within(pane).getByTestId("artifact-code-editor") as HTMLTextAreaElement;
      fireEvent.change(editor, { target: { value: "<h1>已保存版本</h1>" } });
      expect(within(pane).getByTestId("artifact-dirty-badge")).toBeInTheDocument();

      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith("companion.creations.save", {
          title: "分屏原型",
          content: "<h1>已保存版本</h1>",
          format: "html",
        }),
      );
      await waitFor(() => expect(within(pane).queryByTestId("artifact-dirty-badge")).toBeNull());
      expect(creationsChangedListener).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(fetchCreationsMock).toHaveBeenCalledTimes(2));
    } finally {
      window.removeEventListener(CREATIONS_CHANGED_EVENT, creationsChangedListener);
    }
  });

  it("allows opening chat file previews in ArtifactPane desktop split view via ArtifactProvider > ViewerProvider order", async () => {
    stubViewportMedia({ width1024: true, width1280: true });
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("# 聊天文档\n\n来自消息附件", { status: 200 }),
    );
    streamState.messages = [
      {
        id: "m-doc-1",
        turnId: "t-doc-1",
        role: "assistant",
        content: "已生成文档，见下方附件。",
        createdAt: Date.now(),
        media: [
          {
            kind: "file",
            name: "report.md",
            url: "/f/chat/report.md",
          },
        ],
      },
    ];

    renderWithClient(
      <CompanionScreen
        companion={baseCompanion}
        session={sessionsState.sessions[0]}
        tab="chat"
        onTab={vi.fn()}
        onOpenMenu={vi.fn()}
        onUpdateCompanion={vi.fn(async () => undefined)}
      />,
    );

    const fileLink = (await screen.findAllByRole("link", { name: /report/ }))[0];
    fireEvent.click(fileLink);

    const editInCanvasBtn = await screen.findByRole("button", { name: "在画布编辑" });
    fireEvent.click(editInCanvasBtn);

    const pane = await screen.findByTestId("artifact-pane-desktop");
    expect(within(pane).getByRole("tab", { name: "分屏" })).toHaveAttribute("aria-selected", "true");
    expect(within(pane).getByTestId("artifact-split-view")).toBeInTheDocument();
    expect(within(pane).getByTestId("artifact-code-editor")).toHaveValue("# 聊天文档\n\n来自消息附件");
  });

  it("maps mdown, mkd, and xhtml extensions consistently across fileKinds and ArtifactContext", () => {
    expect(fileExtensionForLanguage("mdown")).toBe("md");
    expect(fileExtensionForLanguage("mkd")).toBe("md");
    expect(fileExtensionForLanguage("xhtml")).toBe("html");
    expect(artifactFormatForLanguage("mdown")).toBe("md");
    expect(artifactFormatForLanguage("mkd")).toBe("md");
    expect(artifactFormatForLanguage("xhtml")).toBe("html");
    expect(inferArtifactType("mdown", "# Hi")).toBe("markdown");
    expect(inferArtifactType("mkd", "# Hi")).toBe("markdown");
    expect(inferArtifactType("xhtml", "<html><body>Hi</body></html>")).toBe("html");
  });
});

describe("Wave 7 Bug 3: Dropping files onto Composer never freezes CompanionScreen drag overlay", () => {
  it("clears screen-drop-overlay when a file is dropped directly on Composer and attaches the image", async () => {
    const origFileReader = globalThis.FileReader;
    class MockFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.result = "data:image/png;base64,iVBORw0KGgo=";
        this.onload?.();
      }
    }
    vi.stubGlobal("FileReader", MockFileReader);

    try {
      const { container } = renderWithClient(
        <CompanionScreen
          companion={baseCompanion}
          session={sessionsState.sessions[0]}
          tab="chat"
          onTab={vi.fn()}
          onOpenMenu={vi.fn()}
          onUpdateCompanion={vi.fn(async () => undefined)}
        />,
      );

      const file = new File(["fake-png"], "preview.png", { type: "image/png" });
      const dataTransfer = createFileDragEventData([file]);
      const dropHost = container.firstElementChild?.firstElementChild as HTMLElement;

      fireEvent.dragEnter(dropHost, { dataTransfer });
      expect(screen.getByTestId("screen-drop-overlay")).toBeInTheDocument();

      const composerInput = screen.getByLabelText("发消息");
      const composerBox = composerInput.closest("div.c-card") ?? composerInput;
      fireEvent.drop(composerBox, { dataTransfer });

      await waitFor(() => expect(screen.queryByTestId("screen-drop-overlay")).toBeNull());
      expect(await screen.findByLabelText("移除")).toBeInTheDocument();
    } finally {
      vi.stubGlobal("FileReader", origFileReader);
    }
  });
});

describe("Wave 7 Bug 4: '/' shortcut keeps side chat intact and ignores events inside ArtifactPane", () => {
  it("keeps sideChatId active when pressing '/' in a side chat, and does not steal focus from ArtifactPane", async () => {
    stubViewportMedia({ width1024: true, width1280: true });
    renderWithClient(<CompanionShell />);

    // Open Drawer via 菜单 button, then switch to side chat "重构旁聊"
    const menuBtn = await screen.findByRole("button", { name: "菜单" });
    fireEvent.click(menuBtn);
    const sideBtn = await screen.findByRole("button", { name: /^重构旁聊/ });
    fireEvent.click(sideBtn);
    await waitFor(() => expect(screen.getByRole("button", { name: "旁聊设置" })).toBeInTheDocument());

    const composer = screen.getByLabelText("发消息") as HTMLTextAreaElement;
    composer.blur();
    expect(document.activeElement).not.toBe(composer);

    // Press '/' on document body while inside side chat -> focuses composer AND stays on side chat
    fireEvent.keyDown(document.body, { key: "/" });
    await waitFor(() => expect(document.activeElement).toBe(composer));
    expect(screen.getByRole("button", { name: "旁聊设置" })).toBeInTheDocument();

    // Press '/' from inside an element marked data-artifact-pane="true" -> does NOT steal focus
    composer.blur();
    const fakePane = document.createElement("div");
    fakePane.setAttribute("data-artifact-pane", "true");
    const paneBtn = document.createElement("button");
    paneBtn.textContent = "画布按钮";
    fakePane.appendChild(paneBtn);
    document.body.appendChild(fakePane);
    try {
      paneBtn.focus();
      fireEvent.keyDown(paneBtn, { key: "/" });
      expect(document.activeElement).toBe(paneBtn);
    } finally {
      fakePane.remove();
    }
  });
});

describe("Wave 7 Bug 5: GFM table CSV download uses Android bridge saveTextFile", () => {
  it("routes CSV export through window.PersonalBotAndroid.saveTextFile when available", () => {
    const saveTextFile = vi.fn();
    (window as { PersonalBotAndroid?: Record<string, unknown> }).PersonalBotAndroid = {
      saveTextFile,
    };

    render(
      <MarkdownTextRenderer>
        {"| 名称 | 数值 |\n| --- | --- |\n| 延迟 | 12ms |"}
      </MarkdownTextRenderer>,
    );

    fireEvent.click(screen.getByRole("button", { name: "下载 CSV" }));
    expect(saveTextFile).toHaveBeenCalledTimes(1);
    const [csv, filename, mime] = saveTextFile.mock.calls[0] as [string, string, string];
    expect(csv).toContain("名称,数值");
    expect(csv).toContain("延迟,12ms");
    expect(filename).toBe("table.csv");
    expect(mime).toBe("text/csv");
  });
});

describe("Wave 7 Bug 6: Failed send keeps attachments, voice transcript ref avoids stale overwrite, and error/re-entry guards", () => {
  it("keeps selected image attachments when onSend returns false or rejects", async () => {
    const origFileReader = globalThis.FileReader;
    class MockFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.result = "data:image/png;base64,iVBORw0KGgo=";
        this.onload?.();
      }
    }
    vi.stubGlobal("FileReader", MockFileReader);

    try {
      const onSend = vi.fn(() => Promise.resolve(false));
      const { container } = renderWithClient(
        <Composer value="带图消息" onChange={vi.fn()} onSend={onSend} onStop={vi.fn()} connected streaming={false} />,
      );

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      const img = new File(["img"], "shot.png", { type: "image/png" });
      fireEvent.change(fileInput, { target: { files: [img] } });
      expect(await screen.findByLabelText("移除")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      // Attachment must remain after failed send
      expect(screen.getByLabelText("移除")).toBeInTheDocument();
    } finally {
      vi.stubGlobal("FileReader", origFileReader);
    }
  });

  it("appends delayed voice transcript to the latest edited draft instead of overwriting with stale closure text", async () => {
    let resolveTranscript!: (text: string) => void;
    const transcribePromise = new Promise<string>((resolve) => {
      resolveTranscript = resolve;
    });

    const mockTrack = { stop: vi.fn() };
    const mockStream = { getTracks: () => [mockTrack] } as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => mockStream) },
    });

    const origMediaRecorder = globalThis.MediaRecorder;
    const origFileReader = globalThis.FileReader;
    let recorderStarted = false;
    class MockMediaRecorder {
      static isTypeSupported = () => true;
      state: RecordingState = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
        recorderStarted = true;
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["audio-bytes"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    class MockAudioReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL() {
        this.result = "data:audio/webm;base64,AAAA";
        this.onload?.();
      }
    }
    vi.stubGlobal("MediaRecorder", MockMediaRecorder);
    vi.stubGlobal("FileReader", MockAudioReader);
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    function ControlledComposer() {
      const [val, setVal] = useState("");
      return (
        <Composer
          value={val}
          onChange={setVal}
          onSend={vi.fn(() => true)}
          onStop={vi.fn()}
          transcribeAudio={() => transcribePromise}
          connected
          streaming={false}
        />
      );
    }

    try {
      renderWithClient(<ControlledComposer />);
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(recorderStarted).toBe(true));

      // Stop recording to enter transcribing state
      now += 1500;
      fireEvent.click(screen.getByRole("button", { name: "停止录音" }));

      // User types new text while audio is still being transcribed
      const input = (await screen.findByLabelText("发消息")) as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "转写中手动输入" } });

      await act(async () => {
        resolveTranscript("语音追加内容");
        await transcribePromise;
      });

      await waitFor(() => expect(input.value).toBe("转写中手动输入 语音追加内容"));
    } finally {
      vi.stubGlobal("MediaRecorder", origMediaRecorder);
      vi.stubGlobal("FileReader", origFileReader);
    }
  });

  it("surfaces error feedback, rolls back optimistic regenerate state, and guards against duplicate re-entrant mutations", async () => {
    const rollbackSpy = vi.fn();
    streamState.beginTurnRegenerate = vi.fn(() => rollbackSpy);
    let rejectRegen!: (err: Error) => void;
    requestMutationMock.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectRegen = rej;
        }),
    );

    streamState.messages = [
      { id: "u-1", turnId: "t-1", role: "user", content: "你好", createdAt: 1000 },
      { id: "a-1", turnId: "t-1", role: "assistant", content: "测试回复内容", createdAt: 1001 },
    ];

    renderWithClient(
      <CompanionScreen
        companion={baseCompanion}
        session={sessionsState.sessions[0]}
        tab="chat"
        onTab={vi.fn()}
        onOpenMenu={vi.fn()}
        onUpdateCompanion={vi.fn(async () => undefined)}
      />,
    );

    // Click regenerate twice rapidly -> only 1 beginTurnRegenerate & 1 mutation sent
    const regenBtn = await screen.findByRole("button", { name: "重新生成" });
    fireEvent.click(regenBtn);
    fireEvent.click(regenBtn);
    expect(streamState.beginTurnRegenerate).toHaveBeenCalledTimes(1);
    expect(streamState.beginTurnRegenerate).toHaveBeenCalledWith("t-1");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).not.toHaveBeenCalled();

    await act(async () => {
      rejectRegen(new Error("后端模型暂时不可用"));
    });

    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    const errBanner = await screen.findByTestId("chat-action-error");
    expect(errBanner).toHaveTextContent("重新生成失败：后端模型暂时不可用");
    fireEvent.click(within(errBanner).getByRole("button", { name: "关闭操作错误提示" }));
    expect(screen.queryByTestId("chat-action-error")).toBeNull();
  });

  it("surfaces CompanionShell action error when fork fails", async () => {
    stubViewportMedia({ width1024: true, width1280: true });
    streamState.messages = [
      { id: "u-1", turnId: "t-1", role: "user", content: "你好", createdAt: 1000 },
      { id: "a-1", turnId: "t-1", role: "assistant", content: "可以分叉的消息", createdAt: 1001 },
    ];
    requestMutationMock.mockRejectedValueOnce(new Error("分叉超限"));

    renderWithClient(<CompanionShell />);
    await screen.findByText("可以分叉的消息");

    fireEvent.click(screen.getAllByRole("button", { name: "从这里分叉旁聊" })[0]);
    const errAlert = await screen.findByTestId("shell-action-error");
    expect(errAlert).toHaveTextContent("分叉旁聊失败：分叉超限");
  });
});

describe("Wave 7 Feature 1: Model provenance badge (model_meta) & Regenerate with another model", () => {
  it("projects sanitized model_meta from stream_end and persisted message payloads into UIMessage.modelMeta", () => {
    const parsed = parseWebuiThreadPayload({
      schemaVersion: 1,
      projection: "events",
      events: [
        {
          event: "message",
          chat_id: "main",
          message_id: "m-persisted",
          turn_id: "t-p1",
          role: "assistant",
          text: "持久化回复",
          created_at_ms: 1700000001000,
          model_meta: {
            model: "claude-sonnet-4-5",
            provider: "anthropic",
            model_preset: "claude-sonnet",
            reasoning_effort: "high",
            fallback: false,
          },
        },
        {
          event: "delta",
          chat_id: "main",
          message_id: "m-stream",
          turn_id: "t-s1",
          text: "流式降级回复",
          created_at_ms: 1700000002000,
        },
        {
          event: "stream_end",
          chat_id: "main",
          message_id: "m-stream",
          turn_id: "t-s1",
          model_meta: {
            model: "gpt-4o-mini",
            provider: "openai",
            model_preset: "backup-fast",
            fallback: true,
          },
        },
      ],
    });

    const projected = projectThreadEvents(parsed.events);
    expect(projected[0].modelMeta).toEqual({
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      model_preset: "claude-sonnet",
      reasoning_effort: "high",
      fallback: false,
    });
    expect(projected[1].modelMeta).toEqual({
      model: "gpt-4o-mini",
      provider: "openai",
      model_preset: "backup-fast",
      fallback: true,
    });
  });

  it("renders model provenance badge with fallback pill and dispatches regenerate with model_preset and persist=false", async () => {
    const msg: UIMessage = {
      id: "a-meta",
      turnId: "t-meta",
      role: "assistant",
      content: "这是一条带有模型溯源的回复",
      createdAt: Date.now(),
      modelMeta: {
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        model_preset: "claude-sonnet",
        reasoning_effort: "high",
        fallback: true,
      },
    };
    expect(replyRoute(msg, new Map())).toEqual({
      answeredBy: "claude-sonnet",
      why: null,
      fallback: true,
      model: "claude-sonnet-4-5",
      provider: "anthropic",
      reasoningEffort: "high",
    });

    const userMsg: UIMessage = {
      id: "u-meta",
      turnId: "t-meta",
      role: "user",
      content: "请对比分析一下",
      createdAt: Date.now() - 1000,
    };
    const onRegenerateWithModel = vi.fn();
    render(
      <ChatThread
        items={chatItems([userMsg, msg], Date.now(), [])}
        routes={new Map()}
        onMessageAction={vi.fn()}
        onRegenerateWithModel={onRegenerateWithModel}
        regenerateModels={sampleModels.presets.map((p) => ({ name: p.name, model: p.model }))}
      />,
    );

    const badge = screen.getByTestId("reply-model-badge");
    expect(badge).toHaveTextContent("由 claude-sonnet 回答");
    expect(badge).toHaveTextContent("高思考");
    expect(screen.getByTestId("reply-model-fallback")).toHaveTextContent("原模型出错，换了备用");

    // Expand provenance detail line
    fireEvent.click(badge);
    expect(badge).toHaveTextContent("模型：claude-sonnet-4-5");
    expect(badge).toHaveTextContent("服务商：anthropic");

    // Open 「换个模型重新生成」 dropdown and choose claude-sonnet
    fireEvent.click(screen.getByTestId("regenerate-model-trigger"));
    const menu = screen.getByTestId("regenerate-model-menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: /claude-sonnet/ }));
    expect(onRegenerateWithModel).toHaveBeenCalledWith(msg, "claude-sonnet");

    // Verify wire contract helper payload
    await regenerateReply(mockClient, "main", "t-meta", {
      model_preset: "claude-sonnet",
      reasoning_effort: "high",
      persist: false,
    });
    expect(requestMutationMock).toHaveBeenCalledWith("companion.chats.change", {
      id: "main",
      action: "regenerate",
      turn_id: "t-meta",
      model_preset: "claude-sonnet",
      reasoning_effort: "high",
      persist: false,
    });
  });
});

describe("Wave 7 Feature 2: Per-chat custom instructions & pinned knowledge documents", () => {
  it("parses system_instructions, has_instructions, and pinned_knowledge_ids from /api/sessions", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          sessions: [
            {
              key: "websocket:main",
              created_at: "2026-11-30T01:00:00Z",
              updated_at: "2026-11-30T02:00:00Z",
              title: "代码审查",
              preview: "请看补丁",
              system_instructions: "严格代码审查",
              has_instructions: true,
              pinned_knowledge_ids: ["kb-1", "kb-2"],
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const sessions = await listSessions("tok-w7");
    expect(sessions[0].systemInstructions).toBe("严格代码审查");
    expect(sessions[0].hasInstructions).toBe(true);
    expect(sessions[0].pinnedKnowledgeIds).toEqual(["kb-1", "kb-2"]);

    // Verify setChatInstructions wire contract
    await setChatInstructions(mockClient, "main", {
      system_instructions: "精简结论",
      pinned_knowledge_ids: ["kb-1"],
    });
    expect(requestMutationMock).toHaveBeenCalledWith("companion.chats.change", {
      id: "main",
      action: "set_instructions",
      system_instructions: "精简结论",
      pinned_knowledge_ids: ["kb-1"],
    });
  });

  it("supports quick templates, enforces max 5 pinned knowledge docs, prunes deleted ids, and saves via set_instructions", async () => {
    const sixDocs = [1, 2, 3, 4, 5, 6].map((n) => makeKnowledgeDoc(n));
    fetchKnowledgeMock.mockResolvedValue({
      documents: sixDocs,
      collections: ["默认", "工程"],
      stats: { doc_count: 6, chunk_count: 12, total_bytes: 12288 },
    } satisfies KnowledgePayload);
    requestMutationMock.mockResolvedValue({
      ok: true,
      system_instructions: INSTRUCTION_TEMPLATES[0].text,
      pinned_knowledge_ids: ["kb-1", "kb-2", "kb-3", "kb-4", "kb-5"],
    });

    const onSaved = vi.fn();
    const onClose = vi.fn();
    renderWithClient(
      <ChatInstructionsSheet
        open
        chatId="main"
        chatTitle="主对话"
        initialInstructions={null}
        initialPinnedIds={["kb-1", "kb-deleted-stale"]}
        onClose={onClose}
        onSaved={onSaved}
      />,
    );

    await screen.findByText("知识文档 6");
    // Deleted doc id is pruned so counter shows 1 / 5
    expect(screen.getByTestId("pinned-knowledge-counter")).toHaveTextContent("已选 1 / 5");

    // Click quick template "+ 精简结论"
    fireEvent.click(screen.getByRole("button", { name: "+ 精简结论" }));
    expect(screen.getByLabelText("本会话专属系统指令")).toHaveValue(INSTRUCTION_TEMPLATES[0].text);

    // Select 4 more docs (reaching max 5) -> 6th doc becomes disabled
    for (const idx of [2, 3, 4, 5]) {
      fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(`知识文档 ${idx}`) }));
    }
    expect(screen.getByTestId("pinned-knowledge-counter")).toHaveTextContent("已选 5 / 5");
    expect(screen.getByRole("checkbox", { name: /知识文档 6/ })).toBeDisabled();

    // Save calls companion.chats.change action="set_instructions"
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith("companion.chats.change", {
        id: "main",
        action: "set_instructions",
        system_instructions: INSTRUCTION_TEMPLATES[0].text,
        pinned_knowledge_ids: ["kb-1", "kb-2", "kb-3", "kb-4", "kb-5"],
      }),
    );
    expect(onSaved).toHaveBeenCalledWith({
      system_instructions: INSTRUCTION_TEMPLATES[0].text,
      pinned_knowledge_ids: ["kb-1", "kb-2", "kb-3", "kb-4", "kb-5"],
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("renders 指令 / 知识 N capsule in ChatModelBar and instructions entry in SideChatSheet", () => {
    const onOpenInstructions = vi.fn();
    const session: ChatSummary = {
      key: "websocket:side-1",
      channel: "websocket",
      chatId: "side-1",
      createdAt: 1,
      updatedAt: 2,
      title: "架构讨论",
      preview: "",
      hasInstructions: true,
      systemInstructions: "直接给方案",
      pinnedKnowledgeIds: ["kb-1", "kb-2"],
    };
    const contextUsage: ChatContextUsage = {
      key: "websocket:side-1",
      model: "gpt-4o-2026",
      model_preset: "gpt-4o",
      reasoning_effort: null,
      context_window: 128000,
      estimated_tokens: 4000,
      message_count: 4,
      usage_ratio: 0.03,
      system_instructions: "直接给方案",
      pinned_knowledge: [
        { id: "kb-1", title: "架构总览", collection: "工程", chars: 800 },
        { id: "kb-2", title: "接口规范", collection: "工程", chars: 600 },
      ],
    };

    renderWithClient(
      <>
        <ChatModelBar
          chatId="side-1"
          session={session}
          models={sampleModels}
          contextUsage={contextUsage}
          hasMessages
          streaming={false}
          connected
          onOpenInstructions={onOpenInstructions}
        />
        <SideChatSheet
          chat={session}
          onClose={vi.fn()}
          onRename={vi.fn()}
          onDelete={vi.fn()}
          onOpenInstructions={onOpenInstructions}
        />
      </>,
    );

    const capsule = screen.getByTestId("chat-instructions-capsule");
    expect(capsule).toHaveTextContent("指令 · 知识 2");
    fireEvent.click(capsule);
    expect(onOpenInstructions).toHaveBeenCalledTimes(1);

    // Context popover shows active instructions & pinned knowledge docs summary
    fireEvent.click(screen.getByTestId("chat-context-capsule"));
    expect(screen.getByText(/已启用本会话专属指令/)).toBeInTheDocument();
    expect(screen.getByText(/已置顶 2 篇知识文档/)).toBeInTheDocument();

    // SideChatSheet also exposes instructions button
    const sideInstrBtn = screen.getByRole("button", { name: /会话指令与置顶知识（已设指令 · 知识 2）/ });
    fireEvent.click(sideInstrBtn);
    expect(onOpenInstructions).toHaveBeenCalledWith(session);
  });

  it("fetchChatContext preserves system_instructions and pinned_knowledge from backend", async () => {
    const mockContext: ChatContextUsage = {
      key: "websocket:main",
      model: "gpt-4o-2026",
      model_preset: "gpt-4o",
      reasoning_effort: null,
      context_window: 128000,
      estimated_tokens: 1000,
      message_count: 1,
      usage_ratio: 0.01,
      system_instructions: "仅用中文",
      pinned_knowledge: [{ id: "kb-1", title: "文档A", collection: "默认", chars: 500 }],
    };
    fetchChatContextMock.mockResolvedValueOnce(mockContext);
    const res = await fetchChatContext("tok-w7", "main");
    expect(res.system_instructions).toBe("仅用中文");
    expect(res.pinned_knowledge).toEqual([{ id: "kb-1", title: "文档A", collection: "默认", chars: 500 }]);
  });
});

describe("Wave 7 Feature 3: Dynamic prompt snippet variables ({{date}}, {{time}}, {{weekday}}, {{datetime}}, {{clipboard}})", () => {
  it("expands date/time/weekday/datetime synchronously and clipboard asynchronously with graceful fallback", async () => {
    const fixedNow = new Date(2026, 10, 30, 9, 5, 0); // 2026-11-30 09:05 Monday
    const expanded = expandSnippetTemplate(
      "日期={{date}} 时间={{time}} 星期={{weekday}} 完整={{datetime}} 剪贴板={{clipboard}} 主题={{input}}",
      "发布检查",
      { now: fixedNow, clipboard: "v2.0.1" },
    );
    expect(expanded.text).toBe("日期=2026-11-30 时间=09:05 星期=星期一 完整=2026-11-30 09:05 剪贴板=v2.0.1 主题=发布检查");
    expect(expanded.cursorEnd).toBe(expanded.text.length);

    // Async resolve reads clipboard
    const resolved = await resolveSnippetTemplate("粘贴：{{clipboard}} | {{date}}", "", { now: fixedNow });
    expect(resolved.text).toBe("粘贴：剪贴板里的代码片段 | 2026-11-30");

    // Permission denied degrades gracefully to empty string
    vi.spyOn(navigator.clipboard, "readText").mockRejectedValueOnce(new Error("NotAllowedError"));
    const fallbackResolved = await resolveSnippetTemplate("粘贴：[{{clipboard}}]", "", { now: fixedNow });
    expect(fallbackResolved.text).toBe("粘贴：[]");
  });

  it("expands {{date}} and {{clipboard}} when picked from Composer slash menu, and offers one-click variable capsules in PromptsPanel", async () => {
    const snippet: PromptSnippet = {
      id: "s-daily",
      title: "日报模板",
      command: "daily",
      category: "工作",
      body: "日期 {{date}} | 参考：{{clipboard}} | 进展：{{input}}",
      pinned: true,
      builtin: false,
      updated_at_ms: 1000,
    };
    fetchSnippetsMock.mockResolvedValue({ snippets: [snippet], reserved_commands: ["stop"] });

    let latestValue = "/daily";
    const onChange = vi.fn((next: string) => {
      latestValue = next;
    });

    const { rerender } = renderWithClient(
      <Composer
        value={latestValue}
        onChange={onChange}
        onSend={vi.fn(() => true)}
        onStop={vi.fn()}
        connected
        streaming={false}
      />,
    );

    const option = await screen.findByRole("button", { name: /日报模板/ });
    fireEvent.click(option);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalled();
      const last = onChange.mock.calls.at(-1)?.[0] ?? "";
      expect(last).toMatch(/^日期 \d{4}-\d{2}-\d{2} \| 参考：剪贴板里的代码片段 \| 进展：$/);
      expect(last).not.toContain("{{date}}");
      expect(last).not.toContain("{{clipboard}}");
    });

    // Verify PromptsPanel editor has one-click variable insertion capsules
    rerender(<PromptsPanel active />);
    const panel = await screen.findByTestId("prompts-panel");
    fireEvent.click(within(panel).getByRole("button", { name: "新建" }));
    const editor = await screen.findByTestId("snippet-editor-sheet");
    const varBar = within(editor).getByTestId("snippet-var-bar");

    fireEvent.click(within(varBar).getByRole("button", { name: /\{\{date\}\}/ }));
    fireEvent.click(within(varBar).getByRole("button", { name: /\{\{clipboard\}\}/ }));
    expect(within(editor).getByLabelText("提示词模板内容")).toHaveValue("{{date}}{{clipboard}}");
  });
});
