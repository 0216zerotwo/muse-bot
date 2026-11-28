import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, FileText, GitCompare, History, Loader2, RotateCcw } from "lucide-react";

import { useClient } from "@/providers/ClientProvider";

import {
  listCreationVersions,
  readCreationVersion,
  restoreCreationVersion,
  type CreationVersionReadPayload,
  type CreationVersionRestorePayload,
  type CreationVersionsPayload,
} from "./companion-api";
import { fileSize } from "./fileKinds";
import { MuseSheet } from "./muse/Sheet";
import { dayLabel } from "./presentation";

export interface DiffChangePart {
  value: string;
  added?: boolean;
  removed?: boolean;
}

export interface DiffRow {
  kind: "same" | "add" | "remove";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

/** Convert jsdiff `diffLines` parts into numbered diff rows with added/removed totals. */
export function buildDiffRows(parts: ReadonlyArray<DiffChangePart>): {
  rows: DiffRow[];
  addedCount: number;
  removedCount: number;
} {
  const rows: DiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let addedCount = 0;
  let removedCount = 0;

  for (const part of parts) {
    if (!part.value) continue;
    const lines = part.value.split("\n");
    if (lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    for (const text of lines) {
      if (part.added) {
        rows.push({ kind: "add", oldLine: null, newLine: newLine++, text });
        addedCount += 1;
      } else if (part.removed) {
        rows.push({ kind: "remove", oldLine: oldLine++, newLine: null, text });
        removedCount += 1;
      } else {
        rows.push({ kind: "same", oldLine: oldLine++, newLine: newLine++, text });
      }
    }
  }
  return { rows, addedCount, removedCount };
}

export function formatVersionSavedAt(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const date = new Date(ts);
  const clock = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${dayLabel(ts)} ${clock}`;
}

export interface CreationHistorySheetProps {
  open: boolean;
  creationId: string | null;
  title?: string;
  /** Live content to diff against; falls back to server `current_content`. */
  currentContent?: string;
  onClose: () => void;
  onRestored?: (payload: CreationVersionRestorePayload) => void;
}

/**
 * Lazy-loaded creation version history sheet.
 * Dynamically imports `diff` on demand so the entry bundle never pulls diffing code.
 */
export function CreationHistorySheet({
  open,
  creationId,
  title,
  currentContent,
  onClose,
  onRestored,
}: CreationHistorySheetProps) {
  const { client } = useClient();
  const [listData, setListData] = useState<CreationVersionsPayload | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [versionDetail, setVersionDetail] = useState<CreationVersionReadPayload | null>(null);
  const [readLoading, setReadLoading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<"diff" | "full">("diff");
  const [diffResult, setDiffResult] = useState<{ rows: DiffRow[]; addedCount: number; removedCount: number } | null>(
    null,
  );
  const [diffComputing, setDiffComputing] = useState(false);

  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const detailCacheRef = useRef<Map<string, CreationVersionReadPayload>>(new Map());
  const listReqRef = useRef(0);
  const readReqRef = useRef(0);

  const loadList = useCallback(async () => {
    if (!creationId) return;
    const seq = ++listReqRef.current;
    setListLoading(true);
    setListError(null);
    setRestoreError(null);
    try {
      const payload = await listCreationVersions(client, creationId);
      if (seq !== listReqRef.current) return;
      setListData(payload);
      setSelectedId((prev) => {
        if (prev && payload.versions.some((v) => v.version_id === prev)) return prev;
        return payload.versions[0]?.version_id ?? null;
      });
    } catch (err: unknown) {
      if (seq !== listReqRef.current) return;
      setListError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === listReqRef.current) setListLoading(false);
    }
  }, [client, creationId]);

  useEffect(() => {
    if (!open || !creationId) return;
    detailCacheRef.current.clear();
    setListData(null);
    setSelectedId(null);
    setVersionDetail(null);
    setDiffResult(null);
    setViewMode("diff");
    setRestoreError(null);
    void loadList();
  }, [open, creationId, loadList]);

  const loadVersion = useCallback(
    async (versionId: string) => {
      if (!creationId) return;
      const cached = detailCacheRef.current.get(versionId);
      if (cached) {
        setVersionDetail(cached);
        setReadError(null);
        setReadLoading(false);
        return;
      }
      const seq = ++readReqRef.current;
      setReadLoading(true);
      setReadError(null);
      try {
        const detail = await readCreationVersion(client, creationId, versionId);
        if (seq !== readReqRef.current) return;
        detailCacheRef.current.set(versionId, detail);
        setVersionDetail(detail);
      } catch (err: unknown) {
        if (seq !== readReqRef.current) return;
        setVersionDetail(null);
        setReadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === readReqRef.current) setReadLoading(false);
      }
    },
    [client, creationId],
  );

  useEffect(() => {
    if (!open || !creationId || !selectedId) {
      setVersionDetail(null);
      return;
    }
    void loadVersion(selectedId);
  }, [open, creationId, selectedId, loadVersion]);

  const targetCurrentContent = useMemo(
    () => currentContent ?? versionDetail?.current_content ?? listData?.current_content ?? "",
    [currentContent, listData?.current_content, versionDetail?.current_content],
  );

  useEffect(() => {
    if (!open || !versionDetail) {
      setDiffResult(null);
      return;
    }
    let cancelled = false;
    setDiffComputing(true);
    void import("diff")
      .then(({ diffLines }) => {
        if (cancelled) return;
        const parts = diffLines(versionDetail.content, targetCurrentContent);
        setDiffResult(buildDiffRows(parts));
      })
      .catch(() => {
        if (!cancelled) setDiffResult(null);
      })
      .finally(() => {
        if (!cancelled) setDiffComputing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, versionDetail, targetCurrentContent]);

  const handleRestore = async () => {
    if (!creationId || !selectedId || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const res = await restoreCreationVersion(client, creationId, selectedId);
      onRestored?.(res);
      onClose();
    } catch (err: unknown) {
      setRestoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
  };

  const versions = listData?.versions ?? [];
  const headerTitle = `版本历史 · ${listData?.title || title || "作品"}`;

  return (
    <MuseSheet
      open={open}
      onClose={() => {
        if (!restoring) onClose();
      }}
      title={headerTitle}
      footer={
        versions.length > 0 && selectedId ? (
          <div className="flex flex-col gap-2 pb-1">
            {restoreError && (
              <p className="c-danger text-[12.5px]" role="alert">
                恢复失败：{restoreError}
              </p>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={restoring}
                onClick={onClose}
                className="c-pressable min-h-11 flex-1 rounded-full text-[14.5px] font-medium disabled:opacity-50"
                style={{ background: "var(--c-fill)" }}
              >
                关闭
              </button>
              <button
                type="button"
                disabled={restoring || readLoading || !versionDetail}
                onClick={() => void handleRestore()}
                className="c-primary inline-flex min-h-11 flex-[1.4] items-center justify-center gap-1.5 rounded-full text-[14.5px] font-semibold disabled:opacity-50"
              >
                {restoring ? (
                  <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                ) : (
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                )}
                {restoring ? "正在恢复…" : "恢复此版本"}
              </button>
            </div>
          </div>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3 pb-2" data-testid="creation-history-sheet">
        {listLoading && !listData ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13.5px] c-muted" role="status">
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            正在读取历史版本…
          </div>
        ) : listError ? (
          <div className="c-card flex items-center gap-2.5 rounded-2xl p-3.5 text-[13px] c-danger" role="alert">
            <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">读取历史版本失败：{listError}</span>
            <button
              type="button"
              onClick={() => void loadList()}
              className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12px] font-semibold"
              style={{ background: "var(--c-fill)", color: "var(--c-text)" }}
            >
              重试
            </button>
          </div>
        ) : versions.length === 0 ? (
          <div className="c-card flex flex-col items-center gap-1.5 rounded-2xl px-4 py-8 text-center">
            <History className="c-muted h-7 w-7 opacity-60" aria-hidden="true" />
            <p className="text-[14.5px] font-medium">暂无历史版本</p>
            <p className="c-muted text-[12.5px]">原地保存更新作品时，旧版内容会自动快照并展示在这里。</p>
          </div>
        ) : (
          <>
            {/* Version timeline selector */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between px-0.5 text-[12px] c-muted">
                <span>共保留 {versions.length} 个历史快照（恢复前会自动备份当前版本）</span>
              </div>
              <div
                role="listbox"
                aria-label="选择历史版本"
                className="flex gap-2 overflow-x-auto pb-1"
              >
                {versions.map((ver, idx) => {
                  const active = ver.version_id === selectedId;
                  const versionNumber = versions.length - idx;
                  return (
                    <button
                      key={ver.version_id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => setSelectedId(ver.version_id)}
                      className="c-pressable flex shrink-0 flex-col items-start rounded-2xl border px-3 py-2 text-left transition-colors"
                      style={
                        active
                          ? {
                              background: "var(--c-accent-soft)",
                              borderColor: "var(--c-primary)",
                              color: "var(--c-text)",
                            }
                          : {
                              background: "var(--c-surface)",
                              borderColor: "var(--c-border)",
                            }
                      }
                    >
                      <span className="flex items-center gap-1.5 text-[13px] font-semibold">
                        <span
                          className="rounded-md px-1.5 py-0.5 font-mono text-[11px]"
                          style={
                            active
                              ? { background: "var(--c-primary)", color: "var(--c-primary-text)" }
                              : { background: "var(--c-fill)", color: "var(--c-text-muted)" }
                          }
                        >
                          v{versionNumber}
                        </span>
                        <span className="max-w-[140px] truncate">{ver.title || "历史快照"}</span>
                      </span>
                      <span className="c-muted mt-0.5 text-[11.5px] tabular-nums">
                        {formatVersionSavedAt(ver.saved_at)} · {fileSize(ver.size)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Diff / Full snapshot toggle & summary */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                role="tablist"
                aria-label="历史版本查看方式"
                className="inline-flex items-center rounded-full p-0.5"
                style={{ background: "var(--c-segment)" }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "diff"}
                  onClick={() => setViewMode("diff")}
                  className="inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium"
                  style={viewMode === "diff" ? { background: "var(--c-segment-on)", color: "var(--c-text)" } : undefined}
                >
                  <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />
                  行级对比
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "full"}
                  onClick={() => setViewMode("full")}
                  className="inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium"
                  style={viewMode === "full" ? { background: "var(--c-segment-on)", color: "var(--c-text)" } : undefined}
                >
                  <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                  旧版全文
                </button>
              </div>

              {diffResult && (
                <div className="flex items-center gap-1.5 text-[12px] tabular-nums" data-testid="creation-diff-summary">
                  {diffResult.addedCount === 0 && diffResult.removedCount === 0 ? (
                    <span className="c-muted inline-flex items-center gap-1">
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      与当前内容一致
                    </span>
                  ) : (
                    <>
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                        +{diffResult.addedCount}
                      </span>
                      <span className="rounded-full bg-rose-500/15 px-2 py-0.5 font-mono font-semibold text-rose-700 dark:text-rose-300">
                        -{diffResult.removedCount}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Content area */}
            {readLoading ? (
              <div className="c-card flex items-center justify-center gap-2 rounded-2xl py-10 text-[13px] c-muted" role="status">
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                正在读取所选版本内容…
              </div>
            ) : readError ? (
              <div className="c-card flex items-center gap-2 rounded-2xl p-3.5 text-[13px] c-danger" role="alert">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1">读取快照失败：{readError}</span>
                {selectedId && (
                  <button
                    type="button"
                    onClick={() => void loadVersion(selectedId)}
                    className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12px] font-semibold"
                    style={{ background: "var(--c-fill)", color: "var(--c-text)" }}
                  >
                    重试
                  </button>
                )}
              </div>
            ) : !versionDetail ? null : viewMode === "full" ? (
              <div
                data-testid="creation-history-full-view"
                className="c-card max-h-[45vh] overflow-auto rounded-2xl p-3 font-mono text-[12.5px] leading-relaxed"
              >
                <pre className="m-0 whitespace-pre-wrap break-words">{versionDetail.content}</pre>
              </div>
            ) : diffComputing && !diffResult ? (
              <div className="c-card flex items-center justify-center gap-2 rounded-2xl py-10 text-[13px] c-muted" role="status">
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                正在计算行级差异…
              </div>
            ) : diffResult ? (
              <div
                data-testid="creation-history-diff-view"
                className="c-card max-h-[45vh] overflow-auto rounded-2xl border font-mono text-[12px] leading-[1.6]"
                style={{ borderColor: "var(--c-border)" }}
              >
                <div
                  className="c-muted sticky top-0 flex items-center justify-between border-b px-3 py-1.5 text-[11px]"
                  style={{ background: "var(--c-surface)", borderColor: "var(--c-border)" }}
                >
                  <span>历史版本（红删）→ 当前版本（绿增）</span>
                </div>
                <div className="divide-y divide-transparent py-1">
                  {diffResult.rows.map((row, index) => (
                    <div
                      key={index}
                      data-diff-kind={row.kind}
                      className={
                        row.kind === "add"
                          ? "flex bg-emerald-500/12 text-emerald-900 dark:text-emerald-200"
                          : row.kind === "remove"
                            ? "flex bg-rose-500/12 text-rose-900 dark:text-rose-200"
                            : "flex"
                      }
                    >
                      <span className="c-muted w-9 shrink-0 select-none px-1.5 text-right text-[11px] opacity-65 tabular-nums">
                        {row.oldLine ?? ""}
                      </span>
                      <span className="c-muted w-9 shrink-0 select-none border-r px-1.5 text-right text-[11px] opacity-65 tabular-nums" style={{ borderColor: "var(--c-border)" }}>
                        {row.newLine ?? ""}
                      </span>
                      <span className="w-5 shrink-0 select-none text-center font-bold">
                        {row.kind === "add" ? "+" : row.kind === "remove" ? "-" : " "}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words pr-3">
                        {row.text || " "}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>
    </MuseSheet>
  );
}
