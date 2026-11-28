import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Pencil,
  Search,
  Star,
  StarOff,
  X,
} from "lucide-react";

import { copyTextToClipboard } from "@/lib/clipboard";
import { useClient } from "@/providers/ClientProvider";

import {
  fetchBookmarks,
  removeBookmark,
  updateBookmark,
  type MessageBookmark,
} from "./companion-api";
import { MuseSheet } from "./muse/Sheet";
import { dayLabel } from "./presentation";

const SEARCH_DEBOUNCE_MS = 200;

export interface BookmarksSheetProps {
  open: boolean;
  onClose: () => void;
  /** Jump to the source conversation and highlight the bookmarked turn. */
  onJumpToBookmark?: (bookmark: MessageBookmark) => void;
  /** Notify parent components when bookmarks change so message badges stay synced. */
  onBookmarksChanged?: () => void;
}

/**
 * Lazy-loaded cross-session starred messages drawer/sheet.
 * Supports live search, editable personal notes, snapshot copying, un-starring,
 * and cross-session jump back to the original turn (with graceful deleted-chat fallback).
 */
export function BookmarksSheet({
  open,
  onClose,
  onJumpToBookmark,
  onBookmarksChanged,
}: BookmarksSheetProps) {
  const { client, token } = useClient();
  const [bookmarks, setBookmarks] = useState<MessageBookmark[]>([]);
  const [loading, setLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [deletedNoticeId, setDeletedNoticeId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const runFetch = useCallback(
    (q: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const trimmed = q.trim();
      if (trimmed) setSearching(true);
      else setLoading((prev) => prev || bookmarks.length === 0);

      fetchBookmarks(token, { query: trimmed || undefined, limit: 100, signal: controller.signal })
        .then((payload) => {
          if (controller.signal.aborted) return;
          setBookmarks(payload.bookmarks ?? []);
          setError(null);
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (controller.signal.aborted) return;
          setLoading(false);
          setSearching(false);
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [token],
  );

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      setQuery("");
      setEditingId(null);
      setNoteDraft("");
      setActionError(null);
      setDeletedNoticeId(null);
      return;
    }
    const delay = query.trim() ? SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => runFetch(query), delay);
    return () => window.clearTimeout(timer);
  }, [open, query, runFetch]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = (item: MessageBookmark) => {
    void copyTextToClipboard(item.text).then((ok) => {
      if (!ok) return;
      setCopiedId(item.id);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId((curr) => (curr === item.id ? null : curr));
        copyTimerRef.current = null;
      }, 1_600);
    });
  };

  const startEditNote = (item: MessageBookmark) => {
    setEditingId(item.id);
    setNoteDraft(item.note || "");
    setActionError(null);
  };

  const saveNote = async (item: MessageBookmark) => {
    if (savingNoteId) return;
    setSavingNoteId(item.id);
    setActionError(null);
    try {
      const nextNote = noteDraft.trim();
      const res = await updateBookmark(client, item.id, { note: nextNote });
      if (Array.isArray(res.bookmarks) && !query.trim()) {
        setBookmarks(res.bookmarks);
      } else {
        setBookmarks((prev) =>
          prev.map((row) => (row.id === item.id ? { ...row, note: nextNote, updated_at_ms: Date.now() } : row)),
        );
      }
      setEditingId(null);
      onBookmarksChanged?.();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNoteId(null);
    }
  };

  const handleRemove = async (item: MessageBookmark) => {
    if (removingId) return;
    setRemovingId(item.id);
    setActionError(null);
    try {
      const res = await removeBookmark(client, { id: item.id });
      if (Array.isArray(res.bookmarks) && !query.trim()) {
        setBookmarks(res.bookmarks);
      } else {
        setBookmarks((prev) => prev.filter((row) => row.id !== item.id));
      }
      if (editingId === item.id) setEditingId(null);
      onBookmarksChanged?.();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setRemovingId(null);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleJump = (item: MessageBookmark) => {
    if (!item.chat_exists) {
      setDeletedNoticeId(item.id);
      setExpandedIds((prev) => new Set(prev).add(item.id));
      return;
    }
    onJumpToBookmark?.(item);
    onClose();
  };

  const trimmedQuery = query.trim();

  return (
    <MuseSheet open={open} onClose={onClose} title="我的收藏">
      <div className="flex flex-col gap-3 pb-3" data-testid="bookmarks-sheet">
        {/* Live search */}
        <div className="relative flex items-center">
          <Search className="c-muted pointer-events-none absolute left-3.5 h-4 w-4" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索收藏消息"
            placeholder="搜索收藏正文、备注或对话标题…"
            className="c-card min-h-10 w-full rounded-full pl-10 pr-10 text-[14px] outline-none placeholder:opacity-60 focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)]"
          />
          {searching ? (
            <Loader2
              className="c-muted pointer-events-none absolute right-3.5 h-4 w-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
          ) : query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清空收藏搜索"
              className="c-muted absolute right-1.5 grid h-7 w-7 place-items-center rounded-full"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {actionError && (
          <div className="c-card flex items-center gap-2 rounded-2xl px-3.5 py-2.5 text-[12.5px] c-danger" role="alert">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="c-muted shrink-0 text-[12px]"
            >
              关闭
            </button>
          </div>
        )}

        {error ? (
          <div className="c-card flex items-center gap-3 rounded-2xl px-4 py-3.5" role="alert">
            <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="c-danger min-w-0 flex-1 text-[13px]">读取收藏失败：{error}</span>
            <button
              type="button"
              onClick={() => runFetch(query)}
              className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12.5px] font-semibold"
              style={{ background: "var(--c-fill)" }}
            >
              重试
            </button>
          </div>
        ) : loading && bookmarks.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13.5px] c-muted" role="status">
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            正在读取收藏…
          </div>
        ) : bookmarks.length === 0 ? (
          <div className="c-card flex flex-col items-center gap-1.5 rounded-2xl px-5 py-9 text-center">
            <Star className="c-muted h-7 w-7 opacity-60" aria-hidden="true" />
            <p className="text-[15px] font-medium">
              {trimmedQuery ? `没有找到与「${trimmedQuery}」相关的收藏` : "还没有收藏的消息"}
            </p>
            <p className="c-muted max-w-xs text-[13px] leading-relaxed">
              {trimmedQuery
                ? "试试换个关键词，或清空搜索查看全部收藏。"
                : "悬停或长按任意聊天消息，点星标即可跨会话沉淀重要回答与方案。"}
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-2.5" aria-label="收藏消息列表">
            {bookmarks.map((item) => {
              const isUser = item.role === "user";
              const isEditing = editingId === item.id;
              const isExpanded = expandedIds.has(item.id);
              const isLong = item.text.length > 180 || item.text.split("\n").length > 4;
              const isCopied = copiedId === item.id;
              const isRemoving = removingId === item.id;
              const when = dayLabel(item.message_at_ms || item.created_at_ms);

              return (
                <li
                  key={item.id}
                  data-testid="bookmark-card"
                  className="c-card flex flex-col gap-2 rounded-2xl p-3.5"
                >
                  {/* Meta row */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                    <span
                      className="rounded-full px-2 py-0.5 text-[11px] font-semibold"
                      style={
                        isUser
                          ? { background: "var(--c-accent-soft)", color: "var(--c-primary)" }
                          : { background: "var(--c-fill)", color: "var(--c-text)" }
                      }
                    >
                      {isUser ? "我" : item.speaker || "伙伴"}
                    </span>
                    <span
                      className="c-muted max-w-[160px] truncate rounded-full px-2 py-0.5 text-[11px]"
                      style={{ background: "var(--c-fill)" }}
                    >
                      {item.chat_title || "主要聊天"}
                    </span>
                    {!item.chat_exists && (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        原会话已删除
                      </span>
                    )}
                    <span className="c-muted ml-auto shrink-0 tabular-nums">{when}</span>
                  </div>

                  {/* Message snapshot */}
                  <p
                    className={`whitespace-pre-wrap break-words text-[13.5px] leading-relaxed ${
                      isLong && !isExpanded ? "line-clamp-4" : ""
                    }`}
                  >
                    {item.text}
                  </p>

                  {isLong && (
                    <div>
                      <button
                        type="button"
                        onClick={() => toggleExpand(item.id)}
                        className="c-muted inline-flex items-center gap-1 text-[12px] font-medium hover:underline"
                      >
                        {isExpanded ? (
                          <>
                            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                            收起快照
                          </>
                        ) : (
                          <>
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                            展开完整快照
                          </>
                        )}
                      </button>
                    </div>
                  )}

                  {/* Deleted source chat friendly notice */}
                  {deletedNoticeId === item.id && !item.chat_exists && (
                    <div
                      role="status"
                      className="flex items-center gap-1.5 rounded-xl bg-amber-500/12 px-2.5 py-1.5 text-[12px] text-amber-800 dark:text-amber-200"
                    >
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>原会话已删除，无法跳转；你仍可完整阅读或复制上方消息快照。</span>
                    </div>
                  )}

                  {/* Editable note */}
                  {isEditing ? (
                    <div className="flex flex-col gap-2 rounded-xl p-2.5" style={{ background: "var(--c-fill)" }}>
                      <input
                        type="text"
                        value={noteDraft}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void saveNote(item);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setEditingId(null);
                          }
                        }}
                        maxLength={240}
                        aria-label="编辑收藏备注"
                        placeholder="写一条备注，方便以后查找…"
                        autoFocus
                        className="min-h-9 w-full rounded-xl bg-transparent px-2 text-[13px] outline-none ring-1 ring-[var(--c-border)] focus:ring-2 focus:ring-[var(--c-primary)]"
                      />
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={savingNoteId === item.id}
                          onClick={() => setEditingId(null)}
                          className="c-pressable rounded-full px-3 py-1 text-[12px]"
                          style={{ background: "var(--c-surface)" }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={savingNoteId === item.id}
                          onClick={() => void saveNote(item)}
                          className="c-primary rounded-full px-3.5 py-1 text-[12px] font-semibold disabled:opacity-50"
                        >
                          {savingNoteId === item.id ? "保存中…" : "保存备注"}
                        </button>
                      </div>
                    </div>
                  ) : item.note ? (
                    <div
                      className="rounded-xl px-2.5 py-1.5 text-[12.5px] leading-snug"
                      style={{ background: "var(--c-fill)" }}
                    >
                      <span className="c-muted font-medium">备注：</span>
                      <span>{item.note}</span>
                    </div>
                  ) : null}

                  {/* Action bar */}
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => handleJump(item)}
                      className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold"
                      style={
                        item.chat_exists
                          ? { background: "var(--c-accent-soft)", color: "var(--c-primary)" }
                          : { background: "var(--c-fill)", color: "var(--c-text-muted)" }
                      }
                    >
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                      {item.chat_exists ? "跳转原对话" : "原会话已删"}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleCopy(item)}
                      className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
                      style={{ background: "var(--c-fill)" }}
                    >
                      {isCopied ? (
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {isCopied ? "已复制" : "复制正文"}
                    </button>

                    <button
                      type="button"
                      onClick={() => startEditNote(item)}
                      className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium"
                      style={{ background: "var(--c-fill)" }}
                    >
                      <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      {item.note ? "编辑备注" : "添加备注"}
                    </button>

                    <button
                      type="button"
                      disabled={isRemoving}
                      onClick={() => void handleRemove(item)}
                      className="c-pressable c-muted ml-auto inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-[12px] font-medium hover:c-danger disabled:opacity-50"
                      aria-label={`取消收藏「${item.text.slice(0, 16)}」`}
                    >
                      <StarOff className="h-3.5 w-3.5" aria-hidden="true" />
                      {isRemoving ? "移除中…" : "取消收藏"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </MuseSheet>
  );
}
