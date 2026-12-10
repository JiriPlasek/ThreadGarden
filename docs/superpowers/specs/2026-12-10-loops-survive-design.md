# Loops that survive a restart

Short design, approved by the owner on 2026-12-10. Builds on
[Continue chats after a usage limit](2026-12-10-auto-resume-design.md).

## Intent

A `/loop` lives in its chat's Claude Code process. A service restart, an update
or a crash ended it without a word. Threadgarden now remembers each loop's
prompt and next wake-up, and carries the loop on.

## What Claude Code does itself

From its documentation, and tested through the SDK with Claude Code 2.1.335
(`test/real/loops.real.test.ts` repeats the first two):

- **Scheduled prompts (`CronCreate`, `/loop 5m …`)** come back when the session
  is resumed. Runs missed meanwhile don't; nor does a one-time prompt whose time
  has passed.
- **The wake-up of a loop that paces itself (`ScheduleWakeup`)** doesn't come
  back. Sending its prompt, the whole `/loop …` text, re-enters the loop.
- **A `/loop` without a prompt** has a mark as its wake-up's prompt, such as
  `<<autonomous-loop-dynamic>>` or `<<loop.md-dynamic>>`. Sent as a message, the
  first stayed plain text. A bare `/loop` re-enters such a loop.
- **`durable: true`** made an ordinary job in our test. The documentation says
  Claude Code can keep such jobs in the project's folder, and runs them itself.
- **A recurring job expires** after 30 days since Claude Code 2.1.330, after 7
  before. The answer to `CronCreate` says which (`maxAgeMs`).

## Decided

- **At the start** every chat with a loop resumes by itself and says "Threadgarden
  restarted. This chat's loop goes on."
- **Each timer has one owner.** The process a timer was made in runs it. After a
  restart Claude Code runs the scheduled prompts again, and Threadgarden sends the
  wake-up's prompt when it's due. The wake-up after that is the process's own.
- **Missed runs run once,** at the start, and the chat says so.
- **A run counts as done when its turn ends.** One that the restart cut off runs
  again. After 3 in a row that never ended, the loop ends and the chat says so.
- **It covers** a service restart, an update, a crash, a reboot, a chat's process
  that died, and the restarts after signing in or out. A run that failed on the
  sign-in runs once after it.
- **What ends a loop:** End session, Stop all work, Quit completely, archiving,
  deleting, and the model itself. The first dialogs say so.
- **It blocks Move, keeps the service running and the machine on,** as a loop in
  its own process does. It doesn't while it only waits for a usage limit's reset.
- **An update no longer asks** about a chat that only waits for its loop.
- **Expiry** counts from when the job was created, 7 or 30 days as Claude Code
  said. A loop that paces itself ends 30 days after it started.
- **With a usage limit:** when the limit refuses a loop's own run, the automatic
  message at the reset is the loop's prompt instead of "Continue from where you
  left off." If a message of yours was cut off too, that goes on first, then the
  loop. Cancel, and the setting turned off, hold the loop back too.

## Limits

- A missed run of `/loop 15m` without a prompt isn't made up for: its mark has no
  message that would do the same. The next run comes at its time.
- Until a carried-on wake-up has run once, Claude Code doesn't list it. Asked to
  stop the loop, Claude may say there is none; End session stops it.
- A chat that is open in a terminal when Threadgarden starts is tried for 10
  minutes; then its loop ends.

## How

`ScheduleTracker` tells `Loops` (`src/chat/loops.ts`) what the model schedules;
`Loops` keeps it in `chat_loops`, and sends through `chat.send`, without marking
the chat seen or taking it off hold. No protocol change.

## Approaches

1. **Remember, and fill in only what Claude Code doesn't restore (chosen).**
2. Threadgarden runs every timer itself: the process still has its own, so each
   would run twice.
3. Re-enter every loop right at the start: an extra run at each restart.
