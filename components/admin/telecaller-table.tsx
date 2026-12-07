"use client";

import { useState, useMemo, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableFooter,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ArrowUpDown,
  Search,
  SlidersHorizontal,
  Layers,
  LayoutGrid,
  MoreHorizontal,
  RefreshCw,
  AlertCircle,
} from "lucide-react";
import { toast } from "sonner";
import { DrillDownSheet } from "@/components/admin/drill-down-sheet";
import { reassignLeadsAction } from "@/app/actions/team-performance";
import {
  AgentPerformanceRow,
  formatRelativeTime,
  formatTalkDuration,
  FunnelGroupKey,
  PerformanceMode,
  ReassignAgentOption,
  StatusMetadataItem,
  TeamPerformanceDateWindow,
  TeamPerformanceGrandTotals,
} from "@/lib/team-performance";
import { cn } from "@/lib/utils";

const getCellColor = (value: number, max: number) => {
  if (value <= 0 || !Number.isFinite(max) || max <= 0) return "";
  const intensity = Math.min((value / max) * 100, 100);
  return `rgba(16, 185, 129, ${intensity * 0.0045 + 0.04})`;
};

interface TelecallerTableProps {
  data: AgentPerformanceRow[];
  grandTotals: TeamPerformanceGrandTotals;
  statuses: StatusMetadataItem[];
  funnelGroups: Record<FunnelGroupKey, string[]>;
  dateWindow: TeamPerformanceDateWindow;
  mode: PerformanceMode;
  reassignAgents: ReassignAgentOption[];
}

export function TelecallerTable({
  data,
  grandTotals,
  statuses,
  funnelGroups,
  dateWindow,
  mode,
  reassignAgents,
}: TelecallerTableProps) {
  const router = useRouter();
  const [viewMode, setViewMode] = useState<"funnel" | "detailed">("funnel");
  const [sortConfig, setSortConfig] = useState<{ key: string; direction: "asc" | "desc" }>({
    key: "callsDialed",
    direction: "desc",
  });
  const [searchTerm, setSearchTerm] = useState("");
  const [onlyBacklogAlert, setOnlyBacklogAlert] = useState(false);
  const [visibleStatuses, setVisibleStatuses] = useState<Set<string>>(
    () => new Set(statuses.map((s) => s.value))
  );
  const [isPending, startTransition] = useTransition();

  const filteredData = useMemo(() => {
    const needle = searchTerm.trim().toLowerCase();
    return data.filter((agent) => {
      if (needle && !agent.telecallerName.toLowerCase().includes(needle)) return false;
      if (onlyBacklogAlert && agent.untouchedBacklog < 50) return false;
      return true;
    });
  }, [data, searchTerm, onlyBacklogAlert]);

  const sortedData = useMemo(() => {
    return [...filteredData].sort((a, b) => {
      if (sortConfig.key === "name") {
        const cmp = a.telecallerName.localeCompare(b.telecallerName, undefined, { sensitivity: "base" });
        return sortConfig.direction === "asc" ? cmp : -cmp;
      }

      let aVal = 0;
      let bVal = 0;

      if (sortConfig.key === "callsDialed") {
        aVal = a.callsDialed;
        bVal = b.callsDialed;
      } else if (sortConfig.key === "talkTime") {
        aVal = a.talkTimeSeconds;
        bVal = b.talkTimeSeconds;
      } else if (sortConfig.key === "totalLeads") {
        aVal = a.totalLeads;
        bVal = b.totalLeads;
      } else if (sortConfig.key === "untouchedBacklog") {
        aVal = a.untouchedBacklog;
        bVal = b.untouchedBacklog;
      } else if (sortConfig.key === "retryQueue") {
        aVal = a.funnelStats["Retry Queue"] || 0;
        bVal = b.funnelStats["Retry Queue"] || 0;
      } else if (sortConfig.key === "pipeline") {
        aVal = a.funnelStats["Pipeline"] || 0;
        bVal = b.funnelStats["Pipeline"] || 0;
      } else if (sortConfig.key === "wonCount") {
        aVal = a.wonCount;
        bVal = b.wonCount;
      } else if (sortConfig.key === "closedLost") {
        aVal = a.funnelStats["Closed Lost"] || 0;
        bVal = b.funnelStats["Closed Lost"] || 0;
      } else if (sortConfig.key === "conversion") {
        aVal = a.conversionRate;
        bVal = b.conversionRate;
      } else {
        aVal = a.statusCounts[sortConfig.key] || 0;
        bVal = b.statusCounts[sortConfig.key] || 0;
      }

      return sortConfig.direction === "asc" ? aVal - bVal : bVal - aVal;
    });
  }, [filteredData, sortConfig]);

  const handleSort = (key: string) => {
    setSortConfig((current) => ({
      key,
      direction: current.key === key && current.direction === "desc" ? "asc" : "desc",
    }));
  };

  const toggleColumn = (status: string) => {
    setVisibleStatuses((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  };

  const maxCellValue = useMemo(() => {
    if (filteredData.length === 0) return 0;
    let maxVal = 0;
    for (const agent of filteredData) {
      for (const st of statuses) {
        if (!visibleStatuses.has(st.value)) continue;
        const val = agent.statusCounts[st.value] || 0;
        if (val > maxVal) maxVal = val;
      }
    }
    return maxVal;
  }, [filteredData, statuses, visibleStatuses]);

  const handleQuickReclaim = (
    agentId: string,
    agentName: string,
    statusesToMove: string[],
    label: string,
    resetToNew: boolean
  ) => {
    startTransition(async () => {
      const res = await reassignLeadsAction({
        sourceAgentId: agentId,
        statuses: statusesToMove,
        distributeAuto: true,
        resetStatusToNew: resetToNew,
        limitCount: 200,
      });

      if (!res.success) {
        toast.error(res.error || `Could not reclaim ${label} leads`);
        return;
      }
      toast.success(`${agentName}: ${res.message}`);
      router.refresh();
    });
  };

  const retryStatuses = funnelGroups["Retry Queue"] || ["nr", "follow_up"];
  const pipelineStatuses = funnelGroups["Pipeline"] || ["Interested", "Documents_Sent", "self_employed"];
  const wonStatuses = funnelGroups["Logins & Won"] || ["Login Done", "Disbursed"];
  const lostStatuses = funnelGroups["Closed Lost"] || ["Not_Interested", "not_eligible"];

  const grandRetry = retryStatuses.reduce((sum, s) => sum + (grandTotals.statusCounts[s] || 0), 0);
  const grandPipeline = pipelineStatuses.reduce((sum, s) => sum + (grandTotals.statusCounts[s] || 0), 0);
  const grandLost = lostStatuses.reduce((sum, s) => sum + (grandTotals.statusCounts[s] || 0), 0);
  const grandConnectPct =
    grandTotals.callsDialed > 0
      ? ((grandTotals.connectedCalls / grandTotals.callsDialed) * 100).toFixed(0)
      : "0";
  const grandConvPct = (() => {
    const denom = grandTotals.total > 0 ? grandTotals.total : grandTotals.callsDialed;
    return denom > 0 ? ((grandTotals.wonCount / denom) * 100).toFixed(1) : "0.0";
  })();

  return (
    <div className="space-y-4 w-full min-w-0">
      {/* TOOLBAR */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
        <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
          <div className="relative w-full sm:w-60">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <Input
              placeholder="Search agent..."
              className="pl-9 h-9 bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
            />
          </div>

          <Tabs value={viewMode} onValueChange={(v) => setViewMode(v as "funnel" | "detailed")}>
            <TabsList className="h-9">
              <TabsTrigger value="funnel" className="text-xs gap-1.5">
                <Layers className="h-3.5 w-3.5" /> Calls &amp; Funnel
              </TabsTrigger>
              <TabsTrigger value="detailed" className="text-xs gap-1.5">
                <LayoutGrid className="h-3.5 w-3.5" /> Detailed Statuses
              </TabsTrigger>
            </TabsList>
          </Tabs>

          <Button
            type="button"
            variant={onlyBacklogAlert ? "default" : "outline"}
            size="sm"
            className="h-9 text-xs gap-1.5"
            onClick={() => setOnlyBacklogAlert((v) => !v)}
          >
            <AlertCircle className="h-3.5 w-3.5" />
            High Backlog (&ge;50)
          </Button>
        </div>

        {viewMode === "detailed" && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="h-9 gap-2">
                <SlidersHorizontal className="h-4 w-4" />
                Columns
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52 max-h-[320px] overflow-y-auto">
              {statuses.map((status) => (
                <DropdownMenuCheckboxItem
                  key={status.value}
                  checked={visibleStatuses.has(status.value)}
                  onCheckedChange={() => toggleColumn(status.value)}
                >
                  {status.label}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {/* TABLE */}
      <div className="rounded-lg border border-slate-200 dark:border-slate-800 overflow-x-auto bg-white dark:bg-slate-950 w-full">
        <Table className={cn(viewMode === "detailed" ? "min-w-[960px]" : "w-full")}>
          <TableHeader>
            <TableRow className="bg-slate-50 dark:bg-slate-900 hover:bg-slate-50 text-[11px] uppercase tracking-wider">
              <TableHead className="min-w-[170px] pl-4 sticky left-0 bg-slate-50 dark:bg-slate-900 z-20 border-r border-slate-100 dark:border-slate-800">
                <Button
                  variant="ghost"
                  onClick={() => handleSort("name")}
                  className="h-8 -ml-3 font-bold text-slate-700 dark:text-slate-200 hover:bg-transparent text-xs"
                >
                  Telecaller <ArrowUpDown className="ml-1.5 h-3 w-3 opacity-50" />
                </Button>
              </TableHead>

              {viewMode === "funnel" ? (
                <>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("callsDialed")} className="h-8 font-bold text-blue-700 dark:text-blue-400 hover:bg-transparent text-xs px-2">
                      Calls <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("talkTime")} className="h-8 font-bold text-indigo-700 dark:text-indigo-400 hover:bg-transparent text-xs px-2">
                      Talk Time <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("totalLeads")} className="h-8 font-bold text-slate-800 dark:text-slate-100 hover:bg-transparent text-xs px-2">
                      {mode === "activity" ? "Worked" : "Leads"} <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("untouchedBacklog")} className="h-8 font-bold text-amber-700 dark:text-amber-400 hover:bg-transparent text-xs px-2">
                      {mode === "activity" ? "Untouched Q" : "Untouched"} <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("retryQueue")} className="h-8 font-bold text-slate-600 dark:text-slate-300 hover:bg-transparent text-xs px-2">
                      Retry <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("pipeline")} className="h-8 font-bold text-sky-700 dark:text-sky-400 hover:bg-transparent text-xs px-2">
                      Pipeline <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("wonCount")} className="h-8 font-bold text-emerald-700 dark:text-emerald-400 hover:bg-transparent text-xs px-2">
                      Logins / Won <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("closedLost")} className="h-8 font-bold text-rose-600 dark:text-rose-400 hover:bg-transparent text-xs px-2">
                      Lost <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("conversion")} className="h-8 font-bold text-emerald-700 dark:text-emerald-400 hover:bg-transparent text-xs px-2">
                      Conv. % <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="w-10 text-right pr-3">Act</TableHead>
                </>
              ) : (
                <>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("callsDialed")} className="h-8 font-bold text-blue-700 hover:bg-transparent text-xs">
                      Calls <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("totalLeads")} className="h-8 font-bold text-slate-900 dark:text-slate-100 hover:bg-transparent text-xs">
                      Total <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  <TableHead className="text-right">
                    <Button variant="ghost" onClick={() => handleSort("conversion")} className="h-8 font-bold text-emerald-700 hover:bg-transparent text-xs">
                      Conv. % <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                    </Button>
                  </TableHead>
                  {statuses.map((st) => {
                    if (!visibleStatuses.has(st.value)) return null;
                    return (
                      <TableHead key={st.value} className="text-right">
                        <Button
                          variant="ghost"
                          onClick={() => handleSort(st.value)}
                          className="h-8 font-bold text-slate-600 dark:text-slate-400 hover:bg-transparent text-xs px-2"
                        >
                          {st.shortLabel} <ArrowUpDown className="ml-1 h-3 w-3 opacity-50" />
                        </Button>
                      </TableHead>
                    );
                  })}
                </>
              )}
            </TableRow>
          </TableHeader>

          <TableBody>
            {sortedData.map((tc) => {
              const attBadgeMap: Record<
                string,
                { code: string; label: string; badgeClass: string }
              > = {
                present: {
                  code: "P",
                  label: "Present",
                  badgeClass: "bg-emerald-100 text-emerald-700 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800",
                },
                half_day: {
                  code: "H",
                  label: "Half Day",
                  badgeClass: "bg-amber-100 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800",
                },
                on_leave: {
                  code: "L",
                  label: "On Leave",
                  badgeClass: "bg-amber-100 text-amber-700 border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800",
                },
                checked_out: {
                  code: "O",
                  label: "Checked Out",
                  badgeClass: "bg-slate-200 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
                },
                absent: {
                  code: "A",
                  label: "Absent",
                  badgeClass: "bg-rose-100 text-rose-700 border-rose-300 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800",
                },
              };
              const att = attBadgeMap[tc.attendanceStatus] || attBadgeMap.absent;
              const checkInText = tc.checkInTime
                ? new Date(tc.checkInTime).toLocaleTimeString("en-IN", {
                    timeZone: "Asia/Kolkata",
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: true,
                  })
                : null;
              const retryCount = tc.funnelStats["Retry Queue"] || 0;
              const pipelineCount = tc.funnelStats["Pipeline"] || 0;
              const lostCount = tc.funnelStats["Closed Lost"] || 0;

              return (
                <TableRow key={tc.telecallerId} className="hover:bg-slate-50/80 dark:hover:bg-slate-900/50">
                  <TableCell className="sticky left-0 bg-white dark:bg-slate-950 z-10 border-r border-slate-100 dark:border-slate-800 pl-4 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <span
                        className={cn(
                          "inline-flex items-center justify-center h-5 w-5 rounded-full border text-[10px] font-bold shrink-0 select-none",
                          att.badgeClass
                        )}
                        title={
                          checkInText
                            ? `${att.label} · Checked in ${checkInText} IST`
                            : `${att.label} · No check-in today`
                        }
                      >
                        {att.code}
                      </span>
                      <div className="min-w-0">
                        <div className="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
                          {tc.telecallerName}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate">
                          {tc.callsDialed > 0
                            ? `${att.label} · Last call ${formatRelativeTime(tc.lastCallAt)}`
                            : checkInText
                            ? `${att.label} (${checkInText}) · 0 calls`
                            : `${att.label} · 0 calls`}
                        </div>
                      </div>
                    </div>
                  </TableCell>

                  {viewMode === "funnel" ? (
                    <>
                      <TableCell className="text-right py-2.5">
                        <div className="font-bold text-sm text-slate-900 dark:text-slate-100 tabular-nums">
                          {tc.callsDialed > 0 ? tc.callsDialed.toLocaleString() : "-"}
                        </div>
                        {tc.callsDialed > 0 && (
                          <div className="text-[11px] text-blue-600 tabular-nums">
                            {tc.connectedCalls} ({tc.connectRate.toFixed(0)}%)
                          </div>
                        )}
                      </TableCell>

                      <TableCell className="text-right text-xs font-medium text-indigo-700 dark:text-indigo-300 tabular-nums py-2.5">
                        {tc.talkTimeSeconds > 0 ? formatTalkDuration(tc.talkTimeSeconds) : "-"}
                      </TableCell>

                      <TableCell className="text-right font-semibold text-sm text-slate-800 dark:text-slate-200 tabular-nums py-2.5">
                        {tc.totalLeads > 0 ? tc.totalLeads.toLocaleString() : "-"}
                      </TableCell>

                      <TableCell className="text-right py-2.5">
                        {(() => {
                          const untouchedVal =
                            mode === "activity"
                              ? tc.untouchedBacklog
                              : tc.funnelStats["Untouched"] || 0;
                          return (
                            <DrillDownSheet
                              agentId={tc.telecallerId}
                              agentName={tc.telecallerName}
                              title={
                                mode === "activity"
                                  ? "Live Untouched Queue"
                                  : "Untouched Leads (Uploaded in Period)"
                              }
                              statuses={["new"]}
                              count={untouchedVal}
                              fromISO={dateWindow.fromISO}
                              toISO={dateWindow.toISO}
                              mode={mode === "activity" ? "queue" : "created"}
                              reassignAgents={reassignAgents}
                              triggerClassName={cn(
                                "text-sm px-1.5 py-0.5 rounded",
                                untouchedVal >= 50
                                  ? "bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                                  : "text-slate-700 dark:text-slate-300"
                              )}
                            />
                          );
                        })()}
                      </TableCell>

                      <TableCell className="text-right py-2.5">
                        <DrillDownSheet
                          agentId={tc.telecallerId}
                          agentName={tc.telecallerName}
                          title="Retry Queue (NR & Follow Up)"
                          statuses={retryStatuses}
                          count={retryCount}
                          fromISO={dateWindow.fromISO}
                          toISO={dateWindow.toISO}
                          mode={mode}
                          reassignAgents={reassignAgents}
                          allowResetToNew
                          triggerClassName="text-sm text-slate-700 dark:text-slate-300"
                        />
                      </TableCell>

                      <TableCell className="text-right py-2.5 bg-sky-50/30 dark:bg-sky-950/10">
                        <DrillDownSheet
                          agentId={tc.telecallerId}
                          agentName={tc.telecallerName}
                          title="Active Pipeline"
                          statuses={pipelineStatuses}
                          count={pipelineCount}
                          fromISO={dateWindow.fromISO}
                          toISO={dateWindow.toISO}
                          mode={mode}
                          reassignAgents={reassignAgents}
                          triggerClassName="text-sm text-sky-700 dark:text-sky-400"
                        />
                      </TableCell>

                      <TableCell className="text-right py-2.5 bg-emerald-50/40 dark:bg-emerald-950/15">
                        <div className="flex flex-col items-end">
                          <DrillDownSheet
                            agentId={tc.telecallerId}
                            agentName={tc.telecallerName}
                            title="Logins & Won"
                            statuses={wonStatuses}
                            count={tc.wonCount}
                            fromISO={dateWindow.fromISO}
                            toISO={dateWindow.toISO}
                            mode={mode}
                            reassignAgents={reassignAgents}
                            triggerClassName="text-sm text-emerald-700 dark:text-emerald-400"
                          />
                          {tc.loginCount > 0 && tc.disbursedCount > 0 && (
                            <span className="text-[10px] text-emerald-600">
                              {tc.loginCount}L · {tc.disbursedCount}D
                            </span>
                          )}
                        </div>
                      </TableCell>

                      <TableCell className="text-right py-2.5">
                        <DrillDownSheet
                          agentId={tc.telecallerId}
                          agentName={tc.telecallerName}
                          title="Closed Lost (Not Interested / Not Eligible)"
                          statuses={lostStatuses}
                          count={lostCount}
                          fromISO={dateWindow.fromISO}
                          toISO={dateWindow.toISO}
                          mode={mode}
                          reassignAgents={reassignAgents}
                          triggerClassName="text-sm text-rose-500"
                        />
                      </TableCell>

                      <TableCell className="text-right font-bold text-sm text-emerald-600 tabular-nums py-2.5">
                        {tc.conversionRate > 0 ? `${tc.conversionRate.toFixed(1)}%` : "0.0%"}
                      </TableCell>

                      <TableCell className="text-right pr-3 py-2.5">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7 text-slate-400 hover:text-slate-700"
                              disabled={isPending}
                            >
                              <MoreHorizontal className="h-4 w-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-56">
                            <DropdownMenuLabel className="text-xs">
                              Queue Actions ({tc.telecallerName})
                            </DropdownMenuLabel>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              disabled={tc.untouchedBacklog === 0 || isPending}
                              onClick={() =>
                                handleQuickReclaim(
                                  tc.telecallerId,
                                  tc.telecallerName,
                                  ["new"],
                                  "untouched",
                                  false
                                )
                              }
                            >
                              <RefreshCw className="h-3.5 w-3.5 mr-2" />
                              Redistribute Untouched ({tc.untouchedBacklog})
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={tc.nrBacklog === 0 || isPending}
                              onClick={() =>
                                handleQuickReclaim(
                                  tc.telecallerId,
                                  tc.telecallerName,
                                  ["nr"],
                                  "NR",
                                  true
                                )
                              }
                            >
                              <RefreshCw className="h-3.5 w-3.5 mr-2" />
                              Recycle NR to Active Team ({tc.nrBacklog})
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </>
                  ) : (
                    <>
                      <TableCell className="text-right font-semibold tabular-nums">
                        {tc.callsDialed > 0 ? `${tc.callsDialed} (${tc.connectRate.toFixed(0)}%)` : "-"}
                      </TableCell>
                      <TableCell className="text-right font-bold tabular-nums">
                        {tc.totalLeads.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-right font-bold text-emerald-600 tabular-nums">
                        {tc.conversionRate.toFixed(1)}%
                      </TableCell>
                      {statuses.map((st) => {
                        if (!visibleStatuses.has(st.value)) return null;
                        const count = tc.statusCounts[st.value] || 0;
                        return (
                          <TableCell
                            key={st.value}
                            className="text-right p-2 tabular-nums"
                            style={{ backgroundColor: getCellColor(count, maxCellValue) }}
                          >
                            <DrillDownSheet
                              agentId={tc.telecallerId}
                              agentName={tc.telecallerName}
                              title={st.label}
                              statuses={[st.value]}
                              count={count}
                              fromISO={dateWindow.fromISO}
                              toISO={dateWindow.toISO}
                              mode={mode}
                              reassignAgents={reassignAgents}
                            />
                          </TableCell>
                        );
                      })}
                    </>
                  )}
                </TableRow>
              );
            })}

            {sortedData.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={viewMode === "funnel" ? 11 : statuses.length + 4}
                  className="h-32 text-center text-slate-400 text-sm"
                >
                  {searchTerm
                    ? `No agents matching "${searchTerm}".`
                    : onlyBacklogAlert
                    ? "No agents currently have 50+ untouched leads."
                    : "No team activity recorded for this window."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>

          <TableFooter className="bg-slate-900 dark:bg-slate-900 text-white hover:bg-slate-900 font-semibold text-xs">
            <TableRow>
              <TableCell className="pl-4 sticky left-0 bg-slate-900 z-10 border-r border-slate-800">
                Team Total ({sortedData.length})
              </TableCell>

              {viewMode === "funnel" ? (
                <>
                  <TableCell className="text-right tabular-nums">
                    {grandTotals.callsDialed.toLocaleString()} ({grandConnectPct}%)
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatTalkDuration(grandTotals.talkTimeSeconds)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {grandTotals.total.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-amber-300 tabular-nums">
                    {(mode === "activity"
                      ? grandTotals.untouchedBacklog
                      : grandTotals.statusCounts["new"] || 0
                    ).toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {grandRetry.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-sky-300 tabular-nums">
                    {grandPipeline.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-emerald-300 tabular-nums">
                    {grandTotals.wonCount.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-rose-300 tabular-nums">
                    {grandLost.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-emerald-300 tabular-nums">
                    {grandConvPct}%
                  </TableCell>
                  <TableCell />
                </>
              ) : (
                <>
                  <TableCell className="text-right tabular-nums">
                    {grandTotals.callsDialed.toLocaleString()} ({grandConnectPct}%)
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {grandTotals.total.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-emerald-300 tabular-nums">
                    {grandConvPct}%
                  </TableCell>
                  {statuses.map((st) => {
                    if (!visibleStatuses.has(st.value)) return null;
                    const total = grandTotals.statusCounts[st.value] || 0;
                    return (
                      <TableCell key={st.value} className="text-right tabular-nums">
                        {total.toLocaleString()}
                      </TableCell>
                    );
                  })}
                </>
              )}
            </TableRow>
          </TableFooter>
        </Table>
      </div>
    </div>
  );
}
