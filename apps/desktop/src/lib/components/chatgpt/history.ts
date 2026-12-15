/** A private desktop history. No project, machine, agent session ID or API key is stored here.
 * Separate turn records let us append to a chat without rewriting its earlier PNGs. */
export type Conversation = { id: string; title: string; updated: number };
export type Turn = { id: string; prompt: string; text: string; images: string[] };

const open = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open('threadgarden-chatgpt', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('chats', { keyPath: 'id' });
      request.result.createObjectStore('turns');
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });

const transaction = async <T>(
  mode: IDBTransactionMode,
  run: (chats: IDBObjectStore, turns: IDBObjectStore) => IDBRequest<T>,
): Promise<T> => {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['chats', 'turns'], mode);
      tx.onabort = () => reject(tx.error);
      try {
        const request = run(tx.objectStore('chats'), tx.objectStore('turns'));
        tx.oncomplete = () => resolve(request.result);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
};

const keys = (id: string) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

export const history = {
  list: (): Promise<Conversation[]> => transaction('readonly', (chats) => chats.getAll()),
  load: (id: string): Promise<Turn[]> =>
    transaction('readonly', (_, turns) => turns.getAll(keys(id))),
  save: async (chat: Conversation, items: Turn[], retry: boolean) => {
    await transaction('readwrite', (chats, turns) => {
      chats.put(chat);
      const last = items.length - 1;
      if (retry) {
        for (let i = 0; i < last; i++) turns.put(items[i], [chat.id, i]);
      }
      return turns.put(items[last], [chat.id, last]);
    });
  },
  remove: async (id: string) => {
    await transaction('readwrite', (chats, turns) => {
      chats.delete(id);
      return turns.delete(keys(id));
    });
  },
};
