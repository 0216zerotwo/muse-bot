import { copyTextToClipboard } from "@/lib/clipboard";
import { fetchWithTimeout } from "@/lib/http";

import { androidShell } from "./android-shell";
import { downloadTextFile } from "./fileKinds";

export type ExportFormat = "md" | "html" | "json";

const EXPORT_MIME: Record<ExportFormat, string> = {
  md: "text/markdown;charset=utf-8",
  html: "text/html;charset=utf-8",
  json: "application/json;charset=utf-8",
};

export interface ExportThreadResult {
  content: string;
  /** Backward-compatible alias for `content`. */
  markdown: string;
  format: ExportFormat;
  filename: string;
  method: "android" | "download" | "clipboard";
}

/** Parse RFC 5987/legacy filename from Content-Disposition or synthesize a clean export filename. */
export function parseExportFilename(
  disposition: string | null,
  title: string | undefined,
  chatId: string,
  format: ExportFormat = "md",
): string {
  if (disposition) {
    const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)/i.exec(disposition);
    if (star?.[1]) {
      try {
        const decoded = decodeURIComponent(star[1].replace(/^["']|["']$/g, "")).trim();
        if (decoded) return decoded;
      } catch {
        // Fall through to plain filename / fallback.
      }
    }
    const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(disposition);
    const raw = (plain?.[1] ?? plain?.[2] ?? "").trim();
    if (raw) return raw;
  }
  const cleanTitle = (title ?? "").replace(/[\\/:*?"<>|\r\n\t]+/g, " ").trim().slice(0, 40);
  return `${cleanTitle || `chat-${chatId.slice(0, 8)}`}.${format}`;
}

/** Export a conversation as Markdown, standalone offline HTML, or JSON via Android bridge, browser download, or clipboard. */
export async function exportThread(
  token: string,
  chatId: string,
  options: { title?: string; format?: ExportFormat; mode?: "auto" | "download" | "copy" } = {},
): Promise<ExportThreadResult> {
  const format: ExportFormat = options.format ?? "md";
  const key = chatId.startsWith("websocket:") ? chatId : `websocket:${chatId}`;
  const res = await fetchWithTimeout(
    `/api/sessions/${encodeURIComponent(key)}/export?format=${encodeURIComponent(format)}`,
    { headers: { Authorization: `Bearer ${token}` }, credentials: "same-origin" },
    20_000,
  );
  if (!res.ok) {
    let message = `导出失败（HTTP ${res.status}）`;
    try {
      const payload = (await res.json()) as { error?: string };
      if (payload?.error) message = payload.error;
    } catch {
      // Keep status message for non-JSON error responses.
    }
    throw new Error(message);
  }

  const content = await res.text();
  const filename = parseExportFilename(res.headers.get("Content-Disposition"), options.title, chatId, format);
  const shareTitle = options.title?.trim() || filename.replace(/\.(?:md|html|json)$/i, "");
  const mime = EXPORT_MIME[format];
  const mode = options.mode ?? "auto";
  const android = androidShell();

  android?.haptic?.("light");

  if (mode === "copy") {
    await copyTextToClipboard(content);
    return { content, markdown: content, format, filename, method: "clipboard" };
  }

  if (android?.saveTextFile) {
    downloadTextFile(content, filename, mime);
    return { content, markdown: content, format, filename, method: "android" };
  }

  if (mode === "auto" && android?.shareText) {
    android.shareText(content, shareTitle);
    return { content, markdown: content, format, filename, method: "android" };
  }

  if (downloadTextFile(content, filename, mime)) {
    return { content, markdown: content, format, filename, method: "download" };
  }

  await copyTextToClipboard(content);
  return { content, markdown: content, format, filename, method: "clipboard" };
}
