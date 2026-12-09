-- Apply to an existing Supabase project to install interbank transfer support.

-- Ensure profile_id is nullable if it exists on older databases
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'transactions' and column_name = 'profile_id'
  ) then
    alter table public.transactions alter column profile_id drop not null;
  end if;
end $$;

create table if not exists public.interbank_transfers (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.users(id) on delete cascade,
  recipient_id uuid references public.users(id) on delete set null,
  sender_transaction_id uuid not null unique references public.transactions(id) on delete cascade,
  recipient_transaction_id uuid unique references public.transactions(id) on delete cascade,
  bank_name text not null,
  routing_number text,
  swift_bic text,
  account_number text not null,
  account_name text not null,
  amount numeric(14,2) not null check (amount > 0),
  fee numeric(14,2) not null default 0.00 check (fee >= 0),
  transfer_type text not null default 'instant' check (transfer_type in ('instant', 'standard', 'wire', 'ach')),
  reference text not null unique,
  note text,
  status text not null default 'completed' check (status in ('pending', 'completed', 'rejected')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Row level security
alter table public.interbank_transfers enable row level security;

drop policy if exists "Users can read own transfers" on public.interbank_transfers;
create policy "Users can read own transfers"
on public.interbank_transfers for select
to authenticated
using (sender_id = auth.uid() or recipient_id = auth.uid());

grant select on public.interbank_transfers to authenticated;
grant all on public.interbank_transfers to service_role;

-- Atomic interbank transfer function (with transfer speed fee support)
create or replace function public.execute_interbank_transfer(
  p_sender_id uuid,
  p_recipient_identifier text,
  p_bank_name text,
  p_account_number text,
  p_routing_number text,
  p_account_name text,
  p_amount numeric,
  p_note text default null,
  p_transfer_type text default 'instant',
  p_fee numeric default null
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_sender_status text;
  v_sender_name text;
  v_sender_account_id text;
  v_recipient_id uuid;
  v_recipient_status text;
  v_recipient_name text;
  v_recipient_account_id text;
  v_available numeric;
  v_amount numeric(14,2);
  v_fee numeric(14,2);
  v_total_debit numeric(14,2);
  v_reference text;
  v_now timestamptz := now();
  v_sender_txn_id uuid;
  v_recipient_txn_id uuid;
  v_transfer_id uuid;
  v_bank_name text;
  v_account_number text;
  v_account_name text;
  v_transfer_type text;
  v_has_profile_id boolean := false;
  v_fee_desc text := '';
  v_sender_desc text;
  v_recipient_desc text;
begin
  if p_sender_id is null then
    raise exception 'Unauthorized sender.' using errcode = 'P0001';
  end if;

  v_amount := round(coalesce(p_amount, 0), 2);
  if v_amount < 1.00 then
    raise exception 'Transfer amount must be at least $1.00.' using errcode = 'P0001';
  end if;
  if v_amount > 1000000.00 then
    raise exception 'Transfer amount exceeds maximum limit ($1,000,000.00).' using errcode = 'P0001';
  end if;

  v_bank_name := trim(coalesce(p_bank_name, 'PayBridge Bank'));
  v_account_number := trim(coalesce(p_account_number, ''));
  v_account_name := trim(coalesce(p_account_name, ''));
  v_transfer_type := lower(trim(coalesce(p_transfer_type, 'instant')));

  if v_account_number = '' then
    raise exception 'Account number is required.' using errcode = 'P0001';
  end if;
  if v_account_name = '' then
    raise exception 'Account holder name is required.' using errcode = 'P0001';
  end if;
  if v_transfer_type not in ('instant', 'standard', 'wire', 'ach') then
    v_transfer_type := 'instant';
  end if;

  -- Lock sender row for update to serialize balance checks
  select status, full_name, account_id
  into v_sender_status, v_sender_name, v_sender_account_id
  from public.users
  where id = p_sender_id
  for update;

  if not found or v_sender_status <> 'active' then
    raise exception 'An active account is required to transfer funds.' using errcode = 'P0001';
  end if;

  -- Check sender available balance
  select coalesce(sum(case
    when type in ('deposit', 'admin_adjustment') and lower(status::text) in ('completed', 'approved', 'complete', 'success', 'succeeded') then amount
    when type in ('withdrawal', 'withdraw', 'transfer') and lower(status::text) in ('pending', 'completed', 'approved', 'complete', 'success', 'succeeded') then -amount
    else 0
  end), 0) into v_available
  from public.transactions where user_id = p_sender_id;

  -- Lookup recipient among PayBridge users
  select id, status, full_name, account_id
  into v_recipient_id, v_recipient_status, v_recipient_name, v_recipient_account_id
  from public.users
  where (
    lower(account_id) = lower(trim(coalesce(p_recipient_identifier, v_account_number)))
    or (coalesce(p_recipient_identifier, '') <> '' and lower(coalesce(username, '')) = lower(trim(p_recipient_identifier)))
    or (coalesce(p_recipient_identifier, '') <> '' and lower(coalesce(email, '')) = lower(trim(p_recipient_identifier)))
    or lower(account_id) = lower(v_account_number)
  )
  limit 1;

  if v_recipient_id is not null and v_recipient_id = p_sender_id then
    raise exception 'Cannot transfer funds to your own account.' using errcode = 'P0001';
  end if;

  -- Calculate fee based on transfer speed choice and destination
  -- Internal member-to-member transfers are always free ($0.00).
  -- External commercial bank transfers:
  --   Instant: $2.50
  --   Wire: $15.00
  --   Standard ACH: $0.00 (Free)
  if p_fee is not null and p_fee >= 0 then
    v_fee := round(p_fee, 2);
  elsif v_recipient_id is not null then
    v_fee := 0.00;
  elsif v_transfer_type = 'instant' then
    v_fee := 2.50;
  elsif v_transfer_type = 'wire' then
    v_fee := 15.00;
  else
    v_fee := 0.00;
  end if;

  v_total_debit := v_amount + v_fee;

  if v_total_debit > v_available then
    raise exception 'Insufficient available balance to cover transfer amount and fee.' using errcode = 'P0001';
  end if;

  -- Check if legacy profile_id column exists on public.transactions
  select exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'transactions' and column_name = 'profile_id'
  ) into v_has_profile_id;

  v_reference := 'ITX-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 10));

  if v_fee > 0 then
    v_fee_desc := ' [Fee: $' || trim(to_char(v_fee, 'FM999,999,990.00')) || ']';
  end if;

  v_sender_desc := 'Interbank transfer to ' || coalesce(v_recipient_name, v_account_name) || ' (' || v_bank_name || ' · ' || coalesce(v_recipient_account_id, v_account_number) || ')' || v_fee_desc || case when coalesce(p_note, '') <> '' then ' — ' || trim(p_note) else '' end;

  if v_recipient_id is not null then
    if v_recipient_status <> 'active' then
      raise exception 'Recipient account is currently inactive.' using errcode = 'P0001';
    end if;

    v_recipient_desc := 'Interbank transfer from ' || v_sender_name || ' (' || coalesce(v_bank_name, 'PayBridge Bank') || ' · ' || v_sender_account_id || ')' || case when coalesce(p_note, '') <> '' then ' — ' || trim(p_note) else '' end;

    -- Debit sender (total debit = transfer amount + speed fee)
    if v_has_profile_id then
      execute 'insert into public.transactions (
        user_id, profile_id, type, status, amount, method_key, method_label,
        description, reference, completed_at, created_at, updated_at
      )
      values ($1, $1, ''transfer'', ''completed'', $2, ''interbank'', ''Interbank Transfer'', $3, $4, $5, $5, $5)
      returning id'
      into v_sender_txn_id
      using p_sender_id, v_total_debit, v_sender_desc, v_reference, v_now;

      execute 'insert into public.transactions (
        user_id, profile_id, type, status, amount, method_key, method_label,
        description, reference, completed_at, created_at, updated_at
      )
      values ($1, $1, ''deposit'', ''completed'', $2, ''interbank'', ''Interbank Transfer'', $3, $4, $5, $5, $5)
      returning id'
      into v_recipient_txn_id
      using v_recipient_id, v_amount, v_recipient_desc, v_reference, v_now;
    else
      insert into public.transactions (
        user_id, type, status, amount, method_key, method_label,
        description, reference, completed_at, created_at, updated_at
      )
      values (
        p_sender_id,
        'transfer',
        'completed',
        v_total_debit,
        'interbank',
        'Interbank Transfer',
        v_sender_desc,
        v_reference,
        v_now,
        v_now,
        v_now
      )
      returning id into v_sender_txn_id;

      insert into public.transactions (
        user_id, type, status, amount, method_key, method_label,
        description, reference, completed_at, created_at, updated_at
      )
      values (
        v_recipient_id,
        'deposit',
        'completed',
        v_amount,
        'interbank',
        'Interbank Transfer',
        v_recipient_desc,
        v_reference,
        v_now,
        v_now,
        v_now
      )
      returning id into v_recipient_txn_id;
    end if;

  else
    -- External commercial bank transfer
    if v_has_profile_id then
      execute 'insert into public.transactions (
        user_id, profile_id, type, status, amount, method_key, method_label,
        description, reference, completed_at, created_at, updated_at
      )
      values ($1, $1, ''transfer'', ''completed'', $2, ''interbank'', ''Interbank Transfer'', $3, $4, $5, $5, $5)
      returning id'
      into v_sender_txn_id
      using p_sender_id, v_total_debit, v_sender_desc, v_reference, v_now;
    else
      insert into public.transactions (
        user_id, type, status, amount, method_key, method_label,
        description, reference, completed_at, created_at, updated_at
      )
      values (
        p_sender_id,
        'transfer',
        'completed',
        v_total_debit,
        'interbank',
        'Interbank Transfer',
        v_sender_desc,
        v_reference,
        v_now,
        v_now,
        v_now
      )
      returning id into v_sender_txn_id;
    end if;
  end if;

  insert into public.interbank_transfers (
    sender_id, recipient_id, sender_transaction_id, recipient_transaction_id,
    bank_name, routing_number, account_number, account_name,
    amount, fee, transfer_type, reference, note, status, created_at, updated_at
  )
  values (
    p_sender_id, v_recipient_id, v_sender_txn_id, v_recipient_txn_id,
    v_bank_name, p_routing_number, v_account_number, coalesce(v_recipient_name, v_account_name),
    v_amount, v_fee, v_transfer_type, v_reference, p_note, 'completed', v_now, v_now
  )
  returning id into v_transfer_id;

  return jsonb_build_object(
    'id', v_transfer_id,
    'reference', v_reference,
    'sender_id', p_sender_id,
    'recipient_id', v_recipient_id,
    'is_internal', (v_recipient_id is not null),
    'recipient_name', coalesce(v_recipient_name, v_account_name),
    'recipient_account', coalesce(v_recipient_account_id, v_account_number),
    'bank_name', v_bank_name,
    'amount', v_amount,
    'fee', v_fee,
    'total_debited', v_total_debit,
    'transfer_type', v_transfer_type,
    'delivery_speed', case when v_recipient_id is not null then 'Immediate' else '1 month' end,
    'status', 'completed',
    'available_balance', v_available - v_total_debit,
    'created_at', v_now
  );
end;
$$;

-- Compatibility overload for 9-argument callers
create or replace function public.execute_interbank_transfer(
  p_sender_id uuid,
  p_recipient_identifier text,
  p_bank_name text,
  p_account_number text,
  p_routing_number text,
  p_account_name text,
  p_amount numeric,
  p_note text,
  p_transfer_type text
)
returns jsonb
language sql
set search_path = public
as $$
  select public.execute_interbank_transfer($1, $2, $3, $4, $5, $6, $7, $8, $9, null);
$$;

revoke all on function public.execute_interbank_transfer(uuid, text, text, text, text, text, numeric, text, text, numeric) from public, anon, authenticated;
grant execute on function public.execute_interbank_transfer(uuid, text, text, text, text, text, numeric, text, text, numeric) to service_role;
revoke all on function public.execute_interbank_transfer(uuid, text, text, text, text, text, numeric, text, text) from public, anon, authenticated;
grant execute on function public.execute_interbank_transfer(uuid, text, text, text, text, text, numeric, text, text) to service_role;

notify pgrst, 'reload schema';
