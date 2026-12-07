"use server";

import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";
import { getISTDateString } from "@/lib/ist-date";
import {
  buildPhoneVariants,
  buildProtectedStatusSet,
  cleanPhoneNumber,
  DuplicatePolicy,
  ImportTelecallerOption,
  parseNumericAmount,
  UploadLogRecord,
} from "@/lib/lead-import";

const ALLOWED_ROLES = new Set(["super_admin", "tenant_admin", "team_leader", "admin", "owner"]);

function getAdminServiceClient() {
  return createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  );
}

async function getAuthenticatedImportAdmin() {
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

export async function getImportContextAction(): Promise<{
  tenantId: string;
  currentUserId: string;
  telecallers: ImportTelecallerOption[];
  protectedStatuses: string[];
  recentLogs: UploadLogRecord[];
  error?: string;
}> {
  try {
    const admin = await getAuthenticatedImportAdmin();
    const sb = getAdminServiceClient();
    const todayIST = getISTDateString();

    const [{ data: org }, { data: users }, { data: todayAtt }, { data: todayLeaves }, { data: newBacklog }] =
      await Promise.all([
        sb
          .from("organizations")
          .select("enabled_statuses, workflow_triggers")
          .eq("id", admin.tenant_id)
          .single(),
        sb
          .from("users")
          .select("id, full_name, email, role, is_active, is_on_shift, current_status")
          .eq("tenant_id", admin.tenant_id),
        sb
          .from("attendance")
          .select("user_id, status, check_in, check_out")
          .eq("tenant_id", admin.tenant_id)
          .eq("date", todayIST),
        sb
          .from("leaves")
          .select("user_id")
          .eq("tenant_id", admin.tenant_id)
          .eq("status", "approved")
          .lte("start_date", todayIST)
          .gte("end_date", todayIST),
        sb
          .from("leads")
          .select("assigned_to")
          .eq("tenant_id", admin.tenant_id)
          .is("deleted_at", null)
          .eq("status", "new")
          .not("assigned_to", "is", null)
          .range(0, 9999),
      ]);

    const attMap = new Map<string, any>();
    (todayAtt || []).forEach((a) => attMap.set(a.user_id, a));
    const leaveSet = new Set((todayLeaves || []).map((l) => l.user_id));

    const queueCounts = new Map<string, number>();
    (newBacklog || []).forEach((l: any) => {
      if (l.assigned_to) {
        queueCounts.set(l.assigned_to, (queueCounts.get(l.assigned_to) || 0) + 1);
      }
    });

    const userNameMap = new Map<string, string>();
    const allTenantUserIds: string[] = [];
    (users || []).forEach((u: any) => {
      allTenantUserIds.push(u.id);
      userNameMap.set(u.id, u.full_name || u.email || "Team Member");
    });

    const telecallers: ImportTelecallerOption[] = (users || [])
      .filter((u: any) => u.is_active && u.role === "telecaller")
      .map((u: any) => {
        const att = attMap.get(u.id);
        let attendanceStatus: ImportTelecallerOption["attendanceStatus"] = "absent";
        if (att) {
          const st = (att.status || "").toLowerCase();
          if (st === "on_leave" || st === "leave") attendanceStatus = "on_leave";
          else if (att.check_out) attendanceStatus = "checked_out";
          else if (st === "half_day") attendanceStatus = "half_day";
          else if (att.check_in || ["present", "late", "wfh"].includes(st)) attendanceStatus = "present";
        } else if (leaveSet.has(u.id)) {
          attendanceStatus = "on_leave";
        }

        return {
          id: u.id,
          full_name: (u.full_name || "Unknown").trim(),
          email: u.email || "",
          attendanceStatus,
          untouchedBacklog: queueCounts.get(u.id) || 0,
        };
      })
      .sort((a, b) => a.full_name.localeCompare(b.full_name));

    let recentLogs: UploadLogRecord[] = [];
    if (allTenantUserIds.length > 0) {
      const { data: logs } = await sb
        .from("upload_logs")
        .select("id, created_at, user_id, file_name, total_records, success_count, failed_count, skipped_count")
        .in("user_id", allTenantUserIds)
        .order("created_at", { ascending: false })
        .limit(12);

      recentLogs = (logs || []).map((log: any) => ({
        id: log.id,
        created_at: log.created_at,
        user_id: log.user_id,
        uploader_name: userNameMap.get(log.user_id) || "Admin",
        file_name: log.file_name,
        total_records: Number(log.total_records || 0),
        success_count: Number(log.success_count || 0),
        failed_count: Number(log.failed_count || 0),
        skipped_count: Number(log.skipped_count || 0),
      }));
    }

    const protectedSet = buildProtectedStatusSet(org?.enabled_statuses, org?.workflow_triggers);

    return {
      tenantId: admin.tenant_id,
      currentUserId: admin.id,
      telecallers,
      protectedStatuses: Array.from(protectedSet),
      recentLogs,
    };
  } catch (err: any) {
    console.error("getImportContextAction error:", err);
    return {
      tenantId: "",
      currentUserId: "",
      telecallers: [],
      protectedStatuses: [],
      recentLogs: [],
      error: err?.message || "Failed to load import context",
    };
  }
}

export interface PreflightMatchInfo {
  id: string;
  name: string | null;
  status: string;
  assigned_to: string | null;
  agentName: string;
  protected: boolean;
}

export async function preflightDuplicateCheckAction(
  cleanedPhones: string[]
): Promise<{ matches: Record<string, PreflightMatchInfo>; error?: string }> {
  try {
    const admin = await getAuthenticatedImportAdmin();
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
    (users || []).forEach((u: any) => userMap.set(u.id, u.full_name || "Unassigned"));

    const uniqueClean = Array.from(new Set(cleanedPhones.filter(Boolean))).slice(0, 5000);
    const allVariants: string[] = [];
    uniqueClean.forEach((p) => {
      allVariants.push(...buildPhoneVariants(p));
    });

    const matches: Record<string, PreflightMatchInfo> = {};
    const CHUNK = 200;

    for (let i = 0; i < allVariants.length; i += CHUNK) {
      const slice = allVariants.slice(i, i + CHUNK);
      const { data, error } = await sb
        .from("leads")
        .select("id, phone, name, status, assigned_to")
        .eq("tenant_id", admin.tenant_id)
        .is("deleted_at", null)
        .in("phone", slice);

      if (error) throw error;

      (data || []).forEach((row: any) => {
        const clean = cleanPhoneNumber(row.phone);
        if (!clean) return;
        const existing = matches[clean];
        const isProtected = protectedSet.has(row.status);
        // Prefer storing protected match if multiple exist for same phone
        if (!existing || isProtected) {
          matches[clean] = {
            id: row.id,
            name: row.name,
            status: row.status || "new",
            assigned_to: row.assigned_to,
            agentName: row.assigned_to ? userMap.get(row.assigned_to) || "Agent" : "Unassigned",
            protected: isProtected,
          };
        }
      });
    }

    return { matches };
  } catch (err: any) {
    console.error("preflightDuplicateCheckAction error:", err);
    return { matches: {}, error: err?.message || "Duplicate pre-check failed" };
  }
}

export interface ImportRowInput {
  _rowNum: number;
  name?: string;
  phone?: string;
  alternative_mobile_number?: string;
  email?: string;
  loan_amount?: string | number | null;
  loan_type?: string;
  nth_salary?: string | number | null;
  occupation?: string;
  company?: string;
  designation?: string;
  bank_name?: string;
  pan_number?: string;
  address?: string;
  city?: string;
  state?: string;
  zip_code?: string;
  application_number?: string;
  DSA?: string;
  source?: string;
  notes?: string;
}

export interface SkippedRowSummary {
  rowNum: number;
  name: string;
  phone: string;
  reason: string;
  agent: string;
}

export interface FailedRowSummary {
  rowNum: number;
  name: string;
  phone: string;
  error: string;
}

function computePriority(row: ImportRowInput, loanNum: number | null): "high" | "medium" | "low" {
  const designation = String(row.designation || "").toLowerCase();
  const notes = String(row.notes || "").toLowerCase();

  const isHighAmount = loanNum !== null && loanNum >= 1500000;
  const isLowAmount = loanNum !== null && loanNum > 0 && loanNum < 300000;
  const isHighProfile =
    designation.includes("director") ||
    designation.includes("owner") ||
    designation.includes("founder") ||
    designation.includes("ceo") ||
    designation.includes("vp") ||
    designation.includes("president") ||
    designation.includes("partner") ||
    designation.includes("manager");
  const isHighIntent =
    notes.includes("urgent") ||
    notes.includes("interested") ||
    notes.includes("now") ||
    notes.includes("immediately");

  if (isHighAmount || isHighProfile || isHighIntent) return "high";
  if (isLowAmount) return "low";
  return "medium";
}

export async function processLeadImportBatchAction(params: {
  rows: ImportRowInput[];
  duplicatePolicy: DuplicatePolicy;
  globalSource: string;
  globalTags: string[];
  batchTag: string | null;
  autoPrioritize: boolean;
  assigneeCycleIds: string[]; // Pre-ordered list of agent IDs for round-robin, empty => unassigned
}): Promise<{
  successCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  assignmentDelta: Record<string, number>;
  skippedRows: SkippedRowSummary[];
  failedRows: FailedRowSummary[];
  error?: string;
}> {
  try {
    const admin = await getAuthenticatedImportAdmin();
    const sb = getAdminServiceClient();

    const { data: org } = await sb
      .from("organizations")
      .select("enabled_statuses, workflow_triggers")
      .eq("id", admin.tenant_id)
      .single();

    const protectedSet = buildProtectedStatusSet(org?.enabled_statuses, org?.workflow_triggers);
    const { data: users } = await sb
      .from("users")
      .select("id, full_name")
      .eq("tenant_id", admin.tenant_id);
    const userMap = new Map<string, string>();
    (users || []).forEach((u: any) => userMap.set(u.id, u.full_name || "Agent"));

    // Verify all assigneeCycleIds belong strictly to this tenant
    const validAssignees = params.assigneeCycleIds.filter((id) => userMap.has(id));

    const existingMap = new Map<string, any>();
    if (params.duplicatePolicy !== "allow_all") {
      const variants: string[] = [];
      params.rows.forEach((r) => {
        const clean = cleanPhoneNumber(r.phone);
        if (clean) variants.push(...buildPhoneVariants(clean));
      });
      const uniqueVariants = Array.from(new Set(variants));
      for (let i = 0; i < uniqueVariants.length; i += 200) {
        const { data: found } = await sb
          .from("leads")
          .select("id, phone, status, notes, assigned_to, name")
          .eq("tenant_id", admin.tenant_id)
          .is("deleted_at", null)
          .in("phone", uniqueVariants.slice(i, i + 200));

        (found || []).forEach((lead: any) => {
          const clean = cleanPhoneNumber(lead.phone);
          if (!clean) return;
          const prev = existingMap.get(clean);
          if (!prev || protectedSet.has(lead.status)) {
            existingMap.set(clean, lead);
          }
        });
      }
    }

    let successCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let highCount = 0;
    let mediumCount = 0;
    let lowCount = 0;
    let rrIndex = 0;

    const assignmentDelta: Record<string, number> = {};
    const skippedRows: SkippedRowSummary[] = [];
    const failedRows: FailedRowSummary[] = [];
    const leadsToInsert: any[] = [];
    const nowISO = new Date().toISOString();

    const combinedTags = Array.from(
      new Set([...params.globalTags, ...(params.batchTag ? [params.batchTag] : [])].filter(Boolean))
    );

    const pickAssignee = (): string | null => {
      if (validAssignees.length === 0) return null;
      const chosen = validAssignees[rrIndex % validAssignees.length];
      rrIndex++;
      return chosen;
    };

    for (const row of params.rows) {
      const cleanPhone = cleanPhoneNumber(row.phone);
      const cleanName = (row.name || "").trim();

      if (!cleanName || !cleanPhone) {
        failedCount++;
        failedRows.push({
          rowNum: row._rowNum,
          name: cleanName || "Missing",
          phone: cleanPhone || "Missing",
          error: !cleanName ? "Missing Name" : "Missing Phone",
        });
        continue;
      }

      const loanNum = parseNumericAmount(row.loan_amount);
      const salaryNum = parseNumericAmount(row.nth_salary);
      const priority = params.autoPrioritize ? computePriority(row, loanNum) : "medium";

      const existingLead = params.duplicatePolicy !== "allow_all" ? existingMap.get(cleanPhone) : undefined;

      if (existingLead) {
        if (params.duplicatePolicy === "skip_all") {
          skippedCount++;
          skippedRows.push({
            rowNum: row._rowNum,
            name: cleanName || existingLead.name || "Unknown",
            phone: cleanPhone,
            reason: `Existing Lead (${existingLead.status || "new"})`,
            agent: existingLead.assigned_to ? userMap.get(existingLead.assigned_to) || "Agent" : "Unassigned",
          });
          continue;
        }

        // duplicatePolicy === "update_inactive"
        if (protectedSet.has(existingLead.status)) {
          skippedCount++;
          skippedRows.push({
            rowNum: row._rowNum,
            name: cleanName || existingLead.name || "Unknown",
            phone: cleanPhone,
            reason: `Protected Status (${existingLead.status})`,
            agent: existingLead.assigned_to ? userMap.get(existingLead.assigned_to) || "Agent" : "Unassigned",
          });
          continue;
        }

        // Safe update of inactive/untouched duplicate (never overwrites created_at)
        const newAssignee = pickAssignee();
        const finalAssignee = newAssignee || existingLead.assigned_to || null;
        const mergedNotes =
          existingLead.notes && row.notes
            ? `${existingLead.notes}\n\n[Import Update]: ${row.notes}`
            : row.notes || existingLead.notes || null;

        const updatePayload: Record<string, any> = {
          name: cleanName,
          alternative_mobile_number: cleanPhoneNumber(row.alternative_mobile_number) || undefined,
          email: row.email || undefined,
          loan_amount: loanNum ?? undefined,
          loan_type: row.loan_type || undefined,
          nth_salary: salaryNum ?? undefined,
          occupation: row.occupation || undefined,
          company: row.company || undefined,
          designation: row.designation || undefined,
          bank_name: row.bank_name || undefined,
          pan_number: row.pan_number ? row.pan_number.toUpperCase() : undefined,
          address: row.address || undefined,
          city: row.city || undefined,
          state: row.state || undefined,
          zip_code: row.zip_code || undefined,
          application_number: row.application_number || undefined,
          DSA: row.DSA || undefined,
          notes: mergedNotes,
          source: (params.globalSource || row.source || "other").toLowerCase(),
          tags: combinedTags.length > 0 ? combinedTags : undefined,
          priority,
          updated_at: nowISO,
        };

        if (newAssignee) {
          updatePayload.assigned_to = newAssignee;
          updatePayload.assigned_by = admin.id;
          updatePayload.assigned_at = nowISO;
        }

        Object.keys(updatePayload).forEach((k) => {
          if (updatePayload[k] === undefined) delete updatePayload[k];
        });

        const { error: updErr } = await sb
          .from("leads")
          .update(updatePayload)
          .eq("tenant_id", admin.tenant_id)
          .eq("id", existingLead.id);

        if (updErr) {
          failedCount++;
          failedRows.push({
            rowNum: row._rowNum,
            name: cleanName,
            phone: cleanPhone,
            error: updErr.message,
          });
        } else {
          successCount++;
          updatedCount++;
          if (priority === "high") highCount++;
          else if (priority === "low") lowCount++;
          else mediumCount++;

          if (finalAssignee && newAssignee) {
            assignmentDelta[finalAssignee] = (assignmentDelta[finalAssignee] || 0) + 1;
          }
        }
        continue;
      }

      // Insert fresh lead
      const assigneeId = pickAssignee();
      leadsToInsert.push({
        tenant_id: admin.tenant_id,
        name: cleanName,
        phone: cleanPhone,
        alternative_mobile_number: cleanPhoneNumber(row.alternative_mobile_number) || null,
        email: row.email || null,
        loan_amount: loanNum,
        loan_type: row.loan_type || null,
        nth_salary: salaryNum,
        occupation: row.occupation || null,
        company: row.company || null,
        designation: row.designation || null,
        bank_name: row.bank_name || null,
        pan_number: row.pan_number ? row.pan_number.toUpperCase() : null,
        address: row.address || null,
        city: row.city || null,
        state: row.state || null,
        zip_code: row.zip_code || null,
        application_number: row.application_number || null,
        DSA: row.DSA || null,
        notes: row.notes || null,
        source: (params.globalSource || row.source || "other").toLowerCase(),
        tags: combinedTags,
        assigned_to: assigneeId,
        assigned_by: assigneeId ? admin.id : null,
        assigned_at: assigneeId ? nowISO : null,
        priority,
        status: "new",
        created_at: nowISO,
        updated_at: nowISO,
        _rowNum: row._rowNum,
      });
    }

    if (leadsToInsert.length > 0) {
      const insertPayloads = leadsToInsert.map(({ _rowNum, ...payload }) => payload);
      const { error: insErr } = await sb.from("leads").insert(insertPayloads);

      if (insErr) {
        // Fallback row-by-row if batch fails so good rows still succeed
        for (const item of leadsToInsert) {
          const { _rowNum, ...payload } = item;
          const { error: rowErr } = await sb.from("leads").insert(payload);
          if (rowErr) {
            failedCount++;
            failedRows.push({
              rowNum: _rowNum,
              name: payload.name,
              phone: payload.phone,
              error: rowErr.message,
            });
          } else {
            successCount++;
            if (payload.priority === "high") highCount++;
            else if (payload.priority === "low") lowCount++;
            else mediumCount++;
            if (payload.assigned_to) {
              assignmentDelta[payload.assigned_to] = (assignmentDelta[payload.assigned_to] || 0) + 1;
            }
          }
        }
      } else {
        leadsToInsert.forEach((item) => {
          successCount++;
          if (item.priority === "high") highCount++;
          else if (item.priority === "low") lowCount++;
          else mediumCount++;
          if (item.assigned_to) {
            assignmentDelta[item.assigned_to] = (assignmentDelta[item.assigned_to] || 0) + 1;
          }
        });
      }
    }

    return {
      successCount,
      updatedCount,
      skippedCount,
      failedCount,
      highCount,
      mediumCount,
      lowCount,
      assignmentDelta,
      skippedRows,
      failedRows,
    };
  } catch (err: any) {
    console.error("processLeadImportBatchAction error:", err);
    return {
      successCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: params.rows.length,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      assignmentDelta: {},
      skippedRows: [],
      failedRows: params.rows.map((r) => ({
        rowNum: r._rowNum,
        name: r.name || "",
        phone: r.phone || "",
        error: err?.message || "Batch failed",
      })),
      error: err?.message || "Batch processing error",
    };
  }
}

export async function finalizeImportLogsAction(params: {
  fileName: string;
  totalRecords: number;
  successCount: number;
  failedCount: number;
  skippedCount: number;
  source: string;
  batchTag: string | null;
  assignmentSummary: Record<string, number>;
}): Promise<{ ok: boolean }> {
  try {
    const admin = await getAuthenticatedImportAdmin();
    const sb = getAdminServiceClient();

    await sb.from("upload_logs").insert({
      user_id: admin.id,
      file_name: params.fileName,
      total_records: params.totalRecords,
      success_count: params.successCount,
      failed_count: params.failedCount,
      skipped_count: params.skippedCount,
    });

    if (params.successCount > 0) {
      await sb.from("audit_logs").insert({
        tenant_id: admin.tenant_id,
        table_name: "leads",
        record_id: params.batchTag || "bulk_import",
        operation: "INSERT",
        performed_by: admin.id,
        new_data: {
          file_name: params.fileName,
          success_count: params.successCount,
          skipped_count: params.skippedCount,
          failed_count: params.failedCount,
          source: params.source,
          batch_tag: params.batchTag,
        },
        old_data: {},
        changed_fields: ["bulk_import"],
      });
    }

    const notifRows = Object.entries(params.assignmentSummary)
      .filter(([, count]) => count > 0)
      .map(([agentId, count]) => ({
        tenant_id: admin.tenant_id,
        user_id: agentId,
        type: "bulk_assignment",
        title: "New Leads Imported",
        message: `${admin.full_name || "Admin"} assigned ${count} newly imported lead${count === 1 ? "" : "s"} to you.`,
        read: false,
      }));

    if (notifRows.length > 0) {
      await sb.from("notifications").insert(notifRows);
    }

    revalidatePath("/admin/upload");
    revalidatePath("/admin/leads");
    revalidatePath("/admin/calls");
    return { ok: true };
  } catch (err) {
    console.error("finalizeImportLogsAction error:", err);
    return { ok: false };
  }
}

export async function undoImportBatchAction(
  batchTag: string
): Promise<{ success: boolean; deletedCount: number; error?: string }> {
  try {
    const admin = await getAuthenticatedImportAdmin();
    const sb = getAdminServiceClient();

    if (!batchTag) {
      return { success: false, deletedCount: 0, error: "Batch tag missing." };
    }

    const { data: matching } = await sb
      .from("leads")
      .select("id")
      .eq("tenant_id", admin.tenant_id)
      .is("deleted_at", null)
      .contains("tags", [batchTag]);

    const ids = (matching || []).map((r: any) => r.id);
    if (ids.length === 0) {
      return { success: false, deletedCount: 0, error: "No active leads found for this import batch." };
    }

    const nowISO = new Date().toISOString();
    for (let i = 0; i < ids.length; i += 200) {
      const { error: delErr } = await sb
        .from("leads")
        .update({ deleted_at: nowISO, updated_at: nowISO })
        .eq("tenant_id", admin.tenant_id)
        .in("id", ids.slice(i, i + 200));

      if (delErr) throw delErr;
    }

    revalidatePath("/admin/upload");
    revalidatePath("/admin/leads");
    revalidatePath("/admin/calls");

    return { success: true, deletedCount: ids.length };
  } catch (err: any) {
    console.error("undoImportBatchAction error:", err);
    return { success: false, deletedCount: 0, error: err?.message || "Failed to undo batch" };
  }
}
