/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MediaMemoryStore, MEDIA_MEMORY_FILE_NAME } from './store.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// 【補足】このファイルの役割:
// media-memory/store.ts の MediaMemoryStore（メディアメモリのグラフ全体を
// `.qwen/omni/memory.json` に読み書きする永続化層）のテスト。本物の一時ディレクトリを使う。
// API の形:
// - read(失敗時の値, (snapshot) => 結果): スナップショットを読んで関数を適用する（書き込まない）
// - transact(読めない時の値, (snapshot) => ({ result, changed })): 変更して changed が
//   true なら保存する（読み→変更→書きを直列化したトランザクション）
// 検証観点: 存在しない時は空から開始、アトミック書き込み（rename による置換）と
// パーミッション 0600、破損ファイルの退避（.corrupt-<時刻>）と自己修復、
// 読めない時に上書きしないこと、保存失敗を呼び出し側へ伝えること。

let root: string;
let store: MediaMemoryStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-memory-store-'));
  store = new MediaMemoryStore(root);
});

// 【補足】パーミッションを落とすテストがあるので、削除前に権限を戻しておく
// （戻さないと rm が失敗して一時ディレクトリが残る）。
afterEach(async () => {
  await fs.chmod(root, 0o700).catch(() => {});
  await fs.chmod(store.filePath, 0o600).catch(() => {});
  await fs.rm(root, { recursive: true, force: true });
});

// chmod-based denial tests are meaningless where permission bits do not
// bind: on Windows, and for root with its DAC capabilities.
// chmod で権限を奪うテストは、パーミッションビットが効かない環境では意味がない:
// Windows や、DAC（任意アクセス制御）を無視できる root ユーザーで実行した場合。
const canDropPermissions = arePermissionBitsEnforced();

// 【補足】破損時に退避されたバックアップファイル（memory.json.corrupt-<時刻>）の一覧。
async function listCorruptBackups(): Promise<string[]> {
  return (await fs.readdir(root)).filter((n) =>
    n.startsWith(`${MEDIA_MEMORY_FILE_NAME}.corrupt-`),
  );
}

describe('MediaMemoryStore', () => {
  it('starts from an empty snapshot when the document does not exist', async () => {
    const counts = await store.read(undefined, (snapshot) => ({
      schemaVersion: snapshot.schemaVersion,
      files: Object.keys(snapshot.files).length,
      versions: Object.keys(snapshot.versions).length,
    }));
    expect(counts).toEqual({ schemaVersion: 1, files: 0, versions: 0 });
    // A pure read never creates the document.
    // 読むだけの操作でファイルが作られることはない。
    await expect(fs.stat(store.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】保存した内容を別インスタンスで読み直せること、ファイル権限が 0600
  // （所有者のみ読み書き可）になること。メディアのパス等の情報を他ユーザーから守るため。
  it('persists a changed snapshot atomically and reloads it', async () => {
    await store.transact(undefined, (snapshot) => {
      snapshot.files['f1'] = {
        fileId: 'f1',
        rootFileId: 'f1',
        fileRef: '/tmp/a.mp4',
        origin: 'user',
        currentVersionId: 'v1',
        createdAt: '2026-08-11T00:00:00.000Z',
      };
      return { result: undefined, changed: true };
    });
    const reloaded = new MediaMemoryStore(root);
    const fileIds = await reloaded.read([], (snapshot) =>
      Object.keys(snapshot.files),
    );
    expect(fileIds).toEqual(['f1']);
    const stat = await fs.stat(store.filePath);
    if (canDropPermissions) {
      expect(stat.mode & 0o777).toBe(0o600);
    }
  });

  // Rename replaces the inode; an in-place write keeps it. Meaningless on
  // Windows, where fs.stat().ino is not a stable identity.
  // rename による置換では inode（ファイルの実体番号）が変わり、その場での書き込みでは
  // 変わらない。fs.stat().ino が安定した識別子にならない Windows では意味がないので除外。
  it.runIf(process.platform !== 'win32')(
    'replaces the document by rename instead of writing over it in place',
    async () => {
      const put = (fileId: string) =>
        store.transact(undefined, (snapshot) => {
          snapshot.files[fileId] = {
            fileId,
            rootFileId: fileId,
            fileRef: `/tmp/${fileId}.mp4`,
            origin: 'user',
            currentVersionId: 'v1',
            createdAt: '2026-08-11T00:00:00.000Z',
          };
          return { result: undefined, changed: true };
        });

      await put('f1');
      const before = await fs.stat(store.filePath);
      await put('f2');
      const after = await fs.stat(store.filePath);

      // An in-place rewrite truncates the live document first, so a
      // concurrent reader (another store instance, another process on the
      // same project) or a crash mid-write leaves half a JSON document —
      // which the load path can only treat as corrupt, condemning the whole
      // graph to a .corrupt backup and re-derivation.
      // その場で書き直すと、まず稼働中のファイルが切り詰められる。そのため並行して
      // 読む側（別の store インスタンスや、同じプロジェクトの別プロセス）や書き込み
      // 途中のクラッシュが、半分だけの JSON を残す。読み込み処理はそれを破損として
      // 扱うしかなく、グラフ全体が .corrupt バックアップ送りになり、作り直しになる。
      expect(after.ino).not.toBe(before.ino);
      expect(
        JSON.parse(await fs.readFile(store.filePath, 'utf8')),
      ).toMatchObject({ schemaVersion: 1, files: { f1: {}, f2: {} } });
      // The staging file is committed by the rename, never left behind.
      // 一時ファイル（.tmp）は rename で確定され、残骸として残らない。
      expect(
        (await fs.readdir(root)).filter((n) => n.endsWith('.tmp')),
      ).toEqual([]);
    },
  );

  // 【補足】mutator がスナップショットを書き換えても changed: false を返せば保存しない
  // （不要なディスク書き込みを避ける。判定は mutator の自己申告に任されている）。
  it('does not save when the mutator reports no change', async () => {
    await store.transact(undefined, (snapshot) => {
      snapshot.files['ghost'] = {
        fileId: 'ghost',
        rootFileId: 'ghost',
        fileRef: 'x',
        origin: 'user',
        currentVersionId: 'v',
        createdAt: 'now',
      };
      return { result: undefined, changed: false };
    });
    await expect(fs.stat(store.filePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】JSON として読めないファイルはバックアップに退避し、空のグラフから
  // 再出発する（自己修復）。メモリは作り直せる派生情報なので起動を止めない。
  it('backs up a corrupt document and rebuilds empty', async () => {
    await fs.writeFile(store.filePath, 'not json at all');
    const files = await store.read(undefined, (snapshot) =>
      Object.keys(snapshot.files),
    );
    expect(files).toEqual([]);
    expect(await listCorruptBackups()).toHaveLength(1);
  });

  it('treats an unexpected shape (wrong schemaVersion) as corrupt', async () => {
    await fs.writeFile(
      store.filePath,
      JSON.stringify({ schemaVersion: 99, files: {} }),
    );
    const version = await store.read(undefined, (s) => s.schemaVersion);
    expect(version).toBe(1);
    expect(await listCorruptBackups()).toHaveLength(1);
  });

  it('prunes a malformed record value instead of blacking out every read', async () => {
    // Envelope is valid, so the corrupt-backup self-heal never fires: a
    // single non-object value used to surface as raw TypeErrors from every
    // read path, caught into miss/empty — a PERMANENT global recall
    // blackout for the whole project.
    // 外枠（envelope: schemaVersion 等）は正しいので、破損バックアップによる自己修復は
    // 発動しない。以前は、オブジェクトでない値が 1 つあるだけで、あらゆる読み出し経路から
    // 生の TypeError が出て、それが「該当なし / 空」として握りつぶされていた — つまり
    // プロジェクト全体で想起が「永久に」効かなくなっていた。
    await fs.writeFile(
      store.filePath,
      JSON.stringify({
        schemaVersion: 1,
        files: { f1: { fileId: 'f1', fileRef: '/a.mkv' }, f2: null },
        versions: { v1: 'not-an-object' },
        executions: {},
        entries: {},
      }),
    );

    const seen = await store.read(undefined, (s) => ({
      files: Object.keys(s.files),
      versions: Object.keys(s.versions),
      // Dereferences values exactly like the real index/lookup paths do —
      // a surviving bad value would throw right here.
      // 実際の索引・検索処理と同じように値を参照する — 不正な値が残っていれば
      // ここで例外になる。
      refs: Object.values(s.files).map((f) => f.fileRef),
    }));

    expect(seen).toEqual({ files: ['f1'], versions: [], refs: ['/a.mkv'] });
    // Valid records survive, so the document is NOT condemned.
    // 正しいレコードは残るので、ファイル全体が破損扱いにはならない。
    expect(await listCorruptBackups()).toHaveLength(0);
  });

  it('keeps at most two corrupt backups', async () => {
    for (let i = 0; i < 4; i++) {
      await fs.writeFile(store.filePath, `broken-${i}`);
      await store.read(undefined, () => undefined);
      // Distinct Date.now() suffixes.
      // バックアップ名の Date.now() 接尾辞が重複しないよう 2ms 待つ。
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect((await listCorruptBackups()).length).toBeLessThanOrEqual(2);
  });

  it('discards the OLDEST corrupt backups, keeping the newest', async () => {
    // Backups from earlier sessions, oldest first.
    // 以前のセッションで作られたバックアップ（古い順）。
    for (const stamp of ['1000000000000', '1000000000001', '1000000000002']) {
      await fs.writeFile(`${store.filePath}.corrupt-${stamp}`, 'old');
    }
    await fs.writeFile(store.filePath, 'not json at all');
    await store.read(undefined, () => undefined);

    // A backup is the only surviving evidence of what went wrong, and the
    // corruption worth investigating is the one that just happened —
    // retaining the oldest two would delete the fresh backup and keep
    // documents from sessions nobody is debugging.
    // バックアップは何が起きたかを示す唯一の証拠であり、調べる価値があるのは
    // 今起きたばかりの破損である。古い 2 つを残すと、新しいバックアップを消して
    // 誰もデバッグしていないセッションのファイルを残すことになる。
    // 【補足】期待値: 今回の新しいバックアップ（現在時刻 > 1.7e12）と、既存のうち
    // 最も新しい ...002 の 2 つだけが残る。
    const stamps = (await listCorruptBackups()).map((name) =>
      name.slice(`${MEDIA_MEMORY_FILE_NAME}.corrupt-`.length),
    );
    expect(stamps).toHaveLength(2);
    expect(stamps.some((s) => Number(s) > 1_700_000_000_000)).toBe(true);
    expect(stamps).toContain('1000000000002');
    expect(stamps).not.toContain('1000000000001');
    expect(stamps).not.toContain('1000000000000');
  });

  // 【補足】ファイルが存在するのに読めない（権限エラー等）場合は、破損扱いにして
  // 空から作り直してはいけない。transact は第 1 引数（unreadableResult）を返し、
  // mutator の変更を保存しない。一時的な権限エラーでメモリが消えるのを防ぐため。
  it.runIf(canDropPermissions)(
    'returns unreadableResult and never saves when the document exists but cannot be read',
    async () => {
      await store.transact(undefined, (snapshot) => {
        snapshot.entries['e1'] = {
          outputId: 'e1',
          kind: 'policy_result',
          scope: {},
          channels: [],
          coverage: { mode: 'complete', scope: {} },
          parentVersionId: 'v1',
          producedByExecutionId: 'x1',
          createdAt: 'now',
        };
        return { result: undefined, changed: true };
      });
      await fs.chmod(store.filePath, 0o000);
      const result = await store.transact('unreadable', (snapshot) => {
        snapshot.entries = {};
        return { result: 'mutated', changed: true };
      });
      expect(result).toBe('unreadable');
      await fs.chmod(store.filePath, 0o600);
      // The prior graph survived — a transient denial never wipes memory.
      // 以前のグラフは残っている — 一時的なアクセス拒否でメモリが消えることはない。
      const entryCount = await store.read(
        0,
        (s) => Object.keys(s.entries).length,
      );
      expect(entryCount).toBe(1);
    },
  );

  // 【補足】ディレクトリを読み取り専用（0500）にして保存を失敗させ、その失敗が
  // 握りつぶされず transact の reject として呼び出し側に届くことを確認する。
  it.runIf(canDropPermissions)(
    'surfaces save failures to the caller (transact rejects)',
    async () => {
      await fs.chmod(root, 0o500);
      await expect(
        store.transact(undefined, () => ({ result: undefined, changed: true })),
      ).rejects.toThrow();
    },
  );
});
