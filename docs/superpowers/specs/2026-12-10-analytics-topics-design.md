# Analytics: cost by topic

Approved by the owner on 2026-12-10. Builds on the estimated cost of every reply (`fix/analytics-cost`).

## Why

Analytics says what the work cost per model and per day, but not what kind of work it was. The owner wants to see
how much goes into new features, bug fixes, planning and so on.

## Goals

- Claude's small model (`haiku`) sorts each chat into **one topic** by its name and first messages.
- **Off until the owner presses "Group by topic".** The card says in one sentence what it does and that it uses a
  little of the plan's usage. After that new chats are sorted on their own.
- One section, **Estimated cost by topic**: estimated cost, tokens and chats per topic, the costliest first. It follows
  the range and project filters, and its rows add up to the tiles above.
- Progress while it sorts ("Sorted 120 of 480 chats"), and a plain reason when it can't.
- **Turn off** stops every call at once. What is sorted stays stored.

## Non-goals

- Own topics, several topics per chat, or moving a chat to another topic by hand.
- Topics anywhere else: not in the chat lists, search or the phone (which has no Analytics).
- Analytics of other machines. The switch and the results belong to the machine's service.

## Anti-goals

- No call because Analytics was opened, and none before the button was pressed.
- No whole chats sent. No Codex chat's text sent to Claude.
- No topic the model made up.

## Approaches

- **A) A small model with a fixed set of topics** (chosen by the owner). Measured on 20 made-up chats per call: under
  1 cent per 100 chats at list prices ($0.0066 for short chats, $0.0092 when every excerpt has its full length).
- B) Words in the titles. Free, but a title's words say what a chat is about, not what kind of work it is.
- C) Topics the model finds itself. They'd fit each project better, but would drift and split between calls, so two
  ranges couldn't be compared.

## Decided

- **The topics:** New features, Bug fixes, UI and design, Refactoring, Tests and CI, Code review, Releases, Docs and
  writing, Research and questions, Planning, Setup and tools, Other. Any other answer is a failed one. Each result is
  stored with the set's version; raising it sorts every chat again.
- **Each chat once**, after its first turn. A chat that later turns into something else keeps its topic.
- **What is sent:** the name (100 characters) and the first four messages of the main conversation (500, 250, 250 and
  150 characters), without pasted text. Up to 20 chats per call, one call at a time, the last changed chats first.
- **The chat names' rules hold:** the same isolated request without tools, the same waits after a failure (5 minutes,
  doubling to 6 hours), and no request when the user's settings would route it elsewhere (Ruling R33). It also waits
  while a usage limit is reached. After a restart it goes on with the chats that are left.
- **Codex chats stay "Not sorted".** Their names come from Codex, so their text doesn't go to Claude here either.
- **One row for everything without a topic**, computed as the totals minus the sorted chats, so nothing is lost.
- `analytics.get` gets an optional `byTopic`, and `analytics.setTopics` is new and local-only. The protocol stays at
  17: with an older service the section isn't there.
- The card of words from the chat titles was called "Topics". It is now **Title words**.

## Left to the builder

- The topics' exact definitions in the prompt, checked with a few real calls on made-up chats.
- When a chat the model can't sort is given up (after 5 answers without a topic for it).
- How the section looks in a narrow pane (the bars go, the figures stay).
