-- AI Co-Writing Extension: database schema.
-- Paste this whole file into Supabase -> SQL Editor -> New query, then click Run.

-- One row per enrolled participant (created when they consent).
create table if not exists public.participants (
  participant_id    uuid primary key,
  condition         text not null check (condition in ('autocomplete', 'perspective')),
  consented_at      timestamptz not null,
  is_test           boolean not null default false,
  extension_version text,
  created_at        timestamptz not null default now()
);

-- One row per logged interaction.
create table if not exists public.events (
  id                uuid primary key default gen_random_uuid(),
  participant_id    uuid not null references public.participants (participant_id),
  condition         text not null,
  event_type        text not null check (event_type in (
                      'suggestion_shown',      -- a suggestion appeared
                      'suggestion_accepted',   -- writer clicked Insert
                      'suggestion_dismissed',  -- writer clicked Dismiss or pressed Esc
                      'suggestion_ignored',    -- writer kept typing or left the box
                      'suggestion_kept',       -- accepted text still verbatim when the draft ended
                      'suggestion_edited',     -- accepted text changed or deleted before the draft ended
                      'draft_ended',           -- writer left the comment box (or submitted)
                      'error',
                      'setup_test'
                    )),
  session_id        uuid,          -- one drafting session = one focus of one comment box
  suggestion_id     uuid,          -- links shown -> accepted/dismissed/ignored -> kept/edited
  platform          text,          -- 'reddit' | 'x'
  page_path         text,
  draft_text        text,          -- the draft at the moment a suggestion was shown
  suggestion_text   text,
  final_text        text,          -- the draft when the writer left the box
  latency_ms        integer,
  edit_similarity   real,          -- share of the suggestion's words still in the final text
  meta              jsonb,
  extension_version text,
  client_ts         timestamptz,
  created_at        timestamptz not null default now()
);

create index if not exists events_participant_idx on public.events (participant_id);
create index if not exists events_suggestion_idx  on public.events (suggestion_id);
create index if not exists events_type_idx        on public.events (event_type);

-- Security: the extension ships with the public anon key, so Row Level Security makes
-- that key INSERT-only. Participants can add their own rows but can never read,
-- change, or delete anyone's data. You read the data from the dashboard or with the
-- secret service_role key (which bypasses RLS) in the analysis script.
alter table public.participants enable row level security;
alter table public.events       enable row level security;

drop policy if exists "extension can insert participants" on public.participants;
create policy "extension can insert participants"
  on public.participants for insert to anon with check (true);

drop policy if exists "extension can insert events" on public.events;
create policy "extension can insert events"
  on public.events for insert to anon with check (true);

grant insert on public.participants, public.events to anon;
