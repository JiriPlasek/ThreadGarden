import { describe, expect, it } from 'vitest';
import { findAddress } from '../../src/processes/ports.js';

describe('findAddress', () => {
  it('finds a coloured Vite address', () => {
    expect(findAddress('\x1b[32m➜  Local: http://localhost:5173/\x1b[0m')).toEqual({
      port: 5173,
      url: 'http://localhost:5173/',
    });
  });

  it('matches bare 0.0.0.0 and [::1] addresses', () => {
    expect(findAddress('listening on 0.0.0.0:3000')).toEqual({
      port: 3000,
      url: 'http://localhost:3000',
    });
    expect(findAddress('Serving at [::1]:8080 now')).toEqual({
      port: 8080,
      url: 'http://[::1]:8080',
    });
  });

  it('matches 127.0.0.1 and LAN addresses, keeping https', () => {
    expect(findAddress('at https://127.0.0.1:8443/app.')).toEqual({
      port: 8443,
      url: 'https://127.0.0.1:8443/app',
    });
    expect(findAddress('Network: http://192.168.1.20:5173/')?.port).toBe(5173);
    expect(findAddress('on 10.0.0.7:4000')?.port).toBe(4000);
  });

  it('ignores addresses that are not local', () => {
    expect(findAddress('see https://vitejs.dev')).toBeNull();
    expect(findAddress('fetch https://example.com:443/x')).toBeNull();
    expect(findAddress('version 110.0.0.1:5 build')).toBeNull();
    expect(findAddress('mylocalhost:3000')).toBeNull();
  });

  it('ignores ports out of range and keeps looking', () => {
    expect(findAddress('localhost:0 then localhost:99999 then localhost:4321')).toEqual({
      port: 4321,
      url: 'http://localhost:4321',
    });
  });

  it('finds an address split by escape codes', () => {
    expect(findAddress('http://\x1b[1mlocalhost:\x1b[22m5173/')?.port).toBe(5173);
  });
});
