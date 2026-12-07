import { Suspense } from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { SummaryAnalytics } from "@/components/admin/summary-analytics";
import { TelecallerTable } from "@/components/admin/telecaller-table";
import { TeamPerformanceControls } from "@/components/admin/team-performance-controls";
import {
  AgentPerformanceRow,
  AttendanceBadgeStatus,
  buildTenantStatusConfig,
  FunnelGroupKey,
  isConnectedCall,
  PerformanceMode,
  ReassignAgentOption,
  resolveTeamPerformanceDateWindow,
  TeamPerformanceGrandTotals,
} from "@/lib/team-performance";
import { getISTDateString } from "@/lib/ist-date";

export const dynamic = "force-dynamic";

interface SearchParamsInput {
  preset?: string;
  from?: string;
  to?: string;
  mode?: string;
}

const MAX_PAGES = 150;
const PAGE_SIZE = 1000;

async function fetchAllPaginated<T = any>(
  buildQuery: (fromIdx: number, toIdx: number) => any
): Promise<T[]> {
  const results: T[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const start = page * PAGE_SIZE;
    const end = start + PAGE_SIZE - 1;
    const { data, error } = await buildQuery(start, end);
    if (error) {
      console.error("Team performance query error:", error);
      break;
    }
    if (!data || data.length === 0) break;
    results.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return results;
}

async function getTeamPerformanceData(searchParams: SearchParamsInput) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/auth/login");
  }

  const { data: profile } = await supabase
    .from("users")
    .select("tenant_id")
    .eq("id", user.id)
    .single();

  const tenantId = profile?.tenant_id;
  const dateWindow = resolveTeamPerformanceDateWindow(searchParams);
  const mode: PerformanceMode = searchParams.mode === "created" ? "created" : "activity";
  const todayIST = getISTDateString();

  if (!tenantId) {
    const fallbackConfig = buildTenantStatusConfig(null, null, []);
    return {
      tenantId: "",
      dateWindow,
      mode,
      data: [] as AgentPerformanceRow[],
      grandTotals: {
        total: 0,
        callsDialed: 0,
        connectedCalls: 0,
        talkTimeSeconds: 0,
        untouchedBacklog: 0,
        nrBacklog: 0,
        loginLeads: 0,
        loginsTableCount: 0,
        loginCount: 0,
        disbursedCount: 0,
        wonCount: 0,
        statusCounts: {},
      } as TeamPerformanceGrandTotals,
      statuses: fallbackConfig.statuses,
      funnelGroups: fallbackConfig.funnelGroups,
      unassignedPoolCount: 0,
      reassignAgents: [] as ReassignAgentOption[],
    };
  }

  const [
    { data: org },
    { data: users },
    callLogs,
    periodLeads,
    backlogLeads,
    loginsRows,
    unassignedRes,
    { data: todayAttendance },
    { data: todayLeaves },
  ] =
    await Promise.all([
      supabase
        .from("organizations")
        .select("enabled_statuses, workflow_triggers")
        .eq("id", tenantId)
        .single(),
      supabase
        .from("users")
        .select("id, full_name, role, is_active, is_on_shift, current_status")
        .eq("tenant_id", tenantId),
      fetchAllPaginated((fromIdx, toIdx) =>
        supabase
          .from("call_logs")
          .select("user_id, call_status, disposition, duration_seconds, talk_time_seconds, created_at")
          .eq("tenant_id", tenantId)
          .gte("created_at", dateWindow.fromISO)
          .lte("created_at", dateWindow.toISO)
          .order("created_at", { ascending: false })
          .range(fromIdx, toIdx)
      ),
      fetchAllPaginated((fromIdx, toIdx) => {
        const base = supabase
          .from("leads")
          .select("assigned_to, status")
          .eq("tenant_id", tenantId)
          .is("deleted_at", null)
          .not("assigned_to", "is", null);

        if (mode === "created") {
          return base
            .gte("created_at", dateWindow.fromISO)
            .lte("created_at", dateWindow.toISO)
            .range(fromIdx, toIdx);
        }

        return base
          .or(
            `and(last_call_at.gte.${dateWindow.fromISO},last_call_at.lte.${dateWindow.toISO}),and(last_contacted.gte.${dateWindow.fromISO},last_contacted.lte.${dateWindow.toISO}),and(updated_at.gte.${dateWindow.fromISO},updated_at.lte.${dateWindow.toISO},status.neq.new)`
          )
          .range(fromIdx, toIdx);
      }),
      fetchAllPaginated((fromIdx, toIdx) =>
        supabase
          .from("leads")
          .select("assigned_to, status")
          .eq("tenant_id", tenantId)
          .is("deleted_at", null)
          .not("assigned_to", "is", null)
          .in("status", ["new", "nr"])
          .range(fromIdx, toIdx)
      ),
      fetchAllPaginated((fromIdx, toIdx) =>
        supabase
          .from("logins")
          .select("assigned_to, status")
          .eq("tenant_id", tenantId)
          .gte("created_at", dateWindow.fromISO)
          .lte("created_at", dateWindow.toISO)
          .range(fromIdx, toIdx)
      ),
      supabase
        .from("leads")
        .select("*", { count: "exact", head: true })
        .eq("tenant_id", tenantId)
        .is("deleted_at", null)
        .is("assigned_to", null),
      supabase
        .from("attendance")
        .select("user_id, status, check_in, check_out")
        .eq("tenant_id", tenantId)
        .eq("date", todayIST),
      supabase
        .from("leaves")
        .select("user_id")
        .eq("tenant_id", tenantId)
        .eq("status", "approved")
        .lte("start_date", todayIST)
        .gte("end_date", todayIST),
    ]);

  const attendanceByUser = new Map<string, { status: string | null; check_in: string | null; check_out: string | null }>();
  (todayAttendance || []).forEach((row: any) => {
    if (row.user_id) attendanceByUser.set(row.user_id, row);
  });
  const approvedLeaveSet = new Set<string>(
    (todayLeaves || []).map((l: any) => l.user_id).filter(Boolean)
  );

  // Discover any statuses in periodLeads not yet in enabled_statuses
  const observedSet = new Set<string>();
  periodLeads.forEach((l: any) => {
    if (l.status) observedSet.add(l.status);
  });

  const statusConfig = buildTenantStatusConfig(
    org?.enabled_statuses,
    org?.workflow_triggers,
    Array.from(observedSet)
  );

  // Initialize user map
  const agentMap = new Map<string, AgentPerformanceRow>();
  const callingRoles = new Set(["telecaller", "team_leader", "agent"]);

  (users || []).forEach((u: any) => {
    const funnelStats: Record<FunnelGroupKey, number> = {
      Untouched: 0,
      "Retry Queue": 0,
      Pipeline: 0,
      "Logins & Won": 0,
      "Closed Lost": 0,
    };
    const statusCounts: Record<string, number> = {};
    statusConfig.statuses.forEach((s) => {
      statusCounts[s.value] = 0;
    });

    const att = attendanceByUser.get(u.id);
    let attendanceStatus: AttendanceBadgeStatus = "absent";
    if (att) {
      const attSt = (att.status || "").toLowerCase();
      if (attSt === "on_leave" || attSt === "leave") {
        attendanceStatus = "on_leave";
      } else if (att.check_out) {
        attendanceStatus = "checked_out";
      } else if (attSt === "half_day") {
        attendanceStatus = "half_day";
      } else if (att.check_in || ["present", "late", "wfh"].includes(attSt)) {
        attendanceStatus = "present";
      }
    } else if (approvedLeaveSet.has(u.id)) {
      attendanceStatus = "on_leave";
    }

    agentMap.set(u.id, {
      telecallerId: u.id,
      telecallerName: (u.full_name || "Unknown").trim() || "Unknown",
      role: u.role || "telecaller",
      isActive: Boolean(u.is_active),
      isOnShift: Boolean(u.is_on_shift),
      currentStatus: (u.current_status || "offline").toLowerCase(),
      attendanceStatus,
      checkInTime: att?.check_in || null,
      callsDialed: 0,
      connectedCalls: 0,
      connectRate: 0,
      talkTimeSeconds: 0,
      lastCallAt: null,
      statusCounts,
      totalLeads: 0,
      untouchedBacklog: 0,
      nrBacklog: 0,
      loginLeads: 0,
      loginsTableCount: 0,
      loginCount: 0,
      disbursedCount: 0,
      wonCount: 0,
      conversionRate: 0,
      funnelStats,
    });
  });

  // Aggregate call logs
  for (const call of callLogs) {
    const agent = call.user_id ? agentMap.get(call.user_id) : undefined;
    if (!agent) continue;

    agent.callsDialed += 1;
    const connected = isConnectedCall(call.call_status, call.disposition);
    if (connected) {
      agent.connectedCalls += 1;
    }

    const talkSec = Number(call.talk_time_seconds || 0);
    const durSec = Number(call.duration_seconds || 0);
    agent.talkTimeSeconds += talkSec > 0 ? talkSec : connected ? durSec : 0;

    if (call.created_at && (!agent.lastCallAt || call.created_at > agent.lastCallAt)) {
      agent.lastCallAt = call.created_at;
    }
  }

  // Aggregate leads in period
  const grandStatusCounts: Record<string, number> = {};
  statusConfig.statuses.forEach((s) => {
    grandStatusCounts[s.value] = 0;
  });

  for (const lead of periodLeads) {
    const agent = lead.assigned_to ? agentMap.get(lead.assigned_to) : undefined;
    if (!agent) continue;

    const st = lead.status || "new";
    agent.statusCounts[st] = (agent.statusCounts[st] || 0) + 1;
    agent.totalLeads += 1;
    grandStatusCounts[st] = (grandStatusCounts[st] || 0) + 1;

    if (statusConfig.loginStatusSet.has(st)) {
      agent.loginLeads += 1;
    } else if (statusConfig.disbursedStatusSet.has(st)) {
      agent.disbursedCount += 1;
    }
  }

  // Aggregate live backlog (`new` and `nr`) per agent
  for (const b of backlogLeads) {
    const agent = b.assigned_to ? agentMap.get(b.assigned_to) : undefined;
    if (!agent) continue;
    if (b.status === "new") agent.untouchedBacklog += 1;
    else if (b.status === "nr") agent.nrBacklog += 1;
  }

  // Aggregate logins table entries
  for (const l of loginsRows) {
    const agent = l.assigned_to ? agentMap.get(l.assigned_to) : undefined;
    if (!agent) continue;
    agent.loginsTableCount += 1;
  }

  // Finalize per-agent computed fields & filter out unrelated admins with 0 activity
  const rows: AgentPerformanceRow[] = [];
  const grandTotals: TeamPerformanceGrandTotals = {
    total: 0,
    callsDialed: 0,
    connectedCalls: 0,
    talkTimeSeconds: 0,
    untouchedBacklog: 0,
    nrBacklog: 0,
    loginLeads: 0,
    loginsTableCount: 0,
    loginCount: 0,
    disbursedCount: 0,
    wonCount: 0,
    statusCounts: grandStatusCounts,
  };

  agentMap.forEach((agent) => {
    const hasActivity =
      agent.callsDialed > 0 ||
      agent.totalLeads > 0 ||
      agent.loginsTableCount > 0 ||
      agent.untouchedBacklog > 0 ||
      agent.nrBacklog > 0;

    const isTeamAgent = agent.isActive && callingRoles.has(agent.role);
    if (!isTeamAgent && !hasActivity) return;

    agent.connectRate = agent.callsDialed > 0 ? (agent.connectedCalls / agent.callsDialed) * 100 : 0;
    agent.loginCount = Math.max(agent.loginLeads, agent.loginsTableCount);
    agent.wonCount = agent.loginCount + agent.disbursedCount;

    const denominator = agent.totalLeads > 0 ? agent.totalLeads : agent.callsDialed;
    agent.conversionRate = denominator > 0 ? (agent.wonCount / denominator) * 100 : 0;

    (Object.keys(statusConfig.funnelGroups) as FunnelGroupKey[]).forEach((group) => {
      agent.funnelStats[group] = statusConfig.funnelGroups[group].reduce(
        (acc, st) => acc + (agent.statusCounts[st] || 0),
        0
      );
    });

    rows.push(agent);

    grandTotals.total += agent.totalLeads;
    grandTotals.callsDialed += agent.callsDialed;
    grandTotals.connectedCalls += agent.connectedCalls;
    grandTotals.talkTimeSeconds += agent.talkTimeSeconds;
    grandTotals.untouchedBacklog += agent.untouchedBacklog;
    grandTotals.nrBacklog += agent.nrBacklog;
    grandTotals.loginLeads += agent.loginLeads;
    grandTotals.loginsTableCount += agent.loginsTableCount;
    grandTotals.loginCount += agent.loginCount;
    grandTotals.disbursedCount += agent.disbursedCount;
    grandTotals.wonCount += agent.wonCount;
  });

  // Sort default by most productive/active first (won -> callsDialed -> totalLeads -> untouchedBacklog)
  rows.sort((a, b) => {
    if (b.wonCount !== a.wonCount) return b.wonCount - a.wonCount;
    if (b.callsDialed !== a.callsDialed) return b.callsDialed - a.callsDialed;
    if (b.totalLeads !== a.totalLeads) return b.totalLeads - a.totalLeads;
    return b.untouchedBacklog - a.untouchedBacklog;
  });

  const reassignAgents: ReassignAgentOption[] = rows
    .filter((r) => r.isActive && callingRoles.has(r.role))
    .sort((a, b) => a.telecallerName.localeCompare(b.telecallerName))
    .map((r) => ({
      id: r.telecallerId,
      full_name: r.telecallerName,
      current_status: r.currentStatus,
      is_on_shift: r.isOnShift,
      attendanceStatus: r.attendanceStatus,
      untouchedBacklog: r.untouchedBacklog,
    }));

  return {
    tenantId,
    dateWindow,
    mode,
    data: rows,
    grandTotals,
    statuses: statusConfig.statuses,
    funnelGroups: statusConfig.funnelGroups,
    unassignedPoolCount: unassignedRes.count || 0,
    reassignAgents,
  };
}

function DashboardSkeleton() {
  return (
    <div className="space-y-6 w-full">
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {[...Array(4)].map((_, i) => (
          <Skeleton key={i} className="h-28 w-full rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-[280px] w-full rounded-xl" />
      <Skeleton className="h-[380px] w-full rounded-xl" />
    </div>
  );
}

async function TeamPerformanceContent({ searchParams }: { searchParams: SearchParamsInput }) {
  const payload = await getTeamPerformanceData(searchParams);

  return (
    <div className="space-y-6 w-full min-w-0">
      <TeamPerformanceControls
        dateWindow={payload.dateWindow}
        mode={payload.mode}
        data={payload.data}
        statuses={payload.statuses}
        unassignedPoolCount={payload.unassignedPoolCount}
        reassignAgents={payload.reassignAgents}
      />

      <div id="report-container" className="space-y-6 w-full min-w-0 pb-4">
        <SummaryAnalytics
          data={payload.data}
          grandTotals={payload.grandTotals}
          mode={payload.mode}
          unassignedPoolCount={payload.unassignedPoolCount}
        />

        <Card className="shadow-sm border-slate-200 dark:border-slate-800 w-full min-w-0 overflow-hidden">
          <CardContent className="p-4 w-full min-w-0">
            <TelecallerTable
              data={payload.data}
              grandTotals={payload.grandTotals}
              statuses={payload.statuses}
              funnelGroups={payload.funnelGroups}
              dateWindow={payload.dateWindow}
              mode={payload.mode}
              reassignAgents={payload.reassignAgents}
            />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

export default function TeamPerformancePage({
  searchParams,
}: {
  searchParams: SearchParamsInput;
}) {
  return (
    <div className="space-y-6 p-4 md:p-6 bg-gray-50/50 dark:bg-slate-950 min-h-screen w-full max-w-full overflow-x-hidden">
      <Suspense fallback={<DashboardSkeleton />}>
        <TeamPerformanceContent searchParams={searchParams} />
      </Suspense>
    </div>
  );
}
