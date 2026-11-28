import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AddModelSheet, VendorLogo } from "@/companion/AddModelSheet";
import { BookmarksSheet } from "@/companion/BookmarksSheet";
import { ChatThread, messageBookmarkKey } from "@/companion/ChatThread";
import { CommandPalette } from "@/companion/CommandPalette";
import { ServiceLogo } from "@/companion/ConnectSheet";
import { CreationHistorySheet, buildDiffRows, formatVersionSavedAt } from "@/companion/CreationHistorySheet";
import { CreationsView } from "@/companion/Creations";
import { DevicesPanel, setCurrentDevice } from "@/companion/DevicesPanel";
import { KnowledgeVault, safeExternalHttpUrl } from "@/companion/KnowledgeVault";
import { Pressable } from "@/companion/MessageActions";
import { ModelPanel } from "@/companion/ModelPanel";
import { MoreServicesSheet } from "@/companion/MoreServices";
import { PermissionLevels } from "@/companion/PermissionLevels";
import { ProactivePanel } from "@/companion/ProactivePanel";
import { SkillsPanel, buildSkillTemplate } from "@/companion/SkillsPanel";
import { UsagePanel } from "@/companion/UsagePanel";
import { VaultPanel } from "@/companion/VaultPanel";
import { Viewer } from "@/companion/Viewer";
import {
  fetchBookmarks,
  ingestKnowledgeUrl,
  listCreationVersions,
  readCreationVersion,
  removeBookmark,
  restoreCreationVersion,
  testTrigger,
  toggleBookmark,
  updateBookmark,
  type CreationsPayload,
  type FeedPayload,
  type Goal,
  type KnowledgeDocument,
  type KnowledgePayload,
  type MessageBookmark,
  type SkillsPayload,
  type Trigger,
} from "@/companion/companion-api";
import { ArtifactProvider, useArtifact } from "@/companion/muse/ArtifactContext";
import { ArtifactPane } from "@/companion/muse/ArtifactPane";
import { MuseDrawer } from "@/companion/muse/Drawer";
import { FeedSettingsSheet } from "@/companion/muse/Feed";
import { GoalsScreen } from "@/companion/muse/GoalsScreen";
import { HelpersScreen } from "@/companion/muse/Helpers";
import { NameLookRow } from "@/companion/muse/Identity";
import { TriggerList } from "@/companion/muse/Shell";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { McpPresetInfo, SessionAutomationJob, UIMessage } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

const requestMutation = vi.fn();

const mockClient = {
  status: "open",
  requestMutation,
  subscribe: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
  onThreadEvent: vi.fn(() => () => undefined),
  onFeedUpdate: vi.fn(() => () => undefined),
  onApprovalUpdate: vi.fn(() => () => undefined),
} as unknown as NanobotClient;

function renderWithClient(ui: React.ReactNode, token = "tok-w4") {
  return render(
    <ClientProvider client={mockClient} token={token}>
      {ui}
    </ClientProvider>,
  );
}

function stubDesktopMedia(desktop = true) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("1024px") ? desktop : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setCurrentDevice(null);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Wave 4.1: KnowledgeVault URL ingest, source backlink/refresh, and filter preservation", () => {
  const webDoc: KnowledgeDocument = {
    id: "kb-web-1",
    title: "SQLite FTS5 手册",
    filename: "fts5.md",
    collection: "技术",
    mime: "text/markdown",
    size_bytes: 4096,
    char_count: 1500,
    chunk_count: 4,
    content_sha256: "sha-web-1",
    origin: "url",
    source_ref: "https://sqlite.org/fts5.html",
    created_at: Math.floor(Date.now() / 1000) - 600,
    updated_at: Math.floor(Date.now() / 1000) - 60,
  };

  const localDoc: KnowledgeDocument = {
    id: "kb-local-1",
    title: "会议纪要",
    filename: "notes.md",
    collection: "工作",
    mime: "text/markdown",
    size_bytes: 1024,
    char_count: 300,
    chunk_count: 1,
    content_sha256: "sha-local-1",
    origin: "upload",
    created_at: Math.floor(Date.now() / 1000) - 1200,
    updated_at: Math.floor(Date.now() / 1000) - 300,
  };

  it("validates http(s) URLs strictly and exercises companion-api URL ingest wrapper", async () => {
    expect(safeExternalHttpUrl("https://example.com/docs?a=1")).toBe("https://example.com/docs?a=1");
    expect(safeExternalHttpUrl("http://docs.local/page")).toBe("http://docs.local/page");
    expect(safeExternalHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalHttpUrl("ftp://files.example.com/a")).toBeNull();
    expect(safeExternalHttpUrl("not a url")).toBeNull();
    expect(safeExternalHttpUrl("")).toBeNull();

    requestMutation.mockResolvedValueOnce({
      documents: [webDoc],
      collections: ["技术"],
      stats: { doc_count: 1, chunk_count: 4, total_bytes: 4096 },
      added: webDoc,
    });
    await ingestKnowledgeUrl(mockClient, "https://sqlite.org/fts5.html", {
      title: "SQLite FTS5 手册",
      collection: "技术",
      listCollection: "技术",
    });
    expect(requestMutation).toHaveBeenCalledWith(
      "companion.knowledge.change",
      {
        action: "ingest_url",
        url: "https://sqlite.org/fts5.html",
        title: "SQLite FTS5 手册",
        collection: "技术",
        replace_existing: true,
        list_collection: "技术",
      },
      45_000,
    );
  });

  it("validates URL input, ingests web pages, shows web badge/link/refresh, and preserves active collection & search query", async () => {
    const allPayload: KnowledgePayload = {
      documents: [webDoc, localDoc],
      collections: ["技术", "工作"],
      collection_counts: { 技术: 1, 工作: 1 },
      stats: { doc_count: 2, chunk_count: 5, total_bytes: 5120 },
    };
    const techOnlyPayload: KnowledgePayload = {
      documents: [webDoc],
      collections: ["技术", "工作"],
      collection_counts: { 技术: 1, 工作: 1 },
      stats: { doc_count: 2, chunk_count: 5, total_bytes: 5120 },
      hits: [
        {
          doc_id: webDoc.id,
          title: webDoc.title,
          filename: webDoc.filename,
          collection: "技术",
          chunk_index: 0,
          heading: "索引",
          snippet: "FTS5 支持 trigram 分词",
          content: "FTS5 支持 trigram 分词，适合中文检索。",
          score: 9.5,
          matches: [[0, 4]],
        },
      ],
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/knowledge/upload")) {
        const form = init?.body as FormData;
        expect(form.get("list_collection")).toBe("技术");
        // Simulate server returning unfiltered docs to verify client guard re-fetches active collection/query!
        return jsonResponse({ ...allPayload, added: { ...localDoc, id: "kb-new", title: "新文档", collection: "技术" } });
      }
      if (url.includes("collection=%E6%8A%80%E6%9C%AF")) {
        return jsonResponse(techOnlyPayload);
      }
      return jsonResponse(allPayload);
    });

    requestMutation
      // 1. Ingest URL
      .mockResolvedValueOnce({ ...techOnlyPayload, added: webDoc })
      // 2. Re-fetch web doc
      .mockResolvedValueOnce({ ...techOnlyPayload, added: { ...webDoc, chunk_count: 5 } })
      // 3. Read web doc in reader sheet
      .mockResolvedValueOnce({
        document: webDoc,
        chunks: [{ chunk_index: 0, heading: "概览", content: "全文搜索说明" }],
      });

    renderWithClient(<KnowledgeVault active />);
    await screen.findByText("SQLite FTS5 手册");

    // Web badge & safe external link
    expect(screen.getByTestId("knowledge-web-badge")).toHaveTextContent("网页抓取");
    const link = screen.getByRole("link", { name: /sqlite\.org\/fts5\.html/ });
    expect(link).toHaveAttribute("href", "https://sqlite.org/fts5.html");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    // Invalid URL blocked client-side
    const urlInput = screen.getByRole("textbox", { name: "粘贴网页链接入库" });
    fireEvent.change(urlInput, { target: { value: "javascript:alert(1)" } });
    fireEvent.submit(screen.getByTestId("knowledge-url-form"));
    expect(await screen.findByRole("alert")).toHaveTextContent("http:// 或 https://");
    expect(requestMutation).not.toHaveBeenCalled();

    // Select collection "技术" + search query "FTS5"
    fireEvent.click(screen.getByRole("tab", { name: /技术/ }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining("collection=%E6%8A%80%E6%9C%AF"), expect.anything()));

    const searchBox = screen.getByRole("searchbox", { name: "检索知识库" });
    fireEvent.change(searchBox, { target: { value: "FTS5" } });
    fireEvent.submit(searchBox.closest("form")!);
    await screen.findByText(/支持 trigram 分词/);

    // Valid URL ingest sends list_collection="技术" and preserves search hits by re-fetching
    fireEvent.change(urlInput, { target: { value: "https://sqlite.org/fts5.html" } });
    fireEvent.change(screen.getByRole("textbox", { name: "网页自定义标题" }), { target: { value: "SQLite FTS5 手册" } });
    const fetchesBeforeIngest = fetchSpy.mock.calls.length;
    fireEvent.submit(screen.getByTestId("knowledge-url-form"));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith(
        "companion.knowledge.change",
        expect.objectContaining({
          action: "ingest_url",
          url: "https://sqlite.org/fts5.html",
          title: "SQLite FTS5 手册",
          collection: "技术",
          replace_existing: true,
          list_collection: "技术",
        }),
        45_000,
      ),
    );
    await waitFor(() => expect(fetchSpy.mock.calls.length).toBeGreaterThan(fetchesBeforeIngest));

    // One-click re-fetch sync button
    fireEvent.click(screen.getByRole("button", { name: "重新抓取「SQLite FTS5 手册」" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith(
        "companion.knowledge.change",
        expect.objectContaining({
          action: "ingest_url",
          url: "https://sqlite.org/fts5.html",
          replace_existing: true,
        }),
        45_000,
      ),
    );

    // Upload file while collection & query are active passes list_collection and re-fetches instead of leaking other collections
    const fileInput = screen.getByLabelText("选择要上传的知识库文档") as HTMLInputElement;
    const file = new File(["# demo"], "demo.md", { type: "text/markdown" });
    const fetchesBeforeUpload = fetchSpy.mock.calls.length;
    fireEvent.change(fileInput, { target: { files: [file] } });
    await waitFor(() => expect(fetchSpy.mock.calls.length).toBeGreaterThan(fetchesBeforeUpload + 1));

    // Open reader sheet and verify web link & re-fetch button inside reader
    fireEvent.click(screen.getByRole("button", { name: "阅读「SQLite FTS5 手册」全部章节分块" }));
    const reader = await screen.findByTestId("knowledge-reader-sheet");
    expect(within(reader).getByRole("link", { name: "查看原文" })).toHaveAttribute("href", "https://sqlite.org/fts5.html");
    expect(within(reader).getByRole("button", { name: "重新抓取" })).toBeInTheDocument();
  });
});

describe("Wave 4.2: CreationHistorySheet (lazy diff), ArtifactPane savedId retention, Creations vN badge & Viewer edit-in-canvas", () => {
  it("computes numbered line diffs and wraps companion.creations.versions mutations", async () => {
    const built = buildDiffRows([
      { value: "line 1\n" },
      { value: "old line 2\n", removed: true },
      { value: "new line 2\nnew line 3\n", added: true },
      { value: "line 4" },
    ]);
    expect(built.addedCount).toBe(2);
    expect(built.removedCount).toBe(1);
    expect(built.rows).toEqual([
      { kind: "same", oldLine: 1, newLine: 1, text: "line 1" },
      { kind: "remove", oldLine: 2, newLine: null, text: "old line 2" },
      { kind: "add", oldLine: null, newLine: 2, text: "new line 2" },
      { kind: "add", oldLine: null, newLine: 3, text: "new line 3" },
      { kind: "same", oldLine: 3, newLine: 4, text: "line 4" },
    ]);
    expect(formatVersionSavedAt("invalid-date")).toBe("invalid-date");
    expect(formatVersionSavedAt(new Date().toISOString())).toMatch(/\d{2}:\d{2}/);

    requestMutation
      .mockResolvedValueOnce({ id: "文档/a.md", title: "A", updated_at: null, current_content: "now", versions: [] })
      .mockResolvedValueOnce({ id: "文档/a.md", version_id: "v1.md", saved_at: "2026-11-28T10:00:00Z", title: "A", content: "old", current_content: "now" })
      .mockResolvedValueOnce({ items: [], counts: { image: 0, video: 0, document: 1, audio: 0 }, restored_id: "文档/a.md", content: "old", versions: [] });

    await listCreationVersions(mockClient, "文档/a.md");
    await readCreationVersion(mockClient, "文档/a.md", "v1.md");
    await restoreCreationVersion(mockClient, "文档/a.md", "v1.md");

    expect(requestMutation).toHaveBeenNthCalledWith(1, "companion.creations.versions", { id: "文档/a.md", action: "list" });
    expect(requestMutation).toHaveBeenNthCalledWith(2, "companion.creations.versions", { id: "文档/a.md", action: "read", version_id: "v1.md" });
    expect(requestMutation).toHaveBeenNthCalledWith(3, "companion.creations.versions", { id: "文档/a.md", action: "restore", version_id: "v1.md" });
  });

  it("renders CreationHistorySheet with dynamic diff lines, full preview toggle, error retry, and restore callback", async () => {
    const onRestored = vi.fn();
    const onClose = vi.fn();
    requestMutation
      .mockRejectedValueOnce(new Error("读取超时"))
      .mockResolvedValueOnce({
        id: "文档/demo.md",
        title: "设计方案",
        updated_at: "2026-11-28T12:00:00Z",
        current_content: "# 标题\n新内容\n结尾\n",
        versions: [
          { version_id: "bak-2.md", saved_at: "2026-11-28T11:30:00Z", size: 42, title: "设计方案 v1" },
        ],
      })
      .mockResolvedValueOnce({
        id: "文档/demo.md",
        version_id: "bak-2.md",
        saved_at: "2026-11-28T11:30:00Z",
        title: "设计方案 v1",
        content: "# 标题\n旧内容\n结尾\n",
        current_content: "# 标题\n新内容\n结尾\n",
      })
      .mockResolvedValueOnce({
        items: [],
        counts: { image: 0, video: 0, document: 1, audio: 0 },
        restored_id: "文档/demo.md",
        content: "# 标题\n旧内容\n结尾\n",
        versions: [{ version_id: "bak-3.md", saved_at: "2026-11-28T12:01:00Z", size: 42, title: "设计方案" }],
      });

    renderWithClient(
      <CreationHistorySheet open creationId="文档/demo.md" title="设计方案" onClose={onClose} onRestored={onRestored} />,
    );

    // Retry after initial error
    expect(await screen.findByText(/读取超时/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    // Diff view appears via dynamic import("diff")
    const diffView = await screen.findByTestId("creation-history-diff-view", {}, { timeout: 4000 });
    expect(diffView).toHaveTextContent("旧内容");
    expect(diffView).toHaveTextContent("新内容");
    expect(screen.getByTestId("creation-diff-summary")).toHaveTextContent("+1");
    expect(screen.getByTestId("creation-diff-summary")).toHaveTextContent("-1");

    // Switch to full old snapshot preview and back to diff
    fireEvent.click(screen.getByRole("tab", { name: "旧版全文" }));
    expect(screen.getByTestId("creation-history-full-view")).toHaveTextContent("旧内容");
    fireEvent.click(screen.getByRole("tab", { name: "行级对比" }));
    expect(screen.getByTestId("creation-history-diff-view")).toBeInTheDocument();

    // Restore version
    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith(expect.objectContaining({ content: "# 标题\n旧内容\n结尾\n" })));
    expect(onClose).toHaveBeenCalled();
    cleanup();

    // Edge cases: empty list, read error + retry, identical diff, and restore failure
    requestMutation.mockReset();
    requestMutation.mockResolvedValueOnce({
      id: "文档/empty.md",
      title: "空历史",
      updated_at: "2026-11-28T12:00:00Z",
      current_content: "same",
      versions: [],
    });
    renderWithClient(<CreationHistorySheet open creationId="文档/empty.md" title="空历史" onClose={vi.fn()} />);
    expect(await screen.findByText("暂无历史版本")).toBeInTheDocument();
    cleanup();

    requestMutation
      .mockResolvedValueOnce({
        id: "文档/same.md",
        title: "一致文档",
        updated_at: "2026-11-28T12:00:00Z",
        current_content: "一致正文",
        versions: [
          { version_id: "v-a", saved_at: "2026-11-28T11:00:00Z", size: 12, title: "快照A" },
          { version_id: "v-b", saved_at: "2026-11-28T10:00:00Z", size: 12, title: "快照B" },
        ],
      })
      .mockRejectedValueOnce(new Error("快照读取失败"))
      .mockResolvedValueOnce({
        id: "文档/same.md",
        version_id: "v-a",
        saved_at: "2026-11-28T11:00:00Z",
        title: "快照A",
        content: "一致正文",
        current_content: "一致正文",
      })
      .mockRejectedValueOnce(new Error("回滚冲突"));
    renderWithClient(<CreationHistorySheet open creationId="文档/same.md" title="一致文档" onClose={vi.fn()} />);
    expect(await screen.findByText(/快照读取失败/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("与当前内容一致")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    expect(await screen.findByText(/回滚冲突/)).toBeInTheDocument();
  });

  it("remembers savedId when reopening the same artifact in ArtifactPane, and restores history into editor", async () => {
    stubDesktopMedia(true);
    requestMutation
      // 1st save creates creation
      .mockResolvedValueOnce({
        items: [],
        counts: { image: 0, video: 0, document: 1, audio: 0 },
        saved_id: "文档/card.html",
        updated: false,
      })
      // 2nd save after close+reopen reuses saved_id!
      .mockResolvedValueOnce({
        items: [],
        counts: { image: 0, video: 0, document: 1, audio: 0 },
        saved_id: "文档/card.html",
        updated: true,
      })
      // list versions
      .mockResolvedValueOnce({
        id: "文档/card.html",
        title: "卡片原型",
        updated_at: "2026-11-28T12:00:00Z",
        current_content: "<h1>新版</h1>",
        versions: [{ version_id: "old1.html", saved_at: "2026-11-28T11:00:00Z", size: 16, title: "卡片原型" }],
      })
      // read version
      .mockResolvedValueOnce({
        id: "文档/card.html",
        version_id: "old1.html",
        saved_at: "2026-11-28T11:00:00Z",
        title: "卡片原型",
        content: "<h1>初版回滚</h1>",
        current_content: "<h1>新版</h1>",
      })
      // restore version
      .mockResolvedValueOnce({
        items: [],
        counts: { image: 0, video: 0, document: 1, audio: 0 },
        restored_id: "文档/card.html",
        content: "<h1>初版回滚</h1>",
        versions: [{ version_id: "old2.html", saved_at: "2026-11-28T12:01:00Z", size: 16, title: "卡片原型" }],
      });

    function Launcher() {
      const ctx = useArtifact();
      return (
        <button
          type="button"
          onClick={() => ctx?.openArtifact({ language: "html", title: "卡片原型", code: "<h1>初版</h1>" })}
        >
          open-card
        </button>
      );
    }

    renderWithClient(
      <ArtifactProvider>
        <Launcher />
        <ArtifactPane />
      </ArtifactProvider>,
    );

    // Open -> save -> close
    fireEvent.click(screen.getByRole("button", { name: "open-card" }));
    const pane = await screen.findByTestId("artifact-pane-desktop");
    fireEvent.click(within(pane).getByRole("button", { name: "存入资源库" }));
    await within(pane).findByRole("button", { name: "已存入资源库" });
    fireEvent.click(within(pane).getByRole("button", { name: "关闭画布" }));

    // Reopen same artifact -> remembers savedId -> button reads "更新资源库" and sends id!
    fireEvent.click(screen.getByRole("button", { name: "open-card" }));
    const reopened = await screen.findByTestId("artifact-pane-desktop");
    expect(within(reopened).getByRole("button", { name: "更新资源库" })).toBeInTheDocument();
    fireEvent.click(within(reopened).getByRole("tab", { name: "编辑" }));
    fireEvent.change(within(reopened).getByTestId("artifact-code-editor"), { target: { value: "<h1>新版</h1>" } });
    fireEvent.click(within(reopened).getByRole("button", { name: "更新资源库" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.creations.save", {
        id: "文档/card.html",
        title: "卡片原型",
        content: "<h1>新版</h1>",
        format: "html",
      }),
    );

    // Open Version History from canvas footer and restore
    fireEvent.click(within(reopened).getByRole("button", { name: "版本历史" }));
    await screen.findByTestId("creation-history-diff-view");
    fireEvent.click(screen.getByRole("button", { name: "恢复此版本" }));
    await waitFor(() =>
      expect(within(reopened).getByTestId("artifact-code-editor")).toHaveValue("<h1>初版回滚</h1>"),
    );
  });

  it("shows vN badge in CreationsView and opens ArtifactPane with creationId from Viewer '在画布编辑'", async () => {
    stubDesktopMedia(true);
    const creations: CreationsPayload = {
      items: [
        {
          id: "文档/spec.md",
          kind: "document",
          name: "spec.md",
          title: "架构文档",
          origin: "canvas",
          prompt: null,
          size: 512,
          created_at: new Date().toISOString(),
          version_count: 2,
          url: "/f/文档/spec.md",
        },
      ],
      counts: { image: 0, video: 0, document: 1, audio: 0 },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/creations")) return jsonResponse(creations);
      return new Response("# 架构文档\n内容", { status: 200 });
    });

    renderWithClient(
      <ArtifactProvider>
        <CreationsView active />
        <ArtifactPane />
      </ArtifactProvider>,
    );

    // Version badge v3 (version_count=2 => v3)
    expect(await screen.findByTestId("creation-version-badge")).toHaveTextContent("v3");

    // Open Viewer -> see 版本历史 & 在画布编辑
    fireEvent.click(screen.getByText("架构文档").closest("button")!);
    expect(await screen.findByRole("button", { name: "版本历史" })).toBeInTheDocument();
    const editBtn = screen.getByRole("button", { name: "在画布编辑" });
    fireEvent.click(editBtn);

    // Viewer closes and ArtifactPane opens bound to creationId (shows 更新资源库 + 版本历史)
    const pane = await screen.findByTestId("artifact-pane-desktop");
    expect(within(pane).getByTestId("artifact-code-editor")).toHaveValue("# 架构文档\n内容");
    expect(within(pane).getByRole("button", { name: "更新资源库" })).toBeInTheDocument();
    expect(within(pane).getByRole("button", { name: "版本历史" })).toBeInTheDocument();
  });

  it("handles Viewer custom onEditInCanvas callback cleanly", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("print('hi')", { status: 200 }));
    const onEditInCanvas = vi.fn();
    const onClose = vi.fn();
    renderWithClient(
      <Viewer
        items={[
          {
            key: "文档/a.py",
            kind: "document",
            url: "/f/a.py",
            name: "a.py",
            title: "脚本",
            creationId: "文档/a.py",
            versionCount: 0,
          },
        ]}
        start={0}
        onClose={onClose}
        onEditInCanvas={onEditInCanvas}
      />,
    );
    const btn = await screen.findByRole("button", { name: "在画布编辑" });
    expect(screen.queryByRole("button", { name: "版本历史" })).toBeNull();
    fireEvent.click(btn);
    expect(onEditInCanvas).toHaveBeenCalledWith(expect.objectContaining({ creationId: "文档/a.py" }), "print('hi')");
    expect(onClose).toHaveBeenCalled();
  });
});

describe("Wave 4.3: Cross-session Message Bookmarks full pipeline", () => {
  const activeBookmark: MessageBookmark = {
    id: "bm-1",
    chat_id: "chat-side-1",
    key: "websocket:chat-side-1",
    chat_title: "架构讨论",
    turn_id: "turn-42",
    role: "assistant",
    text: "建议使用 SQLite WAL 模式加独立 bookmarks.db。",
    speaker: "伙伴",
    note: "后端存储关键决策",
    tags: ["架构"],
    message_at_ms: Date.now() - 3600_000,
    created_at_ms: Date.now() - 3600_000,
    updated_at_ms: Date.now() - 3600_000,
    chat_exists: true,
  };

  const deletedChatBookmark: MessageBookmark = {
    ...activeBookmark,
    id: "bm-2",
    chat_id: "chat-gone",
    key: "websocket:chat-gone",
    chat_title: "已删旁聊",
    turn_id: "turn-9",
    text: "这是一段即使原会话删除也仍然保留的完整快照文本。".repeat(8),
    note: "",
    chat_exists: false,
  };

  it("exercises bookmarks API wrappers and shows star action + corner badge in MessageActions & ChatThread", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ bookmarks: [activeBookmark], tags: ["架构"], count: 1 }),
    );
    const fetched = await fetchBookmarks("tok-w4", { query: "SQLite", chatId: "chat-side-1", tag: "架构", limit: 20 });
    expect(fetched.count).toBe(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/api/webui/companion/bookmarks?q=SQLite&chat_id=chat-side-1&tag=%E6%9E%B6%E6%9E%84&limit=20"),
      expect.anything(),
    );

    requestMutation
      .mockResolvedValueOnce({ bookmarked: true, item: activeBookmark, bookmarks: [activeBookmark], tags: [], count: 1 })
      .mockResolvedValueOnce({ bookmarks: [activeBookmark], tags: [], count: 1 })
      .mockResolvedValueOnce({ bookmarks: [], tags: [], count: 0 });
    await toggleBookmark(mockClient, { chat_id: "chat-side-1", turn_id: "turn-42", role: "assistant", text: "hi" });
    await updateBookmark(mockClient, "bm-1", { note: "新备注" });
    await removeBookmark(mockClient, { id: "bm-1" });
    expect(requestMutation).toHaveBeenNthCalledWith(
      1,
      "companion.bookmarks.change",
      expect.objectContaining({ action: "toggle", chat_id: "chat-side-1", turn_id: "turn-42", role: "assistant" }),
    );
    expect(requestMutation).toHaveBeenNthCalledWith(2, "companion.bookmarks.change", {
      action: "update",
      id: "bm-1",
      note: "新备注",
    });
    expect(requestMutation).toHaveBeenNthCalledWith(3, "companion.bookmarks.change", {
      action: "remove",
      id: "bm-1",
    });

    // Pressable hover + context menu bookmark action
    const onAction = vi.fn();
    render(
      <Pressable align="start" extra={["bookmark"]} bookmarked={false} onAction={onAction}>
        <div>测试气泡</div>
      </Pressable>,
    );
    fireEvent.click(screen.getByRole("button", { name: "收藏" }));
    expect(onAction).toHaveBeenCalledWith("bookmark");
    cleanup();

    // ChatThread renders corner star badge for bookmarked user & reply turns
    const userMsg: UIMessage = { id: "u1", role: "user", content: "用户收藏消息", createdAt: Date.now(), turnId: "t1" };
    const replyMsg: UIMessage = { id: "a1", role: "assistant", content: "伙伴收藏回复", createdAt: Date.now(), turnId: "t1" };
    const keys = new Set([messageBookmarkKey("t1", "user"), messageBookmarkKey("t1", "reply")]);
    render(
      <ChatThread
        items={[
          { type: "user", id: "iu1", message: userMsg },
          { type: "reply", id: "ia1", message: replyMsg, blocks: [{ type: "bubble", text: "伙伴收藏回复" }], media: [] },
        ]}
        typing={false}
        routes={new Map()}
        onDecide={vi.fn()}
        onMessageAction={onAction}
        bookmarkedKeys={keys}
      />,
    );
    expect(screen.getAllByTestId("message-bookmark-badge")).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "取消收藏" })).toHaveLength(2);
  });

  it("opens BookmarksSheet from MuseDrawer & CommandPalette, searches, edits notes, copies, jumps, and handles deleted source chats", async () => {
    const onOpenBookmarks = vi.fn();
    const { unmount } = render(
      <MuseDrawer
        open
        onClose={vi.fn()}
        name="Muse"
        current="chat"
        activeChatId={null}
        order={["chat", "feed", "ideas", "goals", "creations"]}
        onReorder={vi.fn()}
        onTab={vi.fn()}
        sideChats={[]}
        onOpenChat={vi.fn()}
        onNewChat={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenBookmarks={onOpenBookmarks}
        onEditChat={vi.fn()}
        onDeleteChat={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "我的收藏" }));
    expect(onOpenBookmarks).toHaveBeenCalledTimes(1);
    unmount();

    const { unmount: unmountPalette } = render(
      <CommandPalette
        token="tok-w4"
        activeChatId="main"
        activeChatTitle="主对话"
        sideChats={[]}
        helpers={[]}
        onClose={vi.fn()}
        onSelectTab={vi.fn()}
        onSelectSideChat={vi.fn()}
        onNewSideChat={vi.fn()}
        onSelectHelper={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenBookmarks={onOpenBookmarks}
        onOpenMemory={vi.fn()}
        onExportChat={vi.fn()}
        onJumpToHit={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("option", { name: /我的收藏/ }));
    expect(onOpenBookmarks).toHaveBeenCalledTimes(2);
    unmountPalette();

    // Now test full BookmarksSheet flow
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("q=WAL")) {
        return jsonResponse({ bookmarks: [activeBookmark], tags: ["架构"], count: 1 });
      }
      return jsonResponse({ bookmarks: [activeBookmark, deletedChatBookmark], tags: ["架构"], count: 2 });
    });
    requestMutation
      .mockResolvedValueOnce({
        bookmarks: [{ ...activeBookmark, note: "更新后的备注" }, deletedChatBookmark],
        tags: ["架构"],
        count: 2,
      })
      .mockResolvedValueOnce({
        bookmarks: [activeBookmark],
        tags: ["架构"],
        count: 1,
      });

    const onJump = vi.fn();
    const onClose = vi.fn();
    const onChanged = vi.fn();
    renderWithClient(
      <BookmarksSheet open onClose={onClose} onJumpToBookmark={onJump} onBookmarksChanged={onChanged} />,
    );

    const cards = await screen.findAllByTestId("bookmark-card");
    expect(cards).toHaveLength(2);

    // Clicking deleted-chat bookmark shows friendly notice and does NOT jump/close
    fireEvent.click(within(cards[1]).getByRole("button", { name: "原会话已删" }));
    expect(await within(cards[1]).findByText(/原会话已删除，无法跳转/)).toBeInTheDocument();
    expect(onJump).not.toHaveBeenCalled();

    // Copy snapshot text
    fireEvent.click(within(cards[0]).getByRole("button", { name: "复制正文" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(activeBookmark.text));

    // Edit note + save
    fireEvent.click(within(cards[0]).getByRole("button", { name: "编辑备注" }));
    const noteInput = within(cards[0]).getByRole("textbox", { name: "编辑收藏备注" });
    fireEvent.change(noteInput, { target: { value: "更新后的备注" } });
    fireEvent.click(within(cards[0]).getByRole("button", { name: "保存备注" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.bookmarks.change", {
        action: "update",
        id: "bm-1",
        note: "更新后的备注",
      }),
    );
    expect(onChanged).toHaveBeenCalled();

    // Un-star deleted bookmark
    fireEvent.click(within(cards[1]).getByRole("button", { name: /取消收藏/ }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.bookmarks.change", {
        action: "remove",
        id: "bm-2",
      }),
    );

    // Search query triggers debounced fetch
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索收藏消息" }), { target: { value: "WAL" } });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining("q=WAL"), expect.anything()));

    // Jump to existing conversation
    fireEvent.click(screen.getByRole("button", { name: "跳转原对话" }));
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ chat_id: "chat-side-1", turn_id: "turn-42" }));
    expect(onClose).toHaveBeenCalled();
    cleanup();

    // Edge cases: initial load error + retry, empty state, user bookmark, note keyboard shortcuts, error alert, expand/collapse
    const userBm: MessageBookmark = {
      ...activeBookmark,
      id: "bm-user",
      role: "user",
      text: "超长用户提问快照。".repeat(30),
      note: "",
    };
    let edgeCalls = 0;
    const edgeFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      edgeCalls += 1;
      const url = String(input);
      if (edgeCalls === 1) throw new Error("收藏加载失败");
      if (edgeCalls === 2) return jsonResponse({ bookmarks: [], tags: [], count: 0 });
      if (url.includes("q=")) return jsonResponse({ bookmarks: [], tags: [], count: 0 });
      return jsonResponse({ bookmarks: [userBm], tags: [], count: 1 });
    });

    const { rerender: rerenderBm } = renderWithClient(<BookmarksSheet open onClose={vi.fn()} />);
    expect(await screen.findByText(/收藏加载失败/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("还没有收藏的消息")).toBeInTheDocument();

    // Search with no results & clear search button
    const searchBox = screen.getByRole("searchbox", { name: "搜索收藏消息" });
    fireEvent.change(searchBox, { target: { value: "找不到" } });
    await waitFor(() => expect(edgeFetch).toHaveBeenCalledWith(expect.stringContaining("q="), expect.anything()));
    expect(await screen.findByText("没有找到与「找不到」相关的收藏")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空收藏搜索" }));
    const userCard = await screen.findByTestId("bookmark-card");
    expect(userCard).toHaveTextContent("我");

    // Expand and collapse long snapshot
    fireEvent.click(within(userCard).getByRole("button", { name: "展开完整快照" }));
    fireEvent.click(within(userCard).getByRole("button", { name: "收起快照" }));

    // Edit note Escape cancel, IME Enter ignored, real Enter submits -> error alert + dismiss
    fireEvent.click(within(userCard).getByRole("button", { name: "添加备注" }));
    const editBox = within(userCard).getByRole("textbox", { name: "编辑收藏备注" });
    fireEvent.keyDown(editBox, { key: "Escape" });
    expect(within(userCard).queryByRole("textbox", { name: "编辑收藏备注" })).toBeNull();

    fireEvent.click(within(userCard).getByRole("button", { name: "添加备注" }));
    const editBox2 = within(userCard).getByRole("textbox", { name: "编辑收藏备注" });
    fireEvent.change(editBox2, { target: { value: "重要笔记" } });
    requestMutation.mockReset();
    fireEvent.keyDown(editBox2, { key: "Enter", isComposing: true });
    expect(requestMutation).not.toHaveBeenCalled();
    requestMutation.mockRejectedValueOnce(new Error("保存备注失败"));
    fireEvent.keyDown(editBox2, { key: "Enter", isComposing: false });
    expect(await screen.findByText("保存备注失败")).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "关闭" }));
    expect(screen.queryByText("保存备注失败")).toBeNull();

    // Closing resets internal state
    rerenderBm(
      <ClientProvider client={mockClient} token="tok-w4">
        <BookmarksSheet open={false} onClose={vi.fn()} />
      </ClientProvider>,
    );
  });
});

describe("Wave 4.4: SkillsPanel, GoalsScreen & TriggerList polish", () => {
  it("supports searching learned/bundled skills, creating a new skill with template, preview toggle, and dirty close confirmation", async () => {
    const initialSkills: SkillsPayload = {
      learned: [{ name: "daily-brief", description: "整理早报", category: "general", updated_at: Date.now() }],
      bundled: [
        { name: "arxiv-search", description: "Search research papers", category: "research", updated_at: 0 },
        { name: "git-helper", description: "Git workflow helper", category: "dev", updated_at: 0 },
      ],
    };
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("offline", { status: 500 }))
      .mockResolvedValue(jsonResponse(initialSkills));

    requestMutation
      // Create new skill
      .mockResolvedValueOnce({
        ...initialSkills,
        learned: [{ name: "weekly-sync", description: "周报汇总", category: "general", updated_at: Date.now() }, ...initialSkills.learned],
      })
      // Read existing skill
      .mockResolvedValueOnce({
        name: "daily-brief",
        content: "---\nname: daily-brief\n---\n## 步骤\n1. 查看邮件",
        bundled: false,
      });

    expect(buildSkillTemplate("Weekly Report")).toContain("name: weekly-report");

    renderWithClient(<SkillsPanel onDraft={vi.fn()} onTeach={vi.fn()} />);

    // Initial load error has Retry button
    const retryBtn = await screen.findByRole("button", { name: "重试" });
    fireEvent.click(retryBtn);
    await screen.findByText("daily brief");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Search auto-expands matching bundled skills
    const search = screen.getByRole("searchbox", { name: "搜索技能" });
    fireEvent.change(search, { target: { value: "arxiv" } });
    expect(screen.getByText("arxiv search")).toBeInTheDocument();
    expect(screen.queryByText("git helper")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空技能搜索" }));

    // Create new skill with pre-filled template + preview switch
    fireEvent.click(screen.getByRole("button", { name: /新建技能/ }));
    const newSheet = await screen.findByTestId("new-skill-sheet");
    expect(within(newSheet).getByRole("textbox", { name: "新技能内容" })).toHaveValue(buildSkillTemplate("my-skill"));
    fireEvent.change(within(newSheet).getByRole("textbox", { name: "新技能名称" }), { target: { value: "weekly-sync" } });
    fireEvent.click(within(newSheet).getByRole("tab", { name: "预览" }));
    expect(within(newSheet).getByTestId("new-skill-preview")).toBeInTheDocument();
    fireEvent.click(within(newSheet).getByRole("button", { name: "保存技能" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith(
        "companion.skills.change",
        expect.objectContaining({ action: "save", name: "weekly-sync", new: true }),
      ),
    );

    // Open learned skill -> edit -> preview -> attempt cancel while dirty -> confirm discard
    fireEvent.click(screen.getByRole("button", { name: /daily brief/ }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑步骤" }));
    fireEvent.change(screen.getByRole("textbox", { name: "技能内容" }), { target: { value: "## 步骤\n1. 修改后的内容" } });
    fireEvent.click(screen.getByRole("tab", { name: "预览" }));
    expect(screen.getByTestId("skill-edit-preview")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByText("有未保存的改动，确定放弃吗？")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "放弃改动" }));
    expect(screen.queryByRole("textbox", { name: "技能内容" })).not.toBeInTheDocument();
  });

  it("supports GoalsScreen step deletion, routine manual run & two-step delete, and TriggerList dry-run test, confirm delete & copied reset", async () => {
    const goalA: Goal = {
      id: "g-a",
      title: "完成第四波 Web 打磨",
      steps: [
        { text: "实现网页入库", status: "done" },
        { text: "多余步骤", status: "pending" },
      ],
      checkin: null,
      due: null,
      done: false,
      category: "career",
      created_at: Date.now() - 10_000,
      next_checkin_ms: null,
    };
    const goalB: Goal = {
      id: "g-b",
      title: "跑步",
      steps: [{ text: "买跑鞋", status: "pending" }],
      checkin: null,
      due: null,
      done: false,
      category: "health",
      created_at: Date.now() - 5_000,
      next_checkin_ms: null,
    };
    const routineJob: SessionAutomationJob = {
      id: "job-1",
      name: "晚间复盘",
      enabled: true,
      schedule: { kind: "cron", expr: "0 21 * * *" },
      state: { next_run_at_ms: Date.now() + 3600_000 },
    } as SessionAutomationJob;
    const trigger: Trigger = {
      id: "tr-1",
      kind: "webhook",
      name: "部署通知",
      instruction: "收到推送后播报",
      url: null,
      every: null,
      paused: false,
      fired_at: null,
      created_at: Date.now(),
      hook_url: "https://bot.example/hooks/tr-1",
      last_run: {
        at: "2026-11-28T12:00:00+08:00",
        at_ms: Date.now() - 10_000,
        status: "ok",
        error: null,
        run_count: 1,
      },
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/goals")) return jsonResponse({ goals: [goalA, goalB] });
      if (url.includes("/automations")) return jsonResponse({ jobs: [routineJob] });
      if (url.includes("/routines")) return jsonResponse({ brief_time: "08:00", checkins: false });
      if (url.includes("/triggers")) return jsonResponse({ triggers: [trigger] });
      return jsonResponse({});
    });

    requestMutation
      // 1. Run routine job now
      .mockResolvedValueOnce({ jobs: [routineJob] })
      // 2. Delete routine job after confirm
      .mockResolvedValueOnce({ jobs: [] })
      // 3. Delete goal step
      .mockResolvedValueOnce({ goals: [{ ...goalA, steps: [goalA.steps[0]] }, goalB] });

    renderWithClient(
      <GoalsScreen
        active
        name="伙伴"
        approvals={[]}
        onDecide={vi.fn()}
        onSend={vi.fn()}
        working={{ label: "整理中", asked: "今天去跑步馆附近吃饭" }}
      />,
    );

    // Short 2-char title "跑步" does NOT falsely trigger 推进中 when not bracketed
    await screen.findByText("完成第四波 Web 打磨");
    expect(screen.queryByText("推进中")).not.toBeInTheDocument();

    // Routine job: manual run now
    fireEvent.click(await screen.findByRole("button", { name: "立即运行 晚间复盘" }));
    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith("automation.run", { id: "job-1" }, 20_000));
    expect(await screen.findByText(/已触发「晚间复盘」立即运行/)).toBeInTheDocument();

    // Routine job: two-step delete confirmation
    fireEvent.click(screen.getByRole("button", { name: "删除例行任务 晚间复盘" }));
    expect(requestMutation).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith("automation.delete", { id: "job-1" }, 20_000));

    // Open Goal A -> delete step 2 via two-step confirm -> IME guard on addStep -> switch to Goal B resets editing/newStep
    fireEvent.click(screen.getByText("完成第四波 Web 打磨"));
    fireEvent.click(screen.getByRole("button", { name: "删除第 2 步" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.goals.change", {
        id: "g-a",
        action: "update",
        changes: { remove_step: 2 },
      }),
    );

    // IME composing Enter on 加一步 does not submit
    const addStepInput = screen.getByRole("textbox", { name: "加一步" });
    fireEvent.change(addStepInput, { target: { value: "写测试" } });
    const callsBeforeIme = requestMutation.mock.calls.length;
    fireEvent.keyDown(addStepInput, { key: "Enter", isComposing: true });
    expect(requestMutation.mock.calls.length).toBe(callsBeforeIme);

    // Open edit mode on Goal A, close and open Goal B -> editing & newStep reset!
    fireEvent.click(screen.getByText("修改"));
    expect(screen.getByText("完成")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByText("跑步"));
    expect(screen.queryByText("完成")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "加一步" })).toHaveValue("");

    cleanup();

    // Standalone TriggerList: test dry-run + preview, copy auto-reset, two-step delete
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ triggers: [trigger] }));
    requestMutation
      .mockResolvedValueOnce({
        triggers: [trigger],
        test_result: { ok: true, title: "部署说明", message: "Webhook 试跑成功", preview: "HTTP 200 · payload delivered" },
      })
      .mockResolvedValueOnce({ triggers: [] });

    await testTrigger(mockClient, "tr-1");
    expect(requestMutation).toHaveBeenCalledWith("companion.triggers.change", { id: "tr-1", action: "test" }, 45_000);
    requestMutation.mockReset();
    requestMutation
      .mockResolvedValueOnce({
        triggers: [trigger],
        test_result: { ok: true, title: "部署说明", message: "Webhook 试跑成功", preview: "HTTP 200 · payload delivered" },
      })
      .mockResolvedValueOnce({ triggers: [] });

    renderWithClient(<TriggerList name="伙伴" active />);
    await screen.findByText("部署通知");

    fireEvent.click(screen.getByRole("button", { name: "试跑 部署通知" }));
    const testBanner = await screen.findByTestId("trigger-test-result");
    expect(testBanner).toHaveTextContent("Webhook 试跑成功");
    expect(testBanner).toHaveTextContent("HTTP 200 · payload delivered");

    // Copy address and verify copied state resets cleanly after 2s
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "复制地址" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2_100);
    });
    expect(screen.getByRole("button", { name: "复制地址" })).toBeInTheDocument();
    vi.useRealTimers();

    // Delete requires two-step confirm
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(requestMutation).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.triggers.change", { id: "tr-1", action: "remove" }),
    );
  });
});

describe("Wave 4.5: All 6 Frontend Detail Bug Groups Regressions", () => {
  it("Bug 1: FeedSettingsSheet toggles daily switch and time in-place without closing or losing textarea draft", async () => {
    const initial: FeedPayload = {
      instructions: "原始说明",
      daily: false,
      time: "08:00",
      generated_at: 1,
      posts: [],
    };
    requestMutation
      .mockResolvedValueOnce({ ...initial, daily: true })
      .mockResolvedValueOnce({ ...initial, daily: true, time: "09:30" });

    const onClose = vi.fn();
    let current = initial;
    const onSaved = vi.fn((next: FeedPayload) => {
      current = next;
    });

    const { rerender } = renderWithClient(
      <FeedSettingsSheet open data={current} onClose={onClose} onSaved={onSaved} />,
    );

    const textarea = screen.getByRole("textbox", { name: "动态版块说明" });
    fireEvent.change(textarea, { target: { value: "正在编辑的未保存草稿" } });

    // Toggle daily switch -> saves in-place, keeps sheet open, preserves draft!
    fireEvent.click(screen.getByRole("switch", { name: "每天自动更新" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ daily: true }), false, true));
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <ClientProvider client={mockClient} token="tok-w4">
        <FeedSettingsSheet open data={current} onClose={onClose} onSaved={onSaved} />
      </ClientProvider>,
    );
    expect(screen.getByRole("textbox", { name: "动态版块说明" })).toHaveValue("正在编辑的未保存草稿");

    // Change time -> saves in-place, keeps sheet open, preserves draft!
    fireEvent.change(screen.getByLabelText("更新时间"), { target: { value: "09:30" } });
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ time: "09:30" }), false, true));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "动态版块说明" })).toHaveValue("正在编辑的未保存草稿");
  });

  it("Bug 2: Helpers & Identity inputs ignore Enter while IME isComposing is true", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ helpers: [], templates: [], max: 12, groups: [], max_group: 6 }),
    );
    renderWithClient(<HelpersScreen active onOpenChat={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: /创建第一个帮手/ }));
    const helperInput = screen.getByRole("textbox", { name: "新帮手负责什么" });
    fireEvent.change(helperInput, { target: { value: "快递助手" } });
    fireEvent.keyDown(helperInput, { key: "Enter", isComposing: true });
    expect(requestMutation).not.toHaveBeenCalled();
    cleanup();

    const onUpdate = vi.fn(async () => undefined);
    renderWithClient(
      <NameLookRow
        companion={{
          name: "旧名字",
          avatar: "mochi:cream",
          chat_id: "c1",
          tone: "warm",
          user_name: null,
          style_note: null,
          onboarded: true,
          timezone: null,
          updated_at: null,
        }}
        onUpdate={onUpdate}
        onChangeLook={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "改名字" }));
    const nameInput = screen.getByRole("textbox", { name: "名字" });
    fireEvent.change(nameInput, { target: { value: "新名字" } });
    fireEvent.keyDown(nameInput, { key: "Enter", isComposing: true });
    expect(onUpdate).not.toHaveBeenCalled();
    fireEvent.keyDown(nameInput, { key: "Enter", isComposing: false });
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith({ name: "新名字" }));
  });

  it("Bug 3: VaultPanel and DevicesPanel require two-step delete confirm, and DevicesPanel supports regenerating expired pair codes", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({
        logins: [{ id: "l1", label: "GitHub", origin: "https://github.com", identifier: "dev", created_at: "2026-11-28" }],
        keys: [{ env: "GH_TOKEN", label: "GitHub Token", created_at: 1, set: true }],
      }),
    );
    requestMutation
      .mockResolvedValueOnce({ logins: [], keys: [{ env: "GH_TOKEN", label: "GitHub Token", created_at: 1, set: true }] })
      .mockResolvedValueOnce({ logins: [], keys: [] });

    renderWithClient(<VaultPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "删除 GitHub 的登录" }));
    expect(requestMutation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.vault.change", { action: "remove", kind: "login", id: "l1" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "删除 GitHub Token 的密钥" }));
    expect(requestMutation).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.vault.change", { action: "remove", kind: "key", id: "GH_TOKEN" }),
    );
    cleanup();
    requestMutation.mockClear();

    // DevicesPanel two-step remove + expired pair code regenerate
    setCurrentDevice("dev-self");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/pair")) {
        return jsonResponse({ code: "123456", expires_at: Date.now() - 1_000, link: "https://bot/pair/123456" });
      }
      return jsonResponse({
        devices: [
          { id: "dev-self", name: "这台电脑", paired_at: Date.now(), last_seen: Date.now() },
          { id: "dev-phone", name: "我的手机", paired_at: Date.now(), last_seen: Date.now() },
        ],
      });
    });
    requestMutation.mockResolvedValueOnce({
      devices: [{ id: "dev-self", name: "这台电脑", paired_at: Date.now(), last_seen: Date.now() }],
    });

    renderWithClient(<DevicesPanel onDisconnect={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "移除" }));
    expect(requestMutation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    await waitFor(() => expect(requestMutation).toHaveBeenCalledWith("companion.devices.remove", { id: "dev-phone" }));

    // Generate expired pair code -> shows expired warning + 重新生成 button
    fireEvent.click(screen.getByRole("button", { name: "生成配对码" }));
    expect(await screen.findByText(/配对码已过期/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新生成" })).toBeInTheDocument();
  });

  it("Bug 4 & 5: Resets stale state on reopen for MoreServicesSheet, ServiceLogo, VendorLogo, AddModelSheet and provides retry on settings panels", async () => {
    // MoreServicesSheet resets query and adding on close/reopen
    const preset: McpPresetInfo = {
      name: "notion",
      display_name: "Notion",
      description: "笔记同步",
      source: "builtin",
      install_supported: true,
      installed: false,
      configured: false,
      enabled: false,
      required_fields: [],
      logo_url: "https://bad.invalid/logo1.png",
    } as McpPresetInfo;

    const { rerender } = renderWithClient(
      <MoreServicesSheet open presets={[preset]} onClose={vi.fn()} onConnect={vi.fn()} onChanged={vi.fn()} />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "搜索服务" }), { target: { value: "notion" } });
    fireEvent.click(screen.getByRole("button", { name: "自己添加一个" }));
    expect(screen.getByText("自己添加一个服务")).toBeInTheDocument();

    rerender(
      <ClientProvider client={mockClient} token="tok-w4">
        <MoreServicesSheet open={false} presets={[preset]} onClose={vi.fn()} onConnect={vi.fn()} onChanged={vi.fn()} />
      </ClientProvider>,
    );
    rerender(
      <ClientProvider client={mockClient} token="tok-w4">
        <MoreServicesSheet open presets={[preset]} onClose={vi.fn()} onConnect={vi.fn()} onChanged={vi.fn()} />
      </ClientProvider>,
    );
    expect(screen.getByRole("textbox", { name: "搜索服务" })).toHaveValue("");
    cleanup();

    // ServiceLogo & VendorLogo reset failed state when logo_url changes
    const { rerender: rerenderLogo, container } = render(<ServiceLogo preset={preset} />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    rerenderLogo(<ServiceLogo preset={{ ...preset, logo_url: "https://good.invalid/logo2.png" }} />);
    expect(container.querySelector("img")).toHaveAttribute("src", "https://good.invalid/logo2.png");
    cleanup();

    const { rerender: rerenderVendor, container: vendorContainer } = render(
      <VendorLogo vendor={{ name: "OpenAI", logo_url: "https://bad/a.png", color: "#000" }} />,
    );
    fireEvent.error(vendorContainer.querySelector("img")!);
    expect(vendorContainer.querySelector("img")).toBeNull();
    rerenderVendor(<VendorLogo vendor={{ name: "OpenAI", logo_url: "https://good/b.png", color: "#000" }} />);
    expect(vendorContainer.querySelector("img")).toHaveAttribute("src", "https://good/b.png");
    cleanup();

    // AddModelSheet retry on catalog failure
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(jsonResponse({ vendors: [] }));
    renderWithClient(<AddModelSheet open kind="text" onClose={vi.fn()} onAdded={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "重试" })).toBeNull());
    cleanup();

    // Settings panels show loading skeleton (PermissionLevels) and retry buttons on error
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(jsonResponse({ kinds: [{ key: "browse", label: "打开网页", detail: "浏览", level: "ask", levels: ["deny", "ask", "allow"] }] }));
    renderWithClient(<PermissionLevels />);
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("打开网页")).toBeInTheDocument();
    cleanup();

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(jsonResponse({ brief_time: "08:00", checkins: true }));
    renderWithClient(<ProactivePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("每日早报")).toBeInTheDocument();
    cleanup();

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(jsonResponse({ vendors: [] }))
      .mockResolvedValueOnce(
        jsonResponse({
          presets: [],
          max_tool_iterations: 200,
          default: null,
          fallbacks: [],
          settings: { enabled: false, router: null, fixed: null, models: {} },
          health: {},
          decisions: [],
          media: { image: { active: null, models: [] }, video: { active: null, models: [] } },
        }),
      );
    renderWithClient(<ModelPanel active onOpenModel={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("还没有对话模型")).toBeInTheDocument();
    cleanup();

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("err", { status: 500 }))
      .mockResolvedValueOnce(
        jsonResponse({
          today: { by_model: [], by_source: {}, cost: null },
          week: { by_model: [], by_source: {}, cost: null },
        }),
      );
    renderWithClient(<UsagePanel active />);
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect(await screen.findByText("这段时间还没有用量。")).toBeInTheDocument();
  });
});
