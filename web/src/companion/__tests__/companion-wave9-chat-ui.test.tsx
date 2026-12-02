import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatModelBar } from "@/companion/ChatModelBar";
import { ChatThread, EmptyThread, ReasoningBlock } from "@/companion/ChatThread";
import { Composer } from "@/companion/Composer";
import { FollowUpChips, clearFollowupsCache } from "@/companion/FollowUpChips";
import { Pressable } from "@/companion/MessageActions";
import { MuseHeader, MuseNamePill, MuseRoundButton } from "@/companion/muse/MuseHeader";
import { chatItems } from "@/companion/presentation";
import { SourcesBar } from "@/companion/SourcesBar";
import { DEFAULT_ACCENT, themeFromAccent } from "@/companion/theme";
import { CodeBlock } from "@/components/CodeBlock";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ChatSummary, UIMessage } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

const mockClient = {
  status: "open",
  requestMutation: vi.fn().mockResolvedValue({}),
  subscribe: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
  onThreadEvent: vi.fn(() => () => undefined),
  onFeedUpdate: vi.fn(() => () => undefined),
  onApprovalUpdate: vi.fn(() => () => undefined),
} as unknown as NanobotClient;

function renderWithClient(ui: React.ReactNode) {
  return render(
    <ClientProvider client={mockClient} token="tok-w9">
      {ui}
    </ClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  clearFollowupsCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wave 9 PR-W1: Design tokens & modern CSS invariants", () => {
  const companionCss = readFileSync(resolve(__dirname, "../companion.css"), "utf8");
  const companionScreenSrc = readFileSync(resolve(__dirname, "../CompanionScreen.tsx"), "utf8");

  it("exposes layered elevation tokens in light & dark themes from themeFromAccent", () => {
    const { light, dark } = themeFromAccent(DEFAULT_ACCENT);
    for (const tokens of [light, dark]) {
      expect(tokens["--c-card-shadow"]).toBeTruthy();
      expect(tokens["--c-card-shadow-hover"]).toBeTruthy();
      expect(tokens["--c-composer-shadow"]).toBeTruthy();
      expect(tokens["--c-border-strong"]).toBeTruthy();
      expect(tokens["--c-surface-elevated"]).toBeTruthy();
    }
  });

  it("implements modern oklab gradients, allow-keywords disclosure, editorial typography, and reduced-motion guards", () => {
    expect(companionCss).toContain("interpolate-size: allow-keywords;");
    expect(companionCss).toContain("@supports (background: linear-gradient(in oklab, white, black))");
    expect(companionCss).toContain("--in-oklab: in oklab;");
    expect(companionCss).not.toMatch(/\bin\s+oklch\b/i);
    expect(companionCss).toContain(".companion .c-ambient-bg");
    expect(companionCss).toContain(".companion .c-card-interactive");
    expect(companionCss).toContain(".companion .c-glass-panel");
    expect(companionCss).toContain(".companion .c-composer-shell");
    expect(companionCss).toContain(".companion .c-disclosure");
    expect(companionCss).toContain("font-size: 15.5px;");
    expect(companionCss).toContain("line-height: 1.72;");
    expect(companionCss).toContain("margin-top: 0.72em;");

    // Reduced-motion blocks disable new interactive/disclosure transitions as well
    const reducedBlocks = [...companionCss.matchAll(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\}/g)]
      .map((match) => match[1])
      .join("\n");
    expect(reducedBlocks).toContain(".c-card-interactive");
    expect(reducedBlocks).toContain(".c-disclosure");
    expect(reducedBlocks).toContain(".c-composer-shell");
  });

  it("widens both chat and non-chat tab containers in CompanionScreen to max-w-3xl", () => {
    const matches = companionScreenSrc.match(/max-w-3xl/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(3);
  });
});

describe("Wave 9 PR-W1: Frosted MuseHeader, Bento EmptyThread & Claude-style thread disclosures", () => {
  it("renders frosted c-float glass primitives for MuseNamePill and MuseRoundButton", () => {
    render(
      <MuseHeader
        scrim
        face={<div data-testid="face-slot" />}
        name="小橘"
        statusLine="在线"
        leading={
          <MuseRoundButton onClick={vi.fn()} label="菜单">
            <span>M</span>
          </MuseRoundButton>
        }
      />,
    );
    expect(screen.getByRole("button", { name: "菜单" }).className).toContain("c-float");
    const pill = screen.getByText("小橘").closest("div");
    expect(pill?.className).toContain("c-float");

    cleanup();
    render(<MuseNamePill name="小橘" statusLine="思考中" statusTone="accent" onClick={vi.fn()} />);
    expect(screen.getByText("小橘").closest("button")?.className).toContain("c-float");
  });

  it("renders 2x2 Bento starter cards with vector icons and never duplicates PetStage when hasHeaderPet is true", () => {
    const onSend = vi.fn();
    render(
      <EmptyThread
        avatar="pet:orange-cat"
        hasHeaderPet
        starters={[
          { label: "理清今日待办", subtitle: "排个轻重缓急", prompt: "帮我排日程", icon: "list" },
          { label: "追踪最新动态", subtitle: "汇总新进展", prompt: "看看新消息", icon: "compass" },
          { label: "拆解近期目标", subtitle: "落成执行步骤", prompt: "帮我拆目标", icon: "target" },
          { label: "润色文字", subtitle: "快速起草思路", prompt: "帮我润色", icon: "pen" },
        ]}
        onSend={onSend}
      />,
    );

    const empty = screen.getByTestId("empty-thread");
    expect(empty.querySelectorAll('[data-pet-view="true"]')).toHaveLength(0);

    const grid = screen.getByTestId("empty-bento-grid");
    const buttons = within(grid).getAllByRole("button");
    expect(buttons).toHaveLength(4);
    expect(grid.querySelectorAll("svg").length).toBeGreaterThanOrEqual(8);

    fireEvent.click(buttons[2]);
    expect(onSend).toHaveBeenCalledWith("帮我拆目标");
    expect(screen.getByTestId("empty-shortcut-hints")).toHaveTextContent("⌘K");
  });

  it("animates ReasoningBlock with .c-disclosure while preserving wave8 collapsed testid contract", () => {
    const { container } = render(<ReasoningBlock reasoning="逐步推理验证细节" streaming={false} />);
    const disclosure = container.querySelector(".c-disclosure");
    expect(disclosure).toHaveAttribute("data-open", "false");
    expect(screen.queryByTestId("reasoning-content")).toBeNull();

    const toggle = screen.getByTestId("reasoning-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("已深度思考");

    fireEvent.click(toggle);
    expect(disclosure).toHaveAttribute("data-open", "true");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("reasoning-content")).toHaveTextContent("逐步推理验证细节");
  });

  it("renders TaskChip steps as a vertical timeline card with success and failure nodes", () => {
    const messages: UIMessage[] = [
      { id: "u1", role: "user", content: "检查日志", turnId: "t1", createdAt: 1_000 },
      {
        id: "tr1",
        role: "assistant",
        content: "",
        kind: "trace",
        turnId: "t1",
        createdAt: 2_000,
        toolEvents: [
          { call_id: "c1", name: "web_search", phase: "end", arguments: { query: "status" } },
          { call_id: "c2", name: "web_fetch", phase: "end", arguments: { url: "https://example.invalid" }, error: "超时" },
        ],
      },
      { id: "a1", role: "assistant", content: "检查完成。", turnId: "t1", createdAt: 15_000 },
    ];

    render(<ChatThread items={chatItems(messages, 20_000)} typing={false} routes={new Map()} onDecide={vi.fn()} />);

    const chip = screen.getByRole("button", { name: /做了 2 步/ });
    expect(screen.queryByTestId("task-timeline-card")).toBeNull();

    fireEvent.click(chip);
    const card = screen.getByTestId("task-timeline-card");
    expect(card).toBeInTheDocument();
    const listItems = within(screen.getByTestId("task-timeline")).getAllByRole("listitem");
    expect(listItems).toHaveLength(2);
    expect(listItems[1]).toHaveTextContent("（出错了）");
  });
});

describe("Wave 9 PR-W1: Unified floating Composer command deck, SourcesBar, MessageActions & CodeBlock", () => {
  it("embeds ChatModelBar inside the unified Composer command deck and shows Raycast slash legend", () => {
    const session: ChatSummary = {
      key: "websocket:main",
      channel: "websocket",
      chatId: "main",
      createdAt: null,
      updatedAt: null,
      preview: "",
    };
    renderWithClient(
      <Composer
        value="/"
        onChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        streaming={false}
        connected
        transcribeAudio={vi.fn()}
        quote="一段被引用的上文"
        onClearQuote={vi.fn()}
        toolbar={
          <ChatModelBar
            chatId="main"
            session={session}
            models={{
              default: "claude-sonnet",
              presets: [
                {
                  name: "claude-sonnet",
                  model: "claude-sonnet-4-5",
                  provider: "anthropic",
                  vendor: "anthropic",
                  reasoning_effort: null,
                  max_tokens: 8192,
                  temperature: 0.2,
                  context_window_tokens: 200_000,
                },
              ],
              fallbacks: [],
              max_tool_iterations: 20,
              settings: { enabled: false, router: null, fixed: null, models: {} },
              health: {},
              decisions: [],
              media: { image: { active: null, models: [] }, video: { active: null, models: [] } },
            }}
            contextUsage={null}
            hasMessages={false}
            streaming={false}
            connected
            embedded
            onOpenInstructions={vi.fn()}
          />
        }
      />,
    );

    const deck = screen.getByTestId("composer-command-deck");
    expect(deck.className).toContain("c-composer-shell");
    expect(within(deck).getByLabelText("发消息")).toBeInTheDocument();
    expect(within(deck).getByTestId("chat-model-capsule")).toBeInTheDocument();
    expect(within(deck).getByTestId("chat-instructions-capsule")).toBeInTheDocument();

    const sendBtn = within(deck).getByRole("button", { name: "发送" });
    expect(sendBtn.firstElementChild?.className).toContain("group-active:scale-90");

    // Raycast-style slash overlay header & monospace /cmd keycaps
    const slashHeader = screen.getByTestId("slash-menu-header");
    expect(slashHeader).toHaveTextContent("选择");
    expect(slashHeader).toHaveTextContent("确认");
    expect(screen.getByRole("list", { name: "快捷指令" }).querySelectorAll("kbd").length).toBeGreaterThan(0);
  });

  it("renders Perplexity-style SourcesBar badges and top-3 stacked preview avatars", () => {
    render(
      <SourcesBar
        sources={[
          { id: 1, title: "React 指南", url: "https://react.dev/learn", domain: "react.dev", snippet: "React docs" },
          { id: 2, title: "本地设计规范", url: "#knowledge:design-doc", domain: "知识库", snippet: "Warm porcelain" },
          { id: 3, title: "Vitest 文档", url: "https://vitest.dev", domain: "vitest.dev", snippet: "Testing" },
          { id: 4, title: "Linear 规范", url: "https://linear.app", domain: "linear.app", snippet: "Issues" },
        ]}
      />,
    );

    expect(screen.getByLabelText("参考来源")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "[1] react.dev：React 指南" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "[2] 知识库：本地设计规范" })).toBeInTheDocument();

    const allBtn = screen.getByRole("button", { name: /查看全部 4 个来源/ });
    expect(within(allBtn).getByTestId("sources-stack-avatars").children).toHaveLength(3);
  });

  it("shows 1.2s green check micro-feedback on MessageActions copy while preserving menu contract", () => {
    vi.useFakeTimers();
    const onAction = vi.fn();
    render(
      <Pressable align="start" extra={["speak", "regenerate"]} onAction={onAction}>
        <div>测试消息内容</div>
      </Pressable>,
    );

    const copyBtn = screen.getByRole("button", { name: "复制" });
    expect(copyBtn).not.toHaveAttribute("data-copied");
    fireEvent.click(copyBtn);
    expect(onAction).toHaveBeenCalledWith("copy");
    expect(copyBtn).toHaveAttribute("data-copied", "true");
    expect(copyBtn).toHaveAttribute("title", "已复制");

    act(() => {
      vi.advanceTimersByTime(1_250);
    });
    expect(copyBtn).not.toHaveAttribute("data-copied");

    // Context menu preserves exact menuitem order & count
    fireEvent.contextMenu(screen.getByText("测试消息内容"));
    expect(screen.getByRole("menu", { name: "这条消息" })).toBeInTheDocument();
    expect(screen.getAllByRole("menuitem").map((el) => el.textContent)).toEqual([
      "引用",
      "复制",
      "朗读",
      "重新生成",
      "删除",
    ]);
  });

  it("renders CodeBlock language accent dot and highlighted preview capsule", () => {
    render(<CodeBlock language="html" code="<h1>Hi</h1>" highlight={false} />);
    expect(screen.getByTestId("code-lang-dot")).toBeInTheDocument();
    const previewBtn = screen.getByRole("button", { name: "在画布中预览" });
    expect(previewBtn.className).toContain("c-code-preview-btn");
  });

  it("renders FollowUpChips as interactive elevated cards", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ suggestions: ["继续深入分析", "生成执行清单"] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const onSelect = vi.fn();
    renderWithClient(<FollowUpChips chatId="c1" turnId="t1" enabled onSelect={onSelect} />);
    const chip = await screen.findByRole("button", { name: "继续深入分析" });
    expect(chip.className).toContain("c-card-interactive");
    fireEvent.click(chip);
    expect(onSelect).toHaveBeenCalledWith("继续深入分析");
  });
});
