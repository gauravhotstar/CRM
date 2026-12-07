"use client";

import { useState, useMemo } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import {
  PhoneCall,
  Clock,
  TrendingUp,
  Inbox,
  AlertTriangle,
  Award,
  Headset,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import {
  AgentPerformanceRow,
  formatTalkDuration,
  PerformanceMode,
  TeamPerformanceGrandTotals,
} from "@/lib/team-performance";

interface SummaryAnalyticsProps {
  data: AgentPerformanceRow[];
  grandTotals: TeamPerformanceGrandTotals;
  mode: PerformanceMode;
  unassignedPoolCount: number;
}

export function SummaryAnalytics({
  data,
  grandTotals,
  mode,
  unassignedPoolCount,
}: SummaryAnalyticsProps) {
  const [chartTab, setChartTab] = useState<"calls" | "outcomes">("calls");

  const activeDialers = useMemo(
    () => data.filter((d) => d.callsDialed > 0).length,
    [data]
  );

  const onShiftAgents = useMemo(
    () =>
      data.filter(
        (d) =>
          d.attendanceStatus === "present" ||
          d.attendanceStatus === "half_day" ||
          d.isOnShift ||
          ["active", "available", "online", "ready", "wrap_up", "busy", "in_call"].includes(d.currentStatus)
      ).length,
    [data]
  );

  const connectRate =
    grandTotals.callsDialed > 0
      ? ((grandTotals.connectedCalls / grandTotals.callsDialed) * 100).toFixed(1)
      : "0.0";

  const avgTalkPerConnected =
    grandTotals.connectedCalls > 0
      ? Math.round(grandTotals.talkTimeSeconds / grandTotals.connectedCalls)
      : 0;

  const overallConversion = useMemo(() => {
    const denom = grandTotals.total > 0 ? grandTotals.total : grandTotals.callsDialed;
    if (denom <= 0) return "0.0";
    return ((grandTotals.wonCount / denom) * 100).toFixed(1);
  }, [grandTotals]);

  const hotPipelineCount = useMemo(
    () => data.reduce((sum, a) => sum + (a.funnelStats["Pipeline"] || 0), 0),
    [data]
  );

  // Deduplicate display names for chart XAxis (e.g., two agents sharing a first name)
  const firstNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    data.forEach((a) => {
      const first = a.telecallerName.split(/\s+/)[0] || a.telecallerName;
      counts.set(first, (counts.get(first) || 0) + 1);
    });
    return counts;
  }, [data]);

  const formatChartName = (fullName: string) => {
    const parts = fullName.trim().split(/\s+/);
    const first = parts[0] || fullName;
    if (first.length <= 2 && parts[1]) {
      const combined = `${first} ${parts[1]}`;
      return combined.length > 12 ? `${combined.slice(0, 11)}…` : combined;
    }
    if ((firstNameCounts.get(first) || 0) > 1 && parts[1]) {
      return `${first} ${parts[1][0]}.`;
    }
    return first.length > 11 ? `${first.slice(0, 10)}…` : first;
  };

  const chartData = useMemo(() => {
    const copy = [...data];
    if (chartTab === "calls") {
      copy.sort((a, b) => {
        if (b.callsDialed !== a.callsDialed) return b.callsDialed - a.callsDialed;
        return b.connectedCalls - a.connectedCalls;
      });
    } else {
      copy.sort((a, b) => {
        if (b.wonCount !== a.wonCount) return b.wonCount - a.wonCount;
        return (b.funnelStats["Pipeline"] || 0) - (a.funnelStats["Pipeline"] || 0);
      });
    }

    return copy.slice(0, 10).map((agent) => ({
      name: formatChartName(agent.telecallerName),
      fullName: agent.telecallerName,
      Dialed: agent.callsDialed,
      Connected: agent.connectedCalls,
      Logins: agent.loginCount,
      Disbursed: agent.disbursedCount,
      Pipeline: agent.funnelStats["Pipeline"] || 0,
    }));
  }, [data, chartTab, firstNameCounts]);

  // Actionable Bottleneck & Coaching Radar
  const insights = useMemo(() => {
    const overloaded = [...data]
      .filter((a) => a.untouchedBacklog >= 50)
      .sort((a, b) => b.untouchedBacklog - a.untouchedBacklog)
      .slice(0, 2);

    const idleOnShift = data.filter(
      (a) =>
        (a.attendanceStatus === "present" ||
          a.attendanceStatus === "half_day" ||
          a.isOnShift ||
          ["active", "available", "online", "ready"].includes(a.currentStatus)) &&
        a.callsDialed === 0
    );

    const topConverter = [...data]
      .filter((a) => a.wonCount > 0 || a.connectedCalls > 0)
      .sort((a, b) => {
        if (b.wonCount !== a.wonCount) return b.wonCount - a.wonCount;
        return b.connectedCalls - a.connectedCalls;
      })[0];

    return { overloaded, idleOnShift, topConverter };
  }, [data]);

  return (
    <div className="space-y-5">
      {/* 4 HIGH-SIGNAL KPI CARDS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <Card className="border-slate-200 dark:border-slate-800">
          <CardContent className="p-5 flex items-center justify-between">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Calls Dialed
              </p>
              <div className="flex items-baseline gap-2 mt-1">
                <h3 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
                  {grandTotals.callsDialed.toLocaleString()}
                </h3>
                <span className="text-xs font-semibold text-emerald-600">
                  {connectRate}% conn.
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1">
                {grandTotals.connectedCalls.toLocaleString()} connected · {activeDialers}/{data.length} dialing
              </p>
            </div>
            <div className="p-3 bg-blue-50 dark:bg-blue-950/40 rounded-full">
              <PhoneCall className="h-5 w-5 text-blue-600" />
            </div>
          </CardContent>
        </Card>

        <Card className="border-slate-200 dark:border-slate-800">
          <CardContent className="p-5 flex items-center justify-between">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Talk Time
              </p>
              <div className="flex items-baseline gap-2 mt-1">
                <h3 className="text-2xl font-bold text-slate-900 dark:text-slate-100">
                  {formatTalkDuration(grandTotals.talkTimeSeconds)}
                </h3>
              </div>
              <p className="text-xs text-slate-500 mt-1">
                Avg {formatTalkDuration(avgTalkPerConnected)} / connected · {onShiftAgents} present
              </p>
            </div>
            <div className="p-3 bg-indigo-50 dark:bg-indigo-950/40 rounded-full">
              <Clock className="h-5 w-5 text-indigo-600" />
            </div>
          </CardContent>
        </Card>

        <Card className="border-slate-200 dark:border-slate-800">
          <CardContent className="p-5 flex items-center justify-between">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Logins &amp; Pipeline
              </p>
              <div className="flex items-baseline gap-2 mt-1">
                <h3 className="text-2xl font-bold text-emerald-600">
                  {grandTotals.loginCount.toLocaleString()} Logins
                </h3>
                <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                  {overallConversion}% conv.
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1">
                {grandTotals.disbursedCount} disbursed · {hotPipelineCount.toLocaleString()} in pipeline (
                {mode === "activity" ? `${grandTotals.total.toLocaleString()} worked` : `${grandTotals.total.toLocaleString()} uploaded`})
              </p>
            </div>
            <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 rounded-full">
              <TrendingUp className="h-5 w-5 text-emerald-600" />
            </div>
          </CardContent>
        </Card>

        <Card className="border-slate-200 dark:border-slate-800">
          <CardContent className="p-5 flex items-center justify-between">
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Live Untouched Queue
              </p>
              <div className="flex items-baseline gap-2 mt-1">
                <h3 className="text-2xl font-bold text-amber-600">
                  {grandTotals.untouchedBacklog.toLocaleString()}
                </h3>
                {grandTotals.nrBacklog > 0 && (
                  <span className="text-xs text-slate-500">
                    +{grandTotals.nrBacklog.toLocaleString()} NR
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 mt-1">
                {unassignedPoolCount.toLocaleString()} unassigned in pool
              </p>
            </div>
            <div className="p-3 bg-amber-50 dark:bg-amber-950/40 rounded-full">
              <Inbox className="h-5 w-5 text-amber-600" />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* CHART + ACTIONABLE BOTTLENECK RADAR */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 min-w-0">
        <Card className="lg:col-span-2 min-w-0 border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-2 flex flex-row items-center justify-between gap-2 space-y-0">
            <CardTitle className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              {chartTab === "calls"
                ? "Top Performers — Dialing Activity (Dialed vs Connected)"
                : "Top Performers — Pipeline & Conversions (Logins, Disbursed & Pipeline)"}
            </CardTitle>
            <Tabs value={chartTab} onValueChange={(v) => setChartTab(v as "calls" | "outcomes")}>
              <TabsList className="h-8">
                <TabsTrigger value="calls" className="text-xs px-2.5">
                  Calls
                </TabsTrigger>
                <TabsTrigger value="outcomes" className="text-xs px-2.5">
                  Logins &amp; Pipeline
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </CardHeader>
          <CardContent className="h-[240px] pt-2">
            {chartData.length === 0 ? (
              <div className="h-full flex items-center justify-center text-sm text-slate-400">
                No agent activity recorded in this window yet.
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 8, right: 16, left: -12, bottom: 4 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                  <XAxis dataKey="name" fontSize={11} tickLine={false} axisLine={false} />
                  <YAxis fontSize={11} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip
                    cursor={{ fill: "#f1f5f9" }}
                    labelFormatter={(_, payload) => payload?.[0]?.payload?.fullName || ""}
                  />
                  <Legend wrapperStyle={{ fontSize: "12px" }} />
                  {chartTab === "calls" ? (
                    <>
                      <Bar dataKey="Dialed" fill="#93c5fd" radius={[4, 4, 0, 0]} name="Calls Dialed" />
                      <Bar dataKey="Connected" fill="#2563eb" radius={[4, 4, 0, 0]} name="Connected" />
                    </>
                  ) : (
                    <>
                      <Bar dataKey="Pipeline" fill="#93c5fd" radius={[4, 4, 0, 0]} name="Active Pipeline" />
                      <Bar dataKey="Logins" fill="#f97316" radius={[4, 4, 0, 0]} name="Login Done" />
                      <Bar dataKey="Disbursed" fill="#16a34a" radius={[4, 4, 0, 0]} name="Disbursed" />
                    </>
                  )}
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        {/* ACTIONABLE COACHING & BOTTLENECK RADAR */}
        <Card className="min-w-0 border-slate-200 dark:border-slate-800 flex flex-col">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-amber-500" />
              Manager Radar
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-xs flex-1">
            {insights.topConverter ? (
              <div className="p-2.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200/70 dark:border-emerald-900/40">
                <div className="flex items-center gap-1.5 font-semibold text-emerald-800 dark:text-emerald-300">
                  <Award className="h-3.5 w-3.5" />
                  Top Performer
                </div>
                <p className="text-slate-700 dark:text-slate-300 mt-1">
                  <strong>{insights.topConverter.telecallerName}</strong>:{" "}
                  {insights.topConverter.loginCount} login(s),{" "}
                  {insights.topConverter.connectedCalls} connected ({insights.topConverter.connectRate.toFixed(0)}%)
                </p>
              </div>
            ) : (
              <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border text-slate-500">
                Waiting for first connected calls or logins in this window.
              </div>
            )}

            {insights.overloaded.length > 0 && (
              <div className="p-2.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-900/40">
                <div className="font-semibold text-amber-800 dark:text-amber-300">
                  High Untouched Backlog (&ge;50)
                </div>
                <div className="mt-1 space-y-1">
                  {insights.overloaded.map((a) => (
                    <div key={a.telecallerId} className="flex items-center justify-between gap-2 text-slate-700 dark:text-slate-300 min-w-0">
                      <span className="truncate min-w-0">{a.telecallerName}</span>
                      <Badge variant="outline" className="text-[10px] h-5 bg-white dark:bg-slate-900 shrink-0 whitespace-nowrap">
                        {a.untouchedBacklog} untouched
                      </Badge>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1.5">
                  Click any Queue count below or use row Reclaim to redistribute.
                </p>
              </div>
            )}

            {insights.idleOnShift.length > 0 && (
              <div className="p-2.5 rounded-lg bg-rose-50/70 dark:bg-rose-950/20 border border-rose-200/70 dark:border-rose-900/40">
                <div className="flex items-center gap-1.5 font-semibold text-rose-800 dark:text-rose-300">
                  <Headset className="h-3.5 w-3.5" />
                  Present With 0 Calls ({insights.idleOnShift.length})
                </div>
                <p className="text-slate-700 dark:text-slate-300 mt-1 line-clamp-2">
                  {insights.idleOnShift.map((a) => a.telecallerName).join(", ")}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
