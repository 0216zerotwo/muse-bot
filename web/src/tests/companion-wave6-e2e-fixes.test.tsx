import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { VendorLogo } from "@/companion/AddModelSheet";
import type { FeedPayload, FeedPost } from "@/companion/companion-api";
import { ServiceLogo } from "@/companion/ConnectSheet";
import { ago, feedDayGroup, feedPostQuote, FeedScreen } from "@/companion/muse/Feed";
import { Avatar } from "@/companion/muse/helperPrimitives";
import MarkdownTextRenderer from "@/components/MarkdownTextRenderer";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { McpPresetInfo } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

const mockClient = {
  status: "open",
  requestMutation: vi.fn(),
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
  connect: vi.fn(),
  disconnect: vi.fn(),
} as unknown as NanobotClient;

afterEach(() => {
  cleanup();
  __clearLogoFallbackCacheForTests();
});

describe("Wave 6: Feed crash resilience, timestamp fallbacks, search input CSS, and favicon degradation", () => {
  it("handles malformed FeedPost missing title/body/area during search without throwing", () => {
    const now = Date.now();
    const dirtyPosts = [
      { id: "dirty-1", ts: now - 120_000 } as unknown as FeedPost,
      { id: "dirty-2", ts: now - 180_000, title: null, body: undefined, area: undefined } as unknown as FeedPost,
      { id: "clean-ai", ts: now - 60_000, title: "推理加速突破", body: "吞吐翻倍", area: "ai", image: null, prompt: "" },
    ];
    const data: FeedPayload = {
      instructions: "关注 AI",
      daily: true,
      time: "08:00",
      generated_at: now,
      liked: [],
      posts: dirtyPosts,
    };

    expect(feedPostQuote(dirtyPosts[0])).toBe("动态「」");

    const { container } = render(
      <ClientProvider client={mockClient} token="tok-w6">
        <FeedScreen
          data={data}
          writing={false}
          onEditInstructions={vi.fn()}
          onWriteNow={vi.fn()}
          onDiscuss={vi.fn()}
          onChange={vi.fn()}
        />
      </ClientProvider>,
    );

    const searchInput = screen.getByRole("searchbox", { name: "搜索动态" });
    fireEvent.change(searchInput, { target: { value: "AI" } });
    expect(screen.getByText("推理加速突破")).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "吞吐" } });
    expect(screen.getByText("推理加速突破")).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: "不存在的关键词" } });
    expect(screen.getByText("没有符合条件的动态")).toBeInTheDocument();
    expect(container.textContent).not.toContain("NaN");
  });

  it("handles invalid, missing, seconds, and milliseconds timestamps in ago/feedDayGroup/FeedScreen without NaN", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    const nowMs = now.getTime();
    const fiveMinAgoSec = Math.floor((nowMs - 5 * 60_000) / 1000);
    const yesterdaySec = Math.floor((nowMs - 86_400_000) / 1000);

    // Invalid timestamps fall back safely to 刚刚 / 近期
    for (const bad of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 0, -100, "", "not-a-date"]) {
      expect(ago(bad, nowMs)).toBe("刚刚");
      expect(feedDayGroup(bad, now)).toEqual({ key: "recent", label: "近期" });
    }

    // Seconds vs milliseconds compatibility
    expect(ago(fiveMinAgoSec, nowMs)).toBe("5分钟");
    expect(ago(nowMs - 5 * 60_000, nowMs)).toBe("5分钟");
    expect(feedDayGroup(fiveMinAgoSec, now).label).toBe("今天");
    expect(feedDayGroup(yesterdaySec, now).label).toBe("昨天");

    const data: FeedPayload = {
      instructions: "每日精选",
      daily: true,
      time: "08:00",
      generated_at: nowMs,
      liked: [],
      posts: [
        { id: "nan-ts", ts: Number.NaN, title: "历史异常时间动态", body: "测试正文", area: "tech", image: null, prompt: "" },
        { id: "undef-ts", ts: undefined as unknown as number, title: "缺少时间字段", body: "同样安全", area: "news", image: null, prompt: "" },
        { id: "sec-ts", ts: Math.floor((Date.now() - 3 * 60_000) / 1000), title: "秒级时间戳动态", body: "兼容 Unix 秒", area: "ai", image: null, prompt: "" },
      ],
    };

    const { container } = render(
      <ClientProvider client={mockClient} token="tok-w6">
        <FeedScreen
          data={data}
          writing={false}
          onEditInstructions={vi.fn()}
          onWriteNow={vi.fn()}
          onDiscuss={vi.fn()}
          onChange={vi.fn()}
        />
      </ClientProvider>,
    );

    const headings = screen.getAllByTestId("feed-day-heading").map((el) => el.textContent);
    expect(headings).toContain("近期");
    expect(headings).toContain("今天");
    expect(container.textContent).not.toContain("NaN");

    // Info sheet for invalid timestamp must not render "Invalid Date"
    fireEvent.click(screen.getAllByRole("button", { name: "关于这条动态" })[0]);
    expect(screen.getByRole("dialog", { name: "历史异常时间动态" }).textContent).not.toContain("Invalid Date");
  });

  it("hides native webkit search cancel/decoration buttons globally in globals.css", () => {
    const css = readFileSync(resolve(__dirname, "../globals.css"), "utf8");
    expect(css).toContain('input[type="search"]::-webkit-search-cancel-button');
    expect(css).toContain('input[type="search"]::-webkit-search-decoration');
    expect(css).toMatch(/-webkit-appearance:\s*none;/);
    expect(css).toMatch(/appearance:\s*none;/);
    expect(css).toMatch(/display:\s*none;/);
  });

  it("gracefully hides broken external favicon <img> and falls back to initials/icons across VendorLogo, ServiceLogo, Avatar, and Markdown link previews", () => {
    const faviconUrl = "https://www.google.com/s2/favicons?domain=example.invalid&sz=64";

    // VendorLogo: shows initial while loading, hides & unmounts <img> on 404/error
    const { container: vendorEl, rerender: rerenderVendor } = render(
      <VendorLogo vendor={{ name: "DeepSeek", logo_url: faviconUrl, color: "#4D6BFE" }} />,
    );
    expect(vendorEl.textContent).toContain("D");
    const vendorImg = vendorEl.querySelector("img");
    expect(vendorImg).not.toBeNull();
    fireEvent.error(vendorImg!);
    expect(vendorEl.querySelector("img")).toBeNull();
    expect(vendorEl.textContent).toContain("D");

    // Rerender with another URL resets and succeeds on load
    rerenderVendor(<VendorLogo vendor={{ name: "DeepSeek", logo_url: "https://example.invalid/ok.png", color: "#4D6BFE" }} />);
    const vendorImg2 = vendorEl.querySelector("img");
    expect(vendorImg2).not.toBeNull();
    fireEvent.load(vendorImg2!);
    expect(vendorEl.querySelector("img")?.className).not.toContain("opacity-0");
    cleanup();

    // ServiceLogo: hides & unmounts <img> on 404/error, falling back to brand initial or PlugZap icon
    const preset: McpPresetInfo = {
      name: "amap",
      display_name: "高德地图",
      description: "路线与地点",
      source: "builtin",
      install_supported: true,
      installed: false,
      configured: false,
      enabled: false,
      required_fields: [],
      logo_url: faviconUrl,
      brand_color: "#2563EB",
    } as McpPresetInfo;
    const { container: serviceEl } = render(<ServiceLogo preset={preset} />);
    expect(serviceEl.textContent).toContain("高");
    const serviceImg = serviceEl.querySelector("img");
    expect(serviceImg).not.toBeNull();
    fireEvent.error(serviceImg!);
    expect(serviceEl.querySelector("img")).toBeNull();
    expect(serviceEl.textContent).toContain("高");
    cleanup();

    // Avatar falls back to EmojiIcon on error
    const { container: avatarEl } = render(<Avatar emoji="🐱" avatar="https://example.invalid/404.png" />);
    fireEvent.error(avatarEl.querySelector("img")!);
    expect(avatarEl.querySelector("img")).toBeNull();
    cleanup();

    // MarkdownTextRenderer InlineLinkPreviewRow exhausts favicon candidates and falls back to Globe2 SVG
    const { container: mdEl } = render(
      <MarkdownTextRenderer>{"- [测试文档](https://docs.example.invalid/guide)"}</MarkdownTextRenderer>,
    );
    let attempts = 0;
    while (mdEl.querySelector("img") && attempts < 8) {
      fireEvent.error(mdEl.querySelector("img")!);
      attempts += 1;
    }
    expect(mdEl.querySelector("img")).toBeNull();
    expect(mdEl.querySelector("svg")).not.toBeNull();
  });
});
