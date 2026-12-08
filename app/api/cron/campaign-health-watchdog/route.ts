import { NextRequest, NextResponse } from "next/server"
import { runCampaignHealthWatchdog } from "@/lib/ozonetel-campaign-health"
import { reconcileActiveIvrCampaigns } from "@/app/actions/ivr-upload-action"

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'
export const maxDuration = 300

function isCallingHoursIST(): boolean {
    const now = new Date()
    const istOffset = 5.5 * 60 * 60 * 1000
    const istDate = new Date(now.getTime() + istOffset)
    const hour = istDate.getUTCHours() // IST hours
    // Active calling hours: 9:00 AM to 8:00 PM IST (9 <= hour < 20)
    return hour >= 9 && hour < 20
}

export async function GET(req: NextRequest) {
    try {
        const ivrReconciliation = await reconcileActiveIvrCampaigns().catch((e) => {
            console.warn("IVR lifecycle reconciliation warning:", e)
            return null
        })

        if (!isCallingHoursIST()) {
            return NextResponse.json({
                success: true,
                skipped: true,
                message: "Outside active calling hours (09:00 - 20:00 IST). Watchdog dormant.",
                ivrReconciliation,
                timestamp: new Date().toISOString()
            })
        }

        const result = await runCampaignHealthWatchdog({
            autoPrune: true
        })

        return NextResponse.json({
            success: true,
            timestamp: new Date().toISOString(),
            ivrReconciliation,
            result
        })
    } catch (err: any) {
        console.error("Cron campaign-health-watchdog error:", err)
        return NextResponse.json({ success: false, error: err.message }, { status: 500 })
    }
}

export async function POST(req: NextRequest) {
    return GET(req)
}
