-- Prevent any authenticated session, including admins, from directly changing
-- profile tiers or payment-derived profile fields through PostgREST.
-- The service-role-only apply_verified_paystack_payment RPC remains the writer.
REVOKE UPDATE ON TABLE public.profiles FROM authenticated;
