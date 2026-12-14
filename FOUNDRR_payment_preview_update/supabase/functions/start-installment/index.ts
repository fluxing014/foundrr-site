import { createClient } from "npm:@supabase/supabase-js@2";
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json" } });
const N30 = 30 * 24 * 60 * 60 * 1000;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return reply(401, { error: "Sign in first to continue." });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
  const siteUrl = (Deno.env.get("FOUNDRR_SITE_URL") || "").replace(/\/$/, "");
  if (!url || !serviceKey || !paystackSecret || !siteUrl) {
    return reply(503, { error: "The payment service still needs its private settings." });
  }
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  const user = authData.user;
  if (authError || !user?.id || !user.email) return reply(401, { error: "Please sign in again." });

  let body: any = {};
  try { body = await req.json(); } catch { /* an empty JSON body is acceptable */ }
  const { data: profile, error: profileError } = await admin.from("profiles")
    .select("id,email,access_tier,plan_code,installments_paid,reader_access_granted_at")
    .eq("id", user.id).single();
  if (profileError || !profile) return reply(404, { error: "Your member profile could not be loaded." });
  if (profile.access_tier !== "reader" || profile.plan_code !== "reader_installment") {
    return reply(403, { error: "Installments are available after the ₦2,000 reading-room payment." });
  }

  const { data: pendingRows, error: pendingError } = await admin.from("membership_payments")
    .select("provider_reference,amount_kobo,authorization_url,installment_number")
    .eq("user_id", user.id).eq("status", "pending").limit(1);
  if (pendingError) return reply(500, { error: "Could not check for an existing checkout." });
  if (pendingRows?.length) {
    const existing = pendingRows[0];
    if (existing.authorization_url) return reply(200, {
      authorization_url: existing.authorization_url,
      reference: existing.provider_reference,
      amount_kobo: existing.amount_kobo,
      installment_number: existing.installment_number,
      resumed: true,
    });
    return reply(409, { error: "A checkout is already being prepared. Wait briefly and try again." });
  }

  const { data: paidRows, error: paidError } = await admin.from("membership_payments")
    .select("amount_kobo").eq("user_id", user.id).eq("status", "success");
  if (paidError) return reply(500, { error: "Could not calculate your verified payment balance." });
  const paidTotal = (paidRows || []).reduce((sum, row) => sum + Number(row.amount_kobo || 0), 0);
  const readerDate = profile.reader_access_granted_at ? Date.parse(profile.reader_access_granted_at) : NaN;
  if (!Number.isFinite(readerDate)) return reply(409, { error: "The reader-payment date is missing. Contact FOUNDRR support." });
  const deadline = readerDate + N30;
  const expired = Date.now() > deadline;
  const dueStandard = 3500000 - paidTotal;
  if (dueStandard <= 0) return reply(409, { error: "Your verified payments already cover the standard full-access price." });

  let amountKobo: number;
  let installmentNumber: number | null = null;
  let paymentKind: string;
  if (expired) {
    amountKobo = Number(body?.amount_kobo);
    if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0 || amountKobo > dueStandard) {
      return reply(400, { error: `Enter an installment greater than zero and no more than the remaining ₦${(dueStandard / 100).toLocaleString("en-NG")}.` });
    }
    paymentKind = "full_standard_installment";
  } else {
    const next = Number(profile.installments_paid) + 1;
    if (next > 7) return reply(409, { error: "The promotional installment schedule is complete." });
    installmentNumber = next;
    amountKobo = next < 7 ? 185700 : 185500;
    paymentKind = "full_installment";
  }

  const reference = `FDR-${crypto.randomUUID()}`;
  const { error: insertError } = await admin.from("membership_payments").insert({
    user_id: user.id,
    payer_email: user.email.toLowerCase(),
    provider: "paystack",
    provider_reference: reference,
    payment_kind: paymentKind,
    amount_kobo: amountKobo,
    installment_number: installmentNumber,
    status: "pending",
  });
  if (insertError) {
    const { data: current } = await admin.from("membership_payments")
      .select("provider_reference,amount_kobo,authorization_url,installment_number")
      .eq("user_id", user.id).eq("status", "pending").limit(1);
    if (current?.[0]?.authorization_url) return reply(200, {
      authorization_url: current[0].authorization_url,
      reference: current[0].provider_reference,
      amount_kobo: current[0].amount_kobo,
      installment_number: current[0].installment_number,
      resumed: true,
    });
    return reply(409, { error: "A payment checkout is already pending. Finish or retry that checkout first." });
  }

  const payload = {
    email: user.email,
    amount: amountKobo,
    currency: "NGN",
    reference,
    callback_url: `${siteUrl}/dashboard.html?payment=return`,
    metadata: {
      user_id: user.id,
      checkout_kind: paymentKind,
      installment_number: installmentNumber,
      price_total_kobo: expired ? 3500000 : 1499700,
    },
  };
  const ir = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { authorization: `Bearer ${paystackSecret}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(payload),
  });
  let init: any;
  try { init = await ir.json(); } catch { init = null; }
  if (!ir.ok || !init?.status || !init?.data?.authorization_url) {
    await admin.from("membership_payments").update({ status: "failed" }).eq("provider_reference", reference);
    return reply(502, { error: "Paystack could not start this installment. No access was granted; try again." });
  }
  const { error: urlError } = await admin.from("membership_payments")
    .update({ authorization_url: init.data.authorization_url }).eq("provider_reference", reference);
  if (urlError) return reply(500, { error: "Checkout started but its secure link could not be saved. Contact FOUNDRR support before retrying." });
  return reply(200, { authorization_url: init.data.authorization_url, amount_kobo: amountKobo, installment_number: installmentNumber, reference });
});
