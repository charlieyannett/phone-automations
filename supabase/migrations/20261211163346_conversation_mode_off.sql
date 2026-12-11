-- AI OFF <number> must stick until AI ON <number>: a third mode, 'off',
-- that the 7-day reset never clears.
alter table public.conversations drop constraint conversations_mode_check;
alter table public.conversations
  add constraint conversations_mode_check check (mode in ('ai', 'owner', 'off'));
