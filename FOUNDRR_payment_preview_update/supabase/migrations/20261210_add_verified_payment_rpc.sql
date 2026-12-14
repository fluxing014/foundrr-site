-- Apply only a server-verified Paystack transaction. The unique provider reference makes retries idempotent.
alter table public.membership_payments
  add column if not exists access_applied boolean not null default false,
  add column if not exists application_note text not null default '';

create or replace function public.apply_verified_paystack_payment(
  p_reference text,
  p_email text,
  p_amount_kobo integer,
  p_currency text default 'NGN',
  p_installment_number smallint default null,
  p_provider_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_profile public.profiles%rowtype;
  v_payment public.membership_payments%rowtype;
  v_kind text;
  v_num smallint;
  v_expected integer;
  v_inserted boolean := false;
begin
  if coalesce(trim(p_reference), '') = '' or coalesce(trim(p_email), '') = '' then
    return jsonb_build_object('ok', false, 'reason', 'missing_reference_or_email');
  end if;
  if p_currency <> 'NGN' or p_amount_kobo <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'currency_or_amount_invalid');
  end if;

  if p_amount_kobo = 200000 then
    v_kind := 'reader_entry';
  elsif p_amount_kobo = 1499700 then
    v_kind := 'full_promo';
  elsif p_amount_kobo = 3500000 then
    v_kind := 'full_standard';
  elsif p_amount_kobo in (185700,185500) then
    v_kind := 'full_installment';
  else
    return jsonb_build_object('ok', false, 'reason', 'unrecognized_amount');
  end if;

  select * into v_profile
    from public.profiles p
    where lower(p.email) = lower(trim(p_email))
    for update;

  select * into v_payment
    from public.membership_payments m
    where m.provider_reference = p_reference
    for update;

  if found then
    if v_payment.amount_kobo <> p_amount_kobo or v_payment.payer_email <> lower(trim(p_email)) then
      return jsonb_build_object('ok', false, 'reason', 'reference_mismatch');
    end if;
    if v_payment.access_applied then
      return jsonb_build_object('ok', true, 'duplicate', true, 'access_tier', coalesce(v_profile.access_tier, 'unmatched'));
    end if;
    update public.membership_payments
      set status = 'success', verified_at = coalesce(verified_at, now()),
          provider_payload = p_provider_payload,
          user_id = coalesce(user_id, v_profile.id)
      where id = v_payment.id;
  else
    insert into public.membership_payments (
      user_id, payer_email, provider_reference, payment_kind, amount_kobo,
      installment_number, status, verified_at, provider_payload
    ) values (
      v_profile.id, lower(trim(p_email)), p_reference, v_kind, p_amount_kobo,
      p_installment_number, 'success', now(), p_provider_payload
    ) returning * into v_payment;
    v_inserted := true;
  end if;

  if v_profile.id is null then
    update public.membership_payments set application_note = 'Verified payment; matching member account not found yet.' where id = v_payment.id;
    return jsonb_build_object('ok', true, 'applied', false, 'reason', 'matching_account_not_found');
  end if;

  if v_kind = 'reader_entry' then
    update public.profiles set
      access_tier = case when access_tier = 'full' then 'full' else 'reader' end,
      plan_code = case when access_tier = 'full' then plan_code else 'reader_installment' end,
      reader_access_granted_at = coalesce(reader_access_granted_at, now())
    where id = v_profile.id;
  elsif v_kind in ('full_promo','full_standard') then
    update public.profiles set
      access_tier = 'full',
      plan_code = v_kind,
      installments_paid = 7,
      installment_balance_paid_kobo = 1299700,
      reader_access_granted_at = coalesce(reader_access_granted_at, now()),
      full_access_granted_at = coalesce(full_access_granted_at, now())
    where id = v_profile.id;
  else
    if v_profile.access_tier <> 'reader' or v_profile.plan_code <> 'reader_installment' then
      update public.membership_payments set application_note = 'Verified installment payment needs admin review; reader plan is not active.' where id = v_payment.id;
      return jsonb_build_object('ok', true, 'applied', false, 'reason', 'reader_plan_not_active');
    end if;
    v_num := coalesce(p_installment_number, v_profile.installments_paid + 1);
    v_expected := case when v_num < 7 then 185700 else 185500 end;
    if v_num <> v_profile.installments_paid + 1 or v_num > 7 or p_amount_kobo <> v_expected then
      update public.membership_payments set application_note = 'Verified installment amount/order differs from the member schedule; admin review required.' where id = v_payment.id;
      return jsonb_build_object('ok', true, 'applied', false, 'reason', 'installment_schedule_mismatch');
    end if;
    update public.membership_payments set installment_number = v_num where id = v_payment.id;
    update public.profiles set
      installments_paid = v_num,
      installment_balance_paid_kobo = least(1299700, installment_balance_paid_kobo + p_amount_kobo),
      access_tier = case when v_num = 7 then 'full' else 'reader' end,
      full_access_granted_at = case when v_num = 7 then coalesce(full_access_granted_at, now()) else full_access_granted_at end
    where id = v_profile.id;
  end if;

  update public.membership_payments set access_applied = true, application_note = '' where id = v_payment.id;
  select * into v_profile from public.profiles where id = v_profile.id;
  return jsonb_build_object(
    'ok', true,
    'applied', true,
    'duplicate', false,
    'payment_kind', v_kind,
    'access_tier', v_profile.access_tier,
    'installments_paid', v_profile.installments_paid,
    'installment_balance_paid_kobo', v_profile.installment_balance_paid_kobo
  );
end;
$$;

revoke all on function public.apply_verified_paystack_payment(text,text,integer,text,smallint,jsonb) from public, anon, authenticated;
grant execute on function public.apply_verified_paystack_payment(text,text,integer,text,smallint,jsonb) to service_role;
