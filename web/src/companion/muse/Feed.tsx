/*
 * 动态, as Muse's feed: posts the companion writes about what the user cares about, grouped by
 * day; the sentence that steers them on top (tap to edit); each post a topic tile, a title, a
 * short read with its sources linked, maybe a picture, and ❤ · 讨论 · time · ⓘ. Ported in shape
 * from nanoMuse (vendor/nanomuse-web/web/src/screens/FeedScreen.tsx, GPL-3.0-or-later).
 */
import { AlertCircle, Heart, Info, Loader2, MessageCircle, MessageSquarePlus, PenLine, Search, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { MarkdownText } from "@/components/MarkdownText";
import { useClient } from "@/providers/ClientProvider";

import { changeFeed, type FeedPayload, type FeedPost } from "../companion-api";
import { Switch } from "../Menu";
import { MuseSheet } from "./Sheet";
import { EmojiIcon } from "../EmojiIcon";
import { useOpenViewer } from "../Viewer";

const AREA_EMOJI: Record<string, string> = {
  tech: "💻", ai: "🤖", finance: "📈", news: "📰", health: "🌿", food: "🍳", travel: "✈️", learning: "📚",
  entertainment: "🎬", sports: "⚽", home: "🏠", people: "👥", goals: "🎯", other: "📝",
};
const AREA_LABEL: Record<string, string> = {
  tech: "科技", ai: "AI", finance: "财经", news: "新闻", health: "健康", food: "美食", travel: "出行", learning: "学习",
  entertainment: "娱乐", sports: "体育", home: "家居", people: "人物", goals: "目标", other: "其他",
};
/** 话题胶囊的色相：低饱和底 + 与正文混色的前景，深浅色模式都可读。 */
const AREA_HUE: Record<string, string> = {
  tech: "#2563eb", ai: "#7c3aed", finance: "#059669", news: "#dc2626", health: "#16a34a", food: "#ea580c", travel: "#0891b2",
  learning: "#ca8a04", entertainment: "#db2777", sports: "#65a30d", home: "#a16207", people: "#9333ea", goals: "#e11d48", other: "#64748b",
};

function areaTone(area: string) {
  const hue = AREA_HUE[area] ?? AREA_HUE.other;
  return {
    background: `color-mix(in srgb, ${hue} 13%, transparent)`,
    color: `color-mix(in srgb, ${hue} 80%, var(--c-text))`,
  };
}

function normalizeTimestampMs(ts: unknown): number | null {
  if (ts === null || ts === undefined || typeof ts === "boolean") return null;
  if (typeof ts === "string") {
    const trimmed = ts.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return null;
      const ms = numeric < 1e11 ? numeric * 1000 : numeric;
      return Number.isFinite(new Date(ms).getTime()) ? ms : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  // Unix epoch seconds (< 1e11) are promoted to milliseconds.
  const ms = ts < 1e11 ? ts * 1000 : ts;
  return Number.isFinite(new Date(ms).getTime()) ? ms : null;
}

export function ago(at: unknown, nowMs = Date.now()): string {
  const ms = normalizeTimestampMs(at);
  if (ms === null || !Number.isFinite(nowMs)) return "刚刚";
  const minutes = Math.max(0, Math.round((nowMs - ms) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes}分钟`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}小时`;
  return `${Math.round(minutes / 1440)}天`;
}

/** Local calendar day key & readable label for feed grouping ("今天", "昨天", "M月D日", or "近期"). */
export function feedDayGroup(ts: unknown, now = new Date()): { key: string; label: string } {
  const ms = normalizeTimestampMs(ts);
  if (ms === null || !Number.isFinite(now.getTime())) return { key: "recent", label: "近期" };
  const d = new Date(ms);
  const startOf = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  if (diffDays === 0) return { key, label: "今天" };
  if (diffDays === 1) return { key, label: "昨天" };
  if (d.getFullYear() === now.getFullYear()) return { key, label: `${d.getMonth() + 1}月${d.getDate()}日` };
  return { key, label: `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日` };
}

/** Build a concise plain-text quote summary for discussing a feed post in chat or side chat. */
export function feedPostQuote(post: FeedPost): string {
  const title = String(post.title ?? "");
  const plain = String(post.body ?? "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#*_`>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const excerpt = plain.length > 180 ? `${plain.slice(0, 180)}…` : plain;
  return excerpt ? `动态「${title}」：${excerpt}` : `动态「${title}」`;
}

function PostCard({
  post,
  liked,
  onLike,
  onDiscuss,
  onDiscussInSideChat,
  onInfo,
}: {
  post: FeedPost;
  liked: boolean;
  onLike: () => void;
  onDiscuss: () => void;
  onDiscussInSideChat?: () => void;
  onInfo: () => void;
}) {
  const openViewer = useOpenViewer();
  const [imageHidden, setImageHidden] = useState(false);
  const area = String(post.area ?? "");
  const title = String(post.title ?? "");
  const body = String(post.body ?? "");

  return (
    <article
      data-testid="feed-post-card"
      className="c-card c-card-interactive group/post rounded-[22px] p-4 transition-transform duration-200 hover:-translate-y-0.5 motion-reduce:transform-none motion-reduce:transition-none sm:p-5"
    >
      <div className="flex min-w-0 items-center gap-2 text-[12.5px]">
        <span
          data-testid="feed-topic-pill"
          className="inline-flex shrink-0 items-center gap-1 rounded-full py-0.5 pl-1 pr-2.5 font-semibold"
          style={areaTone(area)}
        >
          <span aria-hidden="true" className="grid h-5 w-5 place-items-center">
            <EmojiIcon emoji={AREA_EMOJI[area] ?? "📝"} size={16} />
          </span>
          {AREA_LABEL[area] ?? "其他"}
        </span>
        <span className="c-muted truncate tabular-nums">{ago(post.ts)}</span>
      </div>
      <h3 className="mt-2.5 text-[17.5px] font-bold leading-snug tracking-[-0.01em]">{title}</h3>
      <div className="feed-body mt-1.5 text-[15.5px] leading-[1.68]">
        <MarkdownText>{body}</MarkdownText>
      </div>
      {post.image && !imageHidden && (
        <button
          type="button"
          aria-label={`查看大图：${title}`}
          onClick={() => {
            if (!openViewer || !post.image) return;
            openViewer(
              [
                {
                  key: `feed:${post.id}`,
                  kind: "image",
                  url: post.image,
                  name: `${title.slice(0, 32) || post.id}.jpg`,
                  title,
                  caption: AREA_LABEL[area] ?? "动态",
                },
              ],
              0,
            );
          }}
          className="mt-3.5 block w-full overflow-hidden rounded-2xl text-left focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)]"
        >
          <img
            src={post.image}
            alt={title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImageHidden(true)}
            className="aspect-[16/9] w-full object-cover transition-transform duration-500 ease-out group-hover/post:scale-[1.025] motion-reduce:transform-none motion-reduce:transition-none"
            style={{ background: "var(--c-fill)" }}
          />
        </button>
      )}
      <div className="c-divider mt-3 flex items-center gap-1.5 border-t pt-2.5">
        <button
          type="button"
          onClick={onLike}
          aria-pressed={liked}
          aria-label={liked ? "取消喜欢" : "喜欢"}
          className="c-pressable grid h-9 min-w-9 place-items-center rounded-full px-2.5 transition-colors"
          style={
            liked
              ? { background: "color-mix(in srgb, var(--c-primary) 13%, transparent)", color: "var(--c-primary)" }
              : { background: "var(--c-fill)" }
          }
        >
          <Heart className="h-[18px] w-[18px]" strokeWidth={1.9} fill={liked ? "var(--c-primary)" : "none"} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onDiscuss}
          className="c-pressable flex h-9 items-center gap-1.5 rounded-full px-3 text-[13.5px] font-medium"
          style={{ background: "var(--c-fill)" }}
        >
          <MessageCircle className="h-[17px] w-[17px]" strokeWidth={1.9} aria-hidden="true" /> 讨论
        </button>
        {onDiscussInSideChat && (
          <button
            type="button"
            onClick={onDiscussInSideChat}
            aria-label={`新开旁聊深聊：${title}`}
            className="c-pressable c-muted flex h-9 items-center gap-1 rounded-full px-2.5 text-[13px] hover:text-om-fg"
          >
            <MessageSquarePlus className="h-4 w-4" strokeWidth={1.8} aria-hidden="true" />
            旁聊深聊
          </button>
        )}
        <button
          type="button"
          onClick={onInfo}
          aria-label="关于这条动态"
          className="c-pressable c-muted ml-auto grid h-9 w-9 place-items-center rounded-full hover:text-om-fg"
        >
          <Info className="h-[18px] w-[18px]" strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}

/** 动态版块说明: the sentence that drives every post, and when it writes. */
export function FeedSettingsSheet({
  open,
  data,
  onClose,
  onSaved,
}: {
  open: boolean;
  data: FeedPayload | null;
  onClose: () => void;
  onSaved: (data: FeedPayload, wroteNow?: boolean, keepOpen?: boolean) => void;
}) {
  const { client } = useClient();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current && data) {
      setText(data.instructions);
      setError(null);
    }
    wasOpenRef.current = open;
  }, [open, data]);
  if (!data) return null;
  const run = async (task: () => Promise<FeedPayload>, options: { wroteNow?: boolean; close?: boolean } = {}) => {
    const { wroteNow = false, close = true } = options;
    setBusy(true);
    setError(null);
    try {
      const next = await task();
      onSaved(next, wroteNow, !close);
      if (close) onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const changed = text.trim() !== data.instructions;
  return (
    <MuseSheet
      open={open}
      onClose={onClose}
      title="动态版块说明"
      footer={
        <div className="flex gap-2 pb-1">
          <button type="button" onClick={onClose} className="c-pressable min-h-12 flex-1 rounded-full text-[16px]" style={{ background: "var(--c-fill)" }}>
            取消
          </button>
          <button
            type="button"
            disabled={!changed || busy || !text.trim()}
            onClick={() => void run(() => changeFeed(client, "update", { changes: { instructions: text.trim() } }), { close: true })}
            className="c-primary min-h-12 flex-1 rounded-full text-[16px] font-semibold disabled:opacity-40"
          >
            保存
          </button>
        </div>
      }
    >
      <p className="c-muted text-[14px] leading-relaxed">你的动态版块由以下指示驱动。你对此提示做出的任何编辑都将应用于今后的动态版块帖子。</p>
      <textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        rows={5}
        maxLength={500}
        aria-label="动态版块说明"
        className="c-card mt-3 w-full resize-none rounded-2xl p-3.5 text-[16px] leading-relaxed outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)]"
      />
      <div className="c-card mt-3 flex flex-col overflow-hidden rounded-2xl">
        <label className="flex min-h-12 items-center gap-3 px-3.5">
          <span className="flex-1 text-[15px]">每天自动更新</span>
          <input
            type="time"
            value={data.time}
            disabled={busy || !data.daily}
            onChange={(event) =>
              event.target.value &&
              void run(() => changeFeed(client, "update", { changes: { time: event.target.value } }), { close: false })
            }
            className="c-muted bg-transparent text-[15px] outline-none disabled:opacity-40"
            aria-label="更新时间"
          />
          <Switch
            checked={data.daily}
            label="每天自动更新"
            disabled={busy}
            onChange={(daily) => void run(() => changeFeed(client, "update", { changes: { daily } }), { close: false })}
          />
        </label>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => changeFeed(client, "write_now"), { wroteNow: true, close: true })}
          className="c-pressable c-divider flex min-h-12 items-center gap-3 border-t px-3.5 text-left text-[15px] disabled:opacity-50"
          style={{ color: "var(--c-primary)" }}
        >
          <PenLine className="h-4 w-4" /> 现在就写一期
        </button>
      </div>
      {error && (
        <p className="c-danger mt-2 text-[13px]" role="alert">
          {error}
        </p>
      )}
    </MuseSheet>
  );
}

/** The 动态 tab: the steering sentence, search/filter pills, then posts grouped by day. */
export function FeedScreen({
  data,
  writing,
  loadError,
  onRetryLoad,
  onEditInstructions,
  onWriteNow,
  onDiscuss,
  onDiscussInSideChat,
  onChange,
}: {
  data: FeedPayload | null;
  /** A run was asked for and has not delivered yet. */
  writing: boolean;
  /** Set when initial feed fetch failed so user sees a retryable error instead of a blank screen. */
  loadError?: string | null;
  onRetryLoad?: () => void;
  onEditInstructions: () => void;
  onWriteNow: () => void;
  onDiscuss: (post: FeedPost) => void;
  onDiscussInSideChat?: (post: FeedPost) => void;
  onChange: (data: FeedPayload) => void;
}) {
  const { client } = useClient();
  const [info, setInfo] = useState<FeedPost | null>(null);
  const [actionError, setActionError] = useState<{ message: string; retry: () => void } | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<string>("all");
  // Per-post sequence counters prevent stale in-flight like responses from clobbering newer toggles.
  const likeSeqRef = useRef<Record<string, number>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const liked = (id: string) => pending[id] ?? (data?.liked ?? []).includes(id);
  const toggleLike = (id: string, desired?: boolean) => {
    const on = desired ?? !liked(id);
    const seq = (likeSeqRef.current[id] ?? 0) + 1;
    likeSeqRef.current[id] = seq;
    setActionError(null);
    setPending((current) => ({ ...current, [id]: on }));
    changeFeed(client, "like", { id, on })
      .then((next) => {
        if (likeSeqRef.current[id] !== seq) return;
        onChange(next);
      })
      .catch((e: unknown) => {
        if (likeSeqRef.current[id] !== seq) return;
        setActionError({
          message: e instanceof Error ? e.message : "操作没保存成功，请稍后再试",
          retry: () => toggleLike(id, on),
        });
      })
      .finally(() => {
        if (likeSeqRef.current[id] !== seq) return;
        setPending((current) => {
          const rest = { ...current };
          delete rest[id];
          return rest;
        });
      });
  };
  const removePost = (id: string) => {
    setActionError(null);
    void changeFeed(client, "delete", { id })
      .then(onChange)
      .catch((e: unknown) =>
        setActionError({
          message: e instanceof Error ? e.message : "删除失败，请稍后再试",
          retry: () => removePost(id),
        }),
      );
  };

  const posts = useMemo(() => data?.posts ?? [], [data?.posts]);
  const areas = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of posts) {
      if (p.area && !seen.has(p.area)) {
        seen.add(p.area);
        out.push(p.area);
      }
    }
    return out;
  }, [posts]);

  const likedCount = useMemo(
    () => posts.filter((p) => (pending[p.id] ?? (data?.liked ?? []).includes(p.id))).length,
    [data?.liked, pending, posts],
  );

  const filteredPosts = useMemo(() => {
    const lowered = query.trim().toLowerCase();
    return posts.filter((post) => {
      const isLiked = pending[post.id] ?? (data?.liked ?? []).includes(post.id);
      if (filter === "liked" && !isLiked) return false;
      if (filter !== "all" && filter !== "liked" && post.area !== filter) return false;
      if (!lowered) return true;
      const areaKey = String(post.area ?? "");
      return (
        String(post.title ?? "").toLowerCase().includes(lowered) ||
        String(post.body ?? "").toLowerCase().includes(lowered) ||
        String(AREA_LABEL[areaKey] ?? post.area ?? "").toLowerCase().includes(lowered)
      );
    });
  }, [data?.liked, filter, pending, posts, query]);

  const groupedByDay = useMemo(() => {
    const now = new Date();
    const groups: Array<{ key: string; label: string; items: FeedPost[] }> = [];
    for (const post of filteredPosts) {
      const group = feedDayGroup(post.ts, now);
      const last = groups[groups.length - 1];
      if (last && last.key === group.key) {
        last.items.push(post);
      } else {
        groups.push({ key: group.key, label: group.label, items: [post] });
      }
    }
    return groups;
  }, [filteredPosts]);

  return (
    <div className="pb-4">
      <div className="px-5 pb-2">
        <h2 className="text-[32px] font-bold leading-tight">动态</h2>
        <button
          type="button"
          onClick={onEditInstructions}
          data-testid="feed-instructions-card"
          className="c-glass-panel c-pressable mt-3 flex w-full items-center gap-3 rounded-[20px] px-3.5 py-3 text-left"
        >
          <span
            aria-hidden="true"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-[12px]"
            style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
          >
            <Sparkles className="h-[18px] w-[18px]" />
          </span>
          <span className="min-w-0 flex-1">
            <span aria-hidden="true" className="c-muted block text-[11.5px] font-semibold tracking-wide">
              关注方向
            </span>
            <span className="block truncate text-[15px] leading-snug">{data?.instructions ?? "…"}</span>
          </span>
          <span
            aria-hidden="true"
            className="c-muted inline-flex shrink-0 items-center gap-1 rounded-full border border-om-border px-2.5 py-1 text-[12px] font-medium"
          >
            <PenLine className="h-3.5 w-3.5" />
            编辑
          </span>
        </button>
      </div>

      {posts.length > 0 && (
        <div className="flex flex-col gap-2 px-5 pb-2 pt-1">
          <div className="relative flex items-center">
            <Search className="c-muted pointer-events-none absolute left-3.5 z-10 h-4 w-4" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="搜索动态"
              placeholder="搜索动态标题、正文或话题…"
              className="c-card min-h-10 w-full rounded-full pl-9 pr-9 text-[16px] outline-none placeholder:opacity-60 focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)] sm:text-[14px]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="清空动态搜索"
                className="c-muted absolute right-1.5 grid h-7 w-7 place-items-center rounded-full"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5" role="group" aria-label="筛选动态">
            <button
              type="button"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
              className={`shrink-0 rounded-full px-3 py-1.5 text-[13px] font-medium transition-colors ${filter === "all" ? "c-primary" : "c-pressable c-muted"}`}
              style={filter === "all" ? undefined : { background: "var(--c-fill)" }}
            >
              全部
            </button>
            <button
              type="button"
              aria-pressed={filter === "liked"}
              onClick={() => setFilter("liked")}
              className={`shrink-0 rounded-full px-3 py-1.5 text-[13px] font-medium transition-colors ${filter === "liked" ? "c-primary" : "c-pressable c-muted"}`}
              style={filter === "liked" ? undefined : { background: "var(--c-fill)" }}
            >
              已喜欢{likedCount > 0 ? ` (${likedCount})` : ""}
            </button>
            {areas.map((area) => {
              const active = filter === area;
              return (
                <button
                  key={area}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(area)}
                  className={`shrink-0 rounded-full px-3 py-1.5 text-[13px] font-medium transition-colors ${active ? "c-primary" : "c-pressable c-muted"}`}
                  style={active ? undefined : { background: "var(--c-fill)" }}
                >
                  {AREA_EMOJI[area] ?? "📝"} {AREA_LABEL[area] ?? area}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {loadError && !data && (
        <div className="c-card mx-5 mt-3 flex flex-col items-center rounded-3xl px-6 py-7 text-center" role="alert">
          <AlertCircle className="c-danger h-7 w-7" aria-hidden="true" />
          <p className="mt-2.5 text-[15.5px] font-semibold">动态没加载出来</p>
          <p className="c-muted mt-1 max-w-xs text-[13.5px] leading-relaxed">{loadError}</p>
          {onRetryLoad && (
            <button
              type="button"
              onClick={onRetryLoad}
              className="c-primary mt-4 min-h-10 rounded-full px-5 text-[14px] font-semibold"
            >
              重试
            </button>
          )}
        </div>
      )}

      {actionError && (
        <div className="c-card mx-4 my-2 flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
          <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[13.5px]">{actionError.message}</span>
          <button
            type="button"
            onClick={actionError.retry}
            className="c-pressable shrink-0 rounded-full px-3 py-1 text-[13px] font-semibold"
            style={{ background: "var(--c-fill)" }}
          >
            重试
          </button>
        </div>
      )}

      {writing && (
        <div className="c-card mx-4 my-2 flex items-center gap-3 rounded-2xl px-4 py-3" role="status">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" style={{ color: "var(--c-primary)" }} aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-medium">正在写新一期动态…</p>
            <p className="c-muted text-[12px]">根据你的兴趣与最近聊过的话题整理中</p>
          </div>
        </div>
      )}

      {data && posts.length === 0 && !writing ? (
        <div className="flex flex-col items-center px-8 pt-10 text-center">
          <span aria-hidden="true">
            <EmojiIcon emoji="🗞️" size={72} />
          </span>
          <p className="mt-3 text-[16px] font-semibold">还没有动态</p>
          <p className="c-muted mt-1 max-w-xs text-[14px] leading-relaxed">
            {data.daily ? `每天 ${data.time} 自动更新，也可以现在先写一期看看` : "自动更新已关闭，随时可以手动让它写一期"}
          </p>
          <button type="button" onClick={onWriteNow} className="c-primary mt-4 min-h-11 rounded-full px-6 text-[15px] font-semibold">
            现在就写一期
          </button>
        </div>
      ) : posts.length > 0 && filteredPosts.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-8 pt-10 text-center">
          <p className="text-[15.5px] font-semibold">没有符合条件的动态</p>
          <p className="c-muted text-[13.5px]">试试清空搜索关键词或切回「全部」</p>
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setFilter("all");
            }}
            className="c-pressable mt-2 min-h-9 rounded-full px-4 text-[13.5px] font-medium"
            style={{ background: "var(--c-fill)" }}
          >
            重置筛选
          </button>
        </div>
      ) : (
        <div className="flex flex-col">
          {groupedByDay.map((group) => (
            <section key={group.key}>
              <h3
                data-testid="feed-day-heading"
                className="c-muted flex items-center gap-1.5 px-5 pb-2 pt-4 text-[12.5px] font-semibold tracking-wide"
              >
                {group.label}
              </h3>
              <ul className="flex flex-col gap-3 px-4">
                {group.items.map((post) => (
                  <li key={post.id}>
                    <PostCard
                      post={post}
                      liked={liked(post.id)}
                      onLike={() => toggleLike(post.id)}
                      onDiscuss={() => onDiscuss(post)}
                      onDiscussInSideChat={onDiscussInSideChat ? () => onDiscussInSideChat(post) : undefined}
                      onInfo={() => setInfo(post)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <MuseSheet open={info !== null} onClose={() => setInfo(null)} title={info?.title}>
        {info && (
          <div className="flex flex-col gap-3 pb-2 text-[15px]">
            <div className="flex justify-between gap-4">
              <span className="c-muted">话题</span>
              <span className="flex items-center gap-1.5">
                <EmojiIcon emoji={AREA_EMOJI[String(info.area ?? "")] ?? "📝"} size={22} /> {AREA_LABEL[String(info.area ?? "")] ?? "其他"}
              </span>
            </div>
            <div className="flex justify-between gap-4">
              <span className="c-muted">写于</span>
              <span>
                {(() => {
                  const ms = normalizeTimestampMs(info.ts);
                  return ms !== null ? new Date(ms).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" }) : "近期";
                })()}
              </span>
            </div>
            <p className="c-muted text-[13px] leading-relaxed">按你们聊过的事和你的目标挑话题。想换方向，改顶部那句说明。</p>
            <button
              type="button"
              onClick={() => {
                const id = info.id;
                setInfo(null);
                removePost(id);
              }}
              className="c-danger c-pressable min-h-11 rounded-full text-[15px]"
              style={{ background: "var(--c-fill)" }}
            >
              不想看这条，删掉
            </button>
          </div>
        )}
      </MuseSheet>
    </div>
  );
}
