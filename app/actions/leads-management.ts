"use server";

import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { buildProtectedStatusSet, cleanPhoneNumber } from "@/lib/lead-import";

const ALLOWED_ROLES = new Set(["super_admin", "tenant_admin", "team_leader", "admin", "owner"]);

function getAdminServiceClient() {
  return createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  );
}

async function getAuthenticatedLeadsAdmin() {
  const supabase = await createServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    throw new Error("Unauthorized");
  }

  const { data: profile, error: profErr } = await supabase
    .from("users")
    .select("id, full_name, role, tenant_id")
    .eq("id", user.id)
    .single();

  if (profErr || !profile?.tenant_id) {
    throw new Error("Workspace tenant not found.");
  }

  if (!profile.role || !ALLOWED_ROLES.has(profile.role)) {
    throw new Error("Forbidden: Admin or team leader role required.");
  }

  return profile as { id: string; full_name: string | null; role: string; tenant_id: string };
}

export interface DuplicateLeadItem {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  status: string;
  created_at: string;
  assigned_to: string | null;
  agentName: string;
  protected: boolean;
}

export interface DuplicateGroup {
  type: "phone";
  value: string;
  leads: DuplicateLeadItem[];
}

export async function scanTenantDuplicatesAction(): Promise<{
  groups: DuplicateGroup[];
  totalGroups: number;
  totalExtraRows: number;
  scannedLeads: number;
  error?: string;
}> {
  try {
    const admin = await getAuthenticatedLeadsAdmin();
    const sb = getAdminServiceClient();

    const [{ data: org }, { data: users }] = await Promise.all([
      sb
        .from("organizations")
        .select("enabled_statuses, workflow_triggers")
        .eq("id", admin.tenant_id)
        .single(),
      sb.from("users").select("id, full_name").eq("tenant_id", admin.tenant_id),
    ]);

    const protectedSet = buildProtectedStatusSet(org?.enabled_statuses, org?.workflow_triggers);
    const userMap = new Map<string, string>();
    (users || []).forEach((u: any) => userMap.set(u.id, u.full_name || "Agent"));

    const allRows: any[] = [];
    const PAGE = 1000;
    const MAX_PAGES = 30; // up to 30k leads cleanly

    for (let page = 0; page < MAX_PAGES; page++) {
      const from = page * PAGE;
      const to = from + PAGE - 1;
      const { data, error } = await sb
        .from("leads")
        .select("id, name, phone, email, status, created_at, assigned_to")
        .eq("tenant_id", admin.tenant_id)
        .is("deleted_at", null)
        .not("phone", "is", null)
        .order("created_at", { ascending: false })
        .range(from, to);

      if (error) throw error;
      if (!data || data.length === 0) break;
      allRows.push(...data);
      if (data.length < PAGE) break;
    }

    const phoneGroups = new Map<string, DuplicateLeadItem[]>();

    for (const row of allRows) {
      const clean = cleanPhoneNumber(row.phone);
      if (!clean || clean.length < 7) continue;

      if (!phoneGroups.has(clean)) phoneGroups.set(clean, []);
      phoneGroups.get(clean)!.push({
        id: row.id,
        name: row.name || "Unnamed",
        phone: row.phone,
        email: row.email || null,
        status: row.status || "new",
        created_at: row.created_at,
        assigned_to: row.assigned_to || null,
        agentName: row.assigned_to ? userMap.get(row.assigned_to) || "Agent" : "Unassigned",
        protected: protectedSet.has(row.status),
      });
    }

    const dupGroups: DuplicateGroup[] = [];
    let totalExtraRows = 0;

    phoneGroups.forEach((items, phone) => {
      if (items.length > 1) {
        totalExtraRows += items.length - 1;
        // Sort newest / protected first so index 0 is kept
        items.sort((a, b) => {
          if (a.protected !== b.protected) return a.protected ? -1 : 1;
          return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        });
        dupGroups.push({ type: "phone", value: phone, leads: items });
      }
    });

    dupGroups.sort((a, b) => b.leads.length - a.leads.length);

    return {
      groups: dupGroups.slice(0, 60),
      totalGroups: dupGroups.length,
      totalExtraRows,
      scannedLeads: allRows.length,
    };
  } catch (err: any) {
    console.error("scanTenantDuplicatesAction error:", err);
    return {
      groups: [],
      totalGroups: 0,
      totalExtraRows: 0,
      scannedLeads: 0,
      error: err?.message || "Failed to scan duplicates",
    };
  }
}

export async function softDeleteLeadsAction(
  leadIds: string[]
): Promise<{ success: boolean; deletedCount: number; error?: string }> {
  try {
    const admin = await getAuthenticatedLeadsAdmin();
    const sb = getAdminServiceClient();

    if (!leadIds || leadIds.length === 0) {
      return { success: false, deletedCount: 0, error: "No leads selected." };
    }

    const nowISO = new Date().toISOString();
    let deletedCount = 0;

    for (let i = 0; i < leadIds.length; i += 200) {
      const slice = leadIds.slice(i, i + 200);
      const { data, error } = await sb
        .from("leads")
        .update({ deleted_at: nowISO, updated_at: nowISO })
        .eq("tenant_id", admin.tenant_id)
        .is("deleted_at", null)
        .in("id", slice)
        .select("id");

      if (error) throw error;
      deletedCount += data?.length || 0;
    }

    revalidatePath("/admin/leads");
    revalidatePath("/admin/calls");
    return { success: true, deletedCount };
  } catch (err: any) {
    console.error("softDeleteLeadsAction error:", err);
    return { success: false, deletedCount: 0, error: err?.message || "Failed to delete leads" };
  }
}
