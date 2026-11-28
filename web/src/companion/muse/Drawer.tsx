/*
 * The sidebar, as Muse's: the companion's name; 选项卡 (the five tabs, long-press to reorder);
 * 旁聊 (side chats on a topic of their own, kept apart from the main chat); and at the bottom
 * settings, search and a new side chat.
 */
import { Archive, ArchiveRestore, ChevronDown, Clock, Download, Loader2, MoreHorizontal, Pin, Search, Settings, SquarePen, Star, Trash2, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import type { ChatSummary } from "@/lib/types";

import type { ChatSearchHit } from "../companion-api";
import { useDraftChatIds } from "../draftStore";
import { useBackKey } from "../Screen";

import { useSheetDrag } from "../sheetDrag";

import { TABS, type MuseTab } from "./Shell";

const HOLD_MS = 450;
const ROW_PX = 56;

/** Tab rows: a tap opens one; holding one picks it up, dragging moves it, letting go puts it there. */
function TabList({
  order,
  current,
  onTab,
  onReorder,
}: {
  order: MuseTab[];
  current: MuseTab | null;
  onTab: (tab: MuseTab) => void;
  onReorder: (order: MuseTab[]) => void;
}) {
  const [drag, setDrag] = useState<{ id: MuseTab; from: number; to: number; startY: number } | null>(null);
  const press = useRef<{ id: MuseTab; y: number; timer: number; held: boolean } | null>(null);

  const shown = (() => {
    if (!drag) return order;
    const next = order.filter((id) => id !== drag.id);
    next.splice(drag.to, 0, drag.id);
    return next;
  })();

  const down = (event: ReactPointerEvent<HTMLButtonElement>, id: MuseTab) => {
    const target = event.currentTarget;
    const pointer = event.pointerId;
    const y = event.clientY;
    press.current = {
      id,
      y,
      held: false,
      timer: window.setTimeout(() => {
        if (!press.current) return;
        press.current.held = true;
        target.setPointerCapture(pointer);
        navigator.vibrate?.(10);
        const from = order.indexOf(id);
        setDrag({ id, from, to: from, startY: y });
      }, HOLD_MS),
    };
  };
  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const held = press.current;
    if (!held) return;
    if (!held.held) {
      // Moving before the hold is a scroll, not a pick-up.
      if (Math.abs(event.clientY - held.y) > 8) {
        window.clearTimeout(held.timer);
        press.current = null;
      }
      return;
    }
    setDrag((d) => d && { ...d, to: Math.max(0, Math.min(order.length - 1, d.from + Math.round((event.clientY - d.startY) / ROW_PX))) });
  };
  // A hold ends in a drop, and the click that follows it is not a tap.
  const dropped = useRef(false);
  const up = () => {
    const held = press.current;
    press.current = null;
    if (held) window.clearTimeout(held.timer);
    if (held?.held && drag) {
      dropped.current = true;
      onReorder(shown);
      setDrag(null);
    }
  };

  return (
    <ul className="flex flex-col gap-0.5" aria-label="选项卡">
      {shown.map((id) => {
        const meta = TABS.find((t) => t.id === id)!;
        const active = current === id;
        const lifted = drag?.id === id;
        return (
          <li key={id}>
            <button
              type="button"
              onPointerDown={(event) => down(event, id)}
              onPointerMove={move}
              onPointerUp={up}
              onClick={() => {
                if (dropped.current) dropped.current = false;
                else onTab(id);
              }}
              onPointerCancel={() => {
                if (press.current) window.clearTimeout(press.current.timer);
                press.current = null;
                setDrag(null);
              }}
              onContextMenu={(event) => event.preventDefault()}
              aria-current={active ? "page" : undefined}
              className="flex h-14 w-full select-none items-center gap-4 rounded-full px-4 text-left text-[18px] transition-[background,box-shadow,transform] duration-150"
              style={{
                background: active || lifted ? "var(--c-fill)" : undefined,
                boxShadow: lifted ? "var(--c-shadow)" : undefined,
                transform: lifted ? "scale(1.02)" : undefined,
                WebkitTouchCallout: "none",
                touchAction: drag ? "none" : "pan-y",
              }}
            >
              <span className="grid h-7 w-7 place-items-center">{meta.icon(false)}</span>
              {meta.label}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const REVEAL_PX = 84;

/**
 * A row in a list (a side chat, a helper). Tap opens it; hold opens its settings; swipe left slides
 * 删除 in from the right (as in Mail or WeChat), and a tap on the row puts it away.
 */
export function SwipeRow({
  children,
  className = "min-h-12 flex-col justify-center rounded-[22px] px-3 py-1.5",
  rounded = "rounded-[22px]",
  active = false,
  swiped,
  onSwipe,
  onOpen,
  onEdit,
  onDelete,
  quickActions,
}: {
  children: ReactNode;
  /** Layout of the row itself. */
  className?: string;
  /** Corners of the row and of 删除. */
  rounded?: string;
  active?: boolean;
  swiped: boolean;
  onSwipe: (open: boolean) => void;
  onOpen: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** Optional hover/focus sibling actions rendered beside 编辑. */
  quickActions?: ReactNode;
}) {
  const press = useRef<{ x: number; y: number; timer: number | null; dragging: boolean; done: boolean } | null>(null);
  const [drag, setDragState] = useState<number | null>(null);
  // The live distance, for the finger lifting before the last move has rendered (a quick swipe).
  const dragRef = useRef<number | null>(null);
  const setDrag = (value: number | null) => {
    dragRef.current = value;
    setDragState(value);
  };
  const offset = drag ?? (swiped ? -REVEAL_PX : 0);

  const end = () => {
    const p = press.current;
    if (p?.timer) window.clearTimeout(p.timer);
    if (p?.dragging) onSwipe((dragRef.current ?? 0) < -REVEAL_PX / 2);
    setDrag(null);
  };

  return (
    <li data-no-sheet-drag className={`group relative overflow-hidden ${rounded}`}>
      <button
        type="button"
        tabIndex={swiped ? 0 : -1}
        aria-hidden={!swiped}
        onClick={onDelete}
        className={`absolute inset-y-0 right-0 z-10 grid place-items-center ${rounded} text-[15px] font-semibold text-white`}
        style={{
          width: REVEAL_PX,
          background: "var(--c-danger-fill)",
          // Slides in from the right edge as the row is swiped; the row itself stays put.
          transform: `translateX(${REVEAL_PX + offset}px)`,
          transition: drag === null ? "transform 200ms ease-out" : undefined,
        }}
      >
        删除
      </button>
      <button
        type="button"
        onKeyDown={(event) => {
          if (event.key === "Delete") {
            event.preventDefault();
            onDelete();
          } else if (event.key === "F2" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            event.preventDefault();
            onEdit();
          } else if (event.key === "ArrowLeft" && !swiped) {
            event.preventDefault();
            onSwipe(true);
          } else if ((event.key === "ArrowRight" || event.key === "Escape") && swiped) {
            event.preventDefault();
            event.stopPropagation();
            onSwipe(false);
          }
        }}
        onPointerDown={(event) => {
          press.current = {
            x: event.clientX,
            y: event.clientY,
            dragging: false,
            done: false,
            timer: window.setTimeout(() => {
              if (!press.current) return;
              press.current.timer = null;
              press.current.done = true;
              navigator.vibrate?.(10);
              onEdit();
            }, HOLD_MS),
          };
        }}
        onPointerMove={(event) => {
          const p = press.current;
          if (!p || p.done) return;
          const dx = event.clientX - p.x;
          const dy = event.clientY - p.y;
          if (!p.dragging && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
            p.dragging = true;
            event.currentTarget.setPointerCapture?.(event.pointerId);
          }
          if (p.dragging || Math.abs(dy) > 8) {
            if (p.timer) window.clearTimeout(p.timer);
            p.timer = null;
          }
          if (p.dragging) setDrag(Math.max(-REVEAL_PX - 16, Math.min(0, (swiped ? -REVEAL_PX : 0) + dx)));
        }}
        onPointerUp={end}
        onPointerCancel={end}
        onClick={() => {
          const p = press.current;
          press.current = null;
          if (p?.dragging || p?.done) return; // a swipe or a hold, not a tap
          if (swiped) onSwipe(false);
          else onOpen();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onEdit();
        }}
        className={`relative flex w-full select-none text-left ${className}`}
        style={{
          background: active ? "var(--c-fill)" : undefined,
          paddingRight: swiped ? REVEAL_PX + 8 : undefined,
          touchAction: "pan-y",
          WebkitTouchCallout: "none",
        }}
      >
        {children}
      </button>
      {!swiped && (
        <div className="absolute right-2 top-1/2 z-10 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100">
          {quickActions}
          <button
            type="button"
            aria-label="编辑"
            onClick={(event) => {
              event.stopPropagation();
              onEdit();
            }}
            className="c-muted c-pressable grid h-8 w-8 place-items-center rounded-full"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}
    </li>
  );
}

export function MuseDrawer({
  open,
  onClose,
  name,
  current,
  activeChatId,
  order,
  onReorder,
  onTab,
  sideChats,
  onOpenChat,
  onNewChat,
  onOpenSettings,
  onOpenBookmarks,
  onEditChat,
  onDeleteChat,
  onPinChat,
  onArchiveChat,
  onPruneEmptyChats,
  search,
  onOpenHit,
  onExportCurrentChat,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  /** The tab showing (null while a side chat is open). */
  current: MuseTab | null;
  activeChatId: string | null;
  order: MuseTab[];
  onReorder: (order: MuseTab[]) => void;
  onTab: (tab: MuseTab) => void;
  sideChats: ChatSummary[];
  onOpenChat: (chatId: string) => void;
  onNewChat: () => void;
  onOpenSettings: () => void;
  /** Open the cross-session starred message bookmarks sheet. */
  onOpenBookmarks?: () => void;
  /** Long-pressed: its settings (name, delete). */
  onEditChat: (chat: ChatSummary) => void;
  /** Swiped left and 删除 tapped. */
  onDeleteChat: (chatId: string) => void;
  /** Toggle pin state for a side chat. */
  onPinChat?: (chatId: string, pinned: boolean) => void;
  /** Toggle archive state for a side chat. */
  onArchiveChat?: (chatId: string, archived: boolean) => void;
  /** Bulk-remove empty, unpinned side chats. */
  onPruneEmptyChats?: () => void;
  /** 查找聊天记录: messages in any chat that say the words (searched once typing pauses). */
  search?: (words: string) => Promise<ChatSearchHit[]>;
  onOpenHit?: (hit: ChatSearchHit) => void;
  /** Export the currently open conversation as Markdown. */
  onExportCurrentChat?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<{ words: string; hits: ChatSearchHit[] } | null>(null);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches());
  const [showArchived, setShowArchived] = useState(false);
  const draftChatIds = useDraftChatIds();

  const rememberSearch = useCallback((raw: string) => {
    const clean = tokenizeSearchQuery(raw).join(" ");
    if (!clean) return;
    setRecentSearches((prev) => {
      const lower = clean.toLowerCase();
      const next = [clean, ...prev.filter((item) => item.toLowerCase() !== lower)].slice(0, MAX_RECENT_SEARCHES);
      writeRecentSearches(next);
      return next;
    });
  }, []);

  const clearRecentSearches = useCallback(() => {
    setRecentSearches([]);
    writeRecentSearches([]);
  }, []);

  useEffect(() => {
    const words = query.trim();
    if (!words || !search) {
      setFound(null);
      setSearching(false);
      return;
    }
    let alive = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      search(words)
        .then((hits) => {
          if (alive) setFound({ words, hits });
        })
        .catch(() => {
          if (alive) setFound({ words, hits: [] });
        })
        .finally(() => {
          if (alive) setSearching(false);
        });
    }, 350);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, search]);
  // The one side chat swiped open to show 删除 (closes when the sidebar does).
  const [swiped, setSwiped] = useState<string | null>(null);
  // Swiped back to the left, it closes (a side chat's own swipe, to 删除, stays the row's).
  const drawer = useRef<HTMLElement>(null);
  useSheetDrag(drawer, onClose, open, "left");
  useEffect(() => {
    drawer.current?.toggleAttribute("inert", !open);
  }, [open]);
  useEffect(() => {
    if (!open) {
      setQuery("");
      setSwiped(null);
      setShowArchived(false);
    } else {
      setRecentSearches(readRecentSearches());
    }
  }, [open]);
  useBackKey(onClose, open);

  const tokens = tokenizeSearchQuery(query).map((t) => t.toLowerCase());
  const filteredChats =
    tokens.length > 0
      ? sideChats.filter((chat) => {
          const haystack = `${chat.title ?? ""} ${chat.preview}`.toLowerCase();
          return tokens.every((t) => haystack.includes(t));
        })
      : sideChats;
  const activeChats = useMemo(() => {
    const visible = filteredChats.filter((chat) => !chat.archived);
    return [...visible].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  }, [filteredChats]);
  const archivedChats = useMemo(
    () => filteredChats.filter((chat) => Boolean(chat.archived)),
    [filteredChats],
  );
  const emptyCount = useMemo(
    () =>
      sideChats.filter(
        (chat) => !chat.archived && !chat.pinned && (chat.empty ?? (!chat.preview.trim() && !(chat.title ?? "").trim())),
      ).length,
    [sideChats],
  );
  const label = (chat: ChatSummary) => chat.title || chat.preview.slice(0, 16) || "新的旁聊";

  return (
    <>
      <div
        className="fixed inset-0 z-40 transition-opacity duration-300"
        style={{ background: "var(--c-scrim)", opacity: open ? 1 : 0, pointerEvents: open ? "auto" : "none" }}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        ref={drawer}
        className="fixed inset-y-0 left-0 z-50 flex w-[82vw] max-w-[360px] flex-col transition-transform duration-300 ease-out"
        style={{ background: "var(--c-bg)", transform: open ? "translateX(0)" : "translateX(-102%)", paddingTop: "max(env(safe-area-inset-top), 16px)" }}
        aria-label="侧栏"
        aria-hidden={!open}
      >
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          <div className="flex items-center justify-between gap-2 px-3 pb-6 pt-8">
            <h1 className="min-w-0 truncate text-[32px] font-bold leading-tight">{name}</h1>
            {onExportCurrentChat && (
              <button
                type="button"
                aria-label="导出当前对话"
                onClick={() => {
                  onExportCurrentChat();
                  onClose();
                }}
                className="c-pressable flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[12.5px] font-medium"
                style={{ background: "var(--c-fill)" }}
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                导出
              </button>
            )}
          </div>
          <p className="c-muted px-3 text-[13px] font-medium">选项卡</p>
          <p className="c-muted px-3 pb-3 pt-1 text-[15px]">你可以长按来重新排序</p>
          <TabList
            order={order}
            current={activeChatId ? null : current}
            onTab={(tab) => {
              onTab(tab);
              onClose();
            }}
            onReorder={onReorder}
          />
          {onOpenBookmarks && (
            <button
              type="button"
              onClick={() => {
                onOpenBookmarks();
                onClose();
              }}
              className="c-pressable mt-1 flex h-12 w-full items-center gap-4 rounded-full px-4 text-left text-[16.5px] font-medium"
            >
              <span className="grid h-7 w-7 place-items-center" aria-hidden="true">
                <Star className="h-[22px] w-[22px]" strokeWidth={1.8} />
              </span>
              我的收藏
            </button>
          )}
          <div className="c-divider mx-3 my-4 border-t" />
          <div className="flex items-center justify-between gap-2 px-3 pb-2">
            <p className="c-muted text-[13px] font-medium">旁聊</p>
            {emptyCount > 0 && onPruneEmptyChats && (
              <button
                type="button"
                onClick={onPruneEmptyChats}
                className="c-muted c-pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                style={{ background: "var(--c-fill)" }}
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
                清理空旁聊
              </button>
            )}
          </div>
          {activeChats.length === 0 && archivedChats.length === 0 ? (
            <p className="c-muted px-3 py-2 text-[14px] leading-relaxed">
              {tokens.length > 0 ? "没有找到匹配的旁聊" : "还没有旁聊"}
            </p>
          ) : (
            <>
              {activeChats.length > 0 && (
                <ul className="flex flex-col gap-0.5" aria-label="旁聊列表">
                  {activeChats.map((chat) => {
                    const hasChatDraft = draftChatIds.has(chat.chatId);
                    return (
                      <SwipeRow
                        key={chat.chatId}
                        active={activeChatId === chat.chatId}
                        swiped={swiped === chat.chatId}
                        onSwipe={(isOpen) => setSwiped(isOpen ? chat.chatId : null)}
                        onOpen={() => {
                          if (query.trim()) rememberSearch(query);
                          onOpenChat(chat.chatId);
                          onClose();
                        }}
                        onEdit={() => onEditChat(chat)}
                        onDelete={() => {
                          setSwiped(null);
                          onDeleteChat(chat.chatId);
                        }}
                        quickActions={
                          onPinChat ? (
                            <button
                              type="button"
                              aria-label={chat.pinned ? `取消置顶「${label(chat)}」` : `置顶「${label(chat)}」`}
                              title={chat.pinned ? "取消置顶" : "置顶"}
                              onClick={(event) => {
                                event.stopPropagation();
                                onPinChat(chat.chatId, !chat.pinned);
                              }}
                              className="c-muted c-pressable grid h-8 w-8 place-items-center rounded-full"
                              style={chat.pinned ? { color: "var(--c-primary)" } : undefined}
                            >
                              <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          ) : undefined
                        }
                      >
                        <span className="flex w-full min-w-0 items-center gap-1.5">
                          {chat.pinned && (
                            <Pin
                              className="h-3.5 w-3.5 shrink-0"
                              style={{ color: "var(--c-primary)" }}
                              aria-hidden="true"
                              data-testid="drawer-pin-icon"
                            />
                          )}
                          {hasChatDraft && (
                            <span
                              data-testid="drawer-draft-badge"
                              className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold leading-none"
                              style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                            >
                              [草稿]
                            </span>
                          )}
                          <span className="min-w-0 flex-1 truncate text-[18px] leading-snug">{label(chat)}</span>
                        </span>
                      </SwipeRow>
                    );
                  })}
                </ul>
              )}
              {archivedChats.length > 0 && (
                <div className="mt-2">
                  <button
                    type="button"
                    aria-expanded={showArchived || tokens.length > 0}
                    onClick={() => setShowArchived((v) => !v)}
                    className="c-muted c-pressable flex w-full items-center gap-1.5 rounded-xl px-3 py-1.5 text-[12.5px] font-medium"
                  >
                    <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>已归档 ({archivedChats.length})</span>
                    <ChevronDown
                      className={`ml-auto h-3.5 w-3.5 transition-transform ${
                        showArchived || tokens.length > 0 ? "rotate-180" : ""
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                  {(showArchived || tokens.length > 0) && (
                    <ul className="mt-0.5 flex flex-col gap-0.5 opacity-80" aria-label="已归档旁聊">
                      {archivedChats.map((chat) => (
                        <SwipeRow
                          key={chat.chatId}
                          active={activeChatId === chat.chatId}
                          swiped={swiped === chat.chatId}
                          onSwipe={(isOpen) => setSwiped(isOpen ? chat.chatId : null)}
                          onOpen={() => {
                            if (query.trim()) rememberSearch(query);
                            onOpenChat(chat.chatId);
                            onClose();
                          }}
                          onEdit={() => onEditChat(chat)}
                          onDelete={() => {
                            setSwiped(null);
                            onDeleteChat(chat.chatId);
                          }}
                          quickActions={
                            onArchiveChat ? (
                              <button
                                type="button"
                                aria-label={`取消归档「${label(chat)}」`}
                                title="取消归档"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onArchiveChat(chat.chatId, false);
                                }}
                                className="c-muted c-pressable grid h-8 w-8 place-items-center rounded-full"
                              >
                                <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                            ) : undefined
                          }
                        >
                          <span className="flex w-full min-w-0 items-center gap-1.5">
                            {draftChatIds.has(chat.chatId) && (
                              <span
                                data-testid="drawer-draft-badge"
                                className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-semibold leading-none"
                                style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                              >
                                [草稿]
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[16px] leading-snug">{label(chat)}</span>
                          </span>
                        </SwipeRow>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
          {found && (
            <>
              <div className="c-divider mx-3 my-4 border-t" />
              <div className="flex items-center justify-between px-3 pb-2">
                <p className="c-muted text-[13px] font-medium">聊天记录</p>
                {found.hits.length > 0 && <span className="c-muted text-[12px]">{found.hits.length} 条相关</span>}
              </div>
              {found.hits.length === 0 ? (
                <p className="c-muted px-3 py-2 text-[14px] leading-relaxed">聊天记录里没有「{found.words}」</p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {found.hits.map((hit, index) => {
                    const isUser = hit.role === "user";
                    return (
                      <li key={`${hit.chat_id}-${hit.at_ms}-${index}`}>
                        <button
                          type="button"
                          className="c-pressable w-full rounded-2xl px-3 py-2.5 text-left"
                          onClick={() => {
                            rememberSearch(found.words);
                            onOpenHit?.(hit);
                            onClose();
                          }}
                        >
                          <span className="mb-1 flex items-center gap-1.5 text-[12px]">
                            <span
                              className="shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none"
                              style={
                                isUser
                                  ? {
                                      color: "var(--c-primary)",
                                      background: "color-mix(in srgb, var(--c-primary) 12%, transparent)",
                                    }
                                  : { background: "var(--c-fill)" }
                              }
                            >
                              {isUser ? "我" : name}
                            </span>
                            <span
                              className="c-muted max-w-[140px] truncate rounded-full px-2 py-0.5 text-[11px] leading-none"
                              style={{ background: "var(--c-fill)" }}
                            >
                              {hit.chat_title}
                            </span>
                            <span className="c-muted ml-auto shrink-0">{hitTime(hit.at_ms)}</span>
                          </span>
                          <span className="line-clamp-3 block text-[14.5px] leading-snug">
                            {marked(hit.text, found.words, hit.matches, hit.snippet)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </div>

        {!query.trim() && recentSearches.length > 0 && (
          <div className="px-3 pt-1.5">
            <div className="mb-1 flex items-center justify-between px-1">
              <span className="c-muted flex items-center gap-1 text-[11.5px] font-medium">
                <Clock className="h-3 w-3" aria-hidden="true" /> 最近搜索
              </span>
              <button
                type="button"
                aria-label="清空最近搜索"
                onClick={clearRecentSearches}
                className="c-muted c-pressable rounded-full px-1.5 py-0.5 text-[11.5px]"
              >
                清空
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {recentSearches.map((term) => (
                <button
                  key={term}
                  type="button"
                  onClick={() => setQuery(term)}
                  className="c-pressable max-w-[160px] truncate rounded-full px-2.5 py-1 text-[12.5px]"
                  style={{ background: "var(--c-fill)" }}
                >
                  {term}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex items-center gap-2 px-3 pt-2" style={{ paddingBottom: "max(env(safe-area-inset-bottom), 14px)" }}>
          <button type="button" onClick={onOpenSettings} aria-label="设置" className="c-float c-pressable grid h-12 w-12 shrink-0 place-items-center rounded-full">
            <Settings className="h-6 w-6" />
          </button>
          <label className="c-float flex h-12 min-w-0 flex-1 items-center gap-2 rounded-full pl-4 pr-2.5">
            {searching ? (
              <Loader2 className="c-muted h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <Search className="c-muted h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && query.trim()) rememberSearch(query);
              }}
              placeholder="搜索（空格分隔多词）"
              aria-label="搜索旁聊和聊天记录"
              className="min-w-0 flex-1 bg-transparent text-[16px] outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery("")}
                className="c-muted c-pressable grid h-7 w-7 shrink-0 place-items-center rounded-full"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </label>
          <button
            type="button"
            onClick={() => {
              onNewChat();
              onClose();
            }}
            aria-label="新开旁聊"
            className="c-float c-pressable grid h-12 w-12 shrink-0 place-items-center rounded-full"
          >
            <SquarePen className="h-6 w-6" />
          </button>
        </div>
      </aside>

    </>
  );
}

export const RECENT_SEARCHES_KEY = "companion.recent-searches";
const MAX_RECENT_SEARCHES = 6;

function readRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

function writeRecentSearches(items: string[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(RECENT_SEARCHES_KEY);
    else localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/** Splits whitespace-separated search terms and removes case-insensitive duplicates. */
export function tokenizeSearchQuery(words: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of words.trim().split(/\s+/)) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export interface SearchSnippet {
  prefixEllipsis: boolean;
  suffixEllipsis: boolean;
  segments: { text: string; match: boolean }[];
}

/** Centers a snippet window around the earliest keyword match and splits matched keywords. */
export function buildSearchSnippet(text: string, words: string, maxLen = 96): SearchSnippet {
  const normalized = text.replace(/\s+/g, " ").trim() || text;
  const tokens = tokenizeSearchQuery(words);
  if (tokens.length === 0) {
    const clipped = normalized.slice(0, maxLen);
    return {
      prefixEllipsis: false,
      suffixEllipsis: normalized.length > clipped.length,
      segments: clipped ? [{ text: clipped, match: false }] : [],
    };
  }

  const ordered = [...tokens].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(`(${ordered.map(escapeRegExp).join("|")})`, "gi");
  const firstMatch = pattern.exec(normalized);
  const firstAt = firstMatch ? firstMatch.index : -1;
  const firstLen = firstMatch ? firstMatch[0].length : 0;

  let start = 0;
  let end = normalized.length;
  if (normalized.length > maxLen) {
    if (firstAt < 0) {
      end = maxLen;
    } else {
      start = Math.max(0, Math.min(normalized.length - maxLen, firstAt - Math.floor((maxLen - firstLen) / 2)));
      end = Math.min(normalized.length, start + maxLen);
    }
    if (start > 0 && isLowSurrogate(normalized.charCodeAt(start))) start -= 1;
    if (end < normalized.length && isHighSurrogate(normalized.charCodeAt(end - 1))) end += 1;
  }

  const slice = normalized.slice(start, end);
  const tokenSet = new Set(ordered.map((t) => t.toLowerCase()));
  const segments: { text: string; match: boolean }[] = [];
  for (const part of slice.split(pattern)) {
    if (!part) continue;
    segments.push({ text: part, match: tokenSet.has(part.toLowerCase()) });
  }

  return {
    prefixEllipsis: start > 0,
    suffixEllipsis: end < normalized.length,
    segments,
  };
}

/** The words searched for, highlighted in the accent colour inside a centered window. */
function marked(text: string, words: string, matches?: Array<[number, number]>, snippetText?: string): ReactNode {
  const source = snippetText || text;
  if (Array.isArray(matches) && matches.length > 0 && source) {
    const merged: Array<[number, number]> = [];
    for (const [rawS, rawE] of [...matches].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      const start = Math.max(0, Math.min(source.length, Number(rawS)));
      const end = Math.max(0, Math.min(source.length, Number(rawE)));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      const prev = merged[merged.length - 1];
      if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
      else merged.push([start, end]);
    }
    if (merged.length > 0) {
      const nodes: ReactNode[] = [];
      let cursor = 0;
      merged.forEach(([start, end], index) => {
        if (start > cursor) nodes.push(<Fragment key={`t-${index}`}>{source.slice(cursor, start)}</Fragment>);
        nodes.push(
          <b
            key={`m-${index}`}
            className="rounded px-0.5 font-semibold"
            style={{
              color: "var(--c-primary)",
              background: "color-mix(in srgb, var(--c-primary) 14%, transparent)",
            }}
          >
            {source.slice(start, end)}
          </b>,
        );
        cursor = end;
      });
      if (cursor < source.length) nodes.push(<Fragment key="t-tail">{source.slice(cursor)}</Fragment>);
      return <>{nodes}</>;
    }
  }
  const snippet = buildSearchSnippet(text, words);
  return (
    <>
      {snippet.prefixEllipsis && <span className="c-muted">…</span>}
      {snippet.segments.map((seg, index) =>
        seg.match ? (
          <b
            key={index}
            className="rounded px-0.5 font-semibold"
            style={{
              color: "var(--c-primary)",
              background: "color-mix(in srgb, var(--c-primary) 14%, transparent)",
            }}
          >
            {seg.text}
          </b>
        ) : (
          <Fragment key={index}>{seg.text}</Fragment>
        ),
      )}
      {snippet.suffixEllipsis && <span className="c-muted">…</span>}
    </>
  );
}

function hitTime(ms: number, now = new Date()): string {
  const date = new Date(ms);
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : `${date.getMonth() + 1}月${date.getDate()}日`;
}
