"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ShareReportButton } from "@/components/admin/share-report-button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Download, Calendar, Activity, FolderPlus, Sparkles, Loader2, CheckCircle2, Info } from "lucide-react";
import { toast } from "sonner";
import {
  AgentPerformanceRow,
  buildTeamPerformanceCsv,
  DatePreset,
  PerformanceMode,
  ReassignAgentOption,
  StatusMetadataItem,
  TeamPerformanceDateWindow,
} from "@/lib/team-performance";
import { distributeUnassignedPoolAction } from "@/app/actions/team-performance";
import { cn } from "@/lib/utils";

interface TeamPerformanceControlsProps {
  dateWindow: TeamPerformanceDateWindow;
  mode: PerformanceMode;
  data: AgentPerformanceRow[];
  statuses: StatusMetadataItem[];
  unassignedPoolCount: number;
  reassignAgents: ReassignAgentOption[];
}

export function TeamPerformanceControls({
  dateWindow,
  mode,
  data,
  statuses,
  unassignedPoolCount,
  reassignAgents,
}: TeamPerformanceControlsProps) {
  const router = useRouter();
  const [customFrom, setCustomFrom] = useState(dateWindow.fromDate);
  const [customTo, setCustomTo] = useState(dateWindow.toDate);
  const [poolDialogOpen, setPoolDialogOpen] = useState(false);
  const [batchSize, setBatchSize] = useState("100");
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [isPending, startTransition] = useTransition();

  const buildUrl = (opts: { preset?: DatePreset; from?: string; to?: string; mode?: PerformanceMode }) => {
    const sp = new URLSearchParams();
    const targetMode = opts.mode || mode;
    sp.set("mode", targetMode);

    if (opts.preset && opts.preset !== "custom") {
      sp.set("preset", opts.preset);
    } else if (opts.from || opts.to) {
      sp.set("preset", "custom");
      if (opts.from) sp.set("from", opts.from);
      if (opts.to) sp.set("to", opts.to);
    } else if (dateWindow.preset === "custom") {
      sp.set("preset", "custom");
      sp.set("from", dateWindow.fromDate);
      sp.set("to", dateWindow.toDate);
    } else {
      sp.set("preset", dateWindow.preset);
    }
    return `/admin/calls?${sp.toString()}`;
  };

  const handleApplyCustomDates = () => {
    if (!customFrom || !customTo) {
      toast.error("Select both start and end dates.");
      return;
    }
    router.push(buildUrl({ preset: "custom", from: customFrom, to: customTo }));
  };

  const handleExportCsv = () => {
    const csv = buildTeamPerformanceCsv(data, statuses);
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `team_performance_${mode}_${dateWindow.fromDate}_to_${dateWindow.toDate}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast.success("Exported CSV report.");
  };

  const togglePoolAgent = (id: string) => {
    setSelectedAgentIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleDistributePool = () => {
    const countNum = Math.min(Math.max(parseInt(batchSize, 10) || 100, 1), 500);
    startTransition(async () => {
      const res = await distributeUnassignedPoolAction({
        count: countNum,
        targetAgentIds: selectedAgentIds.length > 0 ? selectedAgentIds : undefined,
      });
      if (!res.success) {
        toast.error(res.error || "Failed to distribute leads");
        return;
      }
      toast.success(res.message);
      setPoolDialogOpen(false);
      router.refresh();
    });
  };

  const presetItems: Array<{ key: DatePreset; label: string }> = [
    { key: "today", label: "Today" },
    { key: "yesterday", label: "Yesterday" },
    { key: "last_7_days", label: "7 Days" },
    { key: "this_month", label: "This Month" },
    { key: "all_time", label: "All Time" },
  ];

  return (
    <div className="space-y-3">
      {/* Primary Toolbar */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        {/* Title + Info */}
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl md:text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
              Team Performance
            </h1>
            <Badge variant="outline" className="bg-white dark:bg-slate-900 font-medium text-xs">
              {dateWindow.label}
            </Badge>
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="ghost" size="icon" className="h-7 w-7 rounded-full text-slate-500" title="View Metric & Status Definitions">
                  <Info className="h-4 w-4" />
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-lg">
                <DialogHeader>
                  <DialogTitle>Statuses &amp; Metric Guide</DialogTitle>
                  <DialogDescription>
                    Mapped dynamically from your workspace settings. All windows use IST (+05:30).
                  </DialogDescription>
                </DialogHeader>
                <div className="grid grid-cols-2 gap-2 mt-2 max-h-[340px] overflow-y-auto pr-1">
                  {statuses.map((st) => (
                    <div key={st.value} className="flex flex-col p-2.5 border rounded-md bg-slate-50 dark:bg-slate-900">
                      <span className="font-semibold text-sm text-slate-800 dark:text-slate-100">{st.label}</span>
                      <span className="text-[11px] text-slate-500">{st.funnelGroup}</span>
                    </div>
                  ))}
                </div>
              </DialogContent>
            </Dialog>
          </div>
          <p className="text-xs md:text-sm text-slate-500">
            Showing{" "}
            <span className="font-semibold text-slate-700 dark:text-slate-300">
              {mode === "activity" ? "calls dialed & leads worked" : "leads uploaded/created"}
            </span>{" "}
            from <span className="font-mono text-slate-700 dark:text-slate-300">{dateWindow.fromDate}</span> to{" "}
            <span className="font-mono text-slate-700 dark:text-slate-300">{dateWindow.toDate}</span> (IST)
          </p>
        </div>

        {/* Date Presets, Mode Switcher, Export & Share */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Mode Toggle */}
          <div className="inline-flex items-center rounded-lg border bg-white dark:bg-slate-900 p-0.5 shadow-xs">
            <Link
              href={buildUrl({ mode: "activity" })}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                mode === "activity"
                  ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400"
              )}
            >
              <Activity className="h-3.5 w-3.5" />
              Work Done
            </Link>
            <Link
              href={buildUrl({ mode: "created" })}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                mode === "created"
                  ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                  : "text-slate-600 hover:text-slate-900 dark:text-slate-400"
              )}
            >
              <FolderPlus className="h-3.5 w-3.5" />
              Leads Uploaded
            </Link>
          </div>

          {/* Preset Pills */}
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border bg-white dark:bg-slate-900 p-0.5 shadow-xs">
            {presetItems.map((item) => {
              const isActive = dateWindow.preset === item.key;
              return (
                <Link
                  key={item.key}
                  href={buildUrl({ preset: item.key })}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                    isActive
                      ? "bg-blue-600 text-white shadow-xs"
                      : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </div>

          {/* Custom Date Range */}
          <div className="flex items-center gap-1 bg-white dark:bg-slate-900 border rounded-lg px-2 py-1">
            <Calendar className="h-3.5 w-3.5 text-slate-400 shrink-0" />
            <Input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="h-7 w-[124px] border-0 p-0 text-xs focus-visible:ring-0"
              aria-label="From date"
            />
            <span className="text-xs text-slate-400">–</span>
            <Input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="h-7 w-[124px] border-0 p-0 text-xs focus-visible:ring-0"
              aria-label="To date"
            />
            <Button size="sm" variant="secondary" className="h-7 px-2 text-xs" onClick={handleApplyCustomDates}>
              Apply
            </Button>
          </div>

          <Button variant="outline" size="sm" onClick={handleExportCsv} className="gap-1.5 bg-white dark:bg-slate-900">
            <Download className="h-3.5 w-3.5" />
            Export CSV
          </Button>
          <ShareReportButton targetId="report-container" />
        </div>
      </div>

      {/* Actionable Unassigned Lead Pool Banner */}
      {unassignedPoolCount > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 dark:border-amber-900/50 dark:bg-amber-950/20 px-4 py-2.5">
          <div className="flex items-center gap-2.5 text-sm text-amber-900 dark:text-amber-200">
            <Sparkles className="h-4 w-4 text-amber-600 shrink-0" />
            <span>
              <strong className="font-semibold">{unassignedPoolCount.toLocaleString()} unassigned leads</strong> are waiting in the pool with no owner.
            </span>
          </div>
          <Dialog open={poolDialogOpen} onOpenChange={setPoolDialogOpen}>
            <DialogTrigger asChild>
              <Button size="sm" variant="default" className="bg-amber-600 hover:bg-amber-700 text-white shrink-0 h-8 text-xs">
                Auto-Distribute Pool
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>Distribute Unassigned Lead Pool</DialogTitle>
                <DialogDescription>
                  Evenly assign unassigned leads ({unassignedPoolCount.toLocaleString()} available) across your active agents.
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-4 py-2">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Number of leads to distribute now (max 500 per batch)
                  </label>
                  <Input
                    type="number"
                    min={1}
                    max={Math.min(unassignedPoolCount, 500)}
                    value={batchSize}
                    onChange={(e) => setBatchSize(e.target.value)}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Target Agents (optional — blank = all online/active telecallers)
                    </label>
                    {selectedAgentIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedAgentIds([])}
                        className="text-[11px] text-blue-600 hover:underline"
                      >
                        Clear ({selectedAgentIds.length})
                      </button>
                    )}
                  </div>
                  <div className="max-h-48 overflow-y-auto border rounded-md p-2 space-y-1 bg-slate-50 dark:bg-slate-900">
                    {reassignAgents.map((agent) => {
                      const checked = selectedAgentIds.includes(agent.id);
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          onClick={() => togglePoolAgent(agent.id)}
                          className={cn(
                            "w-full flex items-center justify-between px-2.5 py-1.5 rounded text-xs transition-colors text-left",
                            checked
                              ? "bg-blue-50 text-blue-900 border border-blue-200 dark:bg-blue-950/40 dark:text-blue-100"
                              : "hover:bg-white dark:hover:bg-slate-800"
                          )}
                        >
                          <span className="flex items-center gap-2 font-medium">
                            <span
                              className={cn(
                                "inline-flex items-center justify-center h-4 w-4 rounded-full text-[9px] font-bold shrink-0",
                                agent.attendanceStatus === "present" || agent.attendanceStatus === "half_day"
                                  ? "bg-emerald-100 text-emerald-700"
                                  : agent.attendanceStatus === "on_leave"
                                  ? "bg-amber-100 text-amber-700"
                                  : "bg-rose-100 text-rose-700"
                              )}
                            >
                              {agent.attendanceStatus === "present"
                                ? "P"
                                : agent.attendanceStatus === "half_day"
                                ? "H"
                                : agent.attendanceStatus === "on_leave"
                                ? "L"
                                : agent.attendanceStatus === "checked_out"
                                ? "O"
                                : "A"}
                            </span>
                            {agent.full_name}
                          </span>
                          <span className="text-[11px] text-slate-500 flex items-center gap-1.5">
                            {agent.untouchedBacklog} untouched
                            {checked && <CheckCircle2 className="h-3.5 w-3.5 text-blue-600" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <DialogFooter>
                <Button variant="outline" onClick={() => setPoolDialogOpen(false)} disabled={isPending}>
                  Cancel
                </Button>
                <Button onClick={handleDistributePool} disabled={isPending}>
                  {isPending && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
                  Distribute Leads
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      )}
    </div>
  );
}
