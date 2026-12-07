"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Loader2,
  ExternalLink,
  ArrowRightLeft,
  Sparkles,
  Phone,
} from "lucide-react";
import { toast } from "sonner";
import {
  DrillDownLeadItem,
  fetchDrillDownLeadsAction,
  reassignLeadsAction,
} from "@/app/actions/team-performance";
import { formatRelativeTime, ReassignAgentOption } from "@/lib/team-performance";
import { cn } from "@/lib/utils";

interface DrillDownProps {
  agentId: string;
  agentName: string;
  title: string;
  statuses: string[];
  count: number;
  fromISO: string;
  toISO: string;
  mode: "activity" | "created" | "queue";
  reassignAgents: ReassignAgentOption[];
  triggerClassName?: string;
  allowResetToNew?: boolean;
}

export function DrillDownSheet({
  agentId,
  agentName,
  title,
  statuses,
  count,
  fromISO,
  toISO,
  mode,
  reassignAgents,
  triggerClassName,
  allowResetToNew = false,
}: DrillDownProps) {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);
  const [leads, setLeads] = useState<DrillDownLeadItem[]>([]);
  const [totalCount, setTotalCount] = useState(count);
  const [loading, setLoading] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [targetAgentId, setTargetAgentId] = useState<string>("auto");
  const [resetToNew, setResetToNew] = useState<boolean>(allowResetToNew);
  const [isPending, startTransition] = useTransition();

  const statusesKey = statuses.join("|");

  useEffect(() => {
    if (!isOpen || count === 0) return;

    let cancelled = false;
    setLoading(true);
    setSelectedIds(new Set());

    fetchDrillDownLeadsAction({
      agentId,
      statuses,
      fromISO,
      toISO,
      mode,
      limit: 100,
    }).then((res) => {
      if (cancelled) return;
      if (res.error) {
        toast.error(res.error);
      }
      setLeads(res.leads);
      setTotalCount(res.totalCount);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [isOpen, agentId, statusesKey, fromISO, toISO, mode, count]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === leads.length && leads.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(leads.map((l) => l.id)));
    }
  };

  const handleReassign = () => {
    if (selectedIds.size === 0) {
      toast.error("Select at least one lead first.");
      return;
    }

    startTransition(async () => {
      const res = await reassignLeadsAction({
        leadIds: Array.from(selectedIds),
        sourceAgentId: agentId,
        targetAgentId: targetAgentId === "auto" ? null : targetAgentId,
        distributeAuto: targetAgentId === "auto",
        resetStatusToNew: resetToNew,
      });

      if (!res.success) {
        toast.error(res.error || "Reassignment failed");
        return;
      }

      toast.success(res.message);
      setLeads((prev) => prev.filter((l) => !selectedIds.has(l.id)));
      setTotalCount((prev) => Math.max(0, prev - res.movedCount));
      setSelectedIds(new Set());
      router.refresh();
    });
  };

  const availableTargets = reassignAgents.filter((a) => a.id !== agentId);

  return (
    <Sheet open={isOpen} onOpenChange={setIsOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          disabled={count === 0}
          className={cn(
            "tabular-nums transition-colors",
            count > 0
              ? "cursor-pointer hover:underline decoration-dotted underline-offset-4 font-semibold"
              : "cursor-default text-slate-400 font-normal",
            triggerClassName
          )}
        >
          {count > 0 ? count.toLocaleString() : "-"}
        </button>
      </SheetTrigger>

      <SheetContent className="w-[420px] sm:w-[560px] flex flex-col h-full p-0">
        <SheetHeader className="p-5 pb-3 border-b bg-slate-50/80 dark:bg-slate-900">
          <SheetTitle className="flex flex-col gap-1.5 text-left">
            <span className="text-lg font-bold">{agentName}</span>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="bg-white dark:bg-slate-800">
                {title}
              </Badge>
              <span className="text-xs font-normal text-slate-500">
                {mode === "queue"
                  ? `${totalCount.toLocaleString()} live leads in queue`
                  : `${totalCount.toLocaleString()} matching leads in period`}
              </span>
            </div>
          </SheetTitle>

          {/* 1-Click Bulk Reassign Bar */}
          {leads.length > 0 && availableTargets.length > 0 && (
            <div className="mt-3 pt-3 border-t space-y-2">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  className="text-xs font-medium text-blue-600 hover:underline"
                >
                  {selectedIds.size === leads.length ? "Unselect all" : `Select all shown (${leads.length})`}
                </button>
                {selectedIds.size > 0 && (
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    {selectedIds.size} selected
                  </span>
                )}
              </div>

              {selectedIds.size > 0 && (
                <div className="flex flex-col gap-2 p-2.5 rounded-lg bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900">
                  <div className="flex items-center gap-2">
                    <Select value={targetAgentId} onValueChange={setTargetAgentId}>
                      <SelectTrigger className="h-8 text-xs bg-white dark:bg-slate-900 flex-1">
                        <SelectValue placeholder="Choose destination agent" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">
                          Auto-Distribute Across Active Team
                        </SelectItem>
                        {availableTargets.map((t) => (
                          <SelectItem key={t.id} value={t.id}>
                            {t.full_name} ({t.untouchedBacklog} untouched)
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      size="sm"
                      className="h-8 text-xs gap-1.5 shrink-0"
                      onClick={handleReassign}
                      disabled={isPending}
                    >
                      {isPending ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : targetAgentId === "auto" ? (
                        <Sparkles className="h-3.5 w-3.5" />
                      ) : (
                        <ArrowRightLeft className="h-3.5 w-3.5" />
                      )}
                      Reassign
                    </Button>
                  </div>
                  {allowResetToNew && (
                    <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer">
                      <Checkbox
                        checked={resetToNew}
                        onCheckedChange={(c) => setResetToNew(Boolean(c))}
                      />
                      Reset lead status to New (Untouched) for fresh calling
                    </label>
                  )}
                </div>
              )}
            </div>
          )}
        </SheetHeader>

        <div className="flex-1 overflow-y-auto p-5 space-y-2.5">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2 text-slate-400">
              <Loader2 className="h-6 w-6 animate-spin" />
              <span className="text-xs">Loading leads...</span>
            </div>
          ) : (
            <>
              {leads.map((lead) => {
                const isSelected = selectedIds.has(lead.id);
                const amount = lead.disbursed_amount || lead.loan_amount || 0;
                return (
                  <div
                    key={lead.id}
                    className={cn(
                      "p-3 border rounded-lg transition-colors flex justify-between items-start gap-3 group",
                      isSelected
                        ? "bg-blue-50/70 border-blue-300 dark:bg-blue-950/30 dark:border-blue-800"
                        : "bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/60"
                    )}
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <Checkbox
                        checked={isSelected}
                        onCheckedChange={() => toggleSelect(lead.id)}
                        className="mt-1"
                        aria-label={`Select ${lead.name || "lead"}`}
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="font-semibold text-sm text-slate-900 dark:text-slate-100 truncate">
                            {lead.name || "Unnamed Lead"}
                          </p>
                          <Badge variant="secondary" className="text-[10px] h-5 px-1.5">
                            {lead.status.replace(/_/g, " ")}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-2 text-xs text-slate-500 mt-1 flex-wrap">
                          {lead.phone && (
                            <span className="inline-flex items-center gap-1 font-mono">
                              <Phone className="h-3 w-3" />
                              {lead.phone}
                            </span>
                          )}
                          {lead.application_number && (
                            <span className="font-mono">• #{lead.application_number}</span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400 mt-1">
                          Created {formatRelativeTime(lead.created_at)}
                          {lead.last_call_at ? ` · Last call ${formatRelativeTime(lead.last_call_at)}` : ""}
                        </p>
                        {amount > 0 && (
                          <p className="text-xs font-bold text-emerald-600 mt-1">
                            ₹{Number(amount).toLocaleString("en-IN")}
                          </p>
                        )}
                      </div>
                    </div>

                    <Link
                      href={`/admin/leads/${lead.id}`}
                      target="_blank"
                      className="p-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                      title="Open Lead Profile"
                    >
                      <ExternalLink className="h-4 w-4 text-slate-400 group-hover:text-blue-600" />
                    </Link>
                  </div>
                );
              })}

              {leads.length === 0 && (
                <p className="text-center text-slate-400 py-8 text-sm">
                  No matching leads found.
                </p>
              )}

              {totalCount > leads.length && (
                <p className="text-center text-xs text-slate-400 pt-2">
                  Showing first {leads.length} of {totalCount.toLocaleString()} leads.
                </p>
              )}
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
