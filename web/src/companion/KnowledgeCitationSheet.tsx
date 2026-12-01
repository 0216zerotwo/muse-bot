import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, BookOpen, Check, Copy, Loader2, MessageSquareQuote } from "lucide-react";

import { copyTextToClipboard } from "@/lib/clipboard";
import { useClient } from "@/providers/ClientProvider";

import { readKnowledgeDocument, type KnowledgeDocumentDetail } from "./companion-api";
import { fileSize } from "./fileKinds";
import { MuseSheet } from "./muse/Sheet";

/**
 * Lazy-loaded modal sheet that fetches and displays original Knowledge Vault chunks
 * directly when the user clicks a `#knowledge:<docId>` citation link or source chip in chat.
 */
export function KnowledgeCitationSheet({
  docId,
  label,
  onClose,
  onQuoteToAsk,
}: {
  docId: string | null;
  label?: string;
  onClose: () => void;
  onQuoteToAsk?: (quote: string, prompt?: string) => void;
}) {
  const { client } = useClient();
  const [detail, setDetail] = useState<KnowledgeDocumentDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const seqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const loadDocument = useCallback(
    (targetId: string) => {
      const seq = ++seqRef.current;
      setDetail(null);
      setLoading(true);
      setError(null);
      void readKnowledgeDocument(client, targetId)
        .then((res) => {
          if (seq !== seqRef.current) return;
          setDetail(res);
        })
        .catch((err: unknown) => {
          if (seq !== seqRef.current) return;
          setError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (seq !== seqRef.current) return;
          setLoading(false);
        });
    },
    [client],
  );

  useEffect(() => {
    if (!docId) {
      seqRef.current += 1;
      setDetail(null);
      setLoading(false);
      setError(null);
      return;
    }
    loadDocument(docId);
  }, [docId, loadDocument]);

  useEffect(
    () => () => {
      seqRef.current += 1;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const copyChunk = (key: string, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
        copyTimerRef.current = null;
      }, 1_500);
    });
  };

  const title = detail?.document.title || label || "知识库原文分块";

  return (
    <MuseSheet open={docId !== null} onClose={onClose} title={title}>
      {docId && (
        <div className="flex flex-col gap-3 pb-3" data-testid="knowledge-citation-sheet">
          {detail?.document && (
            <div className="c-muted flex flex-wrap items-center gap-1.5 text-[12px]">
              <span
                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium"
                style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
              >
                <BookOpen className="h-3 w-3" aria-hidden="true" />
                {detail.document.collection || "默认"}
              </span>
              <span>{detail.document.filename}</span>
              <span>· {detail.chunks.length} 个分块</span>
              <span>· {fileSize(detail.document.size_bytes)}</span>
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[13.5px] c-muted" role="status">
              <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              正在加载原文分块…
            </div>
          ) : error ? (
            <div className="c-card flex items-center gap-2 rounded-2xl p-3.5 text-[13px] c-danger" role="alert">
              <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">读取知识库文档失败：{error}</span>
              <button
                type="button"
                onClick={() => loadDocument(docId)}
                className="c-pressable rounded-full px-3 py-1 text-[12px] font-semibold"
                style={{ background: "var(--c-fill)", color: "var(--c-text)" }}
              >
                重试
              </button>
            </div>
          ) : !detail || detail.chunks.length === 0 ? (
            <p className="c-muted py-8 text-center text-[13.5px]">该知识文档暂无可读分块</p>
          ) : (
            <ul className="flex flex-col gap-2.5" aria-label="知识库原文分块">
              {detail.chunks.map((chunk) => {
                const key = `cite:${docId}:${chunk.chunk_index}`;
                const isCopied = copiedKey === key;
                return (
                  <li
                    key={chunk.chunk_index}
                    data-testid="knowledge-citation-chunk"
                    className="c-card flex flex-col gap-2 rounded-2xl p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-[13px] font-semibold">
                        {chunk.heading || `第 ${chunk.chunk_index + 1} 段`}
                      </span>
                      <span className="c-muted shrink-0 text-[11px] tabular-nums">
                        分块 #{chunk.chunk_index + 1}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">
                      {chunk.content}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => copyChunk(key, chunk.content)}
                        className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12px] font-medium"
                        style={{ background: "var(--c-fill)" }}
                      >
                        {isCopied ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        {isCopied ? "已复制" : "复制片段"}
                      </button>
                      {onQuoteToAsk && (
                        <button
                          type="button"
                          onClick={() => {
                            const header = chunk.heading ? `[知识库 · ${title} / ${chunk.heading}]` : `[知识库 · ${title}]`;
                            const quote = `${header}\n${chunk.content.trim().slice(0, 600)}`;
                            onClose();
                            onQuoteToAsk(quote, `结合「${title}」的这段内容，`);
                          }}
                          className="c-primary inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12px] font-semibold"
                        >
                          <MessageSquareQuote className="h-3.5 w-3.5" aria-hidden="true" />
                          引用去提问
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </MuseSheet>
  );
}
