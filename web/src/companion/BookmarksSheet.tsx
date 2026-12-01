import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Hash,
  Loader2,
  Pencil,
  Plus,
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
const MAX_TAGS_PER_BOOKMARK = 12;
const MAX_TAG_LENGTH = 32;

function normalizeTagToken(raw: string): string {
  return raw.replace(/^#+/, "").replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LENGTH);
}

function appendTags(existing: string[], rawInput: string): string[] {
  const parts = rawInput
    .split(/[,，\n]+/)
    .map(normalizeTagToken)
    .filter(Boolean);
  if (parts.length === 0) return existing;
  const next = [...existing];
  const seen = new Set(next.map((t) => t.toLowerCase()));
  for (const part of parts) {
    if (next.length >= MAX_TAGS_PER_BOOKMARK) break;
    const key = part.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      next.push(part);
    }
  }
  return next;
}

function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((val, idx) => val === b[idx]);
}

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
 * Supports live search, #tag filtering & editing, editable personal notes, snapshot copying, un-starring,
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
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [selectedTag, setSelectedTag] = useState("");
  const [loading, setLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(new Set());
  const [deletedNoticeId, setDeletedNoticeId] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const runFetch = useCallback(
    (q: string, tag: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const trimmed = q.trim();
      if (trimmed || tag) setSearching(true);
      else setLoading((prev) => prev || bookmarks.length === 0);

      fetchBookmarks(token, {
        query: trimmed || undefined,
        tag: tag || undefined,
        limit: 100,
        signal: controller.signal,
      })
        .then((payload) => {
          if (controller.signal.aborted) return;
          const rows = payload.bookmarks ?? [];
          setBookmarks(rows);
          if (Array.isArray(payload.tags)) {
            setAvailableTags(payload.tags);
          } else if (!tag && !trimmed) {
            const derived = Array.from(new Set(rows.flatMap((row) => row.tags ?? []))).sort();
            setAvailableTags(derived);
          }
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
      setSelectedTag("");
      setEditingId(null);
      setNoteDraft("");
      setTagsDraft([]);
      setTagInput("");
      setActionError(null);
      setDeletedNoticeId(null);
      return;
    }
    const delay = query.trim() ? SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => runFetch(query, selectedTag), delay);
    return () => window.clearTimeout(timer);
  }, [open, query, selectedTag, runFetch]);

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
    setTagsDraft(Array.isArray(item.tags) ? [...item.tags] : []);
    setTagInput("");
    setActionError(null);
  };

  const commitTagInput = () => {
    if (!tagInput.trim()) return;
    setTagsDraft((prev) => appendTags(prev, tagInput));
    setTagInput("");
  };

  const removeDraftTag = (tagToRemove: string) => {
    setTagsDraft((prev) => prev.filter((t) => t !== tagToRemove));
  };

  const saveNote = async (item: MessageBookmark) => {
    if (savingNoteId) return;
    setSavingNoteId(item.id);
    setActionError(null);
    try {
      const nextNote = noteDraft.trim();
      const finalTags = tagInput.trim() ? appendTags(tagsDraft, tagInput) : tagsDraft;
      const originalTags = Array.isArray(item.tags) ? item.tags : [];
      const tagsChanged = !sameTags(finalTags, originalTags);
      const changes: { note?: string; tags?: string[] } = { note: nextNote };
      if (tagsChanged) changes.tags = finalTags;

      const res = await updateBookmark(client, item.id, changes);
      if (Array.isArray(res.tags)) {
        setAvailableTags(res.tags);
      } else if (tagsChanged) {
        setAvailableTags((prev) => Array.from(new Set([...prev, ...finalTags])).sort());
      }
      if (Array.isArray(res.bookmarks) && !query.trim() && !selectedTag) {
        setBookmarks(res.bookmarks);
      } else {
        setBookmarks((prev) =>
          prev
            .map((row) =>
              row.id === item.id
                ? {
                    ...row,
                    note: nextNote,
                    tags: tagsChanged ? finalTags : row.tags,
                    updated_at_ms: Date.now(),
                  }
                : row,
            )
            .filter((row) => !selectedTag || (row.tags ?? []).includes(selectedTag)),
        );
      }
      setEditingId(null);
      setTagInput("");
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
      if (Array.isArray(res.tags)) {
        setAvailableTags(res.tags);
      }
      if (Array.isArray(res.bookmarks) && !query.trim() && !selectedTag) {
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
  const visibleTags = selectedTag && !availableTags.includes(selectedTag)
    ? [selectedTag, ...availableTags]
    : availableTags;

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
            placeholder="搜索收藏正文、备注、标签或对话标题…"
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

        {/* #tags filter pills */}
        {visibleTags.length > 0 && (
          <div
            data-testid="bookmark-tag-filter"
            role="tablist"
            aria-label="按标签筛选收藏"
            className="flex items-center gap-1.5 overflow-x-auto pb-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={selectedTag === ""}
              onClick={() => setSelectedTag("")}
              className="c-pressable min-h-8 shrink-0 rounded-full px-3 text-[12px] font-medium"
              style={
                selectedTag === ""
                  ? { background: "var(--c-text)", color: "var(--c-bg)" }
                  : { background: "var(--c-fill)", color: "var(--c-text)" }
              }
            >
              全部
            </button>
            {visibleTags.map((tag) => {
              const active = selectedTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSelectedTag(active ? "" : tag)}
                  className="c-pressable inline-flex min-h-8 shrink-0 items-center gap-0.5 rounded-full px-3 text-[12px] font-medium"
                  style={
                    active
                      ? { background: "var(--c-primary)", color: "#fff" }
                      : { background: "var(--c-accent-soft)", color: "var(--c-primary)" }
                  }
                >
                  <Hash className="h-3 w-3 opacity-80" aria-hidden="true" />
                  {tag}
                </button>
              );
            })}
          </div>
        )}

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
              onClick={() => runFetch(query, selectedTag)}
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
              {selectedTag
                ? `标签 #${selectedTag} 下暂无收藏`
                : trimmedQuery
                  ? `没有找到与「${trimmedQuery}」相关的收藏`
                  : "还没有收藏的消息"}
            </p>
            <p className="c-muted max-w-xs text-[13px] leading-relaxed">
              {selectedTag || trimmedQuery
                ? "试试切换标签或清空搜索条件查看全部收藏。"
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
              const itemTags = Array.isArray(item.tags) ? item.tags : [];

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

                  {/* Read-only #tags badges */}
                  {!isEditing && itemTags.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5" aria-label="收藏标签">
                      {itemTags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => setSelectedTag(selectedTag === tag ? "" : tag)}
                          className="c-pressable inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11.5px] font-medium"
                          style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                        >
                          #{tag}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Editable note & tags */}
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

                      <div data-testid="bookmark-tags-editor" className="flex flex-col gap-1.5">
                        {tagsDraft.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {tagsDraft.map((tag) => (
                              <span
                                key={tag}
                                className="inline-flex items-center gap-1 rounded-full py-0.5 pl-2 pr-1 text-[11.5px] font-medium"
                                style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                              >
                                #{tag}
                                <button
                                  type="button"
                                  aria-label={`删除标签 ${tag}`}
                                  onClick={() => removeDraftTag(tag)}
                                  className="grid h-4 w-4 place-items-center rounded-full hover:bg-black/10"
                                >
                                  <X className="h-3 w-3" aria-hidden="true" />
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={tagInput}
                            onChange={(e) => setTagInput(e.target.value)}
                            onKeyDown={(e) => {
                              if ((e.key === "Enter" || e.key === "," || e.key === "，") && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                commitTagInput();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingId(null);
                              }
                            }}
                            disabled={tagsDraft.length >= MAX_TAGS_PER_BOOKMARK}
                            maxLength={64}
                            aria-label="添加收藏标签"
                            placeholder={
                              tagsDraft.length >= MAX_TAGS_PER_BOOKMARK
                                ? `最多 ${MAX_TAGS_PER_BOOKMARK} 个标签`
                                : "添加标签（如 架构、灵感），回车添加…"
                            }
                            className="min-h-8 min-w-0 flex-1 rounded-xl bg-transparent px-2 text-[12.5px] outline-none ring-1 ring-[var(--c-border)] focus:ring-2 focus:ring-[var(--c-primary)] disabled:opacity-50"
                          />
                          <button
                            type="button"
                            disabled={!tagInput.trim() || tagsDraft.length >= MAX_TAGS_PER_BOOKMARK}
                            onClick={commitTagInput}
                            aria-label="添加标签"
                            className="c-pressable inline-flex min-h-8 shrink-0 items-center gap-0.5 rounded-full px-2.5 text-[12px] font-medium disabled:opacity-45"
                            style={{ background: "var(--c-surface)" }}
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                            添加
                          </button>
                        </div>
                      </div>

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
