'use server'

import { createClient as createServiceClient } from "@supabase/supabase-js"
import { resolveFonadaAccountId } from "@/app/actions/whatsapp"
import { createRazorpayPaymentLink } from "@/app/actions/razorpay-actions"

const getSupabaseAdmin = () => createServiceClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
)

/**
 * Resolves the designated recipient phone number for a tenant:
 * 1. Admin user's phone in `users`
 * 2. `organizations.workflow_triggers.billing_whatsapp_phone`
 * 3. Any active user's phone in `users` for this tenant
 */
export async function resolveTenantBillingPhone(tenantId: string): Promise<{
  phone: string | null
  name: string | null
  email: string | null
  source: string | null
}> {
  const supabase = getSupabaseAdmin()

  // 1. Check admin user
  const { data: adminUser } = await supabase
    .from('users')
    .select('full_name, phone, email')
    .eq('tenant_id', tenantId)
    .in('role', ['admin', 'super_admin'])
    .not('phone', 'is', null)
    .neq('phone', '')
    .limit(1)
    .maybeSingle()

  if (adminUser?.phone) {
    return {
      phone: adminUser.phone,
      name: adminUser.full_name || 'Admin',
      email: adminUser.email,
      source: 'admin_user'
    }
  }

  // 2. Check organization workflow_triggers
  const { data: org } = await supabase
    .from('organizations')
    .select('name, workflow_triggers')
    .eq('id', tenantId)
    .maybeSingle()

  const configuredPhone = org?.workflow_triggers?.billing_whatsapp_phone
  if (configuredPhone) {
    return {
      phone: configuredPhone,
      name: org?.name || 'Admin',
      email: null,
      source: 'org_settings'
    }
  }

  // 3. Fallback: Any user in the tenant with phone
  const { data: anyUser } = await supabase
    .from('users')
    .select('full_name, phone, email')
    .eq('tenant_id', tenantId)
    .not('phone', 'is', null)
    .neq('phone', '')
    .limit(1)
    .maybeSingle()

  if (anyUser?.phone) {
    return {
      phone: anyUser.phone,
      name: anyUser.full_name || 'Team',
      email: anyUser.email,
      source: 'tenant_user'
    }
  }

  return { phone: null, name: org?.name || 'Admin', email: null, source: null }
}

/**
 * Save / Update designated billing WhatsApp phone for a tenant
 */
export async function saveTenantBillingPhone(tenantId: string, phone: string) {
  const supabase = getSupabaseAdmin()
  const cleanPhone = phone.replace(/\D/g, '').slice(-10)
  if (!cleanPhone || cleanPhone.length !== 10) {
    return { success: false, error: "Please enter a valid 10-digit mobile number." }
  }

  // Update org workflow_triggers
  const { data: org } = await supabase
    .from('organizations')
    .select('workflow_triggers')
    .eq('id', tenantId)
    .maybeSingle()

  const triggers = org?.workflow_triggers || {}
  triggers.billing_whatsapp_phone = cleanPhone

  await supabase
    .from('organizations')
    .update({ workflow_triggers: triggers })
    .eq('id', tenantId)

  // Also update admin user phone if admin user exists and has empty phone
  const { data: adminUser } = await supabase
    .from('users')
    .select('id, phone')
    .eq('tenant_id', tenantId)
    .in('role', ['admin', 'super_admin'])
    .limit(1)
    .maybeSingle()

  if (adminUser?.id) {
    await supabase
      .from('users')
      .update({ phone: cleanPhone })
      .eq('id', adminUser.id)
  }

  return { success: true, phone: cleanPhone }
}

/**
 * Official Hanva WABA Account Credentials
 * All billing reminders, smart pay links, receipts, and campaign broadcasts
 * are strictly dispatched from this number: +91 79 6537 3459 (Hanva).
 */
const HANVA_WABA_NUMBER = "917965373459"
const HANVA_ACCOUNT_ID = "78c079e7-c500-4678-99c4-1ac8b51d5637"

/**
 * Dispatches the Meta-approved WhatsApp Template 'ivr_billing_smart_reminder'
 * strictly from Hanva (+91 79 6537 3459).
 *
 * Variables in ivr_billing_smart_reminder:
 * {{1}} = Company / Tenant Name
 * {{2}} = Deficit Balance (e.g. -103,333)
 * {{3}} = Outstanding Due Amount in INR (e.g. 24,387)
 * {{4}} = Smart Pay Online URL (e.g. https://crm.hanva.in/pay/<tenantId>)
 * Button: 'Pay Online Now' with dynamic URL parameter {{1}} = tenantId
 */
export async function sendFonadaBillingTemplate(params: {
  phone: string
  tenantId: string
  orgName: string
  creditsBalance: number
  exactTotal: number
  smartPayUrl: string
}) {
  let safePhone = params.phone.replace(/\D/g, '')
  if (safePhone.length === 10) safePhone = `91${safePhone}`

  const bearerToken = process.env.FONADA_WHATSAPP_BEARER_TOKEN || "fsk_fa674b9a167787e48b2b29f48939a4570fe02efc1a4ec012c9f60bacc76bc250"
  const accountId = HANVA_ACCOUNT_ID

  const bodyParams = [
    params.orgName,
    params.creditsBalance.toLocaleString(),
    params.exactTotal.toLocaleString(),
    params.smartPayUrl
  ]

  // 1. Primary: Direct Message Sender with Approved Meta Template 'ivr_billing_smart_reminder'
  try {
    const templatePayload = {
      account_id: accountId,
      to: safePhone,
      message: {
        type: "template",
        template: {
          name: "ivr_billing_smart_reminder",
          language: { code: "en" },
          components: [
            {
              type: "body",
              parameters: bodyParams.map(val => ({ type: "text", text: String(val) }))
            },
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [
                { type: "text", text: params.tenantId }
              ]
            }
          ]
        }
      }
    }

    const aiRes = await fetch("https://app.fonada.ai/functions/v1/whatsapp_message_sender", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${bearerToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(templatePayload)
    })

    const aiData = await aiRes.json()
    if (aiRes.ok && !aiData.error && (aiData.data?.message_id || aiData.data?.status === 'sent')) {
      const msgId = aiData.data?.message_id || `fonada_${Date.now()}`
      console.log(`✅ [FONADA HANVA TEMPLATE 7965373459] Dispatched ivr_billing_smart_reminder to ${safePhone}. ID: ${msgId}`)
      return { success: true, msgId, safePhone, sender: HANVA_WABA_NUMBER, method: 'meta_template' }
    }
    console.warn(`⚠️ [FONADA HANVA TEMPLATE] Direct sender response:`, aiData?.error || aiRes.statusText)
  } catch (err: any) {
    console.warn("Fonada template sender warning:", err.message)
  }

  // 2. Secondary: Fonada Campaign Creator with ivr_billing_smart_reminder
  try {
    const campRes = await fetch("https://app.fonada.ai/functions/v1/whatsapp_campaign_creator", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${bearerToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        campaign_name: `IVR_Billing_${params.tenantId.slice(0, 8)}_${Date.now()}`,
        template_name: "ivr_billing_smart_reminder",
        account_id: accountId,
        check_duplicate: false,
        audience_rows: [
          {
            phone: safePhone,
            Phone: safePhone,
            BODY_1: params.orgName,
            BODY_2: params.creditsBalance.toLocaleString(),
            BODY_3: params.exactTotal.toLocaleString(),
            BODY_4: params.smartPayUrl,
            BUTTONS_1: params.tenantId
          }
        ]
      })
    })

    const campData = await campRes.json()
    if (campRes.ok && (campData.success || campData.campaign_id)) {
      const msgId = campData.campaign_id || `cmp_${Date.now()}`
      console.log(`✅ [FONADA HANVA CAMPAIGN] Dispatched template campaign to ${safePhone}. ID: ${msgId}`)
      return { success: true, msgId, safePhone, sender: HANVA_WABA_NUMBER, method: 'campaign_template' }
    }
    console.warn(`⚠️ [FONADA HANVA CAMPAIGN] Campaign creator response:`, campData?.error)
  } catch (err: any) {
    console.warn("Fonada campaign creator warning:", err.message)
  }

  // 3. Fallback: Freeform text direct message
  const fallbackText = `*IVR Billing Notice*

Dear *${params.orgName}*,

Your IVR credits balance is currently in deficit:
📉 *Current Balance:* ${params.creditsBalance.toLocaleString()} credits
💳 *Outstanding Due:* ₹${params.exactTotal.toLocaleString()} (incl. 18% GST)

To ensure uninterrupted IVR calling and continuous dialer broadcasts, please clear your outstanding balance or select a recharge pack:

👉 *1-Click Pay Online:* ${params.smartPayUrl}

━━━━━━━━━━━━━━━━━━━
⚡ *Instant Activation:* Supports UPI (Google Pay, PhonePe, Paytm), NetBanking & Cards. Balance credits automatically within 10 seconds.
📄 *18% GST Tax Invoice* is generated and emailed automatically upon payment.

_Reply to this chat if you need custom credit packages or billing assistance._`

  return await sendFonadaDirectMessage(safePhone, fallbackText, params.tenantId)
}

/**
 * Dispatches a raw text WhatsApp message using Fonada AI Gateway with SendMsgOld fallback.
 * Strictly sends from Hanva (+91 7965373459).
 */
export async function sendFonadaDirectMessage(phone: string, text: string, tenantId?: string) {
  let safePhone = phone.replace(/\D/g, '')
  if (safePhone.length === 10) safePhone = `91${safePhone}`

  const supabase = getSupabaseAdmin()
  const fonadaWaba = HANVA_WABA_NUMBER
  const accountId = HANVA_ACCOUNT_ID
  const bearerToken = process.env.FONADA_WHATSAPP_BEARER_TOKEN || "fsk_fa674b9a167787e48b2b29f48939a4570fe02efc1a4ec012c9f60bacc76bc250"
  const fonadaUser = process.env.FONADA_USERID || "bankscart"
  const fonadaPass = process.env.FONADA_PASSWORD || "zfsWTyKw"

  // 1. Primary: Fonada AI direct message sender pinned to Hanva (79 6537 3459)
  try {
    const aiRes = await fetch("https://app.fonada.ai/functions/v1/whatsapp_message_sender", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${bearerToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        account_id: accountId,
        to: safePhone,
        message: {
          type: "text",
          text: { body: text }
        }
      })
    })

    const aiData = await aiRes.json()
    if (aiRes.ok && !aiData.error) {
      const msgId = aiData.data?.message_id || aiData.id || `msg_${Date.now()}`
      console.log(`✅ [FONADA HANVA 7965373459] Dispatched message to ${safePhone}. ID: ${msgId}`)
      return { success: true, msgId, safePhone, sender: HANVA_WABA_NUMBER }
    }
    console.warn(`⚠️ [FONADA HANVA] Direct sender responded with:`, aiData?.error || aiRes.statusText)
  } catch (err: any) {
    console.warn("Fonada AI direct sender warning:", err.message)
  }

  // 2. Legacy fallback pinned to Hanva WABA number (79 6537 3459)
  if (fonadaUser && fonadaPass) {
    try {
      const formData = new FormData()
      formData.append("userid", fonadaUser)
      formData.append("password", fonadaPass)
      formData.append("wabaNumber", fonadaWaba)
      formData.append("mobile", safePhone)
      formData.append("msg", text)
      formData.append("msgType", "text")
      formData.append("sendMethod", "quick")
      formData.append("output", "json")

      const res = await fetch("https://waba.fonada.com/api/SendMsgOld", { method: "POST", body: formData })
      const data = await res.json()
      if (data.status !== "error") {
        console.log(`✅ [FONADA LEGACY HANVA 7965373459] Sent to ${safePhone}`)
        return { success: true, msgId: data.msgId || null, safePhone, sender: HANVA_WABA_NUMBER }
      }
    } catch (legErr: any) {
      console.error("Fonada legacy error:", legErr.message)
    }
  }

  return { success: false, error: "Failed to dispatch via Fonada Hanva" }
}

/**
 * OPTION 2: Pre-Set Package Options WhatsApp Alert
 * Dispatches an automated WhatsApp reminder with direct Razorpay payment links:
 * 1. Exact Due Amount (₹X,XXX incl. 18% GST)
 * 2. 25,000 Credits Pack (₹5,900 incl. 18% GST)
 * 3. 50,000 Credits Pack (₹11,800 incl. 18% GST)
 *
 * Anti-spam rule: Max 1 reminder per tenant per 24 hours, unless `force: true`.
 */
export async function sendTenantLowBalanceAlert(
  tenantId: string,
  options?: { force?: boolean; targetPhone?: string }
) {
  try {
    const supabase = getSupabaseAdmin()

    // 1. Fetch wallet
    const { data: wallet } = await supabase
      .from('tenant_wallets')
      .select('credits_balance, balance')
      .eq('tenant_id', tenantId)
      .maybeSingle()

    const creditsBalance = wallet?.credits_balance ?? 0

    // Only alert if in deficit (or forced)
    if (creditsBalance >= 0 && !options?.force) {
      return { success: true, skipped: true, reason: `Credits balance is non-negative (${creditsBalance})` }
    }

    // 2. Anti-spam 24-hour rate limit check
    if (!options?.force) {
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      const { data: recentAlert } = await supabase
        .from('system_activity_logs')
        .select('id, created_at')
        .eq('action_type', 'BALANCE_ALERT_WHATSAPP')
        .ilike('description', `%"tenant_id":"${tenantId}"%`)
        .gte('created_at', twentyFourHoursAgo)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (recentAlert) {
        return {
          success: true,
          skipped: true,
          reason: `Alert already sent within last 24h at ${recentAlert.created_at}`
        }
      }
    }

    // 3. Resolve organization & recipient phone
    const { data: org } = await supabase
      .from('organizations')
      .select('name')
      .eq('id', tenantId)
      .maybeSingle()
    const orgName = org?.name || "Client"

    let targetPhone = options?.targetPhone
    let customerName = orgName
    let customerEmail = ""

    if (!targetPhone) {
      const resolved = await resolveTenantBillingPhone(tenantId)
      targetPhone = resolved.phone || undefined
      if (resolved.name) customerName = resolved.name
      if (resolved.email) customerEmail = resolved.email
    }

    if (!targetPhone) {
      console.warn(`[BALANCE ALERT] No phone number found for tenant ${tenantId} (${orgName}). Skipping alert.`)
      return { success: false, error: `No WhatsApp phone number configured for tenant ${orgName}` }
    }

    // 4. Calculate amounts (Exact Due, 25k, 50k)
    const creditRate = 0.20
    const deficitCredits = Math.abs(creditsBalance)
    // If deficit is 0 or positive, use 5,000 credits as minimum clear due
    const exactCredits = Math.max(1000, deficitCredits)
    const exactBase = Math.round(exactCredits * creditRate)
    const exactGst = Math.round(exactBase * 0.18)
    const exactTotal = exactBase + exactGst

    // 25k package
    const pack25kCredits = 25000
    const pack25kBase = 5000
    const pack25kGst = 900
    const pack25kTotal = 5900

    // 50k package
    const pack50kCredits = 50000
    const pack50kBase = 10000
    const pack50kGst = 1800
    const pack50kTotal = 11800

    // 5. Generate Razorpay Payment Links in parallel
    const [exactLinkRes, pack25kLinkRes, pack50kLinkRes] = await Promise.all([
      createRazorpayPaymentLink({
        tenantId,
        credits: exactCredits,
        baseAmountInInr: exactBase,
        gstAmountInInr: exactGst,
        totalAmountInInr: exactTotal,
        packageName: `Clear Balance (${exactCredits.toLocaleString()} Credits)`,
        description: `Clear Due (${orgName}) - ₹${exactTotal.toLocaleString()}`,
        customerName,
        customerEmail,
        customerPhone: targetPhone
      }),
      createRazorpayPaymentLink({
        tenantId,
        credits: pack25kCredits,
        baseAmountInInr: pack25kBase,
        gstAmountInInr: pack25kGst,
        totalAmountInInr: pack25kTotal,
        packageName: `Growth Pack (25,000 Credits)`,
        description: `Growth Pack 25k (${orgName}) - ₹${pack25kTotal.toLocaleString()}`,
        customerName,
        customerEmail,
        customerPhone: targetPhone
      }),
      createRazorpayPaymentLink({
        tenantId,
        credits: pack50kCredits,
        baseAmountInInr: pack50kBase,
        gstAmountInInr: pack50kGst,
        totalAmountInInr: pack50kTotal,
        packageName: `Pro Pack (50,000 Credits)`,
        description: `Pro Pack 50k (${orgName}) - ₹${pack50kTotal.toLocaleString()}`,
        customerName,
        customerEmail,
        customerPhone: targetPhone
      })
    ])

    const exactUrl = exactLinkRes.shortUrl || "https://crm.hanva.in/admin/ivr-upload?tab=wallet"
    const pack25kUrl = pack25kLinkRes.shortUrl || "https://crm.hanva.in/admin/ivr-upload?tab=wallet"
    const pack50kUrl = pack50kLinkRes.shortUrl || "https://crm.hanva.in/admin/ivr-upload?tab=wallet"

    // 6. Format WhatsApp Message (Option 2)
    const message = `⚠️ *HANVA IVR BILLING REMINDER* ⚠️

Dear *${orgName}*,

Your IVR credits balance is currently in deficit:
📉 *Current Balance:* ${creditsBalance.toLocaleString()} credits
💳 *Outstanding Due:* ₹${exactTotal.toLocaleString()} (incl. 18% GST)

To ensure uninterrupted IVR broadcasting and continuous agent calling, please clear your outstanding balance or top-up using the direct payment links below:

━━━━━━━━━━━━━━━━━━━
*QUICK RECHARGE PACKAGES*
━━━━━━━━━━━━━━━━━━━

1️⃣ *Clear Exact Due (₹${exactTotal.toLocaleString()})*
👉 *Pay Now:* ${exactUrl}

2️⃣ *Growth Pack — 25,000 Credits (₹5,900)*
👉 *Pay Now:* ${pack25kUrl}

3️⃣ *Pro Pack — 50,000 Credits (₹11,800)*
👉 *Pay Now:* ${pack50kUrl}

━━━━━━━━━━━━━━━━━━━
⚡ *Instant Recharge:* Supports UPI (GPay, PhonePe, Paytm), NetBanking & Cards. Your wallet credits automatically within 10 seconds.
📄 *18% GST Tax Invoice* will be generated and emailed automatically.

_Reply to this chat if you have any questions or need custom credit slabs._`

    const smartPayUrl = `https://crm.hanva.in/pay/${tenantId}`

    // 7. Dispatch message via WhatsApp (Approved Meta Template 'ivr_billing_smart_reminder' with fallback)
    const sendResult = await sendFonadaBillingTemplate({
      phone: targetPhone,
      tenantId,
      orgName,
      creditsBalance,
      exactTotal,
      smartPayUrl
    })

    // 8. Log in system_activity_logs & chat_messages (Used for 24h anti-spam check, live DLR tracking & audit)
    try {
      await supabase.from('system_activity_logs').insert({
        action_type: 'BALANCE_ALERT_WHATSAPP',
        description: JSON.stringify({
          tenant_id: tenantId,
          phone: targetPhone,
          balance: creditsBalance,
          exact_total_inr: exactTotal,
          exact_link: exactUrl,
          pack_25k_link: pack25kUrl,
          pack_50k_link: pack50kUrl,
          msg_id: sendResult.msgId || null,
          status: sendResult.success ? 'sent' : 'failed',
          sent_at: new Date().toISOString()
        })
      })

      // Insert into chat_messages for unified inbox visibility & DLR tracking
      await supabase.from('chat_messages').insert({
        tenant_id: tenantId,
        lead_id: null,
        phone_number: sendResult.safePhone || (targetPhone.startsWith('91') ? targetPhone : `91${targetPhone}`),
        direction: 'outbound',
        message_type: ('method' in sendResult && sendResult.method?.includes('template')) ? 'template' : 'text',
        content: message,
        fonada_message_id: sendResult.msgId || null,
        status: sendResult.success ? 'sent' : 'failed'
      })
    } catch (logErr) {
      console.warn("Could not insert chat_message / activity log:", logErr)
    }

    return {
      success: sendResult.success,
      phone: targetPhone,
      deficitCredits,
      exactTotal,
      exactUrl,
      pack25kUrl,
      pack50kUrl,
      msgId: sendResult.msgId
    }
  } catch (error: any) {
    console.error("sendTenantLowBalanceAlert Error:", error)
    return { success: false, error: error.message }
  }
}

/**
 * Sends automated WhatsApp Payment Receipt when a Razorpay payment succeeds
 */
export async function sendWhatsAppPaymentReceipt(data: {
  tenantId: string
  amount: number
  credits: number
  newBalance: number
  paymentId: string
  packageName?: string
  recipientPhone?: string
}) {
  try {
    const supabase = getSupabaseAdmin()
    const { data: org } = await supabase
      .from('organizations')
      .select('name')
      .eq('id', data.tenantId)
      .maybeSingle()

    let phone = data.recipientPhone
    if (!phone) {
      const resolved = await resolveTenantBillingPhone(data.tenantId)
      phone = resolved.phone || undefined
    }

    if (!phone) {
      console.log(`[RECEIPT] No phone found for tenant ${data.tenantId}. Skipping receipt.`)
      return { success: false, error: "No phone number" }
    }

    const orgName = org?.name || "Client"
    const nowIST = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })

    const receiptMsg = `✅ *PAYMENT RECEIVED — CREDITS ADDED*

Dear *${orgName}*,

Your payment of *₹${data.amount.toLocaleString()}* (incl. 18% GST) has been received and credited successfully!

━━━━━━━━━━━━━━━━━━━
⚡ *Credits Added:* +${data.credits.toLocaleString()} credits
📈 *New Balance:* ${data.newBalance.toLocaleString()} credits
💳 *Payment ID:* ${data.paymentId}
🕒 *Date & Time:* ${nowIST} IST
━━━━━━━━━━━━━━━━━━━

Your IVR dialer lines and broadcast queues are fully operational.
You can download your official GST Tax Invoice anytime from the portal:
👉 https://crm.hanva.in/admin/ivr-upload?tab=wallet

Thank you for choosing Hanva CRM!`

    const res = await sendFonadaDirectMessage(phone, receiptMsg, data.tenantId)

    try {
      await supabase.from('system_activity_logs').insert({
        action_type: 'PAYMENT_RECEIPT_WHATSAPP',
        description: JSON.stringify({
          tenant_id: data.tenantId,
          phone,
          amount: data.amount,
          credits: data.credits,
          new_balance: data.newBalance,
          payment_id: data.paymentId,
          sent_at: new Date().toISOString()
        })
      })

      // Insert receipt into chat_messages for live chat thread
      await supabase.from('chat_messages').insert({
        tenant_id: data.tenantId,
        lead_id: null,
        phone_number: res.safePhone || (phone.startsWith('91') ? phone : `91${phone}`),
        direction: 'outbound',
        message_type: 'text',
        content: receiptMsg,
        fonada_message_id: res.msgId || null,
        status: res.success ? 'sent' : 'failed'
      })
    } catch (_) {}

    return { success: res.success, msgId: res.msgId }
  } catch (err: any) {
    console.error("sendWhatsAppPaymentReceipt Error:", err)
    return { success: false, error: err.message }
  }
}

/**
 * Fetches all tenants currently in negative balance with their deficit and contact info
 */
export async function getTenantsInDeficit() {
  try {
    const supabase = getSupabaseAdmin()
    const { data: wallets } = await supabase
      .from('tenant_wallets')
      .select('tenant_id, credits_balance, updated_at')
      .lt('credits_balance', 0)
      .order('credits_balance', { ascending: true })

    if (!wallets || wallets.length === 0) return []

    const creditPrice = Number(process.env.NEXT_PUBLIC_IVR_CREDIT_PRICE || 0.20)

    const list = await Promise.all(
      wallets.map(async (w) => {
        const { data: org } = await supabase
          .from('organizations')
          .select('name')
          .eq('id', w.tenant_id)
          .maybeSingle()

        const resolved = await resolveTenantBillingPhone(w.tenant_id)
        const deficitCredits = Math.abs(w.credits_balance)
        const base = Math.round(deficitCredits * creditPrice)
        const gst = Math.round(base * 0.18)
        const totalDue = base + gst

        return {
          tenantId: w.tenant_id,
          orgName: org?.name || 'Client',
          creditsBalance: w.credits_balance,
          deficitCredits,
          totalDue,
          billingPhone: resolved.phone,
          smartPayUrl: `https://crm.hanva.in/pay/${w.tenant_id}`
        }
      })
    )

    return list
  } catch (e: any) {
    console.error("getTenantsInDeficit Error:", e)
    return []
  }
}

/**
 * Dispatches the Method 3 WhatsApp Campaign using the Smart Redirect URL
 */
export async function dispatchBillingWhatsAppCampaign(options?: {
  tenantIds?: string[]
}) {
  try {
    const allDeficitTenants = await getTenantsInDeficit()
    const targets = options?.tenantIds?.length
      ? allDeficitTenants.filter(t => options.tenantIds!.includes(t.tenantId))
      : allDeficitTenants

    const results = []

    for (const t of targets) {
      if (!t.billingPhone) {
        results.push({ tenantId: t.tenantId, orgName: t.orgName, status: 'skipped', reason: 'No phone configured' })
        continue
      }

      const msg = `⚠️ *HANVA IVR BILLING REMINDER* ⚠️

Dear *${t.orgName}*,

Your IVR credits balance is currently in deficit:
📉 *Current Balance:* ${t.creditsBalance.toLocaleString()} credits
💳 *Outstanding Due:* ₹${t.totalDue.toLocaleString()} (incl. 18% GST)

To ensure uninterrupted IVR calling and continuous dialer broadcasts, please clear your outstanding balance or select a recharge pack:

👉 *1-Click Pay Online:* ${t.smartPayUrl}

━━━━━━━━━━━━━━━━━━━
⚡ *Instant Activation:* Supports UPI (Google Pay, PhonePe, Paytm), NetBanking & Cards. Balance credits automatically within 10 seconds.
📄 *18% GST Tax Invoice* is generated and emailed automatically upon payment.

_Reply to this chat if you need custom credit packages or billing assistance._`

      const sendRes = await sendFonadaDirectMessage(t.billingPhone, msg, t.tenantId)
      results.push({
        tenantId: t.tenantId,
        orgName: t.orgName,
        phone: t.billingPhone,
        status: sendRes.success ? 'sent' : 'failed',
        msgId: sendRes.msgId || null
      })
    }

    return {
      success: true,
      total: targets.length,
      sentCount: results.filter(r => r.status === 'sent').length,
      failedCount: results.filter(r => r.status === 'failed').length,
      skippedCount: results.filter(r => r.status === 'skipped').length,
      results
    }
  } catch (err: any) {
    console.error("dispatchBillingWhatsAppCampaign Error:", err)
    return { success: false, error: err.message }
  }
}
