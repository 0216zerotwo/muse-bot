/*
 * 技能 (in 设置): what it knows how to do step by step. Ones it wrote itself after getting
 * something done, or that the user taught it by doing a task once in the browser (教它做), come
 * first; the ones that ship with it are folded below. Each opens to its steps, with 用一次 /
 * 定时做 (both start a message in the chat), 编辑 (with preview + dirty-close guard), 新建 and 删除.
 */
import { AlertCircle, ChevronDown, ChevronRight, Code2, Eye, GraduationCap, Plus, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { MarkdownText } from "@/components/MarkdownText";
import { cn } from "@/lib/utils";
import { useClient } from "@/providers/ClientProvider";

import { deleteSkill, fetchSkills, readSkill, saveSkill, type SkillInfo, type SkillsPayload } from "./companion-api";
import { MenuGroup } from "./Menu";
import { MuseSheet } from "./muse/Sheet";
import { dayLabel } from "./presentation";
import { SkeletonCard, SkeletonRows } from "./Skeleton";

/** "market-data-comparison" → "market data comparison". */
export function skillTitle(name: string): string {
  return name.replace(/[-_]+/g, " ");
}

/** The steps without the header block (name, description) at the top. */
function body(content: string): string {
  return content.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, "").trim();
}

/** Standard SKILL.md template pre-filled when manually creating a new skill. */
export function buildSkillTemplate(name = "my-skill"): string {
  const cleanName = sanitizeSkillName(name) || "my-skill";
  return [
    "---",
    `name: ${cleanName}`,
    "description: 一句话说明什么时候用这个技能",
    "---",
    "",
    "## 做什么",
    "简短说明这个技能帮你完成什么任务。",
    "",
    "## 步骤",
    "1. 第一步要检查或打开什么",
    "2. 第二步要整理或输出什么",
    "",
    "## 注意",
    "- 涉及发送、付款或删除等敏感操作前，先向用户确认。",
    "",
  ].join("\n");
}

function sanitizeSkillName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** How "用一次" and "定时做" word the message they start. */
export const skillMessage = (name: string) => `用「${name}」技能：`;
const scheduleSkillText = (name: string) => `每天早上 9 点用「${name}」技能做一遍`;

function EditPreviewTabs({
  mode,
  onChange,
}: {
  mode: "edit" | "preview";
  onChange: (next: "edit" | "preview") => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="技能编辑视图"
      className="inline-flex self-start rounded-full p-0.5"
      style={{ background: "var(--c-segment)" }}
    >
      <button
        type="button"
        role="tab"
        aria-selected={mode === "edit"}
        onClick={() => onChange("edit")}
        className="inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium"
        style={mode === "edit" ? { background: "var(--c-segment-on)", color: "var(--c-text)" } : undefined}
      >
        <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
        编辑
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "preview"}
        onClick={() => onChange("preview")}
        className="inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium"
        style={mode === "preview" ? { background: "var(--c-segment-on)", color: "var(--c-text)" } : undefined}
      >
        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        预览
      </button>
    </div>
  );
}

function SkillSheet({
  skill,
  bundled,
  onClose,
  onChanged,
  onDraft,
}: {
  skill: SkillInfo | null;
  bundled: boolean;
  onClose: () => void;
  onChanged: (payload: SkillsPayload) => void;
  onDraft: (text: string) => void;
}) {
  const { client } = useClient();
  const [content, setContent] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editView, setEditView] = useState<"edit" | "preview">("edit");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<"close" | "cancel" | null>(null);

  const loadContent = useCallback(() => {
    if (!skill) return;
    setContent(null);
    setError(null);
    readSkill(client, skill.name)
      .then((s) => setContent(s.content))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [client, skill]);

  useEffect(() => {
    setContent(null);
    setEditing(false);
    setEditView("edit");
    setError(null);
    setConfirmDelete(false);
    setConfirmDiscard(null);
    if (!skill) return;
    loadContent();
  }, [skill, loadContent]);

  const isDirty = editing && content !== null && draft !== content;

  const requestClose = () => {
    if (busy) return;
    if (isDirty) {
      setConfirmDiscard("close");
      return;
    }
    onClose();
  };

  const requestCancelEdit = () => {
    if (isDirty) {
      setConfirmDiscard("cancel");
      return;
    }
    setEditing(false);
    setEditView("edit");
  };

  const act = async (task: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <MuseSheet open={skill !== null} onClose={requestClose} title={skill ? skillTitle(skill.name) : ""}>
      {skill && (
        <div className="flex flex-col gap-3 pb-2">
          {skill.description && <p className="c-muted text-[14px] leading-relaxed">{skill.description}</p>}
          <div className="flex gap-2">
            <button type="button" onClick={() => onDraft(skillMessage(skill.name))} className="c-primary min-h-11 flex-1 rounded-full text-[15px] font-semibold">
              用一次
            </button>
            <button type="button" onClick={() => onDraft(scheduleSkillText(skill.name))} className="c-pressable min-h-11 flex-1 rounded-full text-[15px]" style={{ background: "var(--c-fill)" }}>
              定时做
            </button>
          </div>

          {confirmDiscard && (
            <div className="c-card flex flex-col gap-2 rounded-2xl border p-3" style={{ borderColor: "var(--c-border)" }} role="alert">
              <p className="text-[13.5px] font-medium">有未保存的改动，确定放弃吗？</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmDiscard(null)}
                  className="c-pressable min-h-9 flex-1 rounded-full text-[13.5px] font-medium"
                  style={{ background: "var(--c-fill)" }}
                >
                  继续编辑
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const action = confirmDiscard;
                    setConfirmDiscard(null);
                    setEditing(false);
                    setEditView("edit");
                    if (action === "close") onClose();
                  }}
                  className="min-h-9 flex-1 rounded-full text-[13.5px] font-semibold text-white"
                  style={{ background: "var(--c-danger-fill)" }}
                >
                  放弃改动
                </button>
              </div>
            </div>
          )}

          {content === null && !error && <SkeletonCard lines={4} label="正在读取技能内容" />}
          {content !== null && !editing && (
            <div className="c-card max-h-[45vh] overflow-y-auto rounded-2xl px-4 py-3 text-[14.5px] leading-relaxed">
              <MarkdownText>{body(content)}</MarkdownText>
            </div>
          )}
          {editing && (
            <>
              <EditPreviewTabs mode={editView} onChange={setEditView} />
              {editView === "edit" ? (
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  rows={14}
                  spellCheck={false}
                  aria-label="技能内容"
                  className="c-card c-focus-ring w-full resize-y rounded-2xl px-3.5 py-3 font-mono text-[13.5px] leading-relaxed outline-none"
                />
              ) : (
                <div
                  data-testid="skill-edit-preview"
                  className="c-card max-h-[45vh] overflow-y-auto rounded-2xl px-4 py-3 text-[14.5px] leading-relaxed"
                >
                  <MarkdownText>{body(draft) || "（暂无正文内容）"}</MarkdownText>
                </div>
              )}
            </>
          )}
          {error && (
            <div className="flex items-center gap-2 text-[14px]" role="alert">
              <p className="c-danger min-w-0 flex-1">{error}</p>
              {content === null && (
                <button
                  type="button"
                  onClick={loadContent}
                  className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12.5px] font-semibold"
                  style={{ background: "var(--c-fill)" }}
                >
                  重试
                </button>
              )}
            </div>
          )}

          {!bundled && content !== null && (
            editing ? (
              <div className="flex gap-2">
                <button type="button" onClick={requestCancelEdit} className="c-pressable min-h-11 flex-1 rounded-full text-[15px]" style={{ background: "var(--c-fill)" }}>
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy || draft === content}
                  onClick={() =>
                    void act(async () => {
                      onChanged(await saveSkill(client, skill.name, draft));
                      setContent(draft);
                      setEditing(false);
                      setEditView("edit");
                      setConfirmDiscard(null);
                    })
                  }
                  className="c-primary min-h-11 flex-1 rounded-full text-[15px] font-semibold disabled:opacity-40"
                >
                  {busy ? "保存中…" : "保存"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setDraft(content);
                  setEditView("edit");
                  setEditing(true);
                }}
                className="c-pressable min-h-11 rounded-full text-[15px]"
                style={{ background: "var(--c-fill)" }}
              >
                编辑步骤
              </button>
            )
          )}
          {!bundled && !editing && (
            confirmDelete ? (
              <div className="flex gap-2">
                <button type="button" onClick={() => setConfirmDelete(false)} className="c-pressable min-h-11 flex-1 rounded-full text-[15px]" style={{ background: "var(--c-fill)" }}>
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      onChanged(await deleteSkill(client, skill.name));
                      onClose();
                    })
                  }
                  className="min-h-11 flex-1 rounded-full text-[15px] font-semibold text-white"
                  style={{ background: "var(--c-danger-fill)" }}
                >
                  删除
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => setConfirmDelete(true)} className="c-danger c-pressable min-h-11 rounded-full px-4 text-[14px]">
                删除这个技能
              </button>
            )
          )}
        </div>
      )}
    </MuseSheet>
  );
}

function NewSkillSheet({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (payload: SkillsPayload) => void;
}) {
  const { client } = useClient();
  const defaultTemplate = useMemo(() => buildSkillTemplate("my-skill"), []);
  const [name, setName] = useState("");
  const [draft, setDraft] = useState(defaultTemplate);
  const [view, setView] = useState<"edit" | "preview">("edit");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDraft(defaultTemplate);
    setView("edit");
    setError(null);
    setConfirmDiscard(false);
  }, [open, defaultTemplate]);

  const cleanName = sanitizeSkillName(name);
  const isDirty = name.trim().length > 0 || draft !== defaultTemplate;

  const requestClose = () => {
    if (busy) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    onClose();
  };

  const handleSave = async () => {
    if (!cleanName || !draft.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const normalizedContent = draft.replace(/^(---\s*\n[\s\S]*?name:\s*)([^\n]*)(\n)/, `$1${cleanName}$3`);
      const next = await saveSkill(client, cleanName, normalizedContent, true);
      onCreated(next);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <MuseSheet open={open} onClose={requestClose} title="新建技能">
      <div className="flex flex-col gap-3 pb-2" data-testid="new-skill-sheet">
        {confirmDiscard && (
          <div className="c-card flex flex-col gap-2 rounded-2xl border p-3" style={{ borderColor: "var(--c-border)" }} role="alert">
            <p className="text-[13.5px] font-medium">有未保存的技能草稿，确定放弃吗？</p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmDiscard(false)}
                className="c-pressable min-h-9 flex-1 rounded-full text-[13.5px] font-medium"
                style={{ background: "var(--c-fill)" }}
              >
                继续编辑
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmDiscard(false);
                  onClose();
                }}
                className="min-h-9 flex-1 rounded-full text-[13.5px] font-semibold text-white"
                style={{ background: "var(--c-danger-fill)" }}
              >
                放弃改动
              </button>
            </div>
          </div>
        )}

        <label className="flex flex-col gap-1">
          <span className="c-muted px-1 text-[12.5px]">技能名称（英文小写字母、数字和连字符）</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：weekly-report"
            aria-label="新技能名称"
            spellCheck={false}
            autoCapitalize="off"
            className="c-card c-focus-ring min-h-11 rounded-2xl px-3.5 font-mono text-[14.5px] outline-none"
          />
          {name.trim() && !cleanName && (
            <span className="c-danger px-1 text-[12px]">请输入至少一个英文字母或数字作为技能标识</span>
          )}
        </label>

        <EditPreviewTabs mode={view} onChange={setView} />

        {view === "edit" ? (
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={13}
            spellCheck={false}
            aria-label="新技能内容"
            className="c-card c-focus-ring w-full resize-y rounded-2xl px-3.5 py-3 font-mono text-[13.5px] leading-relaxed outline-none"
          />
        ) : (
          <div
            data-testid="new-skill-preview"
            className="c-card max-h-[45vh] overflow-y-auto rounded-2xl px-4 py-3 text-[14.5px] leading-relaxed"
          >
            <MarkdownText>{body(draft) || "（暂无正文内容）"}</MarkdownText>
          </div>
        )}

        {error && (
          <p className="c-danger text-[13.5px]" role="alert">
            {error}
          </p>
        )}

        <div className="flex gap-2">
          <button
            type="button"
            onClick={requestClose}
            className="c-pressable min-h-11 flex-1 rounded-full text-[15px]"
            style={{ background: "var(--c-fill)" }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || !cleanName || !draft.trim()}
            onClick={() => void handleSave()}
            className="c-primary min-h-11 flex-1 rounded-full text-[15px] font-semibold disabled:opacity-40"
          >
            {busy ? "创建中…" : "保存技能"}
          </button>
        </div>
      </div>
    </MuseSheet>
  );
}

function SkillRow({ skill, onOpen, showDate }: { skill: SkillInfo; onOpen: () => void; showDate: boolean }) {
  return (
    <li>
      <button type="button" onClick={onOpen} className="c-pressable flex w-full items-center gap-3 px-4 py-3 text-left">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15.5px] font-medium">{skillTitle(skill.name)}</span>
          {skill.description && <span className="c-muted line-clamp-2 block text-[13px] leading-snug">{skill.description}</span>}
        </span>
        {showDate && <span className="c-muted shrink-0 text-[12px]">{dayLabel(skill.updated_at)}</span>}
        <ChevronRight className="c-muted h-4 w-4 shrink-0" aria-hidden="true" />
      </button>
    </li>
  );
}

function matchesSkill(skill: SkillInfo, lowered: string): boolean {
  return (
    skill.name.toLowerCase().includes(lowered) ||
    skillTitle(skill.name).toLowerCase().includes(lowered) ||
    skill.description.toLowerCase().includes(lowered) ||
    skill.category.toLowerCase().includes(lowered)
  );
}

export function SkillsPanel({ onDraft, onTeach }: { onDraft: (text: string) => void; onTeach: () => void }) {
  const { token } = useClient();
  const [data, setData] = useState<SkillsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showBundled, setShowBundled] = useState(false);
  const [open, setOpen] = useState<{ skill: SkillInfo; bundled: boolean } | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => {
    setError(null);
    fetchSkills(token)
      .then((next) => {
        setData(next);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [token]);
  useEffect(load, [load]);

  const lowered = query.trim().toLowerCase();
  const filteredLearned = useMemo(
    () => (lowered ? (data?.learned ?? []).filter((s) => matchesSkill(s, lowered)) : data?.learned ?? []),
    [data?.learned, lowered],
  );
  const filteredBundled = useMemo(
    () => (lowered ? (data?.bundled ?? []).filter((s) => matchesSkill(s, lowered)) : data?.bundled ?? []),
    [data?.bundled, lowered],
  );
  const bundledExpanded = showBundled || (Boolean(lowered) && filteredBundled.length > 0);

  return (
    <div className="flex flex-col gap-5">
      {/* Top Search Box */}
      <div className="relative flex items-center">
        <Search className="c-muted pointer-events-none absolute left-3.5 h-4 w-4" aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="搜索技能"
          placeholder="搜索已学会或自带技能…"
          className="c-card min-h-11 w-full rounded-full pl-10 pr-10 text-[14px] outline-none placeholder:opacity-60 focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)]"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery("")}
            aria-label="清空技能搜索"
            className="c-muted absolute right-1.5 grid h-8 w-8 place-items-center rounded-full"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Create / Teach entry cards */}
      <div className="flex flex-col gap-2.5">
        <button type="button" onClick={onTeach} className="c-card c-pressable flex items-center gap-3 rounded-2xl p-4 text-left">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full" style={{ background: "var(--c-fill)" }} aria-hidden="true">
            <GraduationCap className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[16px] font-semibold">教它一个新技能</span>
            <span className="c-muted block text-[13px] leading-snug">在浏览器里亲手做一遍，它记下步骤，以后照着做</span>
          </span>
          <ChevronRight className="c-muted h-4 w-4 shrink-0" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => setCreating(true)}
          className="c-card c-pressable flex items-center gap-3 rounded-2xl p-4 text-left"
        >
          <span
            className="grid h-10 w-10 shrink-0 place-items-center rounded-full"
            style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
            aria-hidden="true"
          >
            <Plus className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[16px] font-semibold">新建技能</span>
            <span className="c-muted block text-[13px] leading-snug">直接用 Markdown 模板手写步骤与注意事项</span>
          </span>
          <ChevronRight className="c-muted h-4 w-4 shrink-0" aria-hidden="true" />
        </button>
      </div>

      {error && (
        <div className="c-card flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
          <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="c-danger min-w-0 flex-1 text-[13.5px]">{error}</span>
          <button
            type="button"
            onClick={load}
            className="c-pressable shrink-0 rounded-full px-3.5 py-1 text-[13px] font-semibold"
            style={{ background: "var(--c-fill)" }}
          >
            重试
          </button>
        </div>
      )}

      <section className="flex flex-col gap-1.5">
        <h2 className="c-muted px-3.5 text-[13px]">
          它学会的{lowered ? `（${filteredLearned.length}）` : ""}
        </h2>
        {!data && !error ? (
          <SkeletonRows rows={2} withIcon={false} label="正在读取技能" />
        ) : data && filteredLearned.length === 0 ? (
          <div className="c-card rounded-2xl px-4 py-5">
            <p className="c-muted text-[14px] leading-relaxed">
              {lowered
                ? `已学会的技能中没有找到「${query.trim()}」。`
                : "还没有。它把一件事做成后会自己记成技能，你也可以亲手教它或手动新建。"}
            </p>
          </div>
        ) : (
          <MenuGroup>
            <ul className="c-divider divide-y">
              {filteredLearned.map((skill) => (
                <SkillRow key={skill.name} skill={skill} showDate onOpen={() => setOpen({ skill, bundled: false })} />
              ))}
            </ul>
          </MenuGroup>
        )}
      </section>

      {data && data.bundled.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <button
            type="button"
            aria-expanded={bundledExpanded}
            onClick={() => setShowBundled((v) => !v)}
            className="c-muted c-pressable flex min-h-11 items-center gap-1 rounded-xl px-3.5 text-left text-[13px]"
          >
            {lowered ? `自带的匹配 ${filteredBundled.length} / ${data.bundled.length} 个` : `自带的 ${data.bundled.length} 个`}
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", bundledExpanded && "rotate-180")} aria-hidden="true" />
          </button>
          {bundledExpanded && (
            filteredBundled.length === 0 ? (
              <div className="c-card rounded-2xl px-4 py-4">
                <p className="c-muted text-[13.5px]">自带技能中没有找到「{query.trim()}」。</p>
              </div>
            ) : (
              <MenuGroup>
                <ul className="c-divider divide-y">
                  {filteredBundled.map((skill) => (
                    <SkillRow key={skill.name} skill={skill} showDate={false} onOpen={() => setOpen({ skill, bundled: true })} />
                  ))}
                </ul>
              </MenuGroup>
            )
          )}
        </section>
      )}

      <SkillSheet
        skill={open?.skill ?? null}
        bundled={open?.bundled ?? false}
        onClose={() => setOpen(null)}
        onChanged={setData}
        onDraft={(text) => {
          setOpen(null);
          onDraft(text);
        }}
      />
      <NewSkillSheet
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={setData}
      />
    </div>
  );
}
