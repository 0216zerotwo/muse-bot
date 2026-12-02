/*
 * The sidebar, as Muse's: the companion's name; 选项卡 (the five tabs, long-press to reorder);
 * 旁聊 (side chats on a topic of their own, kept apart from the main chat); and at the bottom
 * settings, search and a new side chat.
 */
import {
  Archive,
  ArchiveRestore,
  Check,
  CheckSquare,
  ChevronDown,
  Clock,
  Download,
  Folder,
  FolderInput,
  FolderPlus,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  Search,
  Settings,
  SquarePen,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

import type { ChatFolder, ChatFolderColor, ChatSummary } from "@/lib/types";

import { CHAT_FOLDER_COLORS, type BulkChatOp, type ChatSearchHit } from "../companion-api";
import { useDraftChatIds } from "../draftStore";
import type { ExportFormat } from "../exportThread";
import { useBackKey } from "../Screen";

import { useSheetDrag } from "../sheetDrag";

import { TABS, type MuseTab } from "./Shell";

function folderColorDot(color?: string): string {
  return CHAT_FOLDER_COLORS.find((item) => item.id === color)?.dot ?? "#64748b";
}

const HOLD_MS = 450;
const ROW_PX = 46; // h-11 (44px) + gap-0.5 (2px)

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
              className={`relative flex h-11 w-full select-none items-center gap-3 rounded-2xl px-3 text-left text-[14.5px] transition-[background,box-shadow,transform] duration-150 motion-reduce:transition-none ${
                active ? "font-semibold" : "font-medium hover:bg-[var(--c-fill)]"
              }`}
              style={{
                background: lifted
                  ? "var(--c-surface)"
                  : active
                    ? "color-mix(in srgb, var(--c-primary) 9%, transparent)"
                    : undefined,
                boxShadow: lifted ? "var(--c-shadow)" : undefined,
                transform: lifted ? "scale(1.02)" : undefined,
                WebkitTouchCallout: "none",
                touchAction: drag ? "none" : "pan-y",
              }}
            >
              {active && (
                <span
                  aria-hidden="true"
                  data-testid="drawer-tab-active-bar"
                  className="absolute inset-y-2.5 left-0 w-[3px] rounded-full"
                  style={{ background: "var(--c-primary)" }}
                />
              )}
              <span
                aria-hidden="true"
                className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] [&>svg]:h-[18px] [&>svg]:w-[18px]"
                style={
                  active
                    ? { background: "color-mix(in srgb, var(--c-primary) 15%, transparent)", color: "var(--c-primary)" }
                    : { background: "var(--c-fill)", color: "var(--c-text-muted)" }
                }
              >
                {meta.icon(active)}
              </span>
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
  folders = [],
  onOpenChat,
  onNewChat,
  onOpenSettings,
  onOpenBookmarks,
  onEditChat,
  onDeleteChat,
  onPinChat,
  onArchiveChat,
  onPruneEmptyChats,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveChats,
  onBulkChats,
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
  /** Optional color-coded folders for organizing side chats. */
  folders?: ChatFolder[];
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
  /** Create a new folder for side chats. */
  onCreateFolder?: (name: string, color: ChatFolderColor) => Promise<void> | void;
  /** Rename or recolor an existing folder. */
  onRenameFolder?: (folderId: string, name: string, color: ChatFolderColor) => Promise<void> | void;
  /** Delete a folder (moves its chats back to ungrouped without deleting chats). */
  onDeleteFolder?: (folderId: string) => Promise<void> | void;
  /** Move one or more side chats into a folder (or null for ungrouped). */
  onMoveChats?: (chatIds: string[], folderId: string | null) => Promise<void> | void;
  /** Execute a bulk pin/unpin/archive/unarchive/delete operation across selected side chats. */
  onBulkChats?: (chatIds: string[], op: BulkChatOp) => Promise<void> | void;
  /** 查找聊天记录: messages in any chat that say the words (searched once typing pauses). */
  search?: (words: string) => Promise<ChatSearchHit[]>;
  onOpenHit?: (hit: ChatSearchHit) => void;
  /** Export the currently open conversation as Markdown, standalone HTML, or JSON. */
  onExportCurrentChat?: (format?: ExportFormat) => void;
}) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<{ words: string; hits: ChatSearchHit[] } | null>(null);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => readRecentSearches());
  const [showArchived, setShowArchived] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);

  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(new Set());
  const [folderForm, setFolderForm] = useState<
    { mode: "create" } | { mode: "rename"; folderId: string } | null
  >(null);
  const [folderNameDraft, setFolderNameDraft] = useState("");
  const [folderColorDraft, setFolderColorDraft] = useState<ChatFolderColor>("blue");
  const [folderBusy, setFolderBusy] = useState(false);
  const [confirmDeleteFolderId, setConfirmDeleteFolderId] = useState<string | null>(null);

  const [bulkMode, setBulkMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [bulkConfirmDelete, setBulkConfirmDelete] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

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
      setExportMenuOpen(false);
      setFolderForm(null);
      setConfirmDeleteFolderId(null);
      setBulkMode(false);
      setSelectedIds(new Set());
      setBulkMoveOpen(false);
      setBulkConfirmDelete(false);
    } else {
      setRecentSearches(readRecentSearches());
    }
  }, [open]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(event.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [exportMenuOpen]);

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
  const orderedFolders = useMemo(
    () => [...folders].sort((a, b) => a.order - b.order),
    [folders],
  );
  const folderIdSet = useMemo(() => new Set(orderedFolders.map((f) => f.id)), [orderedFolders]);
  const chatsByFolder = useMemo(() => {
    const map = new Map<string, ChatSummary[]>();
    for (const f of orderedFolders) map.set(f.id, []);
    const ungrouped: ChatSummary[] = [];
    for (const chat of activeChats) {
      if (chat.folderId && folderIdSet.has(chat.folderId)) {
        map.get(chat.folderId)?.push(chat);
      } else {
        ungrouped.push(chat);
      }
    }
    return { map, ungrouped };
  }, [activeChats, folderIdSet, orderedFolders]);

  const emptyCount = useMemo(
    () =>
      sideChats.filter(
        (chat) => !chat.archived && !chat.pinned && (chat.empty ?? (!chat.preview.trim() && !(chat.title ?? "").trim())),
      ).length,
    [sideChats],
  );
  const label = (chat: ChatSummary) => chat.title || chat.preview.slice(0, 16) || "新的旁聊";

  const canBulk = Boolean((onBulkChats || onMoveChats) && (activeChats.length > 0 || archivedChats.length > 0));
  const selectableChats = useMemo(
    () => (showArchived || tokens.length > 0 ? [...activeChats, ...archivedChats] : activeChats),
    [activeChats, archivedChats, showArchived, tokens.length],
  );
  const selectedChatRows = useMemo(
    () => sideChats.filter((chat) => selectedIds.has(chat.chatId)),
    [sideChats, selectedIds],
  );
  const selectedIdList = useMemo(() => Array.from(selectedIds), [selectedIds]);
  const allSelectedPinned = selectedChatRows.length > 0 && selectedChatRows.every((chat) => Boolean(chat.pinned));
  const allSelectedArchived = selectedChatRows.length > 0 && selectedChatRows.every((chat) => Boolean(chat.archived));

  const toggleSelectChat = (chatId: string) => {
    setBulkConfirmDelete(false);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(chatId)) next.delete(chatId);
      else next.add(chatId);
      return next;
    });
  };

  const toggleFolderCollapsed = (folderId: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  };

  const openCreateFolder = () => {
    setConfirmDeleteFolderId(null);
    setFolderForm({ mode: "create" });
    setFolderNameDraft("");
    setFolderColorDraft("blue");
  };

  const openRenameFolder = (folder: ChatFolder) => {
    setConfirmDeleteFolderId(null);
    setFolderForm({ mode: "rename", folderId: folder.id });
    setFolderNameDraft(folder.name);
    const validColor = CHAT_FOLDER_COLORS.some((c) => c.id === folder.color)
      ? (folder.color as ChatFolderColor)
      : "slate";
    setFolderColorDraft(validColor);
  };

  const submitFolderForm = async (event: FormEvent) => {
    event.preventDefault();
    if (!folderForm || folderBusy) return;
    const cleanName = folderNameDraft.trim().slice(0, 24);
    if (!cleanName) return;
    setFolderBusy(true);
    try {
      if (folderForm.mode === "create") {
        await onCreateFolder?.(cleanName, folderColorDraft);
      } else {
        await onRenameFolder?.(folderForm.folderId, cleanName, folderColorDraft);
      }
      setFolderForm(null);
      setFolderNameDraft("");
    } finally {
      setFolderBusy(false);
    }
  };

  const handleDeleteFolderConfirm = async (folderId: string) => {
    if (folderBusy) return;
    setFolderBusy(true);
    try {
      await onDeleteFolder?.(folderId);
      setConfirmDeleteFolderId(null);
    } finally {
      setFolderBusy(false);
    }
  };

  const runBulkOp = async (op: BulkChatOp) => {
    if (!onBulkChats || bulkBusy || selectedIdList.length === 0) return;
    setBulkBusy(true);
    try {
      await onBulkChats(selectedIdList, op);
      setSelectedIds(new Set());
      setBulkConfirmDelete(false);
      setBulkMoveOpen(false);
      setBulkMode(false);
    } finally {
      setBulkBusy(false);
    }
  };

  const runBulkMove = async (targetFolderId: string | null) => {
    if (!onMoveChats || bulkBusy || selectedIdList.length === 0) return;
    setBulkBusy(true);
    try {
      await onMoveChats(selectedIdList, targetFolderId);
      setSelectedIds(new Set());
      setBulkMoveOpen(false);
      setBulkMode(false);
    } finally {
      setBulkBusy(false);
    }
  };

  const renderChatRow = (chat: ChatSummary, archivedRow = false) => {
    const hasChatDraft = draftChatIds.has(chat.chatId);
    const isChecked = selectedIds.has(chat.chatId);

    if (bulkMode) {
      return (
        <li key={chat.chatId}>
          <button
            type="button"
            role="checkbox"
            aria-checked={isChecked}
            onClick={() => toggleSelectChat(chat.chatId)}
            className="c-pressable flex min-h-10 w-full items-center gap-2.5 rounded-2xl px-3 py-1.5 text-left transition-colors"
            style={isChecked ? { background: "var(--c-accent-soft)" } : undefined}
          >
            <span
              className="grid h-5 w-5 shrink-0 place-items-center rounded-md border"
              style={
                isChecked
                  ? { background: "var(--c-primary)", borderColor: "var(--c-primary)", color: "#fff" }
                  : { borderColor: "var(--c-border)" }
              }
              aria-hidden="true"
            >
              {isChecked && <Check className="h-3.5 w-3.5" />}
            </span>
            {chat.pinned && (
              <Pin
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: "var(--c-primary)" }}
                aria-hidden="true"
              />
            )}
            <span className={`min-w-0 flex-1 truncate ${archivedRow ? "text-[13.5px]" : "text-[14.5px]"} leading-snug`}>
              {label(chat)}
            </span>
          </button>
        </li>
      );
    }

    return (
      <SwipeRow
        key={chat.chatId}
        className="min-h-10 flex-col justify-center rounded-2xl px-3 py-2"
        rounded="rounded-2xl"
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
          archivedRow
            ? onArchiveChat
              ? (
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
                )
              : undefined
            : onPinChat
              ? (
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
                )
              : undefined
        }
      >
        <span className="flex w-full min-w-0 items-center gap-1.5">
          {!archivedRow && chat.pinned && (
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
          <span className={`min-w-0 flex-1 truncate ${archivedRow ? "text-[13.5px]" : "text-[14.5px]"} leading-snug`}>
            {label(chat)}
          </span>
        </span>
      </SwipeRow>
    );
  };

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
        className="c-glass-panel fixed inset-y-0 left-0 z-50 flex w-[82vw] max-w-[340px] flex-col rounded-r-[28px] backdrop-blur-2xl transition-transform duration-300 ease-out motion-reduce:transition-none"
        style={{
          // 毛玻璃侧栏：比通用玻璃稍密以保证文字可读，右缘细边 + 柔和投影把它从内容上托起。
          background: "var(--c-sheen), color-mix(in srgb, var(--c-bg) 84%, transparent)",
          boxShadow: "inset -0.5px 0 0 var(--c-border), inset 0 1px 0 var(--c-rim), 18px 0 48px -16px rgb(0 0 0 / 0.22)",
          transform: open ? "translateX(0)" : "translateX(-102%)",
          paddingTop: "max(env(safe-area-inset-top), 12px)",
        }}
        aria-label="侧栏"
        aria-hidden={!open}
      >
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
          <div className="flex items-center justify-between gap-2 px-2 pb-4 pt-5">
            <h1 className="min-w-0 truncate text-[22px] font-bold leading-tight tracking-[-0.015em]">{name}</h1>
            {onExportCurrentChat && (
              <div ref={exportMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  data-testid="drawer-export-trigger"
                  aria-label="导出当前对话"
                  aria-haspopup="menu"
                  aria-expanded={exportMenuOpen}
                  onClick={() => setExportMenuOpen((prev) => !prev)}
                  className="c-pressable flex h-8 shrink-0 items-center gap-1 rounded-full border border-om-border px-2.5 text-[12px] font-medium hover:bg-[var(--c-fill)]"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  导出
                  <ChevronDown className="h-3 w-3 opacity-70" aria-hidden="true" />
                </button>
                {exportMenuOpen && (
                  <div
                    role="menu"
                    aria-label="选择导出格式"
                    data-testid="drawer-export-menu"
                    className="c-card c-rise absolute right-0 top-full z-30 mt-1.5 flex w-40 flex-col gap-0.5 rounded-2xl p-1.5 shadow-xl"
                  >
                    {(
                      [
                        { format: "md" as const, label: "Markdown (.md)", testId: "drawer-export-md" },
                        { format: "html" as const, label: "离线网页 (.html)", testId: "drawer-export-html" },
                        { format: "json" as const, label: "JSON (.json)", testId: "drawer-export-json" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.format}
                        type="button"
                        role="menuitem"
                        data-testid={opt.testId}
                        onClick={() => {
                          setExportMenuOpen(false);
                          onExportCurrentChat(opt.format);
                          onClose();
                        }}
                        className="c-pressable rounded-xl px-3 py-2 text-left text-[13px] font-medium hover:bg-[var(--c-fill)]"
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="flex items-baseline justify-between gap-2 px-2 pb-1.5">
            <p className="c-muted text-[12px] font-semibold tracking-wide">选项卡</p>
            <p className="c-muted text-[11.5px]">你可以长按来重新排序</p>
          </div>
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
              className="c-pressable mt-0.5 flex h-11 w-full items-center gap-3 rounded-2xl px-3 text-left text-[14.5px] font-medium hover:bg-[var(--c-fill)]"
            >
              <span
                className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
                style={{
                  background: "color-mix(in srgb, #f59e0b 16%, transparent)",
                  color: "color-mix(in srgb, #d97706 85%, var(--c-text))",
                }}
                aria-hidden="true"
              >
                <Star className="h-[18px] w-[18px]" strokeWidth={1.9} />
              </span>
              我的收藏
            </button>
          )}
          <div className="c-divider mx-2 my-3 border-t" />
          <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 pb-1.5">
            <p className="c-muted text-[12px] font-semibold tracking-wide">
              {bulkMode ? `已选 ${selectedIds.size} 个旁聊` : "旁聊"}
            </p>
            <div className="flex items-center gap-1">
              {bulkMode ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedIds.size >= selectableChats.length && selectableChats.length > 0) {
                        setSelectedIds(new Set());
                      } else {
                        setSelectedIds(new Set(selectableChats.map((c) => c.chatId)));
                      }
                    }}
                    className="c-muted c-pressable rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                    style={{ background: "var(--c-fill)" }}
                  >
                    {selectedIds.size >= selectableChats.length && selectableChats.length > 0 ? "取消全选" : "全选"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBulkMode(false);
                      setSelectedIds(new Set());
                      setBulkMoveOpen(false);
                      setBulkConfirmDelete(false);
                    }}
                    className="c-pressable rounded-full px-2.5 py-1 text-[11.5px] font-semibold"
                    style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                  >
                    完成
                  </button>
                </>
              ) : (
                <>
                  {onCreateFolder && (
                    <button
                      type="button"
                      data-testid="drawer-new-folder-btn"
                      aria-label="新建文件夹"
                      title="新建旁聊文件夹"
                      onClick={openCreateFolder}
                      className="c-muted c-pressable inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11.5px] font-medium"
                      style={{ background: "var(--c-fill)" }}
                    >
                      <FolderPlus className="h-3.5 w-3.5" aria-hidden="true" />
                      文件夹
                    </button>
                  )}
                  {canBulk && (
                    <button
                      type="button"
                      data-testid="drawer-bulk-toggle"
                      aria-label="批量管理旁聊"
                      title="多选批量操作"
                      onClick={() => {
                        setBulkMode(true);
                        setSelectedIds(new Set());
                        setSwiped(null);
                      }}
                      className="c-muted c-pressable inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11.5px] font-medium"
                      style={{ background: "var(--c-fill)" }}
                    >
                      <CheckSquare className="h-3.5 w-3.5" aria-hidden="true" />
                      多选
                    </button>
                  )}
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
                </>
              )}
            </div>
          </div>

          {/* Inline Create / Rename Folder Form */}
          {folderForm && (
            <form
              onSubmit={(e) => void submitFolderForm(e)}
              data-testid="drawer-folder-form"
              className="c-card mx-1 mb-2.5 flex flex-col gap-2 rounded-2xl p-3"
            >
              <input
                type="text"
                value={folderNameDraft}
                onChange={(e) => setFolderNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setFolderForm(null);
                  }
                }}
                maxLength={24}
                disabled={folderBusy}
                autoFocus
                aria-label="文件夹名称"
                placeholder={folderForm.mode === "create" ? "输入文件夹名称…" : "修改文件夹名称…"}
                className="min-h-9 w-full rounded-xl px-3 text-[13.5px] outline-none ring-1 ring-[var(--c-border)] focus:ring-2 focus:ring-[var(--c-primary)]"
                style={{ background: "var(--c-fill)" }}
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5" role="radiogroup" aria-label="文件夹颜色">
                  {CHAT_FOLDER_COLORS.map((c) => {
                    const selected = folderColorDraft === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={c.label}
                        disabled={folderBusy}
                        onClick={() => setFolderColorDraft(c.id)}
                        className="grid h-6 w-6 place-items-center rounded-full transition-transform active:scale-95"
                        style={{
                          background: c.dot,
                          boxShadow: selected ? "0 0 0 2px var(--c-bg), 0 0 0 4px var(--c-primary)" : undefined,
                        }}
                      >
                        {selected && <Check className="h-3 w-3 text-white" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={folderBusy}
                    onClick={() => setFolderForm(null)}
                    className="c-pressable rounded-full px-2.5 py-1 text-[12px]"
                    style={{ background: "var(--c-fill)" }}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={folderBusy || !folderNameDraft.trim()}
                    className="c-primary rounded-full px-3 py-1 text-[12px] font-semibold disabled:opacity-45"
                  >
                    {folderForm.mode === "create" ? "创建" : "保存"}
                  </button>
                </div>
              </div>
            </form>
          )}

          {activeChats.length === 0 && archivedChats.length === 0 && orderedFolders.length === 0 ? (
            <p className="c-muted px-3 py-2 text-[14px] leading-relaxed">
              {tokens.length > 0 ? "没有找到匹配的旁聊" : "还没有旁聊"}
            </p>
          ) : (
            <>
              {orderedFolders.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {orderedFolders.map((folder) => {
                    const folderChats = chatsByFolder.map.get(folder.id) ?? [];
                    const expanded = tokens.length > 0 || !collapsedFolders.has(folder.id);
                    const confirmingDelete = confirmDeleteFolderId === folder.id;
                    return (
                      <section
                        key={folder.id}
                        data-testid={`drawer-folder-group-${folder.id}`}
                        className="flex flex-col gap-0.5"
                      >
                        <div className="group flex min-h-8 items-center gap-1 rounded-xl px-2 py-1 hover:bg-[var(--c-fill)]">
                          <button
                            type="button"
                            aria-expanded={expanded}
                            onClick={() => toggleFolderCollapsed(folder.id)}
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] font-semibold"
                          >
                            <span
                              className="grid h-6 w-6 shrink-0 place-items-center rounded-[8px]"
                              style={{ background: `color-mix(in srgb, ${folderColorDot(folder.color)} 16%, transparent)` }}
                              aria-hidden="true"
                            >
                              <Folder className="h-3.5 w-3.5" style={{ color: folderColorDot(folder.color) }} />
                            </span>
                            <span className="truncate">{folder.name}</span>
                            <span className="c-muted shrink-0 text-[11.5px] font-normal tabular-nums">
                              {folderChats.length}
                            </span>
                            <ChevronDown
                              className={`c-muted ml-0.5 h-3.5 w-3.5 shrink-0 transition-transform ${
                                expanded ? "" : "-rotate-90"
                              }`}
                              aria-hidden="true"
                            />
                          </button>
                          {!bulkMode && confirmingDelete ? (
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                disabled={folderBusy}
                                onClick={() => setConfirmDeleteFolderId(null)}
                                className="c-muted rounded-full px-2 py-0.5 text-[11px]"
                                style={{ background: "var(--c-surface)" }}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={folderBusy}
                                onClick={() => void handleDeleteFolderConfirm(folder.id)}
                                className="rounded-full px-2 py-0.5 text-[11px] font-semibold text-white"
                                style={{ background: "var(--c-danger-fill)" }}
                              >
                                确认删除
                              </button>
                            </div>
                          ) : !bulkMode ? (
                            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                              {onRenameFolder && (
                                <button
                                  type="button"
                                  aria-label={`重命名文件夹「${folder.name}」`}
                                  title="重命名文件夹"
                                  onClick={() => openRenameFolder(folder)}
                                  className="c-muted c-pressable grid h-6 w-6 place-items-center rounded-full"
                                >
                                  <Pencil className="h-3 w-3" aria-hidden="true" />
                                </button>
                              )}
                              {onDeleteFolder && (
                                <button
                                  type="button"
                                  aria-label={`删除文件夹「${folder.name}」`}
                                  title="删除文件夹（保留会话）"
                                  onClick={() => setConfirmDeleteFolderId(folder.id)}
                                  className="c-muted c-pressable grid h-6 w-6 place-items-center rounded-full hover:c-danger"
                                >
                                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          ) : null}
                        </div>
                        {expanded && (
                          folderChats.length > 0 ? (
                            <ul className="flex flex-col gap-0.5 pl-2" aria-label={`文件夹 ${folder.name} 旁聊`}>
                              {folderChats.map((chat) => renderChatRow(chat, false))}
                            </ul>
                          ) : (
                            <p className="c-muted px-6 py-1 text-[12px]">暂无旁聊</p>
                          )
                        )}
                      </section>
                    );
                  })}

                  {chatsByFolder.ungrouped.length > 0 && (
                    <section className="mt-1 flex flex-col gap-0.5">
                      <p className="c-muted px-3 py-0.5 text-[11.5px] font-medium">未分组</p>
                      <ul className="flex flex-col gap-0.5" aria-label="旁聊列表">
                        {chatsByFolder.ungrouped.map((chat) => renderChatRow(chat, false))}
                      </ul>
                    </section>
                  )}
                </div>
              ) : (
                activeChats.length > 0 && (
                  <ul className="flex flex-col gap-0.5" aria-label="旁聊列表">
                    {activeChats.map((chat) => renderChatRow(chat, false))}
                  </ul>
                )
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
                      {archivedChats.map((chat) => renderChatRow(chat, true))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
          {found && (
            <>
              <div className="c-divider mx-2 my-3 border-t" />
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

        {bulkMode && (
          <div
            data-testid="drawer-bulk-bar"
            className="c-divider flex flex-col gap-2 border-t px-3 pt-2.5"
            style={{ paddingBottom: "max(env(safe-area-inset-bottom), 14px)" }}
          >
            {bulkMoveOpen && onMoveChats && orderedFolders.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5" data-testid="drawer-bulk-move-picker">
                <button
                  type="button"
                  disabled={bulkBusy}
                  onClick={() => void runBulkMove(null)}
                  className="c-pressable rounded-full px-2.5 py-1 text-[12px] font-medium"
                  style={{ background: "var(--c-fill)" }}
                >
                  移出文件夹
                </button>
                {orderedFolders.map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    disabled={bulkBusy}
                    onClick={() => void runBulkMove(folder.id)}
                    className="c-pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium"
                    style={{ background: "var(--c-fill)" }}
                  >
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ background: folderColorDot(folder.color) }}
                      aria-hidden="true"
                    />
                    {folder.name}
                  </button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              {onBulkChats && (
                <>
                  <button
                    type="button"
                    disabled={bulkBusy || selectedIdList.length === 0}
                    onClick={() => void runBulkOp(allSelectedPinned ? "unpin" : "pin")}
                    className="c-pressable inline-flex min-h-9 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-45"
                    style={{ background: "var(--c-fill)" }}
                  >
                    <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                    {allSelectedPinned ? "取消置顶" : "置顶"}
                  </button>
                  <button
                    type="button"
                    disabled={bulkBusy || selectedIdList.length === 0}
                    onClick={() => void runBulkOp(allSelectedArchived ? "unarchive" : "archive")}
                    className="c-pressable inline-flex min-h-9 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-45"
                    style={{ background: "var(--c-fill)" }}
                  >
                    {allSelectedArchived ? (
                      <ArchiveRestore className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Archive className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {allSelectedArchived ? "取消归档" : "归档"}
                  </button>
                </>
              )}
              {onMoveChats && orderedFolders.length > 0 && (
                <button
                  type="button"
                  disabled={bulkBusy || selectedIdList.length === 0}
                  onClick={() => setBulkMoveOpen((prev) => !prev)}
                  className="c-pressable inline-flex min-h-9 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-45"
                  style={
                    bulkMoveOpen
                      ? { background: "var(--c-accent-soft)", color: "var(--c-primary)" }
                      : { background: "var(--c-fill)" }
                  }
                >
                  <FolderInput className="h-3.5 w-3.5" aria-hidden="true" />
                  移动
                </button>
              )}
              {onBulkChats && (
                bulkConfirmDelete ? (
                  <button
                    type="button"
                    disabled={bulkBusy || selectedIdList.length === 0}
                    onClick={() => void runBulkOp("delete")}
                    className="ml-auto min-h-9 rounded-full px-3 text-[12.5px] font-semibold text-white disabled:opacity-45"
                    style={{ background: "var(--c-danger-fill)" }}
                  >
                    确认删除 ({selectedIdList.length})
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={bulkBusy || selectedIdList.length === 0}
                    onClick={() => setBulkConfirmDelete(true)}
                    className="c-danger c-pressable ml-auto inline-flex min-h-9 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium disabled:opacity-45"
                    style={{ background: "var(--c-fill)" }}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    删除
                  </button>
                )
              )}
            </div>
          </div>
        )}

        {!bulkMode && !query.trim() && recentSearches.length > 0 && (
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

        {!bulkMode && (
        <div className="flex items-center gap-2 px-3 pt-2" style={{ paddingBottom: "max(env(safe-area-inset-bottom), 14px)" }}>
          <button type="button" onClick={onOpenSettings} aria-label="设置" className="c-float c-pressable grid h-11 w-11 shrink-0 place-items-center rounded-full">
            <Settings className="h-5 w-5" />
          </button>
          <label className="c-float flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full pl-3.5 pr-2">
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
            className="c-float c-pressable grid h-11 w-11 shrink-0 place-items-center rounded-full"
          >
            <SquarePen className="h-5 w-5" />
          </button>
        </div>
        )}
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
