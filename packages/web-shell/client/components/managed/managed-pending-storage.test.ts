// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeIndexedDB } from '../../test/fake-indexeddb';
import {
  readManagedPending,
  saveManagedPending,
} from './managed-pending-storage';

// 【補足】このファイルの役割: 送信途中（pending）のリクエストをリロード後も復元できるよう保存する
// managed-pending-storage.ts（ManagedSessionsPage.tsx / WorkspaceBindingCreator.tsx から利用）を検証する。
// 小さい値は sessionStorage に直接、128 KiB を超える値は IndexedDB に本体を置き sessionStorage には
// `{ storage: 'indexeddb', pendingId }` の参照だけを置く 2 段構えになっている。
// IndexedDB は client/test/fake-indexeddb.ts の偽実装（createFakeIndexedDB）を vi.stubGlobal で差し込む。

// 【補足】テスト間で状態が漏れないよう sessionStorage を空にし、差し替えたグローバルを戻す。
afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe('managed-pending-storage', () => {
  // 【補足】小さい値は sessionStorage にそのまま JSON で入り、読み戻せることを検証する。
  it('keeps a small payload inline in sessionStorage', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB().factory);

    expect(await saveManagedPending('draft', { text: 'small' })).toBe(true);
    expect(sessionStorage.getItem('draft')).toBe('{"text":"small"}');
    expect(await readManagedPending('draft')).toEqual({ text: 'small' });
  });

  // 【補足】200 KiB の値は IndexedDB へ退避（spill）され、sessionStorage には参照だけが残り、
  // readManagedPending で本体を復元できることを検証する。
  it('spills a large payload to IndexedDB and reads it back', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const value = { text: 'x'.repeat(200 * 1024) };

    expect(await saveManagedPending('draft', value)).toBe(true);
    const reference = JSON.parse(sessionStorage.getItem('draft')!);
    expect(reference).toMatchObject({ storage: 'indexeddb' });
    expect(typeof reference.pendingId).toBe('string');
    expect(await readManagedPending('draft')).toEqual(value);
  });

  // 【補足】HTTP など安全でないコンテキストでは crypto.randomUUID が無いため、それを undefined にしても
  // utils/random-uuid.js のフォールバックで UUID v4 形式の pendingId が作られることを検証する。
  // finally でプロパティ記述子（descriptor）を元に戻し、他テストへの影響を防いでいる。
  it('spills a large payload without crypto.randomUUID (non-secure context)', async () => {
    const cryptoObject = globalThis.crypto;
    const descriptor = Object.getOwnPropertyDescriptor(
      cryptoObject,
      'randomUUID',
    );
    Object.defineProperty(cryptoObject, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      const fake = createFakeIndexedDB();
      vi.stubGlobal('indexedDB', fake.factory);
      const value = { text: 'x'.repeat(200 * 1024) };

      expect(await saveManagedPending('draft', value)).toBe(true);
      const reference = JSON.parse(sessionStorage.getItem('draft')!);
      expect(reference.pendingId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(await readManagedPending('draft')).toEqual(value);
    } finally {
      if (descriptor) {
        Object.defineProperty(cryptoObject, 'randomUUID', descriptor);
      } else {
        delete (cryptoObject as { randomUUID?: unknown }).randomUUID;
      }
    }
  });

  // 【補足】参照先 IndexedDB レコードの保存キーが要求キーと違う場合、他クライアントのデータを
  // 誤って読まないよう例外にすることを検証する。fake.db.seed で別キーのレコードを事前投入している。
  it('refuses a stored request that belongs to another key', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    fake.db.seed('requests', 'other-id', { key: 'other', value: 1 });
    sessionStorage.setItem(
      'draft',
      JSON.stringify({ storage: 'indexeddb', pendingId: 'other-id' }),
    );

    await expect(readManagedPending('draft')).rejects.toThrow(
      'The pending request belongs to another client.',
    );
  });

  // 【補足】同じキーに上書き保存すると古い IndexedDB レコードが削除され（ゴミが残らない）、
  // 値なしで saveManagedPending を呼ぶ（クリア）と sessionStorage と最後のレコードも消えることを検証する。
  it('removes overwritten spilled requests and deletes the last one on clear', async () => {
    const fake = createFakeIndexedDB();
    vi.stubGlobal('indexedDB', fake.factory);
    const first = { text: 'x'.repeat(200 * 1024) };
    const second = { text: 'y'.repeat(200 * 1024) };
    await saveManagedPending('draft', first);
    const { pendingId } = JSON.parse(sessionStorage.getItem('draft')!);
    await saveManagedPending('draft', second);
    expect(fake.stores.get('requests')?.has(pendingId)).toBe(false);
    expect(await readManagedPending('draft')).toEqual(second);
    expect(fake.stores.get('requests')?.size).toBe(1);
    await saveManagedPending('draft');
    expect(sessionStorage.getItem('draft')).toBeNull();
    expect(fake.stores.get('requests')?.size).toBe(0);
  });

  // 【補足】IndexedDB を開けない場合は例外を投げず false を返し（呼び出し側は保存なしで続行できる）、
  // sessionStorage にも中途半端な参照を残さないことを検証する。
  it('fails soft when the database cannot be opened', async () => {
    vi.stubGlobal('indexedDB', createFakeIndexedDB({ failOpen: true }).factory);
    const value = { text: 'x'.repeat(200 * 1024) };

    expect(await saveManagedPending('draft', value)).toBe(false);
    expect(sessionStorage.getItem('draft')).toBeNull();
  });

  // 【補足】読み出し時に DB オープンが blocked（別タブが古い版の接続を保持中など）になった場合は、
  // 黙って待たずにエラーとして呼び出し側へ知らせることを検証する。
  it('surfaces a blocked open when reading a spilled request', async () => {
    const fake = createFakeIndexedDB({ blockedThenSuccess: true });
    vi.stubGlobal('indexedDB', fake.factory);
    sessionStorage.setItem(
      'draft',
      JSON.stringify({ storage: 'indexeddb', pendingId: 'held' }),
    );

    await expect(readManagedPending('draft')).rejects.toThrow(
      'Pending request database is blocked.',
    );
  });
});
