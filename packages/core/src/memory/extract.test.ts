/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extract.ts の runAutoMemoryExtract()（会話履歴から自動メモリを抽出する処理の本体）を検証するテスト。
// 抽出は「カーソル」（どこまでの履歴を処理済みかを示す processedOffset。セッションごとに保存）を基準に未処理部分だけを
// 抽出エージェント（extractionAgentPlanner.ts）へ渡し、書き込み後にメモリのインデックス（MEMORY.md）を再構築して
// 現在のシステム指示を更新（refreshMemoryInstruction）する。
// - 本番の呼び出し元: packages/core/src/memory/manager.ts の runExtract()。
// - 抽出エージェント・セッション ID 取得・指示更新はモック化し、インデックス再構築は本物を spy で包んで呼び出しを観測する。
// - 検証の柱: カーソルの前進/非前進条件、セッション不一致時のスキップ、インデックス再構築失敗の分離、
//   #5147（巨大履歴での OOM）回帰、#6311（ツール呼び出し無しの幻覚的な完了でカーソルを進めない）回帰、#13004 のスキップ再生。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { Content } from '@google/genai';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  getAutoMemoryExtractCursorPath,
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
} from './paths.js';
import { runAutoMemoryExtract } from './extract.js';
import { runAutoMemoryExtractionByAgent } from './extractionAgentPlanner.js';
import { ensureAutoMemoryScaffold } from './store.js';
import {
  rebuildManagedAutoMemoryIndex,
  rebuildProjectMemoryIndexLocked,
  rebuildUserAutoMemoryIndex,
} from './indexer.js';
import { refreshMemoryInstruction } from './refresh.js';
import { getCacheSafeParamsSessionId } from '../agents/forkedAgent.js';

// 【補足】LLM を使う抽出エージェントをモック化。各テストで戻り値（どのスコープに書いたか・ツールを使ったか等）を指定する。
vi.mock('./extractionAgentPlanner.js', () => ({
  runAutoMemoryExtractionByAgent: vi.fn(),
}));

// 【補足】getCacheSafeParamsSessionId（フォークに使うキャッシュ済みパラメータがどのセッションのものか）だけを差し替える部分モック。
// セッション不一致の検出テストで値を切り替える。
vi.mock('../agents/forkedAgent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/forkedAgent.js')>()),
  getCacheSafeParamsSessionId: vi.fn(),
}));

// 【補足】インデックス再構築関数は本物の実装を vi.fn で包み（呼び出しを観測しつつ実際に動かす）、
// ユーザースコープの再構築だけは実ファイル（~/.qwen 配下）に触れないよう空文字を返すスタブにする。
vi.mock('./indexer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./indexer.js')>();
  return {
    ...actual,
    rebuildManagedAutoMemoryIndex: vi.fn(actual.rebuildManagedAutoMemoryIndex),
    rebuildProjectMemoryIndexLocked: vi.fn(
      actual.rebuildProjectMemoryIndexLocked,
    ),
    rebuildUserAutoMemoryIndex: vi.fn().mockResolvedValue(''),
  };
});

vi.mock('./refresh.js', () => ({
  refreshMemoryInstruction: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】外部から resolve / reject できる Promise を作るヘルパー（ジェネリクス <T> で解決値の型を指定）。
// `let resolve!:` の `!` は確定代入アサーション（definite assignment assertion）。Promise のコールバック内で
// 使用前に必ず代入されることをコンパイラに伝える。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForMockCall(mock: { mock: { calls: unknown[] } }) {
  // Wall-clock deadline, not a fixed tick count: the mock is invoked after
  // real async work (index reads, cursor I/O), and ten zero-delay turns can
  // elapse before that work completes on a loaded CI runner — the poll spun
  // through its turns without waiting any actual time.
  // 日本語
  // 固定のティック数ではなく実時間の期限で待つ。モックは実際の非同期処理（インデックス読み込み、カーソルの I/O）の後に
  // 呼ばれるため、負荷の高い CI ランナーでは、その処理が終わる前に遅延 0 のターンを 10 回消化しうる —
  // ポーリングが実時間を全く待たずにターンを回し切ってしまっていた。
  const deadline = Date.now() + 2000;
  for (;;) {
    if (mock.mock.calls.length > 0) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error('Expected mock to be called');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('auto-memory extraction', () => {
  let tempDir: string;
  let projectRoot: string;
  let mockConfig: Config;

  // 【補足】テストごとに一時プロジェクトとメモリの雛形を作り、Config スタブ（セッション ID・モデル名のみ）を用意する。
  // clearAllMocks で前のテストの呼び出し記録を消し、キャッシュ済みパラメータのセッションを session-1 に戻す。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-extract-'));
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
    await ensureAutoMemoryScaffold(projectRoot);
    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
    } as unknown as Config;
    vi.clearAllMocks();
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-1');
  });

  afterEach(async () => {
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  // 【補足】同じ履歴で 2 回抽出しても、カーソルは履歴長（2）で止まり、何も書かれていなければ指示の更新も行われない。
  it('updates cursor and avoids duplicate writes for repeated extraction', async () => {
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
      systemMessage: undefined,
    });

    const history = [
      { role: 'user', parts: [{ text: 'I prefer terse responses.' }] },
      { role: 'model', parts: [{ text: 'Understood.' }] },
    ];

    const first = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [...history],
    });
    const second = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [...history],
    });

    expect(first.touchedTopics).toEqual([]);
    expect(second.touchedTopics).toEqual([]);
    expect(refreshMemoryInstruction).not.toHaveBeenCalled();

    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ) as { processedOffset: number; sessionId: string };

    expect(cursor.sessionId).toBe('session-1');
    expect(cursor.processedOffset).toBe(2);
  });

  // 【補足】カーソルファイルに不正なオフセット（負数・文字列・小数。セッション別欄または旧形式の最上位欄）がある場合、
  // 未処理として履歴を再生（抽出し直し）し、他セッションのカーソル情報は壊さずに残すことを確認する。
  it.each([
    ['session', -1],
    ['session', '2'],
    ['session', 1.5],
    ['legacy', -1],
  ])(
    'replays unprocessed history after an invalid %s offset (%s)',
    async (scope, offset) => {
      const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
      const updatedAt = new Date(0).toISOString();
      const anotherSession = { processedOffset: 7, updatedAt };
      await fs.writeFile(
        cursorPath,
        JSON.stringify({
          updatedAt,
          sessionId: 'session-1',
          processedOffset: scope === 'legacy' ? offset : 2,
          sessions: {
            ...(scope === 'session' && {
              'session-1': { processedOffset: offset, updatedAt },
            }),
            'other-session': anotherSession,
          },
        }),
      );
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValueOnce({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
      });

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [
          { role: 'user', parts: [{ text: 'A durable correction.' }] },
          { role: 'model', parts: [{ text: 'Understood.' }] },
        ],
      });

      expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledOnce();
      expect(result.cursor.processedOffset).toBe(2);
      expect(JSON.parse(await fs.readFile(cursorPath, 'utf-8'))).toMatchObject({
        sessions: { 'other-session': anotherSession },
      });
    },
  );

  // 【補足】旧形式（最上位の sessionId / processedOffset）のカーソルがあるとき、別セッションが先に抽出しても
  // 旧セッションの処理済み位置は sessions['session-1'] に引き継がれ、その後の session-1 の抽出で再処理されない。
  it('preserves the legacy session offset when another session extracts first', async () => {
    const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
    await fs.writeFile(
      cursorPath,
      JSON.stringify({
        sessionId: 'session-1',
        processedOffset: 1,
        updatedAt: new Date(0).toISOString(),
      }),
    );
    const history = [{ role: 'user', parts: [{ text: 'Different sessions' }] }];
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue(undefined);
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
    });
    vi.mocked(mockConfig.getSessionId).mockReturnValue('session-2');
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-2',
      config: mockConfig,
      history,
    });
    vi.mocked(mockConfig.getSessionId).mockReturnValue('session-1');
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history,
    });

    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await fs.readFile(cursorPath, 'utf-8'))).toMatchObject({
      sessions: {
        'session-1': { processedOffset: 1 },
        'session-2': { processedOffset: 1 },
      },
    });
  });

  // 【補足】スキップされたターンの履歴（skippedHistory）はエージェントへ渡す内容として使われるが、
  // カーソルは生の履歴（history）の件数基準（60）で進む。
  it('forwards skipped context while keeping the cursor in raw-history offsets', async () => {
    const skippedHistory = [
      { role: 'user', parts: [{ text: 'Prefer Chinese reviews.' }] },
    ];
    const history = Array.from({ length: 60 }, () => ({
      role: 'user',
      parts: [{ text: 'next' }],
    }));
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history,
      skippedHistory,
    });
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledWith(
      mockConfig,
      projectRoot,
      skippedHistory,
      undefined,
      undefined,
    );
    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ) as { processedOffset: number };
    expect(cursor.processedOffset).toBe(60);
  });

  // Regression (#13004): an image-only unprocessed tail must not let the
  // no-new-user-message early return swallow a parked supplement — the turns
  // it holds are owed to the extractor, so the fork still runs over them and
  // the cursor only advances after a real run.
  // 日本語
  // 回帰テスト（#13004）: 未処理の末尾が画像だけの場合でも、「新しいユーザーメッセージが無い」ことによる早期 return が
  // 退避された補完分を飲み込んではならない — そこに含まれるターンは抽出器に対する未処理の負債なので、フォークは
  // それらに対して実行され、カーソルは実際に実行した後にだけ進む。
  it('forks over an image-only unprocessed tail when skippedHistory is parked', async () => {
    await fs.writeFile(
      getAutoMemoryExtractCursorPath(projectRoot),
      JSON.stringify({
        sessionId: 'session-1',
        processedOffset: 3,
        updatedAt: new Date().toISOString(),
      }),
    );
    const skippedHistory = [
      { role: 'user', parts: [{ text: 'skipped-but-real-content' }] },
    ];
    const history = [
      { role: 'user', parts: [{ text: 'a' }] },
      { role: 'user', parts: [{ text: 'b' }] },
      { role: 'user', parts: [{ text: 'c' }] },
      {
        role: 'user',
        parts: [{ inlineData: { mimeType: 'image/png', data: 'AAA' } }],
      },
    ];
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: true,
      systemMessage: undefined,
    });

    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history,
      skippedHistory,
    });

    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledWith(
      mockConfig,
      projectRoot,
      skippedHistory,
      undefined,
      undefined,
    );
    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ) as { processedOffset: number };
    expect(cursor.processedOffset).toBe(4);
  });

  // Regression (#13004 R18-2): a close-time flush replays a parked snapshot
  // whose history a later non-forking run already advanced the cursor past.
  // The replay still owes its turns to the extractor, but its write must not
  // move the project cursor backwards — the next run reads a rewound offset as
  // unprocessed history and re-scans everything after it. A genuine
  // post-compaction run keeps the downward move.
  // 日本語
  // 回帰テスト（#13004 R18-2）: クローズ時の flush は、後の（フォークしない）実行が既にカーソルをその先へ進めた履歴を持つ
  // 退避スナップショットを再生する。再生分のターンはなお抽出器に対する負債だが、その書き込みでプロジェクトのカーソルを
  // 後退させてはならない — 次の実行が巻き戻ったオフセット以降を未処理の履歴として読み、すべてを再走査してしまうからである。
  // 本当に圧縮後の実行であれば、下方向への移動は維持する。
  it('never rewinds the persisted cursor on a flush replay', async () => {
    const cursorPath = getAutoMemoryExtractCursorPath(projectRoot);
    const seedCursor = () =>
      fs.writeFile(
        cursorPath,
        JSON.stringify({
          sessionId: 'session-1',
          processedOffset: 6,
          updatedAt: new Date().toISOString(),
        }),
      );
    const readOffset = async () =>
      (
        JSON.parse(await fs.readFile(cursorPath, 'utf-8')) as {
          processedOffset: number;
        }
      ).processedOffset;
    // No genuine progress, so the write falls back to startOffset — which the
    // shrink clamp reduced to 0 because the cursor is ahead of this history.
    // 日本語
    // 実質的な進捗が無いので、書き込みは startOffset にフォールバックする。カーソルがこの履歴より先にあるため、
    // 縮小時のクランプ（shrink clamp）によって startOffset は 0 に下げられている。
    vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: false,
      systemMessage: undefined,
    });
    const parked = Array.from({ length: 4 }, (_, i) => ({
      role: 'user',
      parts: [{ text: `parked ${i}` }],
    }));
    const skippedHistory = [{ role: 'user', parts: [{ text: 'owed' }] }];

    await seedCursor();
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: parked,
      skippedHistory,
      flushReplay: true,
    });
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalled();
    expect(await readOffset()).toBe(6);

    // Control: the same run without the replay marker still moves the cursor
    // down, so the shrink clamp keeps serving a real post-compaction history.
    // 日本語
    // 対照実験: 再生マーカー（flushReplay）なしの同じ実行ではカーソルが下がる。つまり縮小クランプは、本当に圧縮された後の履歴に
    // 対しては引き続き機能している。
    await seedCursor();
    await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: parked,
      skippedHistory,
    });
    expect(await readOffset()).toBe(0);
  });

  // 【補足】抽出開始時と実行直前でキャッシュ済みパラメータのセッションが変わった（別セッションに切り替わった）場合は
  // 'session_mismatch' でスキップし、エージェントを呼ばずカーソルファイルも変更しない。
  it('skips a session mismatch without advancing the cursor', async () => {
    vi.mocked(getCacheSafeParamsSessionId)
      .mockReturnValueOnce('session-1')
      .mockReturnValueOnce('session-2');
    const cursorBefore = await fs.readFile(
      getAutoMemoryExtractCursorPath(projectRoot),
      'utf-8',
    );

    const result = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [{ role: 'user', parts: [{ text: 'Remember this.' }] }],
    });

    expect(result.skippedReason).toBe('session_mismatch');
    expect(result.cursor.processedOffset).toBeUndefined();
    expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
    expect(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    ).toBe(cursorBefore);
  });

  // 【補足】最初からセッションが一致しない場合は、メモリの雛形作成などのファイル I/O より前にスキップする（ディレクトリも作られない）。
  it('skips an existing session mismatch before scaffold IO', async () => {
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-2');
    const uncreatedProjectRoot = path.join(tempDir, 'not-created');

    const result = await runAutoMemoryExtract({
      projectRoot: uncreatedProjectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [{ role: 'user', parts: [{ text: 'Remember this.' }] }],
    });

    expect(result.skippedReason).toBe('session_mismatch');
    await expect(fs.stat(uncreatedProjectRoot)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
  });

  // 【補足】キャッシュ済みパラメータが無い（undefined）場合は不一致扱いにせずエージェントを呼び、その失敗をそのまま伝える。
  it('preserves the empty-cache failure path', async () => {
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue(undefined);
    vi.mocked(runAutoMemoryExtractionByAgent).mockRejectedValueOnce(
      new Error('no cache-safe params'),
    );

    await expect(
      runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [{ role: 'user', parts: [{ text: 'Remember this.' }] }],
      }),
    ).rejects.toThrow('no cache-safe params');
    expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledOnce();
  });

  // 【補足】遅延実行された抽出の時点で Config が別セッションを持っていれば、古いセッションの抽出としてスキップする。
  it('skips a deferred extraction when its Config now owns another session', async () => {
    vi.mocked(getCacheSafeParamsSessionId).mockReturnValue(undefined);
    vi.mocked(mockConfig.getSessionId).mockReturnValue('session-2');
    const result = await runAutoMemoryExtract({
      projectRoot,
      sessionId: 'session-1',
      config: mockConfig,
      history: [{ role: 'user', parts: [{ text: 'Older session.' }] }],
    });

    expect(result.skippedReason).toBe('session_mismatch');
    expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
  });

  // 【補足】以前あった Config 無しのヒューリスティック抽出は廃止されたため、Config 必須のエラーになる。
  it('throws when config is missing because heuristic fallback was removed', async () => {
    await expect(
      runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        history: [
          { role: 'user', parts: [{ text: 'I prefer terse responses.' }] },
        ],
      }),
    ).rejects.toThrow('Managed auto-memory extraction requires config');
  });

  // 【補足】インデックス再構築の失敗の扱いを検証する。プロジェクトとユーザーでは非対称:
  // - プロジェクトのインデックス再構築失敗は projectIndexRebuildPending としてカーソルに記録し、次回に修復する。
  // - ユーザーのインデックス再構築失敗はログに残して握りつぶす（ベストエフォート）。
  describe('rebuild failure isolation (asymmetric)', () => {
    const newHistory = [
      { role: 'user' as const, parts: [{ text: 'I prefer terse responses.' }] },
    ];

    async function readCursor() {
      return JSON.parse(
        await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
      ) as { processedOffset?: number; sessionId?: string };
    }

    // 【補足】インデックスファイルを同名のディレクトリに置き換え、再構築時のアトミックな置換（rename）を失敗させるヘルパー。
    async function blockIndexReplacement() {
      const indexPath = getAutoMemoryIndexPath(projectRoot);
      await fs.rm(indexPath);
      await fs.mkdir(indexPath);
      return indexPath;
    }

    // 【補足】読み取り不能なトピックファイルがあってインデックスを作れなくても、抽出結果は保存しカーソルも進め、
    // インデックス再構築は pending として残す。権限ビットが効かない環境（root 実行や Windows）ではスキップする。
    it.skipIf(!arePermissionBitsEnforced())(
      'advances extraction while an unreadable topic keeps a missing index pending',
      async () => {
        const root = getAutoMemoryRoot(projectRoot);
        const unreadable = path.join(root, 'unreadable.md');
        const lesson = path.join(root, 'lesson.md');
        const index = getAutoMemoryIndexPath(projectRoot);
        await fs.writeFile(unreadable, 'unreadable', { mode: 0o000 });
        await fs.unlink(index);
        vi.mocked(runAutoMemoryExtractionByAgent).mockImplementationOnce(
          async () => {
            await fs.writeFile(lesson, 'new lesson');
            return {
              touchedTopics: ['project'],
              touchedProjectScope: true,
              touchedUserScope: false,
              hasToolActivity: true,
            };
          },
        );

        await expect(
          runAutoMemoryExtract({
            projectRoot,
            sessionId: 'session-1',
            config: mockConfig,
            history: newHistory,
          }),
        ).resolves.toMatchObject({ touchedTopics: ['project'] });

        await expect(fs.readFile(lesson, 'utf-8')).resolves.toBe('new lesson');
        await expect(fs.access(index)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(await readCursor()).toMatchObject({
          processedOffset: 1,
          projectIndexRebuildPending: true,
        });
      },
    );

    // 【補足】抽出の実行中に別の書き手が再構築に失敗して pending を記録した場合、抽出完了時のカーソル書き込みで
    // その pending を消してしまわないこと（カーソルは進めつつ pending を保持）。
    it('keeps a rebuild failure recorded by another writer while advancing the cursor', async () => {
      const extraction =
        deferred<Awaited<ReturnType<typeof runAutoMemoryExtractionByAgent>>>();
      vi.mocked(runAutoMemoryExtractionByAgent).mockReturnValueOnce(
        extraction.promise,
      );
      const running = runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: newHistory,
      });
      await waitForMockCall(vi.mocked(runAutoMemoryExtractionByAgent));
      const indexPath = await blockIndexReplacement();
      await expect(
        rebuildManagedAutoMemoryIndex(projectRoot),
      ).rejects.toThrow();
      await fs.rmdir(indexPath);
      await fs.writeFile(indexPath, '', 'utf-8');
      extraction.resolve({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
      });
      await running;

      expect(await readCursor()).toMatchObject({
        processedOffset: 1,
        projectIndexRebuildPending: true,
      });
    });

    // 【補足】1 回目: エージェントの書き込み後に再構築が失敗 → 例外、カーソルは進めず pending だけ記録。
    // 2 回目: エージェントを呼ぶ前に、まず失敗していた再構築を実行して修復し（invocationCallOrder で順序を確認）、
    // その後は pending が消えカーソルが進む。
    it('repairs a failed project rebuild before retrying without new writes', async () => {
      const cursorBefore = await readCursor();
      vi.mocked(runAutoMemoryExtractionByAgent)
        .mockResolvedValueOnce({
          touchedTopics: ['project'],
          touchedProjectScope: true,
          touchedUserScope: false,
          hasToolActivity: true,
        })
        .mockResolvedValueOnce({
          touchedTopics: [],
          touchedProjectScope: false,
          touchedUserScope: false,
          hasToolActivity: true,
        });
      const indexPath = await blockIndexReplacement();
      const params = {
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      };

      await expect(runAutoMemoryExtract(params)).rejects.toThrow();
      expect(await readCursor()).toEqual({
        ...cursorBefore,
        projectIndexRebuildPending: true,
      });

      await fs.rmdir(indexPath);
      await fs.writeFile(indexPath, '', 'utf-8');
      await runAutoMemoryExtract(params);

      expect(rebuildProjectMemoryIndexLocked).toHaveBeenCalledTimes(1);
      expect(
        vi.mocked(rebuildProjectMemoryIndexLocked).mock.invocationCallOrder[0]!,
      ).toBeLessThan(
        vi.mocked(runAutoMemoryExtractionByAgent).mock.invocationCallOrder[1]!,
      );
      expect(await readCursor()).toMatchObject({
        sessionId: 'session-1',
        processedOffset: 1,
      });
      expect(await readCursor()).not.toHaveProperty(
        'projectIndexRebuildPending',
      );
    });

    // 【補足】エージェントが途中で失敗（例: 最大ターン到達）しても、それまでに書いたプロジェクトメモリはインデックスに反映し指示も更新する。
    // ただし失敗は呼び出し元へ伝え、カーソルは進めない（次回やり直す）。
    it('indexes successful partial writes and surfaces the failure without advancing', async () => {
      const cursorBefore = await readCursor();
      const error = new Error('maximum turns reached');
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValueOnce({
        touchedTopics: ['project'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        failure: { error },
      });

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: [...newHistory],
        }),
      ).rejects.toBe(error);

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledWith(
        projectRoot,
        undefined,
      );
      expect(rebuildUserAutoMemoryIndex).not.toHaveBeenCalled();
      expect(refreshMemoryInstruction).toHaveBeenCalledOnce();
      expect(await readCursor()).toEqual(cursorBefore);
    });

    // 【補足】フォークが失敗し、どこに書いたかの情報（receipts）も無い場合は、reconcileAll で両スコープの再構築を試みる。
    // プロジェクト側が失敗すれば pending を記録する。
    it('attempts both repairs when a rejected fork did not return receipts', async () => {
      const cursorBefore = await readCursor();
      const error = new Error('model stream aborted');
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValueOnce({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: false,
        failure: { error, reconcileAll: true },
      });
      await blockIndexReplacement();

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: [...newHistory],
        }),
      ).rejects.toBe(error);

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledWith(
        projectRoot,
        undefined,
      );
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledOnce();
      expect(await readCursor()).toEqual({
        ...cursorBefore,
        projectIndexRebuildPending: true,
      });
    });

    it('user-scope rebuild failure is logged and swallowed; project rebuild + cursor advance still happen', async () => {
      // User-level memory is best-effort: a read-only `~/.qwen/memories/`
      // must not prevent the project layer from making progress.
      // 日本語
      // ユーザーレベルのメモリはベストエフォートである: `~/.qwen/memories/` が読み取り専用でも、プロジェクト層の進行を妨げてはならない。
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: true,
        hasToolActivity: true,
        systemMessage: undefined,
      });
      vi.mocked(rebuildManagedAutoMemoryIndex).mockResolvedValueOnce('');
      vi.mocked(rebuildUserAutoMemoryIndex).mockRejectedValueOnce(
        new Error('EACCES: user memory index write failed'),
      );

      await expect(
        runAutoMemoryExtract({
          projectRoot,
          sessionId: 'session-1',
          config: mockConfig,
          history: [...newHistory],
        }),
      ).resolves.toBeDefined();

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledTimes(1);
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledTimes(1);

      const cursor = await readCursor();
      expect(cursor.sessionId).toBe('session-1');
      expect(cursor.processedOffset).toBe(1);
    });

    // 【補足】両スコープに書き込みがあれば、プロジェクト・ユーザー両方のインデックスを再構築する。
    it('both rebuilds run in parallel when both scopes are touched', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user', 'project'],
        touchedProjectScope: true,
        touchedUserScope: true,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledTimes(1);
      expect(rebuildUserAutoMemoryIndex).toHaveBeenCalledTimes(1);
    });

    it('defensive fallback rebuilds the project index when neither scope flag is set but topics were touched', async () => {
      // Mirrors the planner-was-stale-during-rollout safety net in extract.ts.
      // extract.ts にある「ロールアウト中にプランナーが古かった場合」の安全策に対応するテスト。
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });

      expect(rebuildManagedAutoMemoryIndex).toHaveBeenCalledTimes(1);
      expect(rebuildUserAutoMemoryIndex).not.toHaveBeenCalled();
    });

    // 【補足】システム指示の更新（refreshMemoryInstruction）は、インデックス再構築の完了を待ってから行う。
    // 再構築を deferred で止めている間は更新されず、解決後に更新されることで順序を確認する。
    it('refreshes the live instruction after touched topics are indexed', async () => {
      const projectRebuild = deferred<string>();
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['project'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });
      vi.mocked(rebuildManagedAutoMemoryIndex).mockReturnValueOnce(
        projectRebuild.promise,
      );

      const extractPromise = runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });
      await waitForMockCall(vi.mocked(rebuildManagedAutoMemoryIndex));

      expect(refreshMemoryInstruction).not.toHaveBeenCalled();

      projectRebuild.resolve('');
      await extractPromise;

      expect(refreshMemoryInstruction).toHaveBeenCalledWith(mockConfig, {
        logContext: 'managed auto-memory extraction',
      });
    });

    // 【補足】ユーザースコープだけの書き込みでは、プロジェクトの再構築は行わず、ユーザーインデックス再構築の完了後に指示を更新する。
    it('refreshes user-scope-only updates after the user index is rebuilt', async () => {
      const userRebuild = deferred<string>();
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: false,
        touchedUserScope: true,
        hasToolActivity: true,
        systemMessage: undefined,
      });
      vi.mocked(rebuildUserAutoMemoryIndex).mockReturnValueOnce(
        userRebuild.promise,
      );

      const extractPromise = runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...newHistory],
      });
      await waitForMockCall(vi.mocked(rebuildUserAutoMemoryIndex));

      expect(rebuildManagedAutoMemoryIndex).not.toHaveBeenCalled();
      expect(refreshMemoryInstruction).not.toHaveBeenCalled();

      userRebuild.resolve('');
      await extractPromise;

      expect(refreshMemoryInstruction).toHaveBeenCalledWith(mockConfig, {
        logContext: 'managed auto-memory extraction',
      });
    });
  });

  // 【補足】#5147: 巨大な会話履歴全体を文字列化・正規表現置換してメモリ不足（OOM）になった不具合の回帰テスト群。
  // 現在は「カーソル優先（cursor-first）」で未処理部分だけを見るようになっている。
  describe('#5147 OOM regression', () => {
    /**
     * A1: cursor-first — runAutoMemoryExtract only processes the unread
     * portion of history. The first call processes all messages; the second
     * call (with only a few new messages appended) should NOT reprocess
     * the already-processed prefix.
     *
     * 日本語
     * A1: カーソル優先 — runAutoMemoryExtract は履歴の未読部分だけを処理する。1 回目の呼び出しは全メッセージを処理し、
     * 2 回目の呼び出し（新しいメッセージが少しだけ追加された状態）では処理済みの先頭部分を再処理してはならない。
     */
    it('only processes unread messages via cursor-first ordering', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      // Build 20 messages (10 turns of user+model)
      // 20 件のメッセージを作る（user と model の 10 往復）
      const history: Content[] = [];
      for (let i = 0; i < 20; i++) {
        history.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [
            { text: `[MSG${i}] `.padEnd(16, '-') + `content for message ${i}` },
          ],
        });
      }

      // First extract: processes all 20 messages
      // 1 回目の抽出: 20 件すべてを処理する
      const first = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });
      expect(first.cursor.processedOffset).toBe(20);
      expect(runAutoMemoryExtractionByAgent).toHaveBeenCalledTimes(1);

      // Add 2 new messages (1 turn)
      // 新しいメッセージを 2 件（1 往復）追加する
      history.push(
        { role: 'user', parts: [{ text: 'new user question?' }] },
        { role: 'model', parts: [{ text: 'new assistant answer.' }] },
      );

      // Second extract: should detect only the 2 new messages
      // 2 回目の抽出: 新しい 2 件だけを検出するはず
      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;
      const second = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      // Fork agent should have been called again (new user message found)
      // 新しいユーザーメッセージが見つかったので、フォークエージェントが再度呼ばれているはず
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
      // Cursor advances to full history length
      // カーソルは履歴全体の長さまで進む
      expect(second.cursor.processedOffset).toBe(22);
    });

    /**
     * A2: when the cursor is already at the end of history (no new user
     * messages), runAutoMemoryExtract skips without calling the fork agent.
     *
     * 日本語
     * A2: カーソルが既に履歴の末尾にある（新しいユーザーメッセージが無い）場合、runAutoMemoryExtract は
     * フォークエージェントを呼ばずにスキップする。
     */
    it('skips extract when cursor is already up to date', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'hi' }] },
      ];

      // First extract: cursor → 2
      // 1 回目の抽出: カーソル → 2
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      // Second extract with same 2 messages: no new user messages
      // 同じ 2 件で 2 回目の抽出: 新しいユーザーメッセージは無い
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      // Fork agent should NOT be called again
      // フォークエージェントは再度呼ばれてはならない
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore,
      );
      expect(result.touchedTopics).toEqual([]);
      expect(result.cursor.processedOffset).toBe(2);
    });

    /**
     * A3: a huge single message does not OOM the cursor scan. The cursor
     * path no longer stringifies history with the global whitespace regex;
     * it only does a bounded partToString().trim() on the unprocessed slice
     * to detect new user content. A 5MB message must be handled without the
     * old full-history .replace(/\s+/g) blow-up.
     *
     * 日本語
     * A3: 巨大な単一メッセージでもカーソル走査で OOM にならない。カーソル経路はもはやグローバルな空白の正規表現で
     * 履歴を文字列化しない。新しいユーザー内容の検出のために、未処理部分に対して範囲の限られた partToString().trim() を
     * 行うだけである。5MB のメッセージも、旧来の履歴全体への .replace(/\s+/g) による爆発なしに処理できなければならない。
     */
    it('handles a huge single message without OOM in the cursor scan', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const hugeText = 'x '.repeat(2_500_000); // ~5MB with whitespace （空白を含めて約 5MB）
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [{ role: 'user', parts: [{ text: hugeText }] }],
      });

      // New user content detected → fork agent invoked, cursor advanced.
      // 新しいユーザー内容を検出 → フォークエージェントが呼ばれ、カーソルが進む。
      expect(runAutoMemoryExtractionByAgent).toHaveBeenCalled();
      expect(result.cursor.processedOffset).toBe(1);
    });

    /**
     * A4: when the session ID changes between extracts, the cursor from the
     * old session is ignored, and the full history is treated as unprocessed.
     *
     * 日本語
     * A4: 抽出の間にセッション ID が変わった場合、古いセッションのカーソルは無視され、履歴全体が未処理として扱われる。
     */
    it('reprocesses full history when session changes', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first session query' }] },
        { role: 'model', parts: [{ text: 'first session answer' }] },
      ];

      // Session 1: cursor advances to 2
      // セッション 1: カーソルは 2 まで進む
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      // Session 2: cursor ignored, full history treated as unprocessed
      // セッション 2: カーソルは無視され、履歴全体が未処理として扱われる
      vi.mocked(mockConfig.getSessionId).mockReturnValue('session-2');
      vi.mocked(getCacheSafeParamsSessionId).mockReturnValue('session-2');
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-2',
        config: mockConfig,
        history: [...history],
      });

      // Fork agent called again (session changed, so messages are "new")
      // セッションが変わったのでメッセージは「新規」となり、フォークエージェントが再度呼ばれる
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
    });

    /**
     * A5: verify that cursor-first ordering prevents OOM by processing only
     * the unread portion. Constructs a large history where most messages
     * have already been processed, then verifies that the extract completes
     * without processing the full-history text through .replace().
     *
     * 日本語
     * A5: カーソル優先の順序が、未読部分だけを処理することで OOM を防ぐことを確認する。大半のメッセージが処理済みの
     * 大きな履歴を作り、履歴全体のテキストを .replace() に通すことなく抽出が完了することを確かめる。
     */
    it('avoids full-history regex replace when most messages are already processed', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      // Build 50 messages, each with unique text to prevent string interning.
      // 文字列のインターン（同一文字列の共有）を防ぐため、それぞれ異なるテキストを持つ 50 件のメッセージを作る。
      const history: Content[] = [];
      for (let i = 0; i < 50; i++) {
        const prefix = `[MSG${i}] `.padEnd(16, '-');
        history.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [{ text: prefix + `${i}: the quick brown fox `.repeat(200) }],
        });
      }

      // Process all 50 in the first extract
      // 1 回目の抽出で 50 件すべてを処理する
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      // Add 2 more messages — only these need processing
      // さらに 2 件追加する — 処理が必要なのはこの 2 件だけ
      history.push(
        { role: 'user', parts: [{ text: 'final question?'.repeat(50) }] },
        { role: 'model', parts: [{ text: 'final answer.'.repeat(50) }] },
      );

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      // This should complete without OOM — it only processes 2 messages,
      // not the full 52.
      // 日本語
      // これは OOM なしに完了するはず — 処理するのは 52 件全部ではなく 2 件だけである。
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
      expect(result.cursor.processedOffset).toBe(52);
    });

    /**
     * A6: the cursor scan must not count empty or whitespace-only user
     * messages as "new user content". The partToString().trim().length > 0
     * filter should cause the extract to be skipped, just like the old
     * buildTranscriptMessages().filter() did.
     *
     * 日本語
     * A6: カーソル走査は、空または空白のみのユーザーメッセージを「新しいユーザー内容」として数えてはならない。
     * partToString().trim().length > 0 のフィルタにより、旧来の buildTranscriptMessages().filter() と同じく抽出はスキップされるべき。
     */
    it('skips extract when unprocessed user messages are whitespace-only', async () => {
      const history: Content[] = [{ role: 'user', parts: [{ text: '   ' }] }];
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
      expect(result.touchedTopics).toEqual([]);
    });

    // 【補足】parts が空配列のユーザーメッセージも新しい内容とみなさずスキップする。
    it('skips extract when unprocessed user messages have empty parts', async () => {
      const history: Content[] = [{ role: 'user', parts: [] }];
      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(runAutoMemoryExtractionByAgent).not.toHaveBeenCalled();
      expect(result.touchedTopics).toEqual([]);
    });

    /**
     * A7: when history shrinks between extract calls (e.g. compression
     * reduces 50 → 17 entries), the stored processedOffset (50) exceeds
     * history.length (17). The cursor-first logic must reset startOffset
     * to 0 rather than passing 50 to history.slice(), which would return
     * [] and permanently skip new messages.
     *
     * 日本語
     * A7: 抽出の間に履歴が縮んだ場合（例: 圧縮で 50 → 17 件）、保存された processedOffset（50）が history.length（17）を超える。
     * カーソル優先のロジックは startOffset を 0 にリセットしなければならない。50 を history.slice() に渡すと
     * [] が返り、新しいメッセージを永久にスキップしてしまう。
     */
    it('re-scans full history when stored offset exceeds current length (compression)', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: ['user'],
        touchedProjectScope: true,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      // First extract: 20 messages, cursor advances to 20.
      // 1 回目の抽出: 20 件、カーソルは 20 まで進む。
      const fullHistory: Content[] = [];
      for (let i = 0; i < 20; i++) {
        fullHistory.push({
          role: i % 2 === 0 ? 'user' : 'model',
          parts: [{ text: `compression msg ${i}` }],
        });
      }
      await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...fullHistory],
      });

      // Simulate compression: history shrinks from 20 to 5, but cursor
      // still says processedOffset = 20. Then a new user message is added.
      // 日本語
      // 圧縮を模擬する: 履歴は 20 件から 5 件に縮むが、カーソルは processedOffset = 20 のまま。その後、新しいユーザーメッセージを追加する。
      const compressedHistory = fullHistory.slice(0, 5);
      compressedHistory.push({
        role: 'user',
        parts: [{ text: 'new question after compression' }],
      });

      const agentCallsBefore = vi.mocked(runAutoMemoryExtractionByAgent).mock
        .calls.length;

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...compressedHistory], // 6 messages, cursor says 20 （6 件。カーソルは 20 を指す）
      });

      // The new user message must be detected — startOffset was clamped to 0
      // instead of using the stale 20 that exceeds history.length (6).
      // 日本語
      // 新しいユーザーメッセージが検出されなければならない — history.length（6）を超える古い 20 を使わず、startOffset は 0 にクランプされた。
      expect(vi.mocked(runAutoMemoryExtractionByAgent).mock.calls.length).toBe(
        agentCallsBefore + 1,
      );
      expect(result.cursor.processedOffset).toBe(compressedHistory.length);
    });
    // 【補足】#6311: エージェントがツールを一度も呼ばずに完了した場合（メモリを確認・保存したと幻覚的に主張しただけの可能性）、
    // 実際には何も処理していないのでカーソルを進めない（次回再試行させる）。
    it('BUG #6311: should NOT advance cursor when agent makes zero tool calls (hallucination)', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: false,
        systemMessage: undefined,
      });

      const history = [
        {
          role: 'user' as const,
          parts: [{ text: 'Remember that I prefer pnpm over npm.' }],
        },
      ];

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(result.cursor.processedOffset).toBe(0);
    });
    // 【補足】ツールを使ってメモリを確認したうえで保存すべきものが無かった正当な「何もしない」結果では、カーソルを進める。
    it('should advance cursor on legitimate noop (agent checked memory, found nothing new)', async () => {
      vi.mocked(runAutoMemoryExtractionByAgent).mockResolvedValue({
        touchedTopics: [],
        touchedProjectScope: false,
        touchedUserScope: false,
        hasToolActivity: true,
        systemMessage: undefined,
      });

      const history = [{ role: 'user' as const, parts: [{ text: 'hello' }] }];

      const result = await runAutoMemoryExtract({
        projectRoot,
        sessionId: 'session-1',
        config: mockConfig,
        history: [...history],
      });

      expect(result.cursor.processedOffset).toBe(1);
    });
  });
});
