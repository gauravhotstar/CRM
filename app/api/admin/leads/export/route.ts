import { createClient } from "@/lib/supabase/server"
import { getISTDayEndISO, getISTDayStartISO } from "@/lib/ist-date"

export const maxDuration = 300; // 5 minutes
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return new Response("Unauthorized", { status: 401 })

    const { data: profile } = await supabase.from('users').select('tenant_id, role').eq('id', user.id).single()
    const adminAccessRoles = ["admin", "super_admin", "tenant_admin", "team_leader"]
    if (!profile || !adminAccessRoles.includes(profile.role)) {
      return new Response("Unauthorized", { status: 403 })
    }
    if (!profile.tenant_id) {
      return new Response("Missing tenant configuration", { status: 403 })
    }

    const { searchParams } = new URL(req.url)
    const status = searchParams.get("status")
    const priority = searchParams.get("priority")
    const assignedTo = searchParams.get("assigned_to")
    const source = searchParams.get("source")
    const search = searchParams.get("search")
    const dateRange = searchParams.get("date_range")
    const fromParam = searchParams.get("from")
    const toParam = searchParams.get("to")

    const headers = ["Name", "Phone", "Email", "Company", "Status", "Priority", "Score", "Created At", "Last Contacted", "Source", "Assigned To", "Tags", "Notes"]
    const encoder = new TextEncoder()

    const stream = new ReadableStream({
      async start(controller) {
        try {
          controller.enqueue(encoder.encode(headers.join(",") + "\n"))

          const PAGE_SIZE = 5000;
          let from = 0;

          while (true) {
            let query = supabase
              .from("leads")
              .select("*, assigned_user:users!leads_assigned_to_fkey(full_name)")
              .eq('tenant_id', profile.tenant_id)
              .is('deleted_at', null)

            if (status && status !== 'all') {
              query = query.eq('status', status)
            }
            if (priority && priority !== 'all') {
              query = query.eq('priority', priority)
            }
            if (assignedTo && assignedTo !== 'all') {
              if (assignedTo === 'unassigned') query = query.is('assigned_to', null)
              else query = query.eq('assigned_to', assignedTo)
            }
            if (source && source !== 'all') {
              query = query.ilike('source', `%${source}%`)
            }
            if (search) {
              const s = search.trim()
              query = query.or(`name.ilike.%${s}%,email.ilike.%${s}%,phone.ilike.%${s}%,application_number.ilike.%${s}%`)
            }
            if (dateRange && dateRange !== 'all') {
              const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
              const nowIST = new Date(Date.now() + IST_OFFSET_MS)
              const startOfTodayMs = Date.UTC(
                nowIST.getUTCFullYear(),
                nowIST.getUTCMonth(),
                nowIST.getUTCDate(),
                0, 0, 0, 0
              ) - IST_OFFSET_MS

              if (dateRange === 'today') {
                query = query.gte('created_at', new Date(startOfTodayMs).toISOString())
              } else if (dateRange === 'yesterday') {
                const startOfYesterdayMs = startOfTodayMs - 24 * 60 * 60 * 1000
                query = query.gte('created_at', new Date(startOfYesterdayMs).toISOString()).lt('created_at', new Date(startOfTodayMs).toISOString())
              } else if (dateRange === 'this_week') {
                const dayOfWeek = nowIST.getUTCDay()
                const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1
                const startOfWeekMs = startOfTodayMs - diffToMonday * 24 * 60 * 60 * 1000
                query = query.gte('created_at', new Date(startOfWeekMs).toISOString())
              } else if (dateRange === 'this_month') {
                const startOfMonthMs = Date.UTC(
                  nowIST.getUTCFullYear(),
                  nowIST.getUTCMonth(),
                  1, 0, 0, 0, 0
                ) - IST_OFFSET_MS
                query = query.gte('created_at', new Date(startOfMonthMs).toISOString())
              } else if (dateRange === 'custom' && fromParam) {
                if (/^\d{4}-\d{2}-\d{2}$/.test(fromParam)) {
                  query = query.gte('created_at', getISTDayStartISO(fromParam))
                }
                const endTarget = toParam && /^\d{4}-\d{2}-\d{2}$/.test(toParam) ? toParam : fromParam
                if (/^\d{4}-\d{2}-\d{2}$/.test(endTarget)) {
                  query = query.lte('created_at', getISTDayEndISO(endTarget))
                }
              }
            }

            const { data: leads, error } = await query.range(from, from + PAGE_SIZE - 1)

            if (error) {
              console.error("Batch fetch error:", error);
              controller.error(error);
              break;
            }

            if (!leads || leads.length === 0) {
              break;
            }

            let csvChunk = "";
            for (const lead of leads) {
              const assignedName = Array.isArray(lead.assigned_user) ? (lead.assigned_user[0]?.full_name) : (lead.assigned_user?.full_name || lead.assigned_to || "")
              const tags = Array.isArray(lead.tags) ? lead.tags.join('; ') : lead.tags

              const row = [
                `"${(lead.name || '').replace(/"/g, '""')}"`,
                `"${(lead.phone || '').replace(/"/g, '""')}"`,
                `"${(lead.email || '').replace(/"/g, '""')}"`,
                `"${(lead.company || '').replace(/"/g, '""')}"`,
                `"${(lead.status || '').replace(/"/g, '""')}"`,
                `"${(lead.priority || '').replace(/"/g, '""')}"`,
                `"${lead.lead_score || ''}"`,
                `"${lead.created_at || ''}"`,
                `"${lead.last_contacted || ''}"`,
                `"${(lead.source || '').replace(/"/g, '""')}"`,
                `"${(assignedName || '').replace(/"/g, '""')}"`,
                `"${(tags || '').replace(/"/g, '""')}"`,
                `"${(lead.notes || '').replace(/"/g, '""')}"`
              ]
              csvChunk += row.join(",") + "\n"
            }

            controller.enqueue(encoder.encode(csvChunk))

            if (leads.length < PAGE_SIZE) {
              break;
            }

            from += PAGE_SIZE;
          }

          controller.close()
        } catch (e) {
          controller.error(e)
        }
      }
    })

    return new Response(stream, {
      headers: {
        "Content-Type": "text/csv",
        "Content-Disposition": `attachment; filename="leads-export-${status || 'all'}-${new Date().toISOString().split('T')[0]}.csv"`
      }
    })

  } catch (err: any) {
    console.error("Export error:", err)
    return new Response("Error exporting leads: " + err.message, { status: 500 })
  }
}
