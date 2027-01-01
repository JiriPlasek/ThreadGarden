<script lang="ts">
  import type { ChatTask } from '@threadgarden/protocol';
  import { endSessionWarning } from '#lib/components/chat/end-session.js';
  import { agentNameOf, isCodexChat, runtimeOfChat } from '#lib/runtime.js';
  import RunningTaskList from '#lib/components/chat/RunningTaskList.svelte';
  import ConfirmDialog from '#lib/components/ConfirmDialog.svelte';
  import HoldDialog from '#lib/components/HoldDialog.svelte';
  import { ARCHIVE_OLDER_DAYS, type BucketsState } from '#lib/state/buckets.svelte.js';
  import { taskRunning, type ChatsState } from '#lib/state/chats.svelte.js';

  /**
   * One machine's dialogs of moving chats between buckets (v1.2 §3): the hold
   * popover, "End this chat and archive it?" and the archive-older
   * confirmation, for that machine's `buckets` and `chats`. Its notice is
   * shown by `BucketDialogs`; it goes away by itself here.
   */
  let { buckets, chats }: { buckets: BucketsState; chats: Pick<ChatsState, 'get'> } = $props();

  /** A notice goes away by itself after this long (or with its close button). */
  const NOTICE_MS = 10_000;

  const ARCHIVE_AFTER =
    'the chat stays in your history, in Archived, and returns to Active when you send it a message.';

  /**
   * What ending the chat stops, worded as End session does (its running turn,
   * its background tasks, its loop, its running `!` command): from the open chat when it
   * is loaded (tasks listed), else from its summary (tasks counted).
   */
  const endingInfo = $derived.by(() => {
    const t = buckets.ending;
    if (!t) return null;
    const chat = chats.get(t.sessionId);
    const loaded = !!chat?.loaded;
    const status = loaded ? chat!.status : t.status;
    const tasks: ChatTask[] = loaded ? chat!.tasks.filter(taskRunning) : [];
    const busy = status === 'working' || status === 'needsYou';
    const warning = endSessionWarning({
      busy,
      agentName: agentNameOf(runtimeOfChat(t.sessionId)),
      tasks: loaded ? tasks.length : (t.runningTasks ?? 0),
      listed: loaded,
      loop: (loaded ? chat!.summary?.loop : t.loop) === true,
      after: ARCHIVE_AFTER,
      command:
        loaded && chat!.shell && chat!.shell.state !== 'ended' ? chat!.shell.command : undefined,
    });
    return {
      tasks,
      description:
        warning ??
        `Threadgarden is running “${t.title}”. Ending stops its ${isCodexChat(t.sessionId) ? 'Codex' : 'Claude Code'} process; ${ARCHIVE_AFTER}`,
    };
  });

  // Kept while the dialogs close, so their text does not blank out mid-animation.
  let endingDescription = $state('');
  let endingTasks = $state.raw<ChatTask[]>([]);
  let olderCount = $state(0);
  $effect(() => {
    if (!endingInfo) return;
    endingDescription = endingInfo.description;
    endingTasks = endingInfo.tasks;
  });
  $effect(() => {
    if (buckets.archivingOlder) olderCount = buckets.archivingOlder.count;
  });
  $effect(() => {
    if (!buckets.notice) return;
    const t = setTimeout(() => buckets.dismissNotice(), NOTICE_MS);
    return () => clearTimeout(t);
  });

  const threadWarning =
    'Archiving a coordinator also archives its finished threads. Clean worktrees can be removed, including ignored files. Unmerged branches are kept.';
  const chatsWord = (n: number): string => (n === 1 ? '1 chat' : `${n} chats`);
</script>

<HoldDialog {buckets} />

<ConfirmDialog
  bind:open={
    () => buckets.threadArchive !== null,
    (open) => {
      if (!open) buckets.threadArchive = null;
    }
  }
  title={buckets.threadArchive?.stop
    ? 'Stop all threads and archive?'
    : 'Archive chats with threads?'}
  description={(buckets.threadArchive?.stop
    ? 'Working and waiting threads will stop. Queued work will be dropped. '
    : '') + threadWarning}
  confirmLabel={buckets.threadArchive?.stop ? 'Stop all and archive' : 'Archive'}
  destructive
  onConfirm={buckets.confirmThreadArchive}
/>

<ConfirmDialog
  bind:open={
    () => buckets.ending !== null,
    (open) => {
      if (!open) buckets.cancelEnding();
    }
  }
  title="End this chat and archive it?"
  description={endingDescription}
  confirmLabel="End and archive"
  destructive
  onConfirm={buckets.endAndArchive}
>
  <RunningTaskList tasks={endingTasks} />
</ConfirmDialog>

<ConfirmDialog
  bind:open={
    () => buckets.archivingOlder !== null,
    (open) => {
      if (!open) buckets.cancelArchiveOlder();
    }
  }
  title="Archive {chatsWord(olderCount)} older than {ARCHIVE_OLDER_DAYS} days?"
  description="Pinned chats, and chats that are running, wait for you, are unread or back from hold, stay in Active. An archived chat returns to Active when it runs again or you send it a message. {threadWarning}"
  confirmLabel="Archive {chatsWord(olderCount)}"
  onConfirm={buckets.archiveOlder}
/>
