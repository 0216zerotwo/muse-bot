import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";

import { useSessions } from "@/hooks/useSessions";
import type { ChatFolderColor, ChatSummary, UIMessage } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

import {
  archiveChat,
  bulkChangeChats,
  changeChat,
  createChatFolder,
  deleteChatFolder,
  fetchCompanionState,
  fetchHelpers,
  forkSideChat,
  moveChatsToFolder,
  pinChat,
  pruneEmptyChats,
  renameChatFolder,
  searchChats,
  type BulkChatOp,
  type HelpersPayload,
  updateCompanionState,
  type CompanionChanges,
  type CompanionState,
  type FeedPost,
  type Helper,
} from "./companion-api";
import { CompanionScreen } from "./CompanionScreen";
import { CompanionTheme } from "./CompanionTheme";
import { exportThread, type ExportFormat } from "./exportThread";
import { MuseDrawer } from "./muse/Drawer";
import { Avatar, GroupFace, markSeen } from "./muse/helperPrimitives";
import { MeFace, type ChatApp } from "./muse/Messenger";
import { androidShell } from "./android-shell";
import { adoptAppearance, followSystemTheme, setAppearanceSaver, setThemeMode, themeMode } from "./appearance";
import { useTabOrder, type MuseTab } from "./muse/Shell";
import { CompanionAvatarContext, lastLook, NO_LOOK, PetLibraryProvider, PetView } from "./Pet";
import { LazyBoundary, lazyScreen, useEdgeSwipe } from "./Screen";
import type { SettingsPage } from "./Settings";

const Onboarding = lazyScreen(() => import("./Onboarding").then((m) => ({ default: m.Onboarding })));
const SettingsScreen = lazyScreen(() => import("./Settings").then((m) => ({ default: m.SettingsScreen })));
const AppearanceDock = lazyScreen(() => import("./AppearanceDock").then((m) => ({ default: m.AppearanceDock })));
const SideChatSheet = lazyScreen(() => import("./muse/SideChatSheet").then((m) => ({ default: m.SideChatSheet })));
const HelperProfileSheet = lazyScreen(() => import("./muse/Helpers").then((m) => ({ default: m.HelperProfileSheet })));
const GroupSheet = lazyScreen(() => import("./muse/Helpers").then((m) => ({ default: m.GroupSheet })));
const CommandPalette = lazyScreen(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));
const BookmarksSheet = lazyScreen(() => import("./BookmarksSheet").then((m) => ({ default: m.BookmarksSheet })));
const ChatInstructionsSheet = lazyScreen(() =>
  import("./ChatInstructionsSheet").then((m) => ({ default: m.ChatInstructionsSheet })),
);

/** Session summary for the companion chat, even before its first message is persisted. */
function companionSession(chatId: string, sessions: ChatSummary[]): ChatSummary {
  return (
    sessions.find((session) => session.chatId === chatId) ?? {
      key: `websocket:${chatId}`,
      channel: "websocket",
      chatId,
      createdAt: null,
      updatedAt: null,
      preview: "",
    }
  );
}

export function CompanionShell({ onLogout }: { onLogout: () => void }) {
  const { client, token } = useClient();
  const { sessions, folders = [], refresh, createChat } = useSessions();
  const [companion, setCompanion] = useState<CompanionState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // The settings screen and the page it opened on; null while chatting.
  const [settings, setSettings] = useState<SettingsPage | null>(null);
  const creatingRef = useRef(false);
  const forkingRef = useRef(false);
  const chatMutationRef = useRef(false);
  // The sidebar; the tab showing; the side chat (旁聊) open instead of the tabs, if any.
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [tab, setTab] = useState<MuseTab>("chat");
  const [sideChatId, setSideChatId] = useState<string | null>(null);
  // The side chat whose settings (name, delete) are open.
  const [editingChat, setEditingChat] = useState<ChatSummary | null>(null);
  const [instructionsChat, setInstructionsChat] = useState<ChatSummary | null>(null);
  // Helpers and group chats: whose chat is open decides the header and its settings sheet.
  const [helpersData, setHelpersData] = useState<HelpersPayload | null>(null);
  const [editingHelper, setEditingHelper] = useState<string | null>(null);
  const [editingGroup, setEditingGroup] = useState(false);
  // From settings / feed / palette: a message to start in the target chat, and 教它做 (the browser, recording).
  const [draftRequest, setDraftRequest] = useState<{ text: string; quote?: string | null; chatId?: string | null; at: number } | null>(null);
  const [jumpRequest, setJumpRequest] = useState<{ chatId: string; turnId: string; at: number } | null>(null);
  const [teachRequest, setTeachRequest] = useState(0);
  const [order, setOrder] = useTabOrder();
  const [appearance, setAppearance] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [bookmarksVersion, setBookmarksVersion] = useState(0);
  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  const [memoryOpenRequest, setMemoryOpenRequest] = useState(0);
  const [creationsSectionRequest, setCreationsSectionRequest] = useState<{
    section: "creations" | "knowledge";
    at: number;
  } | null>(null);
  // 外观 → 跟随系统: switch along with the phone while the app is open.
  useEffect(followSystemTheme, []);
  // A swipe in from the left edge opens the side menu (swiped back, it closes); inside a page over
  // the main screen, the same swipe goes back instead.
  useEdgeSwipe(() => setDrawerOpen(true), !drawerOpen && !appearance);

  // 外观 changes go to the server; what it keeps applies on opening.
  useEffect(() => {
    setAppearanceSaver((changes) => {
      updateCompanionState(client, changes).then(setCompanion).catch(() => undefined);
    });
    return () => setAppearanceSaver(null);
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    fetchCompanionState(token)
      .then((state) => {
        if (cancelled) return;
        setCompanion(state);
        adoptAppearance(state);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  // First launch: create the companion thread once and remember it on the
  // server, so every device opens the same conversation.
  useEffect(() => {
    if (!companion || companion.chat_id || creatingRef.current) return;
    creatingRef.current = true;
    (async () => {
      try {
        const chatId = await createChat();
        setCompanion(await updateCompanionState(client, { chat_id: chatId }));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        creatingRef.current = false;
      }
    })();
  }, [client, companion, createChat]);

  const chatId = companion?.chat_id ?? null;
  const shownId = sideChatId ?? chatId;
  const session = useMemo(() => (shownId ? companionSession(shownId, sessions) : null), [shownId, sessions]);
  const sideChats = useMemo(
    // Helpers' chats and group chats have their own places (the 帮手 page, 群聊), not 旁聊.
    () => sessions.filter((s) => s.channel === "websocket" && s.chatId !== chatId && !s.helper && !s.group),
    [sessions, chatId],
  );
  const emptySideChatCount = useMemo(
    () =>
      sideChats.filter(
        (s) => !s.archived && !s.pinned && (s.empty ?? (!s.preview.trim() && !(s.title ?? "").trim())),
      ).length,
    [sideChats],
  );
  const handlePinChat = useCallback(
    (id: string, pinned: boolean) => {
      void pinChat(client, id, pinned).then(() => refresh()).catch(() => undefined);
    },
    [client, refresh],
  );
  const handleArchiveChat = useCallback(
    (id: string, archived: boolean) => {
      if (archived && id === sideChatId) setSideChatId(null);
      void archiveChat(client, id, archived).then(() => refresh()).catch(() => undefined);
    },
    [client, refresh, sideChatId],
  );
  const handlePruneEmptyChats = useCallback(async () => {
    try {
      const res = await pruneEmptyChats(client);
      if (sideChatId && Array.isArray(res.sessions)) {
        const stillExists = res.sessions.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            "key" in entry &&
            (entry as { key?: unknown }).key === `websocket:${sideChatId}`,
        );
        if (!stillExists) setSideChatId(null);
      }
      await refresh();
    } catch {
      // Ignore transient failures; sidebar keeps current state.
    }
  }, [client, refresh, sideChatId]);
  // A tab, from the bar or the sidebar: leaves a side chat for it (主要聊天 is the main chat).
  const openTab = useCallback((next: MuseTab) => {
    setSideChatId(null);
    setTab(next);
  }, []);
  // Text shared to the Android app from another app (a link, a passage): into the main chat's box.
  useEffect(() => {
    const take = () => {
      const shared = androidShell()?.takeShared?.();
      if (!shared) return;
      openTab("chat");
      setDraftRequest({ text: shared, at: Date.now() });
    };
    take();
    window.addEventListener("companion:shared", take);
    return () => window.removeEventListener("companion:shared", take);
  }, [openTab]);
  const searchHistory = useCallback((words: string) => searchChats(token, words), [token]);
  const loadHelpers = useCallback(() => {
    fetchHelpers(token).then(setHelpersData).catch(() => undefined);
  }, [token]);
  useEffect(loadHelpers, [loadHelpers, sessions]);
  const openHelper = helpersData?.helpers.find((h) => h.chat_id === sideChatId) ?? null;
  const openGroup = helpersData?.groups.find((g) => g.chat_id === sideChatId) ?? null;
  const openGroupMembers = useMemo(
    () =>
      openGroup
        ? openGroup.members
            .map((id) => helpersData?.helpers.find((h) => h.id === id))
            .filter((h): h is Helper => h !== undefined)
        : undefined,
    [helpersData?.helpers, openGroup],
  );
  const groupNames = openGroupMembers ? openGroupMembers.map((h) => h.name).join("、") : "";
  // A helper's or a group's chat reads as a conversation in a chat app; ‹ goes back to the 帮手 list.
  const chatApp = useMemo((): ChatApp | undefined => {
    if (!sideChatId || (!openHelper && !openGroup) || !companion) return undefined;
    const back = () => {
      markSeen(sideChatId);
      setSideChatId(null);
      setTab("helpers");
    };
    const host = <PetView value={companion.avatar} size={36} />;
    if (openHelper) {
      const face = <Avatar emoji={openHelper.emoji} avatar={openHelper.avatar} size={36} />;
      return {
        title: openHelper.name,
        subtitle: openHelper.setup ? "正在设定" : openHelper.title || "帮手",
        speaker: () => ({ face }),
        me: <MeFace />,
        relay: { face: host, name: companion.name },
        workingFace: face,
        bigFace: <Avatar emoji={openHelper.emoji} avatar={openHelper.avatar} size={72} />,
        hint: openHelper.title ? `${openHelper.title}。有事直接说。` : "跟它说说你想让它负责什么。",
        // A default one still doing its default job: a few things to try.
        starters: openHelper.is_default ? helpersData?.templates.find((t) => t.name === openHelper.preset)?.starters : undefined,
        onBack: back,
        onProfile: () => setEditingHelper(openHelper.chat_id),
      };
    }
    const group = openGroup!;
    const members = group.members.map((id) => helpersData?.helpers.find((h) => h.id === id)).filter((h) => h !== undefined);
    return {
      title: `${group.name}（${members.length + 1}）`,
      subtitle: groupNames,
      speaker: (message) => {
        // A helper speaking for itself; otherwise the companion, hosting the group.
        if (message.source?.kind === "helper") {
          const helper = members.find((h) => h.id === message.source?.id || message.source?.label === `${h.emoji} ${h.name}`);
          if (helper) return { face: <Avatar emoji={helper.emoji} avatar={helper.avatar} size={36} />, name: helper.name };
          return { face: <Avatar emoji="🤖" size={36} />, name: message.source.label?.replace(/^\S+\s/, "") };
        }
        return { face: host, name: companion.name };
      },
      me: <MeFace />,
      workingFace: host,
      bigFace: <GroupFace members={members} size={72} />,
      hint: "说一件事，大家一起做。@ 谁就交给谁，不 @ 就由主助理来分派。",
      onBack: back,
      onProfile: () => setEditingGroup(true),
    };
  }, [sideChatId, openHelper, openGroup, companion, helpersData, groupNames]);

  const newSideChat = useCallback(async () => {
    try {
      setSideChatId(await createChat());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [createChat]);

  const handleDiscussFeedInSideChat = useCallback(
    async (_post: FeedPost, draftText: string, summaryQuote: string) => {
      try {
        const newId = await createChat();
        setSideChatId(newId);
        setTab("chat");
        setDraftRequest({ text: draftText, quote: summaryQuote, chatId: newId, at: Date.now() });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [createChat],
  );

  const handleForkChat = useCallback(
    async (message: UIMessage) => {
      if (!shownId || forkingRef.current) return;
      forkingRef.current = true;
      setActionError(null);
      try {
        const forked = await forkSideChat(client, shownId, message.turnId || undefined);
        await refresh();
        if (forked?.chat_id) {
          setSideChatId(forked.chat_id);
          setTab("chat");
        }
        androidShell()?.haptic?.("light");
      } catch (err: unknown) {
        setActionError(`分叉旁聊失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        forkingRef.current = false;
      }
    },
    [client, refresh, shownId],
  );

  const handleRenameChat = useCallback(
    async (id: string, title: string) => {
      if (chatMutationRef.current) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await changeChat(client, id, "rename", title);
        await refresh();
      } catch (err: unknown) {
        setActionError(`重命名旁聊失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh],
  );

  const handleDeleteChat = useCallback(
    async (id: string) => {
      if (chatMutationRef.current) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await changeChat(client, id, "delete");
        if (id === sideChatId) setSideChatId(null);
        await refresh();
      } catch (err: unknown) {
        setActionError(`删除旁聊失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh, sideChatId],
  );

  const handleExportChat = useCallback(
    async (targetId?: string, title?: string, format: ExportFormat = "md") => {
      const exportId = targetId || shownId;
      if (!exportId) return;
      setActionError(null);
      try {
        await exportThread(token, exportId, { title: title ?? session?.title ?? companion?.name, format });
      } catch (err: unknown) {
        setActionError(`导出对话失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [companion?.name, session?.title, shownId, token],
  );

  const handleCreateFolder = useCallback(
    async (name: string, color: ChatFolderColor) => {
      if (chatMutationRef.current) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await createChatFolder(client, name, color);
        await refresh();
      } catch (err: unknown) {
        setActionError(`新建文件夹失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh],
  );

  const handleRenameFolder = useCallback(
    async (folderId: string, name: string, color: ChatFolderColor) => {
      if (chatMutationRef.current) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await renameChatFolder(client, folderId, { name, color });
        await refresh();
      } catch (err: unknown) {
        setActionError(`修改文件夹失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh],
  );

  const handleDeleteFolder = useCallback(
    async (folderId: string) => {
      if (chatMutationRef.current) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await deleteChatFolder(client, folderId);
        await refresh();
      } catch (err: unknown) {
        setActionError(`删除文件夹失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh],
  );

  const handleMoveChats = useCallback(
    async (chatIds: string[], folderId: string | null) => {
      if (chatMutationRef.current || chatIds.length === 0) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await moveChatsToFolder(client, chatIds, folderId);
        await refresh();
      } catch (err: unknown) {
        setActionError(`移动旁聊失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh],
  );

  const handleBulkChats = useCallback(
    async (chatIds: string[], op: BulkChatOp) => {
      if (chatMutationRef.current || chatIds.length === 0) return;
      chatMutationRef.current = true;
      setActionError(null);
      try {
        await bulkChangeChats(client, chatIds, op);
        if (sideChatId && (op === "delete" || op === "archive") && chatIds.includes(sideChatId)) {
          setSideChatId(null);
        }
        await refresh();
      } catch (err: unknown) {
        setActionError(`批量操作失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        chatMutationRef.current = false;
      }
    },
    [client, refresh, sideChatId],
  );

  // Global desktop shortcuts: Cmd/Ctrl+K (command palette), Cmd/Ctrl+Shift+O (new side chat), "/" (focus input).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!companion?.onboarded || !chatId) return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && key === "o") {
        event.preventDefault();
        setPaletteOpen(false);
        void newSideChat();
        return;
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !paletteOpen &&
        !bookmarksOpen &&
        !drawerOpen &&
        !settings &&
        !appearance &&
        !editingChat &&
        !instructionsChat &&
        !editingHelper &&
        !editingGroup
      ) {
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        const activeEl = document.activeElement as HTMLElement | null;
        if (target?.closest('[data-artifact-pane="true"]') || activeEl?.closest('[data-artifact-pane="true"]')) {
          return;
        }
        if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        event.preventDefault();
        // Keep sideChatId intact when pressing "/" inside a side/helper/group chat;
        // only switch tabs back to "chat" when currently on a non-chat main tab.
        if (!sideChatId) setTab("chat");
        setComposerFocusRequest((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    appearance,
    bookmarksOpen,
    chatId,
    companion?.onboarded,
    drawerOpen,
    editingChat,
    editingGroup,
    editingHelper,
    instructionsChat,
    newSideChat,
    paletteOpen,
    settings,
    sideChatId,
  ]);

  // A turn can change its look (it drew a new one): pick that up (the library loads the drawing).
  const reloadLook = useCallback(() => {
    fetchCompanionState(token).then(setCompanion).catch(() => undefined);
  }, [token]);

  const saveIdentity = useCallback(
    async (changes: CompanionChanges) => {
      setCompanion(await updateCompanionState(client, changes));
    },
    [client],
  );

  return (
    <PetLibraryProvider avatar={companion?.avatar ?? null}>
    <CompanionAvatarContext.Provider value={companion?.avatar ?? null}>
    <CompanionTheme avatar={companion?.avatar ?? null} />
    <div className="companion h-full">
      {session && companion && !companion.onboarded ? (
        <LazyBoundary>
          <Onboarding companion={companion} onDone={setCompanion} />
        </LazyBoundary>
      ) : session && companion ? (
        <CompanionScreen
          key={session.key}
          session={session}
          companion={companion}
          tab={sideChatId ? "chat" : tab}
          onTab={openTab}
          order={order}
          side={
            !sideChatId
              ? null
              : openHelper
                ? `帮手 · ${openHelper.setup ? "正在设定" : openHelper.title || "没写职责"}`
                : openGroup
                  ? `群聊 · ${groupNames}`
                  : `旁聊 · ${session.title || "新的旁聊"}`
          }
          sideName={openHelper?.name ?? openGroup?.name}
          chatApp={chatApp}
          groupMembers={openGroupMembers}
          sideFace={
            openHelper ? <Avatar emoji={openHelper.emoji} avatar={openHelper.avatar} size={64} /> : undefined
          }
          onEditSide={() => (openHelper ? setEditingHelper(openHelper.chat_id) : openGroup ? setEditingGroup(true) : setEditingChat(session))}
          onOpenChat={(id) => {
            markSeen(id);
            setSideChatId(id);
            loadHelpers();
          }}
          onDiscussInSideChat={handleDiscussFeedInSideChat}
          draftRequest={
            draftRequest && (!draftRequest.chatId ? !sideChatId : draftRequest.chatId === session.chatId)
              ? draftRequest
              : null
          }
          composerFocusRequest={composerFocusRequest}
          memoryOpenRequest={memoryOpenRequest}
          onMemoryRequestHandled={() => setMemoryOpenRequest(0)}
          onForkChat={handleForkChat}
          jumpRequest={jumpRequest && jumpRequest.chatId === session.chatId ? { turnId: jumpRequest.turnId, at: jumpRequest.at } : null}
          teachRequest={teachRequest}
          onOpenMenu={() => setDrawerOpen(true)}
          onOpenPalette={() => setPaletteOpen(true)}
          onSessionChanged={() => void refresh()}
          creationsSectionRequest={creationsSectionRequest}
          bookmarksVersion={bookmarksVersion}
          onBookmarksChanged={() => setBookmarksVersion((n) => n + 1)}
          onUpdateCompanion={saveIdentity}
          onChangeLook={() => {
            openTab("chat");
            setDraftRequest({ text: "把虚拟形象改为", at: Date.now() });
          }}
          onTurnEnd={() => {
            void refresh();
            reloadLook();
            // A reply may have set or moved a reminder: the Android app sets its notifications again.
            androidShell()?.planReminders?.();
            // A new side chat is named just after its first reply: pick the name up then.
            if (sideChatId && !session.title) window.setTimeout(() => void refresh(), 5_000);
          }}
        />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-4 px-8 text-center">
          {/* Before its settings arrive: the look this phone remembers, or nothing (not the default cat). */}
          <PetView value={companion?.avatar ?? lastLook() ?? NO_LOOK} animation={error ? "failed" : "running"} size={72} />
          <p className={error ? "c-danger text-sm" : "c-muted text-sm"}>{error ?? "正在准备…"}</p>
        </div>
      )}

      {companion && chatId && (
        <MuseDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          name={companion.name}
          current={tab}
          activeChatId={sideChatId}
          order={order}
          onReorder={setOrder}
          onTab={openTab}
          sideChats={sideChats}
          folders={folders}
          onOpenChat={setSideChatId}
          onNewChat={() => void newSideChat()}
          onOpenSettings={() => {
            setDrawerOpen(false);
            setSettings("root");
          }}
          onOpenBookmarks={() => {
            setDrawerOpen(false);
            setBookmarksOpen(true);
          }}
          onEditChat={setEditingChat}
          search={searchHistory}
          onOpenHit={(hit) => {
            if (hit.chat_id === chatId) openTab("chat");
            else setSideChatId(hit.chat_id);
            if (hit.turn_id) setJumpRequest({ chatId: hit.chat_id, turnId: hit.turn_id, at: Date.now() });
            else setJumpRequest(null);
          }}
          onDeleteChat={(id) => {
            void handleDeleteChat(id);
          }}
          onPinChat={handlePinChat}
          onArchiveChat={handleArchiveChat}
          onPruneEmptyChats={emptySideChatCount > 0 ? () => void handlePruneEmptyChats() : undefined}
          onCreateFolder={handleCreateFolder}
          onRenameFolder={handleRenameFolder}
          onDeleteFolder={handleDeleteFolder}
          onMoveChats={handleMoveChats}
          onBulkChats={handleBulkChats}
          onExportCurrentChat={
            shownId
              ? (format) => void handleExportChat(shownId, session?.title || companion.name, format)
              : undefined
          }
        />
      )}

      {editingHelper && (
        <LazyBoundary onClose={() => setEditingHelper(null)}>
          <HelperProfileSheet
            chatId={editingHelper}
            onClose={() => setEditingHelper(null)}
            onChanged={loadHelpers}
            onDeleted={() => {
              setEditingHelper(null);
              setSideChatId(null);
              openTab("helpers");
              void refresh();
            }}
          />
        </LazyBoundary>
      )}
      {editingGroup && (
        <LazyBoundary onClose={() => setEditingGroup(false)}>
          <GroupSheet
            open={editingGroup}
            group={openGroup}
            onClose={() => setEditingGroup(false)}
            onSaved={loadHelpers}
            onDeleted={() => {
              setSideChatId(null);
              openTab("helpers");
              void refresh();
            }}
          />
        </LazyBoundary>
      )}

      {editingChat && (
        <LazyBoundary onClose={() => setEditingChat(null)}>
          <SideChatSheet
            chat={editingChat}
            folders={folders}
            onClose={() => setEditingChat(null)}
            onRename={(id, title) => void handleRenameChat(id, title)}
            onPin={handlePinChat}
            onArchive={handleArchiveChat}
            onMoveFolder={(id, folderId) => handleMoveChats([id], folderId)}
            onDelete={(id) => void handleDeleteChat(id)}
            onExport={(chat, format) => handleExportChat(chat.chatId, chat.title, format)}
            onOpenInstructions={(chat) => setInstructionsChat(chat)}
          />
        </LazyBoundary>
      )}
      {instructionsChat && (
        <LazyBoundary onClose={() => setInstructionsChat(null)}>
          <ChatInstructionsSheet
            open={Boolean(instructionsChat)}
            chatId={instructionsChat.chatId}
            chatTitle={instructionsChat.title || "旁聊"}
            initialInstructions={instructionsChat.systemInstructions ?? null}
            initialPinnedIds={instructionsChat.pinnedKnowledgeIds ?? []}
            onClose={() => setInstructionsChat(null)}
            onSaved={() => {
              void refresh();
            }}
          />
        </LazyBoundary>
      )}

      {settings && companion && (
        <LazyBoundary onClose={() => setSettings(null)}>
          <SettingsScreen
            start={settings}
            onClose={() => setSettings(null)}
            onLogout={onLogout}
            onDraft={(text) => {
              setSettings(null);
              openTab("chat");
              setDraftRequest({ text, at: Date.now() });
            }}
            onTeach={() => {
              setSettings(null);
              openTab("chat");
              setTeachRequest(Date.now());
            }}
            onAppearance={() => {
              setSettings(null);
              openTab("chat");
              setAppearance(true);
            }}
            onRestored={() => {
              reloadLook();
              loadHelpers();
              void refresh();
              setBookmarksVersion((n) => n + 1);
            }}
          />
        </LazyBoundary>
      )}
      {appearance && (
        <LazyBoundary onClose={() => setAppearance(false)}>
          <AppearanceDock onDone={() => setAppearance(false)} />
        </LazyBoundary>
      )}
      {paletteOpen && companion && chatId && companion.onboarded && (
        <LazyBoundary onClose={() => setPaletteOpen(false)}>
          <CommandPalette
            token={token}
            activeChatId={shownId ?? chatId}
            activeChatTitle={session?.title || companion.name}
            sideChats={sideChats}
            helpers={helpersData?.helpers ?? []}
            canExport={Boolean(shownId)}
            onClose={() => setPaletteOpen(false)}
            onSelectTab={openTab}
            onSelectSideChat={(id) => {
              setSideChatId(id);
              setTab("chat");
            }}
            onNewSideChat={() => void newSideChat()}
            onSelectHelper={(helperId) => {
              const helper = helpersData?.helpers.find((h) => h.id === helperId);
              if (helper) {
                markSeen(helper.chat_id);
                setSideChatId(helper.chat_id);
                loadHelpers();
              }
            }}
            onOpenSettings={(page) => setSettings(page ?? "root")}
            onOpenAppearance={() => {
              openTab("chat");
              setAppearance(true);
            }}
            onOpenKnowledge={() => {
              openTab("creations");
              setCreationsSectionRequest({ section: "knowledge", at: Date.now() });
            }}
            onOpenBookmarks={() => setBookmarksOpen(true)}
            onPruneEmptyChats={() => void handlePruneEmptyChats()}
            emptySideChatCount={emptySideChatCount}
            onOpenMemory={() => {
              openTab("chat");
              setMemoryOpenRequest((n) => n + 1);
            }}
            onExportChat={(format) => void handleExportChat(shownId ?? chatId, session?.title || companion.name, format)}
            onUsePrompt={(text) => {
              setTab("chat");
              setDraftRequest({ text, chatId: shownId ?? chatId, at: Date.now() });
            }}
            onToggleTheme={() => {
              const mode = themeMode();
              const currentlyDark =
                mode === "dark" ||
                (mode === "system" &&
                  (document.documentElement.classList.contains("dark") ||
                    Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches)));
              setThemeMode(currentlyDark ? "light" : "dark");
            }}
            onJumpToHit={(hit) => {
              if (hit.chat_id === chatId) openTab("chat");
              else setSideChatId(hit.chat_id);
              if (hit.turn_id) setJumpRequest({ chatId: hit.chat_id, turnId: hit.turn_id, at: Date.now() });
              else setJumpRequest(null);
            }}
          />
        </LazyBoundary>
      )}
      {bookmarksOpen && companion && chatId && (
        <LazyBoundary onClose={() => setBookmarksOpen(false)}>
          <BookmarksSheet
            open={bookmarksOpen}
            onClose={() => setBookmarksOpen(false)}
            onBookmarksChanged={() => setBookmarksVersion((n) => n + 1)}
            onJumpToBookmark={(bookmark) => {
              if (bookmark.chat_id === chatId) openTab("chat");
              else setSideChatId(bookmark.chat_id);
              if (bookmark.turn_id) setJumpRequest({ chatId: bookmark.chat_id, turnId: bookmark.turn_id, at: Date.now() });
              else setJumpRequest(null);
            }}
          />
        </LazyBoundary>
      )}
      {actionError && (
        <div
          data-testid="shell-action-error"
          role="alert"
          className="c-float c-danger fixed left-1/2 top-4 z-50 flex w-[min(92vw,420px)] -translate-x-1/2 items-center gap-2 rounded-2xl py-1.5 pl-4 pr-1.5 text-[13.5px] shadow-lg"
        >
          <span className="min-w-0 flex-1">{actionError}</span>
          <button
            type="button"
            aria-label="关闭操作错误提示"
            onClick={() => setActionError(null)}
            className="c-pressable grid h-9 w-9 shrink-0 place-items-center rounded-full"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
    </CompanionAvatarContext.Provider>
    </PetLibraryProvider>
  );
}
