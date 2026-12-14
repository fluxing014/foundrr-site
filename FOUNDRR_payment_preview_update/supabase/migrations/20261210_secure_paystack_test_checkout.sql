-- FOUNDRR payment-test update. This migration is kept in an isolated working copy
-- until the payment flow is reviewed and deployed to the preview.
-- Rules: ₦2,000 reader entry; ₦14,997 promo total within 30 days of reader entry;
-- after 30 days, ₦35,000 standard total, crediting all verified payments;
-- standard-price installments may be flexible. Full access only after verification.

ALTER TABLE public.membership_payments
  ADD COLUMN IF NOT EXISTS authorization_url text;

ALTER TABLE public.membership_payments
  DROP CONSTRAINT IF EXISTS membership_payments_payment_kind_check;

ALTER TABLE public.membership_payments
  ADD CONSTRAINT membership_payments_payment_kind_check
  CHECK (payment_kind IN (
    'reader_entry', 'full_promo', 'full_standard',
    'full_installment', 'full_standard_installment'
  ));

-- A member must not create several simultaneous checkouts and accidentally pay twice.
CREATE UNIQUE INDEX IF NOT EXISTS membership_payments_one_pending_per_user_idx
  ON public.membership_payments (user_id)
  WHERE status = 'pending' AND user_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.apply_verified_paystack_payment(
  p_reference text,
  p_email text,
  p_amount_kobo integer,
  p_currency text DEFAULT 'NGN',
  p_installment_number smallint DEFAULT NULL,
  p_provider_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_payment public.membership_payments%ROWTYPE;
  v_kind text;
  v_num smallint;
  v_expected bigint;
  v_paid_before bigint := 0;
  v_paid_total bigint := 0;
  v_paid_at timestamptz;
  v_deadline timestamptz;
BEGIN
  IF COALESCE(trim(p_reference), '') = '' OR COALESCE(trim(p_email), '') = '' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'missing_reference_or_email');
  END IF;
  IF p_currency <> 'NGN' OR p_amount_kobo <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'currency_or_amount_invalid');
  END IF;

  SELECT * INTO v_profile
  FROM public.profiles p
  WHERE lower(p.email) = lower(trim(p_email))
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'matching_account_not_found');
  END IF;

  SELECT * INTO v_payment
  FROM public.membership_payments m
  WHERE m.provider_reference = p_reference
  FOR UPDATE;
  IF NOT FOUND THEN
    -- Only references created by our authenticated checkout flow may grant access.
    RETURN jsonb_build_object('ok', false, 'applied', false, 'reason', 'untracked_reference');
  END IF;
  IF v_payment.user_id IS DISTINCT FROM v_profile.id
     OR lower(v_payment.payer_email) <> lower(trim(p_email))
     OR v_payment.amount_kobo <> p_amount_kobo THEN
    RETURN jsonb_build_object('ok', false, 'applied', false, 'reason', 'reference_mismatch');
  END IF;
  IF v_payment.status = 'failed' THEN
    RETURN jsonb_build_object('ok', false, 'applied', false, 'reason', 'payment_marked_failed');
  END IF;
  IF v_payment.access_applied THEN
    RETURN jsonb_build_object('ok', true, 'applied', true, 'duplicate', true, 'access_tier', v_profile.access_tier);
  END IF;

  -- The schedule number is read from the server-created pending row, never trusted from metadata.
  v_num := v_payment.installment_number;
  v_kind := v_payment.payment_kind;
  v_paid_at := COALESCE(NULLIF(p_provider_payload->>'paid_at', '')::timestamptz, now());
  v_deadline := CASE WHEN v_profile.reader_access_granted_at IS NOT NULL
    THEN v_profile.reader_access_granted_at + interval '30 days' ELSE NULL END;

  UPDATE public.membership_payments
  SET status = 'success',
      verified_at = COALESCE(verified_at, v_paid_at),
      provider_payload = p_provider_payload
  WHERE id = v_payment.id;

  SELECT COALESCE(sum(m.amount_kobo), 0) INTO v_paid_before
  FROM public.membership_payments m
  WHERE m.user_id = v_profile.id AND m.status = 'success' AND m.id <> v_payment.id;

  IF v_kind = 'reader_entry' THEN
    IF p_amount_kobo <> 200000 OR v_profile.access_tier = 'full' THEN
      UPDATE public.membership_payments SET application_note = 'Reader-entry amount or member state mismatch; admin review required.' WHERE id = v_payment.id;
      RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'reader_entry_mismatch');
    END IF;
    UPDATE public.profiles SET
      access_tier = 'reader',
      plan_code = 'reader_installment',
      reader_access_granted_at = COALESCE(reader_access_granted_at, v_paid_at)
    WHERE id = v_profile.id;

  ELSIF v_kind = 'full_promo' THEN
    v_expected := 1499700 - v_paid_before;
    IF v_profile.access_tier = 'none' AND v_paid_before = 0
       AND v_profile.reader_access_granted_at IS NULL THEN
      -- The one-time ₦14,997 full-access offer can be bought without a reader entry.
      v_expected := 1499700;
    ELSIF v_profile.access_tier = 'reader' AND v_profile.plan_code = 'reader_installment'
       AND v_deadline IS NOT NULL AND v_paid_at <= v_deadline THEN
      -- Reader entry and other verified payments are credited toward the promo total.
      NULL;
    ELSE
      UPDATE public.membership_payments SET application_note = 'Promo plan/deadline mismatch; admin review required.' WHERE id = v_payment.id;
      RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'promo_amount_or_deadline_mismatch');
    END IF;
    IF v_expected <= 0 OR p_amount_kobo <> v_expected THEN
      UPDATE public.membership_payments SET application_note = 'Promo total/amount mismatch; admin review required.' WHERE id = v_payment.id;
      RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'promo_amount_or_deadline_mismatch');
    END IF;
    UPDATE public.profiles SET
      access_tier = 'full', plan_code = 'full_promo',
      installments_paid = 7, installment_balance_paid_kobo = 1299700,
      reader_access_granted_at = COALESCE(reader_access_granted_at, v_paid_at),
      full_access_granted_at = COALESCE(full_access_granted_at, v_paid_at)
    WHERE id = v_profile.id;

  ELSIF v_kind = 'full_standard' THEN
    v_expected := 3500000 - v_paid_before;
    IF v_profile.access_tier <> 'reader' OR v_profile.plan_code <> 'reader_installment'
       OR v_deadline IS NULL OR v_paid_at <= v_deadline
       OR v_expected <= 0 OR p_amount_kobo <> v_expected THEN
      UPDATE public.membership_payments SET application_note = 'Standard total mismatch; admin review required.' WHERE id = v_payment.id;
      RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'standard_amount_mismatch');
    END IF;
    UPDATE public.profiles SET
      access_tier = 'full', plan_code = 'full_standard',
      installments_paid = 7, installment_balance_paid_kobo = 1299700,
      reader_access_granted_at = COALESCE(reader_access_granted_at, v_paid_at),
      full_access_granted_at = COALESCE(full_access_granted_at, v_paid_at)
    WHERE id = v_profile.id;

  ELSIF v_kind = 'full_installment' THEN
    IF v_profile.access_tier <> 'reader' OR v_profile.plan_code <> 'reader_installment'
       OR v_deadline IS NULL OR v_num IS NULL THEN
      UPDATE public.membership_payments SET application_note = 'Promo installment requires an active reader plan; admin review required.' WHERE id = v_payment.id;
      RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'reader_plan_not_active');
    END IF;

    IF v_paid_at > v_deadline THEN
      -- A checkout started before the deadline but paid after it counts toward the ₦35,000 total.
      v_expected := 3500000 - v_paid_before;
      IF p_amount_kobo > v_expected OR v_expected <= 0 THEN
        UPDATE public.membership_payments SET application_note = 'Late installment exceeds remaining standard balance; admin review required.' WHERE id = v_payment.id;
        RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'standard_amount_mismatch');
      END IF;
      UPDATE public.membership_payments SET payment_kind = 'full_standard_installment', installment_number = NULL WHERE id = v_payment.id;
      SELECT COALESCE(sum(m.amount_kobo), 0) INTO v_paid_total
      FROM public.membership_payments m WHERE m.user_id = v_profile.id AND m.status = 'success';
      IF v_paid_total >= 3500000 THEN
        UPDATE public.profiles SET access_tier = 'full', plan_code = 'full_standard', full_access_granted_at = COALESCE(full_access_granted_at, v_paid_at) WHERE id = v_profile.id;
      END IF;
    ELSE
      v_expected := CASE WHEN v_num < 7 THEN 185700 ELSE 185500 END;
      IF v_num <> v_profile.installments_paid + 1 OR v_num > 7 OR p_amount_kobo <> v_expected THEN
        UPDATE public.membership_payments SET application_note = 'Promo installment amount/order mismatch; admin review required.' WHERE id = v_payment.id;
        RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'installment_schedule_mismatch');
      END IF;
      UPDATE public.profiles SET
        installments_paid = v_num,
        installment_balance_paid_kobo = LEAST(1299700, installment_balance_paid_kobo + p_amount_kobo),
        access_tier = CASE WHEN v_num = 7 THEN 'full' ELSE 'reader' END,
        full_access_granted_at = CASE WHEN v_num = 7 THEN COALESCE(full_access_granted_at, v_paid_at) ELSE full_access_granted_at END,
        plan_code = CASE WHEN v_num = 7 THEN 'full_promo' ELSE plan_code END
      WHERE id = v_profile.id;
    END IF;

  ELSIF v_kind = 'full_standard_installment' THEN
    v_expected := 3500000 - v_paid_before;
    IF v_profile.access_tier <> 'reader' OR v_profile.plan_code <> 'reader_installment'
       OR v_deadline IS NULL OR v_paid_at <= v_deadline OR p_amount_kobo > v_expected OR v_expected <= 0 THEN
      UPDATE public.membership_payments SET application_note = 'Flexible standard installment is not valid for the current plan/deadline; admin review required.' WHERE id = v_payment.id;
      RETURN jsonb_build_object('ok', true, 'applied', false, 'reason', 'standard_installment_not_valid');
    END IF;
    SELECT COALESCE(sum(m.amount_kobo), 0) INTO v_paid_total
    FROM public.membership_payments m WHERE m.user_id = v_profile.id AND m.status = 'success';
    IF v_paid_total >= 3500000 THEN
      UPDATE public.profiles SET access_tier = 'full', plan_code = 'full_standard', full_access_granted_at = COALESCE(full_access_granted_at, v_paid_at) WHERE id = v_profile.id;
    END IF;

  ELSE
    UPDATE public.membership_payments SET application_note = 'Unknown payment type; admin review required.' WHERE id = v_payment.id;
    RETURN jsonb_build_object('ok', false, 'applied', false, 'reason', 'unknown_payment_kind');
  END IF;

  UPDATE public.membership_payments SET access_applied = true, application_note = '' WHERE id = v_payment.id;
  SELECT * INTO v_profile FROM public.profiles WHERE id = v_profile.id;
  RETURN jsonb_build_object(
    'ok', true, 'applied', true, 'duplicate', false,
    'payment_kind', v_kind, 'access_tier', v_profile.access_tier,
    'installments_paid', v_profile.installments_paid,
    'installment_balance_paid_kobo', v_profile.installment_balance_paid_kobo
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_verified_paystack_payment(text,text,integer,text,smallint,jsonb) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_verified_paystack_payment(text,text,integer,text,smallint,jsonb) TO service_role;
