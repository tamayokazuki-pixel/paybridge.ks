-- Fix: Make profile_id nullable on public.transactions
--
-- SYMPTOM
--   "null value in column 'profile_id' of relation 'transactions' violates not-null constraint"
--
-- CAUSE
--   Older database installations created public.transactions with a legacy
--   `profile_id` column configured as `NOT NULL`. Newer application workflows
--   and functions insert into transactions using `user_id`.
--
-- THE FIX
--   Run this file in your Supabase SQL Editor (SQL Editor -> New query -> paste -> Run).
--   It drops the NOT NULL constraint on profile_id if the column exists.

do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'transactions' and column_name = 'profile_id'
  ) then
    alter table public.transactions alter column profile_id drop not null;
    raise notice 'Dropped NOT NULL constraint on public.transactions.profile_id';
  else
    raise notice 'Column profile_id does not exist on public.transactions; no changes needed.';
  end if;
end $$;

-- Notify PostgREST to reload schema cache
notify pgrst, 'reload schema';
