import { CheckCircle2, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { runMcpPresetAction, updateMcpServerTools } from "@/lib/api";
import type { McpPresetInfo, McpPresetsPayload } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

import { connectFailure, ServiceLogo } from "./ConnectSheet";
import { isReadOnlyTool, rawToolName, toolLabel } from "./presentation";
import { Switch } from "./Menu";
import { Sheet } from "./Sheet";
import { SkeletonLines } from "./Skeleton";

/** Only looking tools are switched on (an empty list means nothing is enabled, not view-only). */
export function isViewOnly(preset: McpPresetInfo): boolean {
  const enabled = preset.enabled_tools ?? ["*"];
  return enabled.length > 0 && !enabled.includes("*") && enabled.every((name) => isReadOnlyTool(rawToolName(name, preset.name)));
}

function runtimeStatusBadge(preset: McpPresetInfo): { label: string; ok: boolean } {
  if (preset.runtime_status === "connected") return { label: "已连接", ok: true };
  if (preset.runtime_status === "connecting") return { label: "连接中", ok: false };
  if (preset.runtime_status === "failed") return { label: "连接失败", ok: false };
  if (preset.status === "missing_credentials") return { label: "缺少凭据", ok: false };
  return { label: preset.enabled === false ? "已停用" : "已配置", ok: preset.enabled !== false };
}

/** Everything the connection offers, even while some of it is switched off. */
async function allTools(
  client: Parameters<typeof runMcpPresetAction>[0],
  preset: McpPresetInfo,
): Promise<string[]> {
  const restricted = preset.enabled_tools && !preset.enabled_tools.includes("*");
  if (!restricted && preset.tool_names?.length) return preset.tool_names;
  // Starting the server once lists all of its tools regardless of the allowlist.
  const payload = await runMcpPresetAction(client, "test", preset.name);
  return payload.last_action?.tool_names ?? preset.tool_names ?? [];
}

/**
 * Per-connection control, like Muse's connector settings: what it can do,
 * searchable per-tool switches, view-only or full access, re-test, pause, and disconnect.
 * Approval cards still guard sending and deleting when full access is on.
 */
export function ManageConnectionSheet({
  preset,
  onClose,
  onChanged,
  onEditCredentials,
}: {
  preset: McpPresetInfo | null;
  onClose: () => void;
  onChanged: (payload: McpPresetsPayload) => void;
  onEditCredentials: (preset: McpPresetInfo) => void;
}) {
  const { client } = useClient();
  const [tools, setTools] = useState<string[] | null>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testNotice, setTestNotice] = useState<string | null>(null);

  useEffect(() => {
    setTools(null);
    setToolQuery("");
    setConfirmRemove(false);
    setError(null);
    setTestNotice(null);
    if (!preset) return;
    let cancelled = false;
    allTools(client, preset)
      .then((names) => {
        if (!cancelled) setTools(names);
      })
      .catch((e) => {
        if (!cancelled) {
          setTools([]);
          setError(e instanceof Error ? e.message : String(e));
        }
      });
    return () => {
      cancelled = true;
    };
    // Re-read only when a different connection opens, not after each change below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, preset?.name]);

  const presetName = preset?.name ?? "";
  const enabledList = useMemo(() => preset?.enabled_tools ?? ["*"], [preset?.enabled_tools]);
  const toolEntries = useMemo(() => {
    const isOn = (fullName: string) =>
      enabledList.includes("*") || enabledList.includes(fullName) || enabledList.includes(rawToolName(fullName, presetName));
    return (tools ?? [])
      .filter((fullName) => !fullName.endsWith("_unsafe") || isOn(fullName))
      .map((fullName) => {
        const raw = rawToolName(fullName, presetName);
        return {
          fullName,
          raw,
          label: toolLabel(raw),
          readOnly: isReadOnlyTool(raw),
          enabled: isOn(fullName),
        };
      });
  }, [enabledList, presetName, tools]);

  const filteredEntries = useMemo(() => {
    const q = toolQuery.trim().toLowerCase();
    if (!q) return toolEntries;
    return toolEntries.filter(
      (entry) =>
        entry.label.toLowerCase().includes(q) ||
        entry.raw.toLowerCase().includes(q) ||
        entry.fullName.toLowerCase().includes(q),
    );
  }, [toolEntries, toolQuery]);

  if (!preset) return null;

  const reading = toolEntries.filter((entry) => entry.readOnly);
  const acting = toolEntries.filter((entry) => !entry.readOnly);
  const viewOnly = isViewOnly(preset);
  const paused = preset.enabled === false;
  const restricted = !enabledList.includes("*");
  const statusBadge = runtimeStatusBadge(preset);

  const run = async (key: string, action: () => Promise<McpPresetsPayload>, close = false) => {
    setBusy(key);
    setError(null);
    setTestNotice(null);
    try {
      const payload = await action();
      onChanged(payload);
      if (payload.last_action?.tool_names) {
        setTools(payload.last_action.tool_names);
      }
      const failure = connectFailure(payload);
      if (failure) {
        setError(failure);
      } else {
        if (key === "test") {
          const count = payload.last_action?.tool_names?.length ?? tools?.length ?? 0;
          setTestNotice(count > 0 ? `连接测试通过，已发现 ${count} 项能力` : "连接测试通过");
        }
        if (close) onClose();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const setViewOnly = (on: boolean) => {
    const all = tools ?? [];
    // Full access never turns on tools a connection marks unsafe (e.g. browser_run_code_unsafe).
    const safe = all.filter((name) => !name.endsWith("_unsafe"));
    return run("tools", () =>
      updateMcpServerTools(
        client,
        preset.name,
        on
          ? all.filter((name) => isReadOnlyTool(rawToolName(name, preset.name)))
          : safe.length === all.length
            ? ["*"]
            : safe,
      ),
    );
  };

  const toggleSingleTool = (fullName: string, nextOn: boolean) => {
    const all = tools ?? [];
    const currentOn = new Set(
      toolEntries.filter((entry) => entry.enabled).map((entry) => entry.fullName),
    );
    if (nextOn) currentOn.add(fullName);
    else currentOn.delete(fullName);
    const nextList = all.filter((name) => currentOn.has(name));
    const safe = all.filter((name) => !name.endsWith("_unsafe"));
    const payloadTools =
      nextList.length === all.length && safe.length === all.length ? ["*"] : nextList;
    return run(`tool:${fullName}`, () => updateMcpServerTools(client, preset.name, payloadTools));
  };

  return (
    <Sheet open onOpenChange={(open) => !open && !busy && onClose()} title={preset.display_name || preset.name}>
      <div className="flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <ServiceLogo preset={preset} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-medium">
                <span
                  className={`h-2 w-2 rounded-full ${statusBadge.ok ? "c-online" : ""}`}
                  style={statusBadge.ok ? undefined : { background: "var(--c-text-muted)" }}
                  aria-hidden="true"
                />
                <span className="c-muted">{statusBadge.label}</span>
              </span>
              {typeof preset.tool_count === "number" && preset.tool_count > 0 && (
                <span className="c-muted text-[12px]">· {preset.tool_count} 项能力</span>
              )}
            </div>
            <p className="c-muted mt-0.5 text-[14px] leading-snug">{preset.description}</p>
          </div>
        </div>

        <section className="c-card rounded-[22px] p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[15px] font-semibold">它能做的事</p>
            {restricted && toolEntries.length > 0 && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void setViewOnly(false)}
                className="c-pressable rounded-full px-2.5 py-1 text-[12px] font-medium disabled:opacity-50"
                style={{ background: "var(--c-fill)", color: "var(--c-primary)" }}
              >
                允许全部能力
              </button>
            )}
          </div>
          {tools === null ? (
            <SkeletonLines lines={2} label="正在读取连接能力" className="mt-2.5" />
          ) : (
            <div className="mt-2 flex flex-col gap-2.5 text-[14px] leading-relaxed">
              {reading.length > 0 && (
                <p>
                  <span className="c-muted">查看：</span>
                  {reading.map((entry) => entry.label).join("、")}
                </p>
              )}
              {acting.length > 0 && (
                <p style={viewOnly ? { opacity: 0.45, textDecoration: "line-through" } : undefined}>
                  <span className="c-muted">操作：</span>
                  {acting.map((entry) => entry.label).join("、")}
                </p>
              )}
              {toolEntries.length === 0 ? (
                <p className="c-muted">暂时读不到，连接正常后再看。</p>
              ) : (
                <>
                  <div className="relative mt-1 flex items-center">
                    <Search className="c-muted pointer-events-none absolute left-3 h-3.5 w-3.5" aria-hidden="true" />
                    <input
                      type="search"
                      value={toolQuery}
                      onChange={(e) => setToolQuery(e.target.value)}
                      aria-label="搜索连接工具"
                      placeholder="搜索单个能力或工具名…"
                      className="min-h-9 w-full rounded-full pl-8 pr-8 text-[13px] outline-none placeholder:opacity-60 focus-visible:outline-2 focus-visible:outline-[color:var(--c-primary)]"
                      style={{ background: "var(--c-fill)" }}
                    />
                    {toolQuery && (
                      <button
                        type="button"
                        onClick={() => setToolQuery("")}
                        aria-label="清空工具搜索"
                        className="c-muted absolute right-1.5 grid h-6 w-6 place-items-center rounded-full"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {filteredEntries.length === 0 ? (
                    <p className="c-muted py-2 text-center text-[13px]">没有匹配「{toolQuery.trim()}」的工具</p>
                  ) : (
                    <ul className="c-divider max-h-52 divide-y overflow-y-auto pr-1" aria-label="单工具权限开关">
                      {filteredEntries.map((entry) => (
                        <li key={entry.fullName} className="flex items-center gap-2 py-2">
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13.5px] font-medium">
                              {entry.label}
                              <span className="c-muted ml-1.5 text-[11px] font-normal">
                                {entry.readOnly ? "查看" : "操作"}
                              </span>
                            </span>
                            <span className="c-muted block truncate font-mono text-[11px]">{entry.raw}</span>
                          </span>
                          <Switch
                            checked={entry.enabled}
                            disabled={busy !== null}
                            label={`启用工具 ${entry.label}`}
                            onChange={(nextOn) => void toggleSingleTool(entry.fullName, nextOn)}
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
        </section>

        {acting.length > 0 && reading.length > 0 && (
          <div className="c-card flex items-center gap-3 rounded-[22px] p-4">
            <div className="min-w-0 flex-1">
              <p className="text-[15px] font-semibold">只允许查看</p>
              <p className="c-muted mt-0.5 text-[13px] leading-snug">
                开启后它只能看，不能替你添加、修改、发送或删除。关闭时，发送和删除前仍会先问你。
              </p>
            </div>
            <Switch checked={viewOnly} disabled={busy !== null} label="只允许查看" onChange={setViewOnly} />
          </div>
        )}

        {testNotice && (
          <p className="flex items-center gap-1.5 text-sm font-medium" style={{ color: "var(--c-online)" }} role="status">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            {testNotice}
          </p>
        )}

        {error && (
          <p className="c-danger text-sm" role="alert">
            {error}
          </p>
        )}

        <div className="flex flex-col gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => run("test", () => runMcpPresetAction(client, "test", preset.name))}
            className="c-pressable inline-flex min-h-12 items-center justify-center gap-2 rounded-full text-[15px] font-medium disabled:opacity-50"
            style={{ background: "var(--c-fill)" }}
          >
            <RefreshCw className={`h-4 w-4 ${busy === "test" ? "animate-spin" : ""}`} aria-hidden="true" />
            {busy === "test" ? "正在重新测试…" : "重新测试连接"}
          </button>
          {preset.required_fields.length > 0 && (
            <button
              type="button"
              onClick={() => onEditCredentials(preset)}
              className="c-pressable min-h-12 rounded-full text-[15px] font-medium"
              style={{ background: "var(--c-fill)" }}
            >
              重新填写凭据
            </button>
          )}
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => run("pause", () => runMcpPresetAction(client, paused ? "enable" : "disable", preset.name))}
            className="c-pressable min-h-12 rounded-full text-[15px] font-medium disabled:opacity-50"
            style={{ background: "var(--c-fill)" }}
          >
            {busy === "pause" ? "处理中…" : paused ? "恢复使用" : "暂停使用"}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              confirmRemove
                ? run("remove", () => runMcpPresetAction(client, "remove", preset.name), true)
                : setConfirmRemove(true)
            }
            className="min-h-12 rounded-full text-[15px] font-semibold disabled:opacity-50"
            style={confirmRemove ? { background: "var(--c-danger-fill)", color: "#fff" } : { color: "var(--c-danger)" }}
          >
            {busy === "remove" ? "断开中…" : confirmRemove ? "确定断开？凭据会一起删除" : "断开连接"}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
