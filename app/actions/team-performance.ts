"use server";

import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { getISTDateString } from "@/lib/ist-date";

const ALLOWED_ROLES = new Set(["super_admin", "tenant_admin", "team_leader", "admin", "owner"]);

function getAdminServiceClient() {
  return createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  );
}

async function getAuthenticatedAdminContext() {
  const supabase = await createServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    throw new Error("Unauthorized");
  }

  const { data: profile, error: profileError } = await supabase
    .from("users")
    .select("id, full_name, role, tenant_id")
    .eq("id", user.id)
    .single();

  if (profileError || !profile?.tenant_id) {
    throw new Error("Workspace tenant not found.");
  }

  if (!profile.role || !ALLOWED_ROLES.has(profile.role)) {
    throw new Error("Forbidden: Admin or team leader access required.");
  }

  return profile as { id: string; full_name: string | null; role: string; tenant_id: string };
}

export interface DrillDownLeadItem {
  id: string;
  name: string | null;
  phone: string | null;
  status: string;
  application_number: string | null;
  disbursed_amount: number | null;
  loan_amount: number | null;
  created_at: string;
  updated_at: string | null;
  last_call_at: string | null;
  last_contacted: string | null;
}

export async function fetchDrillDownLeadsAction(params: {
  agentId: string;
  statuses: string[];
  fromISO: string;
  toISO: string;
  mode: "activity" | "created" | "queue";
  limit?: number;
}): Promise<{ leads: DrillDownLeadItem[]; totalCount: number; error?: string }> {
  try {
    const admin = await getAuthenticatedAdminContext();
    const sb = getAdminServiceClient();
    const limit = Math.min(Math.max(params.limit || 100, 1), 250);

    if (!params.agentId || !params.statuses || params.statuses.length === 0) {
      return { leads: [], totalCount: 0 };
    }

    let query = sb
      .from("leads")
      .select(
        "id, name, phone, status, application_number, disbursed_amount, loan_amount, created_at, updated_at, last_call_at, last_contacted",
        { count: "exact" }
      )
      .eq("tenant_id", admin.tenant_id)
      .is("deleted_at", null)
      .eq("assigned_to", params.agentId)
      .in("status", params.statuses);

    if (params.mode === "created") {
      query = query
        .gte("created_at", params.fromISO)
        .lte("created_at", params.toISO)
        .order("created_at", { ascending: false });
    } else if (params.mode === "activity") {
      query = query
        .or(
          `and(last_call_at.gte.${params.fromISO},last_call_at.lte.${params.toISO}),and(last_contacted.gte.${params.fromISO},last_contacted.lte.${params.toISO}),and(updated_at.gte.${params.fromISO},updated_at.lte.${params.toISO},status.neq.new)`
        )
        .order("updated_at", { ascending: false });
    } else {
      // "queue" mode shows live actionable backlog (oldest first so stagnant leads surface on top)
      query = query.order("created_at", { ascending: true });
    }

    const { data, count, error } = await query.limit(limit);
    if (error) throw error;

    return {
      leads: (data || []) as DrillDownLeadItem[],
      totalCount: count ?? (data?.length || 0),
    };
  } catch (err: any) {
    console.error("fetchDrillDownLeadsAction error:", err);
    return { leads: [], totalCount: 0, error: err?.message || "Failed to load leads" };
  }
}

export async function reassignLeadsAction(params: {
  leadIds?: string[];
  sourceAgentId?: string;
  statuses?: string[];
  targetAgentId?: string | null;
  distributeAuto?: boolean;
  resetStatusToNew?: boolean;
  limitCount?: number;
}): Promise<{
  success: boolean;
  movedCount: number;
  message: string;
  error?: string;
}> {
  try {
    const admin = await getAuthenticatedAdminContext();
    const sb = getAdminServiceClient();

    // 1. Resolve target agent(s) inside same tenant
    let recipientAgents: Array<{ id: string; full_name: string | null }> = [];

    if (params.distributeAuto) {
      const todayIST = getISTDateString();
      const [{ data: candidates, error: candError }, { data: todayAtt }] = await Promise.all([
        sb
          .from("users")
          .select("id, full_name, is_on_shift, current_status, role")
          .eq("tenant_id", admin.tenant_id)
          .eq("is_active", true)
          .in("role", ["telecaller", "team_leader", "agent"]),
        sb
          .from("attendance")
          .select("user_id")
          .eq("tenant_id", admin.tenant_id)
          .eq("date", todayIST)
          .is("check_out", null),
      ]);

      if (candError) throw candError;
      const presentSet = new Set((todayAtt || []).map((a) => a.user_id));

      const filtered = (candidates || []).filter((u) => u.id !== params.sourceAgentId);
      const onShift = filtered.filter(
        (u) =>
          presentSet.has(u.id) ||
          u.is_on_shift ||
          ["active", "available", "online", "ready", "wrap_up", "busy", "in_call"].includes(
            (u.current_status || "").toLowerCase()
          )
      );

      recipientAgents = (onShift.length > 0 ? onShift : filtered).map((u) => ({
        id: u.id,
        full_name: u.full_name,
      }));
    } else if (params.targetAgentId) {
      const { data: targetUser, error: targetErr } = await sb
        .from("users")
        .select("id, full_name")
        .eq("tenant_id", admin.tenant_id)
        .eq("id", params.targetAgentId)
        .single();

      if (targetErr || !targetUser) {
        return { success: false, movedCount: 0, message: "", error: "Target agent not found in workspace." };
      }
      recipientAgents = [targetUser];
    }

    if (recipientAgents.length === 0) {
      return {
        success: false,
        movedCount: 0,
        message: "",
        error: "No active recipient agents available for reassignment.",
      };
    }

    // 2. Resolve exact leads to move
    let leadIdsToMove: string[] = [];

    if (params.leadIds && params.leadIds.length > 0) {
      const { data: verifiedLeads, error: verifyErr } = await sb
        .from("leads")
        .select("id")
        .eq("tenant_id", admin.tenant_id)
        .is("deleted_at", null)
        .in("id", params.leadIds);

      if (verifyErr) throw verifyErr;
      leadIdsToMove = (verifiedLeads || []).map((l) => l.id);
    } else if (params.sourceAgentId) {
      const statuses = params.statuses && params.statuses.length > 0 ? params.statuses : ["new"];
      const cap = Math.min(Math.max(params.limitCount || 200, 1), 500);
      const { data: queuedLeads, error: queueErr } = await sb
        .from("leads")
        .select("id")
        .eq("tenant_id", admin.tenant_id)
        .is("deleted_at", null)
        .eq("assigned_to", params.sourceAgentId)
        .in("status", statuses)
        .order("created_at", { ascending: true })
        .limit(cap);

      if (queueErr) throw queueErr;
      leadIdsToMove = (queuedLeads || []).map((l) => l.id);
    }

    if (leadIdsToMove.length === 0) {
      return { success: false, movedCount: 0, message: "", error: "No matching leads found to reassign." };
    }

    // 3. Bucket leads round-robin across recipientAgents
    const buckets = new Map<string, string[]>();
    recipientAgents.forEach((a) => buckets.set(a.id, []));

    leadIdsToMove.forEach((leadId, idx) => {
      const chosen = recipientAgents[idx % recipientAgents.length];
      buckets.get(chosen.id)!.push(leadId);
    });

    const nowISO = new Date().toISOString();
    const notificationsToInsert: any[] = [];

    for (const [targetId, ids] of buckets.entries()) {
      if (ids.length === 0) continue;

      const updatePayload: Record<string, any> = {
        assigned_to: targetId,
        assigned_by: admin.id,
        assigned_at: nowISO,
        updated_at: nowISO,
      };
      if (params.resetStatusToNew) {
        updatePayload.status = "new";
      }

      const { error: updErr } = await sb
        .from("leads")
        .update(updatePayload)
        .eq("tenant_id", admin.tenant_id)
        .in("id", ids);

      if (updErr) throw updErr;

      notificationsToInsert.push({
        tenant_id: admin.tenant_id,
        user_id: targetId,
        type: "bulk_assignment",
        title: "Leads Reassigned to You",
        message: `${admin.full_name || "Admin"} assigned ${ids.length} lead${ids.length === 1 ? "" : "s"} to your queue.`,
        read: false,
      });
    }

    if (notificationsToInsert.length > 0) {
      await sb.from("notifications").insert(notificationsToInsert);
    }

    revalidatePath("/admin/calls");
    revalidatePath("/admin/leads");

    const summaryText =
      recipientAgents.length === 1
        ? `Moved ${leadIdsToMove.length} lead(s) to ${recipientAgents[0].full_name || "agent"}.`
        : `Distributed ${leadIdsToMove.length} lead(s) across ${recipientAgents.length} active agents.`;

    return {
      success: true,
      movedCount: leadIdsToMove.length,
      message: summaryText,
    };
  } catch (err: any) {
    console.error("reassignLeadsAction error:", err);
    return {
      success: false,
      movedCount: 0,
      message: "",
      error: err?.message || "Failed to reassign leads",
    };
  }
}

export async function distributeUnassignedPoolAction(params?: {
  count?: number;
  targetAgentIds?: string[];
}): Promise<{ success: boolean; movedCount: number; message: string; error?: string }> {
  try {
    const admin = await getAuthenticatedAdminContext();
    const sb = getAdminServiceClient();
    const batchSize = Math.min(Math.max(params?.count || 100, 1), 500);

    let agentQuery = sb
      .from("users")
      .select("id, full_name, is_on_shift, current_status, role")
      .eq("tenant_id", admin.tenant_id)
      .eq("is_active", true)
      .in("role", ["telecaller", "team_leader", "agent"]);

    if (params?.targetAgentIds && params.targetAgentIds.length > 0) {
      agentQuery = agentQuery.in("id", params.targetAgentIds);
    }

    const todayIST = getISTDateString();
    const [{ data: candidates, error: candErr }, { data: todayAtt }] = await Promise.all([
      agentQuery,
      sb
        .from("attendance")
        .select("user_id")
        .eq("tenant_id", admin.tenant_id)
        .eq("date", todayIST)
        .is("check_out", null),
    ]);
    if (candErr) throw candErr;
    const presentSet = new Set((todayAtt || []).map((a) => a.user_id));

    const allEligible = candidates || [];
    const onlineOrShift = allEligible.filter(
      (u) =>
        presentSet.has(u.id) ||
        u.is_on_shift ||
        ["active", "available", "online", "ready", "wrap_up", "busy", "in_call"].includes(
          (u.current_status || "").toLowerCase()
        )
    );
    const recipients = params?.targetAgentIds?.length
      ? allEligible
      : onlineOrShift.length > 0
      ? onlineOrShift
      : allEligible;

    if (recipients.length === 0) {
      return {
        success: false,
        movedCount: 0,
        message: "",
        error: "No active telecallers found in this workspace.",
      };
    }

    const { data: poolLeads, error: poolErr } = await sb
      .from("leads")
      .select("id")
      .eq("tenant_id", admin.tenant_id)
      .is("deleted_at", null)
      .is("assigned_to", null)
      .order("created_at", { ascending: false })
      .limit(batchSize);

    if (poolErr) throw poolErr;

    const ids = (poolLeads || []).map((l) => l.id);
    if (ids.length === 0) {
      return {
        success: false,
        movedCount: 0,
        message: "",
        error: "No unassigned leads left in the pool.",
      };
    }

    const buckets = new Map<string, string[]>();
    recipients.forEach((r) => buckets.set(r.id, []));
    ids.forEach((id, idx) => {
      const target = recipients[idx % recipients.length];
      buckets.get(target.id)!.push(id);
    });

    const nowISO = new Date().toISOString();
    const notifications: any[] = [];

    for (const [agentId, leadIds] of buckets.entries()) {
      if (leadIds.length === 0) continue;
      const { error: updErr } = await sb
        .from("leads")
        .update({
          assigned_to: agentId,
          assigned_by: admin.id,
          assigned_at: nowISO,
          updated_at: nowISO,
        })
        .eq("tenant_id", admin.tenant_id)
        .is("assigned_to", null)
        .in("id", leadIds);

      if (updErr) throw updErr;

      notifications.push({
        tenant_id: admin.tenant_id,
        user_id: agentId,
        type: "bulk_assignment",
        title: "New Pool Leads Assigned",
        message: `${admin.full_name || "Admin"} distributed ${leadIds.length} unassigned lead${leadIds.length === 1 ? "" : "s"} to you.`,
        read: false,
      });
    }

    if (notifications.length > 0) {
      await sb.from("notifications").insert(notifications);
    }

    revalidatePath("/admin/calls");
    revalidatePath("/admin/leads");

    return {
      success: true,
      movedCount: ids.length,
      message: `Distributed ${ids.length} unassigned leads across ${recipients.length} agents.`,
    };
  } catch (err: any) {
    console.error("distributeUnassignedPoolAction error:", err);
    return {
      success: false,
      movedCount: 0,
      message: "",
      error: err?.message || "Failed to distribute unassigned leads",
    };
  }
}
