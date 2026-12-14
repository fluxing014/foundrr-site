import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization, x-paystack-signature",
  "access-control-allow-methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, "content-type": "application/json" },
});
function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function signatureFor(secret: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
}
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "POST only" });
  const apiSecret = Deno.env.get("PAYSTACK_SECRET_KEY") || "";
  if (!apiSecret) return reply(503, { error: "Paystack server settings are missing." });
  const raw = await req.text();
  const sentSignature = (req.headers.get("x-paystack-signature") || "").toLowerCase();
  if (!sentSignature || !safeEqual(sentSignature, await signatureFor(apiSecret, raw))) {
    return reply(401, { error: "Invalid Paystack signature." });
  }
  let event: any;
  try { event = JSON.parse(raw); } catch { return reply(400, { error: "Invalid JSON." }); }
  const reference = String(event?.data?.reference || "").trim();
  if (!reference) return reply(400, { error: "Missing transaction reference." });
  if (event?.event !== "charge.success" && event?.event !== "charge.failed") {
    return reply(200, { received: true, ignored: true });
  }
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !serviceKey) return reply(503, { error: "Supabase server settings are missing." });
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const verifyResponse = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { authorization: `Bearer ${apiSecret}`, accept: "application/json" },
  });
  if (!verifyResponse.ok) return reply(502, { error: "Could not verify transaction; retry webhook." });
  const verification = await verifyResponse.json();
  const tx = verification?.data;
  if (!verification?.status || String(tx?.reference || "") !== reference) {
    return reply(200, { received: true, applied: false, reason: "transaction_not_verified" });
  }
  if (tx?.status === "failed") {
    const { error } = await admin.from("membership_payments")
      .update({ status: "failed" }).eq("provider_reference", reference).eq("status", "pending");
    if (error) return reply(500, { error: "Failed payment could not be recorded; retry webhook." });
    return reply(200, { received: true, applied: false, reason: "payment_failed" });
  }
  if (tx?.status !== "success") return reply(200, { received: true, applied: false, reason: "transaction_not_successful" });
  const email = String(tx?.customer?.email || "").trim().toLowerCase();
  const amount = Number(tx?.amount);
  const currency = String(tx?.currency || "").toUpperCase();
  if (!email || !Number.isSafeInteger(amount) || currency !== "NGN") {
    return reply(200, { received: true, applied: false, reason: "invalid_transaction_details" });
  }
  const safePayload = {
    status: tx.status, amount: tx.amount, currency: tx.currency,
    paid_at: tx.paid_at || null, channel: tx.channel || null,
  };
  const { data, error } = await admin.rpc("apply_verified_paystack_payment", {
    p_reference: reference,
    p_email: email,
    p_amount_kobo: amount,
    p_currency: currency,
    p_installment_number: null,
    p_provider_payload: safePayload,
  });
  if (error) return reply(500, { error: "Verified payment could not be recorded; Paystack can retry webhook." });
  return reply(200, { received: true, result: data });
});
