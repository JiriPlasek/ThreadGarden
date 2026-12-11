# Continue chats after a usage limit

Short design, approved by the owner on 2026-12-10.

## Intent

A usage limit cuts a chat off in the middle of its work, often while nobody is
looking, and it then sits there until someone writes to it. Threadgarden
continues it by itself once the limit resets.

## Decided

- **On in every chat by default.** The notice above the composer says "Usage
  limit reached — continues at 15:00", with **Cancel**. After Cancel it says
  "resets at 15:00" and offers **Continue at reset**. The phone shows the same.
- **The setting** "Continue chats after a usage limit" belongs to the machine
  (`autoResume`, on by default): This PC's is in Settings → Agents, a paired
  machine's on its card in Machines, which is also where the phone has it.
  Turning it off takes back what waits. An older service has no such
  capability, and the control is hidden.
- **What it sends** is a scheduled message, "Continue from where you left off.",
  marked `auto`. An older app shows it as a scheduled message.
- **Which refusals:** a chat Threadgarden runs, whose turn a usage limit
  refused. An overloaded API, a rate limit with no full window behind it, and a
  billing or sign-in error don't count.
- **Your own intent wins.** A message, Stop, Stop all work, Quit completely, End
  session, Archive, On hold, Delete or Move takes it back. So does a message of
  yours scheduled for the reset or earlier. A scheduled message the limit
  refused has its own retry, so it gets no automatic one besides. Taken back
  while its chat is being resumed, it starts no process.
- **Cancel holds for that reset,** also when the chat's own `/loop` is refused
  again before it. A message you write yourself starts afresh.
- **Commands that don't ask Claude** (`/effort`, `/context`) change nothing: the
  chat is still cut off, and still continues.
- **Your message goes first,** also when the automatic one is already waiting
  for the chat to start. If yours can't be sent, the automatic one waits again.
- **A few at a time:** at most 3 continued chats work at once per account, the
  one cut off first goes first. The next goes when one finishes its turn or
  waits for you, after looking at the limit again. One that waits says
  "continues when another chat is done". Your own messages aren't held back.
- **Refused again after continuing:** it waits for the new reset, but only if
  that is later than the one before.
- **Reset not known:** nothing is scheduled and the notice stays as it was,
  until the reset becomes known.
- **Service not running at the reset:** it goes out at the next start, marked
  late, as scheduled messages do. A restart or an update is never taken for a
  Cancel, also between the message and Claude's first reply.

## Codex

Included. Codex says clearly that a usage limit refused the turn, but not when
it resets; that comes from its usage reading. Only windows that are full count.
With no reading the reset isn't known, so nothing is scheduled.

## How

- `UsageTracker` keeps which limit refused each chat and when that one resets
  (`resumeAt`), so another model's full weekly window doesn't hold a chat back.
- `AutoResumes` (`src/usage/auto-resume.ts`) keeps one row per cut-off chat
  (`auto_resumes`): when, the reset, whether it's still wanted, and its message.
- `ScheduledSends` sends it, and keeps the turns of three.
- No protocol bump: `auto` and `waiting` on a scheduled send, `canResume` on a
  refused chat, `auto` on `scheduled.create`, `quit` on `service.shutdown`, and
  the capability `auto-resume`.

## Approaches

1. **On top of scheduled messages (chosen):** restarts, late sends, the
   resume check and older apps are already taken care of.
2. A timer in each chat's process: lost with the process, which is closed after
   15 idle minutes, long before a reset.
3. Sending the refused message again: the work it had already started would
   start over.
