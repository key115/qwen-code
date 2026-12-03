/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStateCryptoError } from './session-state-crypto.js';
import { SessionStateStore } from './session-state-store.js';
import type { SessionStateKeyProvider } from './session-state-crypto.js';

// 【補足】このファイルの役割: session-state-store.ts の SessionStateStore（セッションごとの
// state.json を読み書きするクラス）の単体テスト。
// SessionStateStore は使用量・クレジット・ワークスペースディレクトリ等の「セッション状態」を
// セグメント（キーごとの小さな JSON）単位で保存し、非公開セグメントは AES-256-GCM で暗号化して
// items に、公開セグメントは平文で data に格納する。
// 主な利用者は session-state-usage.ts（使用量の永続化）や、セッション再開処理。
// ここでは暗号化の有無、リビジョン更新、並行書き込みの直列化、別プロジェクトへのコピー拒否、
// persist=false（ディスクに書かない）モードの挙動を検証する。
//
// 【補足】テスト用の固定鍵プロバイダー。本番の鍵プロバイダー（OS のキーチェーン等から
// マスター鍵を取得する想定）を使うと環境依存になるため、常に同じ 32 バイト鍵（全バイト 7）
// を返すものに差し替えている。`implements` は Java と同様にインターフェースの実装を表すが、
// TypeScript は構造的型付けなので形が合えば implements が無くても代入できる。
class StaticSessionStateKeyProvider implements SessionStateKeyProvider {
  constructor(private readonly key: Buffer = Buffer.alloc(32, 7)) {}

  async getMasterKey(): Promise<Buffer> {
    return this.key;
  }
}

describe('SessionStateStore', () => {
  // 【補足】tempDir は設定ホーム（configHomeDir）として使う一時ディレクトリ、
  // nowMs は store に注入する「現在時刻」。時刻を固定すると updatedAt を厳密に検証できる。
  let tempDir: string;
  let nowMs: number;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-session-state-'));
    nowMs = Date.parse('2026-04-24T00:00:00.000Z');
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】同じセッション ID を指す新しいストアを作るヘルパー。
  // 別インスタンスで読み直すことで「ディスク上に正しく保存されたか」を確認できる。
  // projectRoot は暗号化の追加認証データ（AAD）にも使われるため、引数で変えられるようにしている。
  function createStore(projectRoot = '/workspace/demo'): SessionStateStore {
    return new SessionStateStore({
      projectRoot,
      sessionId: 'session-123',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
      now: () => new Date(nowMs),
    });
  }

  // 【補足】状態ファイルが無いことはエラーではなく「新規セッション」として null を返す。
  it('returns null when the session state file does not exist', async () => {
    await expect(createStore().load()).resolves.toBeNull();
  });

  // 【補足】既定では setSegment() したセグメントは暗号化される。
  // ファイル本文に値（inputTokens）が平文で出ないこと、キー名 'private' は見えること、
  // そして旧形式のフィールド名（encryptedSegments, ciphertext, alg, kid, aad）を使わない
  // コンパクトな形式で書かれていることを確認する。別インスタンスで読み直すと復号されて元の値に戻る。
  it('stores and loads private session state segments', async () => {
    const store = createStore();

    await store.setSegment('private', {
      total: {
        inputTokens: 100,
        outputTokens: 20,
      },
    });

    const raw = await fs.readFile(store.getSessionStatePath(), 'utf8');
    expect(raw).not.toContain('inputTokens');
    expect(raw).toContain('private');
    expect(raw).not.toContain('encryptedSegments');
    expect(raw).not.toContain('ciphertext');
    expect(raw).not.toContain('"alg"');
    expect(raw).not.toContain('"kid"');
    expect(raw).not.toContain('"aad"');

    const restored = await createStore().load();
    expect(restored).toMatchObject({
      sessionId: 'session-123',
      revision: 1,
      updatedAt: '2026-04-24T00:00:00.000Z',
      encryptedSegmentKeys: ['private'],
      segments: {
        private: {
          total: {
            inputTokens: 100,
            outputTokens: 20,
          },
        },
      },
    });
  });

  // 【補足】{ encrypted: false } を指定したセグメントは平文の JSON で保存され、
  // encryptedSegmentKeys に含まれないこと。デバッグ情報など秘密でないデータ向け。
  it('stores explicitly public session state segments as readable JSON', async () => {
    const store = createStore();

    await store.setSegment(
      'debug',
      {
        cliVersion: 'test-version',
        platform: 'test-platform',
      },
      { encrypted: false },
    );

    const raw = await fs.readFile(store.getSessionStatePath(), 'utf8');
    expect(raw).toContain('debug');
    expect(raw).toContain('test-version');

    const restored = await createStore().load();
    expect(restored?.encryptedSegmentKeys).toEqual([]);
    expect(restored?.segments['debug']).toEqual({
      cliVersion: 'test-version',
      platform: 'test-platform',
    });
  });

  // 【補足】ワークスペースディレクトリはセグメント（data/items）ではなく、ファイル最上位の
  // workspaceDirectories フィールドに平文で保存されること。暗号化された private セグメントは
  // 同時に保持されていることも確認する（片方の更新でもう片方が消えないこと）。
  it('stores workspace directories as top-level public session state', async () => {
    const store = createStore();

    await store.setSegment('private', { tokenCount: 42 });
    nowMs = Date.parse('2026-04-24T00:01:00.000Z');
    await store.setWorkspaceDirectories(['/workspace/demo', '/workspace/pkg']);

    const raw = await fs.readFile(store.getSessionStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as {
      workspaceDirectories?: string[];
      data: Record<string, unknown>;
      items: Record<string, unknown>;
    };

    expect(parsed.workspaceDirectories).toEqual([
      '/workspace/demo',
      '/workspace/pkg',
    ]);
    expect(parsed.data).not.toHaveProperty('workspaceDirectories');
    expect(parsed.items).toHaveProperty('private');
    await expect(createStore().getWorkspaceDirectories()).resolves.toEqual([
      '/workspace/demo',
      '/workspace/pkg',
    ]);
  });

  // 【補足】Date.now() を固定して「同じミリ秒に 2 つのインスタンスが書き込む」状況を作る。
  // 一時ファイル名に時刻を使うと衝突しうるため、その場合でも書き込みが壊れず、
  // どちらか一方の値が最終結果になり、.tmp の残骸が残らないことを確認する。
  // vi.spyOn は既存メソッドを差し替えて監視する Vitest の機能で、finally で必ず元に戻す。
  it('supports concurrent writes from separate store instances in one millisecond', async () => {
    const firstStore = createStore();
    const secondStore = createStore();
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowMs);

    try {
      await Promise.all([
        firstStore.setWorkspaceDirectories(['/workspace/first']),
        secondStore.setWorkspaceDirectories(['/workspace/second']),
      ]);
    } finally {
      dateNowSpy.mockRestore();
    }

    const restored = await createStore().getWorkspaceDirectories();
    expect([
      ['/workspace/first'],
      ['/workspace/second'],
    ]).toContainEqual(restored);

    const files = await fs.readdir(
      path.dirname(firstStore.getSessionStatePath()),
    );
    expect(files.filter((file) => file.endsWith('.tmp'))).toEqual([]);
  });

  // 【補足】encryptPrivateSegments: false のときは非公開セグメントも平文で data に保存され、
  // items（暗号化領域）が空 {} になること。ローカルでの調査用モード。
  it('can store private session state segments as readable JSON for local debugging', async () => {
    const store = new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-123',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
      now: () => new Date(nowMs),
      encryptPrivateSegments: false,
    });

    await store.setSegment('private', {
      total: {
        inputTokens: 100,
        outputTokens: 20,
      },
    });

    const raw = await fs.readFile(store.getSessionStatePath(), 'utf8');
    expect(raw).toContain('inputTokens');
    expect(raw).toContain('private');
    expect(raw).toContain('100');
    expect(raw).toContain('"items": {}');

    const restored = await store.load();
    expect(restored?.segments['private']).toEqual({
      total: {
        inputTokens: 100,
        outputTokens: 20,
      },
    });
  });

  // 【補足】書き込みのたびに revision が 1 ずつ増え、updatedAt が注入した現在時刻になり、
  // 既存セグメントは保持されたまま新しいセグメントが追加されることを確認する。
  it('updates revisions and preserves existing segments', async () => {
    const store = createStore();

    await store.setSegment('private', { flag: 'done' });
    nowMs += 1000;
    const updated = await store.setSegment('state', { totalTokens: 120 });

    expect(updated.revision).toBe(2);
    expect(updated.updatedAt).toBe('2026-04-24T00:00:01.000Z');
    expect(updated.encryptedSegmentKeys).toEqual(['private', 'state']);
    expect(updated.segments).toEqual({
      private: { flag: 'done' },
      state: { totalTokens: 120 },
    });
  });

  // 【補足】別々のインスタンスから 20 件を同時に書き込んでも、読み込み→更新→書き込みが
  // ファイルパス単位で直列化されるため、更新が失われず revision がちょうど 20 になること。
  // 直列化が無いと、同時に読んだ古い内容で上書きし合い、セグメントが消える（lost update）。
  it('serializes concurrent writes from separate store instances for the same file', async () => {
    const writeCount = 20;

    await Promise.all(
      Array.from({ length: writeCount }, (_, index) =>
        createStore().setSegment(`segment-${index}`, { index }),
      ),
    );

    const restored = await createStore().load();
    expect(restored?.revision).toBe(writeCount);
    expect(Object.keys(restored?.segments ?? {}).sort()).toEqual(
      Array.from({ length: writeCount }, (_, index) => `segment-${index}`).sort(),
    );

    const stateDirectory = path.dirname(createStore().getSessionStatePath());
    const entries = await fs.readdir(stateDirectory);
    expect(entries.filter((entry) => entry.endsWith('.tmp'))).toEqual([]);
  });

  // 【補足】暗号化はプロジェクトルートを追加認証データとして結びつけているため、
  // state.json を別プロジェクトのディレクトリへコピーしても復号できず
  // SessionStateCryptoError になること。他プロジェクトの状態の流用・改ざんを防ぐ。
  it('rejects private state copied from another project', async () => {
    const store = createStore('/workspace/demo');
    await store.setSegment('private', { totalTokens: 120 });

    const copiedStore = createStore('/workspace/other');
    await fs.mkdir(path.dirname(copiedStore.getSessionStatePath()), {
      recursive: true,
    });
    await fs.copyFile(
      store.getSessionStatePath(),
      copiedStore.getSessionStatePath(),
    );

    await expect(copiedStore.load()).rejects.toBeInstanceOf(
      SessionStateCryptoError,
    );
  });

  // 【補足】delete() で state.json が削除され、stat が ENOENT（ファイルなし）になること。
  it('deletes the session state file', async () => {
    const store = createStore();
    await store.setSegment('private', { totalTokens: 120 });

    await store.delete();

    await expect(fs.stat(store.getSessionStatePath())).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】createExclusive() は「既に存在すれば失敗する」排他的作成。
  // 2 回目は EEXIST で失敗し、最初のワークスペースディレクトリが上書きされないこと。
  // 同じセッション ID の取り違えで既存セッションを壊さないための確認。
  it('creates state exclusively without replacing an existing session', async () => {
    const store = createStore();
    await store.createExclusive(['/workspace/demo']);

    await expect(createStore().createExclusive(['/workspace/other'])).rejects.toMatchObject(
      { code: 'EEXIST' },
    );
    await expect(createStore().getWorkspaceDirectories()).resolves.toEqual([
      '/workspace/demo',
    ]);
  });

  // 【補足】persist: false では変更がメモリ上だけに保持され、load() では見えるが
  // state.json は作られない（ENOENT）ことを確認する。
  it('keeps new session state in memory when persistence is disabled', async () => {
    const store = new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-ephemeral',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
      now: () => new Date(nowMs),
      persist: false,
    });

    await store.setSegment('private', { totalTokens: 120 });
    await store.setWorkspaceDirectories(['/workspace/demo']);

    await expect(store.load()).resolves.toMatchObject({
      sessionId: 'session-ephemeral',
      revision: 2,
      workspaceDirectories: ['/workspace/demo'],
      segments: {
        private: { totalTokens: 120 },
      },
    });
    await expect(fs.stat(store.getSessionStatePath())).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】既存の永続化済みセッションを persist: false で「一時的に再開」するケース。
  // 1. 最初の load() でディスクの内容を読み込む。
  // 2. 以後の変更（ephemeral セグメント追加）はメモリ上だけに反映される。
  // 3. ディスク上のファイルは一切変わらず、別インスタンスで読むと元の revision 1 のまま。
  it('loads persisted state for an ephemeral resume without writing changes back', async () => {
    const persistentStore = createStore();
    await persistentStore.setSegment('private', { totalTokens: 120 });
    const persistedBefore = await fs.readFile(
      persistentStore.getSessionStatePath(),
      'utf8',
    );

    const ephemeralStore = new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-123',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
      now: () => new Date(nowMs),
      persist: false,
    });

    await expect(ephemeralStore.load()).resolves.toMatchObject({
      revision: 1,
      segments: {
        private: { totalTokens: 120 },
      },
    });
    await ephemeralStore.setSegment('ephemeral', { outputTokens: 30 });

    await expect(ephemeralStore.load()).resolves.toMatchObject({
      revision: 2,
      segments: {
        private: { totalTokens: 120 },
        ephemeral: { outputTokens: 30 },
      },
    });
    await expect(
      fs.readFile(persistentStore.getSessionStatePath(), 'utf8'),
    ).resolves.toBe(persistedBefore);
    await expect(createStore().load()).resolves.toMatchObject({
      revision: 1,
      segments: {
        private: { totalTokens: 120 },
      },
    });
  });

  // 【補足】一時再開ストアで delete() してもメモリ上の状態が消えるだけで、
  // ディスク上の state.json は残ること（一時モードでユーザーのファイルを消さない）。
  it('clears only in-memory state when deleting an ephemeral resumed store', async () => {
    const persistentStore = createStore();
    await persistentStore.setSegment('private', { totalTokens: 120 });

    const ephemeralStore = new SessionStateStore({
      projectRoot: '/workspace/demo',
      sessionId: 'session-123',
      configHomeDir: tempDir,
      keyProvider: new StaticSessionStateKeyProvider(),
      persist: false,
    });
    await ephemeralStore.load();
    await ephemeralStore.delete();

    await expect(ephemeralStore.load()).resolves.toBeNull();
    await expect(createStore().load()).resolves.toMatchObject({
      segments: {
        private: { totalTokens: 120 },
      },
    });
  });
});
