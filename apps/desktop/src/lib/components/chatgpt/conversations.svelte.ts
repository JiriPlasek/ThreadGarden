import { chatgpt, type ChatGPTMessage } from '#lib/native.js';
import { history, type Conversation, type Turn } from './history';

/** Only the selected conversation contributes context. Re-send the last image so
 * "make it brighter" works without keeping a server-side Responses thread. */
export const contextFor = (turns: Turn[], prompt: string) => {
  const messages: ChatGPTMessage[] = [];
  let reference: string | undefined;
  for (const turn of turns) {
    messages.push({ role: 'user', text: turn.prompt });
    if (turn.text) messages.push({ role: 'assistant', text: turn.text });
    if (turn.images.length) reference = turn.images.at(-1);
  }
  messages.push({ role: 'user', text: prompt });
  return { messages, reference };
};

const problem = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Conversations {
  chats = $state.raw<Conversation[]>([]);
  current = $state('');
  turns = $state.raw<Turn[]>([]);
  draft = $state('');
  image = $state(false);
  configured = $state(false);
  loading = $state(false);
  pending = $state.raw<{ id: string; prompt: string } | null>(null);
  busy = $derived(this.loading || !!this.pending);
  error = $state('');
  storageError = $state('');
  private loaded = false;
  private drafts = new Map<string, string>();
  // Keep failed writes available when switching tabs, even if the device runs out of space.
  private unsaved = new Map<string, Turn[]>();

  init = async () => {
    if (this.loaded || this.loading) return;
    this.loading = true;
    try {
      this.configured = await chatgpt.configured();
    } catch (e) {
      this.error = problem(e);
    }
    try {
      this.chats = (await history.list()).sort((a, b) => b.updated - a.updated);
    } catch {
      this.storageError = 'Could not open local history. New messages may be lost when you quit.';
    } finally {
      this.loading = false;
      this.loaded = true;
    }
  };

  setKey = async (value: string) => {
    if (this.busy) return;
    this.loading = true;
    this.error = '';
    try {
      await chatgpt.setKey(value.trim());
      this.configured = !!value.trim();
    } catch (e) {
      this.error = problem(e);
    } finally {
      this.loading = false;
    }
  };

  select = async (id: string) => {
    if (this.busy || id === this.current) return;
    this.loading = true;
    this.error = '';
    try {
      const turns = id ? (this.unsaved.get(id) ?? (await history.load(id))) : [];
      this.drafts.set(this.current, this.draft);
      this.current = id;
      this.draft = this.drafts.get(id) ?? '';
      this.turns = turns;
      this.image = false;
    } catch {
      this.error = 'Could not load this conversation from local history.';
    } finally {
      this.loading = false;
    }
  };

  remove = async () => {
    const id = this.current;
    if (this.busy || !id) return;
    this.loading = true;
    try {
      await history.remove(id);
      this.unsaved.delete(id);
      if (!this.unsaved.size) this.storageError = '';
      this.chats = this.chats.filter((c) => c.id !== id);
      this.turns = [];
      this.drafts.delete(id);
      this.current = '';
      this.draft = this.drafts.get('') ?? '';
      this.image = false;
      this.error = '';
    } catch {
      throw new Error('Could not delete the conversation from local history.');
    } finally {
      this.loading = false;
    }
  };

  cancel = () => {
    const request = this.pending;
    if (!request) return;
    this.pending = null;
    this.draft = request.prompt;
    void chatgpt.cancel(request.id).catch(() => {
      this.error = 'Stopped waiting. The request may still complete on OpenAI.';
    });
  };

  send = async () => {
    const prompt = this.draft.trim();
    if (!this.configured || !prompt || this.busy) return;
    const id = crypto.randomUUID();
    this.pending = { id, prompt };
    this.draft = '';
    this.error = '';
    try {
      const { messages, reference } = contextFor(this.turns, prompt);
      const reply = await chatgpt.send(id, messages, this.image, reference);
      if (this.pending?.id !== id) return;
      const chat = {
        id: this.current || crypto.randomUUID(),
        title: (this.turns[0]?.prompt ?? prompt).replace(/\s+/g, ' ').slice(0, 72),
        updated: Date.now(),
      };
      this.drafts.delete(this.current);
      this.current = chat.id;
      const turn = { id, prompt, ...reply };
      this.turns = [...this.turns, turn];
      this.chats = [chat, ...this.chats.filter((c) => c.id !== chat.id)];
      this.pending = null;
      this.loading = true;
      // Retry any previous failed writes in order so restored chats never have gaps.
      try {
        await history.save(chat, this.turns, this.unsaved.has(chat.id));
        this.unsaved.delete(chat.id);
        if (!this.unsaved.size) this.storageError = '';
      } catch {
        this.unsaved.set(chat.id, this.turns);
        this.storageError = 'Some replies are only in memory. Save any images before quitting.';
      } finally {
        this.loading = false;
      }
    } catch (e) {
      if (this.pending?.id !== id) return;
      this.pending = null;
      this.error = problem(e);
      this.draft = prompt;
    }
  };
}

// A background request survives switching to a project tab and back.
export const conversations = new Conversations();
