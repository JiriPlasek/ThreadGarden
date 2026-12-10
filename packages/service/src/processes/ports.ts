/**
 * Finds the address a dev server prints ("Local: http://localhost:5173/"),
 * so its run gets a port and a link. Only local and LAN addresses count:
 * localhost, 127.x, 0.0.0.0, [::1], 10.x, 172.16–31.x and 192.168.x.
 */

/** CSI, OSC (BEL- or ST-terminated) and two-byte escapes. */
// eslint-disable-next-line no-control-regex -- escape codes are what it strips
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

const HOST = [
  'localhost',
  String.raw`127(?:\.\d{1,3}){3}`,
  String.raw`0\.0\.0\.0`,
  String.raw`\[::1?\]`,
  String.raw`10(?:\.\d{1,3}){3}`,
  String.raw`192\.168(?:\.\d{1,3}){2}`,
  String.raw`172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}`,
].join('|');

/** Not inside a longer name or number; the port not followed by more digits. */
const ADDRESS = new RegExp(
  String.raw`(?<![\w.-])(https?:\/\/)?(${HOST}):(\d{1,5})(?!\d)(\/[^\s'"<>\x60]*)?`,
  'gi',
);

/** Any-address hosts can't be opened as links; they serve on localhost too. */
const ANY = new Set(['0.0.0.0', '[::]']);

export const findAddress = (text: string): { port: number; url: string } | null => {
  const plain = text.replace(ANSI, '');
  for (const m of plain.matchAll(ADDRESS)) {
    const port = Number(m[3]);
    if (port < 1 || port > 65_535) continue;
    const scheme = (m[1] ?? 'http://').toLowerCase();
    const host = ANY.has(m[2]!) ? 'localhost' : m[2]!;
    const tail = (m[4] ?? '').replace(/[.,;:!?)\]}]+$/, '');
    return { port, url: `${scheme}${host}:${port}${tail}` };
  }
  return null;
};
