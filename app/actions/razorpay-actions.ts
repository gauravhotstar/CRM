'use server'

import { createClient } from "@/lib/supabase/server"
import { createClient as createServiceClient } from "@supabase/supabase-js"
import Razorpay from "razorpay"
import crypto from "crypto"

const getSupabaseAdmin = () => createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
)

const getRazorpayClient = () => {
    const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID
    const keySecret = process.env.RAZORPAY_KEY_SECRET

    if (!keyId || !keySecret) {
        return null
    }

    return new Razorpay({
        key_id: keyId,
        key_secret: keySecret
    })
}

export async function getRazorpayConfig() {
    const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || ""
    const keySecret = process.env.RAZORPAY_KEY_SECRET || ""
    const creditPrice = Number(process.env.NEXT_PUBLIC_IVR_CREDIT_PRICE || 0.20)

    return {
        isConfigured: Boolean(keyId && keySecret),
        keyId: keyId,
        creditPrice: creditPrice
    }
}

export async function createRazorpayOrder(data: {
    credits: number
    amountInInr?: number
    baseAmountInInr?: number
    gstAmountInInr?: number
    totalAmountInInr?: number
    gstNumber?: string
    note?: string
}) {
    try {
        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) {
            return { success: false, error: "Unauthorized. Please log in." }
        }

        if (!data.credits || data.credits <= 0) {
            return { success: false, error: "Invalid credit amount." }
        }

        const baseAmount = data.baseAmountInInr ?? data.amountInInr ?? 0
        if (baseAmount <= 0) {
            return { success: false, error: "Invalid payment amount." }
        }

        const gstAmount = data.gstAmountInInr ?? Math.round(baseAmount * 0.18)
        const totalAmount = data.totalAmountInInr ?? (baseAmount + gstAmount)

        const razorpay = getRazorpayClient()
        if (!razorpay) {
            return {
                success: false,
                error: "Razorpay payment gateway is not configured. Please add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to .env.local"
            }
        }

        const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID!

        const { data: profile } = await supabase
            .from('users')
            .select('tenant_id, full_name, email, phone')
            .eq('id', user.id)
            .single()

        if (!profile?.tenant_id) {
            return { success: false, error: "Tenant workspace not found for user." }
        }

        const supabaseAdmin = getSupabaseAdmin()
        const { data: org } = await supabaseAdmin
            .from('organizations')
            .select('name')
            .eq('id', profile.tenant_id)
            .maybeSingle()

        // Amount in paise (1 INR = 100 paise)
        const amountInPaise = Math.round(totalAmount * 100)
        const receipt = `top_${profile.tenant_id.slice(0, 6)}_${Date.now().toString().slice(-6)}`
        const cleanGst = data.gstNumber ? data.gstNumber.trim().toUpperCase() : "N/A"

        const order = await razorpay.orders.create({
            amount: amountInPaise,
            currency: "INR",
            receipt: receipt,
            notes: {
                tenant_id: profile.tenant_id,
                tenant_name: org?.name || "Hanva Client",
                user_id: user.id,
                user_email: profile.email || user.email || "",
                credits: data.credits.toString(),
                base_amount_inr: baseAmount.toString(),
                gst_rate: "18%",
                gst_amount_inr: gstAmount.toString(),
                total_amount_inr: totalAmount.toString(),
                gst_number: cleanGst,
                note: data.note || "IVR Top-up"
            }
        })

        return {
            success: true,
            orderId: order.id,
            amount: order.amount,
            baseAmountInInr: baseAmount,
            gstAmountInInr: gstAmount,
            totalAmountInInr: totalAmount,
            amountInInr: totalAmount,
            currency: order.currency,
            keyId: keyId,
            tenantId: profile.tenant_id,
            tenantName: org?.name || "Hanva Client",
            prefill: {
                name: profile.full_name || "",
                email: profile.email || user.email || "",
                contact: profile.phone || ""
            }
        }
    } catch (e: any) {
        console.error("Razorpay Create Order Error:", e)
        return { success: false, error: e.message || "Failed to initialize payment order." }
    }
}

export async function verifyRazorpayPayment(data: {
    razorpay_order_id: string
    razorpay_payment_id: string
    razorpay_signature: string
    credits: number
    amountInInr?: number
    baseAmountInInr?: number
    gstAmountInInr?: number
    totalAmountInInr?: number
    gstNumber?: string
    note?: string
}) {
    try {
        const supabase = await createClient()
        const { data: { user } } = await supabase.auth.getUser()
        if (!user) {
            return { success: false, error: "Unauthorized. Please log in." }
        }

        const keySecret = process.env.RAZORPAY_KEY_SECRET
        if (!keySecret) {
            return { success: false, error: "Razorpay Key Secret is missing on server." }
        }

        const baseAmount = data.baseAmountInInr ?? data.amountInInr ?? 0
        const gstAmount = data.gstAmountInInr ?? Math.round(baseAmount * 0.18)
        const totalAmount = data.totalAmountInInr ?? (baseAmount + gstAmount)
        const cleanGst = data.gstNumber ? data.gstNumber.trim().toUpperCase() : ""

        // 1. Cryptographic HMAC-SHA256 signature verification
        const expectedSignature = crypto
            .createHmac("sha256", keySecret)
            .update(`${data.razorpay_order_id}|${data.razorpay_payment_id}`)
            .digest("hex")

        if (expectedSignature !== data.razorpay_signature) {
            console.error("Signature mismatch:", {
                expected: expectedSignature,
                received: data.razorpay_signature
            })
            return { success: false, error: "Payment verification failed: Invalid digital signature." }
        }

        // 2. Fetch payment from Razorpay API to confirm status
        const razorpay = getRazorpayClient()
        if (!razorpay) {
            return { success: false, error: "Razorpay client unavailable." }
        }

        const payment = await razorpay.payments.fetch(data.razorpay_payment_id)
        if (!payment) {
            return { success: false, error: "Could not fetch payment details from Razorpay." }
        }

        if (payment.status !== "captured" && payment.status !== "authorized") {
            return {
                success: false,
                error: `Payment was not successful. Current status: ${payment.status}`
            }
        }

        // Auto-capture if authorized
        if (payment.status === "authorized") {
            await razorpay.payments.capture(data.razorpay_payment_id, payment.amount, "INR")
        }

        const { data: profile } = await supabase
            .from('users')
            .select('tenant_id, full_name, email')
            .eq('id', user.id)
            .single()

        if (!profile?.tenant_id) {
            return { success: false, error: "Tenant workspace not found." }
        }

        const supabaseAdmin = getSupabaseAdmin()

        // 3. Idempotency Check: Verify if payment has already been credited
        const { data: existingRows, error: existingErr } = await supabaseAdmin
            .from('wallet_ledger')
            .select('id')
            .eq('reference_id', data.razorpay_payment_id)
            .limit(1)

        if (existingErr) throw existingErr

        if (existingRows && existingRows.length > 0) {
            const { data: currentWallet } = await supabaseAdmin
                .from('tenant_wallets')
                .select('credits_balance')
                .eq('tenant_id', profile.tenant_id)
                .maybeSingle()

            return {
                success: true,
                alreadyProcessed: true,
                ledgerId: existingLedger.id,
                newBalance: currentWallet?.credits_balance ?? 0,
                message: "Payment was already verified and credited."
            }
        }

        // 4. Log the transaction into wallet_ledger
        const gstTag = cleanGst ? ` (GSTIN: ${cleanGst})` : ""
        const description = `Online Top-up: +${data.credits.toLocaleString()} IVR credits (Paid ₹${totalAmount.toLocaleString()} incl. 18% GST${gstTag}, Payment ID: ${data.razorpay_payment_id})`
        const { data: newLedger, error: ledgerError } = await supabaseAdmin.from('wallet_ledger').insert({
            tenant_id: profile.tenant_id,
            amount: totalAmount,
            credits: data.credits,
            transaction_type: 'RECHARGE',
            description: description,
            reference_id: data.razorpay_payment_id
        }).select('id').single()

        if (ledgerError) {
            console.error("Ledger insertion error:", ledgerError)
            return { success: false, error: `Failed to record credit transaction: ${ledgerError.message}` }
        }

        // 5. Update tenant_wallets balance
        const { data: existingWallet } = await supabaseAdmin
            .from('tenant_wallets')
            .select('credits_balance, balance')
            .eq('tenant_id', profile.tenant_id)
            .maybeSingle()

        const prevCredits = existingWallet?.credits_balance ?? 0
        const prevBalance = existingWallet?.balance ?? 0

        const finalCredits = prevCredits + data.credits
        const finalBalance = prevBalance + totalAmount

        if (existingWallet) {
            await supabaseAdmin.from('tenant_wallets').update({
                credits_balance: finalCredits,
                balance: finalBalance,
                updated_at: new Date().toISOString()
            }).eq('tenant_id', profile.tenant_id)
        } else {
            await supabaseAdmin.from('tenant_wallets').insert({
                tenant_id: profile.tenant_id,
                credits_balance: finalCredits,
                balance: finalBalance,
                low_balance_threshold: 1000,
                updated_at: new Date().toISOString()
            })
        }

        // 6. Optional System Activity Log
        try {
            await supabaseAdmin.from('system_activity_logs').insert({
                user_id: user.id,
                action_type: 'WALLET_TOPUP',
                description: `Online Top-up: Added ${data.credits.toLocaleString()} IVR credits for ₹${totalAmount.toLocaleString()} (Base: ₹${baseAmount}, GST 18%: ₹${gstAmount}${cleanGst ? `, GSTIN: ${cleanGst}` : ''}) via Razorpay (${data.razorpay_payment_id})`
            })
        } catch (_) {}

        // 7. Send confirmation email to Admin and User via Resend
        if (process.env.RESEND_API_KEY) {
            try {
                const { data: org } = await supabaseAdmin
                    .from('organizations')
                    .select('name')
                    .eq('id', profile.tenant_id)
                    .maybeSingle()

                const { Resend } = await import('resend')
                const resend = new Resend(process.env.RESEND_API_KEY)
                const nowIST = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })

                await resend.emails.send({
                    from: 'Hanva CRM <reports@crm.hanva.in>',
                    to: ['rajpootsingh260@gmail.com'],
                    subject: `[Top-Up Paid] ${org?.name || profile.tenant_id} paid ₹${totalAmount.toLocaleString()} (incl. 18% GST) for +${data.credits.toLocaleString()} IVR credits`,
                    html: `
                        <h2>Razorpay Tax Invoice & Top-Up Receipt</h2>
                        <table border="1" cellpadding="6" cellspacing="0" style="border-collapse: collapse; font-family: sans-serif; font-size: 14px; width: 100%; max-width: 600px;">
                            <tr><td style="background:#f8fafc; width: 35%;"><b>Organization</b></td><td>${org?.name || profile.tenant_id}</td></tr>
                            <tr><td style="background:#f8fafc;"><b>Paid By</b></td><td>${profile.full_name || profile.email || user.email}</td></tr>
                            <tr><td style="background:#f8fafc;"><b>GSTIN / Tax ID</b></td><td><b>${cleanGst || 'Unregistered (B2C)'}</b></td></tr>
                            <tr><td style="background:#f8fafc;"><b>Credits Added</b></td><td><b style="color:#059669;">+${data.credits.toLocaleString()} credits</b></td></tr>
                            <tr><td style="background:#f8fafc;"><b>Base Amount</b></td><td>₹${baseAmount.toLocaleString()}</td></tr>
                            <tr><td style="background:#f8fafc;"><b>GST (18%)</b></td><td>₹${gstAmount.toLocaleString()}</td></tr>
                            <tr style="background:#f0fdf4;"><td style="background:#dcfce7;"><b>Total Paid</b></td><td><b style="font-size: 16px; color:#166534;">₹${totalAmount.toLocaleString()}</b></td></tr>
                            <tr><td style="background:#f8fafc;"><b>New Balance</b></td><td><b>${finalCredits.toLocaleString()} credits</b></td></tr>
                            <tr><td style="background:#f8fafc;"><b>Razorpay Payment ID</b></td><td><code>${data.razorpay_payment_id}</code></td></tr>
                            <tr><td style="background:#f8fafc;"><b>Razorpay Order ID</b></td><td><code>${data.razorpay_order_id}</code></td></tr>
                            <tr><td style="background:#f8fafc;"><b>Date & Time</b></td><td>${nowIST} IST</td></tr>
                        </table>
                    `
                })
            } catch (emailErr) {
                console.error("Email notification error:", emailErr)
            }
        }

        return {
            success: true,
            ledgerId: newLedger?.id,
            newBalance: finalCredits,
            creditsAdded: data.credits,
            paymentId: data.razorpay_payment_id,
            totalPaid: totalAmount
        }
    } catch (e: any) {
        console.error("Razorpay Verify Payment Error:", e)
        return { success: false, error: e.message || "Payment verification failed." }
    }
}

export async function createRazorpayPaymentLink(data: {
    tenantId: string
    credits: number
    amountInInr?: number
    baseAmountInInr?: number
    gstAmountInInr?: number
    totalAmountInInr?: number
    packageName?: string
    description?: string
    customerName?: string
    customerEmail?: string
    customerPhone?: string
}) {
    try {
        if (!data.tenantId) {
            return { success: false, error: "Tenant ID is required." }
        }

        const credits = Math.max(1, Math.round(data.credits))
        const creditPrice = Number(process.env.NEXT_PUBLIC_IVR_CREDIT_PRICE || 0.20)
        const baseAmount = data.baseAmountInInr ?? data.amountInInr ?? Math.round(credits * creditPrice)
        const gstAmount = data.gstAmountInInr ?? Math.round(baseAmount * 0.18)
        const totalAmount = data.totalAmountInInr ?? (baseAmount + gstAmount)

        const razorpay = getRazorpayClient()
        if (!razorpay) {
            return {
                success: false,
                error: "Razorpay payment gateway is not configured."
            }
        }

        const supabaseAdmin = getSupabaseAdmin()
        const { data: org } = await supabaseAdmin
            .from('organizations')
            .select('name')
            .eq('id', data.tenantId)
            .maybeSingle()

        const amountInPaise = Math.round(totalAmount * 100)
        const pkgName = data.packageName || `${credits.toLocaleString()} Credits Pack`
        const desc = data.description || `IVR Top-up (${pkgName}) - ${org?.name || 'Hanva CRM'}`

        const customerPayload: any = {}
        if (data.customerName) customerPayload.name = data.customerName
        if (data.customerEmail) customerPayload.email = data.customerEmail
        if (data.customerPhone) {
            let cleanPhone = data.customerPhone.replace(/\D/g, '')
            if (cleanPhone.length === 10) cleanPhone = `91${cleanPhone}`
            customerPayload.contact = cleanPhone
        }

        const paymentLink = await (razorpay as any).paymentLink.create({
            amount: amountInPaise,
            currency: "INR",
            accept_partial: false,
            description: desc,
            customer: Object.keys(customerPayload).length > 0 ? customerPayload : undefined,
            notify: {
                sms: false,
                email: false
            },
            reminder_enable: false,
            notes: {
                tenant_id: data.tenantId,
                tenant_name: org?.name || "Hanva Client",
                credits: credits.toString(),
                base_amount_inr: baseAmount.toString(),
                gst_rate: "18%",
                gst_amount_inr: gstAmount.toString(),
                total_amount_inr: totalAmount.toString(),
                package_name: pkgName,
                origin: "whatsapp_payment_link"
            },
            callback_url: "https://crm.hanva.in/admin/ivr-upload?tab=wallet&paid=true",
            callback_method: "get"
        })

        return {
            success: true,
            paymentLinkId: paymentLink.id,
            shortUrl: paymentLink.short_url,
            amount: totalAmount,
            credits: credits,
            packageName: pkgName
        }
    } catch (e: any) {
        console.error("Razorpay Create Payment Link Error:", e)
        return {
            success: false,
            error: e.message || "Failed to create payment link."
        }
    }
}

/**
 * Public resolver for Method 3: Smart Redirect URL (/pay/[tenantId])
 * Allows external callers from WhatsApp to securely fetch their live deficit & top-up options.
 */
export async function getPublicTenantPaymentInfo(identifier: string) {
    try {
        if (!identifier) {
            return { success: false, error: "Tenant identifier required" }
        }

        const supabaseAdmin = getSupabaseAdmin()
        const cleanId = identifier.trim()

        // 1. Resolve organization by UUID or prefix or name
        let org: any = null
        if (cleanId.length === 36) {
            const { data } = await supabaseAdmin
                .from('organizations')
                .select('id, name')
                .eq('id', cleanId)
                .maybeSingle()
            org = data
        }

        if (!org) {
            // Try matching by prefix (e.g. 7955e9a3)
            const { data } = await supabaseAdmin
                .from('organizations')
                .select('id, name')
                .ilike('id', `${cleanId}%`)
                .limit(1)
                .maybeSingle()
            org = data
        }

        if (!org) {
            // Try matching by name
            const { data } = await supabaseAdmin
                .from('organizations')
                .select('id, name')
                .ilike('name', `%${cleanId}%`)
                .limit(1)
                .maybeSingle()
            org = data
        }

        if (!org?.id) {
            return { success: false, error: "Organization not found" }
        }

        const tenantId = org.id

        // 2. Fetch live wallet balance
        const { data: wallet } = await supabaseAdmin
            .from('tenant_wallets')
            .select('credits_balance, balance')
            .eq('tenant_id', tenantId)
            .maybeSingle()

        const creditsBalance = wallet?.credits_balance ?? 0
        const isDeficit = creditsBalance < 0
        const deficitCredits = isDeficit ? Math.abs(creditsBalance) : 0

        const creditPrice = Number(process.env.NEXT_PUBLIC_IVR_CREDIT_PRICE || 0.20)
        const exactBase = Math.round(deficitCredits * creditPrice)
        const exactGst = Math.round(exactBase * 0.18)
        const exactTotal = exactBase + exactGst

        const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || ""

        return {
            success: true,
            tenantId,
            orgName: org.name,
            creditsBalance,
            isDeficit,
            deficitCredits,
            exactBase,
            exactGst,
            exactTotal,
            creditPrice,
            razorpayKeyId: keyId,
            preSetPackages: [
                {
                    key: 'clear_due',
                    name: 'Clear Exact Due',
                    credits: isDeficit ? deficitCredits : 5000,
                    baseInr: isDeficit ? exactBase : 1000,
                    gstInr: isDeficit ? exactGst : 180,
                    totalInr: isDeficit ? exactTotal : 1180,
                    popular: isDeficit
                },
                {
                    key: 'growth_25k',
                    name: 'Growth Pack',
                    credits: 25000,
                    baseInr: 5000,
                    gstInr: 900,
                    totalInr: 5900,
                    popular: !isDeficit
                },
                {
                    key: 'pro_50k',
                    name: 'Pro Pack',
                    credits: 50000,
                    baseInr: 10000,
                    gstInr: 1800,
                    totalInr: 11800,
                    popular: false
                },
                {
                    key: 'enterprise_100k',
                    name: 'Enterprise Pack',
                    credits: 100000,
                    baseInr: 20000,
                    gstInr: 3600,
                    totalInr: 23600,
                    popular: false
                }
            ]
        }
    } catch (e: any) {
        console.error("getPublicTenantPaymentInfo Error:", e)
        return { success: false, error: e.message }
    }
}

/**
 * Public Razorpay Order Creator for /pay/[tenantId]
 * Does NOT require cookies or authentication session.
 */
export async function createRazorpayPublicOrder(data: {
    tenantId: string
    credits: number
    baseAmountInInr?: number
    gstAmountInInr?: number
    totalAmountInInr?: number
    customerName?: string
    customerPhone?: string
    customerEmail?: string
    gstNumber?: string
    note?: string
}) {
    try {
        if (!data.tenantId || !data.credits || data.credits <= 0) {
            return { success: false, error: "Invalid payment parameters." }
        }

        const razorpay = getRazorpayClient()
        if (!razorpay) {
            return { success: false, error: "Razorpay payment gateway not configured." }
        }

        const supabaseAdmin = getSupabaseAdmin()
        const { data: org } = await supabaseAdmin
            .from('organizations')
            .select('name')
            .eq('id', data.tenantId)
            .maybeSingle()

        if (!org) {
            return { success: false, error: "Tenant not found." }
        }

        const creditPrice = Number(process.env.NEXT_PUBLIC_IVR_CREDIT_PRICE || 0.20)
        const baseAmount = data.baseAmountInInr ?? Math.round(data.credits * creditPrice)
        const gstAmount = data.gstAmountInInr ?? Math.round(baseAmount * 0.18)
        const totalAmount = data.totalAmountInInr ?? (baseAmount + gstAmount)

        const amountInPaise = Math.round(totalAmount * 100)
        const receipt = `pub_${data.tenantId.slice(0, 6)}_${Date.now().toString().slice(-6)}`
        const cleanGst = data.gstNumber ? data.gstNumber.trim().toUpperCase() : "N/A"
        const keyId = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID!

        const order = await razorpay.orders.create({
            amount: amountInPaise,
            currency: "INR",
            receipt: receipt,
            notes: {
                tenant_id: data.tenantId,
                tenant_name: org.name,
                credits: data.credits.toString(),
                base_amount_inr: baseAmount.toString(),
                gst_rate: "18%",
                gst_amount_inr: gstAmount.toString(),
                total_amount_inr: totalAmount.toString(),
                gst_number: cleanGst,
                note: data.note || "IVR Smart Link Top-up",
                origin: "smart_redirect_url"
            }
        })

        return {
            success: true,
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            keyId: keyId,
            tenantId: data.tenantId,
            orgName: org.name,
            totalAmountInInr: totalAmount
        }
    } catch (e: any) {
        console.error("createRazorpayPublicOrder Error:", e)
        return { success: false, error: e.message || "Failed to create payment order." }
    }
}

/**
 * Public Razorpay Payment Verifier for /pay/[tenantId]
 * Cryptographically verifies signature using HMAC SHA256 and updates wallet balance immediately.
 */
export async function verifyRazorpayPublicPayment(data: {
    tenantId: string
    credits: number
    baseAmountInInr: number
    gstAmountInInr: number
    totalAmountInInr: number
    razorpay_order_id: string
    razorpay_payment_id: string
    razorpay_signature: string
    gstNumber?: string
    customerName?: string
}) {
    try {
        const keySecret = process.env.RAZORPAY_KEY_SECRET
        if (!keySecret) {
            return { success: false, error: "Payment verification unavailable. Missing gateway secret." }
        }

        // HMAC verification
        const hmac = crypto.createHmac("sha256", keySecret)
        hmac.update(`${data.razorpay_order_id}|${data.razorpay_payment_id}`)
        const generatedSignature = hmac.digest("hex")

        if (generatedSignature !== data.razorpay_signature) {
            return { success: false, error: "Invalid payment signature. Transaction unverified." }
        }

        const supabaseAdmin = getSupabaseAdmin()

        // Idempotency check: see if already credited
        const { data: existingRows, error: existingErr } = await supabaseAdmin
            .from("wallet_ledger")
            .select("id")
            .eq("reference_id", data.razorpay_payment_id)
            .limit(1)

        if (existingErr) throw existingErr

        if (existingRows && existingRows.length > 0) {
            const { data: currentWallet } = await supabaseAdmin
                .from("tenant_wallets")
                .select("credits_balance")
                .eq("tenant_id", data.tenantId)
                .maybeSingle()

            return {
                success: true,
                message: "Payment already processed",
                newBalance: currentWallet?.credits_balance ?? 0
            }
        }

        const cleanGst = data.gstNumber ? data.gstNumber.trim().toUpperCase() : ""
        const gstInfo = cleanGst ? ` (GSTIN: ${cleanGst})` : ""
        const description = `Online Top-up (Smart Link): +${data.credits.toLocaleString()} IVR credits (Paid ₹${data.totalAmountInInr.toLocaleString()} incl. 18% GST${gstInfo}, Payment ID: ${data.razorpay_payment_id})`

        // Insert into wallet_ledger
        await supabaseAdmin.from("wallet_ledger").insert({
            tenant_id: data.tenantId,
            amount: data.totalAmountInInr,
            credits: data.credits,
            transaction_type: "RECHARGE",
            description: description,
            reference_id: data.razorpay_payment_id
        })

        // Update tenant_wallets
        const { data: currentWallet } = await supabaseAdmin
            .from("tenant_wallets")
            .select("credits_balance, balance")
            .eq("tenant_id", data.tenantId)
            .maybeSingle()

        const newCredits = (currentWallet?.credits_balance ?? 0) + data.credits
        const newBalance = (currentWallet?.balance ?? 0) + data.totalAmountInInr

        if (currentWallet) {
            await supabaseAdmin.from("tenant_wallets").update({
                credits_balance: newCredits,
                balance: newBalance,
                updated_at: new Date().toISOString()
            }).eq("tenant_id", data.tenantId)
        } else {
            await supabaseAdmin.from("tenant_wallets").insert({
                tenant_id: data.tenantId,
                credits_balance: newCredits,
                balance: newBalance,
                low_balance_threshold: 1000,
                updated_at: new Date().toISOString()
            })
        }

        // Automated WhatsApp receipt
        try {
            const { sendWhatsAppPaymentReceipt } = await import("@/app/actions/whatsapp-billing-alerts")
            await sendWhatsAppPaymentReceipt({
                tenantId: data.tenantId,
                amount: data.totalAmountInInr,
                credits: data.credits,
                newBalance: newCredits,
                paymentId: data.razorpay_payment_id,
                packageName: "Smart Link Top-up"
            })
        } catch (_) {}

        return {
            success: true,
            newBalance: newCredits,
            creditsAdded: data.credits,
            paymentId: data.razorpay_payment_id,
            totalPaid: data.totalAmountInInr
        }
    } catch (e: any) {
        console.error("verifyRazorpayPublicPayment Error:", e)
        return { success: false, error: e.message || "Payment verification failed." }
    }
}
