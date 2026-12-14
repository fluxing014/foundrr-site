import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, "content-type": "application/json" },
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  const paystackSecret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!token) return reply(401, { error: "Sign in with the email used at Paystack, then retry." });
  if (!paystackSecret || !url || !serviceKey) return reply(503, { error: "Payment verification is not configured yet." });
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  if (authError || !authData.user?.email) return reply(401, { error: "Please sign in again." });

  let body: any;
  try { body = await req.json(); } catch { return reply(400, { error: "Invalid request." }); }
  const reference = String(body?.reference || "").trim();
  if (!reference) return reply(400, { error: "Missing Paystack reference." });
  const verifyResponse = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { authorization: `Bearer ${paystackSecret}`, accept: "application/json" },
  });
  if (!verifyResponse.ok) return reply(502, { error: "Paystack could not verify this payment." });
  const verification = await verifyResponse.json();
  const tx = verification?.data;
  if (!verification?.status || String(tx?.reference || "") !== reference) return reply(402, { error: "Paystack has not confirmed this reference." });
  if (tx?.status === "failed") {
    await admin.from("membership_payments").update({ status: "failed" }).eq("provider_reference", reference).eq("status", "pending");
    return reply(402, { error: "Paystack confirms this payment failed. No access was granted; you can try again." });
  }
  if (tx?.status !== "success") return reply(402, { error: "Paystack has not confirmed a successful payment yet." });
  const email = String(tx?.customer?.email || "").trim().toLowerCase();
  if (email !== authData.user.email.toLowerCase()) return reply(403, { error: "Sign in with the same email address used for payment." });
  const amount = Number(tx?.amount);
  const currency = String(tx?.currency || "").toUpperCase();
  if (!Number.isSafeInteger(amount) || currency !== "NGN") return reply(400, { error: "Transaction currency or amount is not valid for this membership." });
  const safePayload = { status: tx.status, amount: tx.amount, currency: tx.currency, paid_at: tx.paid_at || null, channel: tx.channel || null };
  const { data: applied, error: applyError } = await admin.rpc("apply_verified_paystack_payment", {
    p_reference: reference,
    p_email: email,
    p_amount_kobo: amount,
    p_currency: currency,
    p_installment_number: null,
    p_provider_payload: safePayload,
  });
  if (applyError) return reply(500, { error: "Payment verified, but membership update needs a retry." });
  const { data: profile, error: profileError } = await admin.from("profiles")
    .select("id,email,display_name,role,access_tier,plan_code,installments_paid,installment_balance_paid_kobo,reader_access_granted_at,full_access_granted_at")
    .eq("id", authData.user.id).single();
  if (profileError) return reply(500, { error: "Payment verified; profile refresh failed." });
  return reply(200, { ok: true, result: applied, profile });
});
