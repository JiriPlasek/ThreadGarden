# Loops that survive a restart

Short design, approved by the owner on 2026-12-10. Builds on
[Continue chats after a usage limit](2026-12-10-auto-resume-design.md).

## Intent

A `/loop` lives in its chat's Claude Code process. A service restart, an update
or a crash ended it without a word. Threadgarden now remembers each loop's
prompt and next wake-up, and carries the loop on.

## What Claude Code does itself

From its documentation, and tested through the SDK with Claude Code 2.1.335
(`test/real/loops.real.test.ts` repeats the first three):

- **Scheduled prompts (`CronCreate`, `/loop 5m …`)** come back when the session
  is resumed. Runs missed meanwhile don't; nor does a one-time prompt whose time
  has passed.
- **Ending the process doesn't delete them.** They come back all the same, under
  the same id. Only Claude can delete one, in a turn. But a `UserPromptSubmit`
  hook is asked before each run, and can refuse it: no request is made, nothing
  is charged, and the chat's history gets nothing.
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

- **At the start** every chat with a loop that can run resumes by itself and says
  "Threadgarden restarted. This chat's loop goes on." One that waits for a usage
  limit's reset resumes then, and one whose run was cancelled doesn't.
- **Each timer has one owner.** The process a timer was made in runs it. After a
  restart Claude Code runs the scheduled prompts again, and Threadgarden sends the
  wake-up's prompt when it's due. The wake-up after that is the process's own.
- **Missed runs run once,** at the start, and the chat says so.
- **A run counts as done when its turn ends.** One that the restart cut off runs
  again. After 3 in a row without a turn that worked, the loop ends and the chat
  says so. Two prompts to one chat are always at least a minute apart.
- **It covers** a service restart, an update, a crash, a reboot, a chat's process
  that died, and the restarts after signing in or out. A run that failed on the
  sign-in runs once after it: when its process restarted, or a turn of that chat
  worked. Another chat's turn doesn't count.
- **What ends a loop:** End session, Stop all work, Quit completely, archiving,
  deleting, and the model itself. The dialogs say so, and End session asks first
  when an idle chat has a loop.
- **Ended means ended.** Threadgarden remembers the scheduled prompts that ended
  with their chat, and refuses their runs when Claude Code brings them back. They
  no longer count as a loop. A new loop in the same chat runs, also one with the
  same prompt.
- **Used elsewhere meanwhile:** a chat that was archived, or went on in a terminal
  or an older Threadgarden, while this one wasn't running has its loop ended at
  the next start.
- **It blocks Move, keeps the service running and the machine on,** as a loop in
  its own process does. It doesn't while it only waits for a usage limit's reset
  or for a sign-in.
- **An update no longer asks** about a chat that only waits for its loop.
- **Sleep:** what came due while the machine slept is the process's to run. If it
  doesn't within 5 minutes of waking, the wake-up is forgotten.
- **Expiry** counts from when the job was created, 7 or 30 days as Claude Code
  said. A loop that paces itself ends 30 days after it started.
- **With a usage limit:** when the limit refuses a loop's own run, the automatic
  message at the reset is the loop's prompt instead of "Continue from where you
  left off." If a message of yours was cut off too, that goes on first, then the
  loop. Cancel, and the setting turned off, hold the loop back too. If the
  automatic message fails, the loop goes on by itself once the reset is past.

## Limits

- A missed run of `/loop 15m` without a prompt isn't made up for: its mark has no
  message that would do the same. The next run comes at its time.
- Until a carried-on wake-up has run once, Claude Code doesn't list it. Asked to
  stop the loop, Claude may say there is none; End session stops it.
- Claude Code still lists a scheduled prompt that was ended. Claude may say it is
  running; it isn't. Asking for a new one works.
- The refusal goes by the prompt's text and by Claude Code saying that a timer
  started the run. A version that stops saying so would run ended prompts again.
- It is remembered per machine. An ended prompt of a chat that then moves to
  another machine may run there (not tested).
- Scheduled prompts made in a terminal are unknown to Threadgarden, as before.
- A chat that is open in a terminal when Threadgarden starts is tried for 10
  minutes; then its loop ends.

## How

`ScheduleTracker` tells `Loops` (`src/chat/loops.ts`) what the model schedules;
`Loops` keeps it in `chat_loops`, and sends through `chat.send`, without marking
the chat seen or taking it off hold. Ended prompts are in `ended_jobs`;
`Loops.mayRun` answers the hook, which only chats that have or had a loop get.
No protocol bump: the optional `loop` on a chat's summary is for the dialogs.

## Approaches

1. **Remember, and fill in only what Claude Code doesn't restore (chosen).**
2. Threadgarden runs every timer itself: the process still has its own, so each
   would run twice.
3. Re-enter every loop right at the start: an extra run at each restart.

For ending a scheduled prompt for good:

1. **Refuse its runs in a hook (chosen):** free, and Claude Code's files stay as
   they are.
2. Have Claude delete it: a hidden turn that costs, at the next message.
3. Take it out of the transcript: Threadgarden never writes there.
4. Let it come back and count it as a loop again: then End session doesn't end it.
