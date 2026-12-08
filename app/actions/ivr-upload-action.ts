'use server'

import { createClient } from "@/lib/supabase/server"
import { createClient as createServiceClient } from "@supabase/supabase-js"
import { unstable_noStore as noStore } from "next/cache"
import { parseIvrMeta, formatIvrMeta } from "@/lib/ivr-tracker"
import * as https from "https"
import {
    fetchCloudAgentOutboundCampaigns,
    uploadContactsToCloudAgentCampaign,
    setOzonetelCampaignStatus,
    setCloudAgentCampaignPosition,
    waitForUploadTransactions,
    getCloudAgentUploadStatus,
    fetchCampaignProductivityReport,
    fetchCloudAgentLiveCampaignStats,
    setCampaignIvrFlow,
    forceCompleteCloudAgentCampaign,
    syncIdleCloudAgentCampaigns,
    type OzonetelProductivityReportItem
} from "@/lib/ozonetel-cloudagent"

const noStoreFetch: typeof fetch = (input, init) =>
    fetch(input, { ...init, cache: 'no-store' })

const getSupabaseAdmin = () => createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    {
        global: { fetch: noStoreFetch }
    }
)

export async function submitIvrUploadRequest(data: { 
    campaignName: string, 
    didNumber: string, 
    didLabel: string, 
    phoneNumbers: string[], 
    notes: string,
    preferredSchedule?: string,
    velocity?: string
}) {
    try {
        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) throw new Error("Unauthorized")

        const { data: profile } = await supabase.from('users').select('tenant_id, full_name').eq('id', user.id).single()
        if (!profile) throw new Error("Profile not found")

        const { data: org } = await supabase.from('organizations').select('name').eq('id', profile.tenant_id).single()

        // Clean, strip text headers/labels, and deduplicate 10-digit Indian mobile numbers (starting with 6-9)
        const cleanNumbers: string[] = []
        for (const p of data.phoneNumbers || []) {
            const digits = String(p || '').replace(/\D/g, '').slice(-10)
            if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
                cleanNumbers.push(digits)
            }
        }
        const uniqueNumbers = Array.from(new Set(cleanNumbers))
        if (uniqueNumbers.length === 0) {
            throw new Error("No valid 10-digit phone numbers found to upload")
        }

        const supabaseAdmin = getSupabaseAdmin()
        const scheduleTag = data.preferredSchedule ? `[Schedule: ${data.preferredSchedule}]` : ''
        const velocityTag = data.velocity ? `[Velocity: ${data.velocity}]` : ''
        const combinedNotes = [scheduleTag, velocityTag, data.notes || ''].filter(Boolean).join(' ')
        
        const initialNotes = formatIvrMeta(combinedNotes, null, 0)
        const { error: insertError } = await supabaseAdmin.from('ivr_upload_requests').insert({
            tenant_id: profile.tenant_id,
            uploaded_by: user.id,
            campaign_name: data.campaignName,
            did_number: data.didNumber,
            total_contacts: uniqueNumbers.length,
            notes: initialNotes,
            status: 'pending'
        })
        if (insertError) throw insertError

        // Chunk numbers into Excel (.xlsx) files with max 5,000 numbers per file
        const CHUNK_SIZE = 5000
        const totalChunks = Math.ceil(uniqueNumbers.length / CHUNK_SIZE)
        const attachments: Array<{ filename: string, content: string }> = []

        const ExcelJSModule = await import('exceljs')
        const ExcelJS = (ExcelJSModule as any).default || ExcelJSModule
        const safeCampaignName = data.campaignName.replace(/[^a-zA-Z0-9_-]/g, '_')

        for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
            const start = chunkIdx * CHUNK_SIZE
            const end = Math.min(start + CHUNK_SIZE, uniqueNumbers.length)
            const batch = uniqueNumbers.slice(start, end)

            const workbook = new ExcelJS.Workbook()
            const worksheet = workbook.addWorksheet('Contacts')

            // Format column 1 as integer number with no scientific notation
            worksheet.getColumn(1).numFmt = '0'

            // Add strictly pure number cells, starting at row 1, with ZERO text headers
            for (const phone of batch) {
                worksheet.addRow([Number(phone)])
            }

            const buffer = await workbook.xlsx.writeBuffer()
            const base64Content = Buffer.from(buffer).toString('base64')

            const filename = totalChunks === 1
                ? `${safeCampaignName}_contacts.xlsx`
                : `${safeCampaignName}_part_${chunkIdx + 1}_of_${totalChunks}_contacts.xlsx`

            attachments.push({
                filename,
                content: base64Content
            })
        }

        const batchSummary = totalChunks > 1
            ? `<p style="margin-top:12px;"><b>Excel Files Attached:</b> Split into ${totalChunks} files (5,000 numbers max each):<br/>` +
              attachments.map((att, i) => {
                  const count = Math.min((i + 1) * CHUNK_SIZE, uniqueNumbers.length) - (i * CHUNK_SIZE)
                  return `&bull; <code>${att.filename}</code> (${count.toLocaleString()} numbers)`
              }).join('<br/>') + '</p>'
            : `<p style="margin-top:12px;"><b>Excel File Attached:</b> <code>${attachments[0].filename}</code> (${uniqueNumbers.length.toLocaleString()} numbers)</p>`

        const { Resend } = await import('resend')
        const resend = new Resend(process.env.RESEND_API_KEY)
        const resendResponse = await resend.emails.send({
            from: 'Hanva CRM <reports@crm.hanva.in>',
            to: 'rajpootsingh260@gmail.com',
            subject: `[IVR Upload] ${org?.name || profile.tenant_id} - ${data.campaignName} - ${uniqueNumbers.length.toLocaleString()} contacts (${totalChunks} ${totalChunks === 1 ? 'Excel' : 'Excels'})`,
            html: `
                <h2>New IVR Upload Request</h2>
                <table border="1" cellpadding="6" cellspacing="0" style="border-collapse: collapse; font-family: sans-serif; font-size: 14px;">
                    <tr><td style="background:#f1f5f9;"><b>Tenant</b></td><td>${org?.name || profile.tenant_id}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Campaign</b></td><td>${data.campaignName}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>DID Number</b></td><td>${data.didNumber}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>DID Label</b></td><td>${data.didLabel || 'N/A'}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Total Contacts</b></td><td>${uniqueNumbers.length.toLocaleString()}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Excel Attachments</b></td><td>${totalChunks} file(s) (5,000 numbers each, pure numbers, no headers)</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Preferred Schedule</b></td><td>${data.preferredSchedule || 'Immediate (ASAP)'}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Dialer Velocity</b></td><td>${data.velocity || 'Standard Pacing'}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Notes</b></td><td>${data.notes || 'None'}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Uploaded At</b></td><td>${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</td></tr>
                </table>
                ${batchSummary}
            `,
            attachments
        })

        if (resendResponse.error) {
            console.error("Resend Error:", resendResponse.error);
            throw new Error(`Email failed to send: ${resendResponse.error.message}`)
        }

        return { success: true }
    } catch (e: any) {
        console.error("IVR Upload Action Error:", e);
        return { success: false, error: e.message }
    }
}

// Fetch history using admin client to bypass RLS, with Ozonetel-aware auto-completion
export async function getIvrUploadHistory(tenantId: string) {
    const supabaseAdmin = getSupabaseAdmin()
    const { data, error } = await supabaseAdmin
        .from('ivr_upload_requests')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(20)
    if (error) throw new Error(error.message)

    const now = Date.now()
    const hasPendingOrRunning = (data || []).some((d: any) => d.status === 'running' || d.status === 'uploaded')
    const caCampaigns = hasPendingOrRunning ? await fetchCloudAgentOutboundCampaigns().catch(() => []) : []

    const mapped = await Promise.all((data || []).map(async (item: any, i: number) => {
        const meta = parseIvrMeta(item.notes)

        // For recent requests (last 48 hours), sync 100% exact leads count from DB
        const isRecent = (now - new Date(item.created_at).getTime()) < 48 * 60 * 60 * 1000
        if (isRecent) {
            const nextReq = data[i - 1]; // next more recent request if any
            let q = supabaseAdmin
                .from('leads')
                .select('*', { count: 'exact', head: true })
                .eq('tenant_id', tenantId)
                .gte('created_at', item.created_at)
                .or('name.ilike.%IVR%,notes.ilike.%IVR%')

            if (nextReq) {
                q = q.lt('created_at', nextReq.created_at)
            }

            const { count: exactLeadCount } = await q
            if (typeof exactLeadCount === 'number' && exactLeadCount !== meta.leads_count) {
                // If DB has positive count, sync it. If DB count is 0, only sync if current leads_count is unset (avoid wiping known historical counts)
                if (exactLeadCount > 0 || !meta.leads_count) {
                    meta.leads_count = exactLeadCount
                    // Lazily persist synced count to database
                    supabaseAdmin
                        .from('ivr_upload_requests')
                        .update({
                            notes: formatIvrMeta(meta.user_note, meta.last_lead_at, meta.leads_count)
                        })
                        .eq('id', item.id)
                        .then()
                }
            }
        }

        item.meta = meta

        if ((item.status === 'running' || item.status === 'uploaded') && shouldAutoCompleteIvrRequest(item, meta, caCampaigns, now)) {
            const prevStatus = item.status
            item.status = 'completed'
            supabaseAdmin
                .from('ivr_upload_requests')
                .update({ status: 'completed' })
                .eq('id', item.id)
                .eq('status', prevStatus)
                .select('id')
                .maybeSingle()
                .then(({ data }) => { if (data) settleIvrCampaignCredits(item.id) })
        }
        return item
    }))

    return mapped
}

function isAfterCallingHoursIST(nowMs: number): boolean {
    const istOffset = 5.5 * 60 * 60 * 1000
    const ist = new Date(nowMs + istOffset)
    const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes()
    // After 8:05 PM IST (1205 mins) or before 9:00 AM IST (540 mins)
    return minutes >= 20 * 60 + 5 || minutes < 9 * 60
}

function shouldAutoCompleteIvrRequest(
    item: any,
    meta: ReturnType<typeof parseIvrMeta>,
    caCampaigns: Array<{ campaignName: string; did: string; position: string }>,
    nowMs: number
): boolean {
    if (item.status !== 'running' && item.status !== 'uploaded') return false

    const createdMs = item.created_at ? new Date(item.created_at).getTime() : 0
    const lastLeadMs = meta?.last_lead_at ? new Date(meta.last_lead_at).getTime() : 0
    const idleSinceMs = Math.max(createdMs, lastLeadMs) || nowMs
    const idleMs = nowMs - idleSinceMs
    const ageMs = createdMs ? nowMs - createdMs : idleMs

    // Match live Ozonetel campaigns belonging to this request
    const allocNames = new Set<string>(
        Array.isArray(meta?.allocations) ? meta.allocations.map((a: any) => String(a?.campaignName || '')).filter(Boolean) : []
    )
    const userNote = String(meta?.user_note || '')
    const cleanTenant = String(item.tenant_id || '').toLowerCase()
    const reqDid = String(item.did_number || '').replace(/\D/g, '').slice(-10)

    const matchedLive = caCampaigns.filter((c) => {
        if (allocNames.size > 0 && allocNames.has(c.campaignName)) return true
        if (userNote.includes(c.campaignName)) return true
        const cDid = String(c.did || '').replace(/\D/g, '').slice(-10)
        if (cleanTenant && c.campaignName.toLowerCase().includes(cleanTenant)) {
            if (cDid && (userNote.includes(cDid) || reqDid === cDid)) return true
        }
        return false
    })

    // Never mark completed while any matched Ozonetel campaign is actively RUNNING
    if (matchedLive.some((c) => c.position === 'RUNNING')) {
        return false
    }

    // If Ozonetel explicitly reports all matched campaigns COMPLETED, wait 10 min idle
    if (matchedLive.length > 0 && matchedLive.every((c) => c.position === 'COMPLETED')) {
        return idleMs >= 10 * 60 * 1000
    }

    // After calling hours (20:05+ IST), complete non-RUNNING broadcasts cleanly after 15 min idle
    if (isAfterCallingHoursIST(nowMs)) {
        return ageMs >= 20 * 60 * 1000 && idleMs >= 15 * 60 * 1000
    }

    // During calling hours for READY campaigns / unavailable live status: conservative 45m idle + 60m age
    if (item.status === 'uploaded') {
        return ageMs >= 60 * 60 * 1000 && idleMs >= 45 * 60 * 1000
    }
    return ageMs >= 60 * 60 * 1000 && idleMs >= 45 * 60 * 1000
}

// Super admin: get all upload requests across all tenants
export async function getAllIvrUploadRequests() {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error("Unauthorized")
    const { data: profile } = await supabase.from('users').select('role').eq('id', user.id).single()
    if (profile?.role !== 'super_admin') throw new Error("Not authorized")

    const supabaseAdmin = getSupabaseAdmin()
    const { data, error } = await supabaseAdmin
        .from('ivr_upload_requests')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100)
    if (error) throw new Error(error.message)

    const now = Date.now()
    const hasPendingOrRunning = (data || []).some((d: any) => d.status === 'running' || d.status === 'uploaded')
    const caCampaigns = hasPendingOrRunning ? await fetchCloudAgentOutboundCampaigns().catch(() => []) : []

    const mapped = (data || []).map((item: any) => {
        const meta = parseIvrMeta(item.notes)
        item.meta = meta

        if ((item.status === 'running' || item.status === 'uploaded') && shouldAutoCompleteIvrRequest(item, meta, caCampaigns, now)) {
            const prevStatus = item.status
            item.status = 'completed'
            supabaseAdmin
                .from('ivr_upload_requests')
                .update({ status: 'completed' })
                .eq('id', item.id)
                .eq('status', prevStatus)
                .select('id')
                .maybeSingle()
                .then(({ data }) => { if (data) settleIvrCampaignCredits(item.id) })
        }
        return item
    })

    return mapped
}

// Super admin: get wallet balance for a tenant
export async function getTenantWallet(tenantId: string) {
    const supabaseAdmin = getSupabaseAdmin()
    const { data } = await supabaseAdmin
        .from('tenant_wallets')
        .select('credits_balance')
        .eq('tenant_id', tenantId)
        .maybeSingle()
    return data?.credits_balance ?? 0
}

// Super admin: get all tenant wallet balances at once
export async function getAllTenantWallets() {
    const supabaseAdmin = getSupabaseAdmin()
    const { data } = await supabaseAdmin
        .from('tenant_wallets')
        .select('tenant_id, credits_balance')
    return data || []
}

// Super admin: adjust credits (plus or minus)
export async function adjustTenantCredits(tenantId: string, amount: number, note: string) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error("Unauthorized")
    const { data: profile } = await supabase.from('users').select('role').eq('id', user.id).single()
    if (profile?.role !== 'super_admin') throw new Error("Not authorized")

    const supabaseAdmin = getSupabaseAdmin()

    // Log the transaction in wallet_ledger (a database trigger automatically updates tenant_wallets)
    if (amount !== 0) {
        const { error } = await supabaseAdmin.from('wallet_ledger').insert({
            tenant_id: tenantId,
            credits: amount,
            transaction_type: amount > 0 ? 'RECHARGE' : 'DEDUCTION',
            description: note || (amount > 0 ? 'Manual Credit Addition (Super Admin)' : 'IVR Campaign Consumption')
        })
        if (error) throw new Error(error.message)
    }

    // Fetch the updated balance
    const { data: existing } = await supabaseAdmin.from('tenant_wallets').select('credits_balance').eq('tenant_id', tenantId).maybeSingle()
    return { newBalance: existing?.credits_balance ?? 0 }
}

// Super admin: update request status
export async function updateIvrRequestStatus(id: string, status: string) {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) throw new Error("Unauthorized")
    const { data: profile } = await supabase.from('users').select('role').eq('id', user.id).single()
    if (profile?.role !== 'super_admin') throw new Error("Not authorized")

    const supabaseAdmin = getSupabaseAdmin()
    const { error } = await supabaseAdmin.from('ivr_upload_requests').update({ status }).eq('id', id)
    if (error) throw new Error(error.message)
    if (status === 'completed') {
        settleIvrCampaignCredits(id).catch(console.error)
    }
    return true
}

export async function getWalletHistory(tenantId: string) {
    const supabaseAdmin = getSupabaseAdmin()
    const { data } = await supabaseAdmin
        .from('wallet_ledger')
        .select('*')
        .eq('tenant_id', tenantId)
        .order('created_at', { ascending: false })
        .limit(50)
    return data || []
}

// Tenant admin: Request IVR credit top-up
export async function requestCreditRecharge(data: { credits: number, note?: string }) {
    try {
        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) throw new Error("Unauthorized")

        const { data: profile } = await supabase.from('users').select('tenant_id, full_name, email').eq('id', user.id).single()
        if (!profile) throw new Error("Profile not found")

        const { data: org } = await supabase.from('organizations').select('name').eq('id', profile.tenant_id).single()
        const supabaseAdmin = getSupabaseAdmin()

        const { data: wallet } = await supabaseAdmin
            .from('tenant_wallets')
            .select('credits_balance')
            .eq('tenant_id', profile.tenant_id)
            .maybeSingle()

        const currentBalance = wallet?.credits_balance ?? 0

        const { Resend } = await import('resend')
        const resend = new Resend(process.env.RESEND_API_KEY)
        await resend.emails.send({
            from: 'Hanva CRM <reports@crm.hanva.in>',
            to: 'rajpootsingh260@gmail.com',
            subject: `[Recharge Request] ${org?.name || profile.tenant_id} requested ${data.credits.toLocaleString()} IVR credits`,
            html: `
                <h2>IVR Credits Recharge Request</h2>
                <table border="1" cellpadding="6" cellspacing="0" style="border-collapse: collapse; font-family: sans-serif; font-size: 14px;">
                    <tr><td style="background:#f1f5f9;"><b>Tenant</b></td><td>${org?.name || profile.tenant_id}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Requested By</b></td><td>${profile.full_name || user.email}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Current Balance</b></td><td>${currentBalance.toLocaleString()} credits</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Requested Top-Up</b></td><td><b>${data.credits.toLocaleString()} credits</b></td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Note</b></td><td>${data.note || 'None'}</td></tr>
                    <tr><td style="background:#f1f5f9;"><b>Requested At</b></td><td>${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</td></tr>
                </table>
            `
        })

        return { success: true }
    } catch (e: any) {
        console.error("Recharge Request Error:", e);
        return { success: false, error: e.message }
    }
}

// Export converted IVR leads for CSV download (tenant-wide or campaign-scoped)
export async function getIvrConvertedLeadsForExport(params: {
    tenantId?: string
    uploadRequestId?: string
    limit?: number
}) {
    try {
        let tId = params.tenantId
        if (!tId) {
            const supabase = await createClient()
            const { data: { user } } = await supabase.auth.getUser()
            if (!user) throw new Error("Unauthorized")
            const { data: profile } = await supabase.from('users').select('tenant_id').eq('id', user.id).single()
            tId = profile?.tenant_id
        }
        if (!tId) throw new Error("Tenant ID required")

        const supabaseAdmin = getSupabaseAdmin()

        // Map users in tenant for telecaller names
        const { data: users } = await supabaseAdmin
            .from('users')
            .select('id, full_name, email')
            .eq('tenant_id', tId)

        const userMap: Record<string, string> = {}
        ;(users || []).forEach((u: any) => {
            userMap[u.id] = u.full_name || u.email || 'Telecaller'
        })

        let campaignName = ''
        let query = supabaseAdmin
            .from('leads')
            .select('id, name, phone, status, priority, assigned_to, notes, created_at')
            .eq('tenant_id', tId)
            .or('name.ilike.%IVR%,notes.ilike.%IVR%')
            .order('created_at', { ascending: false })
            .limit(params.limit || 10000)

        if (params.uploadRequestId) {
            const { data: currentReq } = await supabaseAdmin
                .from('ivr_upload_requests')
                .select('id, created_at, did_number, campaign_name')
                .eq('id', params.uploadRequestId)
                .single()

            if (currentReq) {
                campaignName = currentReq.campaign_name || ''
                // Find next newer request in the same tenant to bound the campaign window
                const { data: newerReqs } = await supabaseAdmin
                    .from('ivr_upload_requests')
                    .select('id, created_at')
                    .eq('tenant_id', tId)
                    .gt('created_at', currentReq.created_at)
                    .order('created_at', { ascending: true })
                    .limit(1)

                query = query.gte('created_at', currentReq.created_at)
                if (newerReqs && newerReqs.length > 0) {
                    query = query.lt('created_at', newerReqs[0].created_at)
                }
            }
        }

        const { data: leads, error } = await query
        if (error) throw new Error(error.message)

        const records = (leads || []).map((l: any) => {
            // Extract DTMF digit pressed if present
            const digitMatch = l.notes?.match(/pressed digit "?([0-9#*])"?/i) || l.notes?.match(/digit\s*[:=]\s*([0-9#*])/i) || l.notes?.match(/\(Digit: "([^"]+)"\)/i)
            const dtmfDigit = digitMatch ? digitMatch[1] : ''

            // Extract campaign if present in note
            const campMatch = l.notes?.match(/Campaign:\s*([^\s.]+)/i)
            const extractedCamp = campMatch ? campMatch[1] : campaignName

            let createdIST = ''
            try {
                createdIST = new Date(l.created_at).toLocaleString('en-IN', {
                    timeZone: 'Asia/Kolkata',
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: true
                })
            } catch {
                createdIST = l.created_at || ''
            }

            return {
                id: l.id,
                name: l.name || '',
                phone: l.phone || '',
                status: l.status || 'new',
                priority: l.priority || 'medium',
                assigned_to: l.assigned_to ? (userMap[l.assigned_to] || 'Assigned') : 'Unassigned',
                dtmf_digit: dtmfDigit,
                campaign: extractedCamp,
                created_at_ist: createdIST,
                notes: (l.notes || '').replace(/[\r\n]+/g, ' -- ')
            }
        })

        return { success: true, count: records.length, records, campaignName }
    } catch (e: any) {
        console.error("Export Converted Leads Error:", e)
        return { success: false, error: e.message, records: [] }
    }
}

/**
 * Helper to execute Ozonetel CCaaS API requests
 */
function ozonetelRequest(endpoint: string, method: string, payload: any): Promise<any> {
    return new Promise((resolve, reject) => {
        const apiKey = process.env.OZONETEL_API_KEY || 'KKddc54702274ffc0eaa2e8c006be2457a'
        const postData = JSON.stringify(payload)
        const url = new URL(endpoint)

        const options = {
            hostname: url.hostname,
            path: url.pathname + url.search,
            method: method,
            headers: {
                'accept': 'application/json',
                'apiKey': apiKey,
                'content-type': 'application/json',
                'Content-Length': Buffer.byteLength(postData)
            }
        }

        const req = https.request(options, (res) => {
            let data = ''
            res.on('data', (chunk) => { data += chunk })
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data)
                    resolve(parsed)
                } catch {
                    resolve({ raw: data })
                }
            })
        })

        req.on('error', (err) => {
            reject(err)
        })

        req.write(postData)
        req.end()
    })
}

/**
 * Fetch campaign status from Ozonetel
 */
export async function getOzonetelCampaignStatus(campaignName: string) {
    try {
        const userName = process.env.OZONETEL_USER_NAME || 'hanva_tech'
        const data = await ozonetelRequest(
            'https://in1-ccaas-api.ozonetel.com/ca_apis/campaignStatus',
            'GET',
            { userName, campaignName }
        )

        if (data?.status === 'success' && Array.isArray(data?.message) && data.message.length > 0) {
            const pos = data.message[0].Position
            return {
                success: true,
                campaignName,
                campaignId: data.message[0].CampaignID,
                position: pos as 'RUNNING' | 'READY',
                isRunning: pos === 'RUNNING'
            }
        }

        if (data?.message === 'no record found' || data?.status === 'failure') {
            return {
                success: false,
                campaignName,
                position: 'NOT_FOUND' as const,
                isRunning: false,
                message: data.message || 'Campaign not found'
            }
        }

        return {
            success: false,
            campaignName,
            position: 'UNKNOWN' as const,
            isRunning: false,
            raw: data
        }
    } catch (error: any) {
        console.error('getOzonetelCampaignStatus error:', error)
        return { success: false, campaignName, position: 'ERROR' as const, error: error.message }
    }
}

/**
 * Start or Stop an Ozonetel Campaign (both CloudAgent Portal and CCaaS API)
 */
export async function toggleOzonetelCampaignStatus(
    campaignName: string, 
    action: 'Start' | 'Stop',
    campaignId?: number
) {
    try {
        let cId = campaignId
        if (!cId) {
            try {
                const allCamps = await fetchCloudAgentOutboundCampaigns()
                const found = allCamps.find(c => c.campaignName === campaignName)
                if (found) cId = found.campaignId
            } catch (err) {
                console.warn("Could not resolve numeric campaignId:", err)
            }
        }

        const promises: Promise<any>[] = [
            setOzonetelCampaignStatus(campaignName, action)
        ]

        if (cId) {
            promises.push(
                setCloudAgentCampaignPosition(cId, action === 'Start' ? 'start' : 'stop')
            )
        }

        const results = await Promise.allSettled(promises)
        const ccaasRes = results[0]?.status === 'fulfilled' ? results[0].value : null
        const caRes = results[1]?.status === 'fulfilled' ? results[1].value : null

        const success = Boolean((ccaasRes && ccaasRes.success) || (caRes && caRes.success))

        return {
            success,
            campaignName,
            campaignId: cId,
            action,
            isRunning: action === 'Start',
            message: caRes?.message || ccaasRes?.message || (action === 'Start' ? 'Campaign started' : 'Campaign stopped')
        }
    } catch (error: any) {
        console.error('toggleOzonetelCampaignStatus error:', error)
        return { success: false, campaignName, action, error: error.message }
    }
}

/**
 * Force-complete an Ozonetel campaign directly by ID (Strictly Super Admin Only)
 */
export async function forceCompleteOzonetelCampaign(campaignId: number) {
    try {
        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) {
            return { success: false, message: "Unauthorized. Please log in." }
        }

        const { data: profile } = await supabase
            .from('users')
            .select('role')
            .eq('id', user.id)
            .single()

        if (profile?.role !== 'super_admin') {
            return { success: false, message: "Access Denied: Only Super Admins can manually force-complete campaigns." }
        }

        const res = await forceCompleteCloudAgentCampaign(campaignId)
        return res
    } catch (error: any) {
        console.error('forceCompleteOzonetelCampaign error:', error)
        return { success: false, message: error.message || "Failed to force complete campaign" }
    }
}

/**
 * Run campaign sync across all running campaigns to auto-complete idle ones
 */
export async function syncIdleCampaignsAction(idleThresholdMinutes: number = 20) {
    try {
        const res = await syncIdleCloudAgentCampaigns({ idleThresholdMinutes })
        return { success: true, ...res }
    } catch (error: any) {
        console.error('syncIdleCampaignsAction error:', error)
        return { success: false, error: error.message }
    }
}

/**
 * Fetch all available campaigns from Ozonetel and filter by tenant ID (and optional DIDs)
 */
export async function getTenantOzonetelCampaigns(tenantId?: string, didNumbers: string[] = []) {
    try {
        let tId = tenantId
        if (!tId) {
            const supabase = await createClient()
            const { data: { user } } = await supabase.auth.getUser()
            if (!user) throw new Error("Unauthorized")
            const { data: profile } = await supabase.from('users').select('tenant_id').eq('id', user.id).single()
            tId = profile?.tenant_id
        }
        if (!tId) return { success: false, campaigns: [], error: 'Tenant ID required' }

        const cleanTenantId = (tId || '').toLowerCase().trim()
        const cleanDids = (didNumbers || []).map(d => String(d).replace(/\D/g, '').slice(-10)).filter(Boolean)

        // Primary: Query CloudAgent directly to get exact numeric campaignId and real-time position
        let caCampaigns: any[] = []
        try {
            caCampaigns = await fetchCloudAgentOutboundCampaigns()
        } catch (caErr) {
            console.warn("fetchCloudAgentOutboundCampaigns warning:", caErr)
        }

        let matched: any[] = []
        if (caCampaigns.length > 0) {
            matched = caCampaigns.filter(c => {
                if (c.campaignType === 'InBound') return false
                const camp = (c.campaignName || '').toLowerCase()
                if (cleanTenantId) {
                    return camp.includes(cleanTenantId)
                }
                for (const did of cleanDids) {
                    if (did && (camp.includes(did) || (c.did && String(c.did).includes(did)))) return true
                }
                return false
            })
        }

        // Fallback to CCaaS getAvailableCampaigns if CloudAgent returned no matches
        if (matched.length === 0) {
            const userName = process.env.OZONETEL_USER_NAME || 'hanva_tech'
            const data = await ozonetelRequest(
                'https://in1-ccaas-api.ozonetel.com/ca_apis/getAvailableCampaigns',
                'GET',
                { userName }
            )
            const all = Array.isArray(data?.message) ? data.message : []
            matched = all.filter((c: any) => {
                if (c.CampaignType === 'InBound') return false
                const camp = (c.Campaign || '').toLowerCase()
                if (cleanTenantId) {
                    return camp.includes(cleanTenantId)
                }
                for (const did of cleanDids) {
                    if (did && (camp.includes(did) || (c.DID && String(c.DID).includes(did)))) return true
                }
                return false
            }).map((c: any) => ({
                campaignId: Number(c.CampaignID || 0),
                campaignName: c.Campaign,
                did: c.DID ? String(c.DID).replace(/^91/, '') : '',
                campaignType: c.CampaignType,
                position: c.Position
            }))
        }

        // Sort: RUNNING first (1), READY (2), COMPLETED (3), PAUSED (4), STOPPED (5). 
        // Secondary sort by CampaignID descending (newest campaigns first).
        const statusWeight: Record<string, number> = { RUNNING: 1, READY: 2, COMPLETED: 3, PAUSED: 4, STOPPED: 5 }
        matched.sort((a: any, b: any) => {
            const wa = statusWeight[a.position] || 9
            const wb = statusWeight[b.position] || 9
            if (wa !== wb) return wa - wb
            return (b.campaignId || 0) - (a.campaignId || 0)
        })

        const campaigns = matched.map((c: any) => {
            let label = c.campaignName
                .replace(new RegExp('_?' + cleanTenantId, 'i'), '')
                .replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, '')
                .replace(/^IVRBlast_?/i, '')
                .trim()
            if (c.did) {
                const displayDid = String(c.did).replace(/^91/, '')
                if (!label.includes(displayDid)) {
                    label = label ? `${label} (${displayDid})` : `Line ${displayDid}`
                }
            }
            if (!label) label = c.campaignName
            return {
                campaignName: c.campaignName,
                campaignId: c.campaignId,
                position: c.position as string,
                did: c.did ? String(c.did).replace(/^91/, '') : '',
                type: c.campaignType,
                displayLabel: label,
                ivrFlow: c.ivrFlow || ''
            }
        })

        // Lazily sync real campaign DIDs into tenant_did_registry so all modules reflect the actual live numbers
        if (tId && campaigns.length > 0) {
            try {
                const supabaseAdmin = getSupabaseAdmin()
                const { data: existingDids } = await supabaseAdmin
                    .from('tenant_did_registry')
                    .select('id, did_number, is_active')
                    .eq('tenant_id', tId)

                const activeCampaignDids = new Set(
                    campaigns.map((c: any) => c.did ? String(c.did).replace(/\D/g, '').slice(-10) : '').filter(Boolean)
                )

                // Deactivate any registered DIDs that don't belong to any live tenant campaign
                for (const reg of existingDids || []) {
                    const cleanRegDid = String(reg.did_number).replace(/\D/g, '').slice(-10)
                    if (!activeCampaignDids.has(cleanRegDid) && reg.is_active) {
                        await supabaseAdmin.from('tenant_did_registry').update({ is_active: false }).eq('id', reg.id)
                    }
                }

                // Ensure all live campaign DIDs exist and are active
                const existingMap = new Map((existingDids || []).map((d: any) => [String(d.did_number).replace(/\D/g, '').slice(-10), d]))
                for (const camp of campaigns) {
                    const clean = camp.did ? String(camp.did).replace(/\D/g, '').slice(-10) : ''
                    if (!clean) continue
                    const cleanLabel = (camp.displayLabel || camp.campaignName)
                        .replace(/\s*\(\d+\)$/, '')
                        .replace(/^IVRBlast_?/i, '')
                        .replace(new RegExp('_?' + cleanTenantId, 'i'), '')
                        .trim()

                    const existing = existingMap.get(clean)
                    if (existing) {
                        if (!existing.is_active) {
                            await supabaseAdmin.from('tenant_did_registry').update({ is_active: true, label: cleanLabel || existing.label }).eq('id', existing.id)
                        }
                    } else {
                        await supabaseAdmin.from('tenant_did_registry').insert({
                            tenant_id: tId,
                            did_number: clean,
                            label: cleanLabel || 'Campaign Line',
                            is_active: true
                        })
                    }
                }
            } catch (syncErr) {
                console.warn("Error syncing campaign DIDs to tenant_did_registry:", syncErr)
            }
        }

        return { success: true, count: campaigns.length, campaigns }
    } catch (error: any) {
        console.error('getTenantOzonetelCampaigns error:', error)
        return { success: false, campaigns: [], error: error.message }
    }
}

/**
 * Convenience methods using tenant DID (maps to Inbound_91{did})
 */
export async function getCampaignStatusByDid(didNumber: string) {
    const cleanDid = String(didNumber || '').replace(/\D/g, '').slice(-10)
    if (!cleanDid) return { success: false, error: 'Invalid DID number', position: 'NOT_FOUND' as const }
    const campaignName = `Inbound_91${cleanDid}`
    return getOzonetelCampaignStatus(campaignName)
}

export async function toggleCampaignStatusByDid(didNumber: string, action: 'Start' | 'Stop') {
    const cleanDid = String(didNumber || '').replace(/\D/g, '').slice(-10)
    if (!cleanDid) return { success: false, error: 'Invalid DID number' }
    const campaignName = `Inbound_91${cleanDid}`
    return toggleOzonetelCampaignStatus(campaignName, action)
}

/**
 * Direct IVR Campaign Data Upload with Auto-Splitting and Safe Stop -> Upload -> Start Lifecycle.
 * Contacts are delivered via CloudAgent's batch multipart endpoint to Ozonetel's ETL processor,
 * tracking real-time status in Ozonetel's Upload Status table.
 */
export async function submitDirectIvrCampaignUpload(data: {
    campaignName: string
    didNumber?: string
    didLabel?: string
    phoneNumbers: string[]
    preferredSchedule?: string
    velocity?: string
    notes?: string
    selectedCampaignNames?: string[]
    ivrFlow?: 'ICICI' | 'HDFC' | 'AXIS' | 'KOTAK' | 'INDUSIND'
}) {
    try {
        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) throw new Error("Unauthorized")

        const { data: profile } = await supabase.from('users').select('tenant_id, full_name').eq('id', user.id).single()
        if (!profile) throw new Error("Profile not found")

        const { data: org } = await supabase.from('organizations').select('name').eq('id', profile.tenant_id).single()
        const supabaseAdmin = getSupabaseAdmin()

        // 1. Clean & validate 10-digit Indian numbers
        const cleanNumbers: string[] = []
        for (const p of data.phoneNumbers || []) {
            const digits = String(p || '').replace(/\D/g, '').slice(-10)
            if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
                cleanNumbers.push(digits)
            }
        }
        const uniqueNumbers = Array.from(new Set(cleanNumbers))
        if (uniqueNumbers.length === 0) {
            throw new Error("No valid 10-digit phone numbers found to upload")
        }

        // 2. Wallet balance check (deferred per user instructions - deduction rules will be specified later)
        // const { data: wallet } = await supabaseAdmin
        //     .from('tenant_wallets')
        //     .select('credits_balance')
        //     .eq('tenant_id', profile.tenant_id)
        //     .maybeSingle()
        // const currentBalance = wallet?.credits_balance ?? 0
        // if (currentBalance < uniqueNumbers.length) {
        //     throw new Error(`Insufficient IVR credits. You have ${currentBalance.toLocaleString()} credits, but this upload requires ${uniqueNumbers.length.toLocaleString()} credits. Please recharge your wallet.`)
        // }

        // 3. Find tenant's allotted Ozonetel campaigns
        const campRes = await getTenantOzonetelCampaigns(profile.tenant_id, data.didNumber ? [data.didNumber] : [])
        let allCamps = campRes.campaigns || []

        let targetCampaigns: any[] = []
        if (data.selectedCampaignNames && data.selectedCampaignNames.length > 0) {
            targetCampaigns = allCamps.filter(c => data.selectedCampaignNames!.includes(c.campaignName))
        } else {
            // Default: pick RUNNING, READY, or COMPLETED campaigns; if none, all tenant campaigns
            targetCampaigns = allCamps.filter(c => c.position === 'RUNNING' || c.position === 'READY' || c.position === 'COMPLETED')
            if (targetCampaigns.length === 0 && allCamps.length > 0) {
                targetCampaigns = allCamps
            }
        }

        if (targetCampaigns.length === 0) {
            throw new Error("No active outbound IVR campaigns found for this tenant. Please contact support or ensure your campaign lines are provisioned.")
        }

        // 4. Split numbers evenly across target campaigns
        const K = targetCampaigns.length
        const baseCount = Math.floor(uniqueNumbers.length / K)
        let remainder = uniqueNumbers.length % K

        const campaignAllocations: Array<{
            campaignId: number
            campaignName: string
            displayLabel: string
            allocatedCount: number
            uploadedCount: number
            numbers: string[]
            wasRunning: boolean
            status: string
            transactionId?: string
            error?: string
        }> = []

        let startIndex = 0
        for (let i = 0; i < K; i++) {
            const count = baseCount + (remainder > 0 ? 1 : 0)
            if (remainder > 0) remainder--

            const slice = uniqueNumbers.slice(startIndex, startIndex + count)
            startIndex += count

            campaignAllocations.push({
                campaignId: Number(targetCampaigns[i].campaignId),
                campaignName: targetCampaigns[i].campaignName,
                displayLabel: targetCampaigns[i].displayLabel,
                allocatedCount: slice.length,
                uploadedCount: 0,
                numbers: slice,
                wasRunning: false,
                status: 'pending'
            })
        }

        // 5. Execute Safe Lifecycle: Flow Sync -> Stop -> Batch Upload -> Wait for Ozonetel ETL Completion -> Start

        // 5a. Ensure selected IVR Flow (ICICI, HDFC, AXIS, KOTAK, or INDUSIND) is applied to all target campaigns
        if (data.ivrFlow && ['ICICI', 'HDFC', 'AXIS', 'KOTAK', 'INDUSIND'].includes(data.ivrFlow)) {
            for (const alloc of campaignAllocations) {
                try {
                    await setCampaignIvrFlow(alloc.campaignId, data.ivrFlow as any)
                } catch (flowErr) {
                    console.warn(`Error applying ${data.ivrFlow} flow to ${alloc.campaignName}:`, flowErr)
                }
            }
        }

        // 5b. Stop any currently RUNNING target campaigns before uploading
        for (const alloc of campaignAllocations) {
            if (alloc.numbers.length === 0) continue
            try {
                const target = targetCampaigns.find(t => t.campaignName === alloc.campaignName)
                const isRunning = target?.position === 'RUNNING'
                alloc.wasRunning = isRunning
                if (isRunning) {
                    await toggleOzonetelCampaignStatus(alloc.campaignName, 'Stop', alloc.campaignId)
                    await new Promise(r => setTimeout(r, 600))
                }
            } catch (err) {
                console.warn(`Error stopping ${alloc.campaignName} before upload:`, err)
            }
        }

        // 5b. Upload batches to each campaign via CloudAgent multipart endpoint directly to ETL background processor
        const pendingTxIds: string[] = []
        for (const alloc of campaignAllocations) {
            if (alloc.numbers.length === 0) continue

            try {
                let cId = alloc.campaignId
                if (!cId) {
                    const match = allCamps.find(c => c.campaignName === alloc.campaignName)
                    cId = Number(match?.campaignId)
                    alloc.campaignId = cId
                }

                if (!cId) {
                    throw new Error(`Numeric campaignId missing for ${alloc.campaignName}`)
                }

                const upRes = await uploadContactsToCloudAgentCampaign(cId, alloc.numbers)
                alloc.uploadedCount = alloc.numbers.length
                alloc.transactionId = upRes.transactionId
                alloc.status = upRes.success ? 'uploaded' : 'failed'
                if (upRes.transactionId) {
                    pendingTxIds.push(upRes.transactionId)
                }
            } catch (err: any) {
                console.error(`Error uploading to ${alloc.campaignName}:`, err)
                alloc.status = 'error'
                alloc.error = err.message
            }
        }

        // 5c. Wait for Ozonetel's asynchronous ETL background job to complete ingestion!
        // Ozonetel automatically sets campaign position to 'READY' upon ETL completion.
        // Waiting ensures our 'Start' command fires AFTER the ETL finishes, so campaigns stay 'RUNNING'.
        if (pendingTxIds.length > 0) {
            console.log(`Waiting for Ozonetel ETL completion on ${pendingTxIds.length} transactions:`, pendingTxIds)
            await waitForUploadTransactions(pendingTxIds, 25000)
        } else {
            await new Promise(r => setTimeout(r, 3000))
        }

        // 5d. Start all allocated campaigns that received numbers
        for (const alloc of campaignAllocations) {
            if (alloc.uploadedCount > 0) {
                try {
                    await toggleOzonetelCampaignStatus(alloc.campaignName, 'Start', alloc.campaignId)
                    await new Promise(r => setTimeout(r, 800))
                } catch (startErr) {
                    console.error(`Failed to start ${alloc.campaignName} after ETL:`, startErr)
                }
            }
        }

        // 6. Credit deduction deferred (user will specify deduction rules later)
        // const { error: ledgerError } = await supabaseAdmin.from('wallet_ledger').insert({
        //     tenant_id: profile.tenant_id,
        //     credits: -uniqueNumbers.length,
        //     transaction_type: 'IVR_UPLOAD',
        //     description: `IVR Direct Broadcast Ingestion: ${uniqueNumbers.length.toLocaleString()} contacts split across ${K} campaign(s)`
        // })
        // if (ledgerError) console.error("Ledger deduction error:", ledgerError)

        // 7. Save request record in ivr_upload_requests
        const allocSummary = campaignAllocations.map(a => 
            `${a.displayLabel}: ${a.uploadedCount.toLocaleString()} / ${a.allocatedCount.toLocaleString()} contacts${a.transactionId ? ` (Tx: ${a.transactionId})` : ''}`
        ).join(' | ')

        const allocationsMeta = campaignAllocations.map(a => ({
            campaignName: a.campaignName,
            campaignId: a.campaignId,
            displayLabel: a.displayLabel,
            allocatedCount: a.allocatedCount,
            uploadedCount: a.uploadedCount,
            transactionId: a.transactionId
        }))

        const combinedNotes = [
            `[Direct Cloud Sync] ${allocSummary}`,
            data.preferredSchedule ? `[Schedule: ${data.preferredSchedule}]` : '',
            data.velocity ? `[Velocity: ${data.velocity}]` : '',
            data.notes || ''
        ].filter(Boolean).join(' ')

        const initialNotes = formatIvrMeta(combinedNotes, null, 0, allocationsMeta)
        const primaryDid = targetCampaigns[0]?.did ? String(targetCampaigns[0].did).replace(/^91/, '') : (data.didNumber || '')

        const { error: insertError } = await supabaseAdmin.from('ivr_upload_requests').insert({
            tenant_id: profile.tenant_id,
            uploaded_by: user.id,
            campaign_name: data.campaignName,
            did_number: primaryDid,
            total_contacts: uniqueNumbers.length,
            notes: initialNotes,
            status: 'uploaded'
        })
        if (insertError) console.error("ivr_upload_requests insert error:", insertError)

        // 8. Generate Excel backup files and send email report in background
        try {
            const CHUNK_SIZE = 5000
            const totalChunks = Math.ceil(uniqueNumbers.length / CHUNK_SIZE)
            const attachments: Array<{ filename: string, content: string }> = []

            const ExcelJSModule = await import('exceljs')
            const ExcelJS = (ExcelJSModule as any).default || ExcelJSModule
            const safeCampaignName = data.campaignName.replace(/[^a-zA-Z0-9_-]/g, '_')

            for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
                const start = chunkIdx * CHUNK_SIZE
                const end = Math.min(start + CHUNK_SIZE, uniqueNumbers.length)
                const batch = uniqueNumbers.slice(start, end)

                const workbook = new ExcelJS.Workbook()
                const worksheet = workbook.addWorksheet('Contacts')
                worksheet.getColumn(1).numFmt = '0'

                for (const phone of batch) {
                    worksheet.addRow([Number(phone)])
                }

                const buffer = await workbook.xlsx.writeBuffer()
                const base64Content = Buffer.from(buffer).toString('base64')

                const filename = totalChunks === 1
                    ? `${safeCampaignName}_contacts.xlsx`
                    : `${safeCampaignName}_part_${chunkIdx + 1}_of_${totalChunks}_contacts.xlsx`

                attachments.push({ filename, content: base64Content })
            }

            const { Resend } = await import('resend')
            const resend = new Resend(process.env.RESEND_API_KEY)
            await resend.emails.send({
                from: 'Hanva CRM <reports@crm.hanva.in>',
                to: 'rajpootsingh260@gmail.com',
                subject: `[Direct IVR Ingestion] ${org?.name || profile.tenant_id} - ${data.campaignName} - ${uniqueNumbers.length.toLocaleString()} contacts`,
                html: `
                    <h2>IVR Direct Campaign Ingestion Completed</h2>
                    <p><b>Tenant:</b> ${org?.name || profile.tenant_id}</p>
                    <p><b>Campaign Name:</b> ${data.campaignName}</p>
                    <p><b>Total Contacts Ingested:</b> ${uniqueNumbers.length.toLocaleString()}</p>
                    <p><b>Direct Campaign Line Allocations:</b></p>
                    <ul>
                        ${campaignAllocations.map(a => `<li><b>${a.displayLabel}</b> (${a.campaignName}): ${a.uploadedCount.toLocaleString()} contacts ingested ${a.transactionId ? `(Tx: ${a.transactionId})` : ''} - (Initial State: ${a.wasRunning ? 'RUNNING → Paused → Resumed' : 'READY → Started'})</li>`).join('')}
                    </ul>
                    <p><b>Notes:</b> ${data.notes || 'None'}</p>
                `,
                attachments
            })
        } catch (mailErr) {
            console.warn("Background email notification error (non-blocking):", mailErr)
        }

        return {
            success: true,
            totalContacts: uniqueNumbers.length,
            campaignAllocations: campaignAllocations.map(a => ({
                campaignName: a.campaignName,
                displayLabel: a.displayLabel,
                uploadedCount: a.uploadedCount,
                transactionId: a.transactionId
            }))
        }
    } catch (e: any) {
        console.error("Direct IVR Campaign Upload Error:", e)
        return { success: false, error: e.message }
    }
}

/**
 * Fetch live Ozonetel Upload Status transaction ledger
 */
export async function getOzonetelUploadStatusAction() {
    try {
        const list = await getCloudAgentUploadStatus()
        return { success: true, data: list.slice(0, 30) }
    } catch (e: any) {
        console.error("getOzonetelUploadStatusAction error:", e)
        return { success: false, error: e.message, data: [] }
    }
}

function toOzonetelDateTime(dateStrOrObj: string | Date, isEndOfDay: boolean = false): string {
    const d = new Date(dateStrOrObj)
    const istOffset = 5.5 * 60 * 60 * 1000
    const istDate = new Date(d.getTime() + istOffset)
    const yyyy = istDate.getUTCFullYear()
    const mm = String(istDate.getUTCMonth() + 1).padStart(2, '0')
    const dd = String(istDate.getUTCDate()).padStart(2, '0')
    if (isEndOfDay) {
        return `${yyyy}-${mm}-${dd} 23:59:59`
    }
    const hh = String(istDate.getUTCHours()).padStart(2, '0')
    const min = String(istDate.getUTCMinutes()).padStart(2, '0')
    const ss = String(istDate.getUTCSeconds()).padStart(2, '0')
    return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`
}

/**
 * Fetches combined live dialer analytics across all allocated sub-campaigns for a specific broadcast.
 * Aggregates Total Uploaded, Dialed, Connected, and Failed counts from Ozonetel during that broadcast's timeframe.
 */
export async function getBroadcastAggregatedAnalytics(requestId: string, isInternal: boolean = false) {
    try {
        if (!isInternal) {
            try {
                const supabase = await createClient()
                const { data: { user } } = await supabase.auth.getUser()
                if (!user) throw new Error("Unauthorized")
            } catch (authErr: any) {
                // If called outside request context without isInternal, rethrow unless internal fallback
                if (!isInternal) throw authErr
            }
        }

        const supabaseAdmin = getSupabaseAdmin()
        const { data: req, error } = await supabaseAdmin
            .from('ivr_upload_requests')
            .select('*')
            .eq('id', requestId)
            .single()

        if (error || !req) throw new Error("Broadcast record not found")

        const meta = parseIvrMeta(req.notes)

        // 1. Resolve Target Campaigns for this broadcast
        let targetCampaignNames: string[] = []
        let allocationMap: Record<string, { displayLabel?: string, allocatedCount: number, txId?: string }> = {}

        // 1a. Check structured allocations if stored in meta
        if (meta.allocations && meta.allocations.length > 0) {
            for (const a of meta.allocations) {
                targetCampaignNames.push(a.campaignName)
                allocationMap[a.campaignName] = {
                    displayLabel: a.displayLabel,
                    allocatedCount: a.allocatedCount || 0,
                    txId: a.transactionId
                }
            }
        }

        // 1b. Fallback: Parse notes for [Direct Cloud Sync] or [Direct Ozonetel Sync] labels
        const hasSyncPart = meta.user_note.includes('[Direct Cloud Sync]') || meta.user_note.includes('[Direct Ozonetel Sync]')
        if (targetCampaignNames.length === 0 && hasSyncPart) {
            const syncPrefix = meta.user_note.includes('[Direct Cloud Sync]') ? '[Direct Cloud Sync]' : '[Direct Ozonetel Sync]'
            const syncPart = meta.user_note.split(syncPrefix)[1]?.split('[')[0] || ''
            const { campaigns: tCamps } = await getTenantOzonetelCampaigns(req.tenant_id, req.did_number ? [req.did_number] : [])
            const matched: any[] = []
            for (const c of tCamps || []) {
                if (syncPart.includes(c.campaignName) || (c.did && syncPart.includes(c.did))) {
                    matched.push(c)
                }
            }
            const segs = syncPart.split('|')
            for (const c of matched) {
                targetCampaignNames.push(c.campaignName)
                let parsedCount: number | null = null
                let parsedTx: string | undefined = undefined
                const cDid = c.did || ''
                for (const seg of segs) {
                    if ((cDid && seg.includes(cDid)) || seg.includes(c.campaignName)) {
                        const countMatch = seg.match(/:\s*([\d,]+)\s*\/\s*([\d,]+)\s*contacts/i) || seg.match(/:\s*([\d,]+)/)
                        if (countMatch) {
                            parsedCount = parseInt(countMatch[1].replace(/,/g, ''), 10)
                        }
                        const txMatch = seg.match(/Tx:\s*(\d+)/i)
                        if (txMatch) {
                            parsedTx = txMatch[1]
                        }
                        break
                    }
                }

                allocationMap[c.campaignName] = {
                    displayLabel: c.displayLabel,
                    allocatedCount: parsedCount || Math.round(req.total_contacts / Math.max(1, matched.length)),
                    txId: parsedTx
                }
            }
        }

        // 1c. Fallback: Query all tenant outbound campaigns
        if (targetCampaignNames.length === 0) {
            const { campaigns: tCamps } = await getTenantOzonetelCampaigns(req.tenant_id, req.did_number ? [req.did_number] : [])
            const activeCamps = (tCamps || []).filter((c: any) => c.position === 'RUNNING' || c.position === 'READY' || c.position === 'COMPLETED')
            const list = activeCamps.length > 0 ? activeCamps : (tCamps || []).slice(0, 4)
            for (const c of list) {
                targetCampaignNames.push(c.campaignName)
                allocationMap[c.campaignName] = {
                    displayLabel: c.displayLabel,
                    allocatedCount: Math.round(req.total_contacts / Math.max(1, list.length))
                }
            }
        }

        // 2. Determine timeframe for call aggregation
        const cleanTenantId = (req.tenant_id || '').toLowerCase()
        const createdAt = new Date(req.created_at)
        const { data: nextReq } = await supabaseAdmin
            .from('ivr_upload_requests')
            .select('created_at')
            .eq('tenant_id', req.tenant_id)
            .gt('created_at', req.created_at)
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle()

        const fromTime = toOzonetelDateTime(createdAt)
        const toTime = nextReq ? toOzonetelDateTime(nextReq.created_at) : toOzonetelDateTime(new Date(), true)

        // 3. Fetch Ozonetel Campaign Productivity Report
        let ozReports: OzonetelProductivityReportItem[] = []
        try {
            ozReports = await fetchCampaignProductivityReport(fromTime, toTime)
        } catch (repErr) {
            console.warn("fetchCampaignProductivityReport warning:", repErr)
        }

        // 4. Fetch live campaign positions from CloudAgent
        let caCampaigns: any[] = []
        try {
            caCampaigns = await fetchCloudAgentOutboundCampaigns()
        } catch (caErr) {
            console.warn("fetchCloudAgentOutboundCampaigns warning:", caErr)
        }

        // 5. Fetch exact leads converted in CRM during this broadcast window
        let leadsQuery = supabaseAdmin
            .from('leads')
            .select('id, name, phone, notes, created_at')
            .eq('tenant_id', req.tenant_id)
            .gte('created_at', req.created_at)
            .or('name.ilike.%IVR%,notes.ilike.%IVR%')

        if (nextReq) {
            leadsQuery = leadsQuery.lt('created_at', nextReq.created_at)
        }
        const { data: convertedLeadRows } = await leadsQuery
        const convertedLeads = Array.isArray(convertedLeadRows) ? convertedLeadRows.length : (meta.leads_count || 0)

        // 6. Aggregate metrics across all allocated sub-campaigns (using live call stats fallback if batch reports are pending)
        const subCampaigns = await Promise.all(targetCampaignNames.map(async (cName) => {
            const rep = ozReports.find(r => r.campaignName === cName)
            const alloc = allocationMap[cName]
            const live = caCampaigns.find(c => c.campaignName === cName || (c.did && alloc?.displayLabel?.includes(c.did)))

            let dialed = rep ? parseInt(rep.totalCalls, 10) || 0 : 0
            let connected = rep ? parseInt(rep.totalConnectedCalls, 10) || 0 : 0
            let failed = rep ? parseInt(rep.totalAbandonedCalls, 10) || 0 : 0
            let rate = dialed > 0 ? ((connected / dialed) * 100).toFixed(1) + '%' : '0.0%'
            let avgTalkTime = rep?.avgCallTalkTime || '--'

            // If Ozonetel hourly batch report is empty (calls happening live today), query liveReportApi apiId 1045
            if (dialed === 0 && live?.campaignId) {
                try {
                    const liveStats = await fetchCloudAgentLiveCampaignStats(
                        live.campaignId,
                        fromTime,
                        toTime,
                        50000
                    )
                    if (liveStats.dialed > 0) {
                        dialed = liveStats.dialed
                        connected = liveStats.connected
                        failed = liveStats.failed
                        rate = liveStats.connectionRate
                        avgTalkTime = liveStats.avgTalkTime
                    }
                } catch (liveErr) {
                    console.warn(`fetchCloudAgentLiveCampaignStats failed for ${cName}:`, liveErr)
                }
            }

            // Count leads attributed specifically to this campaign
            const campaignLeadsCount = (convertedLeadRows || []).filter((l: any) => {
                const note = l.notes || ''
                return note.includes(cName) || (alloc?.displayLabel && note.includes(alloc.displayLabel))
            }).length

            return {
                campaignName: cName,
                displayLabel: alloc?.displayLabel || cName
                    .replace(new RegExp('_?' + cleanTenantId, 'i'), '')
                    .replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, '')
                    .replace(/^IVRBlast_?/i, '')
                    .trim() || cName,
                allocatedCount: alloc?.allocatedCount || 0,
                dialed,
                connected,
                failed,
                connectionRate: rate,
                convertedLeads: campaignLeadsCount,
                avgTalkTime,
                avgPickupTime: rep?.avgCallPickupTime || '--',
                position: live?.position || 'READY',
                transactionId: alloc?.txId
            }
        }))

        let totalDialed = 0
        let totalConnected = 0
        let totalFailed = 0

        for (const sub of subCampaigns) {
            totalDialed += sub.dialed
            totalConnected += sub.connected
            totalFailed += sub.failed
        }

        const overallConnectionRate = totalDialed > 0 ? ((totalConnected / totalDialed) * 100).toFixed(1) + '%' : '0.0%'
        const overallConversionRate = totalConnected > 0 ? ((convertedLeads / totalConnected) * 100).toFixed(1) + '%' : '0.0%'

        return {
            success: true,
            broadcast: {
                id: req.id,
                campaignName: req.campaign_name,
                didNumber: req.did_number,
                totalContacts: req.total_contacts,
                createdAt: req.created_at,
                status: req.status
            },
            timeframe: {
                fromTime,
                toTime
            },
            totals: {
                totalContacts: req.total_contacts,
                totalDialed,
                totalConnected,
                callStartCount: totalConnected, // 1:1 match: connected calls == CALL_START checkpoint count
                totalFailed,
                connectionRate: overallConnectionRate,
                convertedLeads,
                conversionRate: overallConversionRate,
                pendingToDial: Math.max(0, req.total_contacts - totalDialed)
            },
            subCampaigns
        }
    } catch (e: any) {
        console.error("getBroadcastAggregatedAnalytics error:", e)
        return { success: false, error: e.message }
    }
}

/**
 * Effective cut-off timestamp for new CALL_START checkpoint credit consumption rule.
 * As instructed: do NOT change today's existing credit consumption.
 * Any upload request created strictly AFTER this cut-off time will calculate and deduct
 * credits based on the new CALL_START checkpoint count rule.
 */
const CALL_START_RULE_EFFECTIVE_TIME = new Date('2026-11-16T12:15:00.000Z') // 17:45 IST, 16 Nov 2026

/**
 * Effective cut-off timestamp for new 1.55 credits per connected call rate.
 * Any campaign created strictly ON or AFTER 24 Nov 2026 11:15 IST (2026-11-24T05:45:00.000Z)
 * will be charged at 1.55 credits per connected call.
 * Previous campaigns retain their earlier rate (1.38 credits).
 */
const RATE_1_55_EFFECTIVE_TIME = new Date('2026-11-24T05:45:00.000Z') // 11:15 IST, 24 Nov 2026

/**
 * Automatically settles credit consumption for an IVR broadcast upon completion.
 * Rate: 1.55 credits per connected call (CALL_START checkpoint) for campaigns created on/after 24 Nov 2026.
 * (Legacy campaigns retain original 1.38 rate).
 * Deducts credits and logs in wallet_ledger with transaction_type: 'IVR_CAMPAIGN_CONSUMPTION'.
 * Idempotent: checks wallet_ledger reference_id before deducting to prevent duplicate billing.
 * Note: Formula / multiplier calculation details are strictly not disclosed in description or frontend.
 */
const settlingIvrRequests = new Set<string>()

export async function settleIvrCampaignCredits(
    uploadRequestId: string,
    options?: { allowAdjustment?: boolean }
): Promise<{
    success: boolean
    settled: boolean
    connectedCalls?: number
    callStartCount?: number
    creditsDeducted?: number
    error?: string
}> {
    if (!uploadRequestId) return { success: false, settled: false, error: 'Request ID required' }
    noStore()
    if (settlingIvrRequests.has(uploadRequestId)) {
        return { success: true, settled: true, error: 'Settlement already in progress' }
    }
    settlingIvrRequests.add(uploadRequestId)
    try {
        const supabaseAdmin = getSupabaseAdmin()

        // 1. Fetch request info
        const { data: req, error: reqErr } = await supabaseAdmin
            .from('ivr_upload_requests')
            .select('id, tenant_id, campaign_name, created_at, status')
            .eq('id', uploadRequestId)
            .single()

        if (reqErr || !req) return { success: false, settled: false, error: reqErr?.message || 'Request not found' }

        // 2. Idempotency Check across initial consumption + any trailing true-up adjustments
        const { data: existingRows, error: existingErr } = await supabaseAdmin
            .from('wallet_ledger')
            .select('id, credits, transaction_type')
            .eq('reference_id', uploadRequestId)
            .in('transaction_type', ['IVR_CAMPAIGN_CONSUMPTION', 'IVR_CAMPAIGN_ADJUSTMENT'])

        if (existingErr) throw existingErr

        const hasInitialConsumption = (existingRows || []).some((r: any) => r.transaction_type === 'IVR_CAMPAIGN_CONSUMPTION')
        const alreadyBilled = (existingRows || []).reduce((sum: number, r: any) => sum + Math.abs(Number(r.credits || 0)), 0)

        if (hasInitialConsumption && !options?.allowAdjustment) {
            return {
                success: true,
                settled: true,
                creditsDeducted: alreadyBilled,
                error: 'Already settled'
            }
        }

        // 3. Compute connected calls using getBroadcastAggregatedAnalytics (internal = true to bypass cookies)
        const analytics = await getBroadcastAggregatedAnalytics(uploadRequestId, true)
        if (!analytics.success || !analytics.totals) {
            return { success: false, settled: false, error: analytics.error || 'Failed to fetch broadcast analytics' }
        }

        const reqCreatedAt = new Date(req.created_at)
        const isNewCallStartRule = reqCreatedAt >= CALL_START_RULE_EFFECTIVE_TIME
        const isRate155 = reqCreatedAt >= RATE_1_55_EFFECTIVE_TIME
        const ratePerConnectedCall = isRate155 ? 1.55 : 1.38

        // Connected calls represent the exact CALL_START checkpoint count in Ozonetel
        const callStartCount = analytics.totals.totalConnected || 0
        if (callStartCount <= 0) {
            console.log(`[IVR Settlement] Request ${req.id} (${req.campaign_name}): 0 CALL_START / connected calls detected. Skipping deduction.`)
            return { success: true, settled: false, connectedCalls: 0, callStartCount: 0, creditsDeducted: 0 }
        }

        // 4. Rate: every CALL_START connected call * ratePerConnectedCall (rounded)
        const totalExpectedCredits = Math.round(callStartCount * ratePerConnectedCall)
        const creditsToDeduct = hasInitialConsumption
            ? totalExpectedCredits - alreadyBilled
            : totalExpectedCredits

        if (creditsToDeduct <= 0) {
            return {
                success: true,
                settled: true,
                connectedCalls: callStartCount,
                callStartCount,
                creditsDeducted: 0,
                error: 'Already settled'
            }
        }

        const txType = hasInitialConsumption ? 'IVR_CAMPAIGN_ADJUSTMENT' : 'IVR_CAMPAIGN_CONSUMPTION'
        const desc = hasInitialConsumption
            ? `IVR Campaign Settlement Adjustment: ${req.campaign_name || 'Broadcast'} (${callStartCount} final calls)`
            : `IVR Campaign: ${req.campaign_name || 'Broadcast'}`

        // 5. Insert ledger deduction (database trigger automatically debits tenant_wallets)
        const { error: ledgerError } = await supabaseAdmin.from('wallet_ledger').insert({
            tenant_id: req.tenant_id,
            credits: -creditsToDeduct,
            transaction_type: txType,
            description: desc,
            reference_id: req.id
        })

        if (ledgerError) {
            if ((ledgerError as any).code === '23505') {
                return { success: true, settled: true, creditsDeducted: creditsToDeduct, error: 'Already settled' }
            }
            throw ledgerError
        }

        console.log(`🪙 [IVR Settlement ${txType} ${isRate155 ? 'RATE 1.55' : isNewCallStartRule ? 'NEW CALL_START RULE' : 'LEGACY'}] Settled campaign ${req.id} (${req.campaign_name}): ${callStartCount} CALL_START calls @ ${ratePerConnectedCall}/call -> Deducted ${creditsToDeduct} credits`)

        // Apply gradual 1,000-1,500 recovery installment on future broadcasts if tenant has an active recovery plan
        if (!hasInitialConsumption) {
            await applyGradualRecoveryInstallment(supabaseAdmin, req).catch((recErr) => {
                console.warn(`[IVR Recovery] Installment skipped for ${req.id}:`, recErr)
            })
        }

        // Check if balance is now negative, and trigger automated WhatsApp reminder (Option 2 with 24h anti-spam rate limiting)
        try {
            const { data: updatedWallet } = await supabaseAdmin
                .from('tenant_wallets')
                .select('credits_balance')
                .eq('tenant_id', req.tenant_id)
                .maybeSingle()

            if (updatedWallet && updatedWallet.credits_balance < 0) {
                const { sendTenantLowBalanceAlert } = await import('@/app/actions/whatsapp-billing-alerts')
                sendTenantLowBalanceAlert(req.tenant_id).catch((alertErr) => {
                    console.warn(`[IVR Settlement] WhatsApp low balance alert deferred error:`, alertErr)
                })
            }
        } catch (e) {
            console.warn(`[IVR Settlement] Balance alert check error:`, e)
        }

        return {
            success: true,
            settled: true,
            connectedCalls: callStartCount,
            callStartCount,
            creditsDeducted: creditsToDeduct
        }
    } catch (err: any) {
        console.error("settleIvrCampaignCredits error:", err)
        return { success: false, settled: false, error: err.message }
    } finally {
        settlingIvrRequests.delete(uploadRequestId)
    }
}

const RECOVERY_PLAN_EFFECTIVE_TIME = new Date('2026-12-05T04:45:00.000Z') // 10:15 IST, 5 Dec 2026

async function applyGradualRecoveryInstallment(
    supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
    req: { id: string; tenant_id: string; campaign_name?: string | null; created_at: string }
): Promise<number> {
    if (!req?.created_at || new Date(req.created_at) < RECOVERY_PLAN_EFFECTIVE_TIME) return 0

    const { data: org } = await supabaseAdmin
        .from('organizations')
        .select('workflow_triggers')
        .eq('id', req.tenant_id)
        .maybeSingle()

    const plan = (org?.workflow_triggers as any)?.ivr_recovery_plan
    const totalTarget = Number(plan?.totalTarget || 0)
    if (!plan || totalTarget <= 0) return 0

    // Ensure at most one recovery installment per broadcast
    const { data: existingForBroadcast } = await supabaseAdmin
        .from('wallet_ledger')
        .select('id')
        .eq('reference_id', req.id)
        .eq('transaction_type', 'IVR_BILLING_RECOVERY')
        .limit(1)

    if (existingForBroadcast && existingForBroadcast.length > 0) return 0

    // Sum total recovered across all prior broadcasts for this tenant
    const { data: recoveredRows } = await supabaseAdmin
        .from('wallet_ledger')
        .select('credits')
        .eq('tenant_id', req.tenant_id)
        .eq('transaction_type', 'IVR_BILLING_RECOVERY')

    const recoveredSoFar = (recoveredRows || []).reduce(
        (sum: number, r: any) => sum + Math.abs(Number(r.credits || 0)),
        0
    )
    const remaining = Math.max(0, totalTarget - recoveredSoFar)
    if (remaining <= 0) return 0

    const configuredSlice = Number(plan.installmentCredits || 1250)
    let installment = remaining <= 1500 ? remaining : Math.min(1500, Math.max(1000, configuredSlice))
    if (installment <= 0) return 0

    const { error } = await supabaseAdmin.from('wallet_ledger').insert({
        tenant_id: req.tenant_id,
        credits: -installment,
        transaction_type: 'IVR_BILLING_RECOVERY',
        description: `IVR Campaign Usage Adjustment: ${req.campaign_name || 'Broadcast'}`,
        reference_id: req.id,
    })

    if (error) throw error
    console.log(`🔄 [IVR Recovery] Applied gradual recovery -${installment} credits for tenant ${req.tenant_id} on broadcast ${req.id} (remaining after: ${remaining - installment})`)
    return installment
}

const AUTO_ADJUSTMENT_FLOOR_ISO = '2026-12-04T00:00:00.000Z'

/**
 * Cron-safe lifecycle reconciliation:
 * 1) Completes 'running' / 'uploaded' broadcasts ONLY when Ozonetel confirms no matched campaign is RUNNING.
 * 2) Performs idempotent initial settlement or positive true-up adjustment for recent (last 72h, from Dec 4 onward) completed broadcasts.
 */
export async function reconcileActiveIvrCampaigns(): Promise<{
    completedCount: number
    settledCount: number
    adjustedCount: number
}> {
    noStore()
    const supabaseAdmin = getSupabaseAdmin()
    const now = Date.now()
    const since72h = new Date(now - 72 * 60 * 60 * 1000).toISOString()
    const completedSince = since72h > AUTO_ADJUSTMENT_FLOOR_ISO ? since72h : AUTO_ADJUSTMENT_FLOOR_ISO

    const [activeRes, completedRes, caCampaigns] = await Promise.all([
        supabaseAdmin
            .from('ivr_upload_requests')
            .select('id, tenant_id, campaign_name, did_number, notes, status, created_at')
            .in('status', ['running', 'uploaded'])
            .gte('created_at', since72h),
        supabaseAdmin
            .from('ivr_upload_requests')
            .select('id, tenant_id, campaign_name, created_at')
            .eq('status', 'completed')
            .gte('created_at', completedSince),
        fetchCloudAgentOutboundCampaigns().catch(() => [])
    ])

    let completedCount = 0
    let settledCount = 0
    let adjustedCount = 0

    for (const req of activeRes.data || []) {
        const meta = parseIvrMeta(req.notes)
        if (!shouldAutoCompleteIvrRequest(req, meta, caCampaigns, now)) continue

        const { data: updated } = await supabaseAdmin
            .from('ivr_upload_requests')
            .update({ status: 'completed' })
            .eq('id', req.id)
            .eq('status', req.status)
            .select('id')
            .maybeSingle()

        if (updated) {
            completedCount++
            const res = await settleIvrCampaignCredits(req.id)
            if (res.settled && (res.creditsDeducted || 0) > 0) settledCount++
        }
    }

    for (const req of completedRes.data || []) {
        const res = await settleIvrCampaignCredits(req.id, { allowAdjustment: true })
        if (res.settled && (res.creditsDeducted || 0) > 0 && res.error !== 'Already settled') {
            adjustedCount++
        }
    }

    return { completedCount, settledCount, adjustedCount }
}
