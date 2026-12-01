import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setThemeMode } from "@/companion/appearance";
import { BackupPanel } from "@/companion/BackupPanel";
import { CommandPalette } from "@/companion/CommandPalette";
import { LiveScreen } from "@/companion/CompanionScreen";
import { Composer } from "@/companion/Composer";
import {
  applyProfileImport,
  createSnippet,
  deleteSnippet,
  expandSnippetTemplate,
  exportProfileBackup,
  fetchSnippets,
  normalizeSnippetCommand,
  previewProfileImport,
  resetDefaultSnippets,
  updateSnippet,
  type CompanionState,
  type FeedPayload,
  type Helper,
  type PromptSnippet,
} from "@/companion/companion-api";
import { exportThread } from "@/companion/exportThread";
import { downloadTextFile } from "@/companion/fileKinds";
import { isViewOnly, ManageConnectionSheet } from "@/companion/ManageConnectionSheet";
import { MoreServicesSheet } from "@/companion/MoreServices";
import { FeedScreen, feedDayGroup, feedPostQuote } from "@/companion/muse/Feed";
import { GroupSheet, HelperProfileSheet, HelpersScreen } from "@/companion/muse/Helpers";
import { ProactivePanel } from "@/companion/ProactivePanel";
import { PromptsPanel } from "@/companion/PromptsPanel";
import { SettingsScreen } from "@/companion/Settings";
import { ConnectionsView, IdeasView } from "@/companion/TabViews";
import { ViewerProvider } from "@/companion/Viewer";
import { AttachmentTile } from "@/components/AttachmentTile";
import { DisplayMath } from "@/components/DisplayMath";
import { InlineImageProvider } from "@/components/InlineImageContext";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import { normalizeCodeLanguage } from "@/lib/code-language";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { McpPresetInfo, McpPresetsPayload, UIMessage } from "@/lib/types";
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

function renderWithClient(ui: React.ReactNode, token = "tok-w5") {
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

function makeHelper(overrides: Partial<Helper> = {}): Helper {
  return {
    id: "h1",
    name: "记账",
    emoji: "💰",
    avatar: "",
    title: "记下每笔收支",
    instructions: "记录日期、金额和分类",
    chat_id: "c-h1",
    notes: [],
    model: "",
    preset: "",
    is_default: false,
    setup: false,
    working: false,
    work: [],
    habits: [],
    last: null,
    created_at: 1000,
    ...overrides,
  };
}

const SAMPLE_SNIPPETS: PromptSnippet[] = [
  {
    id: "s1",
    title: "润色精修",
    command: "polish",
    body: "请帮我润色以下文字，使其更自然清晰：\n{{input}}",
    category: "写作",
    pinned: true,
    builtin: true,
    updated_at_ms: 2000,
  },
  {
    id: "s2",
    title: "中英互译",
    command: "translate",
    body: "请地道互译并保留专业术语：\n{{input}}",
    category: "翻译",
    pinned: false,
    builtin: true,
    updated_at_ms: 1000,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Wave 5.1: Prompt Snippets API, PromptsPanel, Settings & CommandPalette", () => {
  it("normalizes commands and expands {{input}} templates with exact caret placement", () => {
    expect(normalizeSnippetCommand("  ///Polish  ")).toBe("polish");
    expect(expandSnippetTemplate("前缀\n{{input}}\n后缀")).toEqual({
      text: "前缀\n\n后缀",
      cursorStart: 3,
      cursorEnd: 3,
    });
    expect(expandSnippetTemplate("润色：{{input}}", "  原句  ")).toEqual({
      text: "润色：原句",
      cursorStart: 5,
      cursorEnd: 5,
    });
    expect(expandSnippetTemplate("总结要点：", "今天开了会")).toEqual({
      text: "总结要点：今天开了会",
      cursorStart: 10,
      cursorEnd: 10,
    });
    expect(expandSnippetTemplate("固定模板")).toEqual({
      text: "固定模板",
      cursorStart: 4,
      cursorEnd: 4,
    });
  });

  it("exercises snippet CRUD wrappers and PromptsPanel full workflow", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse({ snippets: SAMPLE_SNIPPETS, reserved_commands: ["stop", "compact"] }),
    );
    const fetched = await fetchSnippets("tok-w5");
    expect(fetched.snippets).toHaveLength(2);
    expect(fetched.reserved_commands).toContain("stop");

    const created: PromptSnippet = {
      id: "s3",
      title: "周报提炼",
      command: "weekly",
      body: "整理成周报：\n{{input}}",
      category: "效率",
      pinned: true,
      builtin: false,
      updated_at_ms: 3000,
    };
    requestMutation
      .mockResolvedValueOnce({ snippets: [created, ...SAMPLE_SNIPPETS], reserved_commands: ["stop", "compact"], item: created })
      .mockResolvedValueOnce({ snippets: [created, SAMPLE_SNIPPETS[1]], reserved_commands: ["stop", "compact"], item: created })
      .mockResolvedValueOnce({ snippets: [SAMPLE_SNIPPETS[1]], reserved_commands: ["stop", "compact"] })
      .mockResolvedValueOnce({ snippets: SAMPLE_SNIPPETS, reserved_commands: ["stop", "compact"] });

    await createSnippet(mockClient, { title: "周报提炼", command: "weekly", body: "整理成周报：\n{{input}}", category: "效率", pinned: true });
    await updateSnippet(mockClient, "s3", { pinned: false });
    await deleteSnippet(mockClient, "s3");
    await resetDefaultSnippets(mockClient);

    expect(requestMutation).toHaveBeenNthCalledWith(
      1,
      "companion.snippets.change",
      expect.objectContaining({ action: "create", command: "weekly", pinned: true }),
    );
    expect(requestMutation).toHaveBeenNthCalledWith(2, "companion.snippets.change", { action: "update", id: "s3", pinned: false });
    expect(requestMutation).toHaveBeenNthCalledWith(3, "companion.snippets.change", { action: "delete", id: "s3" });
    expect(requestMutation).toHaveBeenNthCalledWith(4, "companion.snippets.change", { action: "reset_defaults" });

    // PromptsPanel UI flow: search, create with reserved check, insert {{input}}, pin, edit, delete, reset defaults
    requestMutation.mockReset();
    requestMutation
      .mockResolvedValueOnce({ snippets: [created, ...SAMPLE_SNIPPETS], reserved_commands: ["stop", "compact"], item: created })
      .mockResolvedValueOnce({ snippets: [{ ...created, pinned: false }, ...SAMPLE_SNIPPETS], reserved_commands: ["stop", "compact"] })
      .mockResolvedValueOnce({ snippets: SAMPLE_SNIPPETS, reserved_commands: ["stop", "compact"] })
      .mockResolvedValueOnce({ snippets: SAMPLE_SNIPPETS, reserved_commands: ["stop", "compact"] });

    const onDraft = vi.fn();
    renderWithClient(<PromptsPanel onDraft={onDraft} />);
    await screen.findByTestId("snippet-card-polish");

    // Search filter
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索快捷提示词" }), { target: { value: "翻译" } });
    expect(screen.queryByTestId("snippet-card-polish")).toBeNull();
    expect(screen.getByTestId("snippet-card-translate")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空提示词搜索" }));

    // Use snippet -> onDraft
    fireEvent.click(within(screen.getByTestId("snippet-card-polish")).getByRole("button", { name: "填入对话框" }));
    expect(onDraft).toHaveBeenCalledWith("请帮我润色以下文字，使其更自然清晰：\n");

    // Open new snippet sheet and test validation
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    const sheet = await screen.findByTestId("snippet-editor-sheet");
    fireEvent.change(within(sheet).getByRole("textbox", { name: "提示词名称" }), { target: { value: "周报提炼" } });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "触发指令" }), { target: { value: "/stop" } });
    expect(within(sheet).getByRole("alert")).toHaveTextContent("系统保留指令");

    fireEvent.change(within(sheet).getByRole("textbox", { name: "触发指令" }), { target: { value: "polish" } });
    expect(within(sheet).getByRole("alert")).toHaveTextContent("已有同名指令");

    fireEvent.change(within(sheet).getByRole("textbox", { name: "触发指令" }), { target: { value: "weekly" } });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "提示词分类" }), { target: { value: "效率" } });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "提示词模板内容" }), { target: { value: "整理成周报：" } });
    fireEvent.click(within(sheet).getByRole("button", { name: /\+ 插入 \{\{input\}\}/ }));
    expect(within(sheet).getByRole("textbox", { name: "提示词模板内容" })).toHaveValue("整理成周报：{{input}}");

    fireEvent.click(within(sheet).getByRole("button", { name: "创建模板" }));
    await screen.findByTestId("snippet-card-weekly");

    // Toggle pin
    fireEvent.click(screen.getByRole("button", { name: "取消置顶 周报提炼" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.snippets.change", { action: "update", id: "s3", pinned: false }),
    );

    // 2-step delete
    fireEvent.click(screen.getByRole("button", { name: "删除 周报提炼" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.snippets.change", { action: "delete", id: "s3" }),
    );

    // Reset defaults
    fireEvent.click(screen.getByRole("button", { name: "一键恢复默认" }));
    fireEvent.click(screen.getByRole("button", { name: "确认恢复" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.snippets.change", { action: "reset_defaults" }),
    );
  });

  it("mounts Prompts, Backup, and Proactive entries in SettingsScreen and CommandPalette", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/snippets")) return jsonResponse({ snippets: SAMPLE_SNIPPETS, reserved_commands: [] });
      if (url.includes("/routines")) return jsonResponse({ brief_time: "08:00", checkins: true, quiet_start: 22, quiet_end: 9, checkin_interval_h: 3 });
      if (url.includes("/skills")) return jsonResponse({ learned: [], bundled: [] });
      if (url.includes("/mcp")) return jsonResponse({ presets: [], installed_count: 0 });
      if (url.includes("/models")) return jsonResponse({ presets: [], default: "flash", fallbacks: [], settings: { enabled: false, router: null, fixed: null, models: {} }, health: {}, decisions: [], media: { image: { active: null, models: [] }, video: { active: null, models: [] } } });
      if (url.includes("/usage")) return jsonResponse({ today: { by_model: [], by_source: {}, cost: 0 }, week: { by_model: [], by_source: {}, cost: 0 } });
      return jsonResponse({ name: "伙伴", avatar: "mochi:cream", chat_id: "c1", tone: "warm", user_name: null, style_note: null, onboarded: true, timezone: null, updated_at: null });
    });

    renderWithClient(
      <SettingsScreen start="root" onClose={vi.fn()} onLogout={vi.fn()} onDraft={vi.fn()} onTeach={vi.fn()} onAppearance={vi.fn()} />,
    );
    expect(await screen.findByRole("button", { name: /快捷提示词/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /备份与迁移/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /主动关心与早报/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /备份与迁移/ }));
    expect(await screen.findByTestId("backup-security-shield")).toBeInTheDocument();
    cleanup();

    const onOpenSettings = vi.fn();
    const onUsePrompt = vi.fn();
    render(
      <CommandPalette
        token="tok-w5"
        activeChatId="main"
        activeChatTitle="主对话"
        sideChats={[]}
        helpers={[]}
        onClose={vi.fn()}
        onSelectTab={vi.fn()}
        onSelectSideChat={vi.fn()}
        onNewSideChat={vi.fn()}
        onSelectHelper={vi.fn()}
        onOpenSettings={onOpenSettings}
        onOpenMemory={vi.fn()}
        onExportChat={vi.fn()}
        onUsePrompt={onUsePrompt}
        onJumpToHit={vi.fn()}
      />,
    );
    const snippetOpt = await screen.findByRole("option", { name: /\/polish · 润色精修/ });
    fireEvent.click(snippetOpt);
    expect(onUsePrompt).toHaveBeenCalledWith("请帮我润色以下文字，使其更自然清晰：\n");
  });
});

describe("Wave 5.2: Zero-secret Profile Backup export (Browser + Android) and dry-run import", () => {
  const sampleBackup = {
    schema: "musebot.profile.v1" as const,
    exported_at: "2026-11-29T06:00:00Z",
    sections: { companion: { name: "小糯" }, snippets: SAMPLE_SNIPPETS },
    counts: { memory: 5, skills: 2, helpers: 3, snippets: 2, goals: 1, bookmarks: 4 },
    security: {
      zero_secrets_verified: true,
      scrubbed_count: 1,
      excluded_stores: [".env", "config.yaml", "vault", "devices.json", "auth.json", "mcp_credentials"],
    },
  };

  it("exports via Android saveTextFile when available and falls back to Blob download in browsers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse(sampleBackup));
    const doc = await exportProfileBackup("tok-w5", ["companion", "snippets"]);
    expect(doc.schema).toBe("musebot.profile.v1");
    expect(fetchSpy).toHaveBeenCalledWith(expect.stringContaining("sections=companion%2Csnippets"), expect.anything());

    const saveTextFile = vi.fn();
    vi.stubGlobal("PersonalBotAndroid", { changeServer: vi.fn(), saveTextFile });

    renderWithClient(<BackupPanel />);
    expect(screen.getByTestId("backup-security-shield")).toHaveTextContent("100% 零密钥物理隔离保护");
    expect(screen.getByTestId("backup-security-shield")).toHaveTextContent(".env");

    fireEvent.click(screen.getByRole("button", { name: "仅选核心" }));
    fireEvent.click(screen.getByRole("button", { name: /一键导出备份（3 个模块）/ }));

    await screen.findByTestId("backup-export-result");
    expect(saveTextFile).toHaveBeenCalledWith(
      expect.stringContaining('"musebot.profile.v1"'),
      expect.stringMatching(/^muse-profile-\d{4}-\d{2}-\d{2}\.json$/),
      "application/json",
    );
    expect(screen.getByTestId("backup-export-result")).toHaveTextContent("自动脱敏 1 处敏感片段");

    // Browser path
    vi.unstubAllGlobals();
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:backup");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    fireEvent.click(screen.getByRole("button", { name: /一键导出备份（8 个模块）/ }));
    await waitFor(() => expect(createUrl).toHaveBeenCalled());
    await waitFor(() => expect(revokeUrl).toHaveBeenCalled(), { timeout: 3000 });
  });

  it("blocks secret-tainted or malformed JSON and runs preview -> merge/replace apply flow", async () => {
    requestMutation
      .mockResolvedValueOnce({
        ok: true,
        mode: "merge",
        available_sections: ["companion", "memory", "snippets"],
        counts: { memory: 5, snippets: 2 },
        warnings: ["帮手模型已回退默认"],
      })
      .mockResolvedValueOnce({
        ok: true,
        mode: "replace",
        available_sections: ["companion", "memory", "snippets"],
        counts: { memory: 5, snippets: 2 },
        warnings: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        mode: "replace",
        imported: { memory: 5, snippets: 2 },
        warnings: [],
      });

    const onRestored = vi.fn();
    renderWithClient(<BackupPanel onRestored={onRestored} />);
    const fileInput = screen.getByLabelText("选择个人档案备份 JSON 文件") as HTMLInputElement;

    // 1. Secret key rejected
    const badSecretFile = new File([JSON.stringify({ api_key: "sk-test-placeholder" })], "leak.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [badSecretFile] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("疑似敏感密钥字段");
    expect(requestMutation).not.toHaveBeenCalled();

    // 2. Wrong schema rejected
    const badSchemaFile = new File([JSON.stringify({ schema: "unknown.v0" })], "old.json", { type: "application/json" });
    fireEvent.change(fileInput, { target: { files: [badSchemaFile] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("musebot.profile.v1");

    // 3. Valid backup -> preview -> switch to replace -> apply
    const validFile = new File([JSON.stringify(sampleBackup)], "muse-profile-2026-11-29.json", {
      type: "application/json",
    });
    fireEvent.change(fileInput, { target: { files: [validFile] } });

    const previewCard = await screen.findByTestId("backup-import-preview");
    expect(previewCard).toHaveTextContent("5 项");
    expect(previewCard).toHaveTextContent("帮手模型已回退默认");

    fireEvent.click(screen.getByRole("radio", { name: "覆盖恢复" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith(
        "companion.profile.import",
        expect.objectContaining({ action: "preview", mode: "replace" }),
        30_000,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "确认覆盖恢复" }));
    const applied = await screen.findByTestId("backup-import-applied");
    expect(applied).toHaveTextContent("覆盖恢复完成");
    expect(onRestored).toHaveBeenCalledTimes(1);

    // Direct API wrappers smoke check
    requestMutation.mockResolvedValueOnce({ ok: true, mode: "merge", available_sections: [], counts: {}, warnings: [] });
    await previewProfileImport(mockClient, sampleBackup, { mode: "merge", sections: ["snippets"] });
    requestMutation.mockResolvedValueOnce({ ok: true, mode: "merge", imported: {}, warnings: [] });
    await applyProfileImport(mockClient, sampleBackup, { mode: "merge", sections: ["snippets"] });
  });
});

describe("Wave 5.3: Composer slash snippets, Tab completion, scrollIntoView, and group @ scoping", () => {
  it("supports / snippets in helper chats, fills {{input}} from existing draft/quote, Tab completes, and scrolls active item into view", async () => {
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/snippets")) return jsonResponse({ snippets: SAMPLE_SNIPPETS, reserved_commands: [] });
      if (url.includes("/skills")) return jsonResponse({ learned: [{ name: "daily-brief", description: "写日报", category: "工作", updated_at: 1 }], bundled: [] });
      return jsonResponse({});
    });

    const onChange = vi.fn();
    const onClearQuote = vi.fn();
    renderWithClient(
      <Composer
        value="/pol"
        onChange={onChange}
        onSend={vi.fn()}
        onStop={vi.fn()}
        streaming={false}
        connected
        transcribeAudio={vi.fn()}
        quote="待润色的划词段落"
        onClearQuote={onClearQuote}
        isHelperChat
      />,
    );

    const opt = await screen.findByRole("button", { name: /润色精修/ });
    expect(opt).toBeInTheDocument();
    // Main-only presets (/goal, /compact) are hidden in helper chats
    expect(screen.queryByRole("button", { name: /长任务/ })).toBeNull();

    const box = screen.getByRole("textbox", { name: "发消息" });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

    // Complete via Tab -> fills {{input}} with quoted selection and clears quote!
    fireEvent.keyDown(box, { key: "Tab" });
    expect(onChange).toHaveBeenCalledWith("请帮我润色以下文字，使其更自然清晰：\n待润色的划词段落");
    expect(onClearQuote).toHaveBeenCalledTimes(1);
  });

  it("scopes @ mentions strictly to group members without 5-item truncation and matches case-insensitively", async () => {
    const groupMembers = Array.from({ length: 7 }, (_, i) =>
      makeHelper({ id: `g-${i}`, name: `Helper${i + 1}`, emoji: "🤖", title: `成员 ${i + 1}` }),
    );
    const onChange = vi.fn();
    renderWithClient(
      <Composer
        value="@helper"
        onChange={onChange}
        onSend={vi.fn()}
        onStop={vi.fn()}
        streaming={false}
        connected
        transcribeAudio={vi.fn()}
        mentionScope={groupMembers}
      />,
    );

    const list = await screen.findByRole("list", { name: "叫哪个帮手" });
    // All 7 members shown (no 5-item truncation!)
    expect(within(list).getAllByRole("button")).toHaveLength(7);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "发消息" }), { key: "Tab" });
    expect(onChange).toHaveBeenCalledWith("@Helper1 ");
  });
});

describe("Wave 5.4: Feed search/filter/day-grouping/Viewer/like-race + Helpers & Ideas polish", () => {
  it("groups posts by day, filters by search/liked/topic, opens Viewer on image click, handles loadError retry, and prevents rapid like flicker", async () => {
    const now = new Date();
    const todayTs = now.getTime() - 60_000;
    const yesterdayTs = now.getTime() - 86_400_000;
    expect(feedDayGroup(todayTs, now).label).toBe("今天");
    expect(feedDayGroup(yesterdayTs, now).label).toBe("昨天");
    expect(feedPostQuote({ id: "p", ts: todayTs, title: "标题", body: "查看[官网](https://example.com)详情", area: "ai", image: null, prompt: "" })).toContain("动态「标题」：查看官网详情");

    // Initial load error shows retry button instead of blank screen
    const onRetryLoad = vi.fn();
    const { unmount } = renderWithClient(
      <FeedScreen
        data={null}
        writing={false}
        loadError="服务器 502"
        onRetryLoad={onRetryLoad}
        onEditInstructions={vi.fn()}
        onWriteNow={vi.fn()}
        onDiscuss={vi.fn()}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("动态没加载出来");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetryLoad).toHaveBeenCalledTimes(1);
    unmount();

    // Full feed with search, topic filter, Viewer lightbox, side-chat discuss, and concurrent like race test
    const postsData: FeedPayload = {
      instructions: "关注 AI 和咖啡",
      daily: true,
      time: "08:00",
      generated_at: todayTs,
      liked: [],
      posts: [
        { id: "p1", ts: todayTs, title: "大模型推理提速", body: "速度提升两倍", area: "ai", image: "https://example.com/a.jpg", prompt: "怎么实现的？" },
        { id: "p2", ts: yesterdayTs, title: "手冲咖啡水温", body: "92 度最均衡", area: "food", image: null, prompt: "" },
      ],
    };

    let resolveFirst!: (v: FeedPayload) => void;
    let resolveSecond!: (v: FeedPayload) => void;
    requestMutation
      .mockImplementationOnce(() => new Promise<FeedPayload>((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<FeedPayload>((r) => { resolveSecond = r; }));

    const onChange = vi.fn();
    const onDiscussInSideChat = vi.fn();
    renderWithClient(
      <ViewerProvider>
        <FeedScreen
          data={postsData}
          writing={false}
          onEditInstructions={vi.fn()}
          onWriteNow={vi.fn()}
          onDiscuss={vi.fn()}
          onDiscussInSideChat={onDiscussInSideChat}
          onChange={onChange}
        />
      </ViewerProvider>,
    );

    // Day headings
    const headings = screen.getAllByTestId("feed-day-heading").map((el) => el.textContent);
    expect(headings).toEqual(["今天", "昨天"]);

    // Click image -> Viewer dialog opens
    fireEvent.click(screen.getByRole("button", { name: "查看大图：大模型推理提速" }));
    expect(await screen.findByRole("dialog", { name: "大模型推理提速" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));

    // Side-chat deep discuss button
    fireEvent.click(screen.getByRole("button", { name: "新开旁聊深聊：大模型推理提速" }));
    expect(onDiscussInSideChat).toHaveBeenCalledWith(postsData.posts[0]);

    // Rapid like -> unlike race: first stale response resolves AFTER second, must be ignored!
    const likeBtns = screen.getAllByRole("button", { name: "喜欢" });
    fireEvent.click(likeBtns[0]);
    fireEvent.click(screen.getByRole("button", { name: "取消喜欢" }));

    await act(async () => {
      resolveSecond({ ...postsData, liked: [] });
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ liked: [] }));

    await act(async () => {
      resolveFirst({ ...postsData, liked: ["p1"] });
      await Promise.resolve();
    });
    // Stale first response ignored!
    expect(onChange).toHaveBeenCalledTimes(1);

    // Filter by topic + search
    fireEvent.click(screen.getByRole("button", { name: /美食/ }));
    expect(screen.queryByText("大模型推理提速")).toBeNull();
    expect(screen.getByText("手冲咖啡水温")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "搜索动态" }), { target: { value: "不存在的词" } });
    expect(screen.getByText("没有符合条件的动态")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重置筛选" }));
    expect(screen.getByText("大模型推理提速")).toBeInTheDocument();
  });

  it("supports Helpers search, duplicate, index-safe note deletion, delete error display, invalid model warning, and dynamic GroupSheet max", async () => {
    const h1 = makeHelper({ id: "h1", name: "记账", notes: ["重复笔记", "重复笔记", "第三条"], model: "removed-model" });
    const h2 = makeHelper({ id: "h2", name: "翻译官", emoji: "🌍", title: "双语翻译", chat_id: "c-h2" });
    const helpersPayload = { helpers: [h1, h2], templates: [], max: 12, groups: [], max_group: 8 };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/helpers")) return jsonResponse(helpersPayload);
      if (url.includes("/models")) return jsonResponse({ presets: [{ name: "flash" }], default: "flash", fallbacks: [], settings: { enabled: false, router: null, fixed: null, models: {} }, health: {}, decisions: [], media: { image: { active: null, models: [] }, video: { active: null, models: [] } } });
      if (url.includes("/automations")) return jsonResponse({ jobs: [] });
      if (url.includes("/triggers")) return jsonResponse({ triggers: [] });
      return jsonResponse({});
    });

    // Search in HelpersScreen
    renderWithClient(<HelpersScreen active onOpenChat={vi.fn()} />);
    await screen.findByText("记账");
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索帮手或群聊" }), { target: { value: "翻译" } });
    expect(screen.queryByText("记账")).toBeNull();
    expect(screen.getByText("翻译官")).toBeInTheDocument();
    cleanup();

    // HelperProfileSheet: duplicate, delete-note by index (keeps 1 copy!), delete error surfaced, invalid model option
    const onClose = vi.fn();
    requestMutation
      .mockResolvedValueOnce({ ...helpersPayload, helpers: [{ ...h1, notes: ["重复笔记", "第三条"] }, h2] })
      .mockRejectedValueOnce(new Error("删除受限"));

    renderWithClient(<HelperProfileSheet chatId="c-h1" onClose={onClose} onChanged={vi.fn()} onDeleted={vi.fn()} />);
    await screen.findByText("复制为新帮手");

    // Delete ONLY the first duplicate note (not both!)
    const noteBtns = screen.getAllByRole("button", { name: "删掉这条笔记" });
    expect(noteBtns).toHaveLength(3);
    fireEvent.click(noteBtns[0]);
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.helpers.change", {
        action: "update",
        id: "h1",
        notes: ["重复笔记", "第三条"],
      }),
    );

    // Delete helper failure surfaces alert and does NOT close sheet
    fireEvent.click(screen.getByRole("button", { name: "删除这个帮手" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("删除受限");
    expect(onClose).not.toHaveBeenCalled();

    // Edit shows invalid model warning
    fireEvent.click(screen.getByRole("button", { name: "编辑资料" }));
    expect(await screen.findByText(/原配置模型「removed-model」已不存在/)).toBeInTheDocument();
    cleanup();

    // GroupSheet dynamic max hint (max_group = 8 -> "选 2~8 个帮手")
    renderWithClient(<GroupSheet open group={null} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(/选 2~8 个帮手/)).toBeInTheDocument();
  });

  it("renders group quick @ mention bar in LiveScreen and IdeasView quick actions (立即去做 / 填入输入框 / 定为目标)", async () => {
    const members = [makeHelper({ id: "h1", name: "记账" }), makeHelper({ id: "h2", name: "比价", emoji: "🛒" })];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse({}));
    const onDraft = vi.fn();
    const companion: CompanionState = {
      name: "小糯",
      avatar: "mochi:cream",
      chat_id: "main",
      tone: "warm",
      user_name: null,
      style_note: null,
      onboarded: true,
      timezone: "Asia/Shanghai",
      updated_at: null,
    };

    renderWithClient(
      <LiveScreen
        ready
        historyVersion={1}
        chatId="g-1"
        sessionKey="websocket:g-1"
        initial={[] as UIMessage[]}
        pending={false}
        companion={companion}
        tab="chat"
        onTab={vi.fn()}
        order={["chat", "feed", "ideas", "goals", "helpers", "creations"]}
        side="群聊 · 记账、比价"
        sideName="消费小组"
        chatApp={{
          title: "消费小组（3）",
          subtitle: "记账、比价",
          speaker: () => ({ face: null }),
          me: null,
          workingFace: null,
          bigFace: null,
          hint: "一起聊",
          onBack: vi.fn(),
          onProfile: vi.fn(),
        }}
        groupMembers={members}
        onEditSide={vi.fn()}
        onOpenChat={vi.fn()}
        teachRequest={0}
        draft="帮我算一下"
        onDraft={onDraft}
        onOpenMenu={vi.fn()}
        onUpdateCompanion={vi.fn(async () => undefined)}
        onChangeLook={vi.fn()}
        onTurnEnd={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const bar = screen.getByTestId("group-mention-bar");
    fireEvent.click(within(bar).getByRole("button", { name: "@记账" }));
    expect(onDraft).toHaveBeenCalledWith("帮我算一下 @记账 ");
    cleanup();

    // IdeasView with duplicate titles, generated_at subtitle, and 3 actions
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        generated_at: Date.now(),
        ideas: [
          { title: "整理待办", reason: "本周任务较多", prompt: "帮我整理本周待办" },
          { title: "整理待办", reason: "另一个维度", prompt: "按优先级整理待办" },
        ],
      }),
    );
    requestMutation.mockResolvedValueOnce({ goals: [] });
    const onDo = vi.fn();
    const onDraftIdea = vi.fn();
    renderWithClient(<IdeasView active onDo={onDo} onDraft={onDraftIdea} />);
    await screen.findByText(/更新于/);
    expect(screen.getAllByText("整理待办")).toHaveLength(2);

    fireEvent.click(screen.getAllByRole("button", { name: "立即去做" })[0]);
    expect(onDo).toHaveBeenCalledWith("帮我整理本周待办");

    fireEvent.click(screen.getAllByRole("button", { name: "填入输入框" })[1]);
    expect(onDraftIdea).toHaveBeenCalledWith("按优先级整理待办");

    fireEvent.click(screen.getAllByRole("button", { name: "定为目标" })[0]);
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith(
        "companion.goals.change",
        expect.objectContaining({ action: "add", changes: expect.objectContaining({ title: "整理待办" }) }),
      ),
    );
    expect(await screen.findByRole("button", { name: "已定为目标" })).toBeDisabled();
  });
});

describe("Wave 5.5: ProactivePanel quiet hours/timezone, ManageConnectionSheet, MoreServices & Renderers", () => {
  it("ProactivePanel fixes copy, sends timezone on checkins/quiet hours/interval changes", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ brief_time: null, checkins: false, quiet_start: 22, quiet_end: 9, checkin_interval_h: 3 }),
    );
    requestMutation
      .mockResolvedValueOnce({ timezone: "Asia/Shanghai" })
      .mockResolvedValueOnce({ brief_time: null, checkins: true, quiet_start: 22, quiet_end: 9, checkin_interval_h: 3 })
      .mockResolvedValueOnce({ timezone: "Asia/Shanghai" })
      .mockResolvedValueOnce({ brief_time: null, checkins: true, quiet_start: 23, quiet_end: 9, checkin_interval_h: 3 })
      .mockResolvedValueOnce({ timezone: "Asia/Shanghai" })
      .mockResolvedValueOnce({ brief_time: null, checkins: true, quiet_start: 23, quiet_end: 9, checkin_interval_h: 6 });

    renderWithClient(<ProactivePanel />);
    expect(await screen.findByText(/主要聊天/)).toBeInTheDocument();
    expect(screen.queryByText(/消息出现在「动态」里/)).toBeNull();

    // Turning on checkins sends timezone first!
    fireEvent.click(screen.getByRole("switch", { name: "主动关心" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.update", { changes: { timezone: expect.any(String) } }),
    );
    expect(requestMutation).toHaveBeenCalledWith("companion.routines.update", { changes: { checkins: true } });

    // Custom quiet start & interval
    fireEvent.change(await screen.findByRole("combobox", { name: "免打扰开始时间" }), { target: { value: "23" } });
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.routines.update", { changes: { quiet_start: 23 } }),
    );

    fireEvent.click(screen.getByRole("button", { name: "6 小时" }));
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith("companion.routines.update", { changes: { checkin_interval_h: 6 } }),
    );
  });

  it("ManageConnectionSheet fixes empty enabled_tools isViewOnly, supports tool search, per-tool toggle, and re-test; MoreServices syncs on hot_reload failure", async () => {
    const emptyToolsPreset = {
      name: "demo",
      display_name: "Demo",
      description: "测试",
      enabled: true,
      enabled_tools: [],
      tool_names: ["mcp_demo_list_items", "mcp_demo_delete_item"],
      required_fields: [],
    } as unknown as McpPresetInfo;
    expect(isViewOnly(emptyToolsPreset)).toBe(false);

    const activePreset = { ...emptyToolsPreset, enabled_tools: ["*"], runtime_status: "connected", tool_count: 2 } as unknown as McpPresetInfo;
    const testPayload: McpPresetsPayload = {
      presets: [activePreset],
      installed_count: 1,
      last_action: { ok: true, message: "ok", tool_names: ["mcp_demo_list_items", "mcp_demo_delete_item"] },
    };
    requestMutation.mockResolvedValue(testPayload);

    renderWithClient(
      <ManageConnectionSheet preset={activePreset} onClose={vi.fn()} onChanged={vi.fn()} onEditCredentials={vi.fn()} />,
    );

    // Search tool
    const toolSearch = await screen.findByRole("searchbox", { name: "搜索连接工具" });
    fireEvent.change(toolSearch, { target: { value: "delete" } });
    const switches = within(screen.getByRole("list", { name: "单工具权限开关" })).getAllByRole("switch");
    expect(switches).toHaveLength(1);

    // Toggle single tool off -> calls settings.mcp.tools with remaining tool
    fireEvent.click(switches[0]);
    await waitFor(() =>
      expect(requestMutation).toHaveBeenCalledWith(
        "settings.mcp.tools",
        { name: "demo", enabled_tools: ["mcp_demo_list_items"] },
        expect.any(Number),
      ),
    );

    // Re-test connection button
    fireEvent.click(screen.getByRole("button", { name: "重新测试连接" }));
    expect(await screen.findByText(/连接测试通过，已发现 2 项能力/)).toBeInTheDocument();
    cleanup();

    // MoreServices hot_reload.ok === false still calls onChanged(payload)
    const onChanged = vi.fn();
    requestMutation.mockResolvedValueOnce({
      presets: [activePreset],
      installed_count: 1,
      hot_reload: { ok: false, message: "需稍后重连" },
    });
    renderWithClient(
      <MoreServicesSheet open presets={[]} onClose={vi.fn()} onConnect={vi.fn()} onChanged={onChanged} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "自己添加一个" }));
    fireEvent.change(screen.getByPlaceholderText("比如：notes"), { target: { value: "notes" } });
    fireEvent.change(screen.getByPlaceholderText("https://example.com/mcp"), { target: { value: "https://example.com/mcp" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("已添加，但需稍后重连");
    expect(onChanged).toHaveBeenCalledTimes(1);
    cleanup();

    // ConnectionsView stops auto-polling after bounded cap and shows manual refresh button
    vi.useFakeTimers();
    const connectingPreset = { ...activePreset, installed: true, configured: true, runtime_status: "connecting" };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse({ presets: [connectingPreset], installed_count: 1 }));
    renderWithClient(<ConnectionsView active />);
    for (let i = 0; i < 12; i += 1) {
      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(3100);
        await Promise.resolve();
      });
    }
    expect(screen.getByRole("button", { name: "刷新状态" })).toBeInTheDocument();
  });

  it("fixes code language aliases & markdown regex, DisplayMath Copy LaTeX, unified inline Viewer, and Android theme/save bridges", async () => {
    expect(normalizeCodeLanguage("c++")).toBe("cpp");
    expect(normalizeCodeLanguage("c#")).toBe("csharp");
    expect(normalizeCodeLanguage("objective-c")).toBe("objectivec");

    // MarkdownTextRenderer preserves c++ & ansi-output without truncating at '+' or '-'
    render(
      <MarkdownTextRenderer highlightCode={false}>
        {"```c++\nint main() { return 0; }\n```\n\n```ansi-output\nhello\n```"}
      </MarkdownTextRenderer>,
    );
    expect(document.querySelector('[data-language="c++"]')).not.toBeNull();
    expect(document.querySelector('[data-language="ansi-output"]')).not.toBeNull();
    cleanup();

    // DisplayMath copies LaTeX annotation
    render(
      <DisplayMath>
        <span className="katex">
          <span className="katex-mathml">
            <math>
              <semantics>
                <annotation encoding="application/x-tex">E = mc^2</annotation>
              </semantics>
            </math>
          </span>
        </span>
      </DisplayMath>,
    );
    const copyMathBtn = await screen.findByRole("button", { name: "复制 LaTeX" });
    fireEvent.click(copyMathBtn);
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("E = mc^2"));
    cleanup();

    // AttachmentTile opens unified Companion Viewer with sibling inline images
    render(
      <ViewerProvider>
        <InlineImageProvider>
          <AttachmentTile inline attachment={{ kind: "image", url: "https://example.com/1.png", name: "图1.png" }} />
          <AttachmentTile inline attachment={{ kind: "image", url: "https://example.com/2.png", name: "图2.png" }} />
        </InlineImageProvider>
      </ViewerProvider>,
    );
    const imgBtns = screen.getAllByRole("button");
    fireEvent.click(imgBtns[0]);
    expect(await screen.findByRole("dialog", { name: "图1.png" })).toBeInTheDocument();
    expect(screen.getByText("1/2")).toBeInTheDocument();
    cleanup();

    // Android bridge: setSystemBarTheme & saveTextFile
    const setSystemBarTheme = vi.fn();
    const saveTextFile = vi.fn();
    const haptic = vi.fn();
    vi.stubGlobal("PersonalBotAndroid", { changeServer: vi.fn(), setSystemBarTheme, saveTextFile, haptic });

    setThemeMode("dark");
    expect(setSystemBarTheme).toHaveBeenCalledWith("dark");
    setThemeMode("light");
    expect(setSystemBarTheme).toHaveBeenCalledWith("light");

    expect(downloadTextFile('{"ok":true}', "data.json", "application/json;charset=utf-8")).toBe(true);
    expect(saveTextFile).toHaveBeenCalledWith('{"ok":true}', "data.json", "application/json");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("# Chat Export", { status: 200, headers: { "Content-Disposition": 'attachment; filename="chat.md"' } }),
    );
    const exported = await exportThread("tok", "c1", { title: "对话" });
    expect(exported.method).toBe("android");
    expect(saveTextFile).toHaveBeenCalledWith("# Chat Export", "chat.md", "text/markdown");
  });
});
