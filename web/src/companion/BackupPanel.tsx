import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileJson,
  Loader2,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { useRef, useState } from "react";

import { useClient } from "@/providers/ClientProvider";

import { androidShell } from "./android-shell";
import {
  applyProfileImport,
  exportProfileBackup,
  previewProfileImport,
  PROFILE_BACKUP_SECTIONS,
  type ProfileBackupDocument,
  type ProfileBackupSection,
  type ProfileImportApplyResult,
  type ProfileImportPreviewResult,
} from "./companion-api";
import { downloadTextFile } from "./fileKinds";
import { Segmented } from "./Menu";

const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const SECTION_META: Record<ProfileBackupSection, { label: string; detail: string }> = {
  companion: { label: "伙伴人设与偏好", detail: "名字、语气、SOUL.md、外观与时区" },
  memory: { label: "长期记忆与置顶", detail: "USER.md、MEMORY.md 与置顶记忆" },
  skills: { label: "自建技能", detail: "用户创建或教会的技能（不含内置）" },
  helpers: { label: "帮手配置", detail: "帮手名称、职责、做事要求与习惯" },
  snippets: { label: "快捷提示词", detail: "全部 /指令 提示词模板" },
  goals: { label: "长期目标", detail: "目标清单与阶段步骤" },
  bookmarks: { label: "跨会话收藏夹", detail: "精选消息收藏与备注标签" },
  routines: { label: "主动关心与动态", detail: "早报时间、免打扰时段与动态偏好" },
};

const FORBIDDEN_TOP_KEYS = new Set([
  "api_key",
  "api_keys",
  "private_key",
  "secrets",
  "vault",
  "env",
  "devices",
  "auth",
  "tokens",
]);

function formatBackupFilename(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `muse-profile-${y}-${m}-${d}.json`;
}

function sectionLabel(key: string): string {
  return (SECTION_META as Record<string, { label: string }>)[key]?.label ?? key;
}

/** 设置 → 备份与迁移: zero-secret sanitized profile backup export & dry-run import restore. */
export function BackupPanel({ onRestored }: { onRestored?: () => void }) {
  const { client, token } = useClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [selected, setSelected] = useState<ProfileBackupSection[]>([...PROFILE_BACKUP_SECTIONS]);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSummary, setExportSummary] = useState<{
    filename: string;
    viaAndroid: boolean;
    doc: ProfileBackupDocument;
  } | null>(null);

  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importData, setImportData] = useState<Record<string, unknown> | null>(null);
  const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
  const [preview, setPreview] = useState<ProfileImportPreviewResult | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [applied, setApplied] = useState<ProfileImportApplyResult | null>(null);

  const toggleSection = (section: ProfileBackupSection) => {
    setSelected((prev) =>
      prev.includes(section) ? prev.filter((item) => item !== section) : [...prev, section],
    );
  };

  const handleExport = async () => {
    if (selected.length === 0 || exporting) return;
    setExporting(true);
    setExportError(null);
    setExportSummary(null);
    try {
      const doc = await exportProfileBackup(token, selected);
      const filename = formatBackupFilename();
      const jsonStr = `${JSON.stringify(doc, null, 2)}\n`;
      const android = androidShell();
      let viaAndroid = false;
      if (android?.saveTextFile) {
        android.saveTextFile(jsonStr, filename, "application/json");
        viaAndroid = true;
      } else {
        downloadTextFile(jsonStr, filename, "application/json;charset=utf-8");
      }
      setExportSummary({ filename, viaAndroid, doc });
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  };

  const runPreview = async (parsed: Record<string, unknown>, mode: "merge" | "replace") => {
    setPreviewing(true);
    setImportError(null);
    setApplied(null);
    try {
      const result = await previewProfileImport(client, parsed, { mode });
      setPreview(result);
    } catch (e) {
      setPreview(null);
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setPreviewing(false);
    }
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setImportError(null);
    setApplied(null);
    setPreview(null);
    setImportData(null);
    setImportFileName(file.name);

    if (file.size > MAX_IMPORT_BYTES) {
      setImportError("备份文件超过 5 MB 上限，请确认是否选择了正确的个人档案 JSON。");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setImportError("无法解析该 JSON 文件，请确认文件内容完整且为 UTF-8 JSON。");
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setImportError("备份文件格式不正确，应为个人档案 JSON 对象。");
      return;
    }

    const record = parsed as Record<string, unknown>;
    const forbidden = Object.keys(record).find((k) => FORBIDDEN_TOP_KEYS.has(k.toLowerCase()));
    if (forbidden) {
      setImportError(`检测到疑似敏感密钥字段「${forbidden}」，已安全拦截。请勿上传 .env 或凭据文件。`);
      return;
    }
    if (record.schema !== "musebot.profile.v1") {
      setImportError("不支持的备份协议版本（需要 schema: musebot.profile.v1）。");
      return;
    }

    setImportData(record);
    await runPreview(record, importMode);
  };

  const handleModeChange = (nextMode: "merge" | "replace") => {
    setImportMode(nextMode);
    if (importData) {
      void runPreview(importData, nextMode);
    }
  };

  const handleApply = async () => {
    if (!importData || !preview || applying) return;
    setApplying(true);
    setImportError(null);
    try {
      const result = await applyProfileImport(client, importData, {
        mode: importMode,
        sections: preview.available_sections,
      });
      setApplied(result);
      onRestored?.();
    } catch (e) {
      setImportError(e instanceof Error ? e.message : String(e));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="flex flex-col gap-5" data-testid="backup-panel">
      {/* Green security shield banner */}
      <section
        data-testid="backup-security-shield"
        className="c-card flex items-start gap-3 rounded-2xl border p-4"
        style={{
          borderColor: "color-mix(in srgb, var(--c-online) 38%, transparent)",
          background: "color-mix(in srgb, var(--c-online) 9%, var(--c-surface))",
        }}
      >
        <span
          className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-full"
          style={{ background: "color-mix(in srgb, var(--c-online) 18%, transparent)", color: "var(--c-online)" }}
          aria-hidden="true"
        >
          <ShieldCheck className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold" style={{ color: "var(--c-online)" }}>
            100% 零密钥物理隔离保护
          </p>
          <p className="c-muted mt-1 text-[13px] leading-relaxed">
            个人档案导出采用严格白名单机制，物理隔离 <code className="font-mono">.env</code>、API 密钥、安全保险箱（<code className="font-mono">vault</code>）、设备登录 Token（<code className="font-mono">devices.json</code> / <code className="font-mono">auth.json</code>）与 MCP 凭据，并对导出文本执行自动脱敏核验。
          </p>
        </div>
      </section>

      {/* Export section */}
      <section className="c-card flex flex-col gap-3.5 rounded-2xl p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[16px] font-semibold">导出脱敏个人档案</h3>
            <p className="c-muted text-[12.5px]">选择要打包迁移的模块，生成可跨设备恢复的 JSON 快照</p>
          </div>
          <button
            type="button"
            onClick={() =>
              setSelected(
                selected.length === PROFILE_BACKUP_SECTIONS.length ? ["companion", "memory", "snippets"] : [...PROFILE_BACKUP_SECTIONS],
              )
            }
            className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12px] font-medium"
            style={{ background: "var(--c-fill)" }}
          >
            {selected.length === PROFILE_BACKUP_SECTIONS.length ? "仅选核心" : "全选"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="group" aria-label="选择导出模块">
          {PROFILE_BACKUP_SECTIONS.map((key) => {
            const checked = selected.includes(key);
            const meta = SECTION_META[key];
            return (
              <label
                key={key}
                className="flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 transition-colors"
                style={{
                  borderColor: checked ? "var(--c-primary)" : "var(--c-border)",
                  background: checked ? "color-mix(in srgb, var(--c-primary) 8%, transparent)" : undefined,
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleSection(key)}
                  className="mt-1 h-4 w-4 accent-[var(--c-primary)]"
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-[14px] font-medium leading-snug">{meta.label}</span>
                  <span className="c-muted block text-[12px] leading-snug">{meta.detail}</span>
                </span>
              </label>
            );
          })}
        </div>

        {exportError && (
          <div className="flex items-center gap-2 text-[13px]" role="alert">
            <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="c-danger">{exportError}</span>
          </div>
        )}

        <button
          type="button"
          disabled={selected.length === 0 || exporting}
          onClick={() => void handleExport()}
          className="c-primary inline-flex min-h-11 items-center justify-center gap-2 rounded-full text-[15px] font-semibold disabled:opacity-40"
        >
          {exporting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
          {exporting ? "正在脱敏打包…" : `一键导出备份（${selected.length} 个模块）`}
        </button>

        {exportSummary && (
          <div
            data-testid="backup-export-result"
            className="flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-[13px]"
            style={{ background: "var(--c-fill)" }}
            role="status"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" style={{ color: "var(--c-online)" }} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">
                已{exportSummary.viaAndroid ? "调起系统保存/分享" : "下载"}：<code className="font-mono">{exportSummary.filename}</code>
              </p>
              <p className="c-muted mt-0.5 text-[12px]">
                {exportSummary.doc.security.zero_secrets_verified ? "已通过零密钥安全核验" : "已完成脱敏处理"}
                {exportSummary.doc.security.scrubbed_count > 0
                  ? ` · 自动脱敏 ${exportSummary.doc.security.scrubbed_count} 处敏感片段`
                  : ""}
              </p>
            </div>
          </div>
        )}
      </section>

      {/* Import & restore section */}
      <section className="c-card flex flex-col gap-3.5 rounded-2xl p-4">
        <div>
          <h3 className="text-[16px] font-semibold">导入备份并恢复</h3>
          <p className="c-muted text-[12.5px]">先解析预览各模块条数，再确认合并导入或覆盖恢复；自建技能会强制经过安全扫描</p>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".json,application/json"
          aria-label="选择个人档案备份 JSON 文件"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            void handleFileSelected(file);
          }}
        />

        <button
          type="button"
          disabled={previewing || applying}
          onClick={() => fileInputRef.current?.click()}
          className="c-pressable flex min-h-12 items-center justify-center gap-2 rounded-2xl border border-dashed px-4 text-[14.5px] font-medium disabled:opacity-50"
          style={{ borderColor: "var(--c-border)", background: "var(--c-fill)" }}
        >
          {previewing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Upload className="h-4 w-4" aria-hidden="true" />}
          {importFileName ? `已选择：${importFileName}（重新选择）` : "选择 .json 备份文件"}
        </button>

        {importError && (
          <div className="flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-[13px]" style={{ background: "var(--c-fill)" }} role="alert">
            <AlertCircle className="c-danger mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="c-danger">{importError}</span>
          </div>
        )}

        {preview && (
          <div data-testid="backup-import-preview" className="flex flex-col gap-3 rounded-2xl border p-3.5" style={{ borderColor: "var(--c-border)" }}>
            <div className="flex items-center gap-2">
              <FileJson className="h-4 w-4 shrink-0" style={{ color: "var(--c-primary)" }} aria-hidden="true" />
              <span className="text-[14.5px] font-semibold">导入预览（共 {preview.available_sections.length} 个模块）</span>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {preview.available_sections.map((sec) => {
                const count = preview.counts[sec];
                return (
                  <div
                    key={sec}
                    className="rounded-xl px-3 py-2"
                    style={{ background: "var(--c-fill)" }}
                  >
                    <p className="c-muted truncate text-[12px]">{sectionLabel(sec)}</p>
                    <p className="mt-0.5 text-[15px] font-semibold tabular-nums">
                      {typeof count === "number" ? `${count} 项` : "已包含"}
                    </p>
                  </div>
                );
              })}
            </div>

            {preview.warnings.length > 0 && (
              <ul className="flex flex-col gap-1 rounded-xl px-3 py-2 text-[12.5px]" style={{ background: "var(--c-fill)" }}>
                {preview.warnings.map((warn, idx) => (
                  <li key={`${idx}-${warn}`} className="c-muted">
                    • {warn}
                  </li>
                ))}
              </ul>
            )}

            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium">恢复方式</span>
              <Segmented
                label="恢复方式"
                value={importMode}
                options={[
                  { value: "merge", label: "合并导入（推荐）" },
                  { value: "replace", label: "覆盖恢复" },
                ]}
                onChange={handleModeChange}
              />
              <p className="c-muted text-[12px]">
                {importMode === "merge"
                  ? "保留当前设备已有内容，将备份中的新记忆、技能、帮手、提示词与收藏合并进来。"
                  : "以备份内容覆盖所选模块，建议先导出当前档案留底。"}
              </p>
            </div>

            <button
              type="button"
              disabled={applying || previewing || preview.available_sections.length === 0}
              onClick={() => void handleApply()}
              className="min-h-11 rounded-full text-[15px] font-semibold text-white disabled:opacity-40"
              style={{ background: importMode === "replace" ? "var(--c-danger-fill)" : "var(--c-primary)" }}
            >
              {applying ? "正在恢复…" : importMode === "replace" ? "确认覆盖恢复" : "一键合并恢复"}
            </button>
          </div>
        )}

        {applied && (
          <div
            data-testid="backup-import-applied"
            className="flex items-start gap-2.5 rounded-xl px-3.5 py-3 text-[13px]"
            style={{ background: "var(--c-fill)" }}
            role="status"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" style={{ color: "var(--c-online)" }} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">
                {applied.mode === "replace" ? "覆盖恢复完成" : "合并导入完成"}
              </p>
              <p className="c-muted mt-0.5 text-[12.5px]">
                {Object.entries(applied.imported)
                  .filter(([k, v]) => v > 0 || Boolean(preview?.available_sections.includes(k as ProfileBackupSection)))
                  .map(([k, v]) => `${sectionLabel(k)} ${v} 项`)
                  .join(" · ") || "已完成档案同步"}
              </p>
              {applied.warnings.length > 0 && (
                <p className="c-muted mt-1 text-[12px]">提示：{applied.warnings.join("；")}</p>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
