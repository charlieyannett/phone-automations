-- ============================================================
-- AI text assistant + per-customer conversation state.
--
-- clients.ai_enabled / ai_profile: whether the assistant answers new
-- customer texts for this client, and what it knows about the business
-- (services, area, hours, questions to ask...). Off by default.
--
-- conversations: one row per (client, customer phone). `mode` says who is
-- handling the customer right now: the assistant ('ai') or the owner
-- ('owner', after a handoff or once the owner replies or calls).
-- ============================================================

alter table public.clients
  add column ai_enabled boolean not null default false,
  add column ai_profile jsonb not null default '{}'::jsonb
    check (jsonb_typeof(ai_profile) = 'object');

create table public.conversations (
  client_id uuid not null references public.clients (id) on delete cascade,
  phone text not null check (public.is_e164(phone)),
  mode text not null default 'ai' check (mode in ('ai', 'owner')),
  -- Assistant replies sent in the current conversation.
  ai_turns smallint not null default 0 check (ai_turns >= 0),
  -- The summary sent to the owner at handoff.
  summary text,
  handed_off_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (client_id, phone)
);

create trigger conversations_set_updated_at
  before update on public.conversations
  for each row execute function public.set_updated_at();

alter table public.conversations enable row level security;

create policy "conversations_select_member"
  on public.conversations for select
  to authenticated
  using (private.is_client_member(client_id));
