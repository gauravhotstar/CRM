-- Enforce database-level idempotency for IVR campaign settlements, gradual recovery installments, & Razorpay recharges.
-- Note: historical duplicate rows for campaigns a197a704-aeff-4444-876e-0d8ddaf1e676
-- and 8c585af2-c877-48a6-a3c3-22443abf9a1c were already refunded via DUPLICATE_BILLING_REFUND on Nov 30.
-- To enable the unique index cleanly, first tag legacy duplicate rows' reference_id with ':dup:<id>'
-- without triggering balance changes, then create the unique partial index.
-- Note: IVR_CAMPAIGN_ADJUSTMENT is intentionally excluded because a completed broadcast may receive
-- multiple positive true-up adjustments as delayed CDRs settle.

BEGIN;

UPDATE public.wallet_ledger wl
SET reference_id = wl.reference_id || ':dup:' || wl.id::text
WHERE wl.transaction_type IN ('IVR_CAMPAIGN_CONSUMPTION', 'IVR_BILLING_RECOVERY', 'RECHARGE')
  AND wl.reference_id IS NOT NULL
  AND wl.id NOT IN (
    SELECT DISTINCT ON (reference_id, transaction_type) id
    FROM public.wallet_ledger
    WHERE transaction_type IN ('IVR_CAMPAIGN_CONSUMPTION', 'IVR_BILLING_RECOVERY', 'RECHARGE')
      AND reference_id IS NOT NULL
    ORDER BY reference_id, transaction_type, created_at DESC
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_ledger_unique_ivr_settlement
  ON public.wallet_ledger (reference_id, transaction_type)
  WHERE reference_id IS NOT NULL
    AND transaction_type IN ('IVR_CAMPAIGN_CONSUMPTION', 'IVR_BILLING_RECOVERY', 'RECHARGE');

COMMIT;
