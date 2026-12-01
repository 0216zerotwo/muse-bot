import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BookmarksSheet } from "@/companion/BookmarksSheet";
import { ChatInstructionsSheet } from "@/companion/ChatInstructionsSheet";
import { ChatModelBar } from "@/companion/ChatModelBar";
import { ChatThread, ReasoningBlock } from "@/companion/ChatThread";
import {
  bulkChangeChats,
  createChatFolder,
  deleteChatFolder,
  moveChatsToFolder,
  renameChatFolder,
  reorderChatFolders,
  updateKnowledgeContent,
  type KnowledgeDocument,
  type KnowledgeDocumentDetail,
  type KnowledgePayload,
  type MessageBookmark,
} from "@/companion/companion-api";
import { exportThread } from "@/companion/exportThread";
import { downloadTextFile } from "@/companion/fileKinds";
import { KnowledgeCitationSheet } from "@/companion/KnowledgeCitationSheet";
import { KnowledgeVault } from "@/companion/KnowledgeVault";
import { ArtifactProvider, useArtifact } from "@/companion/muse/ArtifactContext";
import { ArtifactPane } from "@/companion/muse/ArtifactPane";
import { MuseDrawer } from "@/companion/muse/Drawer";
import { MuseSheet } from "@/companion/muse/Sheet";
import { SideChatSheet } from "@/companion/muse/SideChatSheet";
import { chatItems } from "@/companion/presentation";
import { SourcesBar } from "@/companion/SourcesBar";
import { formatSpeechRate, SPEECH_RATE_STORAGE_KEY, SPEECH_RATES, useSpeechPlayer } from "@/companion/useSpeechPlayer";
import { KnowledgePreviewContext, parseKnowledgeHref, WebLink } from "@/components/WebLink";
import { listSessionsWithFolders } from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { ChatFolder, ChatSummary, ThreadProjectionEvent, UIMessage } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";
import {
  stripKatexLegacyFonts,
  stripLegacyKatexFontSources,
  syncWorkerAssetsToManifest,
} from "../../vite.config";

const requestMutation = vi.fn();

const mockClient = {
  status: "open",
  requestMutation,
  subscribe: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
  onThreadEvent: vi.fn(() => () => undefined),
  onFeedUpdate: vi.fn(() => () => undefined),
  onApprovalUpdate: vi.fn(() => () => undefined),
  onChat: vi.fn(() => () => undefined),
  onError: vi.fn(() => () => undefined),
  onRunStatus: vi.fn(() => () => undefined),
  getRunStartedAt: vi.fn(() => null),
  getRunTurnId: vi.fn(() => null),
  getGoalState: vi.fn(() => null),
  hasUnsettledRun: vi.fn(() => false),
  finishRunLocally: vi.fn(),
  sendMessage: vi.fn(() => true),
  sendAttachments: vi.fn(() => true),
  transcribeAudio: vi.fn(async () => ""),
} as unknown as NanobotClient;

function renderWithClient(ui: React.ReactNode, token = "tok-w8") {
  return render(
    <ClientProvider client={mockClient} token={token}>
      {ui}
    </ClientProvider>,
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeDoc(overrides: Partial<KnowledgeDocument> = {}): KnowledgeDocument {
  return {
    id: "doc-alpha",
    title: "架构手册",
    filename: "arch.md",
    collection: "工程",
    mime: "text/markdown",
    size_bytes: 512,
    char_count: 180,
    chunk_count: 2,
    content_sha256: "abc123",
    origin: "upload",
    created_at: 1_700_000_000,
    updated_at: 1_700_000_100,
    ...overrides,
  };
}

function makeKnowledgePayload(docs: KnowledgeDocument[]): KnowledgePayload {
  const counts: Record<string, number> = {};
  for (const d of docs) {
    counts[d.collection] = (counts[d.collection] ?? 0) + 1;
  }
  return {
    documents: docs,
    collections: Object.keys(counts),
    collection_counts: counts,
    stats: {
      doc_count: docs.length,
      chunk_count: docs.reduce((s, d) => s + d.chunk_count, 0),
      total_bytes: docs.reduce((s, d) => s + d.size_bytes, 0),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  delete (window as unknown as { PersonalBotAndroid?: unknown }).PersonalBotAndroid;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Wave 8 P0: Vite KaTeX legacy font stripping & manifest sync", () => {
  it("strips .woff and .ttf fallbacks while preserving all .woff2 declarations", () => {
    const sampleCss = [
      `@font-face{font-family:KaTeX_AMS;src:url(fonts/KaTeX_AMS-Regular.woff2) format("woff2"),url(fonts/KaTeX_AMS-Regular.woff) format("woff"),url(fonts/KaTeX_AMS-Regular.ttf) format("truetype");font-weight:400}`,
      `@font-face{font-family:KaTeX_Main;src:url("fonts/KaTeX_Main-Bold.ttf") format("truetype"),url("fonts/KaTeX_Main-Bold.woff2") format("woff2"),url("fonts/KaTeX_Main-Bold.woff") format("woff")}`,
      `@font-face{font-family:KaTeX_Size3;src:url(data:font/woff2;base64,AAAA) format("woff2"),url(fonts/KaTeX_Size3-Regular.woff) format("woff")}`,
    ].join("\n");

    const stripped = stripLegacyKatexFontSources(sampleCss);
    expect(stripped).toContain('url(fonts/KaTeX_AMS-Regular.woff2) format("woff2")');
    expect(stripped).toContain('url("fonts/KaTeX_Main-Bold.woff2") format("woff2")');
    expect(stripped).toContain('url(data:font/woff2;base64,AAAA) format("woff2")');
    expect(stripped).not.toMatch(/\.woff(?:["')?#]|$)/);
    expect(stripped).not.toMatch(/\.ttf(?:["')?#]|$)/);
    expect(stripped).not.toContain('format("truetype")');
    expect(stripped).not.toContain('format("woff")');

    const plugin = stripKatexLegacyFonts();
    const rawTransform = plugin.transform;
    const invokeTransform = (code: string, id: string) => {
      if (typeof rawTransform === "function") {
        return rawTransform.call({} as never, code, id);
      }
      if (rawTransform && typeof rawTransform === "object" && "handler" in rawTransform) {
        return rawTransform.handler.call({} as never, code, id);
      }
      return null;
    };

    const katexResult = invokeTransform(sampleCss, "C:\\repo\\web\\node_modules\\katex\\dist\\katex.min.css");
    expect(katexResult).toBeTruthy();
    const outCode = typeof katexResult === "object" && katexResult && "code" in katexResult ? String(katexResult.code) : "";
    expect(outCode).toContain(".woff2");
    expect(outCode).not.toContain(".ttf");

    // Non-KaTeX stylesheets are never altered.
    const appCss = `@font-face{font-family:CustomBrand;src:url(fonts/brand.woff) format("woff")}`;
    expect(invokeTransform(appCss, "/repo/web/src/styles/app.css")).toBeNull();

    // Missing output dir returns empty array gracefully without throwing.
    expect(syncWorkerAssetsToManifest("Z:/nonexistent-dist-dir-wave8")).toEqual([]);
  });
});

describe("Wave 8 Bug 1: ChatInstructionsSheet preserves draft across polling re-renders", () => {
  it("does not wipe draft or checkboxes when initialPinnedIds gets a fresh array ref while open", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(makeKnowledgePayload([makeDoc({ id: "doc-1", title: "需求文档" })])));
    vi.stubGlobal("fetch", fetchMock);
    const onSave = vi.fn(async () => undefined);
    const onClose = vi.fn();

    const { rerender } = renderWithClient(
      <ChatInstructionsSheet
        open
        chatId="chat-main"
        chatTitle="主对话"
        initialInstructions="原始指令"
        initialPinnedIds={["doc-1"]}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    const textarea = screen.getByLabelText("本会话专属系统指令") as HTMLTextAreaElement;
    expect(textarea.value).toBe("原始指令");
    fireEvent.change(textarea, { target: { value: "用户正在编辑的草稿内容" } });

    const docCheckbox = await screen.findByRole("checkbox", { name: /需求文档/ });
    expect(docCheckbox).toHaveAttribute("aria-checked", "true");
    fireEvent.click(docCheckbox);
    expect(docCheckbox).toHaveAttribute("aria-checked", "false");

    // Simulate 15s polling parent re-render passing a new array reference for initialPinnedIds.
    rerender(
      <ClientProvider client={mockClient} token="tok-w8">
        <ChatInstructionsSheet
          open
          chatId="chat-main"
          chatTitle="主对话"
          initialInstructions="原始指令"
          initialPinnedIds={["doc-1"]}
          onSave={onSave}
          onClose={onClose}
        />
      </ClientProvider>,
    );

    expect((screen.getByLabelText("本会话专属系统指令") as HTMLTextAreaElement).value).toBe("用户正在编辑的草稿内容");
    expect(screen.getByRole("checkbox", { name: /需求文档/ })).toHaveAttribute("aria-checked", "false");

    // Switching to another chat re-hydrates cleanly.
    rerender(
      <ClientProvider client={mockClient} token="tok-w8">
        <ChatInstructionsSheet
          open
          chatId="chat-side-2"
          chatTitle="旁聊 2"
          initialInstructions="旁聊专属指令"
          initialPinnedIds={["doc-1"]}
          onSave={onSave}
          onClose={onClose}
        />
      </ClientProvider>,
    );
    expect((screen.getByLabelText("本会话专属系统指令") as HTMLTextAreaElement).value).toBe("旁聊专属指令");
    expect(screen.getByRole("checkbox", { name: /需求文档/ })).toHaveAttribute("aria-checked", "true");
  });
});

describe("Wave 8 Bug 2 & Feature 4: Speech player mid-playback error, Android grace & rate toggle", () => {
  it("recovers cleanly from mid-playback audio.onerror and syncs 1.0x/1.25x/1.5x playbackRate", async () => {
    const createdAudios: Array<{
      playbackRate: number;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];

    class MockAudio {
      playbackRate = 1;
      currentTime = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      pause = vi.fn();
      play = vi.fn(async () => undefined);
      constructor() {
        createdAudios.push(this);
      }
    }

    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ok: true, url: "/media/tts/wave8-test.mp3", cached: true })),
    );
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-tts");
    URL.revokeObjectURL = vi.fn();

    function SpeechHarness() {
      const player = useSpeechPlayer({ token: "tok-w8", ttsEnabled: true });
      return (
        <div>
          <span data-testid="sp-status">{player.status}</span>
          <span data-testid="sp-rate">{formatSpeechRate(player.rate)}</span>
          <button type="button" onClick={() => void player.play("这是一段需要朗读的回复内容", "m1")}>
            play
          </button>
          <button type="button" onClick={() => player.cycleRate()}>
            cycle
          </button>
        </div>
      );
    }

    try {
      render(<SpeechHarness />);
      expect(SPEECH_RATES).toEqual([1, 1.25, 1.5]);
      expect(screen.getByTestId("sp-rate").textContent).toBe("1.0x");

      fireEvent.click(screen.getByRole("button", { name: "play" }));
      await waitFor(() => expect(screen.getByTestId("sp-status").textContent).toBe("playing"));
      expect(createdAudios[0]?.playbackRate).toBe(1);

      // Cycle playback rate live during playback: 1.0x -> 1.25x -> 1.5x -> 1.0x.
      fireEvent.click(screen.getByRole("button", { name: "cycle" }));
      expect(screen.getByTestId("sp-rate").textContent).toBe("1.25x");
      expect(createdAudios[0]?.playbackRate).toBe(1.25);
      expect(localStorage.getItem(SPEECH_RATE_STORAGE_KEY)).toBe("1.25");

      fireEvent.click(screen.getByRole("button", { name: "cycle" }));
      expect(screen.getByTestId("sp-rate").textContent).toBe("1.5x");
      expect(createdAudios[0]?.playbackRate).toBe(1.5);

      // Mid-playback audio.onerror must stop cleanly instead of staying stuck in "playing".
      act(() => {
        createdAudios[0]?.onerror?.();
      });
      expect(screen.getByTestId("sp-status").textContent).toBe("idle");
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it("honors Android TTS cold-start grace period before stopping on speaking() === false", () => {
    vi.useFakeTimers();
    let androidSpeaking = false;
    (window as unknown as { PersonalBotAndroid?: unknown }).PersonalBotAndroid = {
      speak: vi.fn(),
      stopSpeaking: vi.fn(),
      speaking: () => androidSpeaking,
    };

    function AndroidSpeechHarness() {
      const player = useSpeechPlayer({ token: "tok-w8", ttsEnabled: false });
      return (
        <div>
          <span data-testid="an-status">{player.status}</span>
          <button type="button" onClick={() => void player.play("安卓端冷启动朗读", "m-an")}>
            play
          </button>
        </div>
      );
    }

    render(<AndroidSpeechHarness />);
    fireEvent.click(screen.getByRole("button", { name: "play" }));
    expect(screen.getByTestId("an-status").textContent).toBe("playing");

    // Within the 2.5s cold-start grace period, speaking() === false must NOT prematurely cancel.
    act(() => {
      vi.advanceTimersByTime(1_200);
    });
    expect(screen.getByTestId("an-status").textContent).toBe("playing");

    // Android TTS spins up at 1.6s, then finishes at 2.4s -> transitions cleanly to idle.
    androidSpeaking = true;
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(screen.getByTestId("an-status").textContent).toBe("playing");

    androidSpeaking = false;
    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(screen.getByTestId("an-status").textContent).toBe("idle");
  });
});

describe("Wave 8 Bug 3 & Feature 5: Deferred revokeObjectURL & 3-format thread export (.md/.html/.json)", () => {
  it("defers URL.revokeObjectURL by 1500ms in downloadTextFile and exports html/json/md", async () => {
    vi.useFakeTimers();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const createMock = vi.fn(() => "blob:wave8-download");
    const revokeMock = vi.fn();
    URL.createObjectURL = createMock;
    URL.revokeObjectURL = revokeMock;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    try {
      expect(downloadTextFile("hello", "note.txt", "text/plain;charset=utf-8")).toBe(true);
      expect(createMock).toHaveBeenCalledTimes(1);
      expect(revokeMock).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(1_400);
      });
      expect(revokeMock).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(revokeMock).toHaveBeenCalledWith("blob:wave8-download");

      // Export standalone HTML via browser download
      const fetchMock = vi.fn(async (url: string) => {
        if (url.includes("format=html")) {
          return new Response("<!doctype html><html><body><details>thought</details></body></html>", {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Disposition": 'attachment; filename="report.html"',
            },
          });
        }
        return new Response('{"messages":[]}', {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Disposition": 'attachment; filename="report.json"',
          },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const htmlRes = await exportThread("tok-w8", "chat-1", { format: "html", title: "测试报告" });
      expect(htmlRes.format).toBe("html");
      expect(htmlRes.filename).toBe("report.html");
      expect(htmlRes.method).toBe("download");
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/sessions/websocket%3Achat-1/export?format=html"),
        expect.any(Object),
      );

      // Export JSON routes through Android saveTextFile when bridge is present.
      const saveTextFile = vi.fn();
      (window as unknown as { PersonalBotAndroid?: unknown }).PersonalBotAndroid = { saveTextFile };
      const jsonRes = await exportThread("tok-w8", "chat-1", { format: "json", title: "测试报告" });
      expect(jsonRes.format).toBe("json");
      expect(jsonRes.method).toBe("android");
      expect(saveTextFile).toHaveBeenCalledWith('{"messages":[]}', "report.json", "application/json");
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("Wave 8 Bug 4 & Feature 3: #knowledge:<docId> WebLink, SourcesBar & KnowledgeCitationSheet", () => {
  it("strips target=_blank on #knowledge links and opens KnowledgeCitationSheet chunk modal", async () => {
    expect(parseKnowledgeHref("#knowledge:doc-42")).toBe("doc-42");
    expect(parseKnowledgeHref("https://example.invalid")).toBeNull();

    const openDocument = vi.fn();
    render(
      <KnowledgePreviewContext.Provider value={openDocument}>
        <div>
          <WebLink href="#knowledge:doc-42">架构规范引用</WebLink>
          <WebLink href="https://example.invalid/docs">外部文档</WebLink>
          <SourcesBar
            sources={[
              { kind: "knowledge", title: "架构规范", url: "#knowledge:doc-42", snippet: "零耦合设计" },
            ]}
          />
        </div>
      </KnowledgePreviewContext.Provider>,
    );

    const kbAnchor = screen.getByRole("link", { name: /架构规范引用/ });
    expect(kbAnchor.getAttribute("target")).toBeNull();
    fireEvent.click(kbAnchor);
    expect(openDocument).toHaveBeenCalledWith("doc-42", "架构规范引用");

    const extAnchor = screen.getByRole("link", { name: /外部文档/ });
    expect(extAnchor.getAttribute("target")).toBe("_blank");

    fireEvent.click(screen.getByRole("button", { name: /架构规范/ }));
    expect(openDocument).toHaveBeenCalledWith("doc-42", "架构规范");

    // KnowledgeCitationSheet loads chunks via readKnowledgeDocument and supports quoting.
    const detail: KnowledgeDocumentDetail = {
      document: makeDoc({ id: "doc-42", title: "架构规范", collection: "工程" }),
      chunks: [{ chunk_index: 0, heading: "核心原则", content: "模块边界保持零耦合。" }],
    };
    requestMutation.mockResolvedValueOnce(detail);
    const onQuoteToAsk = vi.fn();
    const onClose = vi.fn();
    renderWithClient(
      <KnowledgeCitationSheet docId="doc-42" label="架构规范" onClose={onClose} onQuoteToAsk={onQuoteToAsk} />,
    );

    await screen.findByText("模块边界保持零耦合。");
    expect(requestMutation).toHaveBeenCalledWith("companion.knowledge.change", { action: "read", id: "doc-42" });
    fireEvent.click(screen.getByRole("button", { name: "引用去提问" }));
    expect(onQuoteToAsk).toHaveBeenCalledWith(expect.stringContaining("模块边界保持零耦合。"), expect.stringContaining("架构规范"));
  });
});

describe("Wave 8 Bug 5: ChatModelBar Escape isolation, MuseSheet screenId & LiveCodeEditor wrap", () => {
  it("keeps ArtifactPane open when pressing Escape on ChatModelBar, and hides misaligned line numbers when wrapped", async () => {
    function ModelBarWithCanvas() {
      const artifact = useArtifact();
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              artifact.openArtifact({
                type: "code",
                title: "demo.ts",
                code: "const a = 1;\nconst b = 2;",
                language: "typescript",
              })
            }
          >
            open-canvas
          </button>
          <ChatModelBar
            chatId="chat-1"
            session={{
              key: "websocket:chat-1",
              chatId: "chat-1",
              title: "主对话",
              preview: "",
              updatedAt: null,
              modelPreset: "gpt-fast",
              reasoningEffort: null,
            }}
            models={{
              default: "gpt-fast",
              settings: { enabled: false, fixed: null, models: {} },
              presets: [
                { name: "gpt-fast", provider: "openai", model: "gpt-4o-mini", vendor: "openai", base_url: null, description: null, default: true, enabled: true, tier: "balanced", vision: false },
                { name: "gpt-pro", provider: "openai", model: "gpt-4o", vendor: "openai", base_url: null, description: null, default: false, enabled: true, tier: "strong", vision: true },
              ],
            }}
            contextUsage={null}
            hasMessages={false}
            streaming={false}
            connected
          />
          <ArtifactPane />
        </div>
      );
    }

    // Desktop viewport so ArtifactPane mounts side-by-side.
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    renderWithClient(
      <ArtifactProvider>
        <ModelBarWithCanvas />
      </ArtifactProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "open-canvas" }));
    const pane = await screen.findByTestId("artifact-pane-desktop");
    expect(pane).toBeInTheDocument();

    // Open model popover, then hit Escape: popover closes, ArtifactPane stays open.
    fireEvent.click(screen.getByTestId("chat-model-capsule"));
    expect(screen.getByTestId("chat-model-popover")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("chat-model-popover")).toBeNull());
    expect(screen.getByTestId("artifact-pane-desktop")).toBeInTheDocument();

    // LiveCodeEditor starts unwrapped (aligned line numbers visible); enabling wrap hides line numbers.
    expect(within(pane).getByTestId("artifact-line-numbers")).toBeInTheDocument();
    const wrapToggle = within(pane).getByRole("button", { name: /自动换行/ });
    expect(wrapToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wrapToggle);
    expect(wrapToggle).toHaveAttribute("aria-pressed", "true");
    expect(within(pane).queryByTestId("artifact-line-numbers")).toBeNull();
  });

  it("forwards nested MuseSheet screenId cleanly and returns focus on close", async () => {
    function NestedSheetsHarness() {
      const [outerOpen, setOuterOpen] = useState(true);
      const [innerOpen, setInnerOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOuterOpen(true)}>
            outer-trigger
          </button>
          <MuseSheet open={outerOpen} onClose={() => setOuterOpen(false)} title="外层弹窗">
            <button type="button" onClick={() => setInnerOpen(true)}>
              open-inner
            </button>
          </MuseSheet>
          <MuseSheet open={innerOpen} onClose={() => setInnerOpen(false)} title="内层弹窗">
            <p>内层内容</p>
          </MuseSheet>
        </div>
      );
    }
    render(<NestedSheetsHarness />);
    const openInnerBtn = screen.getByRole("button", { name: "open-inner" });
    openInnerBtn.focus();
    fireEvent.click(openInnerBtn);
    expect(screen.getByRole("dialog", { name: "内层弹窗" })).toBeInTheDocument();

    // Escape closes only the topmost inner sheet and returns focus to open-inner inside outer sheet.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "内层弹窗" })).toBeNull());
    expect(screen.getByRole("dialog", { name: "外层弹窗" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(openInnerBtn));
  });
});

describe("Wave 8 Bug 6 & Feature 6: KnowledgeVault race guard, delete-closes-reader & inline content editing", () => {
  it("guards against out-of-order read responses, edits text content via update_content, hides edit on binary docs, and closes reader on delete", async () => {
    const editableDoc = makeDoc({ id: "doc-edit", title: "可编辑笔记", filename: "notes.md", editable: true });
    const binaryDoc = makeDoc({ id: "doc-pdf", title: "只读PDF", filename: "spec.pdf", mime: "application/pdf", editable: false });
    const payload = makeKnowledgePayload([editableDoc, binaryDoc]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)));

    let resolveSlowRead!: (val: KnowledgeDocumentDetail) => void;
    const slowReadPromise = new Promise<KnowledgeDocumentDetail>((resolve) => {
      resolveSlowRead = resolve;
    });

    requestMutation.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === "companion.knowledge.change" && params.action === "read") {
        if (params.id === "doc-pdf") return slowReadPromise;
        return Promise.resolve({
          document: { ...editableDoc, content: "# 原文标题\n旧内容正文", editable: true },
          chunks: [{ chunk_index: 0, heading: "原文标题", content: "旧内容正文" }],
        } satisfies KnowledgeDocumentDetail);
      }
      if (method === "companion.knowledge.change" && params.action === "update_content") {
        const updatedDoc = { ...editableDoc, title: String(params.title || editableDoc.title), content: String(params.content), editable: true };
        return Promise.resolve({
          ...makeKnowledgePayload([updatedDoc, binaryDoc]),
          document: updatedDoc,
        });
      }
      if (method === "companion.knowledge.change" && params.action === "delete") {
        return Promise.resolve(makeKnowledgePayload([binaryDoc]));
      }
      return Promise.resolve({});
    });

    renderWithClient(<KnowledgeVault active />);
    await screen.findByText("可编辑笔记");

    // Start slow read for binaryDoc, close, then open editableDoc -> stale slow response must NOT overwrite.
    fireEvent.click(screen.getByRole("button", { name: /阅读「只读PDF」/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "只读PDF" })).getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("button", { name: /阅读「可编辑笔记」/ }));

    await screen.findByText("旧内容正文");
    await act(async () => {
      resolveSlowRead({
        document: { ...binaryDoc, editable: false },
        chunks: [{ chunk_index: 0, heading: "PDF章节", content: "旧响应不该覆盖" }],
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("旧响应不该覆盖")).toBeNull();
    expect(screen.getByText("旧内容正文")).toBeInTheDocument();

    // Edit content inline -> reads document.content and dispatches update_content.
    fireEvent.click(screen.getByTestId("knowledge-edit-content-btn"));
    const bodyInput = screen.getByTestId("knowledge-content-textarea") as HTMLTextAreaElement;
    expect(bodyInput.value).toBe("# 原文标题\n旧内容正文");
    fireEvent.change(bodyInput, { target: { value: "# 更新标题\n新增核心词 Wave8Token" } });

    // Next refresh read after update_content returns updated chunk.
    requestMutation.mockImplementationOnce((_m: string, params: Record<string, unknown>) =>
      Promise.resolve({
        ...makeKnowledgePayload([{ ...editableDoc, content: String(params.content), editable: true }, binaryDoc]),
        document: { ...editableDoc, content: String(params.content), editable: true },
      }),
    );
    requestMutation.mockResolvedValueOnce({
      document: { ...editableDoc, content: "# 更新标题\n新增核心词 Wave8Token", editable: true },
      chunks: [{ chunk_index: 0, heading: "更新标题", content: "新增核心词 Wave8Token" }],
    });

    fireEvent.click(screen.getByTestId("knowledge-save-content-btn"));
    await screen.findByTestId("knowledge-content-saved-notice");
    expect(requestMutation).toHaveBeenCalledWith(
      "companion.knowledge.change",
      expect.objectContaining({
        action: "update_content",
        id: "doc-edit",
        content: "# 更新标题\n新增核心词 Wave8Token",
      }),
      45_000,
    );
    expect(screen.getByText("新增核心词 Wave8Token")).toBeInTheDocument();

    // Non-editable binary PDF hides 编辑正文 button (reads document.editable === false).
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }));
    requestMutation.mockResolvedValueOnce({
      document: { ...binaryDoc, editable: false },
      chunks: [{ chunk_index: 0, heading: "第1页", content: "PDF 抽取文本" }],
    });
    fireEvent.click(screen.getByRole("button", { name: /阅读「只读PDF」/ }));
    await screen.findByText("PDF 抽取文本");
    expect(screen.queryByTestId("knowledge-edit-content-btn")).toBeNull();

    // Deleting the currently open document automatically closes the reader sheet.
    fireEvent.click(screen.getByRole("button", { name: /删除「只读PDF」/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(screen.queryByTestId("knowledge-reader-sheet")).toBeNull());

    // Direct RPC wrapper sends expected update_content fields.
    requestMutation.mockResolvedValueOnce({ ...payload, document: editableDoc });
    await updateKnowledgeContent(mockClient, "doc-edit", { content: "直调正文", title: "新标题", collection: "研发" }, "研发");
    expect(requestMutation).toHaveBeenLastCalledWith(
      "companion.knowledge.change",
      {
        action: "update_content",
        id: "doc-edit",
        content: "直调正文",
        title: "新标题",
        collection: "研发",
        list_collection: "研发",
      },
      45_000,
    );
  });
});

describe("Wave 8 Feature 1: ReasoningBlock streaming & persisted thread projection", () => {
  it("renders streaming pulse + live preview, defaults collapsed when finished, and projects persisted reasoning events", () => {
    const { rerender, unmount } = render(
      <ReasoningBlock reasoning={"第一步：分析依赖边界\n第二步：校验性能预算"} streaming />,
    );
    expect(screen.getByTestId("reasoning-pulse")).toBeInTheDocument();
    expect(screen.getByTestId("reasoning-live-preview")).toHaveTextContent("第二步：校验性能预算");
    expect(screen.getByTestId("reasoning-toggle")).toHaveTextContent("正在深度思考…");

    rerender(<ReasoningBlock reasoning={"第一步：分析依赖边界\n第二步：校验性能预算"} streaming={false} />);
    const toggle = screen.getByTestId("reasoning-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("已深度思考 · 点击展开");
    expect(screen.queryByTestId("reasoning-content")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("reasoning-content")).toHaveTextContent("第一步：分析依赖边界");
    unmount();

    // Replay persisted reasoning_delta + reasoning_end + assistant message into ChatThread.
    const events: ThreadProjectionEvent[] = [
      { event: "user_message", text: "你好", turn_id: "t1", created_at_ms: 1000 },
      { event: "reasoning_delta", text: "持久化的推理步骤", turn_id: "t1", created_at_ms: 1010 },
      { event: "reasoning_end", turn_id: "t1", created_at_ms: 1020 },
      { event: "message", text: "最终回答内容", turn_id: "t1", created_at_ms: 1030 },
      { event: "turn_end", turn_id: "t1", created_at_ms: 1040 },
    ];
    const projected: UIMessage[] = projectThreadEvents(events);
    const assistant = projected.find((m) => m.role === "assistant");
    expect(assistant?.reasoning).toBe("持久化的推理步骤");
    expect(assistant?.reasoningStreaming).toBeFalsy();

    render(
      <ChatThread
        items={chatItems(projected)}
        typing={false}
        routes={new Map()}
        onDecide={vi.fn(async () => undefined)}
      />,
    );
    expect(screen.getByTestId("reasoning-block")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("reasoning-toggle"));
    expect(screen.getByTestId("reasoning-content")).toHaveTextContent("持久化的推理步骤");
  });
});

describe("Wave 8 Feature 2: BookmarksSheet #tags filtering & multi-tag editing", () => {
  it("filters bookmarks via tag capsule bar and saves added/removed tags", async () => {
    const bm1: MessageBookmark = {
      id: "bm-1",
      chat_id: "chat-1",
      chat_title: "架构评审",
      turn_id: "t1",
      role: "assistant",
      text: "零耦合设计建议",
      note: "重要结论",
      tags: ["架构", "重点"],
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const bm2: MessageBookmark = {
      id: "bm-2",
      chat_id: "chat-2",
      chat_title: "周报",
      turn_id: "t2",
      role: "assistant",
      text: "周五发版清单",
      note: "",
      tags: ["复盘"],
      created_at_ms: 1_700_000_100_000,
      updated_at_ms: 1_700_000_100_000,
    };

    const fetchMock = vi.fn(async (url: string) => {
      const parsed = new URL(url, "http://localhost");
      const tag = parsed.searchParams.get("tag");
      const rows = tag ? [bm1, bm2].filter((b) => (b.tags ?? []).includes(tag)) : [bm1, bm2];
      return jsonResponse({ bookmarks: rows, tags: ["复盘", "架构", "重点"] });
    });
    vi.stubGlobal("fetch", fetchMock);
    requestMutation.mockResolvedValue({
      bookmarks: [{ ...bm1, tags: ["架构", "性能"] }, bm2],
      tags: ["复盘", "性能", "架构"],
    });

    renderWithClient(<BookmarksSheet open onClose={vi.fn()} />);

    const tagFilter = await screen.findByTestId("bookmark-tag-filter");
    expect(within(tagFilter).getByRole("tab", { name: "架构" })).toBeInTheDocument();

    // Filter by #复盘
    fireEvent.click(within(tagFilter).getByRole("tab", { name: "复盘" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("tag=%E5%A4%8D%E7%9B%98"), expect.any(Object)),
    );
    await waitFor(() => expect(screen.queryByText("零耦合设计建议")).toBeNull());
    expect(screen.getByText("周五发版清单")).toBeInTheDocument();

    // Back to 全部, edit bm1 tags: remove 重点, add 性能
    fireEvent.click(within(tagFilter).getByRole("tab", { name: "全部" }));
    await screen.findByText("零耦合设计建议");
    fireEvent.click(screen.getByRole("button", { name: "编辑备注" }));
    const tagsEditor = screen.getByTestId("bookmark-tags-editor");
    fireEvent.click(within(tagsEditor).getByRole("button", { name: "删除标签 重点" }));
    const tagInput = screen.getByLabelText("添加收藏标签");
    fireEvent.change(tagInput, { target: { value: "#性能" } });
    fireEvent.click(screen.getByRole("button", { name: "添加标签" }));
    fireEvent.click(screen.getByRole("button", { name: "保存备注" }));

    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.bookmarks.change", {
        action: "update",
        id: "bm-1",
        note: "重要结论",
        tags: ["架构", "性能"],
      }),
    );
  });
});

describe("Wave 8 Feature 5: Side-chat folders, bulk multi-select & 3-format exports", () => {
  it("parses folders from GET /api/sessions and exercises folder/move/bulk RPC wrappers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          sessions: [
            {
              key: "websocket:side-1",
              chat_id: "side-1",
              title: "性能排查",
              preview: "检查构建体积",
              folder_id: "f-eng",
              updated_at: "2026-12-01T10:00:00Z",
            },
          ],
          folders: [{ id: "f-eng", name: "工程项目", color: "blue", order: 0 }],
        }),
      ),
    );
    const { sessions, folders } = await listSessionsWithFolders("tok-w8");
    expect(folders).toEqual([{ id: "f-eng", name: "工程项目", color: "blue", order: 0 }]);
    expect(sessions[0]?.folderId).toBe("f-eng");

    requestMutation.mockResolvedValue({ folders: [] });
    await createChatFolder(mockClient, "工作", "green");
    await renameChatFolder(mockClient, "f-eng", { name: "研发", color: "violet" });
    await deleteChatFolder(mockClient, "f-eng");
    await reorderChatFolders(mockClient, ["f-2", "f-1"]);
    await moveChatsToFolder(mockClient, ["side-1"], "f-2");
    await bulkChangeChats(mockClient, ["side-1", "side-2"], "archive");

    expect(requestMutation).toHaveBeenCalledWith("companion.chats.change", {
      action: "folder_create",
      name: "工作",
      color: "green",
    });
    expect(requestMutation).toHaveBeenCalledWith("companion.chats.change", {
      action: "folder_rename",
      folder_id: "f-eng",
      name: "研发",
      color: "violet",
    });
    expect(requestMutation).toHaveBeenCalledWith("companion.chats.change", {
      action: "folder_delete",
      folder_id: "f-eng",
    });
    expect(requestMutation).toHaveBeenCalledWith("companion.chats.change", {
      action: "folder_reorder",
      folder_ids: ["f-2", "f-1"],
    });
    expect(requestMutation).toHaveBeenCalledWith("companion.chats.change", {
      action: "move",
      ids: ["side-1"],
      folder_id: "f-2",
    });
    expect(requestMutation).toHaveBeenCalledWith("companion.chats.change", {
      action: "bulk",
      ids: ["side-1", "side-2"],
      op: "archive",
    });
  });

  it("supports creating/collapsing folders, bulk operations, and 3-format export in MuseDrawer & SideChatSheet", async () => {
    const folders: ChatFolder[] = [{ id: "f-work", name: "工作", color: "blue", order: 0 }];
    const sideChats: ChatSummary[] = [
      {
        key: "websocket:s1",
        chatId: "s1",
        title: "需求拆解",
        preview: "先梳理接口",
        updatedAt: null,
        folderId: "f-work",
      },
      {
        key: "websocket:s2",
        chatId: "s2",
        title: "随手记",
        preview: "周末安排",
        updatedAt: null,
        folderId: null,
      },
    ];
    const onCreateFolder = vi.fn(async () => undefined);
    const onMoveChats = vi.fn(async () => undefined);
    const onBulkChats = vi.fn(async () => undefined);
    const onExportCurrentChat = vi.fn();

    render(
      <MuseDrawer
        open
        onClose={vi.fn()}
        name="小缪"
        current="chat"
        activeChatId="main"
        order={["chat", "feed", "ideas", "goals", "creations"]}
        onReorder={vi.fn()}
        onTab={vi.fn()}
        sideChats={sideChats}
        folders={folders}
        onOpenChat={vi.fn()}
        onNewChat={vi.fn()}
        onOpenSettings={vi.fn()}
        onEditChat={vi.fn()}
        onDeleteChat={vi.fn()}
        onCreateFolder={onCreateFolder}
        onMoveChats={onMoveChats}
        onBulkChats={onBulkChats}
        onExportCurrentChat={onExportCurrentChat}
      />,
    );

    // Folder group renders chat inside it, and collapses on click.
    const workGroup = screen.getByTestId("drawer-folder-group-f-work");
    expect(within(workGroup).getByText("需求拆解")).toBeInTheDocument();
    fireEvent.click(within(workGroup).getByRole("button", { name: /工作/ }));
    expect(within(workGroup).queryByText("需求拆解")).toBeNull();
    fireEvent.click(within(workGroup).getByRole("button", { name: /工作/ }));

    // Create new folder with color picker.
    fireEvent.click(screen.getByTestId("drawer-new-folder-btn"));
    const form = screen.getByTestId("drawer-folder-form");
    fireEvent.change(within(form).getByLabelText("文件夹名称"), { target: { value: "学习笔记" } });
    fireEvent.click(within(form).getByRole("radio", { name: "森系绿" }));
    fireEvent.click(within(form).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith("学习笔记", "green"));

    // Bulk multi-select -> move + archive.
    fireEvent.click(screen.getByTestId("drawer-bulk-toggle"));
    fireEvent.click(screen.getByRole("checkbox", { name: /随手记/ }));
    const bulkBar = screen.getByTestId("drawer-bulk-bar");
    fireEvent.click(within(bulkBar).getByRole("button", { name: "移动" }));
    fireEvent.click(within(screen.getByTestId("drawer-bulk-move-picker")).getByRole("button", { name: "工作" }));
    await waitFor(() => expect(onMoveChats).toHaveBeenCalledWith(["s2"], "f-work"));

    // 3-format export menu in Drawer header (HTML & JSON).
    fireEvent.click(screen.getByTestId("drawer-export-trigger"));
    fireEvent.click(screen.getByTestId("drawer-export-html"));
    expect(onExportCurrentChat).toHaveBeenCalledWith("html");

    // SideChatSheet folder radio picker & 3-format export.
    const onMoveFolder = vi.fn(async () => undefined);
    const onSideExport = vi.fn(async () => undefined);
    render(
      <SideChatSheet
        chat={sideChats[1]}
        folders={folders}
        onClose={vi.fn()}
        onRename={vi.fn()}
        onMoveFolder={onMoveFolder}
        onDelete={vi.fn()}
        onExport={onSideExport}
      />,
    );
    const picker = screen.getByTestId("sidechat-folder-picker");
    fireEvent.click(within(picker).getByRole("radio", { name: "工作" }));
    await waitFor(() => expect(onMoveFolder).toHaveBeenCalledWith("s2", "f-work"));

    fireEvent.click(screen.getByTestId("sidechat-export-html"));
    await waitFor(() => expect(onSideExport).toHaveBeenCalledWith(sideChats[1], "html"));
    fireEvent.click(screen.getByTestId("sidechat-export-json"));
    await waitFor(() => expect(onSideExport).toHaveBeenCalledWith(sideChats[1], "json"));
  });
});
