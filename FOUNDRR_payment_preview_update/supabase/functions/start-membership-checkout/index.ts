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

  const authorization = req.headers.get("authorization") || "";
  const token = authorization.toLowerCase().startsWith("bearer ")
    ? authorization.slice(7).trim()
    : authorization.trim();
  if (!token) return reply(401, { error: "Sign in first to continue." });

  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
  const rawSiteUrl = Deno.env.get("FOUNDRR_SITE_URL") || "";
  const siteUrl = rawSiteUrl.endsWith("/") ? rawSiteUrl.slice(0, -1) : rawSiteUrl;
  if (!url || !serviceKey || !paystackSecret || !siteUrl) {
    return reply(503, { error: "The payment service still needs its private server settings." });
  }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  const user = authData.user;
  if (authError || !user?.id || !user.email) return reply(401, { error: "Please sign in again." });

  let body: any;
  try { body = await req.json(); } catch { return reply(400, { error: "Invalid request." }); }
  const kind = String(body?.kind || "");
  const allowed = new Set(["reader_entry", "full_promo", "full_standard"]);
  if (!allowed.has(kind)) return reply(400, { error: "Choose a valid FOUNDRR membership option." });

  const { data: profile, error: profileError } = await admin
    .from("profiles")
    .select("id,email,access_tier,plan_code,installments_paid,reader_access_granted_at")
    .eq("id", user.id)
    .single();
  if (profileError || !profile) return reply(404, { error: "Your member profile could not be loaded." });
  if (profile.access_tier === "full") return reply(409, { error: "Full vault access is already active." });

  const { data: pendingRows, error: pendingError } = await admin
    .from("membership_payments")
    .select("provider_reference,payment_kind,amount_kobo,authorization_url")
    .eq("user_id", user.id)
    .eq("status", "pending")
    .limit(1);
  if (pendingError) return reply(500, { error: "Could not check for an existing checkout." });
  if (pendingRows?.length) {
    const existing = pendingRows[0];
    if (existing.payment_kind !== kind) {
      return reply(409, { error: "A different payment checkout is already pending. Finish or resolve that checkout before choosing another option." });
    }
    if (existing.authorization_url) {
      return reply(200, {
        authorization_url: existing.authorization_url,
        reference: existing.provider_reference,
        amount_kobo: existing.amount_kobo,
        resumed: true,
      });
    }
    return reply(409, { error: "A checkout is already being prepared. Wait briefly and try again." });
  }

  const { data: paidRows, error: paidError } = await admin
    .from("membership_payments")
    .select("amount_kobo")
    .eq("user_id", user.id)
    .eq("status", "success");
  if (paidError) return reply(500, { error: "Could not calculate your verified payment balance." });
  const paidTotal = (paidRows || []).reduce((sum, row) => sum + Number(row.amount_kobo || 0), 0);
  const readerDate = profile.reader_access_granted_at ? Date.parse(profile.reader_access_granted_at) : NaN;
  const deadline = Number.isFinite(readerDate) ? readerDate + N30 : null;
  const expired = deadline !== null && Date.now() > deadline;

  let amountKobo = 0;
  let paymentKind = kind;
  if (kind === "reader_entry") {
    if (profile.access_tier !== "none" || paidTotal > 0) {
      return reply(409, { error: "Reader entry is already active or a verified payment already exists." });
    }
    amountKobo = 200000;
  } else if (kind === "full_promo") {
    if (profile.access_tier === "none" && paidTotal === 0) {
      // One-time full-access option: full ₦14,997 charge, no reader payment required.
      amountKobo = 1499700;
    } else {
      if (profile.access_tier !== "reader" || profile.plan_code !== "reader_installment" || deadline === null) {
        return reply(403, { error: "Choose the ₦14,997 full-payment option or first complete the ₦2,000 reader payment." });
      }
      if (expired) return reply(409, { error: "The 30-day offer has expired. Standard full-access pricing now applies." });
      amountKobo = 1499700 - paidTotal;
      if (amountKobo <= 0) return reply(409, { error: "Your verified payments already cover the promotional total." });
    }
  } else {
    if (profile.access_tier !== "reader" || profile.plan_code !== "reader_installment" || deadline === null) {
      return reply(403, { error: "Complete the ₦2,000 reader payment before upgrading to full access." });
    }
    if (!expired) return reply(409, { error: "The promotional price is still active. Standard pricing applies after the 30-day deadline." });
    amountKobo = 3500000 - paidTotal;
    if (amountKobo <= 0) return reply(409, { error: "Your verified payments already cover the standard full-access price." });
  }

  const reference = `FDR-${crypto.randomUUID()}`;
  const payload = {
    email: user.email,
    amount: amountKobo,
    currency: "NGN",
    reference,
    callback_url: `${siteUrl}/dashboard.html?payment=return`,
    metadata: {
      user_id: user.id,
      checkout_kind: paymentKind,
      price_total_kobo: kind === "full_standard" ? 3500000 : kind === "full_promo" ? 1499700 : 200000,
      custom_fields: [{ display_name: "FOUNDRR membership", variable_name: "foundrr_membership", value: paymentKind }],
    },
  };

  const { error: insertError } = await admin.from("membership_payments").insert({
    user_id: user.id,
    payer_email: user.email.toLowerCase(),
    provider: "paystack",
    provider_reference: reference,
    payment_kind: paymentKind,
    amount_kobo: amountKobo,
    status: "pending",
  });
  if (insertError) {
    // A concurrent request may have reserved the single pending checkout first.
    const { data: current } = await admin.from("membership_payments")
      .select("provider_reference,payment_kind,amount_kobo,authorization_url")
      .eq("user_id", user.id).eq("status", "pending").limit(1);
    if (current?.[0]?.payment_kind === kind && current[0].authorization_url) return reply(200, {
      authorization_url: current[0].authorization_url,
      reference: current[0].provider_reference,
      amount_kobo: current[0].amount_kobo,
      resumed: true,
    });
    return reply(409, { error: "A payment checkout is already pending. Finish or retry that checkout first." });
  }

  const initResponse = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: {
      authorization: `Bearer ${paystackSecret}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  let init: any;
  try { init = await initResponse.json(); } catch { init = null; }
  if (!initResponse.ok || !init?.status || !init?.data?.authorization_url) {
    await admin.from("membership_payments").update({ status: "failed" }).eq("provider_reference", reference);
    return reply(502, { error: "Paystack could not start this checkout. No access was granted; try again." });
  }

  const { error: urlError } = await admin.from("membership_payments")
    .update({ authorization_url: init.data.authorization_url })
    .eq("provider_reference", reference);
  if (urlError) {
    return reply(500, { error: "Checkout started but its secure link could not be saved. Contact FOUNDRR support before retrying." });
  }
  return reply(200, { authorization_url: init.data.authorization_url, amount_kobo: amountKobo, reference });
});
