// Hub UI spliced into the CloudCLI bundle: sidebar Claude usage, Agents (scheduled agents) and Models (custom models, OpenRouter, combos).
// Free names resolved from the bundle scope: f (React), _a (ReactDOM), nF (react-dom/client), Qd (auth fetch), Ne (lucide factory), Yr (provider logo), Ae (useTranslation).
const { HubAgentsNav, HubModelsNav, HubPluginsNav, HubGithubNav, HubTelegramNav, HubOptionsNav, HubTelegramPanel, HubReplyTime, HubModelMenu, HubUsageCard, HubOpenModels, HubClawd, HubSettingsPanel, HubSettingsIcons, hubLabel } = (() => {
  const ICONS = __ICONS__;
  const iconCache = {};
  function Icon({ name, className = "h-4 w-4" }) {
    const C = iconCache[name] || (iconCache[name] = Ne(name, ICONS[name].map(([tag, attrs], i) => [tag, { ...attrs, key: String(i) }])));
    return <C className={className} aria-hidden="true" />;
  }

  async function api(path, method = "GET", body) {
    const res = await Qd(`/api/providers${path}`, body === undefined ? { method } : { method, body: JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch {}
    if (!res.ok || json?.success === false) {
      const e = json?.error;
      throw new Error((typeof e === "string" ? e : e?.message) || `Request failed (${res.status})`);
    }
    return json?.data ?? json;
  }

  const span = (ms) => {
    const m = Math.round(Math.abs(ms) / 60000);
    if (m < 1) return "<1m";
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
    const d = Math.floor(h / 24);
    return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
  };
  const until = (iso) => { const t = Date.parse(iso); return isNaN(t) ? "" : t <= Date.now() ? "now" : `in ${span(t - Date.now())}`; };
  const ago = (iso) => { const t = Date.parse(iso); return isNaN(t) ? "" : Date.now() - t < 60000 ? "just now" : `${span(Date.now() - t)} ago`; };
  const dur = (ms) => (ms == null ? "" : ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))}s` : span(ms));

  // Re-run fn every `ms` while the tab is visible.
  function usePoll(fn, ms) {
    f.useEffect(() => {
      fn();
      const id = setInterval(() => document.visibilityState === "visible" && fn(), ms);
      return () => clearInterval(id);
    }, [fn, ms]);
  }

  const btnPrimary = "inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";
  const btnSecondary = "inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50";
  // inputBase has no width so sized inputs (w-20 etc.) aren't overridden by w-full.
  const inputBase = "rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30";
  const inputCls = `${inputBase} w-full`;

  /* ---------- Clawd ---------- */

  // The Claude Code mascot, traced from the CLI's block-character logo: each quadrant block is one 1x2 pixel.
  // [row, fromCol, toCol]; the gaps at (1,5) and (1,12) are the eyes.
  const CLAWD = [[0, 3, 14], [1, 3, 4], [1, 6, 11], [1, 13, 14], [2, 1, 16], [3, 3, 14], [4, 4, 4], [4, 6, 6], [4, 11, 11], [4, 13, 13]];
  function HubClawd({ className = "h-4 w-auto", working = false, title }) {
    return (
      <svg viewBox="0 -1 18 11" className={className} shapeRendering="crispEdges" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : "true"}>
        <g fill="#D97757">
          {working && <animateTransform attributeName="transform" type="translate" values="0 0;0 -1;0 0" dur="0.7s" repeatCount="indefinite" />}
          {CLAWD.map(([row, from, to]) => <rect key={`${row}-${from}`} x={from} y={row * 2} width={to - from + 1} height="2" />)}
          <g opacity="0">
            <rect x="5" y="2" width="1" height="2" />
            <rect x="12" y="2" width="1" height="2" />
            <animate attributeName="opacity" values="0;0;1;0" keyTimes="0;0.9;0.94;1" dur="4.5s" repeatCount="indefinite" />
          </g>
        </g>
      </svg>
    );
  }

  /* ---------- Claude usage ---------- */

  const WINDOWS = [["fiveHour", "Session (5h)"], ["sevenDay", "Week"], ["sevenDayOpus", "Week, Opus"], ["sevenDaySonnet", "Week, Sonnet"]];
  const barColor = (p) => (p >= 90 ? "bg-red-500" : p >= 70 ? "bg-amber-500" : "bg-primary");
  const pctOf = (w) => Math.max(0, Math.min(100, Math.round(w?.utilization ?? 0)));

  function UsageBar({ label, win }) {
    const pct = pctOf(win);
    return (
      <div title={win.resetsAt ? `Resets ${new Date(win.resetsAt).toLocaleString()}` : undefined}>
        <div className="flex items-baseline justify-between gap-2 text-[11px]">
          <span className="truncate text-foreground">{label}</span>
          <span className="flex-shrink-0 tabular-nums text-muted-foreground">
            {win.resetsAt ? `resets ${until(win.resetsAt)} · ` : ""}
            <span className="text-foreground">{pct}%</span>
          </span>
        </div>
        <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
          <div className={`h-full rounded-full ${barColor(pct)}`} style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  }

  // Weekly limit expressed in full 5-hour sessions; the server learns the exchange rate from its own readings.
  function SessionsLeft({ s }) {
    const left = s.left == null ? null : s.left < 10 ? s.left.toFixed(1) : String(Math.round(s.left));
    return (
      <div className="mt-1 text-[11px] text-muted-foreground"
        title={left == null ? "Learning how much of the week one full 5-hour session uses; it needs 30 points of 5-hour use." : `One full 5-hour session used about ${s.perSession.toFixed(1)}% of the week lately. Learned from this server's own readings, so it is an estimate.`}>
        {left == null ? `5h sessions left: learning (${s.points}/30)` : `≈ ${left} five-hour sessions left this week`}
      </div>
    );
  }

  function AccountUsage({ item, showName }) {
    const info = item.accountInfo || {};
    const snap = item.snapshot || {};
    const lim = snap.limits;
    const rows = lim ? WINDOWS.filter(([k]) => lim[k] && lim[k].utilization != null) : [];
    let note = null;
    if (!lim) {
      const code = snap.error?.code;
      note = code === "api_key_account" ? "API key account, no plan limits." : code === "no_credentials" ? "Not signed in to Claude." : snap.error?.message || "Usage is unavailable.";
    } else if (snap.stale) {
      note = snap.rateLimited ? "Rate limited, showing the last known values." : "Offline, showing the last known values.";
    }
    return (
      <div className="space-y-2">
        {showName && <div className="truncate text-[11px] font-medium text-muted-foreground">{info.name || info.email || info.id}</div>}
        {rows.map(([k, label]) => (
          <div key={k}>
            <UsageBar label={label} win={lim[k]} />
            {k === "sevenDay" && snap.sessions && <SessionsLeft s={snap.sessions} />}
          </div>
        ))}
        {lim?.extraUsage?.isEnabled && lim.extraUsage.utilization != null && <UsageBar label="Extra usage" win={{ utilization: lim.extraUsage.utilization }} />}
        {note && <div className="text-[11px] text-muted-foreground">{note}</div>}
      </div>
    );
  }

  // Reply time of Claude chats, from the savings ledger: the last reply and the average over all recorded ones.
  function useReplyTime() {
    const [t, setT] = f.useState(null);
    const load = f.useCallback(async () => {
      try { setT(await api("/agent-plugins/usage")); } catch {}
    }, []);
    usePoll(load, 60000);
    return t?.last ? t : null;
  }

  const secs = (ms) => (ms < 10000 ? `${(ms / 1000).toFixed(1)}s` : dur(ms));

  function HubUsageCard() {
    const [items, setItems] = f.useState(null);
    const replyTime = useReplyTime();
    const [loading, setLoading] = f.useState(false);
    const [open, setOpen] = f.useState(() => localStorage.getItem("hub-usage-open") !== "0");
    const load = f.useCallback(async (refresh) => {
      setLoading(true);
      try {
        setItems((await api(`/claude/limits/all${refresh === true ? "?refresh=1" : ""}`)).snapshots || []);
      } catch {
        setItems((old) => old || []);
      } finally {
        setLoading(false);
      }
    }, []);
    usePoll(load, 60000);
    f.useEffect(() => {
      const onChange = () => load(true);
      window.addEventListener("cloudcli:accounts-changed", onChange);
      return () => window.removeEventListener("cloudcli:accounts-changed", onChange);
    }, [load]);
    if (!items || items.length === 0) return null;
    const main = items.find((x) => x.accountInfo?.isDefault) || items[0];
    const lim = main.snapshot?.limits;
    const summary = lim ? [lim.fiveHour && `5h ${pctOf(lim.fiveHour)}%`, lim.sevenDay && `7d ${pctOf(lim.sevenDay)}%`].filter(Boolean).join(" · ") : "";
    const toggle = () => setOpen((o) => { localStorage.setItem("hub-usage-open", o ? "0" : "1"); return !o; });
    return (
      <div className="px-2 py-1.5">
        <div className="rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2">
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={toggle} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground">
              <Icon name="gauge" className="h-3.5 w-3.5 flex-shrink-0" />
              <span className="font-medium">Claude usage</span>
              {!open && summary && <span className="ml-auto truncate tabular-nums">{summary}</span>}
            </button>
            <button type="button" onClick={() => load(true)} disabled={loading} title="Refresh" aria-label="Refresh Claude usage" className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50">
              <Icon name="refresh-cw" className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
          {open && (
            <div className="scrollbar-thin mt-2 max-h-60 space-y-3 overflow-y-auto overscroll-contain pr-1">
              {items.map((it, i) => <AccountUsage key={it.accountInfo?.id || i} item={it} showName={items.length > 1} />)}
              {replyTime && (
                <div className="flex items-baseline justify-between gap-2 text-[11px]" title="Time from sending a message to the end of Claude's answer">
                  <span className="text-foreground">Reply time</span>
                  <span className="tabular-nums text-muted-foreground">last <span className="text-foreground">{secs(replyTime.last.ms)}</span> · avg <span className="text-foreground">{secs(replyTime.avgMs)}</span></span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  /* ---------- Agents ---------- */

  const PROVIDERS = [["claude", "Claude"], ["codex", "Codex"], ["cursor", "Cursor"], ["opencode", "OpenCode"]];
  const providerName = (p) => (PROVIDERS.find((x) => x[0] === p) || [p, p])[1];
  const baseName = (p) => (p || "").split("/").filter(Boolean).pop() || p || "";
  const scheduleText = (a) =>
    a.scheduleType === "interval" ? `Every ${a.intervalMinutes % 60 === 0 ? `${a.intervalMinutes / 60}h` : `${a.intervalMinutes}m`}`
      : a.scheduleType === "daily" ? `Daily at ${a.dailyTime}`
        : a.scheduleType === "cron" ? `Cron ${a.cronExpr}`
          : "Manual";

  function IconBtn({ icon, label, onClick, disabled, danger }) {
    return (
      <button type="button" onClick={onClick} disabled={disabled} title={label} aria-label={label}
        className={`flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent disabled:opacity-50 ${danger ? "hover:text-red-500" : "hover:text-foreground"}`}>
        <Icon name={icon} className="h-4 w-4" />
      </button>
    );
  }

  function Switch({ checked, onChange, disabled, label }) {
    return (
      <button type="button" role="switch" aria-checked={checked} aria-label={label} title={label} disabled={disabled} onClick={onChange}
        className={`relative inline-flex h-5 w-9 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${checked ? "bg-primary" : "bg-muted"}`}>
        <span className="inline-block h-4 w-4 rounded-full bg-white shadow transition-transform" style={{ transform: `translateX(${checked ? 18 : 2}px)` }} />
      </button>
    );
  }

  function Segmented({ label, value, options, onChange }) {
    return (
      <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap rounded-md border border-border bg-muted/30 p-0.5">
        {options.map(([val, text]) => (
          <button key={val} type="button" role="radio" aria-checked={value === val} onClick={() => onChange(val)}
            className={`rounded px-2.5 py-1 text-xs transition-colors ${value === val ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>
            {text}
          </button>
        ))}
      </div>
    );
  }

  // Free cap value in thousands of tokens; the server accepts 60K..1000K (0 = off).
  function CapField({ value, busy, onApply }) {
    const shown = value > 0 ? String(Math.round(value / 1000)) : "";
    const [text, setText] = f.useState(shown);
    f.useEffect(() => { setText(shown); }, [shown]);
    const n = Number(text);
    const valid = /^\d+$/.test(text) && n >= 60 && n <= 1000;
    const apply = () => { if (valid && text !== shown) onApply(n * 1000); };
    return (
      <div className="flex items-center gap-1.5">
        <input type="number" inputMode="numeric" min={60} max={1000} step={10} aria-label="Custom cap, thousands of tokens" aria-invalid={text !== "" && !valid}
          className={`${inputBase} w-20 py-1 text-xs`} value={text} placeholder="custom" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") apply(); }} />
        <span className="text-xs text-muted-foreground">K</span>
        <button type="button" className={btnSecondary} disabled={busy || !valid || text === shown} onClick={apply}>Set</button>
      </div>
    );
  }

  function Field({ label, hint, group, children }) {
    const Tag = group ? "div" : "label";
    return (
      <Tag className="block" {...(group ? { role: "group", "aria-label": label } : {})}>
        <span className="mb-1 block text-xs font-medium text-foreground">{label}</span>
        {children}
        {hint && <span className="mt-1 block text-[11px] text-muted-foreground">{hint}</span>}
      </Tag>
    );
  }

  function RunItem({ run }) {
    const [open, setOpen] = f.useState(false);
    const ok = run.status === "completed";
    const failed = run.status === "failed";
    return (
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="block w-full rounded-md px-2 py-1.5 text-left transition-colors hover:bg-accent/50">
        <span className="flex items-center gap-2 text-xs">
          <Icon name={ok ? "circle-check" : failed ? "circle-x" : "clock"} className={`h-3.5 w-3.5 flex-shrink-0 ${ok ? "text-emerald-500" : failed ? "text-red-500" : "text-muted-foreground"}`} />
          <span className="text-foreground">{run.startedAt ? new Date(run.startedAt).toLocaleString() : run.status}</span>
          <span className="truncate text-muted-foreground">{[run.trigger === "schedule" ? "scheduled" : "manual", dur(run.durationMs), run.model && run.model !== "default" ? run.model : ""].filter(Boolean).join(" · ")}</span>
        </span>
        {run.summary && (
          <span className={`mt-1 block whitespace-pre-wrap break-words pl-5 font-mono text-[11px] text-muted-foreground ${open ? "" : "line-clamp-2"}`}>{run.summary}</span>
        )}
      </button>
    );
  }

  function AgentRow({ agent, runs, expanded, onExpand, busy, onAction, onEdit }) {
    const [dot, state] = agent.isRunning ? ["bg-primary animate-pulse", "Running"] : agent.enabled ? ["bg-emerald-500", "Active"] : ["bg-muted-foreground/40", "Paused"];
    const meta = [scheduleText(agent), baseName(agent.projectPath), providerName(agent.provider) + (agent.model && agent.model !== "default" ? ` ${agent.model}` : "")].filter(Boolean).join(" · ");
    const startedAt = agent.activeRun?.startedAt;
    const timing = agent.isRunning
      ? `Running${startedAt ? ` for ${span(Date.now() - Date.parse(startedAt))}` : ""}`
      : [agent.nextRunAt && `Next run ${until(agent.nextRunAt)}`, agent.lastRunAt && `last ${ago(agent.lastRunAt)}${agent.lastStatus ? `, ${agent.lastStatus}` : ""}`].filter(Boolean).join(" · ") || (agent.enabled ? "Not run yet" : "Paused");
    return (
      <div className="rounded-lg border border-border bg-card">
        <div className="flex items-start gap-2 p-3">
          <button type="button" onClick={onExpand} aria-expanded={expanded} className="flex min-w-0 flex-1 items-start gap-2.5 text-left">
            <span className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${dot}`} title={state} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{agent.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{meta}</span>
              <span className="block truncate text-xs text-muted-foreground">{timing}</span>
            </span>
          </button>
          <div className="flex flex-shrink-0 items-center gap-0.5">
            {agent.isRunning
              ? <IconBtn icon="square" label="Stop" onClick={() => onAction("stop")} disabled={busy} />
              : <IconBtn icon="play" label="Run now" onClick={() => onAction("run")} disabled={busy} />}
            <IconBtn icon="pencil" label="Edit" onClick={onEdit} />
            <IconBtn icon="trash" label="Delete" onClick={() => onAction("delete")} disabled={busy} danger />
            <span className="ml-1">
              <Switch checked={agent.enabled} onChange={() => onAction("toggle")} disabled={busy} label={agent.enabled ? "Pause schedule" : "Resume schedule"} />
            </span>
          </div>
        </div>
        {expanded && (
          <div className="space-y-3 border-t border-border px-3 py-3">
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">Task</div>
              <p className="whitespace-pre-wrap break-words text-xs text-foreground">{agent.prompt}</p>
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-muted-foreground">Recent runs</div>
              {runs.length === 0
                ? <p className="text-xs text-muted-foreground">No runs yet.</p>
                : <div className="-mx-2">{runs.slice(0, 10).map((r) => <RunItem key={r.id} run={r} />)}</div>}
            </div>
          </div>
        )}
      </div>
    );
  }

  const BLANK = {
    name: "", prompt: "", projectPath: "", provider: "claude", model: "", accountId: "default",
    scheduleType: "daily", intervalMinutes: 60, dailyTime: "09:00", cronExpr: "0 */6 * * *",
    permissionMode: "bypassPermissions", timeoutMinutes: 15, notifyTelegram: "always", keepSession: false, enabled: true,
  };

  function AgentForm({ agent, onCancel, onSaved }) {
    const [v, setV] = f.useState(() => ({ ...BLANK, ...(agent || {}) }));
    const [unit, setUnit] = f.useState(() => (agent && agent.intervalMinutes % 60 !== 0 ? "m" : "h"));
    const [every, setEvery] = f.useState(() => String(agent ? (agent.intervalMinutes % 60 === 0 ? agent.intervalMinutes / 60 : agent.intervalMinutes) : 1));
    const [projects, setProjects] = f.useState(null);
    const [customPath, setCustomPath] = f.useState(false);
    const [models, setModels] = f.useState([]);
    const [accounts, setAccounts] = f.useState([]);
    const [saving, setSaving] = f.useState(false);
    const [err, setErr] = f.useState("");
    const set = (k) => (e) => {
      const val = e && e.target ? (e.target.type === "checkbox" ? e.target.checked : e.target.value) : e;
      setV((o) => ({ ...o, [k]: val }));
    };

    f.useEffect(() => {
      Qd("/api/projects").then((r) => (r.ok ? r.json() : [])).then((list) => {
        const arr = Array.isArray(list) ? list : list?.projects || [];
        setProjects(arr);
        setV((o) => {
          if (o.projectPath) {
            if (!arr.some((p) => p.fullPath === o.projectPath)) setCustomPath(true);
            return o;
          }
          const first = arr.find((p) => p.isStarred) || arr[0];
          return first ? { ...o, projectPath: first.fullPath } : o;
        });
      }).catch(() => setProjects([]));
      api("/claude/accounts").then((d) => setAccounts(d.accounts || [])).catch(() => {});
    }, []);

    f.useEffect(() => {
      let live = true;
      setModels([]);
      api(`/${v.provider}/models`).then((d) => live && setModels(d.models?.OPTIONS || [])).catch(() => {});
      return () => { live = false; };
    }, [v.provider]);

    const hasDefault = models.some((m) => m.value === "default");
    const modelValue = v.model || (hasDefault ? "default" : "");
    const modelOptions = [...(hasDefault ? [] : [{ value: "", label: "Provider default" }]), ...models];
    if (modelValue && !modelOptions.some((m) => m.value === modelValue)) modelOptions.push({ value: modelValue, label: modelValue });

    const save = async (e) => {
      e.preventDefault();
      const minutes = Math.round(Number(every) * (unit === "h" ? 60 : 1));
      if (!v.name.trim()) return setErr("Give the agent a name.");
      if (!v.prompt.trim()) return setErr("Describe what the agent should do.");
      if (v.scheduleType === "interval" && !(minutes >= 1 && minutes <= 10080)) return setErr("The interval must be between 1 minute and 7 days.");
      if (v.scheduleType === "cron" && v.cronExpr.trim().split(/\s+/).length !== 5) return setErr("A cron expression needs 5 fields: minute hour day month weekday.");
      if (!/^\d{1,2}:\d{2}$/.test(v.dailyTime)) return setErr("Pick a time for the daily run.");
      const payload = {
        name: v.name.trim(), prompt: v.prompt.trim(), projectPath: v.projectPath.trim() || undefined,
        provider: v.provider, model: v.model, accountId: v.accountId || "default",
        scheduleType: v.scheduleType, intervalMinutes: minutes, dailyTime: v.dailyTime, cronExpr: v.cronExpr.trim(),
        permissionMode: v.permissionMode, timeoutMinutes: Math.max(1, Math.min(120, Number(v.timeoutMinutes) || 15)),
        notifyTelegram: v.notifyTelegram, keepSession: Boolean(v.keepSession), enabled: Boolean(v.enabled),
      };
      setSaving(true);
      setErr("");
      try {
        if (agent) await api(`/autonomous-agents/${encodeURIComponent(agent.id)}`, "PATCH", payload);
        else await api("/autonomous-agents", "POST", payload);
        onSaved();
      } catch (ex) {
        setErr(ex.message);
        setSaving(false);
      }
    };

    return (
      <form onSubmit={save} className="mx-auto max-w-2xl space-y-5">
        <Field label="Name">
          <input className={inputCls} value={v.name} onChange={set("name")} maxLength={80} placeholder="Nightly log review" autoFocus />
        </Field>
        <Field label="Task" hint="Sent as the prompt on every run. Describe the result you want back.">
          <textarea className={`${inputCls}`} rows={6} value={v.prompt} onChange={set("prompt")}
            placeholder="e.g. Check the server logs for errors since the last run. If there are any, find the cause and summarize it in a few lines." />
        </Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Project" hint={customPath ? "Absolute path on the server." : undefined}>
            {customPath ? (
              <input className={inputCls} value={v.projectPath} onChange={set("projectPath")} placeholder="/workspaces/my-project" />
            ) : (
              <select className={inputCls} value={v.projectPath} onChange={(e) => (e.target.value === "__custom" ? setCustomPath(true) : set("projectPath")(e))}>
                {projects === null && <option value={v.projectPath}>Loading…</option>}
                {(projects || []).map((p) => <option key={p.fullPath} value={p.fullPath}>{p.displayName || baseName(p.fullPath)}</option>)}
                <option value="__custom">Other path…</option>
              </select>
            )}
          </Field>
          <Field label="Agent" group>
            <Segmented label="Agent" value={v.provider} options={PROVIDERS} onChange={(p) => setV((o) => ({ ...o, provider: p, model: "" }))} />
          </Field>
          <Field label="Model">
            <select className={inputCls} value={modelValue} onChange={(e) => setV((o) => ({ ...o, model: e.target.value }))}>
              {modelOptions.map((m) => <option key={m.value} value={m.value}>{m.label || m.value}</option>)}
            </select>
          </Field>
          {v.provider === "claude" && accounts.length > 1 && (
            <Field label="Claude account">
              <select className={inputCls} value={v.accountId} onChange={set("accountId")}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name || a.email || a.id}</option>)}
              </select>
            </Field>
          )}
        </div>

        <Field label="Schedule" group hint={v.scheduleType === "manual" ? "Runs only when you press Run." : v.scheduleType === "interval" ? "Counted from the end of the previous run." : "Server time, Europe/Tallinn."}>
          <div className="flex flex-wrap items-center gap-2">
            <Segmented label="Schedule" value={v.scheduleType} onChange={set("scheduleType")}
              options={[["manual", "Manual"], ["interval", "Interval"], ["daily", "Daily"], ["cron", "Cron"]]} />
            {v.scheduleType === "interval" && (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                every
                <input type="number" min={1} aria-label="Interval" className={`${inputBase} w-20`} value={every} onChange={(e) => setEvery(e.target.value)} />
                <select aria-label="Interval unit" className={`${inputBase} w-28`} value={unit} onChange={(e) => setUnit(e.target.value)}>
                  <option value="m">minutes</option>
                  <option value="h">hours</option>
                </select>
              </span>
            )}
            {v.scheduleType === "daily" && (
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                at
                <input type="time" aria-label="Time of day" className={`${inputBase} w-28`} value={v.dailyTime} onChange={set("dailyTime")} />
              </span>
            )}
            {v.scheduleType === "cron" && (
              <input aria-label="Cron expression" className={`${inputBase} w-36 font-mono`} value={v.cronExpr} onChange={set("cronExpr")} placeholder="0 */6 * * *" />
            )}
          </div>
        </Field>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <Field label="Permissions">
            <select className={inputCls} value={v.permissionMode} onChange={set("permissionMode")}>
              <option value="bypassPermissions">Allow everything</option>
              <option value="acceptEdits">Accept edits</option>
              <option value="default">Ask (blocks unattended runs)</option>
              <option value="plan">Plan only</option>
            </select>
          </Field>
          <Field label="Timeout, minutes">
            <input type="number" min={1} max={120} className={inputCls} value={v.timeoutMinutes} onChange={set("timeoutMinutes")} />
          </Field>
          <Field label="Telegram report">
            <select className={inputCls} value={v.notifyTelegram} onChange={set("notifyTelegram")}>
              <option value="always">Every run</option>
              <option value="errors_only">Only failures</option>
              <option value="never">Off</option>
            </select>
          </Field>
        </div>

        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={Boolean(v.keepSession)} onChange={set("keepSession")} />
            Continue the same conversation on every run
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={Boolean(v.enabled)} onChange={set("enabled")} />
            Schedule enabled
          </label>
        </div>

        {err && <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500">{err}</div>}

        <div className="flex justify-end gap-2 border-t border-border pt-4">
          <button type="button" className={btnSecondary} onClick={onCancel}>Cancel</button>
          <button type="submit" className={btnPrimary} disabled={saving}>{saving ? "Saving…" : agent ? "Save changes" : "Create agent"}</button>
        </div>
      </form>
    );
  }

  /* ---------- Dialog frame and host ---------- */

  // Full-screen on mobile, centered card on desktop. Escape goes back one level (onBack) before closing.
  // Inside Settings the dialogs render as plain panels: no modal, no Escape handling.
  const HubEmbedded = f.createContext(false);
  function DialogFrame({ title: titleSource, subtitle: subtitleSource, onClose, onBack, actions, tabs, children }) {
    const T = useHubT();
    const title = T(titleSource);
    const subtitle = subtitleSource && T(subtitleSource);
    const embedded = f.useContext(HubEmbedded);
    f.useEffect(() => {
      if (embedded) return undefined;
      const onKey = (e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        onBack ? onBack() : onClose();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [embedded, onBack, onClose]);
    if (embedded) {
      return (
        <div className="space-y-4">
          {actions && <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>}
          {tabs}
          {children}
        </div>
      );
    }
    return (
      <div className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-background/80 backdrop-blur-sm md:p-4"
        onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div role="dialog" aria-modal="true" aria-label={title} className="flex h-full w-full flex-col overflow-hidden border border-border bg-background shadow-2xl md:h-[90vh] md:max-w-4xl md:rounded-xl">
          <div className="flex flex-shrink-0 items-center gap-2 border-b border-border px-4 py-3 md:px-5">
            {onBack && <IconBtn icon="arrow-left" label="Back" onClick={onBack} />}
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-foreground">{title}</h2>
              {subtitle && <p className="text-xs text-muted-foreground">{subtitle}</p>}
            </div>
            <div className="ml-auto flex flex-shrink-0 items-center gap-2">
              {actions}
              <IconBtn icon="x" label="Close" onClick={onClose} />
            </div>
          </div>
          {tabs}
          <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">{children}</div>
        </div>
      </div>
    );
  }

  // Dialogs opened from anywhere (sidebar, chat model picker) render into one detached React root.
  let hostRoot = null;
  const closeHost = () => hostRoot && hostRoot.render(null);
  function showHost(el) {
    if (!hostRoot) {
      const div = document.createElement("div");
      document.body.appendChild(div);
      hostRoot = nF.createRoot(div);
    }
    hostRoot.render(el);
  }

  const Alert = ({ children }) => <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500">{children}</div>;

  function EmptyState({ icon, title, text, action }) {
    return (
      <div className="flex flex-col items-center py-12 text-center">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
          <Icon name={icon} className="h-5 w-5 text-muted-foreground" />
        </div>
        <p className="text-sm font-medium text-foreground">{title}</p>
        {text && <p className="mt-1 max-w-sm text-xs text-muted-foreground">{text}</p>}
        {action}
      </div>
    );
  }

  function SectionHead({ title, count, children }) {
    return (
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        {count != null && <span className="text-xs tabular-nums text-muted-foreground">{count}</span>}
        <div className="ml-auto flex items-center gap-2">{children}</div>
      </div>
    );
  }

  /* ---------- Agents dialog ---------- */

  function AgentsDialog({ onClose, onChanged }) {
    const [agents, setAgents] = f.useState(null);
    const [runs, setRuns] = f.useState([]);
    const [editing, setEditing] = f.useState(null); // null | "new" | agent
    const [expanded, setExpanded] = f.useState(null);
    const [busy, setBusy] = f.useState(null);
    const [error, setError] = f.useState("");
    const load = f.useCallback(async () => {
      try {
        const d = await api("/autonomous-agents");
        setAgents(d.agents || []);
        setRuns(d.runs || []);
      } catch (e) {
        setError(e.message);
        setAgents((a) => a || []);
      }
    }, []);
    usePoll(load, 5000);
    const back = f.useCallback(() => setEditing(null), []);

    const act = async (agent, action) => {
      if (action === "delete" && !window.confirm(`Delete the agent "${agent.name}"? Its run history stays.`)) return;
      setBusy(agent.id);
      setError("");
      try {
        const id = encodeURIComponent(agent.id);
        if (action === "delete") await api(`/autonomous-agents/${id}`, "DELETE");
        else if (action === "toggle") await api(`/autonomous-agents/${id}/toggle`, "POST", { enabled: !agent.enabled });
        else await api(`/autonomous-agents/${id}/${action}`, "POST", {});
        if (action === "run") setExpanded(agent.id);
        await load();
        onChanged();
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(null);
      }
    };

    const newBtn = !editing && agents && agents.length > 0 && (
      <button type="button" className={btnPrimary} onClick={() => setEditing("new")}>
        <Icon name="plus" className="h-3.5 w-3.5" />New agent
      </button>
    );
    return (
      <DialogFrame title={editing ? (editing === "new" ? "New agent" : "Edit agent") : "Agents"}
        subtitle={editing ? null : "Run a prompt in a project on a schedule. Results are saved below and can be sent to Telegram."}
        onClose={onClose} onBack={editing ? back : null} actions={newBtn}>
        {editing ? (
          <AgentForm agent={editing === "new" ? null : editing} onCancel={back}
            onSaved={async () => { setEditing(null); await load(); onChanged(); }} />
        ) : (
          <div className="space-y-2">
            {error && <Alert>{error}</Alert>}
            {agents === null && <p className="py-12 text-center text-xs text-muted-foreground">Loading…</p>}
            {agents && agents.length === 0 && (
              <EmptyState icon="bot" title="No agents yet"
                text="For example: review yesterday's commits every morning, or check the server every hour and report problems."
                action={<button type="button" className={`${btnPrimary} mt-4`} onClick={() => setEditing("new")}><Icon name="plus" className="h-3.5 w-3.5" />Create agent</button>} />
            )}
            {(agents || []).map((a) => (
              <AgentRow key={a.id} agent={a} runs={runs.filter((r) => r.agentId === a.id)} busy={busy === a.id}
                expanded={expanded === a.id} onExpand={() => setExpanded((x) => (x === a.id ? null : a.id))}
                onAction={(action) => act(a, action)} onEdit={() => setEditing(a)} />
            ))}
          </div>
        )}
      </DialogFrame>
    );
  }

  /* ---------- Models ---------- */

  const MODEL_PROVIDERS = ["claude", "codex", "cursor", "opencode"];
  const OR_BASE = "https://openrouter.ai/api";
  const isOpenRouter = (m) => /openrouter\.ai/i.test(m?.baseUrl || "");
  const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };
  const notifyModels = () => window.dispatchEvent(new CustomEvent("cloudcli:models-changed"));
  const modelLabel = (catalogs, provider, id) => (catalogs[provider]?.OPTIONS || []).find((o) => o.value === id)?.label || id;

  function TestResult({ result }) {
    if (!result) return null;
    if (result.pending) return <p className="mt-1 text-xs text-muted-foreground">Testing…</p>;
    return (
      <p className={`mt-1 break-words text-xs ${result.ok ? "text-emerald-500" : "text-red-500"}`}>
        {result.ok ? `Works, ${result.latencyMs} ms` : `Failed${result.status ? ` (HTTP ${result.status})` : ""}: ${result.message || "no response"}`}
      </p>
    );
  }

  async function runTest(provider, body, setResult) {
    setResult({ pending: true });
    try { setResult(await api(`/${provider}/models/test`, "POST", body)); } catch (e) { setResult({ ok: false, message: e.message }); }
  }

  function ModelForm({ provider, model, effortLevels, preset, withEndpoint, onCancel, onSaved }) {
    const endpoint = withEndpoint ?? Boolean(model?.baseUrl);
    const [v, setV] = f.useState(() => ({
      name: model?.label || "", id: model?.value || "", baseUrl: model?.baseUrl || preset?.baseUrl || "", apiKey: "",
      authType: model?.authType || preset?.authType || "auth_token",
      effort: model?.effort?.values?.map((x) => x.value) || [], effortDefault: model?.effort?.default || "",
    }));
    const [saving, setSaving] = f.useState(false);
    const [err, setErr] = f.useState("");
    const [test, setTest] = f.useState(null);
    const set = (k) => (e) => setV((o) => ({ ...o, [k]: e.target.value }));
    const toggleEffort = (lvl) => setV((o) => {
      const effort = o.effort.includes(lvl) ? o.effort.filter((x) => x !== lvl) : effortLevels.filter((x) => x === lvl || o.effort.includes(x));
      return { ...o, effort, effortDefault: effort.includes(o.effortDefault) ? o.effortDefault : "" };
    });
    const body = () => ({
      model: v.name.trim(), id: v.id.trim(),
      ...(endpoint ? { baseUrl: v.baseUrl.trim(), authType: provider === "claude" ? v.authType : undefined } : {}),
      ...(v.apiKey.trim() ? { apiKey: v.apiKey.trim() } : {}),
      effort: v.effort.length ? { values: v.effort, ...(v.effortDefault ? { default: v.effortDefault } : {}) } : null,
    });
    const save = async (e) => {
      e.preventDefault();
      if (!v.name.trim() || !v.id.trim()) return setErr("Name and model ID are required.");
      if (/\s/.test(v.id.trim())) return setErr("The model ID cannot contain spaces.");
      setSaving(true);
      setErr("");
      try {
        const d = model ? await api(`/${provider}/models/${model.recordId}`, "PATCH", body()) : await api(`/${provider}/models`, "POST", body());
        onSaved(d.models);
      } catch (ex) {
        setErr(ex.message);
        setSaving(false);
      }
    };
    return (
      <form onSubmit={save} className="space-y-4 rounded-lg border border-border bg-card p-4">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="Name" hint="Shown in the model picker.">
            <input className={inputCls} value={v.name} onChange={set("name")} maxLength={80} placeholder="DeepSeek R1" autoFocus />
          </Field>
          <Field label="Model ID" hint="Sent to the API as the model name.">
            <input className={`${inputCls} font-mono`} value={v.id} onChange={set("id")} maxLength={200} placeholder="deepseek-reasoner" />
          </Field>
          {endpoint && (
            <Field label="Base URL" hint={`Leave empty for the default ${provider === "claude" ? "Anthropic" : "OpenAI"} endpoint.`}>
              <input className={`${inputCls} font-mono`} value={v.baseUrl} onChange={set("baseUrl")} placeholder={provider === "claude" ? "https://api.deepseek.com/anthropic" : "https://api.example.com/v1"} />
            </Field>
          )}
          {endpoint && (
            <Field label="API key" hint={model?.hasApiKey ? "A key is saved. Leave empty to keep it." : "Stored on the server, never shown again."}>
              <input type="password" autoComplete="off" className={inputCls} value={v.apiKey} onChange={set("apiKey")} placeholder={model?.hasApiKey ? "••••••••" : ""} />
            </Field>
          )}
          {provider === "claude" && endpoint && (
            <Field label="Send the key as">
              <select className={inputCls} value={v.authType} onChange={set("authType")}>
                <option value="auth_token">Authorization: Bearer</option>
                <option value="api_key">x-api-key</option>
              </select>
            </Field>
          )}
        </div>
        {effortLevels.length > 0 && (
          <Field label="Reasoning levels" group hint="Levels the model accepts. Leave all off to hide the reasoning control for it.">
            <div className="flex flex-wrap items-center gap-1.5">
              {effortLevels.map((lvl) => (
                <button key={lvl} type="button" role="checkbox" aria-checked={v.effort.includes(lvl)} onClick={() => toggleEffort(lvl)}
                  className={`rounded-md border px-2 py-0.5 text-xs transition-colors ${v.effort.includes(lvl) ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground"}`}>
                  {lvl}
                </button>
              ))}
              {v.effort.length > 0 && (
                <select aria-label="Default level" className={`${inputBase} ml-2 w-36`} value={v.effortDefault} onChange={set("effortDefault")}>
                  <option value="">No default</option>
                  {v.effort.map((lvl) => <option key={lvl} value={lvl}>Default: {lvl}</option>)}
                </select>
              )}
            </div>
          </Field>
        )}
        {err && <Alert>{err}</Alert>}
        <TestResult result={test} />
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" style={{ marginRight: "auto" }} className={btnSecondary} disabled={!v.id.trim() || test?.pending}
            onClick={() => runTest(provider, { modelId: v.id.trim(), recordId: model?.recordId, ...(endpoint ? { baseUrl: v.baseUrl.trim(), authType: v.authType } : {}), ...(v.apiKey.trim() ? { apiKey: v.apiKey.trim() } : {}) }, setTest)}>
            <Icon name="zap" className="h-3.5 w-3.5" />Test
          </button>
          <button type="button" className={btnSecondary} onClick={onCancel}>Cancel</button>
          <button type="submit" className={btnPrimary} disabled={saving}>{saving ? "Saving…" : model ? "Save" : "Add model"}</button>
        </div>
      </form>
    );
  }

  function CustomModelRow({ provider, model, onEdit, onChanged }) {
    const [test, setTest] = f.useState(null);
    const [busy, setBusy] = f.useState(false);
    const remove = async () => {
      if (!window.confirm(`Remove "${model.label}"?`)) return;
      setBusy(true);
      try { onChanged((await api(`/${provider}/models/${model.recordId}`, "DELETE")).models); } catch (e) { setTest({ ok: false, message: e.message }); setBusy(false); }
    };
    const meta = [model.baseUrl ? hostOf(model.baseUrl) : "default endpoint", model.hasApiKey && "key saved", model.effort?.values?.length && `reasoning: ${model.effort.values.map((x) => x.value).join(", ")}`].filter(Boolean).join(" · ");
    return (
      <div className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-medium text-foreground">{model.label}</span>
            <span className="truncate font-mono text-xs text-muted-foreground">{model.value}</span>
          </div>
          <div className="truncate text-xs text-muted-foreground">{meta}</div>
          <TestResult result={test} />
        </div>
        <div className="flex flex-shrink-0 items-center gap-0.5">
          <IconBtn icon="zap" label="Test" disabled={test?.pending} onClick={() => runTest(provider, { recordId: model.recordId, modelId: model.value }, setTest)} />
          <IconBtn icon="pencil" label="Edit" onClick={onEdit} />
          <IconBtn icon="trash" label="Remove" danger disabled={busy} onClick={remove} />
        </div>
      </div>
    );
  }

  function ProviderModelsTab({ provider, catalog, onChanged, onGoCustom }) {
    const [editing, setEditing] = f.useState(null); // null | "new" | model option
    const [query, setQuery] = f.useState("");
    const [err, setErr] = f.useState("");
    if (!catalog) return <p className="py-12 text-center text-xs text-muted-foreground">Loading…</p>;
    const opts = catalog.OPTIONS || [];
    const custom = opts.filter((o) => o.isCustom && !o.baseUrl);
    const builtin = opts.filter((o) => !o.isCustom && !o.isCombo);
    const q = query.trim().toLowerCase();
    const shown = q ? builtin.filter((o) => `${o.label} ${o.value}`.toLowerCase().includes(q)) : builtin;
    const saved = (models) => { setEditing(null); onChanged(provider, models); };
    const setOnly = async () => {
      setErr("");
      try { onChanged(provider, (await api(`/${provider}/models/custom-only`, "PUT", { enabled: !catalog.CUSTOM_MODELS_ONLY })).models); } catch (e) { setErr(e.message); }
    };
    return (
      <div className="space-y-6">
        {catalog.error && <Alert>{catalog.error}</Alert>}
        <section>
          <SectionHead title="Your models" count={custom.length || null}>
            {!editing && <button type="button" className={btnSecondary} onClick={() => setEditing("new")}><Icon name="plus" className="h-3.5 w-3.5" />Add model</button>}
          </SectionHead>
          <div className="space-y-2">
            {editing === "new" && <ModelForm provider={provider} effortLevels={catalog.EFFORT_LEVELS || []} onCancel={() => setEditing(null)} onSaved={saved} />}
            {custom.map((m) => editing && editing !== "new" && editing.recordId === m.recordId
              ? <ModelForm key={m.recordId} provider={provider} model={m} effortLevels={catalog.EFFORT_LEVELS || []} onCancel={() => setEditing(null)} onSaved={saved} />
              : <CustomModelRow key={m.recordId} provider={provider} model={m} onEdit={() => setEditing(m)} onChanged={(models) => onChanged(provider, models)} />)}
            {custom.length === 0 && editing !== "new" && (
              <p className="text-xs text-muted-foreground">
                Add a model ID the list below doesn't have yet.
                {(provider === "claude" || provider === "codex") && (
                  <> For another {provider === "claude" ? "Anthropic" : "OpenAI"}-compatible API, use{" "}
                    <button type="button" className="text-primary hover:underline" onClick={onGoCustom}>Custom API</button>.</>
                )}
              </p>
            )}
            {custom.length > 0 && (
              <label className="flex items-center gap-2 pt-1 text-sm text-foreground">
                <Switch checked={Boolean(catalog.CUSTOM_MODELS_ONLY)} onChange={setOnly} label="Only my models in the picker" />
                Only my models in the picker
              </label>
            )}
            {err && <Alert>{err}</Alert>}
          </div>
        </section>
        <section>
          <SectionHead title="Built-in" count={builtin.length}>
            {builtin.length > 12 && <input type="search" aria-label="Search models" className={`${inputBase} w-36`} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" />}
          </SectionHead>
          {catalog.CUSTOM_MODELS_ONLY && builtin.length === 0
            ? <p className="text-xs text-muted-foreground">Hidden while "Only my models in the picker" is on.</p>
            : (
              <div className="divide-y divide-border rounded-lg border border-border">
                {shown.map((o) => (
                  <div key={o.value} className="flex items-baseline gap-3 px-3 py-2">
                    <span className="flex-shrink-0 truncate text-sm text-foreground" style={{ width: "11rem" }}>{o.label}</span>
                    <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground md:block" title={o.description}>{o.description || ""}</span>
                    <span className="ml-auto flex-shrink-0 truncate font-mono text-xs text-muted-foreground">{o.value}</span>
                    {o.value === catalog.DEFAULT && <span className="flex-shrink-0 rounded bg-muted px-1.5 text-[11px] text-muted-foreground">default</span>}
                  </div>
                ))}
                {shown.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">Nothing matches "{query}".</p>}
              </div>
            )}
        </section>
      </div>
    );
  }

  let orCatalog = null; // OpenRouter's public model list, fetched once per page load
  const orShortName = (name) => (name.includes(": ") ? name.split(": ").slice(1).join(": ") : name);
  const perMillion = (p) => { const n = Number(p) * 1e6; return !isFinite(n) || n < 0 ? null : n === 0 ? "0" : n < 10 ? n.toFixed(2).replace(/\.?0+$/, "") : String(Math.round(n)); };
  const ctxText = (n) => (!n ? "" : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}K`);

  function OpenRouterTab({ catalog, onChanged }) {
    const added = (catalog?.OPTIONS || []).filter((o) => o.isCustom && isOpenRouter(o));
    const addedIds = new Set(added.map((o) => o.value));
    const [key, setKey] = f.useState("");
    const hasSavedKey = added.some((m) => m.hasApiKey);
    const [list, setList] = f.useState(orCatalog);
    const [query, setQuery] = f.useState("");
    const [limit, setLimit] = f.useState(30);
    const [busy, setBusy] = f.useState(null);
    const [msg, setMsg] = f.useState(null);
    const [editing, setEditing] = f.useState(null);
    const keyRef = f.useRef(null);
    f.useEffect(() => {
      if (orCatalog) return;
      fetch("https://openrouter.ai/api/v1/models").then((r) => r.json()).then((d) => {
        orCatalog = (d.data || []).map((m) => ({ id: m.id, name: m.name || m.id, ctx: m.context_length, inP: perMillion(m.pricing?.prompt), outP: perMillion(m.pricing?.completion) }));
        setList(orCatalog);
      }).catch((e) => setList({ error: e.message }));
    }, []);

    const add = async (m) => {
      if (!key.trim() && !hasSavedKey) { setMsg({ ok: false, text: "Paste your OpenRouter API key first." }); keyRef.current?.focus(); return; }
      setBusy(m.id);
      setMsg(null);
      try {
        const d = await api("/claude/models", "POST", { model: `${orShortName(m.name)} · OpenRouter`.slice(0, 80), id: m.id, baseUrl: OR_BASE, ...(key.trim() ? { apiKey: key.trim() } : {}), authType: "auth_token" });
        onChanged("claude", d.models);
        setMsg({ ok: true, text: `${orShortName(m.name)} added. Pick it in the Claude model list.` });
      } catch (e) {
        setMsg({ ok: false, text: e.message });
      } finally {
        setBusy(null);
      }
    };
    const replaceKey = async () => {
      if (!key.trim()) { keyRef.current?.focus(); return; }
      setBusy("key");
      setMsg(null);
      try {
        let models = null;
        for (const m of added) models = (await api(`/claude/models/${m.recordId}`, "PATCH", { model: m.label, id: m.value, baseUrl: m.baseUrl, authType: m.authType || "auth_token", apiKey: key.trim() })).models;
        onChanged("claude", models);
        setMsg({ ok: true, text: `Key updated on ${added.length} model${added.length === 1 ? "" : "s"}.` });
      } catch (e) {
        setMsg({ ok: false, text: e.message });
      } finally {
        setBusy(null);
      }
    };

    const q = query.trim().toLowerCase();
    const rows = Array.isArray(list) ? list.filter((m) => !q || `${m.id} ${m.name}`.toLowerCase().includes(q)) : [];
    return (
      <div className="space-y-6">
        <p className="text-sm text-muted-foreground">
          OpenRouter models run through Claude Code via OpenRouter's Anthropic-compatible API and appear in the Claude model picker.
          Models outside Anthropic may not support every Claude Code feature.
        </p>
        <section>
          <SectionHead title="API key">
            <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noopener noreferrer" className="text-xs text-primary hover:underline">Get a key</a>
          </SectionHead>
          <div className="flex flex-wrap gap-2">
            <input ref={keyRef} type="password" autoComplete="off" aria-label="OpenRouter API key" className={`${inputBase} min-w-0 flex-1`} value={key} onChange={(e) => setKey(e.target.value)} placeholder={hasSavedKey ? "Saved key is used" : "sk-or-v1-…"} />
            {added.length > 0 && key.trim() && <button type="button" className={btnSecondary} disabled={busy === "key"} onClick={replaceKey}>{busy === "key" ? "Updating…" : "Replace saved key"}</button>}
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {hasSavedKey ? "Your key is saved on the server and used for every model you add. Paste a new one to replace it." : "Stored on the server and reused for every OpenRouter model you add."}
          </p>
          {msg && <p role="status" className={`mt-2 text-xs ${msg.ok ? "text-emerald-500" : "text-red-500"}`}>{msg.text}</p>}
        </section>
        {added.length > 0 && (
          <section>
            <SectionHead title="Added" count={added.length} />
            <div className="space-y-2">
              {added.map((m) => editing?.recordId === m.recordId
                ? <ModelForm key={m.recordId} provider="claude" model={m} effortLevels={[]} withEndpoint onCancel={() => setEditing(null)} onSaved={(models) => { setEditing(null); onChanged("claude", models); }} />
                : <CustomModelRow key={m.recordId} provider="claude" model={m} onEdit={() => setEditing(m)} onChanged={(models) => onChanged("claude", models)} />)}
            </div>
          </section>
        )}
        <section>
          <SectionHead title="Catalog" count={Array.isArray(list) ? list.length : null}>
            <input type="search" aria-label="Search OpenRouter models" className={`${inputBase} w-56`} value={query} onChange={(e) => { setQuery(e.target.value); setLimit(30); }} placeholder="Search, e.g. deepseek" />
          </SectionHead>
          {list === null && <p className="text-xs text-muted-foreground">Loading the OpenRouter catalog…</p>}
          {list?.error && <Alert>Could not load the catalog: {list.error}</Alert>}
          {Array.isArray(list) && (
            <div className="divide-y divide-border rounded-lg border border-border">
              {rows.slice(0, limit).map((m) => (
                <div key={m.id} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-foreground">{m.name}</div>
                    <div className="truncate font-mono text-xs text-muted-foreground">{m.id}</div>
                  </div>
                  <div className="hidden flex-shrink-0 text-xs tabular-nums text-muted-foreground md:block" style={{ textAlign: "right" }}>
                    {m.inP != null && <div>{m.inP === "0" && m.outP === "0" ? "free" : `$${m.inP} / $${m.outP} per 1M`}</div>}
                    {m.ctx ? <div>{ctxText(m.ctx)} context</div> : null}
                  </div>
                  {addedIds.has(m.id)
                    ? <span className="flex w-20 flex-shrink-0 items-center justify-center gap-1 text-xs text-emerald-500"><Icon name="check" className="h-3.5 w-3.5" />Added</span>
                    : <button type="button" className={`${btnSecondary} w-20 justify-center`} disabled={busy === m.id} onClick={() => add(m)}>{busy === m.id ? "…" : "Add"}</button>}
                </div>
              ))}
              {rows.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">Nothing matches "{query}".</p>}
              {rows.length > limit && (
                <button type="button" className="w-full px-3 py-2 text-center text-xs text-muted-foreground hover:bg-accent/50 hover:text-foreground" onClick={() => setLimit((n) => n + 50)}>
                  Show more ({rows.length - limit} left)
                </button>
              )}
            </div>
          )}
        </section>
      </div>
    );
  }

  /* ---------- Custom API endpoints ---------- */

  const API_KINDS = [["claude", "Anthropic-compatible"], ["codex", "OpenAI-compatible"]];
  const kindName = (p) => (p === "claude" ? "Anthropic-compatible, runs in Claude Code" : "OpenAI-compatible, runs in Codex");
  const normBase = (u) => u.trim().replace(/\/+$/, "");
  // OpenRouter models on Claude have their own tab.
  const isEndpointModel = (o, provider) => o.isCustom && o.baseUrl && !(provider === "claude" && isOpenRouter(o));

  // Key + model list + manual entry for one endpoint. Used for a new endpoint and for adding to an existing one.
  // The server keeps the key per endpoint: once one model has it, new models and model listing reuse it.
  function AddModelsPanel({ provider, baseUrl, authType, existingIds, hasSavedKey, onChanged }) {
    const [key, setKey] = f.useState("");
    const [found, setFound] = f.useState(null);
    const [loading, setLoading] = f.useState(false);
    const [manual, setManual] = f.useState({ id: "", name: "" });
    const [busy, setBusy] = f.useState(null);
    const [msg, setMsg] = f.useState(null);
    const [query, setQuery] = f.useState("");
    const validUrl = /^https?:\/\/\S+$/i.test(baseUrl.trim());

    const load = async () => {
      if (!validUrl) return setMsg({ ok: false, text: "Enter the base URL first." });
      setLoading(true);
      setMsg(null);
      try {
        setFound((await api(`/${provider}/models/discover`, "POST", { baseUrl: normBase(baseUrl), ...(key.trim() ? { apiKey: key.trim() } : {}) })).models);
      } catch (e) {
        setFound(null);
        setMsg({ ok: false, text: `${e.message} You can still enter model IDs by hand.` });
      } finally {
        setLoading(false);
      }
    };
    const add = async (id, name) => {
      if (!validUrl) return setMsg({ ok: false, text: "Enter the base URL first." });
      if (!key.trim() && !hasSavedKey) return setMsg({ ok: false, text: "Enter the API key. For a local server without keys, type anything." });
      if (!id.trim() || /\s/.test(id.trim())) return setMsg({ ok: false, text: "Enter a model ID without spaces." });
      setBusy(id);
      setMsg(null);
      try {
        const d = await api(`/${provider}/models`, "POST", {
          model: (name.trim() || id.trim()).slice(0, 80), id: id.trim(), baseUrl: normBase(baseUrl), ...(key.trim() ? { apiKey: key.trim() } : {}),
          ...(provider === "claude" ? { authType } : {}),
        });
        onChanged(provider, d.models);
        setMsg({ ok: true, text: `${name.trim() || id.trim()} added to the ${providerName(provider)} model picker.` });
        if (id === manual.id) setManual({ id: "", name: "" });
      } catch (e) {
        setMsg({ ok: false, text: e.message });
      } finally {
        setBusy(null);
      }
    };
    const q = query.trim().toLowerCase();
    const rows = (found || []).filter((m) => !q || `${m.id} ${m.name}`.toLowerCase().includes(q));
    return (
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          <input type="password" autoComplete="off" aria-label="API key" className={`${inputBase} min-w-0 flex-1`} value={key} onChange={(e) => setKey(e.target.value)} placeholder={hasSavedKey ? "Saved key is used" : "API key"} />
          <button type="button" className={btnSecondary} disabled={loading} onClick={load}>
            <Icon name="refresh-cw" className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />Load models
          </button>
        </div>
        <p className="text-[11px] text-muted-foreground">
          {hasSavedKey
            ? "A key is saved for this endpoint and is used for new models. Paste one only to use a different key for the models you add next."
            : "Required: without its own key the agent would send your account token to this URL. Stored on the server and reused for every model on this endpoint."}
        </p>
        {found && (
          <div className="rounded-lg border border-border">
            {found.length > 8 && (
              <div className="border-b border-border p-2">
                <input type="search" aria-label="Filter models" className={inputCls} value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Filter ${found.length} models`} />
              </div>
            )}
            <div className="max-h-64 divide-y divide-border overflow-y-auto">
              {rows.map((m) => (
                <div key={m.id} className="flex items-center gap-3 px-3 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm text-foreground">{m.name}</div>
                    {m.name !== m.id && <div className="truncate font-mono text-xs text-muted-foreground">{m.id}</div>}
                  </div>
                  {existingIds.has(m.id)
                    ? <span className="flex w-20 flex-shrink-0 items-center justify-center gap-1 text-xs text-emerald-500"><Icon name="check" className="h-3.5 w-3.5" />Added</span>
                    : <button type="button" className={`${btnSecondary} w-20 justify-center`} disabled={busy === m.id} onClick={() => add(m.id, m.name)}>{busy === m.id ? "…" : "Add"}</button>}
                </div>
              ))}
              {rows.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">{found.length ? `Nothing matches "${query}".` : "The endpoint returned no models."}</p>}
            </div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <input aria-label="Model ID" className={`${inputBase} min-w-0 flex-1 font-mono`} value={manual.id} onChange={(e) => setManual((o) => ({ ...o, id: e.target.value }))} placeholder="Model ID, e.g. deepseek-chat" />
          <input aria-label="Display name" className={`${inputBase} min-w-0 flex-1`} value={manual.name} onChange={(e) => setManual((o) => ({ ...o, name: e.target.value }))} placeholder="Name in the picker (optional)" />
          <button type="button" className={btnPrimary} disabled={busy === manual.id && !!manual.id} onClick={() => add(manual.id, manual.name)}>
            <Icon name="plus" className="h-3.5 w-3.5" />Add
          </button>
        </div>
        {msg && <p role="status" className={`text-xs ${msg.ok ? "text-emerald-500" : "text-red-500"}`}>{msg.text}</p>}
      </div>
    );
  }

  function ConnectEndpoint({ catalogs, onChanged, onClose }) {
    const [provider, setProvider] = f.useState("claude");
    const [baseUrl, setBaseUrl] = f.useState("");
    const [authType, setAuthType] = f.useState("auth_token");
    const existingIds = new Set((catalogs[provider]?.OPTIONS || []).map((o) => o.value));
    const hasSavedKey = (catalogs[provider]?.OPTIONS || []).some((o) => o.isCustom && o.hasApiKey && o.baseUrl && normBase(o.baseUrl).toLowerCase() === normBase(baseUrl).toLowerCase());
    return (
      <div className="space-y-4 rounded-lg border border-border bg-card p-4">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-semibold text-foreground">Connect an API</h4>
          <span className="ml-auto"><IconBtn icon="x" label="Close the form" onClick={onClose} /></span>
        </div>
        <Field label="Type" group hint={provider === "claude" ? "Speaks the Anthropic Messages API. Models run in Claude Code." : "Speaks the OpenAI API. Models run in Codex."}>
          <Segmented label="Type" value={provider} options={API_KINDS} onChange={setProvider} />
        </Field>
        <div className={`grid grid-cols-1 gap-4 ${provider === "claude" ? "md:grid-cols-3" : ""}`}>
          <div className={provider === "claude" ? "md:col-span-2" : ""}>
            <Field label="Base URL" hint={provider === "claude" ? "Without /v1/messages, e.g. https://api.deepseek.com/anthropic" : "Usually ends with /v1, e.g. https://api.together.xyz/v1"}>
              <input className={`${inputCls} font-mono`} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://" autoFocus />
            </Field>
          </div>
          {provider === "claude" && (
            <Field label="Send the key as">
              <select className={inputCls} value={authType} onChange={(e) => setAuthType(e.target.value)}>
                <option value="auth_token">Authorization: Bearer</option>
                <option value="api_key">x-api-key</option>
              </select>
            </Field>
          )}
        </div>
        <AddModelsPanel key={provider} provider={provider} baseUrl={baseUrl} authType={authType} existingIds={existingIds} hasSavedKey={hasSavedKey} onChanged={onChanged} />
      </div>
    );
  }

  function EndpointCard({ provider, baseUrl, models, catalogs, onChanged }) {
    const [adding, setAdding] = f.useState(false);
    const [editing, setEditing] = f.useState(null);
    const [err, setErr] = f.useState("");
    const removeAll = async () => {
      if (!window.confirm(`Remove ${baseUrl} and its ${models.length} model${models.length === 1 ? "" : "s"}?`)) return;
      setErr("");
      try {
        let last = null;
        for (const m of models) last = (await api(`/${provider}/models/${m.recordId}`, "DELETE")).models;
        onChanged(provider, last);
      } catch (e) {
        setErr(e.message);
      }
    };
    return (
      <div className="rounded-lg border border-border bg-card">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <Yr provider={provider} className="h-4 w-4 flex-shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-mono text-sm text-foreground">{baseUrl}</div>
            <div className="text-xs text-muted-foreground">{kindName(provider)}</div>
          </div>
          <button type="button" className={btnSecondary} onClick={() => setAdding((a) => !a)}><Icon name={adding ? "x" : "plus"} className="h-3.5 w-3.5" />{adding ? "Close" : "Add models"}</button>
          <IconBtn icon="trash" label="Remove endpoint" danger onClick={removeAll} />
        </div>
        <div className="space-y-2 p-3">
          {err && <Alert>{err}</Alert>}
          {adding && (
            <div className="rounded-lg border border-border p-3">
              <AddModelsPanel provider={provider} baseUrl={baseUrl} authType={models[0]?.authType || "auth_token"} hasSavedKey={models.some((m) => m.hasApiKey)} existingIds={new Set((catalogs[provider]?.OPTIONS || []).map((o) => o.value))} onChanged={onChanged} />
            </div>
          )}
          {models.map((m) => editing?.recordId === m.recordId
            ? <ModelForm key={m.recordId} provider={provider} model={m} effortLevels={catalogs[provider]?.EFFORT_LEVELS || []} withEndpoint onCancel={() => setEditing(null)} onSaved={(ms) => { setEditing(null); onChanged(provider, ms); }} />
            : <CustomModelRow key={m.recordId} provider={provider} model={m} onEdit={() => setEditing(m)} onChanged={(ms) => onChanged(provider, ms)} />)}
        </div>
      </div>
    );
  }

  function CustomApiTab({ catalogs, onChanged }) {
    const [connecting, setConnecting] = f.useState(false);
    const groups = [];
    for (const provider of ["claude", "codex"]) {
      const byBase = new Map();
      for (const o of (catalogs[provider]?.OPTIONS || []).filter((o) => isEndpointModel(o, provider))) {
        const k = normBase(o.baseUrl);
        byBase.set(k, [...(byBase.get(k) || []), o]);
      }
      for (const [baseUrl, models] of byBase) groups.push({ provider, baseUrl, models });
    }
    if (!catalogs.claude || !catalogs.codex) return <p className="py-12 text-center text-xs text-muted-foreground">Loading…</p>;
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Use models from any provider with an Anthropic- or OpenAI-compatible API: DeepSeek, Kimi, GLM, Together, Groq, a local server and so on.
          Anthropic-compatible models run in Claude Code, OpenAI-compatible ones in Codex, and show up in that agent's model picker.
        </p>
        {connecting
          ? <ConnectEndpoint catalogs={catalogs} onChanged={onChanged} onClose={() => setConnecting(false)} />
          : <button type="button" className={btnPrimary} onClick={() => setConnecting(true)}><Icon name="plus" className="h-3.5 w-3.5" />Connect an API</button>}
        {groups.map((g) => <EndpointCard key={`${g.provider}|${g.baseUrl}`} {...g} catalogs={catalogs} onChanged={onChanged} />)}
        {groups.length === 0 && !connecting && <p className="text-xs text-muted-foreground">No APIs connected yet.</p>}
      </div>
    );
  }

  /* ---------- Combos ---------- */

  const blankStep = (provider, catalogs) => ({ provider, modelId: catalogs[provider]?.DEFAULT || "", accountId: "default", maxFiveHourPct: "", maxSevenDayPct: "", maxConsecutiveErrors: 3, switchOnLimitError: true });

  function StepEditor({ step, index, total, catalogs, accounts, onChange, onMove, onRemove }) {
    const set = (k, val) => onChange({ ...step, [k]: val });
    const models = (catalogs[step.provider]?.OPTIONS || []).filter((o) => !o.isCombo);
    const current = models.find((o) => o.value === step.modelId);
    const oauthLimits = step.provider === "claude" && !(current?.hasApiConfig);
    const num = (k, props) => <input type="number" className={`${inputBase} w-16 px-2 py-1 text-xs`} value={step[k] ?? ""} onChange={(e) => set(k, e.target.value)} {...props} />;
    return (
      <div className="rounded-lg border border-border bg-card p-3">
        <div className="mb-2 flex items-center gap-2">
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-muted text-[11px] font-medium tabular-nums text-foreground">{index + 1}</span>
          <span className="text-xs font-medium text-muted-foreground">{index === 0 ? "Primary" : `Fallback ${index}`}</span>
          <div className="ml-auto flex items-center">
            <IconBtn icon="arrow-up" label="Move up" disabled={index === 0} onClick={() => onMove(-1)} />
            <IconBtn icon="arrow-down" label="Move down" disabled={index === total - 1} onClick={() => onMove(1)} />
            <IconBtn icon="trash" label="Remove step" danger disabled={total === 1} onClick={onRemove} />
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
          <select aria-label="Agent" className={inputCls} value={step.provider} onChange={(e) => onChange({ ...step, provider: e.target.value, modelId: catalogs[e.target.value]?.DEFAULT || "" })}>
            {MODEL_PROVIDERS.map((p) => <option key={p} value={p}>{providerName(p)}</option>)}
          </select>
          <select aria-label="Model" className={inputCls} value={step.modelId} onChange={(e) => set("modelId", e.target.value)}>
            {!current && <option value={step.modelId}>{step.modelId || "Pick a model"}</option>}
            {models.map((o) => <option key={o.value} value={o.value}>{o.label || o.value}</option>)}
          </select>
          {step.provider === "claude" && accounts.length > 1 ? (
            <select aria-label="Claude account" className={inputCls} value={step.accountId || "default"} onChange={(e) => set("accountId", e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name || a.email || a.id}</option>)}
            </select>
          ) : <span />}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2 whitespace-nowrap text-xs text-muted-foreground">
          <span>Move on when:</span>
          {oauthLimits && <label className="flex items-center gap-1.5">5h usage ≥ {num("maxFiveHourPct", { min: 1, max: 100, placeholder: "–", "aria-label": "5-hour usage threshold" })}%</label>}
          {oauthLimits && <label className="flex items-center gap-1.5">week ≥ {num("maxSevenDayPct", { min: 1, max: 100, placeholder: "–", "aria-label": "Weekly usage threshold" })}%</label>}
          <label className="flex items-center gap-1.5">{num("maxConsecutiveErrors", { min: 1, max: 50, "aria-label": "Errors in a row" })} errors in a row</label>
          <label className="flex items-center gap-1.5">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={step.switchOnLimitError !== false} onChange={(e) => set("switchOnLimitError", e.target.checked)} />
            a rate-limit error
          </label>
        </div>
      </div>
    );
  }

  function ComboForm({ combo, catalogs, accounts, onCancel, onSaved }) {
    const [v, setV] = f.useState(() => combo
      ? { ...combo, steps: combo.steps.map((s) => ({ ...s, maxFiveHourPct: s.maxFiveHourPct ?? "", maxSevenDayPct: s.maxSevenDayPct ?? "" })) }
      : { name: "", provider: "claude", cooldownMinutes: 30, autoReturnOnReset: true, autoRetryOnError: true, waitReserveTaskFinish: true, steps: [{ ...blankStep("claude", catalogs), maxFiveHourPct: 90 }, blankStep("codex", catalogs)] });
    const [saving, setSaving] = f.useState(false);
    const [err, setErr] = f.useState("");
    const set = (k) => (e) => setV((o) => ({ ...o, [k]: e && e.target ? (e.target.type === "checkbox" ? e.target.checked : e.target.value) : e }));
    const setStep = (i, step) => setV((o) => ({ ...o, steps: o.steps.map((s, j) => (j === i ? step : s)) }));
    const moveStep = (i, d) => setV((o) => { const steps = [...o.steps]; [steps[i], steps[i + d]] = [steps[i + d], steps[i]]; return { ...o, steps }; });
    const save = async (e) => {
      e.preventDefault();
      if (!v.name.trim()) return setErr("Give the combo a name.");
      if (v.steps.some((s) => !s.modelId)) return setErr("Every step needs a model.");
      const payload = {
        name: v.name.trim(), provider: v.provider, cooldownMinutes: Number(v.cooldownMinutes),
        autoReturnOnReset: Boolean(v.autoReturnOnReset), autoRetryOnError: Boolean(v.autoRetryOnError), waitReserveTaskFinish: Boolean(v.waitReserveTaskFinish),
        // checkOAuthLimits is left out so the server derives it from the chosen model.
        steps: v.steps.map((s) => ({
          ...(s.id ? { id: s.id } : {}), provider: s.provider, modelId: s.modelId, label: modelLabel(catalogs, s.provider, s.modelId), accountId: s.accountId || "default",
          maxFiveHourPct: s.maxFiveHourPct === "" ? null : Number(s.maxFiveHourPct), maxSevenDayPct: s.maxSevenDayPct === "" ? null : Number(s.maxSevenDayPct),
          maxConsecutiveErrors: Number(s.maxConsecutiveErrors) || 3, switchOnLimitError: s.switchOnLimitError !== false,
        })),
      };
      setSaving(true);
      setErr("");
      try {
        if (combo) await api(`/combos/${encodeURIComponent(combo.id)}`, "PATCH", payload);
        else await api("/combos", "POST", payload);
        onSaved();
      } catch (ex) {
        setErr(ex.message);
        setSaving(false);
      }
    };
    return (
      <form onSubmit={save} className="space-y-5">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <Field label="Name" hint="Appears as a model in the picker.">
            <input className={inputCls} value={v.name} onChange={set("name")} maxLength={80} placeholder="Opus, then Codex" autoFocus />
          </Field>
          <Field label="Show in" group hint="Which agent's model picker lists it.">
            <Segmented label="Show in" value={v.provider} options={MODEL_PROVIDERS.map((p) => [p, providerName(p)])} onChange={set("provider")} />
          </Field>
        </div>
        <Field label="Steps" group hint="Requests go to the first step that isn't cooling down.">
          <div className="space-y-2">
            {v.steps.map((s, i) => (
              <StepEditor key={s.id || i} step={s} index={i} total={v.steps.length} catalogs={catalogs} accounts={accounts}
                onChange={(st) => setStep(i, st)} onMove={(d) => moveStep(i, d)} onRemove={() => setV((o) => ({ ...o, steps: o.steps.filter((_, j) => j !== i) }))} />
            ))}
            {v.steps.length < 20 && (
              <button type="button" className={btnSecondary} onClick={() => setV((o) => ({ ...o, steps: [...o.steps, blankStep(o.steps[o.steps.length - 1]?.provider || "claude", catalogs)] }))}>
                <Icon name="plus" className="h-3.5 w-3.5" />Add fallback
              </button>
            )}
          </div>
        </Field>
        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm text-foreground">
            A step that hit its limit rests for
            <input type="number" min={0} max={10080} aria-label="Cooldown minutes" className={`${inputBase} w-20`} value={v.cooldownMinutes} onChange={set("cooldownMinutes")} />
            minutes
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={Boolean(v.autoReturnOnReset)} onChange={set("autoReturnOnReset")} />
            Go back to the primary step when its limits reset
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={Boolean(v.autoRetryOnError)} onChange={set("autoRetryOnError")} />
            Retry a failed request on the next step
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" className="h-4 w-4 accent-primary" checked={Boolean(v.waitReserveTaskFinish)} onChange={set("waitReserveTaskFinish")} />
            Let a running task finish on the fallback before switching back
          </label>
        </div>
        {err && <Alert>{err}</Alert>}
        <div className="flex justify-end gap-2 border-t border-border pt-4">
          <button type="button" className={btnSecondary} onClick={onCancel}>Cancel</button>
          <button type="submit" className={btnPrimary} disabled={saving}>{saving ? "Saving…" : combo ? "Save changes" : "Create combo"}</button>
        </div>
      </form>
    );
  }

  function ComboCard({ combo, catalogs, accounts, onSwitch, onAction, onEdit }) {
    const st = combo.state || {};
    const meta = [`In the ${providerName(combo.provider)} picker`, `rest ${combo.cooldownMinutes}m after a limit`, combo.autoReturnOnReset && "returns when limits reset", st.totalSwitches ? `${st.totalSwitches} switch${st.totalSwitches === 1 ? "" : "es"}` : null].filter(Boolean).join(" · ");
    return (
      <div className="rounded-lg border border-border bg-card p-3">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-foreground">{combo.name}</div>
            <div className="truncate text-xs text-muted-foreground">{meta}</div>
          </div>
          <div className="flex flex-shrink-0 items-center gap-0.5">
            <IconBtn icon="rotate-ccw" label="Reset to primary" onClick={() => onAction("reset")} />
            <IconBtn icon="pencil" label="Edit" onClick={onEdit} />
            <IconBtn icon="trash" label="Delete" danger onClick={() => onAction("delete")} />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {combo.steps.map((s, i) => {
            const ss = st.steps?.[s.id] || {};
            const active = st.activeStepId === s.id;
            const resting = ss.cooldownRemainingSec > 0;
            const acct = s.provider === "claude" && s.accountId !== "default" ? accounts.find((a) => a.id === s.accountId)?.name || s.accountId : null;
            return (
              <f.Fragment key={s.id}>
                {i > 0 && <Icon name="chevron-right" className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />}
                <button type="button" onClick={() => !active && onSwitch(s.id)} disabled={active}
                  title={active ? "In use" : resting ? `Resting: ${ss.trippedReason || "limit"}` : "Switch to this step now"}
                  className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors ${active ? "border-primary bg-primary/10 text-foreground" : resting ? "border-red-500/30 text-muted-foreground" : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"}`}>
                  <Yr provider={s.provider} className="h-3.5 w-3.5" />
                  <span>{modelLabel(catalogs, s.provider, s.modelId)}{acct ? ` · ${acct}` : ""}</span>
                  {resting && <span className="tabular-nums text-red-500">{span(ss.cooldownRemainingSec * 1000)}</span>}
                </button>
              </f.Fragment>
            );
          })}
        </div>
      </div>
    );
  }

  function CombosTab({ catalogs, onChanged, editing, setEditing }) {
    const [combos, setCombos] = f.useState(null);
    const [events, setEvents] = f.useState([]);
    const [accounts, setAccounts] = f.useState([]);
    const [err, setErr] = f.useState("");
    const load = f.useCallback(async () => {
      try {
        const [c, ev] = await Promise.all([api("/combos"), api("/combos/events?limit=15")]);
        setCombos(c.combos || []);
        setEvents(ev.events || []);
      } catch (e) {
        setErr(e.message);
        setCombos((c) => c || []);
      }
    }, []);
    usePoll(load, 10000);
    f.useEffect(() => { api("/claude/accounts").then((d) => setAccounts(d.accounts || [])).catch(() => {}); }, []);
    const changed = async () => { await load(); onChanged(); };
    const act = async (combo, action, stepId) => {
      if (action === "delete" && !window.confirm(`Delete the combo "${combo.name}"? Chats using it fall back to the default model.`)) return;
      setErr("");
      try {
        const id = encodeURIComponent(combo.id);
        if (action === "delete") await api(`/combos/${id}`, "DELETE");
        else if (action === "switch") await api(`/combos/${id}/switch`, "POST", { stepId });
        else await api(`/combos/${id}/reset`, "POST", {});
        await changed();
      } catch (e) {
        setErr(e.message);
      }
    };
    if (editing) {
      return <ComboForm combo={editing === "new" ? null : editing} catalogs={catalogs} accounts={accounts} onCancel={() => setEditing(null)} onSaved={async () => { setEditing(null); await changed(); }} />;
    }
    return (
      <div className="space-y-6">
        {err && <Alert>{err}</Alert>}
        {combos === null && <p className="py-12 text-center text-xs text-muted-foreground">Loading…</p>}
        {combos && combos.length === 0 && (
          <EmptyState icon="workflow" title="No combos yet"
            text="A combo is one entry in the model picker that starts on your main model and moves to the next one when limits run out or errors repeat."
            action={<button type="button" className={`${btnPrimary} mt-4`} onClick={() => setEditing("new")}><Icon name="plus" className="h-3.5 w-3.5" />Create combo</button>} />
        )}
        {combos && combos.length > 0 && (
          <section className="space-y-2">
            <SectionHead title="Combos" count={combos.length}>
              <button type="button" className={btnPrimary} onClick={() => setEditing("new")}><Icon name="plus" className="h-3.5 w-3.5" />New combo</button>
            </SectionHead>
            {combos.map((c) => <ComboCard key={c.id} combo={c} catalogs={catalogs} accounts={accounts} onSwitch={(stepId) => act(c, "switch", stepId)} onAction={(a) => act(c, a)} onEdit={() => setEditing(c)} />)}
          </section>
        )}
        {events.length > 0 && (
          <section>
            <SectionHead title="Recent switches">
              <button type="button" className="text-xs text-muted-foreground hover:text-foreground"
                onClick={async () => { try { await api("/combos/events", "DELETE"); } catch (e) { setErr(e.message); } load(); }}>Clear</button>
            </SectionHead>
            <div className="divide-y divide-border rounded-lg border border-border">
              {events.map((ev) => (
                <div key={ev.id} className="flex items-baseline gap-3 px-3 py-2 text-xs">
                  <span className="w-20 flex-shrink-0 text-muted-foreground">{ago(ev.at)}</span>
                  <span className="flex-shrink-0 font-medium text-foreground">{ev.comboName}</span>
                  <span className="min-w-0 flex-1 break-words text-muted-foreground">{ev.message}</span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    );
  }

  /* ---------- Models dialog ---------- */

  const MODEL_TABS = [["claude", "Claude"], ["codex", "Codex"], ["cursor", "Cursor"], ["opencode", "OpenCode"], ["openrouter", "OpenRouter"], ["custom", "Custom API"], ["combos", "Combos"]];

  function ModelsDialog({ initialTab, onClose }) {
    const [tab, setTab] = f.useState(MODEL_TABS.some(([id]) => id === initialTab) ? initialTab : "claude");
    const [catalogs, setCatalogs] = f.useState({});
    const [comboEditing, setComboEditing] = f.useState(null);
    const loadCatalog = f.useCallback(async (p) => {
      try {
        const d = await api(`/${p}/models`);
        setCatalogs((c) => ({ ...c, [p]: d.models }));
      } catch (e) {
        setCatalogs((c) => ({ ...c, [p]: { OPTIONS: [], EFFORT_LEVELS: [], error: e.message } }));
      }
    }, []);
    const loadAll = f.useCallback(() => MODEL_PROVIDERS.forEach(loadCatalog), [loadCatalog]);
    f.useEffect(loadAll, [loadAll]);
    // Endpoints return the new catalog after a change; use it when present, then let open chats refresh theirs.
    const changed = f.useCallback((p, models) => {
      if (p && models) setCatalogs((c) => ({ ...c, [p]: models })); else loadAll();
      notifyModels();
    }, [loadAll]);
    const back = f.useCallback(() => setComboEditing(null), []);

    const counts = {
      openrouter: (catalogs.claude?.OPTIONS || []).filter((o) => o.isCustom && isOpenRouter(o)).length,
    };
    for (const p of MODEL_PROVIDERS) counts[p] = (catalogs[p]?.OPTIONS || []).filter((o) => o.isCustom && !o.baseUrl).length;
    counts.custom = ["claude", "codex"].reduce((n, p) => n + (catalogs[p]?.OPTIONS || []).filter((o) => isEndpointModel(o, p)).length, 0);
    const icon = (id) => (id === "openrouter" ? <Icon name="route" className="h-4 w-4" /> : id === "custom" ? <Icon name="plug" className="h-4 w-4" /> : id === "combos" ? <Icon name="workflow" className="h-4 w-4" /> : <Yr provider={id} className="h-4 w-4" />);
    const tabs = (
      <div role="tablist" aria-label="Model sources" className="flex flex-shrink-0 gap-1 overflow-x-auto border-b border-border px-2 md:px-4">
        {MODEL_TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => { setTab(id); setComboEditing(null); }}
            className={`-mb-px flex flex-shrink-0 items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${tab === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            {icon(id)}
            {label}
            {counts[id] > 0 && <span className="rounded-full bg-muted px-1.5 text-[11px] tabular-nums text-muted-foreground">{counts[id]}</span>}
          </button>
        ))}
      </div>
    );
    const comboTitle = comboEditing ? (comboEditing === "new" ? "New combo" : "Edit combo") : null;
    return (
      <DialogFrame title={comboTitle || "Models"} subtitle={comboTitle ? null : "Models each agent can use, extra endpoints, and combos that switch models when limits run out."}
        onClose={onClose} onBack={comboEditing ? back : null} tabs={comboEditing ? null : tabs}>
        {tab === "openrouter" ? <OpenRouterTab catalog={catalogs.claude} onChanged={changed} />
          : tab === "custom" ? <CustomApiTab catalogs={catalogs} onChanged={changed} />
          : tab === "combos" ? <CombosTab catalogs={catalogs} onChanged={() => changed()} editing={comboEditing} setEditing={setComboEditing} />
            : <ProviderModelsTab key={tab} provider={tab} catalog={catalogs[tab]} onChanged={changed} onGoCustom={() => setTab("custom")} />}
      </DialogFrame>
    );
  }

  const HubOpenModels = (tab) => showHost(<ModelsDialog initialTab={tab || "claude"} onClose={closeHost} />);
  // The chat model picker's "Manage models" fires these.
  window.addEventListener("cloudcli:open-settings-agents-models", (e) => HubOpenModels(e.detail?.provider));
  window.addEventListener("cloudcli:open-model-library", (e) => HubOpenModels(e.detail?.provider));

  /* ---------- Sidebar entries ---------- */

  // variant "footer" renders the desktop row and the mobile button; "rail" is the collapsed sidebar icon.
  function NavEntry({ variant, icon, label: labelSource, onClick, badge, dot }) {
    const label = useHubT()(labelSource);
    if (variant === "rail") {
      return (
        <button onClick={onClick} className="group relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-accent/80" aria-label={label} title={label}>
          <Icon name={icon} className="h-4 w-4 text-muted-foreground transition-colors group-hover:text-foreground" />
          {dot && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />}
        </button>
      );
    }
    return (
      <>
        <div className="hidden px-2 pb-1 md:block">
          <button onClick={onClick} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground">
            <Icon name={icon} className="h-3.5 w-3.5" />
            <span className="text-sm">{label}</span>
            {badge}
          </button>
        </div>
        <div className="px-3 pt-1 md:hidden">
          <button onClick={onClick} className="flex h-10 w-full items-center gap-3 rounded-xl bg-muted/40 px-3.5 transition-all hover:bg-muted/60 active:scale-[0.98]">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-background/80">
              <Icon name={icon} className="h-4 w-4 text-muted-foreground" />
            </div>
            <span className="text-sm font-normal text-foreground">{label}</span>
            {badge}
          </button>
        </div>
      </>
    );
  }

  function HubAgentsNav({ variant = "footer" }) {
    const [open, setOpen] = f.useState(false);
    const [agents, setAgents] = f.useState([]);
    const refresh = f.useCallback(async () => {
      try { setAgents((await api("/autonomous-agents")).agents || []); } catch {}
    }, []);
    usePoll(refresh, 30000);
    const close = f.useCallback(() => { setOpen(false); refresh(); }, [refresh]);
    const running = agents.filter((a) => a.isRunning).length;
    const active = agents.filter((a) => a.enabled).length;
    const badge = running
      ? <span className="ml-auto flex items-center gap-1 text-[11px] text-primary"><span className="h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />{running}</span>
      : active ? <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">{active}</span> : null;
    return (
      <>
        <NavEntry variant={variant} icon="bot" label="Agents" onClick={() => setOpen(true)} badge={badge} dot={running > 0} />
        {open && _a.createPortal(<AgentsDialog onClose={close} onChanged={refresh} />, document.body)}
      </>
    );
  }

  /* ---------- Agent plugins ---------- */

  const MODES = [["off", "No plugin"], ["save-money", "Save Money"], ["save-tokens", "Save Tokens"], ["custom", "Custom"], ["plugins", "Other plugins"]];
  const tok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(Math.round(n)));
  const RIGHT = { textAlign: "right" }; // the prebuilt CSS has no text-right
  const money = (n) => `$${n >= 100 ? Math.round(n) : n.toFixed(n >= 1 ? 2 : 3)}`;

  // What the replies cost under each mode: totals, and "saved" = money per reply against "No plugin".
  function ModeUsage({ usage }) {
    const rows = MODES.map(([name, label]) => [label, name === "off", (usage?.rows || []).find((r) => r.name === name)]).filter((x) => x[2]);
    const head = ["Mode", "Replies", "Turns", "Input", "Output", "Time per reply", "Saved"];
    return (
      <div className="mt-3 border-t border-border pt-3">
        <div className="text-sm font-medium text-foreground">Spent per mode</div>
        {rows.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">Nothing recorded yet. Every finished Claude reply is added to the mode it ran in. Set the preset to Off for a while to get a no-plugin baseline.</p>
        ) : (
          <>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="text-muted-foreground">
                  <tr>{head.map((h, i) => <th key={h} scope="col" className="whitespace-nowrap py-1 pl-3 font-normal" style={i ? RIGHT : { paddingLeft: 0 }}>{h}</th>)}</tr>
                </thead>
                <tbody className="tabular-nums text-foreground">
                  {rows.map(([label, base, r]) => (
                    <tr key={label} className="border-t border-border/60 align-top">
                      <th scope="row" className="whitespace-nowrap py-1.5 text-left font-medium">{label}</th>
                      <td className="py-1.5 pl-3" style={RIGHT}>{r.replies}</td>
                      <td className="py-1.5 pl-3" style={RIGHT}>{r.turns}</td>
                      <td className="whitespace-nowrap py-1.5 pl-3" style={RIGHT}>{tok(r.input)}<div className="text-muted-foreground">{money(r.inputUsd)}</div></td>
                      <td className="whitespace-nowrap py-1.5 pl-3" style={RIGHT}>{tok(r.output)}<div className="text-muted-foreground">{money(r.outputUsd)}</div></td>
                      <td className="whitespace-nowrap py-1.5 pl-3" style={RIGHT}>{r.avgMs ? secs(r.avgMs) : "—"}</td>
                      <td className="whitespace-nowrap py-1.5 pl-3" style={RIGHT}>
                        {r.saved == null ? <span className="text-muted-foreground">{base ? "baseline" : "—"}</span> : [[r.savedTokens, "tokens"], [r.saved, "money"]].map(([v, what]) => <div key={what} className={v < 0 ? "text-red-500" : ""}>{Math.round(v * 100)}% <span className="text-muted-foreground">{what}</span></div>)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Money is the API list price of the model that answered (a model without a price is counted as Sonnet 5.5), not your bill. Saved compares tokens and money per reply with No plugin and appears once both modes have {usage.minReplies} replies. They can disagree: a compaction makes the chat shorter but rewrites the prompt cache. The chats differ, so treat it as a rough figure. Recorded since {new Date(usage.since).toLocaleDateString()}.
            </p>
          </>
        )}
      </div>
    );
  }

  const HOOK_LABELS = { "session.prompt": "prompt", "session.context": "context", "tool.execute.before": "before tool", "tool.execute.after": "after tool", "session.compaction": "compaction", "session.retry": "retry" };

  function PluginsDialog({ onClose }) {
    const [info, setInfo] = f.useState(null);
    const [pack, setPack] = f.useState(null);
    const [usage, setUsage] = f.useState(null);
    const [busy, setBusy] = f.useState(null);
    const [error, setError] = f.useState("");
    const load = f.useCallback(async () => {
      try {
        const [list, packState, spent] = await Promise.all([api("/agent-plugins"), api("/agent-plugins/pack").catch(() => ({ available: false })), api("/agent-plugins/usage").catch(() => null)]);
        setInfo(list);
        setPack(packState);
        setUsage(spent);
        setError("");
      } catch (e) { setError(e.message); setInfo((i) => i || { dir: "", plugins: [] }); }
    }, []);
    usePoll(load, 15000);
    const run = async (key, fn) => {
      setBusy(key);
      setError("");
      try { setInfo(await fn()); } catch (e) { setError(e.message); } finally { setBusy(null); }
    };
    const reload = (
      <button type="button" className={btnSecondary} disabled={busy === "reload"} onClick={() => run("reload", () => api("/agent-plugins/reload", "POST", {}))}>
        <Icon name="refresh-cw" className={`h-3.5 w-3.5 ${busy === "reload" ? "animate-spin" : ""}`} />Reload
      </button>
    );
    const setCap = (tokens) => run("cap", async () => { setPack(await api("/agent-plugins/pack/cap", "PUT", { tokens: Number(tokens) })); return info; });
    const setCompactionModel = (model) => run("compaction", async () => { setPack(await api("/agent-plugins/pack/compaction-model", "PUT", { model })); return info; });
    const plugins = info?.plugins || [];
    return (
      <DialogFrame title="Agent plugins" onClose={onClose} actions={reload}
        subtitle="OpenCode-style plugins that run inside Claude Code chats: shorten tool output, block dangerous commands, add notes and steer the agent mid-turn.">
        <div className="space-y-4">
          {(error || info?.error) && <Alert>{error || info.error}</Alert>}
          {info === null && <p className="py-12 text-center text-xs text-muted-foreground">Loading…</p>}
          {pack?.available && (
            <div className="rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">yabtsp <span className="text-xs font-normal text-muted-foreground">v{pack.version}</span></div>
                  <div className="text-xs text-muted-foreground">Shortens tool output and file reads before the model reads them.</div>
                </div>
                <Segmented label="Preset" value={pack.preset} onChange={(name) => run("preset", async () => { setPack(await api("/agent-plugins/pack/preset", "PUT", { name })); return info; })}
                  options={[["off", "Off"], ["save-money", "Save Money"], ["save-tokens", "Save Tokens"]]} />
              </div>
              <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[["Tokens saved ≈", pack.tokensSavedEst], ["Results shortened", pack.metrics.outputsShortened], ["Files read as outline", pack.metrics.outlines], ["Risky commands blocked", pack.metrics.blocked]].map(([label, value]) => (
                  <div key={label}>
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="text-lg font-semibold tabular-nums text-foreground">{Number(value).toLocaleString("en")}</dd>
                  </div>
                ))}
              </dl>
              <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-border pt-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">Compact long chats at</div>
                  <div className="text-xs text-muted-foreground">Claude re-reads the whole chat on every step, so a 400K chat costs far more than a 150K one. When a chat reaches this size, the whole chat is summarized in a separate chat and the work continues in a fresh session that starts from the summary. Pick a size or type your own (60 to 1000 K). Applies to new chats.</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Segmented label="Compact long chats at" value={String(pack.contextCap ?? 0)} onChange={setCap}
                    options={[["0", "Off"], ["100000", "100K"], ["150000", "150K"], ["200000", "200K"], ["300000", "300K"]]} />
                  <CapField value={pack.contextCap ?? 0} busy={busy === "cap"} onApply={setCap} />
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-border pt-3">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">Model that writes the summary</div>
                  <div className="text-xs text-muted-foreground">The summary is written in its own chat, so the chat's own model does not compact it. Auto uses the lightest Claude 5 model, Haiku 5.5.</div>
                </div>
                <Segmented label="Model that writes the summary" value={pack.compactionModel ?? "auto"} onChange={setCompactionModel}
                  options={[["auto", "Auto (Haiku 5.5)"], ["claude-haiku-5-5", "Haiku 5.5"], ["claude-sonnet-5-5", "Sonnet 5.5"], ["claude-opus-5-5", "Opus 5.5"]]} />
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                {pack.preset === "off" ? "Plugins and the compaction cap are off for new chats: this is the no-plugin baseline." : pack.preset === "save-tokens" ? "Prunes old tool results continuously and keeps replies terse." : pack.preset === "save-money" ? "Keeps the prompt cache warm: prunes old tool results in batches." : "Custom settings, changed in the yabtsp panel."}
                {" "}Savings since the server started; tokens are estimated as characters / 4.
              </p>
              <ModeUsage usage={usage} />
            </div>
          )}
          {info && plugins.length === 0 && (
            <EmptyState icon="puzzle" title="No plugins installed"
              text={`Put plugin files (.ts, .js or .mjs, each exporting { setup(ctx) }) into ${info.dir || "the agent-plugins folder"}, then press Reload. To get the yabtsp pack run the line below on the server.`}
              action={<code className="mt-4 block max-w-full select-all overflow-x-auto whitespace-pre rounded-md bg-muted px-3 py-2 text-left font-mono text-[11px] text-foreground">{"mkdir -p ~/.cloudcli/agent-plugins && curl -fsSL https://github.com/yet-another-boring-scripts/yabtsp/archive/refs/heads/main.tar.gz | tar xz --strip-components=2 -C ~/.cloudcli/agent-plugins yabtsp-main/plugins"}</code>} />
          )}
          {plugins.map((p) => (
            <div key={p.name} className="rounded-lg border border-border bg-card p-3">
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-sm text-foreground">{p.name}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {Object.keys(p.hooks || {}).map((k) => (
                      <span key={k} className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{HOOK_LABELS[k] || k}</span>
                    ))}
                    {p.enabled && !p.error && Object.keys(p.hooks || {}).length === 0 && <span className="text-[11px] text-muted-foreground">no hooks</span>}
                    {!p.enabled && <span className="text-[11px] text-muted-foreground">off</span>}
                  </div>
                </div>
                <Switch checked={p.enabled} disabled={busy === p.name} label={p.enabled ? `Turn ${p.name} off` : `Turn ${p.name} on`} onChange={() => run(p.name, () => api(`/agent-plugins/${encodeURIComponent(p.name)}`, "PUT", { enabled: !p.enabled }))} />
              </div>
              {p.error && <p className="mt-2 break-words text-xs text-red-500">{p.error}</p>}
            </div>
          ))}
          {plugins.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Folder: <span className="font-mono">{info.dir}</span>. A change applies from the next message that starts a new run.
              {info.commands?.length > 0 && ` Commands registered by plugins: ${info.commands.map((c) => c.name).join(", ")}.`}
            </p>
          )}
        </div>
      </DialogFrame>
    );
  }

  function HubPluginsNav({ variant = "footer" }) {
    return <NavEntry variant={variant} icon="puzzle" label="Agent plugins" onClick={() => showHost(<PluginsDialog onClose={closeHost} />)} />;
  }

  function HubModelsNav({ variant = "footer" }) {
    return <NavEntry variant={variant} icon="layers" label="Models" onClick={() => HubOpenModels("claude")} />;
  }

  // Which GitHub: this fork or the official project. Plain links, opened in a new tab.
  const GITHUB_LINKS = [
    ["This fork (YABCCF)", "Steering, queue, usage, plugins and the other changes in this UI", "https://github.com/yet-another-boring-scripts/YABCCF"],
    ["Official CloudCLI", "The project this UI is built on", "https://github.com/siteboon/claudecodeui"],
  ];

  function GithubDialog({ onClose }) {
    f.useEffect(() => {
      const onKey = (e) => e.key === "Escape" && onClose();
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);
    return (
      <div className="modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-background/80 p-4 backdrop-blur-sm"
        onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div role="dialog" aria-modal="true" aria-label="GitHub" className="w-full max-w-sm overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
          <div className="flex items-center gap-2 border-b border-border px-4 py-3">
            <h2 className="text-base font-semibold text-foreground">Which GitHub?</h2>
            <div className="ml-auto"><IconBtn icon="x" label="Close" onClick={onClose} /></div>
          </div>
          <div className="flex flex-col gap-2 p-4">
            {GITHUB_LINKS.map(([name, text, href]) => (
              <a key={href} href={href} target="_blank" rel="noopener noreferrer" onClick={onClose}
                className="flex items-center gap-3 rounded-lg border border-border px-3 py-2.5 transition-colors hover:bg-accent">
                <Icon name="git-branch" className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
                <div className="min-w-0">
                  <div className="text-sm font-medium text-foreground">{name}</div>
                  <div className="text-xs text-muted-foreground">{text}</div>
                </div>
                <Icon name="external-link" className="ml-auto h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
              </a>
            ))}
          </div>
        </div>
      </div>
    );
  }

  function HubGithubNav({ variant = "footer" }) {
    return <NavEntry variant={variant} icon="git-branch" label="GitHub" onClick={() => showHost(<GithubDialog onClose={closeHost} />)} />;
  }


  /* ---------- Telegram bot ---------- */

  const TG_NOTIFY = [
    ["notifyOnComplete", "Чат ответил"],
    ["notifyPreview", "Показывать начало ответа в уведомлении"],
    ["notifyOnError", "Ошибки"],
    ["notifyOnPermission", "Запросы разрешений (кнопки «Разрешить» и «Отклонить»)"],
    ["notifyOnRouterSwitch", "Переключения роутера моделей"],
    ["notifyOnPcStatus", "ПК онлайн или офлайн"],
    ["notifyOnAgentRun", "Запуски автономных агентов"],
  ];
  const TG_COMMANDS = [
    ["/chats", "список чатов, выбрать нужный"],
    ["/chat", "текущий чат"],
    ["/history", "история чата по страницам"],
    ["/new", "новый чат в выбранном проекте"],
    ["/stop", "остановить ответ"],
    ["/status", "лимиты, ПК, комбо, агенты"],
  ];

  // Estonian time, the zone the owner reads times in.
  const tallinn = (iso, withDate) => new Date(iso).toLocaleString("ru-RU", { timeZone: "Europe/Tallinn", ...(withDate ? { day: "2-digit", month: "2-digit" } : {}), hour: "2-digit", minute: "2-digit" });

  function TelegramBody() {
    const [cfg, setCfg] = f.useState(null);
    const [token, setToken] = f.useState("");
    const [pair, setPair] = f.useState(null);
    const [busy, setBusy] = f.useState(null);
    const [error, setError] = f.useState("");
    const [note, setNote] = f.useState("");
    const load = f.useCallback(async () => {
      try { setCfg((await api("/telegram")).config); } catch (e) { setError(e.message); }
    }, []);
    usePoll(load, pair ? 3000 : 15000);
    f.useEffect(() => { if (pair && cfg?.chatId) setPair(null); }, [pair, cfg?.chatId]);
    const run = async (key, fn, done) => {
      setBusy(key);
      setError("");
      setNote("");
      try { await fn(); if (done) setNote(done); return true; } catch (e) { setError(e.message); return false; } finally { setBusy(null); }
    };
    const save = (patch, done) => run("save", async () => { setCfg((await api("/telegram", "PUT", patch)).config); }, done);
    if (!cfg) return <p className="py-6 text-center text-xs text-muted-foreground">{error || "Загрузка…"}</p>;
    const bound = !!cfg.chatId;
    const who = [cfg.firstName, cfg.username ? `@${cfg.username}` : ""].filter(Boolean).join(" ");
    return (
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}
        {!error && cfg.lastError && <Alert>Последняя ошибка бота: {cfg.lastError}</Alert>}
        {note && <p role="status" className="text-xs text-emerald-500">{note}</p>}

        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Бот {cfg.botUsername ? <span className="font-mono text-xs font-normal text-muted-foreground">@{cfg.botUsername}</span> : null}</div>
            <div className="text-xs text-muted-foreground">Пишет, когда чат ответил, и управляет чатами прямо из Telegram: список, история, отправка, стоп.</div>
          </div>
          <Switch checked={cfg.enabled} disabled={busy === "save"} label={cfg.enabled ? "Выключить бота" : "Включить бота"} onChange={() => save({ enabled: !cfg.enabled })} />
        </div>

        <Field label="Токен бота" hint={cfg.hasBotToken ? `Сейчас: ${cfg.botTokenMasked}. Токен хранится на сервере и сюда не возвращается. Новый токен берётся у @BotFather.` : "Создайте бота у @BotFather и вставьте токен."}>
          <div className="flex gap-2">
            <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="123456:ABC…" className={inputCls} />
            <button type="button" className={btnSecondary} disabled={busy === "save" || !token.trim()} onClick={() => save({ botToken: token.trim() }, "Токен принят").then((ok) => ok && setToken(""))}>Сохранить</button>
          </div>
        </Field>

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">{bound ? "Чат привязан" : "Чат не привязан"}</div>
              <div className="text-xs text-muted-foreground">
                {bound ? `${who || "Telegram"} · ID ${cfg.chatId}${cfg.lastBoundAt ? ` · ${tallinn(cfg.lastBoundAt, true)}` : ""}` : "Бот отвечает только привязанному личному чату. Привязка одноразовым кодом: посторонний бота не захватит."}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {bound && <button type="button" className={btnSecondary} disabled={!!busy} onClick={() => run("test", () => api("/telegram/test", "POST", {}), "Сообщение отправлено, проверьте Telegram")}><Icon name="send" className="h-3.5 w-3.5" />Проверка</button>}
              {bound
                ? <button type="button" className={btnSecondary} disabled={!!busy} onClick={() => save({ chatId: null }, "Чат отвязан")}>Отвязать</button>
                : <button type="button" className={btnPrimary} disabled={!!busy || !cfg.hasBotToken} onClick={() => run("pair", async () => setPair(await api("/telegram/pair", "POST", {})))}>Привязать чат</button>}
            </div>
          </div>
          {pair && !bound && (
            <div className="mt-3 space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
              {pair.link && <p>Откройте ссылку в Telegram и нажмите Start: <a href={pair.link} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline">{pair.link}</a></p>}
              <p>Или отправьте боту: <code className="select-all rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">/start {pair.code}</code></p>
              <p>Код одноразовый, действует до {tallinn(pair.expiresAt)}.</p>
            </div>
          )}
        </div>

        {bound && (
          <p className="text-xs text-muted-foreground">
            Текущий чат в Telegram: <span className="text-foreground">{cfg.activeSessionTitle ? `«${cfg.activeSessionTitle}»` : "не выбран (первое сообщение создаст новый)"}</span>
          </p>
        )}

        <div>
          <SectionHead title="Уведомления" />
          <div className="space-y-2">
            {TG_NOTIFY.map(([key, label]) => (
              <div key={key} className="flex items-center gap-3">
                <span className="min-w-0 flex-1 text-sm text-foreground">{label}</span>
                <Switch checked={cfg[key]} disabled={busy === "save"} label={label} onChange={() => save({ [key]: !cfg[key] })} />
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">Ответ на сообщение, отправленное из Telegram, приходит всегда и целиком, независимо от этих переключателей.</p>
        </div>

        <div>
          <SectionHead title="Команды бота" />
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
            {TG_COMMANDS.map(([cmd, text]) => (
              <div key={cmd} className="flex gap-2 text-xs">
                <dt className="font-mono text-foreground">{cmd}</dt>
                <dd className="text-muted-foreground">{text}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2 text-xs text-muted-foreground">Обычное сообщение уходит в текущий чат. Если чат занят, оно дополнит работу или встанет в очередь.</p>
        </div>
      </div>
    );
  }

  function TelegramDialog({ onClose }) {
    return (
      <DialogFrame title="Telegram bot" subtitle="Notifications and chat control from Telegram." onClose={onClose}>
        <TelegramBody />
      </DialogFrame>
    );
  }

  // The same panel inside Settings (replaces the old English "Telegram Bot & Remote Control" block).
  function HubTelegramPanel() {
    return (
      <div className="mt-4 rounded-lg border border-border bg-card p-4">
        <h4 className="mb-3 text-sm font-semibold text-foreground">Telegram-бот</h4>
        <TelegramBody />
      </div>
    );
  }

  function HubTelegramNav({ variant = "footer" }) {
    return <NavEntry variant={variant} icon="send" label="Telegram" onClick={() => showHost(<TelegramDialog onClose={closeHost} />)} />;
  }


  /* ---------- Options: resume after a limit reset, English reasoning ---------- */

  function OptionsBody() {
    const [cfg, setCfg] = f.useState(null);
    const [text, setText] = f.useState(null);
    const [busy, setBusy] = f.useState(false);
    const [error, setError] = f.useState("");
    const load = f.useCallback(async () => {
      try { setCfg(await api("/hub-options")); } catch (e) { setError(e.message); }
    }, []);
    usePoll(load, 15000);
    const save = async (patch) => {
      setBusy(true);
      setError("");
      try { setCfg(await api("/hub-options", "PUT", patch)); return true; } catch (e) { setError(e.message); return false; } finally { setBusy(false); }
    };
    if (!cfg) return <p className="py-6 text-center text-xs text-muted-foreground">{error || "Загрузка…"}</p>;
    const draft = text ?? cfg.resumeMessage;
    return (
      <div className="space-y-4">
        {error && <Alert>{error}</Alert>}

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">Модель субагентов</div>
              <div className="text-xs text-muted-foreground">Агенты сами выбирают модель (часто Opus) и работают часами с огромным контекстом: это самая быстрая трата лимита. Здесь можно заставить их работать на Sonnet или Haiku. Перекрывает и агентов с заданной моделью, например scout и runner на Haiku. Действует на новые запуски чата.</div>
            </div>
            <Segmented label="Модель субагентов" value={cfg.subagentModel || ""} onChange={(v) => save({ subagentModel: v })}
              options={[["", "Как задано"], ["sonnet", "Sonnet"], ["haiku", "Haiku"]]} />
          </div>
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">Продолжать после сброса лимита</div>
              <div className="text-xs text-muted-foreground">Если ответ оборвался на «You've hit your 5-hour limit · resets …», в момент сброса сам отправит в этот чат сообщение ниже. Выключено по умолчанию.</div>
            </div>
            <Switch checked={cfg.limitResume} disabled={busy} label="Продолжать после сброса лимита" onChange={() => save({ limitResume: !cfg.limitResume })} />
          </div>
          <div className="mt-3">
            <Field label="Что отправить" hint="Уйдёт в чат как обычное сообщение. Если вы к тому времени уже пишете в этом чате, оно не прервёт вашу работу, а будет отмечено как неотправленное.">
              <div className="flex gap-2">
                <input type="text" value={draft} onChange={(e) => setText(e.target.value)} maxLength={500} className={inputCls} />
                <button type="button" className={btnSecondary} disabled={busy || !draft.trim() || draft.trim() === cfg.resumeMessage} onClick={() => save({ resumeMessage: draft.trim() }).then((ok) => ok && setText(null))}>Сохранить</button>
              </div>
            </Field>
          </div>
          {cfg.pending.length > 0 && (
            <div className="mt-3 space-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
              <div className="text-foreground">Запланировано:</div>
              {cfg.pending.map((p) => <div key={p.id}>«{p.title}» · {tallinn(p.at, true)} (Таллин)</div>)}
              <div>Отменить можно в самом чате, под полем ввода.</div>
            </div>
          )}
          <p className="mt-3 text-xs text-muted-foreground">До 8 попыток подряд на один чат: недельный лимит сбрасывается через дни, и сообщение будет уходить на каждом ближайшем «resets …», пока не пройдёт.</p>
        </div>

        <div className="rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">Думать по-английски, отвечать по-русски</div>
              <div className="text-xs text-muted-foreground">Добавляет Claude правило: рассуждать по-английски, а всё, что вы читаете, писать на вашем языке. Замер на Claude Haiku 5.5 (3 задачи, по 2 прогона): без правила модель и так думает почти по-английски, принудительный английский почти не изменил размышления (+9%, в пределах шума), а принудительный русский добавил 48% токенов размышлений. Так что для Claude выигрыша обычно нет; правило нужно моделям, которые думают на языке вопроса. Мягкая инструкция, действует на новые запуски Claude. Выключено по умолчанию.</div>
            </div>
            <Switch checked={cfg.thinkEnglish} disabled={busy} label="Думать по-английски" onChange={() => save({ thinkEnglish: !cfg.thinkEnglish })} />
          </div>
        </div>
      </div>
    );
  }

  function OptionsDialog({ onClose }) {
    return (
      <DialogFrame title="Options" subtitle="Auto-continue after limits and thinking language." onClose={onClose}>
        <OptionsBody />
      </DialogFrame>
    );
  }

  function HubOptionsNav({ variant = "footer" }) {
    return <NavEntry variant={variant} icon="sliders-horizontal" label="Опции" onClick={() => showHost(<OptionsDialog onClose={closeHost} />)} />;
  }

  // Reply time under an answer: from the question to the answer that ended the turn.
  const replyDur = (ms) => {
    if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
    const h = Math.floor(m / 60);
    return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  };
  // `at` = when the model finished answering; the tooltip gives the moments the prompt cache (5 min / 1 h TTL) runs out.
  function HubReplyTime({ ms, at }) {
    const t = at ? Date.parse(at) : NaN;
    const clock = (d) => new Date(d).toLocaleTimeString();
    return (
      <span className="inline-flex items-center gap-1 tabular-nums"
        title={`Reply time: ${replyDur(ms)}` + (t ? `\nAnswer finished: ${clock(t)}\nCache 5 min until ${clock(t + 3e5)}\nCache 1 h until ${clock(t + 36e5)}` : '')}>
        <Icon name="timer" className="h-3 w-3" />{replyDur(ms)}
        {t ? <span className="text-gray-400 dark:text-gray-500">· {clock(t)}</span> : null}
      </span>
    );
  }

  /* ---------- Composer model menu: newest per family, customs, everything else folded ---------- */

  const FAMILIES = ["Fable", "Opus", "Sonnet", "Haiku"];
  const isCustomModel = (o) => !!(o.isCustom || o.isCombo || o.hasApiConfig);
  // Newest version first.
  const verDesc = (a, b) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (b[i] || 0) - (a[i] || 0); if (d) return d; }
    return 0;
  };

  // Claude: the newest of each family on top, older versions under "Другие" per family, the unversioned aliases last.
  // Other agents keep a flat list, except long ones (OpenCode) that are folded by the prefix before "/".
  function groupModels(options) {
    const customs = [], fam = {}, rest = [];
    for (const o of options) {
      if (isCustomModel(o)) { customs.push(o); continue; }
      const m = /^(Fable|Opus|Sonnet|Haiku) (\d+(?:\.\d+)*)$/.exec(o.label || "");
      if (m) (fam[m[1]] ||= []).push({ o, v: m[2].split(".").map(Number) });
      else rest.push(o);
    }
    const latest = [], others = [];
    for (const name of FAMILIES) {
      const list = (fam[name] || []).sort((a, b) => verDesc(a.v, b.v));
      if (!list.length) continue;
      latest.push(list[0].o);
      if (list.length > 1) others.push({ key: name, label: name, items: list.slice(1).map((x) => x.o) });
    }
    if (latest.length) {
      if (rest.length) others.push({ key: "aliases", label: "Алиасы", items: rest });
      return { latest, customs, others, flat: [] };
    }
    if (rest.length > 12 && rest.some((o) => o.value.includes("/"))) {
      const byPrefix = new Map();
      for (const o of rest) { const k = o.value.includes("/") ? o.value.split("/")[0] : "other"; if (!byPrefix.has(k)) byPrefix.set(k, []); byPrefix.get(k).push(o); }
      return { latest, customs, others: [...byPrefix].map(([key, items]) => ({ key, label: key, items })), flat: [] };
    }
    return { latest, customs, others, flat: rest };
  }

  // Item/Label/Down/Right are the bundle's own menu pieces, passed in by the composer.
  function HubModelMenu({ options, value, onPick, Item, Label, Down, Right }) {
    const g = f.useMemo(() => groupModels(options), [options]);
    const [open, setOpen] = f.useState(() => {
      const s = new Set();
      if (g.customs.some((o) => o.value === value)) s.add("custom");
      for (const x of g.others) if (x.items.some((o) => o.value === value)) { s.add("others"); s.add(x.key); }
      return s;
    });
    const flip = (k) => setOpen((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
    const row = (o, cls) => (
      <Item key={o.value} label={o.label || o.value} description={isCustomModel(o) ? o.description || o.baseUrl : undefined}
        isSelected={o.value === value} onSelect={() => onPick(o.value)} className={cls} />
    );
    const head = (k, text, n, cls) => (
      <Item key={`h-${k}`} role="menuitem" label={`${text} (${n})`} isSelected={false} onSelect={() => flip(k)}
        trailing={open.has(k) ? <Down className="h-3.5 w-3.5 text-muted-foreground" /> : <Right className="h-3.5 w-3.5 text-muted-foreground" />}
        className={`text-muted-foreground ${cls || ""}`} />
    );
    const otherCount = g.others.reduce((n, x) => n + x.items.length, 0);
    return (
      <>
        {g.latest.length > 0 && <Label>Последние</Label>}
        {g.latest.map((o) => row(o))}
        {g.flat.map((o) => row(o))}
        {g.customs.length > 0 && head("custom", "Кастомы", g.customs.length)}
        {open.has("custom") && g.customs.map((o) => row(o, "pl-8"))}
        {g.others.length > 0 && head("others", "Другие", otherCount)}
        {open.has("others") && g.others.map((x) => (
          <f.Fragment key={x.key}>
            {head(x.key, x.label, x.items.length, "pl-5")}
            {open.has(x.key) && x.items.map((o) => row(o, "pl-10"))}
          </f.Fragment>
        ))}
      </>
    );
  }

  // Hub chrome in Russian when the app language is Russian; anything not listed stays English.
  const HUB_RU = {
    "Agents": "Агенты",
    "Scheduled agents": "Запланированные агенты",
    "Models": "Модели",
    "Agent plugins": "Плагины агентов",
    "Telegram": "Telegram",
    "GitHub": "GitHub",
    "Options": "Опции",
    "Telegram bot": "Telegram-бот",
    "Notifications and chat control from Telegram.": "Уведомления и управление чатами из Telegram.",
    "Auto-continue after limits and thinking language.": "Автопродолжение после лимитов и язык размышлений.",
    "Custom API": "Свой API",
    "Combos": "Комбо",
    "Close": "Закрыть",
    "Back": "Назад",
    "Refresh": "Обновить",
    "Edit": "Изменить",
    "Delete": "Удалить",
    "Run now": "Запустить",
    "Stop": "Остановить",
    "Name": "Название",
    "Task": "Задача",
    "Project": "Проект",
    "Model": "Модель",
    "Schedule": "Расписание",
    "Permissions": "Права",
    "Timeout, minutes": "Таймаут, минут",
  };
  const hubLabel = (text, language) => (String(language || "").startsWith("ru") && HUB_RU[text]) || text;
  function useHubT() {
    const { i18n } = Ae("settings") || {};
    return (text) => hubLabel(text, i18n?.language);
  }
  // Settings → Models, Scheduled agents, Agent plugins, Options: the sidebar dialogs rendered as panels.
  function HubSettingsPanel({ panel }) {
    const noop = () => {};
    return (
      <HubEmbedded.Provider value={true}>
        {panel === "models" && <ModelsDialog initialTab="claude" onClose={noop} />}
        {panel === "agents" && <AgentsDialog onClose={noop} onChanged={noop} />}
        {panel === "plugins" && <PluginsDialog onClose={noop} />}
        {panel === "options" && <OptionsDialog onClose={noop} />}
      </HubEmbedded.Provider>
    );
  }
  const HubSettingsIcons = {
    models: (p) => <Icon name="layers" {...p} />,
    agents: (p) => <Icon name="bot" {...p} />,
    plugins: (p) => <Icon name="puzzle" {...p} />,
    options: (p) => <Icon name="sliders-horizontal" {...p} />,
  };

  return { HubAgentsNav, HubModelsNav, HubPluginsNav, HubGithubNav, HubTelegramNav, HubOptionsNav, HubTelegramPanel, HubReplyTime, HubModelMenu, HubUsageCard, HubOpenModels, HubClawd, HubSettingsPanel, HubSettingsIcons, hubLabel };
})();
