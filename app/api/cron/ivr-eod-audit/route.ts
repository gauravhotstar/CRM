import { NextRequest, NextResponse } from "next/server"
import { reconcileActiveIvrCampaigns } from "@/app/actions/ivr-upload-action"

export const dynamic = "force-dynamic"
export const fetchCache = "force-no-store"
export const maxDuration = 300

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization")
  const cronSecret = process.env.CRON_SECRET
  const host = req.headers.get("host") || ""
  const isLocalhost = host.startsWith("127.0.0.1") || host.startsWith("localhost")

  if (
    process.env.NODE_ENV !== "development" &&
    !isLocalhost &&
    cronSecret &&
    authHeader !== `Bearer ${cronSecret}`
  ) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  try {
    const result = await reconcileActiveIvrCampaigns()
    const istTime = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().replace("T", " ").slice(0, 19) + " IST"
    console.log(`[IVR EOD AUDIT @ ${istTime}]`, result)
    return NextResponse.json({
      success: true,
      timestampIST: istTime,
      ...result,
    })
  } catch (err: any) {
    console.error("[IVR EOD AUDIT] Error:", err)
    return NextResponse.json({ success: false, error: err.message }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  return GET(req)
}
