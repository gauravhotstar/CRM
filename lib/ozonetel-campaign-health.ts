import { createClient } from "@supabase/supabase-js"
import {
    fetchCloudAgentOutboundCampaigns,
    setCloudAgentCampaignPosition,
    setOzonetelCampaignStatus,
    fetchCloudAgentLiveCampaignStats,
    CloudAgentCampaign
} from "./ozonetel-cloudagent"
import * as fs from "fs"

const WATCHDOG_STATE_FILE = "/tmp/campaign_watchdog_state.json"
const WATCHDOG_JOB_FILE = "/tmp/campaign_watchdog_active_job.json"

export interface CampaignHealthItem {
    campaignId: number
    campaignName: string
    did: string
    allocatedContacts: number
    dialedToday: number
    connectedToday: number
    failedToday: number
    pendingCalls: number
    freshLeadsToday: number
    lastCallTime?: string
    minutesSinceLastCall?: number
    isActivelyDialing: boolean
    isDepleted: boolean
    depletionReason?: string
}

export interface WatchdogCycleResult {
    success: boolean
    timestamp: number
    isoTime: string
    totalRunning: number
    totalDialedAcrossRunning: number
    totalCallsLoggedToday: number
    stoppedDepletedCampaigns: { id: number; name: string; reason: string }[]
    remainingActiveCampaigns: { id: number; name: string; pendingCalls: number }[]
    actionTaken: 'NO_ACTION' | 'PRUNED_DEPLETED' | 'REBOOT_TRIGGERED' | 'MONITORING_INITIALIZED'
    status: 'HEALTHY' | 'STALLED_REBOOTED' | 'DEPLETED_PRUNED' | 'WAITING_5MIN_EVALUATION'
    details: string
    callDeltaLast5Min?: number
}

function getSupabaseAdmin() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://cbmhlitlseurjpgnsnve.supabase.co"
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ""
    return createClient(url, key)
}

function getMinutesSinceLastCall(lastCallTimeStr?: string): number {
    if (!lastCallTimeStr) return 9999
    // Ozonetel times are in IST (UTC+05:30), formatted YYYY-MM-DD HH:mm:ss
    const cleaned = lastCallTimeStr.trim().replace(' ', 'T')
    const date = new Date(cleaned.includes('+') ? cleaned : `${cleaned}+05:30`)
    if (isNaN(date.getTime())) return 9999
    const diffMs = Date.now() - date.getTime()
    return Math.max(0, Math.round(diffMs / 60000))
}

function getStartOfTodayIST(): string {
    const now = new Date()
    const istOffset = 5.5 * 60 * 60 * 1000
    const nowIST = new Date(now.getTime() + istOffset)
    nowIST.setUTCHours(0, 0, 0, 0)
    return new Date(nowIST.getTime() - istOffset).toISOString()
}

/**
 * Reads previous watchdog state snapshot from disk cache
 */
export function getWatchdogState(): any | null {
    try {
        if (fs.existsSync(WATCHDOG_STATE_FILE)) {
            return JSON.parse(fs.readFileSync(WATCHDOG_STATE_FILE, "utf8"))
        }
    } catch {}
    return null
}

/**
 * Saves current watchdog state snapshot to disk cache
 */
export function saveWatchdogState(state: any): void {
    try {
        fs.writeFileSync(WATCHDOG_STATE_FILE, JSON.stringify(state, null, 2))
    } catch (err) {
        console.warn("Failed to write watchdog state:", err)
    }
}

/**
 * Dual dispatch to stop a campaign in both Ozonetel CloudAgent Portal and CCaaS API
 */
export async function stopCampaignDual(campaignId: number, campaignName: string) {
    const results = await Promise.allSettled([
        setCloudAgentCampaignPosition(campaignId, 'stop'),
        setOzonetelCampaignStatus(campaignName, 'Stop')
    ])
    console.log(`[Watchdog] STOP command dispatched for ${campaignName} (${campaignId})`)
    return results
}

/**
 * Dual dispatch to start a campaign in both Ozonetel CloudAgent Portal and CCaaS API
 */
export async function startCampaignDual(campaignId: number, campaignName: string) {
    const results = await Promise.allSettled([
        setCloudAgentCampaignPosition(campaignId, 'start'),
        setOzonetelCampaignStatus(campaignName, 'Start')
    ])
    console.log(`[Watchdog] START command dispatched for ${campaignName} (${campaignId})`)
    return results
}

/**
 * Gathers in-depth real-time health across all running outbound campaigns.
 */
export async function inspectRunningCampaignsHealth(): Promise<{
    runningCampaigns: CampaignHealthItem[]
    totalDialedToday: number
    totalCallsLoggedToday: number
    allOutboundCount: number
}> {
    const supabaseAdmin = getSupabaseAdmin()
    const startOfTodayISO = getStartOfTodayIST()
    const todayStr = new Date().toISOString().slice(0, 10)

    // 1. Fetch all outbound campaigns from CloudAgent
    const allCamps = await fetchCloudAgentOutboundCampaigns()
    const runningCamps = allCamps.filter(c => c.position === 'RUNNING' && c.campaignType !== 'InBound')

    // 2. Fetch today's upload requests to map contact allocations
    const { data: uploads } = await supabaseAdmin
        .from('ivr_upload_requests')
        .select('id, campaign_name, status, total_contacts, did_number, notes, created_at')
        .gte('created_at', startOfTodayISO)
        .order('created_at', { ascending: false })

    // 3. Query total call logs logged in CRM today
    const { count: totalCallsLoggedToday } = await supabaseAdmin
        .from('call_logs')
        .select('*', { count: 'exact', head: true })
        .gte('created_at', startOfTodayISO)

    // 4. Fetch live call stats and fresh leads for each running campaign
    let totalDialedToday = 0
    const healthList: CampaignHealthItem[] = []

    for (const camp of runningCamps) {
        const campId = Number(camp.campaignId)
        if (!campId) continue

        // Fetch live stats from Ozonetel API
        let dialed = 0
        let connected = 0
        let failed = 0
        let lastCallTime: string | undefined = undefined
        try {
            const liveStats = await fetchCloudAgentLiveCampaignStats(campId, `${todayStr} 00:00:00`, `${todayStr} 23:59:59`, 50000)
            dialed = liveStats.dialed || 0
            connected = liveStats.connected || 0
            failed = liveStats.failed || 0
            lastCallTime = liveStats.lastCallTime
        } catch (e) {
            console.warn(`[Watchdog] Error fetching live stats for ${camp.campaignName}:`, e)
        }

        totalDialedToday += dialed

        const minutesSinceLastCall = getMinutesSinceLastCall(lastCallTime)
        const isActivelyDialing = minutesSinceLastCall <= 15

        // Estimate allocated contacts from today's uploads
        let allocatedContacts = 0
        for (const u of (uploads || [])) {
            const uNotes = u.notes || ''
            const uCamp = u.campaign_name || ''
            const cleanDid = camp.did ? String(camp.did).replace(/\D/g, '').slice(-10) : ''

            if (uNotes.includes(camp.campaignName) || (cleanDid && uNotes.includes(cleanDid)) || uCamp === camp.campaignName) {
                // Try to extract exact count e.g. "3,262 / 3,262 contacts"
                const reg = new RegExp(`${cleanDid}[^:]*:\\s*([0-9,]+)\\s*/\\s*([0-9,]+)`, 'i')
                const m = uNotes.match(reg)
                if (m && m[1]) {
                    allocatedContacts = parseInt(m[1].replace(/,/g, ''), 10)
                } else if (u.total_contacts) {
                    allocatedContacts = u.total_contacts
                }
                break
            }
        }

        // Count fresh uncontacted leads generated today for this campaign
        let freshLeadsToday = 0
        try {
            const { count: flCount } = await supabaseAdmin
                .from('leads')
                .select('*', { count: 'exact', head: true })
                .ilike('notes', `%${camp.campaignName.slice(0, 20)}%`)
                .eq('status', 'new')
                .gte('created_at', startOfTodayISO)
            freshLeadsToday = flCount || 0
        } catch {}

        const pendingCalls = Math.max(0, allocatedContacts - dialed)
        
        let isDepleted = false
        let depletionReason = ''

        if (isActivelyDialing) {
            // NEVER deplete an actively dialing campaign!
            isDepleted = false
        } else if (allocatedContacts > 0 && pendingCalls <= 0 && freshLeadsToday === 0) {
            isDepleted = true
            depletionReason = `All ${allocatedContacts} contacts dialed (0 pending), idle for ${minutesSinceLastCall}m, and 0 fresh leads.`
        } else if (allocatedContacts === 0 && dialed === 0 && freshLeadsToday === 0 && minutesSinceLastCall > 60) {
            isDepleted = true
            depletionReason = `Zero dials today and inactive for over 1 hour.`
        }

        healthList.push({
            campaignId: campId,
            campaignName: camp.campaignName,
            did: camp.did,
            allocatedContacts,
            dialedToday: dialed,
            connectedToday: connected,
            failedToday: failed,
            pendingCalls,
            freshLeadsToday,
            lastCallTime,
            minutesSinceLastCall,
            isActivelyDialing,
            isDepleted,
            depletionReason
        })
    }

    return {
        runningCampaigns: healthList,
        totalDialedToday,
        totalCallsLoggedToday: totalCallsLoggedToday || 0,
        allOutboundCount: allCamps.length
    }
}

/**
 * Sequential Reboot / Circuit Breaker:
 * 1. Stops all running campaigns
 * 2. Waits for 60 seconds (1 minute cooldown)
 * 3. Starts all valid campaigns one by one with a 3-second stagger
 */
export async function executeCircuitBreakerReboot(
    campaignsToRestart: { campaignId: number; campaignName: string }[],
    onProgress?: (msg: string) => void
): Promise<{ success: boolean; durationSeconds: number; restartedCount: number }> {
    const startTime = Date.now()
    const log = (msg: string) => {
        console.log(`[Watchdog Reboot] ${msg}`)
        if (onProgress) onProgress(msg)
    }

    log(`[Phase 1/3] Stopping ${campaignsToRestart.length} running campaign(s)...`)
    for (const c of campaignsToRestart) {
        try {
            await stopCampaignDual(c.campaignId, c.campaignName)
            await new Promise(r => setTimeout(r, 600))
        } catch (err) {
            console.error(`Error stopping ${c.campaignName}:`, err)
        }
    }

    log(`[Phase 2/3] Telephony line flush: Cooldown for 60 seconds (clearing SIP trunks & dialer queue)...`)
    await new Promise(r => setTimeout(r, 60000))

    log(`[Phase 3/3] Sequentially starting ${campaignsToRestart.length} campaign(s) one-by-one (3s stagger)...`)
    let restarted = 0
    for (let i = 0; i < campaignsToRestart.length; i++) {
        const c = campaignsToRestart[i]
        try {
            log(`Starting campaign ${i + 1}/${campaignsToRestart.length}: ${c.campaignName}...`)
            await startCampaignDual(c.campaignId, c.campaignName)
            restarted++
            if (i < campaignsToRestart.length - 1) {
                await new Promise(r => setTimeout(r, 3000))
            }
        } catch (err) {
            console.error(`Error starting ${c.campaignName}:`, err)
        }
    }

    const durationSeconds = Math.round((Date.now() - startTime) / 1000)
    log(`Circuit breaker reboot finished in ${durationSeconds}s. Restarted ${restarted} campaign(s).`)

    return {
        success: true,
        durationSeconds,
        restartedCount: restarted
    }
}

/**
 * Main Watchdog Engine:
 * - Prunes depleted campaigns (0 pending calls & 0 fresh leads).
 * - Tracks 5-minute call progress.
 * - Triggers circuit breaker reboot if calls are stalled.
 */
export async function runCampaignHealthWatchdog(options?: {
    forceReboot?: boolean
    autoPrune?: boolean
}): Promise<WatchdogCycleResult> {
    const now = Date.now()
    const isoTime = new Date().toISOString()
    const autoPrune = options?.autoPrune !== false
    const forceReboot = Boolean(options?.forceReboot)

    console.log(`[Watchdog] Executing health check cycle at ${isoTime}...`)

    // 1. Inspect live campaigns
    const { runningCampaigns, totalDialedToday, totalCallsLoggedToday } = await inspectRunningCampaignsHealth()

    const stoppedDepleted: { id: number; name: string; reason: string }[] = []
    const remainingToRun: { campaignId: number; campaignName: string }[] = []

    // 2. Identify and stop depleted campaigns (0 pending calls & 0 fresh leads)
    for (const c of runningCampaigns) {
        if (c.isDepleted) {
            if (autoPrune) {
                console.log(`[Watchdog] Pruning exhausted campaign ${c.campaignName} (0 pending calls, 0 fresh leads)...`)
                await stopCampaignDual(c.campaignId, c.campaignName)
                stoppedDepleted.push({
                    id: c.campaignId,
                    name: c.campaignName,
                    reason: c.depletionReason || "0 pending calls and 0 fresh leads"
                })
            }
        } else {
            remainingToRun.push({
                campaignId: c.campaignId,
                campaignName: c.campaignName
            })
        }
    }

    // 3. Check 5-minute call progression against cached snapshot
    const prevState = getWatchdogState()
    let actionTaken: WatchdogCycleResult['actionTaken'] = stoppedDepleted.length > 0 ? 'PRUNED_DEPLETED' : 'NO_ACTION'
    let status: WatchdogCycleResult['status'] = stoppedDepleted.length > 0 ? 'DEPLETED_PRUNED' : 'HEALTHY'
    let details = `Inspected ${runningCampaigns.length} running campaign(s). Active calls logged today: ${totalCallsLoggedToday}.`
    let callDelta: number | undefined

    if (forceReboot) {
        // Manual override: immediate full reboot requested
        console.log(`[Watchdog] Force reboot requested by admin. Initiating circuit breaker flush...`)
        const rebootTargets = remainingToRun.length > 0 ? remainingToRun : runningCampaigns.map(c => ({ campaignId: c.campaignId, campaignName: c.campaignName }))
        await executeCircuitBreakerReboot(rebootTargets)
        actionTaken = 'REBOOT_TRIGGERED'
        status = 'STALLED_REBOOTED'
        details = `Admin forced circuit-breaker reboot on ${rebootTargets.length} campaign(s). Stopped, waited 60s, and sequentially restarted.`
    } else if (prevState && prevState.timestamp) {
        const elapsedMinutes = (now - prevState.timestamp) / (1000 * 60)

        // If snapshot is between 4 and 15 minutes old, evaluate call delta
        if (elapsedMinutes >= 4 && elapsedMinutes <= 15) {
            callDelta = totalDialedToday - (prevState.totalDialedToday || 0)
            console.log(`[Watchdog] 5-Min Check: Ozonetel total dialed before: ${prevState.totalDialedToday}, now: ${totalDialedToday}, Delta: ${callDelta} in ${elapsedMinutes.toFixed(1)} mins`)

            if (remainingToRun.length > 0 && callDelta <= 2) {
                // Stalled! Calls have flatlined across the 5-minute interval!
                console.warn(`[Watchdog] ALERT: Ozonetel dialer calls are NOT increasing (Delta: ${callDelta} in ${elapsedMinutes.toFixed(1)}m). Triggering circuit breaker!`)
                await executeCircuitBreakerReboot(remainingToRun)
                actionTaken = 'REBOOT_TRIGGERED'
                status = 'STALLED_REBOOTED'
                details = `Dialer was stalled (only ${callDelta} dial(s) in last ${elapsedMinutes.toFixed(0)}m across active campaigns). Executed full circuit-breaker: stopped all campaigns, waited 60s, and sequentially restarted all ${remainingToRun.length} campaign(s).`
            } else {
                console.log(`[Watchdog] Call throughput is healthy (+${callDelta} dials in ${elapsedMinutes.toFixed(1)}m).`)
                status = 'HEALTHY'
                details = `Call flow is progressing normally (+${callDelta} calls dialed in ${elapsedMinutes.toFixed(0)}m). ${remainingToRun.length} campaign(s) running.`
            }
        } else {
            status = 'WAITING_5MIN_EVALUATION'
            details = `Initialized call baseline snapshot. Next 5-minute check will verify throughput progression.`
        }
    } else {
        actionTaken = 'MONITORING_INITIALIZED'
        status = 'WAITING_5MIN_EVALUATION'
        details = `Initial snapshot saved. Continuous watchdog will evaluate 5-minute call throughput delta on subsequent checks.`
    }

    // 4. Save current snapshot
    const newState = {
        timestamp: now,
        isoTime,
        totalRunning: remainingToRun.length,
        totalDialedToday,
        totalCallsLoggedToday,
        stoppedDepletedCount: stoppedDepleted.length,
        lastAction: actionTaken,
        lastStatus: status,
        lastDetails: details
    }
    saveWatchdogState(newState)

    return {
        success: true,
        timestamp: now,
        isoTime,
        totalRunning: remainingToRun.length,
        totalDialedAcrossRunning: totalDialedToday,
        totalCallsLoggedToday,
        stoppedDepletedCampaigns: stoppedDepleted,
        remainingActiveCampaigns: remainingToRun.map(c => {
            const item = runningCampaigns.find(h => h.campaignId === c.campaignId)
            return {
                id: c.campaignId,
                name: c.campaignName,
                pendingCalls: item?.pendingCalls || 0
            }
        }),
        actionTaken,
        status,
        details,
        callDeltaLast5Min: callDelta
    }
}
