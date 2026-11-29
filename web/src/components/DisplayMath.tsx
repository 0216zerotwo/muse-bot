import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { copyTextToClipboard } from "@/lib/clipboard";

import "./DisplayMath.css";

export function DisplayMath({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [layout, setLayout] = useState({ scale: 1, height: 0 });
  const [latex, setLatex] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const update = () => {
      if (!frame.current || !content.current) return;
      const annotation = content.current.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ?? "";
      setLatex((prev) => (prev === annotation ? prev : annotation));
      const tag = content.current.querySelector<HTMLElement>(".katex-html > .tag");
      content.current.style.setProperty("--math-tag-width", `${tag?.offsetWidth ?? 0}px`);
      const width = content.current.offsetWidth;
      const scale = width ? Math.min(1, frame.current.clientWidth / width) : 1;
      const height = content.current.offsetHeight * scale;
      setLayout(previous => previous.scale === scale && previous.height === height ? previous : { scale, height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(frame.current!);
    observer.observe(content.current!);
    let cancelled = false;
    void document.fonts?.ready.then(() => { if (!cancelled) update(); });
    return () => { cancelled = true; observer.disconnect(); };
  }, [children]);

  const handleCopyLatex = useCallback(() => {
    const tex =
      latex ||
      content.current?.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim() ||
      "";
    if (!tex) return;
    void copyTextToClipboard(tex).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1_500);
    });
  }, [latex]);

  return (
    <span
      ref={frame}
      className="math-fit group"
      style={{ height: layout.height || undefined }}
      data-math-scale={layout.scale}
    >
      <span ref={content} className="math-fit-content" style={{ transform: `translateX(-50%) scale(${layout.scale})` }}>
        <span className="katex-display">{children}</span>
      </span>
      {latex && (
        <button
          type="button"
          onClick={handleCopyLatex}
          aria-label={copied ? "已复制 LaTeX" : "复制 LaTeX"}
          title={copied ? "已复制 LaTeX" : "复制 LaTeX"}
          className="math-copy-btn"
        >
          {copied ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
          <span>{copied ? "已复制" : "LaTeX"}</span>
        </button>
      )}
    </span>
  );
}
