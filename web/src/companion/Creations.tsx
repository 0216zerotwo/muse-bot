import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  BookPlus,
  Check,
  FileArchive,
  FileCode,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Loader2,
  Music,
  Play,
  Presentation,
  type LucideIcon,
} from "lucide-react";

import { useClient } from "@/providers/ClientProvider";

import {
  CREATIONS_CHANGED_EVENT,
  fetchCreations,
  hideCreation,
  importCreationToKnowledge,
  type Creation,
  type CreationKind,
  type CreationsPayload,
} from "./companion-api";
import { fileKind, isKnowledgeImportable, type FileKind } from "./fileKinds";
import { KnowledgeVault } from "./KnowledgeVault";
import { SkeletonGrid } from "./Skeleton";
import { PageTitle } from "./TabViews";
import { Viewer, type ViewerItem } from "./Viewer";

type Filter = "all" | CreationKind;
type VaultSection = "creations" | "knowledge";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "image", label: "图片" },
  { key: "video", label: "视频" },
  { key: "document", label: "文档" },
  { key: "audio", label: "音频" },
];

const EMPTY_TEXT: Record<Filter, string> = {
  all: "做好的图片、视频和文档都在这里",
  image: "还没有图片",
  video: "还没有视频",
  document: "还没有文档",
  audio: "还没有音频",
};

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** "今天", "昨天", "10月3日", or with the year when it is not this year. */
export function creationDay(iso: string, now = new Date()): string {
  const date = new Date(iso);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  if (date.getTime() >= start.getTime()) return "今天";
  if (date.getTime() >= start.getTime() - dayMs) return "昨天";
  const label = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? label : `${date.getFullYear()}年${label}`;
}

function extensionLabel(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : "文件";
}

/** 文件行图标的柔和类型色：低饱和底色 + 同色相图标，亮/暗两种主题下都清晰可辨。 */
type FileTone = "pdf" | "sheet" | "code" | "word" | "slides" | "text" | "web" | "audio" | "archive" | "other";

const TONE_HUE: Record<Exclude<FileTone, "other">, string> = {
  pdf: "#e5484d",
  sheet: "#30a46c",
  code: "#3e63dd",
  word: "#0090ff",
  slides: "#f76b15",
  text: "#8e4ec6",
  web: "#12a594",
  audio: "#d6409f",
  archive: "#a18072",
};

const TONE_ICON: Record<FileTone, LucideIcon> = {
  pdf: FileText,
  sheet: FileSpreadsheet,
  code: FileCode,
  word: FileText,
  slides: Presentation,
  text: FileText,
  web: Globe,
  audio: Music,
  archive: FileArchive,
  other: FileText,
};

const KIND_TONE: Partial<Record<FileKind, FileTone>> = {
  pdf: "pdf",
  table: "sheet",
  sheet: "sheet",
  code: "code",
  svg: "code",
  mermaid: "code",
  word: "word",
  slides: "slides",
  markdown: "text",
  text: "text",
  web: "web",
  audio: "audio",
  archive: "archive",
};

function fileTone(item: Pick<Creation, "kind" | "name">): FileTone {
  if (item.kind === "audio") return "audio";
  return KIND_TONE[fileKind(item.name)] ?? "other";
}

function fileToneStyle(tone: FileTone): { background: string; color: string } {
  if (tone === "other") return { background: "var(--c-accent-soft)", color: "var(--c-primary)" };
  const hue = TONE_HUE[tone];
  return { background: `color-mix(in srgb, ${hue} 14%, transparent)`, color: hue };
}

/** 选中分段的立体白卡阴影（轨道用 --c-segment，滑块用 --c-segment-on）。 */
const SEGMENT_ON_SHADOW = "shadow-[0_1px_2px_rgb(0_0_0/0.08),0_4px_12px_rgb(0_0_0/0.06)]";

export function appendUrlParam(rawUrl: string, key: string, value: string): string {
  const hashAt = rawUrl.indexOf("#");
  const base = hashAt >= 0 ? rawUrl.slice(0, hashAt) : rawUrl;
  const hash = hashAt >= 0 ? rawUrl.slice(hashAt) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`;
}

function toViewerItem(item: Creation): ViewerItem | null {
  if (!item.url) return null;
  return {
    key: item.id,
    kind: item.kind,
    url: item.url,
    name: item.name,
    title: item.title,
    caption: item.prompt && item.prompt !== item.title ? item.prompt : creationDay(item.created_at),
    downloadUrl: appendUrlParam(item.url, "download", "1"),
    creationId: item.id,
    versionCount: item.version_count ?? 0,
  };
}

/** Group consecutive items (already newest first) by day. */
function byDay(items: Creation[]): { day: string; items: Creation[] }[] {
  const groups: { day: string; items: Creation[] }[] = [];
  for (const item of items) {
    const day = creationDay(item.created_at);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(item);
    else groups.push({ day, items: [item] });
  }
  return groups;
}

/**
 * 资源库: top segmented switch between 「作品归档」 (pictures, videos, documents, audio)
 * and 「知识库」 (local SQLite FTS5 personal knowledge vault).
 */
export function CreationsView({
  active,
  sectionRequest,
  onQuoteToAsk,
}: {
  active: boolean;
  sectionRequest?: { section: VaultSection; at: number } | null;
  onQuoteToAsk?: (quote: string, prompt?: string) => void;
}) {
  const { client, token } = useClient();
  const [section, setSection] = useState<VaultSection>(() => sectionRequest?.section ?? "creations");
  useEffect(() => {
    if (sectionRequest) setSection(sectionRequest.section);
  }, [sectionRequest]);
  const [payload, setPayload] = useState<CreationsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [viewing, setViewing] = useState<number | null>(null);

  const [importingId, setImportingId] = useState<string | null>(null);
  const [importedIds, setImportedIds] = useState<ReadonlySet<string>>(new Set());
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchCreations(token)
      .then((next) => {
        setPayload(next);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [token]);

  useEffect(() => {
    if (active && section === "creations") load();
  }, [active, section, load]);

  useEffect(() => {
    const onChanged = () => {
      load();
    };
    window.addEventListener(CREATIONS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CREATIONS_CHANGED_EVENT, onChanged);
  }, [load]);

  const shown = useMemo(
    () => (payload?.items ?? []).filter((item) => item.url && (filter === "all" || item.kind === filter)),
    [payload, filter],
  );
  const viewerItems = useMemo(() => shown.map(toViewerItem).filter((item): item is ViewerItem => item !== null), [shown]);
  const total = payload?.items.length ?? 0;
  const filters = FILTERS.filter(({ key }) => key !== "audio" || (payload?.counts.audio ?? 0) > 0 || filter === "audio");

  const remove = useCallback(
    async (item: ViewerItem) => {
      setPayload(await hideCreation(client, item.key));
    },
    [client],
  );

  const importToKnowledge = useCallback(
    async (item: Creation) => {
      if (importingId) return;
      const alreadyImported = importedIds.has(item.id);
      setImportingId(item.id);
      setImportError(null);
      setImportNotice(null);
      try {
        const res = await importCreationToKnowledge(
          client,
          item.id,
          alreadyImported ? { replaceExisting: true } : {},
        );
        setImportedIds((prev) => new Set(prev).add(item.id));
        setImportNotice(
          alreadyImported
            ? `已覆盖更新知识库中的「${res.added.title}」（${res.added.chunk_count} 个分块）`
            : res.added.deduplicated
              ? `「${res.added.title}」已在知识库中，已同步更新`
              : `已将「${res.added.title}」加入知识库（${res.added.chunk_count} 个分块）`,
        );
      } catch (e: unknown) {
        setImportError(e instanceof Error ? e.message : String(e));
      } finally {
        setImportingId(null);
      }
    },
    [client, importedIds, importingId],
  );

  return (
    <div>
      <PageTitle title="资源库" />

      {/* Top Segmented Switch: 作品归档 | 知识库 */}
      <div className="px-4 pb-3.5">
        <div
          role="tablist"
          aria-label="资源库视图"
          data-testid="creations-section-tabs"
          className="grid grid-cols-2 gap-1 rounded-2xl p-1 shadow-[inset_0_1px_2px_rgb(0_0_0/0.06)]"
          style={{ background: "var(--c-segment)" }}
        >
          {(
            [
              { key: "creations", label: "作品归档" },
              { key: "knowledge", label: "知识库" },
            ] as const
          ).map(({ key, label }) => {
            const selected = section === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={selected}
                data-state={selected ? "active" : "inactive"}
                onClick={() => setSection(key)}
                className={`c-pressable min-h-10 rounded-[13px] text-[14px] font-semibold transition-[background-color,color,box-shadow] duration-200 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--c-primary)] ${
                  selected ? SEGMENT_ON_SHADOW : "hover:opacity-80"
                }`}
                style={
                  selected
                    ? { background: "var(--c-segment-on)", color: "var(--c-text)" }
                    : { color: "var(--c-text-muted)" }
                }
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {section === "knowledge" ? (
        <KnowledgeVault active={active && section === "knowledge"} onQuoteToAsk={onQuoteToAsk} />
      ) : (
        <>
          <div className="flex gap-2 overflow-x-auto px-4 pb-4" role="tablist" aria-label="按类型查看">
            {filters.map(({ key, label }) => {
              const count = key === "all" ? total : payload?.counts[key] ?? 0;
              const selected = filter === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setFilter(key)}
                  className="c-pressable min-h-11 shrink-0 rounded-full px-4 text-[14px]"
                  style={
                    selected
                      ? { background: "var(--c-text)", color: "var(--c-bg)" }
                      : { background: "var(--c-segment)", color: "var(--c-text)" }
                  }
                >
                  {label}
                  {payload && count > 0 && <span className="ml-1 opacity-60">{count}</span>}
                </button>
              );
            })}
          </div>

          {importNotice && (
            <div
              role="status"
              className="c-card mx-4 mb-3 flex items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-[13px]"
            >
              <Check className="h-4 w-4 shrink-0" style={{ color: "var(--c-online)" }} aria-hidden="true" />
              <span className="min-w-0 flex-1">{importNotice}</span>
              <button
                type="button"
                onClick={() => setSection("knowledge")}
                className="shrink-0 rounded-full px-2.5 py-1 text-[12px] font-semibold"
                style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
              >
                去查看
              </button>
            </div>
          )}

          {importError && (
            <div
              role="alert"
              className="c-card mx-4 mb-3 flex items-center gap-2 rounded-2xl px-3.5 py-2.5 text-[13px] c-danger"
            >
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">导入知识库失败：{importError}</span>
            </div>
          )}

          {error && !payload ? (
            <div className="c-card mx-4 flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
              <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="c-danger min-w-0 flex-1 text-sm">没能读取：{error}</span>
              <button
                type="button"
                onClick={load}
                className="c-pressable shrink-0 rounded-full px-3 py-1 text-[13px] font-semibold"
                style={{ background: "var(--c-fill)" }}
              >
                重试
              </button>
            </div>
          ) : !payload ? (
            <SkeletonGrid count={6} variant="media" label="正在读取作品" className="px-4" />
          ) : shown.length === 0 ? (
            <div className="flex flex-col items-center px-8 pt-10 text-center" data-testid="creations-empty-state">
              <span
                className="grid h-14 w-14 place-items-center rounded-2xl"
                style={{ background: "var(--c-fill)", color: "var(--c-primary)" }}
                aria-hidden="true"
              >
                <FolderOpen className="h-7 w-7" />
              </span>
              <p className="mt-4 text-[16px] font-medium">还没有作品</p>
              <p className="c-muted mt-1 text-[14px]">{EMPTY_TEXT[filter]}</p>
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {byDay(shown).map((group) => {
                const media = group.items.filter((item) => item.kind === "image" || item.kind === "video");
                const files = group.items.filter((item) => item.kind === "document" || item.kind === "audio");
                return (
                  <section key={group.day} aria-label={group.day}>
                    <h3 className="c-muted px-5 pb-2 text-[13px] font-medium">{group.day}</h3>
                    {media.length > 0 && (
                      <ul className="grid grid-cols-2 gap-2 px-4 sm:grid-cols-3" data-testid="creations-media-grid">
                        {media.map((item) => (
                          <li key={item.id}>
                            <MediaTile item={item} onOpen={() => setViewing(shown.indexOf(item))} />
                          </li>
                        ))}
                      </ul>
                    )}
                    {files.length > 0 && (
                      <ul
                        className={`c-card mx-4 overflow-hidden rounded-[18px] ${media.length ? "mt-2.5" : ""}`}
                        data-testid="creations-file-list"
                      >
                        {files.map((item) => (
                          <li key={item.id} className="border-b last:border-b-0" style={{ borderColor: "var(--c-border)" }}>
                            <FileRow
                              item={item}
                              onOpen={() => setViewing(shown.indexOf(item))}
                              canImport={item.kind === "document" && isKnowledgeImportable(item.name)}
                              importing={importingId === item.id}
                              imported={importedIds.has(item.id)}
                              onImport={() => void importToKnowledge(item)}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {viewing !== null && viewerItems.length > 0 && (
            <Viewer
              items={viewerItems}
              start={Math.min(viewing, viewerItems.length - 1)}
              onClose={() => setViewing(null)}
              onRemove={remove}
              onVersionRestored={(res) => setPayload({ items: res.items, counts: res.counts })}
            />
          )}
        </>
      )}
    </div>
  );
}

function MediaTile({ item, onOpen }: { item: Creation; onOpen: () => void }) {
  const isVideo = item.kind === "video";
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${isVideo ? "视频" : "图片"}：${item.title}`}
      data-testid="creations-media-tile"
      className="c-pressable group relative block aspect-square w-full overflow-hidden rounded-[14px] shadow-[0_1px_2px_rgb(0_0_0/0.06)] outline-none ring-1 ring-inset ring-[color:var(--c-border)] focus-visible:ring-2 focus-visible:ring-[color:var(--c-primary)]"
      style={{ background: "var(--c-segment)" }}
    >
      {/* Pictures: a small copy from the server (the originals are 1–2 MB each). */}
      {!isVideo ? (
        <>
          <img
            src={item.url ? appendUrlParam(item.url, "thumb", "1") : undefined}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
          />
          {/* Hover / keyboard-focus caption: a bottom gradient with the picture's title. */}
          <span
            data-testid="creations-media-caption"
            className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 via-black/30 to-transparent px-2 pb-1.5 pt-7 text-left text-white opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none"
            aria-hidden="true"
          >
            <span className="line-clamp-2 text-[12px] font-medium leading-snug [text-shadow:0_1px_2px_rgb(0_0_0/0.35)]">
              {item.title}
            </span>
          </span>
        </>
      ) : (
        <>
          {/* The first frame stands in for a thumbnail. */}
          <video
            src={`${item.url}#t=0.1`}
            preload="metadata"
            muted
            playsInline
            className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
          />
          {/* Videos look alike as a first frame (a look's motion clips most of all): its name
              underneath tells them apart, and the play mark stays out of the face. */}
          <span
            data-testid="creations-media-caption"
            className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/70 via-black/30 to-transparent px-2 pb-1.5 pt-6 text-left text-white"
            aria-hidden="true"
          >
            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-white/25 backdrop-blur-sm">
              <Play className="h-2.5 w-2.5" fill="currentColor" />
            </span>
            <span className="truncate text-[11.5px] font-medium leading-tight">{item.title.split("：")[0]}</span>
          </span>
        </>
      )}
    </button>
  );
}

function FileRow({
  item,
  onOpen,
  canImport,
  importing,
  imported,
  onImport,
}: {
  item: Creation;
  onOpen: () => void;
  canImport: boolean;
  importing: boolean;
  imported: boolean;
  onImport: () => void;
}) {
  const tone = fileTone(item);
  const Icon = TONE_ICON[tone];
  return (
    <div className="flex min-h-16 items-center gap-2 pr-3">
      <button
        type="button"
        onClick={onOpen}
        className="c-pressable flex min-h-16 min-w-0 flex-1 items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-[color:var(--c-fill)] motion-reduce:transition-none"
      >
        <span
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl ring-1 ring-inset ring-black/[0.04]"
          style={fileToneStyle(tone)}
          data-testid="creation-file-icon"
          data-tone={tone}
          aria-hidden="true"
        >
          <Icon className="h-5 w-5" strokeWidth={1.9} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-[15px] font-medium">{item.title}</span>
            {item.kind === "document" && (item.version_count ?? 0) > 0 && (
              <span
                data-testid="creation-version-badge"
                className="shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-semibold leading-none"
                style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
              >
                v{(item.version_count ?? 0) + 1}
              </span>
            )}
          </span>
          <span className="c-muted block truncate text-[13px]">
            {extensionLabel(item.name)} · {formatSize(item.size)}
          </span>
        </span>
      </button>
      {canImport && (
        <button
          type="button"
          disabled={importing}
          onClick={onImport}
          aria-label={imported ? `重新导入并覆盖「${item.title}」到知识库` : `将「${item.title}」加入知识库`}
          className="c-pressable inline-flex min-h-10 shrink-0 items-center gap-1 rounded-full px-3 text-[12px] font-medium disabled:opacity-50"
          style={
            imported
              ? { background: "var(--c-accent-soft)", color: "var(--c-primary)" }
              : { background: "var(--c-fill)", color: "var(--c-text)" }
          }
        >
          {importing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : imported ? (
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <BookPlus className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {importing ? "导入中…" : imported ? "更新入库" : "加入知识库"}
        </button>
      )}
    </div>
  );
}
