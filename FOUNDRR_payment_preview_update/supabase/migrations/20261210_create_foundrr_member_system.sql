-- FOUNDRR member system: Supabase Auth profiles, payment ledger, gated content and private files.
-- Access levels: none, reader (₦2,000 entry), full (₦14,997 promo or ₦35,000 standard).
-- The ₦2,000 reader payment is credited toward full access; seven flexible installments
-- split the remaining ₦12,997 as 6 × ₦1,857 and 1 × ₦1,855.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  display_name text not null default '',
  role text not null default 'member' check (role in ('member','admin')),
  access_tier text not null default 'none' check (access_tier in ('none','reader','full')),
  plan_code text not null default 'none' check (plan_code in ('none','reader_installment','full_promo','full_standard')),
  installments_paid smallint not null default 0 check (installments_paid between 0 and 7),
  installment_balance_paid_kobo integer not null default 0 check (installment_balance_paid_kobo between 0 and 1299700),
  reader_access_granted_at timestamptz,
  full_access_granted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.content_items (
  id uuid primary key default gen_random_uuid(),
  content_type text not null check (content_type in ('blog','pdf')),
  minimum_tier text not null default 'reader' check (minimum_tier in ('reader','full')),
  title text not null,
  slug text not null unique,
  excerpt text not null default '',
  body_markdown text not null default '',
  storage_path text,
  is_published boolean not null default false,
  published_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint content_items_file_or_body check (
    (content_type = 'blog' and length(body_markdown) > 0)
    or (content_type = 'pdf' and storage_path is not null)
  )
);

create table if not exists public.vault_products (
  id uuid primary key default gen_random_uuid(),
  title text not null unique,
  category text not null default '',
  description text not null default '',
  destination_url text not null,
  display_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.membership_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  payer_email text not null,
  provider text not null default 'paystack' check (provider = 'paystack'),
  provider_reference text not null unique,
  payment_kind text not null check (payment_kind in ('reader_entry','full_promo','full_standard','full_installment')),
  amount_kobo integer not null check (amount_kobo > 0),
  installment_number smallint check (installment_number between 1 and 7),
  status text not null default 'pending' check (status in ('pending','success','failed')),
  verified_at timestamptz,
  provider_payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists content_items_published_idx on public.content_items (is_published, published_at desc);
create index if not exists membership_payments_user_idx on public.membership_payments (user_id, created_at desc);
create index if not exists membership_payments_email_idx on public.membership_payments (lower(payer_email), created_at desc);

create or replace function public.set_foundrr_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.is_foundrr_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.role = 'admin'
  );
$$;

create or replace function public.handle_foundrr_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, display_name)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'full_name', '')
  )
  on conflict (id) do update set email = excluded.email;
  return new;
end;
$$;

create or replace trigger foundrr_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_foundrr_new_user();

create or replace trigger foundrr_profiles_updated
  before update on public.profiles
  for each row execute procedure public.set_foundrr_updated_at();
create or replace trigger foundrr_content_items_updated
  before update on public.content_items
  for each row execute procedure public.set_foundrr_updated_at();
create or replace trigger foundrr_vault_products_updated
  before update on public.vault_products
  for each row execute procedure public.set_foundrr_updated_at();

alter table public.profiles enable row level security;
alter table public.content_items enable row level security;
alter table public.vault_products enable row level security;
alter table public.membership_payments enable row level security;

grant usage on schema public to authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.content_items to authenticated;
grant select, insert, update, delete on public.vault_products to authenticated;
grant select on public.membership_payments to authenticated;

create policy "profiles_read_self_or_admin" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_foundrr_admin());
create policy "profiles_admin_update" on public.profiles
  for update to authenticated
  using (public.is_foundrr_admin())
  with check (public.is_foundrr_admin());

create policy "content_read_by_tier" on public.content_items
  for select to authenticated
  using (
    public.is_foundrr_admin()
    or (
      is_published
      and exists (
        select 1 from public.profiles p
        where p.id = auth.uid()
          and (p.access_tier = 'full' or (p.access_tier = 'reader' and content_items.minimum_tier = 'reader'))
      )
    )
  );
create policy "content_admin_manage" on public.content_items
  for all to authenticated
  using (public.is_foundrr_admin())
  with check (public.is_foundrr_admin());

create policy "vault_full_members_read" on public.vault_products
  for select to authenticated
  using (
    public.is_foundrr_admin()
    or (is_active and exists (select 1 from public.profiles p where p.id = auth.uid() and p.access_tier = 'full'))
  );
create policy "vault_admin_manage" on public.vault_products
  for all to authenticated
  using (public.is_foundrr_admin())
  with check (public.is_foundrr_admin());

create policy "payments_read_self_or_admin" on public.membership_payments
  for select to authenticated
  using (user_id = auth.uid() or public.is_foundrr_admin());
-- No client insert/update policies for payments. Only trusted server-side functions using the service role may record payment events.

insert into storage.buckets (id, name, public)
values ('foundrr-content', 'foundrr-content', false)
on conflict (id) do update set public = false;

create policy "foundrr_private_content_read_by_tier" on storage.objects
  for select to authenticated
  using (
    bucket_id = 'foundrr-content'
    and (
      public.is_foundrr_admin()
      or exists (
        select 1
        from public.content_items ci
        join public.profiles p on p.id = auth.uid()
        where ci.storage_path = storage.objects.name
          and ci.is_published
          and (p.access_tier = 'full' or (p.access_tier = 'reader' and ci.minimum_tier = 'reader'))
      )
    )
  );
create policy "foundrr_admin_upload_content" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'foundrr-content' and public.is_foundrr_admin());
create policy "foundrr_admin_update_content" on storage.objects
  for update to authenticated
  using (bucket_id = 'foundrr-content' and public.is_foundrr_admin())
  with check (bucket_id = 'foundrr-content' and public.is_foundrr_admin());
create policy "foundrr_admin_delete_content" on storage.objects
  for delete to authenticated
  using (bucket_id = 'foundrr-content' and public.is_foundrr_admin());

revoke all on function public.is_foundrr_admin() from public;
grant execute on function public.is_foundrr_admin() to authenticated;
revoke all on function public.handle_foundrr_new_user() from public;
revoke all on function public.set_foundrr_updated_at() from public;
