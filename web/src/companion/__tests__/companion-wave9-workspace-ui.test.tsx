import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandPalette } from "@/companion/CommandPalette";
import type { FeedPayload, Goal, IdeasPayload } from "@/companion/companion-api";
import { ArtifactProvider, useArtifact } from "@/companion/muse/ArtifactContext";
import {
  ArtifactPane,
  ARTIFACT_WIDTH_MAX_PCT,
  ARTIFACT_WIDTH_MIN_PCT,
  ARTIFACT_WIDTH_STORAGE_KEY,
} from "@/companion/muse/ArtifactPane";
import { MuseDrawer } from "@/companion/muse/Drawer";
import { FeedScreen } from "@/companion/muse/Feed";
import { GoalsScreen } from "@/companion/muse/GoalsScreen";
import { MuseTabBar } from "@/companion/muse/Shell";
import { IdeasView } from "@/companion/TabViews";
import type { ChatSummary } from "@/lib/types";

/*
 * Wave 9 PR-W2: draggable split canvas (ArtifactPane), frosted drawer / desktop tab pills /
 * Raycast-style command palette, and the Bento workspace pages. Behavioural contracts only:
 * classes are asserted where they carry meaning (pointer-events lock, glass panel).
 */

const { requestMutation, fetchGoalsMock, fetchIdeasMock } = vi.hoisted(() => ({
  requestMutation: vi.fn(),
  fetchGoalsMock: vi.fn(),
  fetchIdeasMock: vi.fn(),
}));

vi.mock("@/providers/ClientProvider", () => ({
  useClient: () => ({ client: { requestMutation }, token: "tok-w9" }),
}));

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  fetchAutomations: () => Promise.resolve({ jobs: [] }),
}));

vi.mock("@/companion/companion-api", async (original) => ({
  ...(await original<typeof import("@/companion/companion-api")>()),
  fetchGoals: (...args: unknown[]) => fetchGoalsMock(...args),
  fetchRoutines: () => Promise.resolve([]),
  fetchTriggers: () => Promise.resolve([]),
  fetchIdeas: (...args: unknown[]) => fetchIdeasMock(...args),
}));

function stubDesktop(desktop: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes("1024px") ? desktop : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function OpenCanvas({ type = "html" as const }: { type?: "html" | "markdown" }) {
  const ctx = useArtifact();
  return (
    <button
      type="button"
      onClick={() =>
        ctx?.openArtifact({
          type,
          title: "分屏原型",
          code: type === "html" ? "<h1>初版</h1>" : "# 标题",
          language: type,
        })
      }
    >
      打开画布
    </button>
  );
}

async function openPane(type: "html" | "markdown" = "html") {
  render(
    <ArtifactProvider>
      <div data-testid="split-row">
        <OpenCanvas type={type} />
        <ArtifactPane />
      </div>
    </ArtifactProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "打开画布" }));
  return screen.findByTestId("artifact-pane-desktop");
}

beforeEach(() => {
  localStorage.clear();
  stubDesktop(true);
  requestMutation.mockReset();
  fetchGoalsMock.mockReset();
  fetchIdeasMock.mockReset();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Wave 9 ArtifactPane: draggable / keyboard-resizable split canvas", () => {
  it("exposes an accessible vertical separator and resizes with ArrowLeft/ArrowRight/Home/End, persisting the width", async () => {
    const pane = await openPane();
    const wrapper = pane.parentElement as HTMLElement;
    const handle = screen.getByTestId("artifact-resize-handle");

    expect(handle.parentElement).toBe(wrapper);
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-label")).toBe("调整画布宽度");
    expect(handle.getAttribute("aria-valuemin")).toBe(String(ARTIFACT_WIDTH_MIN_PCT));
    expect(handle.getAttribute("aria-valuemax")).toBe(String(ARTIFACT_WIDTH_MAX_PCT));
    expect(handle.getAttribute("tabindex")).toBe("0");
    expect(handle.getAttribute("aria-valuenow")).toBe("46");
    expect(wrapper.style.width).toBe("46%");

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle.getAttribute("aria-valuenow")).toBe("50");
    expect(wrapper.style.width).toBe("50%");
    await waitFor(() => expect(localStorage.getItem(ARTIFACT_WIDTH_STORAGE_KEY)).toBe("50"));

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle.getAttribute("aria-valuenow")).toBe("42");

    fireEvent.keyDown(handle, { key: "Home" });
    expect(handle.getAttribute("aria-valuenow")).toBe("32");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle.getAttribute("aria-valuenow")).toBe("32");

    fireEvent.keyDown(handle, { key: "End" });
    expect(handle.getAttribute("aria-valuenow")).toBe("78");
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(handle.getAttribute("aria-valuenow")).toBe("78");
    expect(wrapper.style.width).toBe("78%");
    await waitFor(() => expect(localStorage.getItem(ARTIFACT_WIDTH_STORAGE_KEY)).toBe("78"));

    // Double-click resets to the default width and clears the stored preference
    fireEvent.doubleClick(handle);
    expect(handle.getAttribute("aria-valuenow")).toBe("46");
    await waitFor(() => expect(localStorage.getItem(ARTIFACT_WIDTH_STORAGE_KEY)).toBeNull());
  });

  it("drags with pointer capture, shields the preview iframe while dragging, and clamps to 32–78%", async () => {
    const pane = await openPane();
    const wrapper = pane.parentElement as HTMLElement;
    const row = wrapper.parentElement as HTMLElement;
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue({
      width: 1000,
      height: 800,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const handle = screen.getByTestId("artifact-resize-handle");

    fireEvent.pointerDown(handle, { pointerId: 7, clientX: 500, button: 0, pointerType: "mouse" });
    expect(wrapper.getAttribute("data-resizing")).toBe("true");
    expect(within(pane).getByTestId("artifact-drag-shield")).toBeTruthy();
    const iframe = pane.querySelector("iframe");
    expect(iframe?.className).toContain("pointer-events-none");

    // 100px to the left on a 1000px row = +10%
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 400 });
    expect(handle.getAttribute("aria-valuenow")).toBe("56");
    expect(handle.getAttribute("data-dragging")).toBe("true");

    // Far beyond the max is clamped
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: -2000 });
    expect(handle.getAttribute("aria-valuenow")).toBe("78");
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 450 });
    expect(handle.getAttribute("aria-valuenow")).toBe("51");

    fireEvent.pointerUp(handle, { pointerId: 7, clientX: 450 });
    expect(wrapper.getAttribute("data-resizing")).toBe("false");
    expect(within(pane).queryByTestId("artifact-drag-shield")).toBeNull();
    expect(pane.querySelector("iframe")?.className).not.toContain("pointer-events-none");
    await waitFor(() => expect(localStorage.getItem(ARTIFACT_WIDTH_STORAGE_KEY)).toBe("51"));

    // Moves from another pointer after release are ignored
    fireEvent.pointerMove(handle, { pointerId: 7, clientX: 100 });
    expect(handle.getAttribute("aria-valuenow")).toBe("51");
  });

  it("restores the persisted width, keeps the expand toggle as a wide preset, and hides the handle on mobile sheets", async () => {
    localStorage.setItem(ARTIFACT_WIDTH_STORAGE_KEY, "60");
    const pane = await openPane("markdown");
    const wrapper = pane.parentElement as HTMLElement;
    const handle = screen.getByTestId("artifact-resize-handle");
    expect(handle.getAttribute("aria-valuenow")).toBe("60");

    const expand = within(pane).getByTestId("artifact-expand-toggle");
    fireEvent.click(expand);
    expect(wrapper.getAttribute("data-expanded")).toBe("true");
    expect(handle.getAttribute("aria-valuenow")).toBe("72");
    // Resizing from the wide preset leaves it and continues from the current width
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(wrapper.getAttribute("data-expanded")).toBe("false");
    expect(handle.getAttribute("aria-valuenow")).toBe("68");

    // Header: colored file-type badge and refined segmented control; footer keeps exact names + ⌘S hint
    expect(within(pane).getByTestId("artifact-type-badge").textContent).toBe("Markdown");
    expect(within(pane).getByTestId("artifact-mode-switch").getAttribute("role")).toBe("tablist");
    expect(within(pane).getByRole("button", { name: "存入资源库" })).toBeTruthy();
    expect(within(pane).getByTestId("artifact-save-shortcut").getAttribute("aria-hidden")).toBe("true");
    expect(within(pane).getByRole("button", { name: "让伙伴继续完善" })).toBeTruthy();

    cleanup();
    stubDesktop(false);
    render(
      <ArtifactProvider>
        <OpenCanvas />
        <ArtifactPane />
      </ArtifactProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "打开画布" }));
    expect(await screen.findByTestId("artifact-pane-sheet")).toBeTruthy();
    expect(screen.queryByTestId("artifact-resize-handle")).toBeNull();
  });

  it("marks unsaved edits with the warm 已修改 badge", async () => {
    const pane = await openPane();
    fireEvent.click(within(pane).getByRole("tab", { name: "编辑" }));
    fireEvent.change(within(pane).getByTestId("artifact-code-editor"), { target: { value: "<h1>改过</h1>" } });
    expect(within(pane).getByTestId("artifact-dirty-badge").textContent).toContain("已修改");
  });
});

describe("Wave 9 navigation: tab pills, frosted drawer and command palette", () => {
  it("keeps the single-row 主导航 contract while adding desktop short labels", () => {
    const onTab = vi.fn();
    render(<MuseTabBar tab="feed" onTab={onTab} badges={{ goals: 2 }} />);
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const buttons = within(nav).getAllByRole("button");
    expect(buttons).toHaveLength(6);
    for (const prefix of ["动态", "点子", "目标", "帮手", "资源库"]) {
      expect(nav.querySelector(`button[aria-label^="${prefix}"]`)).not.toBeNull();
    }
    expect(within(nav).getByRole("button", { name: "目标（2）" })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: "动态" }).getAttribute("aria-current")).toBe("page");
    const labels = within(nav).getAllByTestId("tabbar-label");
    expect(labels.map((el) => el.textContent)).toEqual(["聊天", "动态", "点子", "目标", "帮手", "资源库"]);
    expect(labels.every((el) => el.getAttribute("aria-hidden") === "true")).toBe(true);
    fireEvent.click(within(nav).getByRole("button", { name: "点子" }));
    expect(onTab).toHaveBeenCalledWith("ideas");
  });

  it("renders the drawer as a frosted glass panel with an accent bar on the active tab", () => {
    const sideChats: ChatSummary[] = [
      { key: "websocket:a", channel: "websocket", chatId: "a", createdAt: null, updatedAt: null, title: "饮食记录", preview: "" },
    ];
    render(
      <MuseDrawer
        open
        onClose={vi.fn()}
        name="Adam"
        current="goals"
        activeChatId={null}
        order={["chat", "feed", "ideas", "goals", "helpers", "creations"]}
        onReorder={vi.fn()}
        onTab={vi.fn()}
        sideChats={sideChats}
        onOpenChat={vi.fn()}
        onNewChat={vi.fn()}
        onOpenSettings={vi.fn()}
        onEditChat={vi.fn()}
        onDeleteChat={vi.fn()}
        onExportCurrentChat={vi.fn()}
      />,
    );
    const aside = screen.getByRole("complementary", { name: "侧栏" });
    expect(aside.className).toContain("c-glass-panel");
    const tabs = within(aside).getByRole("list", { name: "选项卡" });
    const bars = within(tabs).getAllByTestId("drawer-tab-active-bar");
    expect(bars).toHaveLength(1);
    expect(bars[0].closest("button")?.textContent).toContain("目标");
    expect(within(aside).getByTestId("drawer-export-trigger")).toBeTruthy();
    expect(within(aside).getByRole("button", { name: "饮食记录" })).toBeTruthy();
  });

  it("shows the Raycast-style keycaps and keyboard hint bar in the command palette", () => {
    const onNewSideChat = vi.fn();
    const onClose = vi.fn();
    render(
      <CommandPalette
        token=""
        activeChatId="main"
        activeChatTitle="主要聊天"
        sideChats={[]}
        helpers={[]}
        snippets={[]}
        onClose={onClose}
        onSelectTab={vi.fn()}
        onSelectSideChat={vi.fn()}
        onNewSideChat={onNewSideChat}
        onSelectHelper={vi.fn()}
        onOpenSettings={vi.fn()}
        onOpenMemory={vi.fn()}
        onExportChat={vi.fn()}
        onJumpToHit={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "全局指令面板" });
    expect(dialog.className).toContain("c-glass-panel");
    expect(within(dialog).getByTestId("command-palette-shortcut").textContent).toMatch(/⇧O/);
    const hints = within(dialog).getByTestId("command-palette-hints");
    expect(hints.textContent).toContain("移动");
    expect(hints.textContent).toContain("执行");
    expect(hints.textContent).toContain("关闭");
    const newSide = within(dialog).getByRole("option", { name: /新建旁聊/ });
    expect(newSide.querySelector("kbd")?.textContent).toMatch(/⇧O/);
    fireEvent.click(newSide);
    expect(onNewSideChat).toHaveBeenCalled();
  });
});

describe("Wave 9 Bento workspace pages", () => {
  it("renders the feed as magazine cards with topic pills and an accessible steering card", () => {
    const data: FeedPayload = {
      instructions: "关注前端工程与咖啡",
      daily: true,
      time: "08:00",
      generated_at: 2,
      posts: [
        { id: "p1", ts: Date.now(), title: "端侧推理提速", body: "正文一", area: "tech", image: null, prompt: "" },
        { id: "p2", ts: Date.now(), title: "手冲咖啡入门", body: "正文二", area: "food", image: null, prompt: "" },
      ],
    };
    const onEdit = vi.fn();
    render(
      <FeedScreen data={data} writing={false} onEditInstructions={onEdit} onWriteNow={vi.fn()} onDiscuss={vi.fn()} onChange={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: data.instructions }));
    expect(onEdit).toHaveBeenCalled();
    const cards = screen.getAllByTestId("feed-post-card");
    expect(cards).toHaveLength(2);
    expect(cards[0].className).toContain("c-card");
    expect(within(cards[0]).getByTestId("feed-topic-pill").textContent).toContain("科技");
    expect(within(cards[1]).getByTestId("feed-topic-pill").textContent).toContain("美食");
    expect(cards[0].closest("ul")?.className).not.toContain("divide-y");
    expect(screen.getAllByRole("button", { name: "喜欢" })).toHaveLength(2);
    expect(screen.getAllByTestId("feed-day-heading").map((el) => el.textContent)).toEqual(["今天"]);
  });

  it("lays ideas out as a numbered 2-column Bento wall", async () => {
    const payload: IdeasPayload = {
      ideas: [
        { title: "制定每周技术复盘计划", reason: "固化复盘节奏", prompt: "帮我拆解复盘清单" },
        { title: "整理个人知识库核心索引", reason: "检索更精准", prompt: "帮我梳理知识库" },
      ],
      generated_at: Date.now(),
      pending: false,
    } as IdeasPayload;
    fetchIdeasMock.mockResolvedValue(payload);
    render(<IdeasView active onDo={vi.fn()} onDraft={vi.fn()} />);
    const grid = await screen.findByTestId("ideas-grid");
    expect(grid.className).toContain("sm:grid-cols-2");
    const cards = within(grid).getAllByTestId("idea-card");
    expect(cards).toHaveLength(2);
    expect(within(grid).getAllByTestId("idea-card-index").map((el) => el.textContent)).toEqual(["01", "02"]);
    expect(within(cards[0]).getByRole("button", { name: "定为目标" })).toBeTruthy();
  });

  it("shows the goals stats bento, progress cards and the 3×3 life-area tiles", async () => {
    const now = Date.now();
    const goal: Goal = {
      id: "g1",
      title: "整理 MacBook 选购建议",
      steps: [
        { text: "列出候选机型", status: "done" },
        { text: "比较参数和价格", status: "doing" },
      ],
      checkin: null,
      due: null,
      done: false,
      category: "other",
      created_at: now - 3_600_000,
      next_checkin_ms: null,
      log: [],
    } as Goal;
    fetchGoalsMock.mockResolvedValue([goal]);
    render(
      <GoalsScreen
        active
        name="Adam"
        approvals={[]}
        onDecide={vi.fn()}
        onSend={vi.fn()}
        working={null}
        computer={null}
      />,
    );
    const stats = await screen.findByTestId("goals-stats-bar");
    expect(within(stats).getByTestId("goals-stat-tracking").textContent).toContain("1");
    expect(within(stats).getByTestId("goals-stat-progress").textContent).toContain("50%");
    expect(screen.getByTestId("goal-card")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /整理 MacBook 选购建议/ })[0].closest('[data-testid="goal-card"]')).toBeTruthy();
    const tiles = within(screen.getByTestId("goal-category-grid")).getAllByRole("button");
    expect(tiles).toHaveLength(9);
    expect(screen.getByRole("button", { name: "新目标" })).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
    });
  });
});
