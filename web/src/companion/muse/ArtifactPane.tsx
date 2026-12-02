import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  BookmarkPlus,
  Check,
  Code2,
  Columns2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileText,
  Globe,
  History,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Minimize2,
  RotateCcw,
  Sparkles,
  Workflow,
  WrapText,
  X,
  type LucideIcon,
} from "lucide-react";

import { MarkdownText } from "@/components/MarkdownText";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useThemeValue } from "@/hooks/useTheme";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";

import { CREATIONS_CHANGED_EVENT, saveCreationArtifact } from "../companion-api";
import {
  artifactFormatForLanguage,
  artifactHtmlDocument,
  downloadFilenameForCode,
  downloadTextFile,
  svgPageDocument,
} from "../fileKinds";
import { useBackKey, useDialogFocus } from "../Screen";
import { useArtifact, type ArtifactItem, type ArtifactType } from "./ArtifactContext";

const LazyMermaidDiagram = lazy(() => import("@/components/MermaidDiagram"));
const LazyCreationHistorySheet = lazy(() =>
  import("../CreationHistorySheet").then((m) => ({ default: m.CreationHistorySheet })),
);

const TYPE_BADGE: Record<ArtifactType, string> = {
  html: "HTML",
  svg: "SVG",
  mermaid: "Mermaid",
  markdown: "Markdown",
  code: "代码",
};

/** 文件类型彩色微徽章：图标 + 低饱和底色，深浅色模式下都与正文混色保证可读。 */
const TYPE_TONE: Record<ArtifactType, { hue: string; Icon: LucideIcon }> = {
  html: { hue: "#e8590c", Icon: Globe },
  svg: { hue: "#7c3aed", Icon: ImageIcon },
  mermaid: { hue: "#0d9488", Icon: Workflow },
  markdown: { hue: "#2563eb", Icon: FileText },
  code: { hue: "#64748b", Icon: FileCode2 },
};

function toneStyle(hue: string) {
  return {
    background: `color-mix(in srgb, ${hue} 14%, transparent)`,
    color: `color-mix(in srgb, ${hue} 82%, var(--c-text))`,
  };
}

const PREVIEW_DEBOUNCE_MS = 250;

/** 桌面分屏画布宽度（占聊天+画布总宽的百分比），可拖拽 / 键盘调节并持久化。 */
export const ARTIFACT_WIDTH_STORAGE_KEY = "companion.artifact-width-pct";
export const ARTIFACT_WIDTH_MIN_PCT = 32;
export const ARTIFACT_WIDTH_MAX_PCT = 78;
const ARTIFACT_WIDTH_STEP_PCT = 4;
const ARTIFACT_WIDTH_DEFAULT_PCT = 46;
const ARTIFACT_WIDTH_SPLIT_DEFAULT_PCT = 56;
const ARTIFACT_WIDTH_EXPANDED_PCT = 72;

function clampWidthPct(value: number): number {
  return Math.min(ARTIFACT_WIDTH_MAX_PCT, Math.max(ARTIFACT_WIDTH_MIN_PCT, value));
}

function readStoredWidthPct(): number | null {
  try {
    const raw = window.localStorage.getItem(ARTIFACT_WIDTH_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? clampWidthPct(parsed) : null;
  } catch {
    return null;
  }
}

function writeStoredWidthPct(value: number | null): void {
  try {
    if (value === null) window.localStorage.removeItem(ARTIFACT_WIDTH_STORAGE_KEY);
    else window.localStorage.setItem(ARTIFACT_WIDTH_STORAGE_KEY, String(Math.round(value * 10) / 10));
  } catch {
    // 仅为本机偏好，存储不可用时静默降级。
  }
}

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
}

type PaneMode = "preview" | "edit" | "split";

type SaveState =
  | { status: "idle" }
  | { status: "saving" }
  | { status: "saved"; savedId: string; updated: boolean }
  | { status: "error"; message: string };

/**
 * Lazy-loaded interactive Artifact / Canvas pane.
 * - Desktop (`>= 1024px`): soft rounded side-pane next to the chat column (`>= 1280px` adds split edit/preview).
 * - Mobile / narrow (`< 1024px`): full-screen slide-up sheet overlay.
 */
export function ArtifactPane() {
  const ctx = useArtifact();
  const artifact = ctx?.artifact ?? null;
  if (!ctx || !artifact) return null;
  return (
    <ArtifactPaneContent
      artifact={artifact}
      onClose={ctx.closeArtifact}
      onRefine={ctx.refineArtifact}
      onRememberCreation={ctx.rememberSavedCreation}
    />
  );
}

/** Zero-dependency monospace live code editor with synchronized line numbers and 2-space Tab indentation. */
function LiveCodeEditor({
  filename,
  value,
  onChange,
  wrap,
  onToggleWrap,
}: {
  filename: string;
  value: string;
  onChange: (next: string) => void;
  wrap: boolean;
  onToggleWrap: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const lineCount = useMemo(() => Math.max(1, value.split("\n").length), [value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    const box = event.currentTarget;
    const start = box.selectionStart ?? 0;
    const end = box.selectionEnd ?? 0;

    if (event.shiftKey) {
      const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      if (value.slice(lineStart, lineStart + 2) === "  ") {
        const next = value.slice(0, lineStart) + value.slice(lineStart + 2);
        onChange(next);
        const nextStart = Math.max(lineStart, start - 2);
        const nextEnd = Math.max(lineStart, end - 2);
        window.requestAnimationFrame(() => {
          textareaRef.current?.setSelectionRange(nextStart, nextEnd);
        });
      }
      return;
    }

    const next = `${value.slice(0, start)}  ${value.slice(end)}`;
    onChange(next);
    const caret = start + 2;
    window.requestAnimationFrame(() => {
      textareaRef.current?.setSelectionRange(caret, caret);
    });
  };

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-om-border"
      style={{ background: "var(--c-surface)" }}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-om-border px-3 py-1.5 text-[12px]">
        <span className="c-muted truncate font-mono">{filename}</span>
        <div className="flex shrink-0 items-center gap-2">
          <span className="c-muted hidden text-[11px] tabular-nums sm:inline">
            {lineCount} 行 · {value.length} 字
          </span>
          <button
            type="button"
            aria-pressed={wrap}
            onClick={onToggleWrap}
            className={cn(
              "c-pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium",
              wrap ? "text-om-fg" : "c-muted",
            )}
            style={wrap ? { background: "var(--c-fill)" } : undefined}
          >
            <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
            自动换行
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {!wrap && (
          <div
            ref={gutterRef}
            aria-hidden="true"
            data-testid="artifact-line-numbers"
            className="c-muted shrink-0 select-none overflow-hidden border-r border-om-border px-2.5 py-3 text-right font-mono text-[12.5px] leading-[1.6] tabular-nums"
            style={{ background: "color-mix(in srgb, var(--c-fill) 45%, transparent)", minWidth: "2.75rem" }}
          >
            {Array.from({ length: lineCount }, (_, i) => (
              <div key={i + 1}>{i + 1}</div>
            ))}
          </div>
        )}
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onScroll={(event) => {
            if (gutterRef.current) {
              gutterRef.current.scrollTop = event.currentTarget.scrollTop;
            }
          }}
          wrap={wrap ? "soft" : "off"}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          aria-label="编辑画布源码"
          data-testid="artifact-code-editor"
          className={cn(
            "min-h-0 flex-1 resize-none bg-transparent px-3 py-3 font-mono text-[12.5px] leading-[1.6] text-om-fg outline-none",
            wrap ? "whitespace-pre-wrap break-words overflow-x-hidden" : "whitespace-pre overflow-x-auto",
          )}
        />
      </div>
    </div>
  );
}

function ArtifactPreviewStage({
  type,
  title,
  code,
  isDark,
  interactionLocked = false,
}: {
  type: ArtifactType;
  title: string;
  code: string;
  isDark: boolean;
  /** 拖拽调宽期间禁止 iframe 抢走指针事件。 */
  interactionLocked?: boolean;
}) {
  const htmlSrcDoc = useMemo(
    () => (type === "html" ? artifactHtmlDocument(code, isDark) : ""),
    [type, code, isDark],
  );
  const svgSrcDoc = useMemo(
    () => (type === "svg" ? svgPageDocument(code, isDark) : ""),
    [type, code, isDark],
  );

  if (type === "html") {
    return (
      <iframe
        title={`HTML 预览：${title}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={htmlSrcDoc}
        className={cn(
          "h-full w-full rounded-2xl border border-om-border bg-white",
          interactionLocked && "pointer-events-none select-none",
        )}
      />
    );
  }
  if (type === "svg") {
    return (
      <iframe
        title={`SVG 预览：${title}`}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={svgSrcDoc}
        className={cn(
          "h-full w-full rounded-2xl border border-om-border bg-transparent",
          interactionLocked && "pointer-events-none select-none",
        )}
      />
    );
  }
  if (type === "mermaid") {
    return (
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center gap-2 text-sm text-om-muted" role="status">
            <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            正在加载图表引擎…
          </div>
        }
      >
        <LazyMermaidDiagram code={code} interactive className="h-full" />
      </Suspense>
    );
  }
  return (
    <div
      className="c-bubble-text h-full overflow-y-auto overscroll-contain rounded-2xl border border-om-border px-5 py-4"
      style={{ background: "var(--c-surface)" }}
    >
      <MarkdownText>{code}</MarkdownText>
    </div>
  );
}

function resolveInitialPaneMode(artifact: ArtifactItem, canSplit: boolean): PaneMode {
  if (artifact.type === "code") return "edit";
  if (artifact.initialTab === "split") return canSplit ? "split" : "edit";
  if (artifact.initialTab === "source") return "edit";
  return "preview";
}

function notifyCreationsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CREATIONS_CHANGED_EVENT));
  }
}

function ArtifactPaneContent({
  artifact,
  onClose,
  onRefine,
  onRememberCreation,
}: {
  artifact: ArtifactItem;
  onClose: () => void;
  onRefine: (item: ArtifactItem, editedCode?: string) => void;
  onRememberCreation: (item: Pick<ArtifactItem, "id" | "type" | "language" | "title">, creationId: string) => void;
}) {
  const { client } = useClient();
  const isDesktop = useMediaQuery("(min-width: 1024px)", false);
  const canSplit = isDesktop;
  const isDark = useThemeValue() === "dark";
  const panelRef = useRef<HTMLDivElement>(null);

  const canPreview = artifact.type !== "code";
  const [mode, setMode] = useState<PaneMode>(() => resolveInitialPaneMode(artifact, canSplit));
  const [expanded, setExpanded] = useState(false);
  const [baselineCode, setBaselineCode] = useState(artifact.code);
  const [draftCode, setDraftCode] = useState(artifact.code);
  const [debouncedCode, setDebouncedCode] = useState(artifact.code);
  const [savedId, setSavedId] = useState<string | null>(() => artifact.creationId ?? null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);
  const [wrapSource, setWrapSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saveState, setSaveState] = useState<SaveState>({ status: "idle" });
  const copyTimerRef = useRef<number | null>(null);
  const [customWidthPct, setCustomWidthPct] = useState<number | null>(() => readStoredWidthPct());
  const [resizing, setResizing] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startPct: number; containerWidth: number } | null>(null);
  const saveShortcut = useMemo(() => (isApplePlatform() ? "⌘S" : "Ctrl S"), []);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const screenId = useBackKey(() => {
    if (!historyOpen) onClose();
  });
  useDialogFocus(panelRef, !isDesktop && !historyOpen, screenId);

  const latestCreationIdRef = useRef(artifact.creationId ?? null);
  latestCreationIdRef.current = artifact.creationId ?? null;
  const canSplitRef = useRef(canSplit);
  canSplitRef.current = canSplit;

  useEffect(() => {
    setMode(resolveInitialPaneMode(artifact, canSplitRef.current));
    setBaselineCode(artifact.code);
    setDraftCode(artifact.code);
    setDebouncedCode(artifact.code);
    setSavedId(latestCreationIdRef.current);
    setHistoryOpen(false);
    setRestoreNotice(null);
    setCopied(false);
    setSaveState({ status: "idle" });
  }, [artifact.id, artifact.code, artifact.type, artifact.initialTab]);

  useEffect(() => {
    if (artifact.creationId) {
      setSavedId(artifact.creationId);
    }
  }, [artifact.creationId]);

  useEffect(() => {
    if (!canSplit && mode === "split") {
      setMode("preview");
    }
  }, [canSplit, mode]);

  useEffect(() => {
    if (draftCode === debouncedCode) return;
    const timer = window.setTimeout(() => {
      setDebouncedCode(draftCode);
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftCode, debouncedCode]);

  const isDirty = draftCode !== baselineCode;

  const handleCodeChange = useCallback((next: string) => {
    setDraftCode(next);
    setRestoreNotice(null);
    setSaveState((prev) => (prev.status === "saved" || prev.status === "error" ? { status: "idle" } : prev));
  }, []);

  const handleRevert = useCallback(() => {
    setDraftCode(baselineCode);
    setDebouncedCode(baselineCode);
    setRestoreNotice(null);
    setSaveState((prev) => (prev.status === "saved" || prev.status === "error" ? { status: "idle" } : prev));
  }, [baselineCode]);

  const handleCopy = useCallback(() => {
    void copyTextToClipboard(draftCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1_500);
    });
  }, [draftCode]);

  const handleDownload = useCallback(() => {
    const filename = downloadFilenameForCode(artifact.language, artifact.title);
    const mime =
      artifact.type === "html"
        ? "text/html;charset=utf-8"
        : artifact.type === "svg"
          ? "image/svg+xml;charset=utf-8"
          : artifact.type === "markdown"
            ? "text/markdown;charset=utf-8"
            : "text/plain;charset=utf-8";
    downloadTextFile(draftCode, filename, mime);
  }, [artifact.language, artifact.title, artifact.type, draftCode]);

  const handleSave = useCallback(async () => {
    if (saveState.status === "saving") return;
    setSaveState({ status: "saving" });
    setRestoreNotice(null);
    try {
      const contentToSave = draftCode;
      const res = await saveCreationArtifact(client, {
        ...(savedId ? { id: savedId } : {}),
        title: artifact.title,
        content: contentToSave,
        format: artifactFormatForLanguage(artifact.language || artifact.type),
      });
      const nextId = res.saved_id || savedId || "";
      setBaselineCode(contentToSave);
      setSavedId(nextId || null);
      if (nextId) onRememberCreation(artifact, nextId);
      setSaveState({
        status: "saved",
        savedId: nextId,
        updated: Boolean(res.updated ?? savedId),
      });
      notifyCreationsChanged();
    } catch (err: unknown) {
      setSaveState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }, [artifact, client, draftCode, onRememberCreation, saveState.status, savedId]);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (historyOpen) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, historyOpen]);

  const handleRefine = useCallback(() => {
    onRefine(artifact, draftCode !== artifact.code ? draftCode : undefined);
    if (!isDesktop) onClose();
  }, [artifact, draftCode, isDesktop, onClose, onRefine]);

  const badgeText = artifact.type === "code" ? (artifact.language || "TEXT").toUpperCase() : TYPE_BADGE[artifact.type];
  const filename = downloadFilenameForCode(artifact.language, artifact.title);
  const effectiveMode: PaneMode = !canPreview ? "edit" : mode === "split" && !canSplit ? "preview" : mode;
  const tone = TYPE_TONE[artifact.type];
  const TypeIcon = tone.Icon;

  // ── 分屏宽度：自定义宽度优先，否则按视图给默认值；「宽屏展开」是 72% 预设 ──
  const baseWidthPct =
    customWidthPct ?? (effectiveMode === "split" ? ARTIFACT_WIDTH_SPLIT_DEFAULT_PCT : ARTIFACT_WIDTH_DEFAULT_PCT);
  const widthPct = expanded ? Math.max(ARTIFACT_WIDTH_EXPANDED_PCT, baseWidthPct) : baseWidthPct;

  useEffect(() => {
    if (resizing) return;
    writeStoredWidthPct(customWidthPct);
  }, [customWidthPct, resizing]);

  useEffect(() => {
    if (!resizing || typeof document === "undefined") return;
    const { cursor, userSelect } = document.body.style;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
    };
  }, [resizing]);

  const commitWidth = useCallback((next: number) => {
    setCustomWidthPct(clampWidthPct(next));
    setExpanded(false);
  }, []);

  const resetWidth = useCallback(() => {
    dragRef.current = null;
    setResizing(false);
    setCustomWidthPct(null);
    setExpanded(false);
  }, []);

  const handleResizeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      let next: number | null = null;
      // 分隔条位于画布左缘：向左移动 = 画布变宽，向右 = 变窄；Home/End 直达最小 / 最大值。
      if (event.key === "ArrowLeft") next = widthPct + ARTIFACT_WIDTH_STEP_PCT;
      else if (event.key === "ArrowRight") next = widthPct - ARTIFACT_WIDTH_STEP_PCT;
      else if (event.key === "Home") next = ARTIFACT_WIDTH_MIN_PCT;
      else if (event.key === "End") next = ARTIFACT_WIDTH_MAX_PCT;
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      commitWidth(next);
    },
    [commitWidth, widthPct],
  );

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const containerWidth = wrapperRef.current?.parentElement?.getBoundingClientRect().width ?? 0;
      if (!containerWidth) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // 某些环境（如合成事件）不支持 pointer capture，拖拽仍可在热区内进行。
      }
      dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startPct: widthPct, containerWidth };
      setResizing(true);
    },
    [widthPct],
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      commitWidth(drag.startPct + ((drag.startX - event.clientX) / drag.containerWidth) * 100);
    },
    [commitWidth],
  );

  const finishResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // 已自动释放。
    }
    setResizing(false);
  }, []);

  const saveLabel =
    saveState.status === "saving"
      ? "保存中…"
      : saveState.status === "saved"
        ? saveState.updated
          ? "已更新资源库"
          : "已存入资源库"
        : savedId
          ? "更新资源库"
          : "存入资源库";

  const segmentButtonClass = (active: boolean) =>
    cn(
      "relative inline-flex min-h-8 items-center gap-1 rounded-[10px] px-2.5 text-[12.5px] font-medium transition-[color,background-color,box-shadow] duration-200 motion-reduce:transition-none",
      active ? "text-om-fg" : "c-muted hover:text-om-fg",
    );
  const segmentActiveStyle = {
    background: "var(--c-segment-on)",
    color: "var(--c-text)",
    boxShadow: "0 1px 2px rgb(0 0 0 / 0.08), 0 3px 10px rgb(0 0 0 / 0.06), inset 0 1px 0 rgb(255 255 255 / 0.55)",
  };
  const capsuleClass =
    "c-pressable inline-flex min-h-9 items-center gap-1.5 rounded-full border border-om-border px-3 text-[12.5px] font-medium text-om-fg disabled:opacity-60";

  const inner = (
    <div
      ref={panelRef}
      tabIndex={isDesktop ? undefined : -1}
      role={isDesktop ? "complementary" : "dialog"}
      aria-modal={isDesktop ? undefined : true}
      aria-label={`画布：${artifact.title}`}
      data-artifact-pane="true"
      data-testid={isDesktop ? "artifact-pane-desktop" : "artifact-pane-sheet"}
      className={cn(
        "c-glass-panel flex min-h-0 flex-col overflow-hidden border border-om-border text-om-fg outline-none",
        isDesktop
          ? "h-full w-full rounded-[24px] shadow-[0_1px_2px_rgb(0_0_0/0.04),0_12px_40px_rgb(0_0_0/0.08)]"
          : "sheet-in relative h-[94dvh] w-full rounded-t-[28px] shadow-2xl",
      )}
    >
      {/* Header：类型徽章 + 标题 + 已修改暖点 | 视图分段控制器 | 宽屏 / 关闭 */}
      <header
        className="flex shrink-0 items-center gap-2 border-b border-om-border px-3.5 py-2.5 sm:px-4"
        style={!isDesktop ? { paddingTop: "max(0.75rem, env(safe-area-inset-top))" } : undefined}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-[12px]"
            style={toneStyle(tone.hue)}
          >
            <TypeIcon className="h-[18px] w-[18px]" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="truncate text-[15px] font-semibold leading-tight tracking-[-0.01em]">{artifact.title}</h2>
              {isDirty && (
                <span
                  data-testid="artifact-dirty-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                >
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ background: "var(--c-accent)", boxShadow: "0 0 0 3px color-mix(in srgb, var(--c-accent) 22%, transparent)" }}
                  />
                  已修改
                </span>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] leading-tight">
              <span
                data-testid="artifact-type-badge"
                className="shrink-0 rounded-[6px] px-1.5 py-px font-semibold tracking-wide"
                style={toneStyle(tone.hue)}
              >
                {badgeText}
              </span>
              <span className="c-muted truncate">{effectiveMode === "split" ? "实时分屏" : effectiveMode === "edit" ? "源码编辑" : "实时预览"}</span>
            </div>
          </div>
        </div>

        {isDirty && (
          <button
            type="button"
            onClick={handleRevert}
            className="c-pressable inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full border border-om-border px-2.5 text-[12px] font-medium"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            还原
          </button>
        )}

        {canPreview && (
          <div
            role="tablist"
            aria-label="画布视图切换"
            data-testid="artifact-mode-switch"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-[13px] p-[3px]"
            style={{ background: "var(--c-segment)", boxShadow: "inset 0 1px 2px rgb(0 0 0 / 0.06)" }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "preview"}
              onClick={() => setMode("preview")}
              className={segmentButtonClass(effectiveMode === "preview")}
              style={effectiveMode === "preview" ? segmentActiveStyle : undefined}
            >
              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
              预览
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "edit"}
              onClick={() => setMode("edit")}
              className={segmentButtonClass(effectiveMode === "edit")}
              style={effectiveMode === "edit" ? segmentActiveStyle : undefined}
            >
              <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
              编辑
            </button>
            {canSplit && (
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === "split"}
                onClick={() => setMode("split")}
                className={segmentButtonClass(effectiveMode === "split")}
                style={effectiveMode === "split" ? segmentActiveStyle : undefined}
              >
                <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                分屏
              </button>
            )}
          </div>
        )}

        {isDesktop && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-pressed={expanded}
            aria-label={expanded ? "退出宽屏" : "宽屏展开"}
            title={expanded ? "退出宽屏" : "宽屏展开"}
            data-testid="artifact-expand-toggle"
            className="c-pressable grid h-9 w-9 shrink-0 place-items-center rounded-full text-om-muted hover:text-om-fg"
          >
            {expanded ? <Minimize2 className="h-4 w-4" aria-hidden="true" /> : <Maximize2 className="h-4 w-4" aria-hidden="true" />}
          </button>
        )}

        <button
          type="button"
          onClick={onClose}
          aria-label="关闭画布"
          className="c-pressable grid h-9 w-9 shrink-0 place-items-center rounded-full text-om-muted hover:text-om-fg"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </header>

      {/* Canvas Body */}
      <div className="relative min-h-0 flex-1 overflow-hidden p-3">
        {effectiveMode === "split" && canPreview ? (
          <div data-testid="artifact-split-view" className="grid h-full min-h-0 grid-cols-2 gap-3">
            <LiveCodeEditor
              filename={filename}
              value={draftCode}
              onChange={handleCodeChange}
              wrap={wrapSource}
              onToggleWrap={() => setWrapSource((v) => !v)}
            />
            <div className="min-h-0 h-full overflow-hidden">
              <ArtifactPreviewStage
                type={artifact.type}
                title={artifact.title}
                code={debouncedCode}
                isDark={isDark}
                interactionLocked={resizing}
              />
            </div>
          </div>
        ) : effectiveMode === "preview" && canPreview ? (
          <ArtifactPreviewStage
            type={artifact.type}
            title={artifact.title}
            code={debouncedCode}
            isDark={isDark}
            interactionLocked={resizing}
          />
        ) : (
          <LiveCodeEditor
            filename={filename}
            value={draftCode}
            onChange={handleCodeChange}
            wrap={wrapSource}
            onToggleWrap={() => setWrapSource((v) => !v)}
          />
        )}
        {resizing && (
          // 拖拽期间覆盖整块画布，防止 iframe / 编辑器吞掉指针事件导致拖拽中断。
          <div data-testid="artifact-drag-shield" aria-hidden="true" className="absolute inset-0 z-10 cursor-col-resize" />
        )}
      </div>

      {/* Feedback Banner (save error / restore status) */}
      {saveState.status === "error" && (
        <div
          role="alert"
          className="mx-3 mb-2 flex items-center gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-[12.5px] c-danger"
        >
          <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">保存失败：{saveState.message}</span>
        </div>
      )}
      {restoreNotice && (
        <div
          role="status"
          className="mx-3 mb-2 flex items-center gap-2 rounded-2xl px-3 py-2 text-[12.5px]"
          style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
        >
          <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{restoreNotice}</span>
        </div>
      )}

      {/* Footer Actions：轻量图标胶囊 + 渐变主 CTA */}
      <footer
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-om-border px-3 py-2.5"
        style={!isDesktop ? { paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" } : undefined}
      >
        <button type="button" onClick={handleCopy} className={capsuleClass}>
          {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
          {copied ? "已复制" : "复制源码"}
        </button>

        <button type="button" onClick={handleDownload} className={capsuleClass}>
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          下载
        </button>

        <button
          type="button"
          disabled={saveState.status === "saving"}
          onClick={() => void handleSave()}
          title={`保存到资源库（${saveShortcut}）`}
          className={capsuleClass}
          style={
            saveState.status === "saved"
              ? { background: "var(--c-accent-soft)", color: "var(--c-primary)", borderColor: "transparent" }
              : undefined
          }
        >
          {saveState.status === "saving" ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : saveState.status === "saved" ? (
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {saveLabel}
          <kbd
            aria-hidden="true"
            data-testid="artifact-save-shortcut"
            className="c-muted ml-0.5 hidden rounded-[6px] border border-om-border px-1 py-px font-sans text-[10.5px] font-medium leading-none sm:inline-block"
          >
            {saveShortcut}
          </kbd>
        </button>

        {savedId && (
          <button type="button" onClick={() => setHistoryOpen(true)} className={capsuleClass}>
            <History className="h-3.5 w-3.5" aria-hidden="true" />
            版本历史
          </button>
        )}

        <button
          type="button"
          onClick={handleRefine}
          className="c-primary ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-full px-4 text-[13px] font-semibold transition-transform duration-150 active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100"
          style={{
            background:
              "linear-gradient(135deg, color-mix(in srgb, var(--c-accent) 88%, white) 0%, var(--c-primary) 100%)",
          }}
        >
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          让伙伴继续完善
        </button>
      </footer>
      {historyOpen && savedId && (
        <Suspense fallback={null}>
          <LazyCreationHistorySheet
            open={historyOpen}
            creationId={savedId}
            title={artifact.title}
            currentContent={draftCode}
            onClose={() => setHistoryOpen(false)}
            onRestored={(res) => {
              setBaselineCode(res.content);
              setDraftCode(res.content);
              setDebouncedCode(res.content);
              setSaveState({ status: "saved", savedId: res.restored_id || savedId, updated: true });
              setRestoreNotice("已恢复历史版本并同步到画布");
              notifyCreationsChanged();
            }}
          />
        </Suspense>
      )}
    </div>
  );

  if (isDesktop) {
    const roundedWidth = Math.round(widthPct);
    return (
      <div
        ref={wrapperRef}
        data-expanded={expanded ? "true" : "false"}
        data-resizing={resizing ? "true" : "false"}
        className={cn(
          "relative h-full min-w-[340px] shrink-0 p-3 pl-0",
          !resizing && "transition-[width] duration-200 motion-reduce:transition-none",
        )}
        style={{ width: `${widthPct}%` }}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整画布宽度"
          aria-valuemin={ARTIFACT_WIDTH_MIN_PCT}
          aria-valuemax={ARTIFACT_WIDTH_MAX_PCT}
          aria-valuenow={roundedWidth}
          aria-valuetext={`画布宽度 ${roundedWidth}%`}
          tabIndex={0}
          title="拖拽或用 ← → 调整画布宽度，双击复位"
          data-testid="artifact-resize-handle"
          data-dragging={resizing ? "true" : "false"}
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={finishResize}
          onPointerCancel={finishResize}
          onLostPointerCapture={finishResize}
          onDoubleClick={resetWidth}
          onKeyDown={handleResizeKeyDown}
          className="group/resize absolute inset-y-3 left-0 z-20 flex w-3 -translate-x-1/2 cursor-col-resize touch-none select-none items-center justify-center outline-none"
        >
          <span
            aria-hidden="true"
            className={cn(
              "h-12 w-1 rounded-full transition-[height,background-color,opacity,box-shadow] duration-150 motion-reduce:transition-none",
              resizing
                ? "h-20 opacity-100"
                : "opacity-45 group-hover/resize:h-16 group-hover/resize:opacity-90 group-focus-visible/resize:h-16 group-focus-visible/resize:!bg-[color:var(--c-primary)] group-focus-visible/resize:opacity-100 group-focus-visible/resize:shadow-[0_0_0_3px_color-mix(in_srgb,var(--c-primary)_30%,transparent)]",
            )}
            style={{ background: resizing ? "var(--c-primary)" : "var(--c-text-muted)" }}
          />
        </div>
        {inner}
      </div>
    );
  }

  return createPortal(
    <div className="companion">
      <div data-sheet className="fixed inset-0 z-50 flex items-end">
        <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" onClick={onClose} aria-hidden="true" />
        {inner}
      </div>
    </div>,
    document.body,
  );
}
