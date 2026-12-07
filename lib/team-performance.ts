import { getISTDateString, getISTDayEndISO, getISTDayStartISO } from "@/lib/ist-date";
import { DEFAULT_WORKFLOW_TRIGGERS, MASTER_STATUSES } from "@/lib/lead-statuses";

export type DatePreset = "today" | "yesterday" | "last_7_days" | "this_month" | "all_time" | "custom";
export type PerformanceMode = "activity" | "created";
export type FunnelGroupKey = "Untouched" | "Retry Queue" | "Pipeline" | "Logins & Won" | "Closed Lost";
export type AttendanceBadgeStatus = "present" | "half_day" | "on_leave" | "checked_out" | "absent";

export interface TeamPerformanceDateWindow {
  preset: DatePreset;
  fromDate: string; // YYYY-MM-DD (IST)
  toDate: string;   // YYYY-MM-DD (IST)
  fromISO: string;
  toISO: string;
  label: string;
}

export interface AgentPerformanceRow {
  telecallerId: string;
  telecallerName: string;
  role: string;
  isActive: boolean;
  isOnShift: boolean;
  currentStatus: string;
  attendanceStatus: AttendanceBadgeStatus;
  checkInTime: string | null;
  // Calling effort in selected period
  callsDialed: number;
  connectedCalls: number;
  connectRate: number;
  talkTimeSeconds: number;
  lastCallAt: string | null;
  // Leads in selected period (worked in activity mode, or created in created mode)
  statusCounts: Record<string, number>;
  totalLeads: number;
  // Live Untouched & Retry backlogs across all active assigned leads (actionable triage)
  untouchedBacklog: number;
  nrBacklog: number;
  // Milestone metrics
  loginLeads: number;
  loginsTableCount: number;
  loginCount: number; // Max/reconciled logins count shown in UI
  disbursedCount: number;
  wonCount: number; // logins + disbursed (distinct milestone metric)
  conversionRate: number; // % of worked/period leads (or calls) reaching login/disbursed
  funnelStats: Record<FunnelGroupKey, number>;
}

export interface TeamPerformanceGrandTotals {
  total: number;
  callsDialed: number;
  connectedCalls: number;
  talkTimeSeconds: number;
  untouchedBacklog: number;
  nrBacklog: number;
  loginLeads: number;
  loginsTableCount: number;
  loginCount: number;
  disbursedCount: number;
  wonCount: number;
  statusCounts: Record<string, number>;
}

export interface StatusMetadataItem {
  value: string;
  label: string;
  shortLabel: string;
  funnelGroup: FunnelGroupKey;
}

export interface ReassignAgentOption {
  id: string;
  full_name: string;
  current_status: string | null;
  is_on_shift: boolean;
  attendanceStatus: AttendanceBadgeStatus;
  untouchedBacklog: number;
}

function shiftISTDate(baseDateStr: string, deltaDays: number): string {
  const base = new Date(`${baseDateStr}T12:00:00.000+05:30`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return getISTDateString(base);
}

/**
 * Resolves the active IST date window. Defaults strictly to Today (IST).
 */
export function resolveTeamPerformanceDateWindow(params: {
  preset?: string;
  from?: string;
  to?: string;
}): TeamPerformanceDateWindow {
  const todayIST = getISTDateString();

  // Extract clean YYYY-MM-DD if someone passed an ISO string or YYYY-MM-DD
  const normalizeDateStr = (val?: string): string | null => {
    if (!val) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) return val;
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return null;
    return getISTDateString(d);
  };

  const presetParam = params.preset as DatePreset | undefined;
  let preset: DatePreset = presetParam || (params.from || params.to ? "custom" : "today");

  if (preset === "today" || (!presetParam && !params.from && !params.to)) {
    return {
      preset: "today",
      fromDate: todayIST,
      toDate: todayIST,
      fromISO: getISTDayStartISO(todayIST),
      toISO: getISTDayEndISO(todayIST),
      label: "Today (IST)",
    };
  }

  if (preset === "yesterday") {
    const yesterdayIST = shiftISTDate(todayIST, -1);
    return {
      preset: "yesterday",
      fromDate: yesterdayIST,
      toDate: yesterdayIST,
      fromISO: getISTDayStartISO(yesterdayIST),
      toISO: getISTDayEndISO(yesterdayIST),
      label: "Yesterday (IST)",
    };
  }

  if (preset === "last_7_days") {
    const start7 = shiftISTDate(todayIST, -6);
    return {
      preset: "last_7_days",
      fromDate: start7,
      toDate: todayIST,
      fromISO: getISTDayStartISO(start7),
      toISO: getISTDayEndISO(todayIST),
      label: "Last 7 Days",
    };
  }

  if (preset === "this_month") {
    const firstOfMonth = `${todayIST.slice(0, 8)}01`;
    return {
      preset: "this_month",
      fromDate: firstOfMonth,
      toDate: todayIST,
      fromISO: getISTDayStartISO(firstOfMonth),
      toISO: getISTDayEndISO(todayIST),
      label: "This Month",
    };
  }

  if (preset === "all_time") {
    return {
      preset: "all_time",
      fromDate: "2023-01-01",
      toDate: todayIST,
      fromISO: getISTDayStartISO("2023-01-01"),
      toISO: getISTDayEndISO(todayIST),
      label: "All Time",
    };
  }

  const fromDate = normalizeDateStr(params.from) || todayIST;
  const toDate = normalizeDateStr(params.to) || todayIST;
  const [orderedFrom, orderedTo] = fromDate <= toDate ? [fromDate, toDate] : [toDate, fromDate];

  return {
    preset: "custom",
    fromDate: orderedFrom,
    toDate: orderedTo,
    fromISO: getISTDayStartISO(orderedFrom),
    toISO: getISTDayEndISO(orderedTo),
    label: orderedFrom === orderedTo ? orderedFrom : `${orderedFrom} → ${orderedTo}`,
  };
}

/**
 * Determines whether a call_logs row counts as connected, matching CRM telecaller rules.
 */
export function isConnectedCall(callStatus?: string | null, disposition?: string | null): boolean {
  const st = (callStatus || "").toLowerCase().trim();
  const disp = (disposition || "").toUpperCase().trim();
  const failedDisps = ["NR", "NOANSWER", "NO_ANSWER", "BUSY", "CANCEL", "CONGESTION", "FAILED", "NOTANSWERED"];

  if (st === "connected" || st === "answered") return true;
  if (st === "no_answer" || st === "notanswered" || st === "failed" || st === "busy") return false;
  if (st === "completed") {
    return !failedDisps.includes(disp);
  }
  return disp !== "" && !failedDisps.includes(disp);
}

/**
 * Builds dynamic tenant status metadata & funnel buckets from org configuration.
 */
export function buildTenantStatusConfig(
  enabledStatuses?: string[] | null,
  workflowTriggers?: Record<string, any> | null,
  observedStatuses: string[] = []
) {
  const triggers = { ...DEFAULT_WORKFLOW_TRIGGERS, ...(workflowTriggers || {}) };
  const loginStatusSet = new Set<string>(
    [triggers.on_login_done, "Login Done", "Login", "login_done"].filter(Boolean) as string[]
  );
  const disbursedStatusSet = new Set<string>(
    [triggers.on_revenue_marked, "Disbursed", "disbursed", "Approved", "booked"].filter(Boolean) as string[]
  );

  const labelOverrides: Record<string, { label: string; short: string }> = {
    new: { label: "Untouched", short: "New" },
    contacted: { label: "Contacted", short: "Cont." },
    Interested: { label: "Interested", short: "Int." },
    Documents_Sent: { label: "Docs Pending", short: "Docs" },
    "Login Done": { label: "Login Done", short: "Login" },
    Login: { label: "Login", short: "Login" },
    "Transferred to KYC": { label: "KYC Queue", short: "KYC" },
    Underwriting: { label: "Underwriting", short: "UW" },
    Approved: { label: "Approved", short: "Appr." },
    Disbursed: { label: "Disbursed", short: "Disb." },
    Not_Interested: { label: "Not Interested", short: "Not Int." },
    follow_up: { label: "Follow Up", short: "Follow Up" },
    not_eligible: { label: "Not Eligible", short: "Not Elig." },
    nr: { label: "No Response", short: "No Resp." },
    self_employed: { label: "Self Employed", short: "Self Emp." },
    recycle_pool: { label: "Recycle Pool", short: "Recycle" },
    site_visit_scheduled: { label: "Visit Scheduled", short: "Visit Sch." },
    site_visit_done: { label: "Visit Done", short: "Visit Done" },
    negotiation: { label: "Negotiation", short: "Neg." },
    booked: { label: "Booked", short: "Booked" },
    dropped: { label: "Dropped", short: "Drop" },
  };

  const masterLabelMap = new Map(MASTER_STATUSES.map((s) => [s.value, s.label]));

  const classifyFunnelGroup = (status: string): FunnelGroupKey => {
    const lower = status.toLowerCase();
    if (lower === "new") return "Untouched";
    if (lower === "nr" || lower === "follow_up" || lower === "recycle_pool") return "Retry Queue";
    if (loginStatusSet.has(status) || disbursedStatusSet.has(status) || lower === "won") return "Logins & Won";
    if (lower === "not_interested" || lower === "not_eligible" || lower === "dropped" || lower === "lost" || lower === "dead") {
      return "Closed Lost";
    }
    return "Pipeline";
  };

  // Preserve enabled order first, then any additional observed statuses present in data
  const orderedValues: string[] = [];
  const seen = new Set<string>();
  const baseList = enabledStatuses && enabledStatuses.length > 0
    ? enabledStatuses
    : MASTER_STATUSES.map((s) => s.value);

  for (const val of [...baseList, ...observedStatuses]) {
    if (val && !seen.has(val)) {
      seen.add(val);
      orderedValues.push(val);
    }
  }

  const priorityOrder = [
    triggers.on_login_done,
    "Login Done",
    "Login",
    triggers.on_revenue_marked,
    "Disbursed",
    "Approved",
    "booked",
    "Interested",
    "Documents_Sent",
    "Transferred to KYC",
    "Underwriting",
    "contacted",
    "site_visit_scheduled",
    "site_visit_done",
    "negotiation",
    "follow_up",
    "nr",
    "self_employed",
    "new",
    "recycle_pool",
    "not_eligible",
    "Not_Interested",
    "dropped",
  ].filter(Boolean) as string[];

  const priorityRank = new Map<string, number>();
  priorityOrder.forEach((v, idx) => {
    if (!priorityRank.has(v)) priorityRank.set(v, idx);
  });

  orderedValues.sort((a, b) => {
    const ra = priorityRank.has(a) ? priorityRank.get(a)! : 999;
    const rb = priorityRank.has(b) ? priorityRank.get(b)! : 999;
    return ra - rb;
  });

  const statuses: StatusMetadataItem[] = orderedValues.map((value) => {
    const override = labelOverrides[value];
    const fallbackLabel = masterLabelMap.get(value) || value.replace(/_/g, " ");
    return {
      value,
      label: override?.label || fallbackLabel,
      shortLabel: override?.short || fallbackLabel,
      funnelGroup: classifyFunnelGroup(value),
    };
  });

  const funnelGroups: Record<FunnelGroupKey, string[]> = {
    Untouched: [],
    "Retry Queue": [],
    Pipeline: [],
    "Logins & Won": [],
    "Closed Lost": [],
  };

  for (const s of statuses) {
    funnelGroups[s.funnelGroup].push(s.value);
  }

  return {
    statuses,
    funnelGroups,
    loginStatusSet,
    disbursedStatusSet,
  };
}

export function formatTalkDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return "0m";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) return `${hrs}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatRelativeTime(isoString: string | null): string {
  if (!isoString) return "No calls in range";
  const diffMs = Date.now() - new Date(isoString).getTime();
  if (diffMs < 0) return "Just now";
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildTeamPerformanceCsv(
  data: AgentPerformanceRow[],
  statuses: StatusMetadataItem[]
): string {
  const headers = [
    "Telecaller ID",
    "Name",
    "Role",
    "Calls Dialed",
    "Connected Calls",
    "Connect %",
    "Talk Time",
    "Leads In Period",
    "Logins Done",
    "Disbursed",
    "Win/Login %",
    "Untouched Queue",
    "NR Queue",
    ...statuses.map((s) => s.label),
  ];

  const rows = data.map((agent) => [
    agent.telecallerId,
    agent.telecallerName,
    agent.role,
    agent.callsDialed,
    agent.connectedCalls,
    `${agent.connectRate.toFixed(1)}%`,
    formatTalkDuration(agent.talkTimeSeconds),
    agent.totalLeads,
    agent.loginCount,
    agent.disbursedCount,
    `${agent.conversionRate.toFixed(1)}%`,
    agent.untouchedBacklog,
    agent.nrBacklog,
    ...statuses.map((s) => agent.statusCounts[s.value] || 0),
  ]);

  return [headers, ...rows]
    .map((row) => row.map(escapeCsvCell).join(","))
    .join("\r\n");
}
