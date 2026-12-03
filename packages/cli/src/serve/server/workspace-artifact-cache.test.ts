/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-artifact-cache.ts の WorkspaceArtifactCache（ワークスペース単位で
// セッションの成果物（artifact）ライブラリ読み込み結果をメモリに保持するキャッシュ）のテスト。
// 検証の主な観点:
// - ファイルの stat から作る「指紋（fingerprint）」が変わったときだけ読み直すこと（変更検知）
// - 同時アクセスで読み込みを共有すること、失敗・途中変更・invalidate された結果を保持しないこと
// - 稼働中（live）セッションは成果物をブリッジから毎回取り、永続メタデータだけをキャッシュすること
// - セッション ID 一覧（discovery）のキャッシュと 2 秒の再スキャン間隔、メモリ上限（32 MiB）の扱い
// - 不正なセッション ID（`../outside` など）をファイルパスに連結しないこと（パストラバーサル対策）
// 実ファイルは一時ディレクトリに作り、実際の読み込み関数（session-artifact-library.ts）はモックして
// 呼び出し回数で「キャッシュに当たったか／読み直したか」を判定する。
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { SessionListItem } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionNotFoundError,
  type BridgeSessionSummary,
} from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  readPersistedWorkspaceArtifactLibrary,
  readPersistedWorkspaceSessionMetadata,
} from './session-artifact-library.js';
import { WorkspaceArtifactCache } from './workspace-artifact-cache.js';

// 【補足】成果物ライブラリ／メタデータの実読み込みをモック化する。vi.mock はファイル先頭に巻き上げ
// （hoist）られ、上の import より先に適用される。呼び出し回数＝キャッシュミスの回数として使う。
vi.mock('./session-artifact-library.js', () => ({
  readPersistedWorkspaceArtifactLibrary: vi.fn(),
  readPersistedWorkspaceSessionMetadata: vi.fn(),
}));

// 【補足】ファイル名として有効な UUID 形式のセッション ID を 2 つ用意する（SESSION_FILE 正規表現に一致）。
const id = '550e8400-e29b-41d4-a716-446655440000';
const other = '550e8400-e29b-41d4-a716-446655440001';
let root: string;
let storage: Storage;
let runtime: WorkspaceRuntime;
let cache: WorkspaceArtifactCache;
let chats: string;
let file: string;
// 【補足】読み込み結果（成果物エンベロープ）の最小構成を作るファクトリ。`as const` でリテラル型に固定し、
// 型定義（v: 1 / archiveState: 'active'）に合わせている。
const envelope = (sessionId = id) => ({
  v: 1 as const,
  sessionId,
  artifacts: [],
  generatedAt: '2026-10-26T00:00:00Z',
  limits: { maxArtifacts: 200 },
  session: {
    createdAt: '2026-10-20T00:00:00Z',
    archiveState: 'active' as const,
    sourceType: 'default',
  },
});

// 【補足】ブリッジが返す稼働中セッションの要約（BridgeSessionSummary）を作るヘルパー。
// `Partial<T>` は全プロパティを省略可能にした型で、必要なフィールドだけ上書きできる。
function liveSummary(
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: root,
    createdAt: '2026-10-26T00:00:00Z',
    displayName: 'Live title',
    clientCount: 0,
    hasActivePrompt: false,
    ...overrides,
  };
}

// 【補足】永続化されたセッションのメタデータ（SessionListItem）を作るヘルパー。
// ライブ要約とは別のタイトル・作成時刻を持たせ、どちらが優先されたかをテストで判別できるようにしている。
function metadata(overrides: Partial<SessionListItem> = {}): SessionListItem {
  return {
    sessionId: id,
    cwd: root,
    startTime: '2026-10-20T00:00:00Z',
    mtime: 0,
    prompt: 'First prompt',
    customTitle: 'Persisted title',
    filePath: file,
    ...overrides,
  };
}

// 【補足】各テストの前に、一時ディレクトリに実際の chats ディレクトリとトランスクリプト（.jsonl）を作る。
// ブリッジは既定で「稼働中セッションなし（SessionNotFoundError）」＝ cold セッションとして振る舞う。
// mockReset() で前のテストの mockImplementationOnce 等を確実に消してから既定の実装を設定する。
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-artifact-cache-'));
  runtime = {
    workspaceCwd: root,
    sessionRuntimeBaseDir: path.join(root, 'runtime'),
    bridge: {
      getSessionSummary: vi.fn(() => {
        throw new SessionNotFoundError(id);
      }),
      getSessionArtifacts: vi.fn(async () => envelope()),
      listWorkspaceSessions: vi.fn(() => []),
    },
  } as unknown as WorkspaceRuntime;
  storage = new Storage(root, runtime.sessionRuntimeBaseDir);
  chats = path.join(storage.getProjectDir(), 'chats');
  await fs.mkdir(chats, { recursive: true });
  file = path.join(chats, `${id}.jsonl`);
  await fs.writeFile(file, 'initial');
  vi.mocked(readPersistedWorkspaceArtifactLibrary)
    .mockReset()
    .mockImplementation(async (_runtime, sessionId) => envelope(sessionId));
  vi.mocked(readPersistedWorkspaceSessionMetadata)
    .mockReset()
    .mockResolvedValue(metadata());
  cache = new WorkspaceArtifactCache(runtime);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

describe('workspace artifact cache', () => {
  // 【補足】ファイルが変わらなければ、1 日経過しても同じオブジェクト（toBe＝参照一致）を返し、
  // 読み込みは 1 回だけであること。cold エントリには時間ベースの有効期限がないことを確認する。
  // toFake: ['Date'] で Date だけを偽装し、setTimeout 等は本物のまま動かす。
  it('keeps unchanged empty projections across repeated requests and elapsed time', async () => {
    const initial = await cache.read(id);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 86_400_000);
    expect(await cache.read(id)).toBe(initial);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledOnce();
  });

  // 【補足】同時に来た 3 つの読み取りが 1 回の読み込み（同じ promise）を共有すること。
  // pending を解決しない限り読み込みが終わらないようにして、全リクエストが「読み込み中」に重なる状況を作る。
  // `let finish!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('shares concurrent cold loads', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockImplementation(
      async () => {
        await pending;
        return envelope();
      },
    );
    const requests = [cache.read(id), cache.read(id), cache.read(id)];
    try {
      await vi.waitFor(() =>
        expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledOnce(),
      );
    } finally {
      finish();
    }
    expect(await Promise.all(requests)).toEqual([
      envelope(),
      envelope(),
      envelope(),
    ]);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledOnce();
  });

  // 【補足】キャッシュはセッション単位で、変更されたセッション（id）だけが読み直されること
  // （id: 2 回、other: 1 回）。
  it('reloads only the changed session', async () => {
    await fs.writeFile(path.join(chats, `${other}.jsonl`), 'other');
    await Promise.all([cache.read(id), cache.read(other)]);
    await fs.appendFile(file, 'changed');
    await Promise.all([cache.read(id), cache.read(other)]);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(3);
    const calls = vi.mocked(readPersistedWorkspaceArtifactLibrary).mock.calls;
    expect(calls.filter((call) => call[1] === id)).toHaveLength(2);
    expect(calls.filter((call) => call[1] === other)).toHaveLength(1);
  });

  // 【補足】指紋が検知すべき 3 種類の変化を順に起こし、そのたびに読み直されること（計 4 回）。
  // 1. 同じ内容のファイルへの差し替え（rename で inode が変わる）
  // 2. アーカイブディレクトリへの移動
  // 3. ランタイム状態ファイル（所有権情報）の出現
  it('detects replacement files, archive moves and runtime ownership changes', async () => {
    await cache.read(id);
    await fs.writeFile(`${file}.new`, 'initial');
    await fs.rename(`${file}.new`, file);
    await cache.read(id);
    await fs.mkdir(path.join(chats, 'archive'));
    await fs.rename(file, path.join(chats, 'archive', `${id}.jsonl`));
    await cache.read(id);
    await fs.writeFile(storage.getRuntimeStatusPath(id), '{}');
    await cache.read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(4);
  });

  // 【補足】読み込み中にファイルが変わった場合、その結果はキャッシュしない（古い内容を固定しない）こと。
  // 1 回目は読み込み中に追記→キャッシュされない、2 回目で読み直してキャッシュ、3 回目はヒット＝計 2 回。
  it('does not cache a projection whose files changed during loading', async () => {
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockImplementationOnce(
      async () => {
        await fs.appendFile(file, 'changed');
        return envelope();
      },
    );
    await cache.read(id);
    await cache.read(id);
    await cache.read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
  });

  // 【補足】読み込み中に invalidate() された場合、完了した結果をキャッシュに戻さないこと
  // （load() の `this.entries.get(sessionId) === entry` 確認の検証）。
  it('does not restore an invalidated in-flight result into the cache', async () => {
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockImplementationOnce(
      async () => {
        cache.invalidate(id);
        return envelope();
      },
    );
    await cache.read(id);
    await cache.read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
  });

  // 【補足】cold → live → cold → live と状態が切り替わるたびに、エントリの kind が変わるので作り直されること。
  // live 中は成果物をブリッジ（getSessionArtifacts）から毎回取得し、永続メタデータはキャッシュする。
  it('always reads live data and rebuilds after unloading', async () => {
    await cache.read(id);
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(liveSummary());
    await cache.read(id);
    await cache.read(id);
    expect(runtime.bridge.getSessionArtifacts).toHaveBeenCalledTimes(2);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledOnce();
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledOnce();
    vi.mocked(runtime.bridge.getSessionSummary).mockImplementation(() => {
      throw new SessionNotFoundError(id);
    });
    await cache.read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(liveSummary());
    await cache.read(id);
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledTimes(2);
  });

  // 【補足】稼働中セッションでは、作成時刻とソース種別（sourceType/sourceId）は永続メタデータ側を優先して
  // キャッシュし、表示名と成果物はライブ側を毎回読むこと。トランスクリプトに永続化される前の
  // リネームも即座に反映されることを確認する。
  it('caches persisted live identity while reading live titles and artifacts every time', async () => {
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(
      liveSummary({
        sourceType: 'live_source',
        sourceId: 'live-id',
      }),
    );
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockResolvedValue(
      metadata({
        sourceType: 'resource_inspection',
        sourceId: 'resource-123',
      }),
    );
    const initial = await cache.read(id);
    expect(initial.session).toEqual({
      displayName: 'Live title',
      createdAt: '2026-10-20T00:00:00Z',
      archiveState: 'active',
      sourceType: 'resource_inspection',
      sourceId: 'resource-123',
    });
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(
      liveSummary({
        displayName: 'Renamed before transcript persistence',
      }),
    );
    vi.mocked(runtime.bridge.getSessionArtifacts).mockResolvedValue({
      ...envelope(),
      generatedAt: '2026-10-26T01:00:00Z',
    });
    const renamed = await cache.read(id);
    expect(renamed.session).toEqual({
      ...initial.session,
      displayName: 'Renamed before transcript persistence',
    });
    expect(renamed.generatedAt).toBe('2026-10-26T01:00:00Z');
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledOnce();
    expect(runtime.bridge.getSessionSummary).toHaveBeenCalledTimes(2);
    expect(runtime.bridge.getSessionArtifacts).toHaveBeenCalledTimes(2);
    expect(readPersistedWorkspaceArtifactLibrary).not.toHaveBeenCalled();
  });

  // 【補足】作成元の種別（sourceType）と ID（sourceId）は必ず同じ側（永続 or ライブ）から組で取ること。
  // 永続側に sourceType があれば sourceId が無くてもライブ側の sourceId を混ぜない。永続側に帰属情報が
  // 全く無いときだけライブ側にフォールバックする。表示名はライブ側が無ければ永続側のカスタムタイトル。
  it('keeps creator type and ID paired and falls back to live creator only when persisted attribution is absent', async () => {
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(
      liveSummary({
        displayName: undefined,
        sourceType: 'qwen-live',
        sourceId: 'live-id',
      }),
    );
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockResolvedValue(
      metadata({
        sourceType: 'resource_inspection',
      }),
    );
    expect((await cache.read(id)).session).toEqual({
      displayName: 'Persisted title',
      createdAt: '2026-10-20T00:00:00Z',
      archiveState: 'active',
      sourceType: 'resource_inspection',
    });
    await fs.appendFile(file, 'metadata change');
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockResolvedValue(
      metadata(),
    );
    expect((await cache.read(id)).session).toMatchObject({
      sourceType: 'qwen-live',
      sourceId: 'live-id',
    });
  });

  // 【補足】トランスクリプトがまだ無い新しい稼働中セッションでは、「永続メタデータが無い（undefined）」という
  // 結果自体もキャッシュし、sessionIds() を挟んでも読み直さないこと。ファイルが書かれたら指紋が変わり再読込する。
  it('caches absent persisted metadata across discovery and falls back to a new live session', async () => {
    await fs.unlink(file);
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(
      liveSummary({
        displayName: undefined,
      }),
    );
    vi.mocked(runtime.bridge.listWorkspaceSessions).mockReturnValue([
      liveSummary(),
    ]);
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockResolvedValue(
      undefined,
    );
    for (let count = 0; count < 2; count++) {
      expect(await cache.sessionIds()).toEqual([id]);
      expect((await cache.read(id)).session).toEqual({
        createdAt: '2026-10-26T00:00:00Z',
        archiveState: 'active',
        sourceType: 'default',
      });
    }
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledOnce();
    await fs.writeFile(file, 'first persisted record');
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockResolvedValue(
      metadata(),
    );
    expect((await cache.read(id)).session.createdAt).toBe(
      '2026-10-20T00:00:00Z',
    );
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledTimes(2);
  });

  // 【補足】稼働中セッションへの同時アクセスでは、永続メタデータの読み込みは 1 回に共有するが、
  // 成果物（ブリッジ応答）はリクエストごとに取得する（3 回）こと。
  it('shares concurrent live metadata loads without sharing live artifact responses', async () => {
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(liveSummary());
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockImplementation(
      async () => {
        await pending;
        return metadata();
      },
    );
    const requests = [cache.read(id), cache.read(id), cache.read(id)];
    try {
      await vi.waitFor(() =>
        expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledOnce(),
      );
    } finally {
      finish();
    }
    const results = await Promise.all(requests);
    expect(
      results.every(
        (result) => result.session.createdAt === metadata().startTime,
      ),
    ).toBe(true);
    expect(runtime.bridge.getSessionArtifacts).toHaveBeenCalledTimes(3);
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledOnce();
  });

  // 【補足】live メタデータについても、読み込み中に変わった結果と失敗（reject）した結果は保持しないこと。
  // 1 回目: 途中変更で非キャッシュ、2 回目: 失敗、3 回目: 成功してキャッシュ、4 回目: ヒット＝計 3 回。
  it('does not retain live metadata changed while loading or failed reads', async () => {
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(liveSummary());
    vi.mocked(readPersistedWorkspaceSessionMetadata)
      .mockImplementationOnce(async () => {
        await fs.appendFile(file, 'changed during read');
        return metadata();
      })
      .mockRejectedValueOnce(new Error('metadata unavailable'));
    await cache.read(id);
    await expect(cache.read(id)).rejects.toThrow('metadata unavailable');
    await cache.read(id);
    await cache.read(id);
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledTimes(3);
  });

  // 【補足】ファイル削除後は以前の成功結果を返さず、失敗（SessionNotFoundError）もキャッシュしない
  // （毎回読み直して同じエラーを返す）こと。
  it('does not retain failed loads or stale success after removal', async () => {
    await cache.read(id);
    await fs.unlink(file);
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockRejectedValue(
      new SessionNotFoundError(id),
    );
    await expect(cache.read(id)).rejects.toThrow(SessionNotFoundError);
    await expect(cache.read(id)).rejects.toThrow(SessionNotFoundError);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(3);
  });

  // 【補足】キャッシュはランタイム（インスタンス）単位で独立しており、別インスタンスとは共有されないこと。
  // ルート側ではランタイムごとに WeakMap で 1 インスタンスを持つため、ランタイムが作り直されれば読み直しになる。
  it('isolates runtime generations', async () => {
    await cache.read(id);
    await new WorkspaceArtifactCache({ ...runtime }).read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
  });

  // 【補足】sessionIds() の検証。readdir は 1 回のスキャンで 2 ディレクトリ分（chats と archive）呼ばれる。
  // - 2 回目の呼び出しはキャッシュを使う（readdir は 2 回のまま）
  // - ブリッジ上の稼働中セッション（other）はスキャン無しでマージされる
  // - archive ディレクトリが作られるとディレクトリ指紋が変わり再スキャン（計 4 回）
  it('caches discovery, merges live sessions, and refreshes after directory changes', async () => {
    const scan = vi.spyOn(fs, 'readdir');
    expect(await cache.sessionIds()).toEqual([id]);
    expect(await cache.sessionIds()).toEqual([id]);
    expect(scan).toHaveBeenCalledTimes(2);
    vi.mocked(runtime.bridge.listWorkspaceSessions).mockReturnValue([
      { sessionId: other },
    ] as never);
    expect(await cache.sessionIds()).toEqual([id, other]);
    expect(scan).toHaveBeenCalledTimes(2);
    await fs.mkdir(path.join(chats, 'archive'));
    await fs.writeFile(
      path.join(chats, 'archive', `${other}.jsonl`),
      'archived',
    );
    expect(await cache.sessionIds()).toEqual([id, other]);
    expect(scan).toHaveBeenCalledTimes(4);
  });

  // 【補足】`../outside` のような不正 ID は（稼働中でもなければ）パスに連結せず SessionNotFoundError に
  // すること。ワークスペース外のファイルを読ませるパストラバーサルを防ぐ。
  it('never joins unsafe session IDs into storage paths', async () => {
    await expect(cache.read('../outside')).rejects.toThrow(
      SessionNotFoundError,
    );
    expect(readPersistedWorkspaceArtifactLibrary).not.toHaveBeenCalled();
  });

  // 【補足】ディレクトリの指紋が変わらない場合（mtime の粒度が粗いファイルシステム等を想定【推測】）でも、
  // 2 秒（DISCOVERY_REFRESH_INTERVAL_MS）経てば再スキャンして新しいセッションを見つけること。
  // lstat をモックしてディレクトリの stat を固定値にし、指紋が変わらない状況を人工的に作る。
  // 1,999 ms 後はまだキャッシュ、さらに 1 ms 後（ちょうど 2 秒）に再スキャン。
  // 再スキャンしても既存セッション id のキャッシュ済み成果物は捨てない（toBe で同一参照）ことも確認する。
  it('refreshes discovery with unchanged directory fingerprints without replaying cached artifacts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const archive = path.join(chats, 'archive');
    await fs.mkdir(archive);
    const identities = new Map([
      [chats, await fs.lstat(chats)],
      [archive, await fs.lstat(archive)],
    ]);
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(
      async (entry) =>
        (identities.get(String(entry)) ?? (await lstat(entry))) as never,
    );
    const scan = vi.spyOn(fs, 'readdir');
    expect(await cache.sessionIds()).toEqual([id]);
    const initial = await cache.read(id);
    await fs.writeFile(path.join(archive, `${other}.jsonl`), 'archived');
    vi.setSystemTime(Date.now() + 1_999);
    expect(await cache.sessionIds()).toEqual([id]);
    expect(scan).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.now() + 1);
    expect(await cache.sessionIds()).toEqual([id, other]);
    expect(scan).toHaveBeenCalledTimes(4);
    expect(await cache.read(id)).toBe(initial);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledOnce();
  });

  // 【補足】メモリ上限（32 MiB）を超える場合の挙動。17 MiB の結果は 1 つしか入らない。
  // 先にキャッシュされた id は保持され続け（読み込み 1 回）、入りきらない other は毎回読み直す（2 回）。
  // 既存エントリを追い出して入れ替える（LRU 的なスラッシング）ことはしない、という設計の確認。
  it('preserves cached entries during repeated scans exceeding the memory budget', async () => {
    const large = 'x'.repeat(17 * 1024 * 1024);
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockImplementation(
      async (_runtime, sessionId) => ({
        ...envelope(sessionId),
        warnings: [large],
      }),
    );
    await fs.writeFile(path.join(chats, `${other}.jsonl`), 'other');
    await cache.read(id);
    await cache.read(other);
    await cache.read(id);
    await cache.read(other);
    await cache.read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(3);
    const calls = vi.mocked(readPersistedWorkspaceArtifactLibrary).mock.calls;
    expect(calls.filter((call) => call[1] === id)).toHaveLength(1);
    expect(calls.filter((call) => call[1] === other)).toHaveLength(2);
  });

  // 【補足】サイズ上限は live メタデータと cold エンベロープで共有されること、および invalidate() で
  // そのエントリのバイト数が解放されること。
  // 1. id（live, 17 MiB メタデータ）がキャッシュされ、other（cold, 17 MiB）は入らない
  // 2. invalidate(id) で枠が空き、other がキャッシュされる（以降ヒット）
  // 3. 今度は id が入らず、読み取りのたびにメタデータを読み直す（計 3 回）
  it('shares the byte budget between live metadata and cold envelopes and releases invalidated bytes', async () => {
    const large = 'x'.repeat(17 * 1024 * 1024);
    vi.mocked(runtime.bridge.getSessionSummary).mockImplementation(
      (sessionId) => {
        if (sessionId !== id) throw new SessionNotFoundError(sessionId);
        return liveSummary();
      },
    );
    vi.mocked(readPersistedWorkspaceSessionMetadata).mockResolvedValue(
      metadata({
        customTitle: large,
      }),
    );
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockResolvedValue({
      ...envelope(other),
      warnings: [large],
    });
    await fs.writeFile(path.join(chats, `${other}.jsonl`), 'other');
    await cache.read(id);
    await cache.read(other);
    await cache.read(id);
    await cache.read(other);
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledOnce();
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
    cache.invalidate(id);
    await cache.read(other);
    await cache.read(other);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(3);
    await cache.read(id);
    await cache.read(id);
    expect(readPersistedWorkspaceSessionMetadata).toHaveBeenCalledTimes(3);
  });

  // 【補足】ファイル名として不正な ID でも稼働中セッションなら応答するが、その場合も lstat 等の
  // ファイルアクセスや永続データの読み込みは一切行わず、ブリッジからの情報だけで応答すること。
  it('does not join non-file live session IDs into storage paths', async () => {
    vi.mocked(runtime.bridge.getSessionSummary).mockReturnValue(
      liveSummary({
        sessionId: '../outside',
      }),
    );
    const stat = vi.spyOn(fs, 'lstat');
    expect((await cache.read('../outside')).session.createdAt).toBe(
      liveSummary().createdAt,
    );
    expect(stat).not.toHaveBeenCalled();
    expect(readPersistedWorkspaceSessionMetadata).not.toHaveBeenCalled();
    expect(readPersistedWorkspaceArtifactLibrary).not.toHaveBeenCalled();
    expect(runtime.bridge.getSessionArtifacts).toHaveBeenCalledWith(
      '../outside',
    );
  });

  // 【補足】ランタイム状態ファイルがシンボリックリンクの場合、リンク自体でなくリンク先の変更も検知すること
  // （fingerprint() の followSymlinks=true の検証）。
  it('invalidates cached ownership when a symlinked runtime status target changes', async () => {
    const target = path.join(root, 'status.json');
    await fs.writeFile(target, '{}');
    await fs.symlink(target, storage.getRuntimeStatusPath(id));
    await cache.read(id);
    await fs.writeFile(target, '{"workDir":"changed"}');
    await cache.read(id);
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
  });

  // 【補足】アーカイブ済みセッションに対し、アクティブ側に「リンク先の無い（dangling）シンボリックリンク」が
  // 現れた場合も変化として検知し、読み直す（ここでは読み込み側のエラーがそのまま伝わる）こと。
  // トランスクリプトの指紋は followSymlinks=false の lstat なので、リンク先が無くても存在を検知できる。
  it('invalidates archived data when a dangling active transcript symlink appears', async () => {
    await fs.mkdir(path.join(chats, 'archive'));
    await fs.rename(file, path.join(chats, 'archive', `${id}.jsonl`));
    await cache.read(id);
    await fs.symlink(path.join(root, 'missing.jsonl'), file);
    vi.mocked(readPersistedWorkspaceArtifactLibrary).mockRejectedValue(
      new Error('Session entry is not a regular file'),
    );
    await expect(cache.read(id)).rejects.toThrow(
      'Session entry is not a regular file',
    );
    expect(readPersistedWorkspaceArtifactLibrary).toHaveBeenCalledTimes(2);
  });
});
