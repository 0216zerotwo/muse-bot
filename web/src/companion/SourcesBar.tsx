import { BookOpen, ExternalLink, Globe } from "lucide-react";
import { useContext, useState } from "react";

import { KnowledgePreviewContext, parseKnowledgeHref } from "@/components/WebLink";
import type { CitationSource } from "@/lib/types";

import { MuseSheet } from "./muse/Sheet";

const MAX_INLINE_CHIPS = 4;

export function isKnowledgeSource(source: CitationSource): boolean {
  return source.url.startsWith("#knowledge:") || (source.domain?.startsWith("知识库") ?? false);
}

export function knowledgeSourceDocId(source: CitationSource): string | null {
  return parseKnowledgeHref(source.url);
}

export function isSafeHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

export function sourceDomainLabel(source: CitationSource): string {
  if (source.domain?.trim()) return source.domain.trim();
  if (isKnowledgeSource(source)) return "知识库";
  if (isSafeHttpUrl(source.url)) {
    try {
      return new URL(source.url).hostname.replace(/^www\./, "");
    } catch {
      return source.title;
    }
  }
  return source.title;
}

function sourceBadgeNumber(source: CitationSource, index: number): number {
  return typeof source.id === "number" && Number.isFinite(source.id) && source.id > 0 ? source.id : index + 1;
}

const SOURCE_BADGE_TONES = [
  "#c2590a",
  "#2563eb",
  "#059669",
  "#7c3aed",
  "#be185d",
] as const;

function sourceToneColor(num: number): string {
  return SOURCE_BADGE_TONES[(Math.max(1, num) - 1) % SOURCE_BADGE_TONES.length];
}

function sourceDomainInitial(domain: string): string {
  const cleaned = domain.replace(/^www\./i, "").trim();
  const ch = cleaned[0];
  return ch ? ch.toUpperCase() : "W";
}

function SourceOriginGlyph({
  knowledge,
  domain,
  tone,
  size = "sm",
}: {
  knowledge: boolean;
  domain: string;
  tone: string;
  size?: "xs" | "sm";
}) {
  const dims = size === "xs" ? "h-4 w-4 text-[9.5px]" : "h-4.5 w-4.5 text-[10px]";
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold ${dims}`}
      style={{
        background: knowledge
          ? "var(--c-accent-soft)"
          : `color-mix(in oklab, ${tone} 15%, var(--c-surface))`,
        color: knowledge ? "var(--c-primary)" : tone,
      }}
      aria-hidden="true"
    >
      {knowledge ? (
        <BookOpen className={size === "xs" ? "h-2.5 w-2.5" : "h-2.5 w-2.5"} />
      ) : (
        sourceDomainInitial(domain)
      )}
    </span>
  );
}

/**
 * Perplexity-style compact source citation pills rendered under a reply,
 * paired with a full details drawer grouped by Knowledge Vault vs Web sources
 * and one-click preview of `#knowledge:<docId>` original chunks.
 */
export function SourcesBar({
  sources,
  onOpenKnowledgeDoc,
}: {
  sources: CitationSource[];
  onOpenKnowledgeDoc?: (docId: string, title?: string) => void;
}) {
  const contextOpenKnowledge = useContext(KnowledgePreviewContext);
  const openKnowledge = onOpenKnowledgeDoc ?? contextOpenKnowledge;
  const [sheetOpen, setSheetOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);

  if (!sources.length) return null;

  const openDetails = (index: number | null = null) => {
    setFocusedIndex(index);
    setSheetOpen(true);
  };

  const inlineSources = sources.slice(0, MAX_INLINE_CHIPS);
  const knowledgeItems = sources
    .map((source, index) => ({ source, index }))
    .filter(({ source }) => isKnowledgeSource(source));
  const webItems = sources
    .map((source, index) => ({ source, index }))
    .filter(({ source }) => !isKnowledgeSource(source));

  const renderDetailGroup = (
    heading: string,
    items: Array<{ source: CitationSource; index: number }>,
    knowledge: boolean,
  ) => {
    if (!items.length) return null;
    return (
      <section className="flex flex-col gap-2">
        <div className="c-muted flex items-center gap-1.5 px-1 text-[12px] font-semibold">
          {knowledge ? <BookOpen className="h-3.5 w-3.5" aria-hidden="true" /> : <Globe className="h-3.5 w-3.5" aria-hidden="true" />}
          <span>{heading}</span>
        </div>
        <ul className="flex flex-col gap-2">
          {items.map(({ source, index }) => {
            const num = sourceBadgeNumber(source, index);
            const tone = sourceToneColor(num);
            const domain = sourceDomainLabel(source);
            const safeUrl = isSafeHttpUrl(source.url) ? source.url : null;
            const docId = knowledge ? knowledgeSourceDocId(source) : null;
            const focused = focusedIndex === index;
            return (
              <li
                key={`${source.url || source.title}-${index}`}
                className={`c-card rounded-2xl px-3.5 py-2.5 ${
                  focused ? "ring-2 ring-[var(--c-primary)]" : ""
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <span
                    className="mt-0.5 inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums"
                    style={{
                      background: `color-mix(in oklab, ${tone} 15%, transparent)`,
                      color: tone,
                    }}
                  >
                    {num}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <SourceOriginGlyph knowledge={knowledge} domain={domain} tone={tone} size="xs" />
                      <span className="c-muted truncate text-[11.5px] font-medium">{domain}</span>
                      {safeUrl && (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ml-auto inline-flex shrink-0 items-center gap-1 text-[12px] font-medium"
                          style={{ color: "var(--c-primary)" }}
                        >
                          打开
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      )}
                      {docId && openKnowledge && (
                        <button
                          type="button"
                          onClick={() => {
                            setSheetOpen(false);
                            openKnowledge(docId, source.title);
                          }}
                          className="ml-auto inline-flex shrink-0 items-center gap-1 text-[12px] font-medium hover:underline"
                          style={{ color: "var(--c-primary)" }}
                        >
                          <BookOpen className="h-3 w-3" aria-hidden="true" />
                          查看原文分块
                        </button>
                      )}
                    </div>
                    <p className="mt-0.5 text-[14px] font-medium leading-snug">{source.title}</p>
                    {source.snippet && (
                      <p className="c-muted mt-1 line-clamp-4 text-[12.5px] leading-relaxed">{source.snippet}</p>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    );
  };

  const stackPreview = sources.slice(0, 3);

  return (
    <div className="mt-1 flex max-w-[92%] flex-wrap items-center gap-1.5 px-0.5 sm:max-w-[88%]" aria-label="参考来源">
      {inlineSources.map((source, index) => {
        const num = sourceBadgeNumber(source, index);
        const tone = sourceToneColor(num);
        const domain = sourceDomainLabel(source);
        const knowledge = isKnowledgeSource(source);
        const docId = knowledgeSourceDocId(source);
        const pillClass =
          "c-card c-card-interactive c-pressable inline-flex max-w-[196px] items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12px] leading-none";
        const content = (
          <>
            <span
              className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums"
              style={{
                background: `color-mix(in oklab, ${tone} 16%, transparent)`,
                color: tone,
              }}
            >
              {num}
            </span>
            <SourceOriginGlyph knowledge={knowledge} domain={domain} tone={tone} size="xs" />
            <span className="truncate font-medium">{domain}</span>
          </>
        );
        if (!knowledge && isSafeHttpUrl(source.url)) {
          return (
            <a
              key={`${source.url}-${index}`}
              href={source.url}
              target="_blank"
              rel="noopener noreferrer"
              title={source.title}
              aria-label={`[${num}] ${domain}：${source.title}`}
              className={pillClass}
            >
              {content}
            </a>
          );
        }
        return (
          <button
            key={`${source.url || source.title}-${index}`}
            type="button"
            title={source.title}
            aria-label={`[${num}] ${domain}：${source.title}`}
            onClick={() => {
              if (docId && openKnowledge) {
                openKnowledge(docId, source.title);
              } else {
                openDetails(index);
              }
            }}
            className={pillClass}
          >
            {content}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => openDetails(null)}
        className="c-muted c-pressable inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[12px] font-medium transition-colors"
        style={{ background: "var(--c-fill)", borderColor: "var(--c-border)" }}
      >
        <span data-testid="sources-stack-avatars" className="flex items-center -space-x-1.5" aria-hidden="true">
          {stackPreview.map((source, idx) => {
            const num = sourceBadgeNumber(source, idx);
            const tone = sourceToneColor(num);
            const domain = sourceDomainLabel(source);
            const knowledge = isKnowledgeSource(source);
            return (
              <span
                key={`${source.url || source.title}-stack-${idx}`}
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-semibold ring-1 ring-[var(--c-surface)]"
                style={{
                  background: knowledge
                    ? "var(--c-accent-soft)"
                    : `color-mix(in oklab, ${tone} 18%, var(--c-surface))`,
                  color: knowledge ? "var(--c-primary)" : tone,
                }}
              >
                {knowledge ? <BookOpen className="h-2.5 w-2.5" /> : sourceDomainInitial(domain)}
              </span>
            );
          })}
        </span>
        <span>查看全部 {sources.length} 个来源</span>
      </button>

      <MuseSheet open={sheetOpen} onClose={() => setSheetOpen(false)} title={`参考来源（${sources.length}）`}>
        <div className="flex flex-col gap-4 pb-2">
          {renderDetailGroup("知识库条目", knowledgeItems, true)}
          {renderDetailGroup("网页来源", webItems, false)}
        </div>
      </MuseSheet>
    </div>
  );
}
