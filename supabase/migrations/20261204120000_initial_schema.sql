-- ============================================================
-- Week 1 schema: multi-tenant lead automation
--
-- Every webhook and API route uses the service-role client, which
-- bypasses RLS. RLS is still enabled on every table so the anon key
-- (or a future client dashboard) can only ever see rows belonging to
-- clients the signed-in user is a member of. There are no insert /
-- update / delete policies: all writes go through the server.
-- ============================================================

-- Phone numbers are stored in E.164 (+19125551234) everywhere.
create or replace function public.is_e164(value text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select value ~ '^\+[1-9][0-9]{7,14}$';
$$;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ------------------------------------------------------------
-- clients: one row per business you sell to
-- ------------------------------------------------------------
create table public.clients (
  id uuid primary key default gen_random_uuid(),
  business_name text not null check (length(trim(business_name)) > 0),
  owner_cell text not null check (public.is_e164(owner_cell)),
  twilio_number text not null unique check (public.is_e164(twilio_number)),
  google_review_link text,
  -- Per-client overrides of the default message templates in
  -- src/lib/templates.ts, e.g. {"missed_call": "Hi! {business_name} here..."}.
  -- Missing keys fall back to the defaults.
  templates jsonb not null default '{}'::jsonb check (jsonb_typeof(templates) = 'object'),
  -- How long the owner's cell rings before the call counts as missed.
  -- Keep it shorter than the owner's carrier voicemail pickup (usually 25-30s).
  ring_timeout_seconds smallint not null default 20 check (ring_timeout_seconds between 5 and 60),
  -- When true the owner hears "press 1 to accept" before being connected,
  -- so a call that goes to the owner's voicemail still counts as missed.
  screen_calls boolean not null default false,
  -- IANA zone, used to keep quote follow-ups inside daytime hours.
  timezone text not null default 'America/New_York',
  -- false = calls still forward, but no automated texts are sent.
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger clients_set_updated_at
  before update on public.clients
  for each row execute function public.set_updated_at();

-- ------------------------------------------------------------
-- client_members: which Supabase auth users may read a client's
-- data (for the future owner dashboard / monthly reports).
-- ------------------------------------------------------------
create table public.client_members (
  client_id uuid not null references public.clients (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'owner' check (role in ('owner', 'staff')),
  created_at timestamptz not null default now(),
  primary key (client_id, user_id)
);

create index client_members_user_idx on public.client_members (user_id);

-- ------------------------------------------------------------
-- events: append-only log of calls, texts, leads and commands.
-- Monthly reports are counts over this table.
-- ------------------------------------------------------------
create table public.events (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  type text not null check (type in (
    'call.inbound',          -- a call reached the client's Twilio number
    'call.owner_accepted',   -- owner pressed 1 on a screened call
    'call.answered',         -- owner picked up (one outcome per call)
    'call.missed',           -- owner did not pick up (one outcome per call)
    'sms.inbound',           -- any text received on the client's number
    'sms.outbound',          -- any text we sent (metadata.purpose says why)
    'sms.suppressed',        -- a text we decided not to send (metadata.reason)
    'lead.received',         -- website form lead (step 3)
    'command.received',      -- owner DONE / QUOTE command (step 4)
    'quote.started',         -- quote follow-up sequence started (step 4)
    'quote.stopped',         -- sequence ended: replied / completed / opted out (step 4)
    'optout.stop',           -- STOP keyword (step 5)
    'optout.start',          -- START keyword (step 5)
    'optout.help',           -- HELP keyword (step 5)
    'system.error'           -- something failed that a human should look at
  )),
  contact_phone text,        -- the customer / caller this event is about (E.164)
  twilio_sid text,           -- CallSid or MessageSid
  status text,               -- e.g. Twilio message status for sms.outbound
  body text,                 -- message text, when there is one
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index events_client_created_idx on public.events (client_id, created_at desc);
create index events_client_type_created_idx on public.events (client_id, type, created_at desc);
create index events_client_contact_idx on public.events (client_id, contact_phone, created_at desc);
create index events_twilio_sid_idx on public.events (twilio_sid) where twilio_sid is not null;

-- Exactly one outcome per call. The missed-call handler inserts the
-- outcome before texting, so a duplicate webhook (or the status-callback
-- fallback racing the Dial action) can never send a second text.
create unique index events_one_call_outcome
  on public.events (client_id, twilio_sid)
  where type in ('call.answered', 'call.missed');

-- ------------------------------------------------------------
-- opt_outs: per-client STOP list. Never text a number in here.
-- ------------------------------------------------------------
create table public.opt_outs (
  client_id uuid not null references public.clients (id) on delete cascade,
  phone text not null check (public.is_e164(phone)),
  keyword text,
  created_at timestamptz not null default now(),
  primary key (client_id, phone)
);

-- ------------------------------------------------------------
-- quote_followups: day 2 / 5 / 9 sequences started by "QUOTE <number>"
-- (step 4; created now so the whole week-1 schema lands in one migration)
-- ------------------------------------------------------------
create table public.quote_followups (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.clients (id) on delete cascade,
  customer_phone text not null check (public.is_e164(customer_phone)),
  status text not null default 'active'
    check (status in ('active', 'replied', 'completed', 'cancelled', 'opted_out')),
  steps_sent smallint not null default 0 check (steps_sent between 0 and 3),
  next_send_at timestamptz,
  started_at timestamptz not null default now(),
  stopped_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index quote_followups_one_active
  on public.quote_followups (client_id, customer_phone)
  where status = 'active';

create index quote_followups_due_idx
  on public.quote_followups (next_send_at)
  where status = 'active';

create trigger quote_followups_set_updated_at
  before update on public.quote_followups
  for each row execute function public.set_updated_at();

-- ------------------------------------------------------------
-- Row-level security
-- ------------------------------------------------------------
create or replace function public.is_client_member(target_client_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.client_members
    where client_id = target_client_id
      and user_id = (select auth.uid())
  );
$$;

alter table public.clients enable row level security;
alter table public.client_members enable row level security;
alter table public.events enable row level security;
alter table public.opt_outs enable row level security;
alter table public.quote_followups enable row level security;

create policy "clients_select_member"
  on public.clients for select
  to authenticated
  using (public.is_client_member(id));

create policy "client_members_select_own"
  on public.client_members for select
  to authenticated
  using (user_id = (select auth.uid()));

create policy "events_select_member"
  on public.events for select
  to authenticated
  using (public.is_client_member(client_id));

create policy "opt_outs_select_member"
  on public.opt_outs for select
  to authenticated
  using (public.is_client_member(client_id));

create policy "quote_followups_select_member"
  on public.quote_followups for select
  to authenticated
  using (public.is_client_member(client_id));
