import { AlertCircle, Pencil, Pin, Play, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useClient } from "@/providers/ClientProvider";

import {
  createSnippet,
  deleteSnippet,
  expandSnippetTemplate,
  fetchSnippets,
  hasClipboardSnippetVar,
  normalizeSnippetCommand,
  resetDefaultSnippets,
  resolveSnippetTemplate,
  SNIPPET_COMMAND_RE,
  SNIPPET_VARIABLES,
  SNIPPETS_CHANGED_EVENT,
  updateSnippet,
  type PromptSnippet,
} from "./companion-api";
import { Switch } from "./Menu";
import { MuseSheet } from "./muse/Sheet";
import { SkeletonRows } from "./Skeleton";

export { SNIPPETS_CHANGED_EVENT };

const DEFAULT_RESERVED = new Set([
  "stop",
  "retry",
  "compact",
  "goal",
  "subgoal",
  "new",
  "reset",
  "undo",
  "approve",
  "cancel",
]);

function notifySnippetsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SNIPPETS_CHANGED_EVENT));
  }
}

function SnippetEditorSheet({
  open,
  editing,
  reserved,
  existingCommands,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: PromptSnippet | null;
  reserved: ReadonlySet<string>;
  existingCommands: ReadonlySet<string>;
  onClose: () => void;
  onSaved: (snippets: PromptSnippet[], reservedCommands: string[]) => void;
}) {
  const { client } = useClient();
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [title, setTitle] = useState("");
  const [command, setCommand] = useState("");
  const [category, setCategory] = useState("");
  const [body, setBody] = useState("");
  const [pinned, setPinned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(editing?.title ?? "");
    setCommand(editing?.command ?? "");
    setCategory(editing?.category ?? "");
    setBody(editing?.body ?? "");
    setPinned(Boolean(editing?.pinned));
    setError(null);
  }, [open, editing]);

  const normalizedCommand = normalizeSnippetCommand(command);
  const commandIssue = useMemo(() => {
    if (!command.trim()) return null;
    if (!SNIPPET_COMMAND_RE.test(normalizedCommand)) {
      return "指令需以小写字母或数字开头，仅支持 a-z、0-9、- 和 _（最多 32 位）";
    }
    if (reserved.has(normalizedCommand)) {
      return `/${normalizedCommand} 是系统保留指令，请换一个名称`;
    }
    if (existingCommands.has(normalizedCommand) && normalizedCommand !== editing?.command) {
      return `已有同名指令 /${normalizedCommand}`;
    }
    return null;
  }, [command, editing?.command, existingCommands, normalizedCommand, reserved]);

  const canSave = Boolean(title.trim() && normalizedCommand && !commandIssue && body.trim() && !busy);

  const insertPlaceholder = (token = "{{input}}") => {
    const el = bodyRef.current;
    if (!el) {
      setBody((prev) => (prev ? `${prev}${prev.endsWith(" ") || prev.endsWith("\n") ? "" : " "}${token}` : token));
      return;
    }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = `${body.slice(0, start)}${token}${body.slice(end)}`;
    setBody(next);
    window.requestAnimationFrame(() => {
      el.focus();
      const caret = start + token.length;
      el.setSelectionRange(caret, caret);
    });
  };

  const handleSave = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const payload = editing
        ? await updateSnippet(client, editing.id, {
            title: title.trim(),
            command: normalizedCommand,
            body: body.trim(),
            category: category.trim(),
            pinned,
          })
        : await createSnippet(client, {
            title: title.trim(),
            command: normalizedCommand,
            body: body.trim(),
            category: category.trim(),
            pinned,
          });
      onSaved(payload.snippets, payload.reserved_commands);
      notifySnippetsChanged();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <MuseSheet open={open} onClose={onClose} title={editing ? "编辑快捷提示词" : "新建快捷提示词"}>
      <div className="flex flex-col gap-3.5 pb-2" data-testid="snippet-editor-sheet">
        <label className="flex flex-col gap-1">
          <span className="text-[13.5px] font-medium">名称</span>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={80}
            placeholder="例如：润色邮件"
            aria-label="提示词名称"
            className="c-card c-focus-ring min-h-11 rounded-2xl px-3.5 text-[15px] outline-none"
          />
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-[13.5px] font-medium">触发指令</span>
            <div className="c-card flex min-h-11 items-center rounded-2xl px-3.5">
              <span className="c-muted font-mono text-[15px]" aria-hidden="true">/</span>
              <input
                type="text"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                maxLength={33}
                spellCheck={false}
                autoCapitalize="off"
                placeholder="polish"
                aria-label="触发指令"
                className="min-w-0 flex-1 bg-transparent pl-1 font-mono text-[14.5px] outline-none"
              />
            </div>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[13.5px] font-medium">
              分类<span className="c-muted font-normal">（可选）</span>
            </span>
            <input
              type="text"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              maxLength={32}
              placeholder="写作 / 翻译 / 编程"
              aria-label="提示词分类"
              className="c-card c-focus-ring min-h-11 rounded-2xl px-3.5 text-[14.5px] outline-none"
            />
          </label>
        </div>

        {commandIssue && (
          <p className="c-danger -mt-1 text-[12.5px]" role="alert">
            {commandIssue}
          </p>
        )}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13.5px] font-medium">提示词模板</span>
            <button
              type="button"
              onClick={() => insertPlaceholder("{{input}}")}
              className="c-pressable rounded-full px-2.5 py-1 font-mono text-[12px] font-medium"
              style={{ background: "var(--c-fill)", color: "var(--c-primary)" }}
            >
              + 插入 {"{{input}}"}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="动态变量快捷插入" data-testid="snippet-var-bar">
            {SNIPPET_VARIABLES.filter((v) => v.token !== "{{input}}").map((item) => (
              <button
                key={item.token}
                type="button"
                title={item.hint}
                onClick={() => insertPlaceholder(item.token)}
                className="c-pressable inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                style={{ background: "var(--c-fill)" }}
              >
                <span className="font-mono" style={{ color: "var(--c-primary)" }}>{item.token}</span>
                <span className="c-muted">{item.label}</span>
              </button>
            ))}
          </div>
          <textarea
            ref={bodyRef}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={5}
            maxLength={4000}
            placeholder="请帮我润色以下内容，使其更自然清晰：\n{{input}}"
            aria-label="提示词模板内容"
            className="c-card c-focus-ring w-full resize-y rounded-2xl px-3.5 py-3 text-[14.5px] leading-relaxed outline-none"
          />
          <p className="c-muted text-[12px] leading-snug">
            支持 <code className="font-mono">{"{{input}}"}</code> 输入定位，以及 <code className="font-mono">{"{{date}}"}</code>、<code className="font-mono">{"{{time}}"}</code>、<code className="font-mono">{"{{weekday}}"}</code>、<code className="font-mono">{"{{datetime}}"}</code>、<code className="font-mono">{"{{clipboard}}"}</code> 动态变量自动展开。
          </p>
        </div>

        <label className="c-card flex min-h-12 items-center justify-between gap-3 rounded-2xl px-3.5">
          <span className="text-[14.5px] font-medium">置顶到 / 菜单前排</span>
          <Switch checked={pinned} label="置顶到 / 菜单前排" onChange={setPinned} disabled={busy} />
        </label>

        {error && (
          <p className="c-danger text-[13.5px]" role="alert">
            {error}
          </p>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="c-pressable min-h-11 flex-1 rounded-full text-[15px]"
            style={{ background: "var(--c-fill)" }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={() => void handleSave()}
            className="c-primary min-h-11 flex-1 rounded-full text-[15px] font-semibold disabled:opacity-40"
          >
            {busy ? "保存中…" : editing ? "保存修改" : "创建模板"}
          </button>
        </div>
      </div>
    </MuseSheet>
  );
}

/** 设置 → 快捷提示词: manage user & default /command prompt snippets with {{input}} slots. */
export function PromptsPanel({ onDraft }: { onDraft?: (text: string) => void }) {
  const { client, token } = useClient();
  const [snippets, setSnippets] = useState<PromptSnippet[] | null>(null);
  const [reservedList, setReservedList] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<PromptSnippet | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const load = useCallback(() => {
    setError(null);
    fetchSnippets(token)
      .then((payload) => {
        setSnippets(payload.snippets);
        setReservedList(payload.reserved_commands);
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
      });
  }, [token]);

  useEffect(load, [load]);

  const reserved = useMemo(
    () => new Set([...DEFAULT_RESERVED, ...reservedList.map((c) => c.toLowerCase())]),
    [reservedList],
  );
  const existingCommands = useMemo(
    () => new Set((snippets ?? []).map((s) => s.command.toLowerCase())),
    [snippets],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = snippets ?? [];
    if (!q) return list;
    return list.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.command.toLowerCase().includes(q) ||
        s.body.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q),
    );
  }, [query, snippets]);

  const togglePin = async (snippet: PromptSnippet) => {
    setBusyId(snippet.id);
    setError(null);
    try {
      const payload = await updateSnippet(client, snippet.id, { pinned: !snippet.pinned });
      setSnippets(payload.snippets);
      notifySnippetsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      const payload = await deleteSnippet(client, id);
      setSnippets(payload.snippets);
      setConfirmDeleteId(null);
      notifySnippetsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const resetDefaults = async () => {
    setBusyId("__reset__");
    setError(null);
    try {
      const payload = await resetDefaultSnippets(client);
      setSnippets(payload.snippets);
      setReservedList(payload.reserved_commands);
      setConfirmReset(false);
      notifySnippetsChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex flex-col gap-4" data-testid="prompts-panel">
      <p className="c-muted px-1 text-[13px] leading-relaxed">
        在主对话、帮手或群聊输入框输入 <code className="font-mono">/</code> 即可快速调出这些提示词模板；模板中写入 <code className="font-mono">{"{{input}}"}</code> 可在展开后自动定位光标。
      </p>

      <div className="flex items-center gap-2">
        <div className="relative flex flex-1 items-center">
          <Search className="c-muted pointer-events-none absolute left-3.5 h-4 w-4" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索快捷提示词"
            placeholder="按名称、/指令或正文搜索…"
            className="c-card min-h-11 w-full rounded-full pl-10 pr-9 text-[14px] outline-none placeholder:opacity-60 focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清空提示词搜索"
              className="c-muted absolute right-1.5 grid h-8 w-8 place-items-center rounded-full"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            setEditing(null);
            setEditorOpen(true);
          }}
          className="c-primary inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-4 text-[14px] font-semibold"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          新建
        </button>
      </div>

      {error && (
        <div className="c-card flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
          <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="c-danger min-w-0 flex-1 text-[13.5px]">{error}</span>
          <button
            type="button"
            onClick={load}
            className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12.5px] font-semibold"
            style={{ background: "var(--c-fill)" }}
          >
            重试
          </button>
        </div>
      )}

      {snippets === null && !error ? (
        <SkeletonRows rows={3} withIcon={false} label="正在读取快捷提示词" />
      ) : filtered.length === 0 ? (
        <div className="c-card rounded-2xl px-4 py-6 text-center">
          <p className="c-muted text-[14px]">
            {query.trim() ? `没有找到包含「${query.trim()}」的提示词模板。` : "还没有快捷提示词，点右上角「新建」或恢复默认模板。"}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {filtered.map((snippet) => {
            const busy = busyId === snippet.id;
            const deleting = confirmDeleteId === snippet.id;
            return (
              <li
                key={snippet.id}
                data-testid={`snippet-card-${snippet.command}`}
                className="c-card flex flex-col gap-2 rounded-2xl p-3.5"
              >
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="rounded-md px-2 py-0.5 font-mono text-[12px] font-semibold"
                        style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                      >
                        /{snippet.command}
                      </span>
                      <span className="truncate text-[15px] font-semibold">{snippet.title}</span>
                      {snippet.pinned && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
                          style={{ background: "var(--c-fill)", color: "var(--c-primary)" }}
                        >
                          <Pin className="h-3 w-3" aria-hidden="true" />
                          置顶
                        </span>
                      )}
                      {snippet.category && (
                        <span className="c-muted rounded-full px-2 py-0.5 text-[11px]" style={{ background: "var(--c-fill)" }}>
                          {snippet.category}
                        </span>
                      )}
                    </div>
                    <p className="c-muted mt-1.5 line-clamp-2 whitespace-pre-wrap text-[13px] leading-relaxed">
                      {snippet.body}
                    </p>
                  </div>
                </div>

                {deleting ? (
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <span className="c-muted mr-auto text-[12.5px]">确定删除 /{snippet.command}？</span>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="c-pressable min-h-8 rounded-full px-3 text-[12.5px]"
                      style={{ background: "var(--c-fill)" }}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void remove(snippet.id)}
                      className="min-h-8 rounded-full px-3.5 text-[12.5px] font-semibold text-white disabled:opacity-50"
                      style={{ background: "var(--c-danger-fill)" }}
                    >
                      {busy ? "删除中…" : "确认删除"}
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {onDraft && (
                      <button
                        type="button"
                        onClick={() => {
                          if (hasClipboardSnippetVar(snippet.body)) {
                            void resolveSnippetTemplate(snippet.body).then(({ text }) => onDraft(text));
                          } else {
                            onDraft(expandSnippetTemplate(snippet.body).text);
                          }
                        }}
                        className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px] font-medium"
                        style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
                      >
                        <Play className="h-3 w-3" aria-hidden="true" />
                        填入对话框
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void togglePin(snippet)}
                      aria-label={snippet.pinned ? `取消置顶 ${snippet.title}` : `置顶 ${snippet.title}`}
                      className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px]"
                      style={{ background: "var(--c-fill)" }}
                    >
                      <Pin className="h-3 w-3" aria-hidden="true" />
                      {snippet.pinned ? "取消置顶" : "置顶"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditing(snippet);
                        setEditorOpen(true);
                      }}
                      aria-label={`编辑 ${snippet.title}`}
                      className="c-pressable inline-flex min-h-8 items-center gap-1 rounded-full px-3 text-[12.5px]"
                      style={{ background: "var(--c-fill)" }}
                    >
                      <Pencil className="h-3 w-3" aria-hidden="true" />
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(snippet.id)}
                      aria-label={`删除 ${snippet.title}`}
                      className="c-danger c-pressable ml-auto inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-[12.5px]"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      删除
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="c-card flex flex-wrap items-center justify-between gap-2 rounded-2xl px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium">恢复默认模板</p>
          <p className="c-muted text-[12px]">补齐润色、中英互译、结构化总结与代码审查 4 条内置模板，不会删除你的自建模板</p>
        </div>
        {confirmReset ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setConfirmReset(false)}
              className="c-pressable min-h-8 rounded-full px-3 text-[12.5px]"
              style={{ background: "var(--c-fill)" }}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busyId === "__reset__"}
              onClick={() => void resetDefaults()}
              className="c-primary min-h-8 rounded-full px-3.5 text-[12.5px] font-semibold disabled:opacity-50"
            >
              {busyId === "__reset__" ? "恢复中…" : "确认恢复"}
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmReset(true)}
            className="c-pressable inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium"
            style={{ background: "var(--c-fill)" }}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            一键恢复默认
          </button>
        )}
      </div>

      <SnippetEditorSheet
        open={editorOpen}
        editing={editing}
        reserved={reserved}
        existingCommands={existingCommands}
        onClose={() => setEditorOpen(false)}
        onSaved={(nextSnippets, nextReserved) => {
          setSnippets(nextSnippets);
          if (nextReserved.length > 0) setReservedList(nextReserved);
        }}
      />
    </div>
  );
}
