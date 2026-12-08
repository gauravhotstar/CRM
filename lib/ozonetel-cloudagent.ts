import crypto from 'crypto'
import fs from 'fs'

interface CloudAgentAuth {
    token: string
    userId: number
    userName: string
    expiresAt: number
}

let cachedAuth: CloudAgentAuth | null = null
let authPromise: Promise<CloudAgentAuth> | null = null

const PORTAL_USER = process.env.OZONETEL_PORTAL_USER || process.env.OZONETEL_USER_NAME || 'hanva_tech'
const PORTAL_PASS = process.env.OZONETEL_PORTAL_PASS || 'Help@1234'
const CCAAS_API_KEY = process.env.OZONETEL_API_KEY || 'KKddc54702274ffc0eaa2e8c006be2457a'

const CA_BASE = 'https://api.cloudagent.ozonetel.com'
const CA_ADMIN_API = `${CA_BASE}/ca-admin-Api/CloudAgentAPI`
const CCAAS_API_BASE = 'https://in1-ccaas-api.ozonetel.com'

/**
 * Authenticates with Ozonetel CloudAgent Portal using RSA encryption and returns a valid session token.
 * Automatically caches token and re-authenticates 60 seconds before token expiration.
 */
export async function getCloudAgentAuth(): Promise<CloudAgentAuth> {
    if (cachedAuth && Date.now() < cachedAuth.expiresAt - 60000) {
        return cachedAuth
    }

    // Check disk cache (/tmp/ozonetel_auth.json) to prevent 429 across processes / hot reloads
    try {
        if (fs.existsSync('/tmp/ozonetel_auth.json')) {
            const raw = fs.readFileSync('/tmp/ozonetel_auth.json', 'utf8')
            const parsed = JSON.parse(raw)
            const token = parsed.token || parsed.jwt
            if (token) {
                const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString())
                const expiresAt = (payload.exp || Math.floor(Date.now() / 1000) + 28800) * 1000
                if (Date.now() < expiresAt - 120000) {
                    cachedAuth = {
                        token,
                        userId: payload.userId || 14004,
                        userName: payload.sub || PORTAL_USER,
                        expiresAt
                    }
                    return cachedAuth
                }
            }
        }
    } catch {}

    if (authPromise) {
        return authPromise
    }

    authPromise = (async () => {
        try {
            // 1. Fetch RSA public key
            const pkRes = await fetch(`${CA_BASE}/api/auth/public-key`, { cache: 'no-store' })
            if (!pkRes.ok) {
                throw new Error(`Failed to fetch Ozonetel public key: ${pkRes.status} ${pkRes.statusText}`)
            }
            const { keyId, publicKey } = await pkRes.json()

            let pem = String(publicKey || '').trim()
            if (!pem.startsWith('-----BEGIN')) {
                const chunks = pem.match(/.{1,64}/g) || [pem]
                pem = `-----BEGIN PUBLIC KEY-----\n${chunks.join('\n')}\n-----END PUBLIC KEY-----`
            }

            // 2. Encrypt username and password using RSA PKCS1 padding
            const encUser = crypto.publicEncrypt(
                { key: pem, padding: crypto.constants.RSA_PKCS1_PADDING },
                Buffer.from(PORTAL_USER)
            ).toString('base64')

            const encPass = crypto.publicEncrypt(
                { key: pem, padding: crypto.constants.RSA_PKCS1_PADDING },
                Buffer.from(PORTAL_PASS)
            ).toString('base64')

            // 3. Portal login
            const loginRes = await fetch(`${CA_BASE}/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: encUser,
                    password: encPass,
                    keyId,
                    ltype: 'PORTAL'
                })
            })

            if (!loginRes.ok) {
                const errText = await loginRes.text()
                throw new Error(`Ozonetel Portal login failed (HTTP ${loginRes.status}): ${errText}`)
            }

            const loginData = await loginRes.json()
            if (!loginData.token) {
                throw new Error(`Ozonetel Portal login did not return a token: ${JSON.stringify(loginData)}`)
            }

            const payload = JSON.parse(Buffer.from(loginData.token.split('.')[1], 'base64').toString())
            cachedAuth = {
                token: loginData.token,
                userId: payload.userId || 14004,
                userName: payload.sub || PORTAL_USER,
                expiresAt: (payload.exp || Math.floor(Date.now() / 1000) + 28800) * 1000
            }

            try {
                fs.writeFileSync('/tmp/ozonetel_auth.json', JSON.stringify({ token: loginData.token }))
            } catch {}

            return cachedAuth
        } finally {
            authPromise = null
        }
    })()

    return authPromise
}

export interface CloudAgentCampaign {
    campaignId: number
    campaignName: string
    did: string
    campaignType: string
    position: 'RUNNING' | 'READY' | 'COMPLETED' | 'PAUSED' | 'STOPPED' | string
    ivrFlow?: string
}

/**
 * Fetch all outbound voice campaigns from CloudAgent API
 */
export async function fetchCloudAgentOutboundCampaigns(): Promise<CloudAgentCampaign[]> {
    const auth = await getCloudAgentAuth()

    const res = await fetch(`${CA_ADMIN_API}/campaigns?campaignType=outbound`, {
        method: 'GET',
        cache: 'no-store',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'Content-Type': 'application/json',
            'userId': String(auth.userId),
            'userName': auth.userName,
            'isSuperAdmin': 'false',
            'dAccessType': 'false'
        }
    })

    if (!res.ok) {
        throw new Error(`CloudAgent fetch outbound campaigns failed (HTTP ${res.status}): ${await res.text()}`)
    }

    const data = await res.json()
    if (data.Status !== 'Success' && !Array.isArray(data.Data)) {
        throw new Error(`CloudAgent outbound campaigns returned unexpected response: ${JSON.stringify(data)}`)
    }

    return (data.Data || []).map((c: any) => ({
        campaignId: Number(c.campaignId || c.id),
        campaignName: String(c.campaignName || ''),
        did: String(c.did || '').replace(/^91/, ''),
        campaignType: String(c.campaignType || ''),
        position: String(c.position || 'READY'),
        ivrFlow: String(c.ivrFlow?.flowName || c.flowName || '')
    }))
}

/**
 * Upload bulk phone numbers to a specific Ozonetel campaign using CloudAgent's multipart upload endpoint.
 * Contacts are delivered in pure numeric format directly to Ozonetel's server-side ETL background processor,
 * appearing in Ozonetel's "Upload Status" transaction ledger.
 */
export async function uploadContactsToCloudAgentCampaign(
    campaignId: number,
    phoneNumbers: string[]
): Promise<{ success: boolean; transactionId?: string; message: string }> {
    if (phoneNumbers.length === 0) {
        return { success: true, message: 'No numbers to upload' }
    }

    const auth = await getCloudAgentAuth()

    // Clean & validate strictly 10-digit Indian phone numbers starting with 6-9
    const cleanNumbers: string[] = []
    for (const p of phoneNumbers) {
        const digits = String(p || '').replace(/\D/g, '').slice(-10)
        if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
            cleanNumbers.push(digits)
        }
    }

    if (cleanNumbers.length === 0) {
        throw new Error("No valid 10-digit phone numbers to upload")
    }

    // Ozonetel ETL parser expects raw phone numbers starting at row 1 without any text headers
    const csvContent = cleanNumbers.join('\n') + '\n'
    const blob = new Blob([csvContent], { type: 'text/csv' })

    const formData = new FormData()
    formData.append('file', blob, `contacts_${campaignId}.csv`)

    const res = await fetch(`${CA_ADMIN_API}/campaignUpload/${campaignId}`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'userId': String(auth.userId)
        },
        body: formData
    })

    if (!res.ok && res.status !== 201) {
        const errText = await res.text()
        throw new Error(`CloudAgent campaign upload failed (HTTP ${res.status}): ${errText}`)
    }

    const data = await res.json()
    if (data.Status !== 'Success') {
        throw new Error(`CloudAgent campaign upload returned error: ${data.Message || JSON.stringify(data)}`)
    }

    // Extract request / transaction ID from response body
    let transactionId: string | undefined
    try {
        const bodyStr = data.Data?.body
        if (bodyStr) {
            const parsedBody = JSON.parse(bodyStr)
            const match = String(parsedBody.message || '').match(/request id:\s*(\d+)/i)
            if (match) transactionId = match[1]
        }
    } catch {
        // Ignored
    }

    return {
        success: true,
        transactionId,
        message: data.Message || 'Campaign Data upload is successfully initiated.'
    }
}

/**
 * Fetch the latest file upload transactions from Ozonetel's Upload Status table
 */
export async function getCloudAgentUploadStatus(): Promise<any[]> {
    const auth = await getCloudAgentAuth()

    const res = await fetch(`${CA_ADMIN_API}/getCampaignUploadStatus`, {
        method: 'GET',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'Content-Type': 'application/json',
            'userId': String(auth.userId),
            'userName': auth.userName,
            'isSuperAdmin': 'false',
            'dAccessType': 'false'
        }
    })

    if (!res.ok) {
        throw new Error(`Failed to fetch upload status (HTTP ${res.status}): ${await res.text()}`)
    }

    const data = await res.json()
    return Array.isArray(data.Data) ? data.Data : []
}

/**
 * Start or Stop an Ozonetel Campaign via CloudAgent Portal native endpoint.
 * This directly controls the toggle position in the CloudAgent UI table.
 */
export async function setCloudAgentCampaignPosition(
    campaignId: number,
    action: 'start' | 'stop'
): Promise<{ success: boolean; message: string }> {
    const auth = await getCloudAgentAuth()

    const url = `${CA_ADMIN_API}/campaignPosition/${campaignId}?action=${action}`
    const res = await fetch(url, {
        method: 'PUT',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'Content-Type': 'application/json',
            'userId': String(auth.userId),
            'userName': auth.userName,
            'isSuperAdmin': 'false',
            'dAccessType': 'false'
        },
        body: JSON.stringify({ action })
    })

    const data = await res.json().catch(() => null)
    return {
        success: res.ok && data?.Status === 'Success',
        message: data?.Message || `HTTP ${res.status}`
    }
}

/**
 * Force Complete an Ozonetel Campaign via CloudAgent Portal native endpoint.
 * This transitions an idle campaign from 'RUNNING' directly to 'COMPLETED'.
 */
export async function forceCompleteCloudAgentCampaign(
    campaignId: number
): Promise<{ success: boolean; message: string }> {
    const auth = await getCloudAgentAuth()

    const url = `${CA_ADMIN_API}/forceComplete/${campaignId}`
    const res = await fetch(url, {
        method: 'PUT',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'Content-Type': 'application/json',
            'userId': String(auth.userId),
            'userName': auth.userName,
            'isSuperAdmin': 'false',
            'dAccessType': 'false'
        }
    })

    const data = await res.json().catch(() => null)
    return {
        success: res.ok && (data?.Status === 'Success' || data?.status === 'Success'),
        message: data?.Message || data?.message || `HTTP ${res.status}`
    }
}

/**
 * Wait for Ozonetel ETL background tasks to complete processing before starting campaigns.
 * Ozonetel sets a campaign to 'READY' upon ETL completion; waiting ensures our 'Start'
 * command is executed AFTER the ETL finishes, keeping the campaign in 'RUNNING' state.
 */
export async function waitForUploadTransactions(
    transactionIds: string[],
    maxWaitMs: number = 15000
): Promise<void> {
    if (!transactionIds || transactionIds.length === 0) return

    const pending = new Set(transactionIds)
    const startTime = Date.now()

    while (pending.size > 0 && Date.now() - startTime < maxWaitMs) {
        await new Promise(r => setTimeout(r, 1500))
        try {
            const list = await getCloudAgentUploadStatus()
            for (const txId of Array.from(pending)) {
                const found = list.find((t: any) => String(t.transaction_id) === String(txId))
                if (found && (found.upload_status === 'completed' || found.upload_status === 'failed')) {
                    pending.delete(txId)
                }
            }
        } catch (e) {
            console.warn("waitForUploadTransactions polling warning:", e)
        }
    }
}

/**
 * Start or Stop an Ozonetel Campaign via CCaaS API
 */
export async function setOzonetelCampaignStatus(
    campaignName: string,
    action: 'Start' | 'Stop'
): Promise<{ success: boolean; message: string }> {
    const res = await fetch(`${CCAAS_API_BASE}/ca_apis/setCampaignStatus`, {
        method: 'PUT',
        headers: {
            'accept': 'application/json',
            'apiKey': CCAAS_API_KEY,
            'content-type': 'application/json'
        },
        body: JSON.stringify({
            userName: PORTAL_USER,
            campaignName,
            action,
            process: true
        })
    })

    const data = await res.json().catch(() => null)
    const isOk = res.ok && (data?.status === 'success' || data?.status === 'Success' || (data?.message && String(data.message).toLowerCase().includes('success')))

    return {
        success: Boolean(isOk),
        message: data?.message || (res.ok ? `Campaign ${action}ed successfully` : `HTTP ${res.status}`)
    }
}

export interface OzonetelProductivityReportItem {
    campaignName: string
    totalCalls: string
    totalConnectedCalls: string
    connectedCallsPercentage: string
    totalAbandonedCalls: string
    totalAbandonedPercentage: string
    avgCallPickupTime: string
    avgCallTalkTime: string
    avgCallHandlingTime: string
    totalCallerDisconnects: string
    totalCallAgentDisconnects: string
    callerDisconnectsPercentage: string
    agentDisconnectsPercentage: string
    totalTransferredCalls: string
}

/**
 * Fetch campaign productivity metrics from Ozonetel CloudAgent reporting API.
 * Aggregates call totals, connected calls, abandoned/failed calls, talk time, and answer rate across campaigns.
 */
export async function fetchCampaignProductivityReport(
    fromTime: string,
    toTime: string
): Promise<OzonetelProductivityReportItem[]> {
    const auth = await getCloudAgentAuth()

    const url = 'https://api.cloudagent.ozonetel.com/reportApi/endpoint/reports/campaignProductivityReport'
    const payload = {
        fromTime,
        toTime,
        campaignName: 'All',
        pageNo: 0,
        rowsPerPage: 200,
        sortOrderColumn: '',
        sortOrderType: 0,
        requestExcecutionId: null,
        totalNoOfRows: 0,
        filterValue: 1
    }

    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'Content-Type': 'application/json',
            'userId': String(auth.userId),
            'userName': auth.userName,
            'isSuperAdmin': 'false',
            'dAccessType': 'false'
        },
        body: JSON.stringify(payload)
    })

    if (!res.ok) {
        throw new Error(`fetchCampaignProductivityReport failed (HTTP ${res.status}): ${await res.text()}`)
    }

    const data = await res.json()
    return Array.isArray(data.reports) ? data.reports : []
}

export interface LiveCampaignCallStats {
    dialed: number
    connected: number
    failed: number
    connectionRate: string
    avgTalkTime: string
    lastCallTime?: string
}

/**
 * Fetch real-time live call monitoring statistics for a specific Ozonetel campaign.
 * Queries apiId 1045 directly on Ozonetel's live report monitor API, providing up-to-the-second
 * live Dialed, Connected (Answered), Failed/Dropped counts and Average Talk Time.
 */
export async function fetchCloudAgentLiveCampaignStats(
    campaignId: string | number,
    fromDate?: string,
    toDate?: string,
    maxLimit: number = 50000
): Promise<LiveCampaignCallStats> {
    const auth = await getCloudAgentAuth()
    const url = 'https://api.cloudagent.ozonetel.com/liveReportApi/liveReports/monitor/api'

    const fDate = fromDate || new Date().toISOString().slice(0, 10) + ' 00:00:00'
    const tDate = toDate || new Date().toISOString().slice(0, 10) + ' 23:59:59'

    let totalDialed = 0
    let totalConnected = 0
    let totalFailed = 0
    let totalDurationSec = 0
    let lastCallTime: string | undefined = undefined

    const pageSize = 1000
    const maxPages = Math.ceil(maxLimit / pageSize)

    for (let page = 0; page < maxPages; page++) {
        const payload = {
            apiId: 1045,
            FromDate: fDate,
            ToDate: tDate,
            UCID: '0',
            TransferType: -1,
            CampaignId: String(campaignId),
            Rule: '',
            CallerId: '',
            CallType: '',
            Status: '',
            day: '1',
            SkillId: '0',
            AgentId: '0',
            UserId: String(auth.userId),
            PhoneId: '0',
            LocationId: '0',
            FromLimit: String(page * pageSize),
            ToLimit: String(pageSize),
            Type: '1',
            uui: '',
            disposition: '',
            disabledFilters: '1',
            group: '0',
            reportName: ''
        }

        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${auth.token}`,
                'Content-Type': 'application/json',
                'userId': String(auth.userId),
                'userName': auth.userName
            },
            body: JSON.stringify(payload)
        })

        if (!res.ok) break
        const batch = await res.json().catch(() => null)
        if (!Array.isArray(batch) || batch.length === 0) break

        if (page === 0 && batch[0]?.StartTime) {
            lastCallTime = String(batch[0].StartTime)
        }

        for (const c of batch) {
            totalDialed++
            const isAnswered = 
                String(c.Status || '').toLowerCase() === 'answered' ||
                String(c.CustomerStatus || '').toLowerCase() === 'answered' ||
                String(c.DialStatus || '').toLowerCase() === 'answered'

            if (isAnswered) {
                totalConnected++
                const durStr = c.CallDuration || c.Duration
                if (durStr && durStr !== '00:00:00') {
                    const parts = String(durStr).split(':').map(Number)
                    if (parts.length === 3) totalDurationSec += parts[0] * 3600 + parts[1] * 60 + parts[2]
                }
            } else {
                totalFailed++
            }
        }

        if (batch.length < pageSize) break
    }

    const rate = totalDialed > 0 ? ((totalConnected / totalDialed) * 100).toFixed(1) + '%' : '0.0%'
    const avgSec = totalConnected > 0 ? Math.round(totalDurationSec / totalConnected) : 0
    const avgTalkTime = `00:${String(Math.floor(avgSec / 60)).padStart(2, '0')}:${String(avgSec % 60).padStart(2, '0')}`

    return {
        dialed: totalDialed,
        connected: totalConnected,
        failed: totalFailed,
        connectionRate: rate,
        avgTalkTime: totalConnected > 0 ? avgTalkTime : '--',
        lastCallTime
    }
}

export const CLOUDAGENT_IVR_FLOWS = {
    ICICI: {
        flowId: 66921,
        flowName: 'ICICI',
        type: 1,
        isCustom: false,
        isTransfer: false,
        appUrl: 'https://in1-ccaas-kookoo-apps.ozonetel.com/DDParser/v1/index.php?&node=start&tag_id=start&flow_id=66921'
    },
    HDFC: {
        flowId: 65682,
        flowName: 'HDFC',
        type: 1,
        isCustom: false,
        isTransfer: false,
        appUrl: 'https://in1-ccaas-kookoo-apps.ozonetel.com/DDParser/v1/index.php?&node=start&tag_id=start&flow_id=65682'
    },
    AXIS: {
        flowId: 65683,
        flowName: 'AXIS',
        type: 1,
        isCustom: false,
        isTransfer: false,
        appUrl: 'https://in1-ccaas-kookoo-apps.ozonetel.com/DDParser/v1/index.php?&node=start&tag_id=start&flow_id=65683'
    },
    KOTAK: {
        flowId: 67699,
        flowName: 'Kotak',
        type: 1,
        isCustom: false,
        isTransfer: false,
        appUrl: 'https://in1-ccaas-kookoo-apps.ozonetel.com/DDParser/v1/index.php?&node=start&tag_id=start&flow_id=67699'
    },
    INDUSIND: {
        flowId: 67696,
        flowName: 'INDUSIND',
        type: 1,
        isCustom: false,
        isTransfer: false,
        appUrl: 'https://in1-ccaas-kookoo-apps.ozonetel.com/DDParser/v1/index.php?&node=start&tag_id=start&flow_id=67696'
    }
} as const

export type SupportedIvrFlowKey = keyof typeof CLOUDAGENT_IVR_FLOWS

/**
 * Dynamically switches an Ozonetel campaign's IVR flow to ICICI, HDFC, or AXIS.
 */
export async function setCampaignIvrFlow(
    campaignId: number,
    flowKey: SupportedIvrFlowKey
): Promise<{ success: boolean; message: string }> {
    const targetFlow = CLOUDAGENT_IVR_FLOWS[flowKey]
    if (!targetFlow) {
        throw new Error(`Unsupported IVR flow: ${flowKey}`)
    }

    const auth = await getCloudAgentAuth()

    // 1. Fetch current campaign details
    const getRes = await fetch(`${CA_ADMIN_API}/campaigns/${campaignId}`, {
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'userId': String(auth.userId),
            'userName': auth.userName
        }
    })

    if (!getRes.ok) {
        throw new Error(`Failed to fetch campaign ${campaignId}: HTTP ${getRes.status}`)
    }

    const getData = await getRes.json()
    const camp = getData.Data?.[0]
    if (!camp) {
        throw new Error(`Campaign ${campaignId} details not found`)
    }

    // 2. Check if already using the target flow
    if (camp.ivrFlow?.flowId === targetFlow.flowId) {
        return { success: true, message: `Campaign already using ${flowKey} flow` }
    }

    // 3. Prepare updated payload with the new IVR flow and appURL
    const payload = {
        ...camp,
        ivrFlow: targetFlow,
        appURL: `http://internal-kookoo-ddparser-2114638773.ap-south-1.elb.amazonaws.com/DDParser/v1/index.php?tag_id=start&flow_id=${targetFlow.flowId}&campaignName=${encodeURIComponent(camp.campaignName)}&campaignId=${campaignId}`
    }

    // 4. Send PUT update to CloudAgent
    const putRes = await fetch(`${CA_ADMIN_API}/outBoundCampaign/${campaignId}`, {
        method: 'PUT',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'userId': String(auth.userId),
            'userName': auth.userName,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    })

    const putData = await putRes.json().catch(() => null)
    return {
        success: putRes.status === 200 || putRes.status === 201,
        message: putData?.Message || `HTTP ${putRes.status}`
    }
}

export interface CampaignSyncResult {
    totalRunning: number
    activeCount: number
    completedCount: number
    skippedCount: number
    completedCampaigns: {
        id: number
        name: string
        reason: string
        lastCallTime?: string
    }[]
    activeCampaigns: {
        id: number
        name: string
        lastCallTime: string
        minutesAgo: number
    }[]
}

/**
 * Automatically inspects all currently RUNNING outbound campaigns in Ozonetel.
 * If a campaign has completed its dialer queue and has been idle (no calls dialed for > idleThresholdMinutes, default 20),
 * or has 0 calls today and was modified > 30 mins ago, it safely force-completes the campaign to 'COMPLETED'.
 * Actively dialing campaigns are NEVER touched.
 */
export async function syncIdleCloudAgentCampaigns(options?: {
    idleThresholdMinutes?: number
}): Promise<CampaignSyncResult> {
    const idleThresholdMinutes = options?.idleThresholdMinutes ?? 20
    const auth = await getCloudAgentAuth()

    // 1. Fetch all outbound campaigns
    const res = await fetch(`${CA_ADMIN_API}/campaigns?campaignType=outbound`, {
        method: 'GET',
        cache: 'no-store',
        headers: {
            'Authorization': `Bearer ${auth.token}`,
            'Content-Type': 'application/json',
            'userId': String(auth.userId),
            'userName': auth.userName,
            'isSuperAdmin': 'false',
            'dAccessType': 'false'
        }
    })

    if (!res.ok) {
        throw new Error(`Failed to fetch outbound campaigns (HTTP ${res.status}): ${await res.text()}`)
    }

    const data = await res.json()
    const allCampaigns = data.Data || []
    const runningCampaigns = allCampaigns.filter((c: any) => c.position === 'RUNNING')

    const now = new Date()
    const todayStr = now.toISOString().slice(0, 10)
    const nowMs = now.getTime()

    const result: CampaignSyncResult = {
        totalRunning: runningCampaigns.length,
        activeCount: 0,
        completedCount: 0,
        skippedCount: 0,
        completedCampaigns: [],
        activeCampaigns: []
    }

    for (const c of runningCampaigns) {
        const campaignId = Number(c.campaignId || c.id)
        if (!campaignId) continue

        try {
            // Check latest call for today from apiId 1045
            const monitorPayload = {
                apiId: 1045,
                FromDate: `${todayStr} 00:00:00`,
                ToDate: `${todayStr} 23:59:59`,
                UCID: '0',
                TransferType: -1,
                CampaignId: String(campaignId),
                Rule: '',
                CallerId: '',
                CallType: '',
                Status: '',
                day: '1',
                SkillId: '0',
                AgentId: '0',
                UserId: String(auth.userId),
                PhoneId: '0',
                LocationId: '0',
                FromLimit: '0',
                ToLimit: '1',
                Type: '1',
                uui: '',
                disposition: '',
                disabledFilters: '1',
                group: '0',
                reportName: ''
            }

            const mRes = await fetch('https://api.cloudagent.ozonetel.com/liveReportApi/liveReports/monitor/api', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${auth.token}`,
                    'Content-Type': 'application/json',
                    'userId': String(auth.userId),
                    'userName': auth.userName
                },
                body: JSON.stringify(monitorPayload)
            })

            const mData = await mRes.json().catch(() => [])
            const hasCallsToday = Array.isArray(mData) && mData.length > 0
            const lastCallStr = hasCallsToday ? mData[0].StartTime : null

            let shouldComplete = false
            let reason = ''

            if (lastCallStr) {
                // Parse Ozonetel time format "YYYY-MM-DD HH:MM:SS" (in IST)
                const [datePart, timePart] = lastCallStr.split(' ')
                const [year, month, day] = datePart.split('-').map(Number)
                const [hour, min, sec] = timePart.split(':').map(Number)
                // IST is UTC + 5:30
                const callUtcMs = Date.UTC(year, month - 1, day, hour - 5, min - 30, sec)
                const diffMinutes = Math.floor((nowMs - callUtcMs) / 60000)

                if (diffMinutes < idleThresholdMinutes) {
                    // Actively dialing or dialed within idleThresholdMinutes!
                    result.activeCount++
                    result.activeCampaigns.push({
                        id: campaignId,
                        name: c.campaignName,
                        lastCallTime: lastCallStr,
                        minutesAgo: Math.max(0, diffMinutes)
                    })
                    continue
                } else {
                    shouldComplete = true
                    reason = `Last call dialed ${diffMinutes} minutes ago (at ${lastCallStr})`
                }
            } else {
                // No calls today at all. Check if modified > 30 minutes ago
                const modifiedStr = c.modifiedDate || c.createdDate
                let modifiedDiffMins = 9999
                if (modifiedStr) {
                    const [mDatePart, mTimePart] = String(modifiedStr).split(' ')
                    if (mDatePart && mTimePart) {
                        const [mY, mM, mD] = mDatePart.split('-').map(Number)
                        const [mH, mMin, mS] = mTimePart.split(':').map(Number)
                        const modUtcMs = Date.UTC(mY, mM - 1, mD, mH - 5, mMin - 30, mS || 0)
                        modifiedDiffMins = Math.floor((nowMs - modUtcMs) / 60000)
                    }
                }

                if (modifiedDiffMins >= 30) {
                    shouldComplete = true
                    reason = `No calls dialed today and modified ${modifiedDiffMins > 1000 ? '>24h' : `${modifiedDiffMins}m`} ago`
                } else {
                    // Might have been modified/uploaded just a few minutes ago! Do not touch yet.
                    result.skippedCount++
                    continue
                }
            }

            if (shouldComplete) {
                // Auto force-complete disabled: only Super Admin can manually force-complete campaigns
                result.skippedCount++
                result.completedCampaigns.push({
                    id: campaignId,
                    name: c.campaignName,
                    reason: `[Auto-complete disabled] ${reason}`,
                    lastCallTime: lastCallStr || undefined
                })
            }
        } catch (campErr) {
            console.error(`Error syncing campaign ${campaignId}:`, campErr)
            result.skippedCount++
        }
    }

    return result
}
