import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  CalendarClock,
  Check,
  FileText,
  Globe,
  History,
  ImageIcon,
  Loader2,
  Mail,
  PenLine,
  PlugZap,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  SquareTerminal,
  Target,
  Users,
  type LucideIcon,
} from "lucide-react";

import { fetchMcpPresets } from "@/lib/api";
import type { McpPresetInfo, SessionAutomationJob } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

import { addGoal, fetchIdeas, refreshIdeas, type Idea, type IdeasPayload } from "./companion-api";

import { ConnectSheet, connectTitle, isConnected, RECOMMENDED_GROUPS, recommendedPresets, ServiceLogo } from "./ConnectSheet";
import { MenuGroup, MenuRow } from "./Menu";
import { MoreServicesSheet } from "./MoreServices";
import { isViewOnly, ManageConnectionSheet } from "./ManageConnectionSheet";
import { GOAL_CHECKIN_PREFIX, cronLabel } from "./muse/goals";
import {
  APPROVAL_TRIGGER_NAME,
  dayLabel,
  type ActivityEntry,
  type ActivityKind,
} from "./presentation";

/** Jobs behind 自动触发; listed as triggers, not as timed tasks. */
export const TRIGGER_JOB_PREFIX = "自动触发：";

/** User-facing tasks: not system jobs, not the internal approval-receipt trigger. */
export function visibleJobs(jobs: SessionAutomationJob[]): SessionAutomationJob[] {
  return jobs.filter(
    (job) =>
      !job.protected &&
      job.name !== APPROVAL_TRIGGER_NAME &&
      !job.name.startsWith(GOAL_CHECKIN_PREFIX) &&
      !job.name.startsWith(TRIGGER_JOB_PREFIX),
  );
}

/** A page's title, as 动态's: big and plain; an explanation only where the page needs one. */
export function PageTitle({ title, subtitle, trailing }: { title: string; subtitle?: string; trailing?: ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-5 pb-3">
      <div className="min-w-0 flex-1">
        <h2 className="text-[32px] font-bold leading-tight">{title}</h2>
        {subtitle && <p className="c-muted mt-1 text-[15px]">{subtitle}</p>}
      </div>
      {trailing}
    </div>
  );
}

function EmptyState({ title, body, icon }: { title: string; body: string; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-8 pt-12 text-center" data-testid="tab-empty-state">
      <span
        className="grid h-14 w-14 place-items-center rounded-2xl"
        style={{ background: "var(--c-fill)", color: "var(--c-primary)" }}
        aria-hidden="true"
      >
        {icon ?? <PlugZap className="h-7 w-7" />}
      </span>
      <p className="mt-4 text-[16px] font-medium">{title}</p>
      <p className="c-muted mt-1 text-[14px]">{body}</p>
    </div>
  );
}

/* ---------- 任务 ---------- */

export function describeSchedule(job: SessionAutomationJob): string {
  const { schedule } = job;
  if (schedule.kind === "at" && schedule.at_ms) return `一次 · ${dayLabel(schedule.at_ms)}`;
  if (schedule.kind === "every" && schedule.every_ms) {
    const minutes = Math.round(schedule.every_ms / 60_000);
    return minutes >= 60 && minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
  }
  if (schedule.kind === "cron" && schedule.expr) return cronLabel(schedule.expr);
  if (schedule.kind === "local") return "由外部触发";
  return "定时";
}

const TONE_STYLE: Record<ActivityEntry["tone"], React.CSSProperties> = {
  ok: { color: "var(--c-online)" },
  bad: { color: "var(--c-danger)" },
  pending: { color: "var(--c-primary)" },
  muted: { color: "var(--c-text-muted)" },
};

const ACTIVITY_ICONS: Record<ActivityKind, LucideIcon> = {
  thinking: Sparkles,
  typing: Sparkles,
  search: Search,
  read: Globe,
  files: FileText,
  run: SquareTerminal,
  image: ImageIcon,
  schedule: CalendarClock,
  send: Send,
  recall: History,
  delegate: Users,
  app: PlugZap,
  working: Sparkles,
};

function EntryIcon({ entry }: { entry: ActivityEntry }) {
  const Icon = entry.kind === "approval" ? Mail : entry.kind === "task" ? CalendarClock : ACTIVITY_ICONS[entry.activity ?? "working"];
  return <Icon className="c-muted h-4 w-4 shrink-0" aria-hidden="true" />;
}

/** Audit trail: everything it did for the user, including actions waiting for approval. */
export function ActivityLog({ entries }: { entries: ActivityEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <section className="px-4 pt-5">
      <p className="c-muted px-1 pb-2 text-[13px] font-medium">最近做过的事</p>
      <ul className="c-card overflow-hidden rounded-[22px]">
        {entries.map((entry, index) => (
          <li key={entry.id} className={`flex items-center gap-3 px-4 py-3 ${index > 0 ? "border-t c-divider" : ""}`}>
            <EntryIcon entry={entry} />
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2 text-[14px] leading-snug">{entry.title}</p>
              <p className="c-muted text-[12px]">{dayLabel(entry.at)}</p>
            </div>
            {entry.status && (
              <span className="shrink-0 text-[13px] font-medium" style={TONE_STYLE[entry.tone]}>
                {entry.status}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------- 连接 ---------- */

function connectionState(preset: McpPresetInfo): { label: string; ok: boolean } {
  if (preset.runtime_status === "connected") return { label: "已连接", ok: true };
  if (preset.runtime_status === "connecting") return { label: "连接中", ok: false };
  if (preset.runtime_status === "failed") return { label: "连接失败", ok: false };
  if (preset.status === "missing_credentials") return { label: "缺少凭据", ok: false };
  return { label: preset.enabled === false ? "已停用" : "已配置", ok: preset.enabled !== false };
}

/** 设置 → 连接: the services it can use for you. */
export function ConnectionsView({ active }: { active: boolean }) {
  const { token } = useClient();
  const [presets, setPresets] = useState<McpPresetInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<McpPresetInfo | null>(null);
  const [managingName, setManagingName] = useState<string | null>(null);
  const [reloadAt, setReloadAt] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  // Follow the latest payload so the sheet reflects each change it makes.
  const managing = presets?.find((preset) => preset.name === managingName) ?? null;

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    fetchMcpPresets(token)
      .then((payload) => {
        if (!cancelled) setPresets(payload.presets);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [active, token, reloadAt]);

  const connected = useMemo(() => (presets ?? []).filter(isConnected), [presets]);
  const groups = useMemo(
    () =>
      RECOMMENDED_GROUPS.map((group) => ({
        title: group.title,
        presets: recommendedPresets(presets, group.names).filter((preset) => !isConnected(preset)),
      })).filter((group) => group.presets.length > 0),
    [presets],
  );

  // A freshly enabled server finishes starting in the background; check back up to a bounded cap.
  const MAX_SETTLE_POLLS = 10;
  const pollCountRef = useRef(0);
  const [pollExhausted, setPollExhausted] = useState(false);
  const settling = connected.some((preset) => preset.runtime_status === "connecting");
  useEffect(() => {
    if (!settling) {
      pollCountRef.current = 0;
      setPollExhausted(false);
    }
  }, [settling]);
  useEffect(() => {
    if (!active || !settling || pollExhausted) return;
    if (pollCountRef.current >= MAX_SETTLE_POLLS) {
      setPollExhausted(true);
      return;
    }
    const timer = window.setTimeout(() => {
      pollCountRef.current += 1;
      setReloadAt(Date.now());
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [active, settling, presets, pollExhausted]);

  return (
    <div className="flex flex-col gap-6 px-4">
      {pollExhausted && settling && (
        <div className="c-card flex items-center gap-3 rounded-2xl px-4 py-3" role="status">
          <span className="c-muted min-w-0 flex-1 text-[13px]">部分服务仍在连接中，可手动刷新状态。</span>
          <button
            type="button"
            onClick={() => {
              pollCountRef.current = 0;
              setPollExhausted(false);
              setReloadAt(Date.now());
            }}
            className="c-pressable shrink-0 rounded-full px-3.5 py-1.5 text-[13px] font-semibold"
            style={{ background: "var(--c-fill)" }}
          >
            刷新状态
          </button>
        </div>
      )}
      {error && (
        <div className="c-card flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
          <AlertCircle className="c-danger h-5 w-5 shrink-0" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-medium">服务列表加载失败</p>
            <p className="c-muted truncate text-[12.5px]">{error}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              setError(null);
              setReloadAt(Date.now());
            }}
            className="c-pressable shrink-0 rounded-full px-3.5 py-1.5 text-[13px] font-semibold"
            style={{ background: "var(--c-fill)" }}
          >
            重试
          </button>
        </div>
      )}
      {presets !== null && connected.length === 0 && groups.length === 0 && (
        <EmptyState title="还没有连接任何服务" body="邮箱、日历、地图等服务接入后，它就能直接替你操作。" />
      )}

      {connected.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h3 className="c-muted px-3.5 text-[13px]">已连接</h3>
          <MenuGroup>
            {connected.map((preset) => {
              const state = connectionState(preset);
              const detail = [
                preset.tool_count ? `${preset.tool_count} 项能力` : null,
                isViewOnly(preset) ? "只允许查看" : null,
                !state.ok && preset.required_fields.length > 0 ? "点一下重新填写" : null,
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <MenuRow
                  key={preset.name}
                  icon={<ServiceLogo preset={preset} size={28} />}
                  label={preset.display_name || preset.name}
                  detail={detail || preset.description}
                  ariaLabel={`管理${preset.display_name || preset.name}`}
                  onSelect={() => setManagingName(preset.name)}
                  trailing={
                    <span className="flex shrink-0 items-center gap-1.5 text-[13px]">
                      <span
                        className={`h-2 w-2 rounded-full ${state.ok ? "c-online" : ""}`}
                        style={state.ok ? undefined : { background: "var(--c-text-muted)" }}
                        aria-hidden="true"
                      />
                      <span className="c-muted">{state.label}</span>
                    </span>
                  }
                />
              );
            })}
          </MenuGroup>
        </section>
      )}

      {groups.map((group) => (
        <section key={group.title} className="flex flex-col gap-1.5">
          <h3 className="c-muted px-3.5 text-[13px]">{group.title}</h3>
          <MenuGroup>
            {group.presets.map((preset) => (
              <MenuRow
                key={preset.name}
                icon={<ServiceLogo preset={preset} size={28} />}
                label={preset.display_name || preset.name}
                detail={preset.description}
                trailing={
                  <button
                    type="button"
                    onClick={() => setEditing(preset)}
                    className="c-primary min-h-8 shrink-0 rounded-full px-3.5 text-[13px] font-semibold"
                    aria-label={connectTitle(preset)}
                  >
                    连接
                  </button>
                }
              />
            ))}
          </MenuGroup>
        </section>
      ))}

      <MenuGroup footnote="Notion、GitHub、飞书等更多服务，或者自己添加一个。">
        <MenuRow icon={<PlugZap className="h-4 w-4" />} label="添加其他服务" onSelect={() => setMoreOpen(true)} />
      </MenuGroup>

      <MoreServicesSheet
        open={moreOpen && !editing}
        presets={presets}
        onClose={() => setMoreOpen(false)}
        onConnect={(preset) => setEditing(preset)}
        onChanged={(payload) => setPresets(payload.presets)}
      />

      <ManageConnectionSheet
        preset={editing ? null : managing}
        onClose={() => {
          setManagingName(null);
          setReloadAt(Date.now());
        }}
        onChanged={(payload) => setPresets(payload.presets)}
        onEditCredentials={setEditing}
      />
      <ConnectSheet
        preset={editing}
        onClose={() => {
          setEditing(null);
          setReloadAt(Date.now());
        }}
        onChanged={(payload) => setPresets(payload.presets)}
      />
    </div>
  );
}

/* ---------- 点子 ---------- */

function formatIdeasUpdated(generatedAt: number | undefined): string | undefined {
  if (!generatedAt || !Number.isFinite(generatedAt)) return undefined;
  const ms = generatedAt > 1e12 ? generatedAt : generatedAt * 1000;
  return `更新于 ${dayLabel(ms)}`;
}

export function IdeasView({
  active,
  onDo,
  onDraft,
}: {
  active: boolean;
  onDo: (prompt: string) => void;
  onDraft?: (prompt: string) => void;
}) {
  const { client, token } = useClient();
  const [payload, setPayload] = useState<IdeasPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [goalBusyKey, setGoalBusyKey] = useState<string | null>(null);
  const [goalSavedKeys, setGoalSavedKeys] = useState<ReadonlySet<string>>(new Set());
  const [goalError, setGoalError] = useState<string | null>(null);

  const run = useCallback(
    async (refresh: boolean) => {
      setLoading(true);
      setError(null);
      try {
        setPayload(refresh ? await refreshIdeas(client) : await fetchIdeas(token));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [client, token],
  );

  useEffect(() => {
    if (active && payload === null && !loading && !error) void run(false);
  }, [active, error, loading, payload, run]);

  const promoteToGoal = async (idea: Idea, key: string) => {
    setGoalBusyKey(key);
    setGoalError(null);
    try {
      await addGoal(client, {
        title: idea.title.slice(0, 60),
        steps: [idea.prompt.slice(0, 120) || idea.reason.slice(0, 120) || idea.title],
        checkin: null,
        due: null,
        category: null,
      });
      setGoalSavedKeys((prev) => new Set(prev).add(key));
    } catch (e) {
      setGoalError(e instanceof Error ? e.message : String(e));
    } finally {
      setGoalBusyKey(null);
    }
  };

  return (
    <div>
      <PageTitle
        title="点子"
        subtitle={payload?.ideas.length ? formatIdeasUpdated(payload.generated_at) : undefined}
        trailing={
          <button
            type="button"
            disabled={loading}
            onClick={() => run(true)}
            aria-label="换一批"
            className="c-pressable grid h-11 w-11 shrink-0 place-items-center rounded-full disabled:opacity-50"
            style={{ background: "var(--c-fill)" }}
          >
            <RefreshCw className={`h-[18px] w-[18px] ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          </button>
        }
      />
      {goalError && (
        <div className="c-card mx-4 mb-3 flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
          <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="c-danger min-w-0 flex-1 truncate text-[13.5px]">{goalError}</span>
          <button
            type="button"
            onClick={() => setGoalError(null)}
            className="c-pressable shrink-0 rounded-full px-3 py-1 text-[12.5px]"
            style={{ background: "var(--c-fill)" }}
          >
            关闭
          </button>
        </div>
      )}
      {error && payload && (
        <div className="c-card mx-4 mb-3 flex items-center gap-3 rounded-2xl px-4 py-3" role="alert">
          <AlertCircle className="c-danger h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[13.5px]">{error}</span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void run(true)}
            className="c-pressable shrink-0 rounded-full px-3 py-1 text-[13px] font-semibold disabled:opacity-50"
            style={{ background: "var(--c-fill)" }}
          >
            重试
          </button>
        </div>
      )}
      {loading && payload && (
        <div
          className="c-card mx-4 mb-2 flex items-center gap-2.5 rounded-2xl px-4 py-2.5 text-[13.5px]"
          role="status"
        >
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" style={{ color: "var(--c-primary)" }} aria-hidden="true" />
          <span>正在结合最新聊天换一批点子…</span>
        </div>
      )}
      {loading && !payload ? (
        <div className="flex flex-col items-center px-8 pt-12 text-center" role="status">
          <span
            className="grid h-14 w-14 place-items-center rounded-2xl"
            style={{ background: "var(--c-accent-soft)", color: "var(--c-primary)" }}
            aria-hidden="true"
          >
            <Sparkles className="h-7 w-7" />
          </span>
          <p className="mt-4 flex items-center gap-2 text-[15px] font-medium">
            <Loader2 className="h-4 w-4 animate-spin" style={{ color: "var(--c-primary)" }} aria-hidden="true" />
            正在构思能顺手帮你的事…
          </p>
          <p className="c-muted mt-1 text-[13px]">结合最近的聊天与记忆挑选中</p>
        </div>
      ) : error && !payload ? (
        <div className="c-card mx-5 mt-4 flex flex-col items-center rounded-3xl px-6 py-7 text-center" role="alert">
          <AlertCircle className="c-danger h-7 w-7" aria-hidden="true" />
          <p className="mt-2.5 text-[15.5px] font-semibold">点子没加载出来</p>
          <p className="c-muted mt-1 max-w-xs text-[13.5px] leading-relaxed">{error}</p>
          <button
            type="button"
            onClick={() => void run(false)}
            className="c-primary mt-4 min-h-10 rounded-full px-5 text-[14px] font-semibold"
          >
            重试
          </button>
        </div>
      ) : !payload?.ideas.length ? (
        <div className="flex flex-col items-center gap-2 px-8 pt-12 text-center" data-testid="ideas-empty-state">
          <span
            className="grid h-14 w-14 place-items-center rounded-2xl"
            style={{ background: "var(--c-fill)", color: "var(--c-primary)" }}
            aria-hidden="true"
          >
            <Sparkles className="h-7 w-7" />
          </span>
          <p className="mt-2 text-[16px] font-semibold">暂时还没有新点子</p>
          <p className="c-muted max-w-xs text-[13.5px] leading-relaxed">
            多跟它聊几句你的日常和打算，或者现在让它结合记忆想几个能顺手帮你的事。
          </p>
          <button
            type="button"
            disabled={loading}
            onClick={() => void run(true)}
            className="c-primary mt-3 inline-flex min-h-11 items-center gap-1.5 rounded-full px-5 text-[14.5px] font-semibold disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" aria-hidden="true" /> 现在想几个
          </button>
        </div>
      ) : (
        // 灵感墙：1 列（手机）/ 2 列（宽屏）Bento 卡片，序号 + 柔光徽章 + 主次分明的操作组。
        <ul className="grid grid-cols-1 gap-3 px-4 pb-6 sm:grid-cols-2" data-testid="ideas-grid">
          {payload.ideas.map((idea, index) => {
            const itemKey = `${index}-${idea.title}`;
            const savedAsGoal = goalSavedKeys.has(itemKey);
            const goalBusy = goalBusyKey === itemKey;
            return (
              <li
                key={itemKey}
                data-testid="idea-card"
                className="c-card c-card-interactive flex min-w-0 flex-col rounded-[22px] p-4 transition duration-200 hover:-translate-y-0.5 hover:shadow-md motion-reduce:transform-none motion-reduce:transition-none"
              >
                <div className="flex items-center justify-between gap-3">
                  <span
                    className="c-muted text-[12.5px] font-semibold tabular-nums tracking-[0.12em]"
                    data-testid="idea-card-index"
                    aria-hidden="true"
                  >
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-full"
                    style={{
                      background: "var(--c-accent-soft)",
                      color: "var(--c-primary)",
                      boxShadow: "0 0 0 4px var(--c-fill), 0 6px 18px -6px var(--c-primary)",
                    }}
                    aria-hidden="true"
                  >
                    <Sparkles className="h-4 w-4" />
                  </span>
                </div>
                <div className="mt-3 min-w-0 flex-1">
                  <p className="text-[17px] font-semibold leading-snug">{idea.title}</p>
                  {idea.reason && <p className="c-muted mt-1.5 line-clamp-3 text-[14px] leading-relaxed">{idea.reason}</p>}
                </div>
                <div className="mt-4 flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => onDo(idea.prompt)}
                    className="c-primary inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-full px-4 text-[14px] font-semibold"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    立即去做
                  </button>
                  <div className="flex gap-2">
                    {onDraft && (
                      <button
                        type="button"
                        onClick={() => onDraft(idea.prompt)}
                        className="c-pressable inline-flex min-h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-3 text-[13px] font-medium"
                        style={{ background: "var(--c-fill)" }}
                      >
                        <PenLine className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        填入输入框
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={goalBusy || savedAsGoal}
                      onClick={() => void promoteToGoal(idea, itemKey)}
                      className="c-pressable inline-flex min-h-10 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-3 text-[13px] font-medium disabled:opacity-65"
                      style={{ background: "var(--c-fill)" }}
                    >
                      {goalBusy ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      ) : savedAsGoal ? (
                        <Check className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--c-online)" }} aria-hidden="true" />
                      ) : (
                        <Target className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                      {savedAsGoal ? "已定为目标" : "定为目标"}
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
