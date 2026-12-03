// @vitest-environment jsdom
// 【補足】このファイルの役割: useWorkspaceArtifactLibrary.ts（ワークスペース内の全セッションの成果物（artifact）を
// daemon から集めて「成果物ライブラリ」画面に一覧表示するためのフック。呼び出し元は
// components/artifacts/WorkspaceArtifactLibraryPage.tsx）のテスト。
// daemon は SSE（Server-Sent Events）ストリームでセッションごとの封筒（envelope）を順に送るか、
// ストリーム非対応時は JSON で一括返却する。テストでは主に次を検証する:
// - 並べ替え関数 flattenAndSortWorkspaceArtifacts() の順序規則
// - ストリームのイベント（start / session / session_error / complete / error）の集計と進捗
// - 大量のイベントをまとめて（バッチで）並べ替えること
// - 切断時の partial（部分結果）扱い、AbortSignal による中断、SSE 接続上限時の JSON フォールバック
// - 追い越された古いスキャンの遅延イベントが新しい結果を上書きしない「世代（generation）」管理
// renderHook は @testing-library/react の「フックだけを描画して result.current で戻り値を読む」ヘルパー。
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  DaemonHttpError,
  type DaemonArtifactLibrarySessionEnvelope,
  type DaemonSessionArtifact,
  type DaemonWorkspaceArtifactLibraryResult,
  type DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';
import {
  flattenAndSortWorkspaceArtifacts,
  useWorkspaceArtifactLibrary,
  WORKSPACE_ARTIFACT_LIBRARY_FEATURE,
  WORKSPACE_ARTIFACT_LIBRARY_STREAM_FEATURE,
  type WorkspaceArtifactLibraryReader,
} from './useWorkspaceArtifactLibrary';

// 【補足】テスト用の成果物を作るヘルパー（overrides で一部の項目だけ上書きできる）。
function makeArtifact(
  id: string,
  overrides: Partial<DaemonSessionArtifact> = {},
): DaemonSessionArtifact {
  return {
    id,
    title: `${id}.md`,
    kind: 'document',
    storage: 'workspace',
    workspacePath: `docs/${id}.md`,
    status: 'available',
    source: 'tool',
    retention: 'restorable',
    clientRetained: false,
    createdAt: '2026-11-21T08:00:00.000Z',
    updatedAt: '2026-11-21T09:00:00.000Z',
    ...overrides,
  };
}

// 【補足】1 セッション分の封筒（envelope: セッション情報 + そのセッションの成果物一覧）を作るヘルパー。
// displayName は指定したときだけプロパティを付ける（`...(cond ? {...} : {})` の書き方）。
function makeEnvelope(
  sessionId: string,
  artifacts: DaemonSessionArtifact[],
  archiveState: 'active' | 'archived' = 'active',
  displayName?: string,
): DaemonArtifactLibrarySessionEnvelope {
  return {
    v: 1,
    sessionId,
    generatedAt: '2026-11-21T10:00:00.000Z',
    limits: { maxArtifacts: 100 },
    session: {
      ...(displayName !== undefined ? { displayName } : {}),
      createdAt: '2026-11-20T00:00:00.000Z',
      archiveState,
      sourceType: 'web',
    },
    artifacts,
  };
}

// 【補足】テスト側から操作できる偽の SSE ストリーム。
// - push(event): イベントをキューに積み、待機中の読み手を起こす
// - close(): 正常終了させる / fail(err): 読み手に例外を投げさせる（通信断の模擬）
// - iterable(): 非同期ジェネレーター（async function*）。キューが空なら Promise で次の push/close を待つ。
//   フック側は `for await (const event of stream)` で 1 件ずつ読む想定。Java の BlockingQueue を
//   非同期イテレーター（AsyncIterable）として包んだものに近い。
function createControlledStream() {
  const queue: DaemonWorkspaceArtifactLibraryStreamEvent[] = [];
  let notify: (() => void) | undefined;
  let closed = false;
  let failure: unknown;

  const push = (event: DaemonWorkspaceArtifactLibraryStreamEvent) => {
    queue.push(event);
    const fn = notify;
    notify = undefined;
    fn?.();
  };
  const close = () => {
    closed = true;
    const fn = notify;
    notify = undefined;
    fn?.();
  };
  const fail = (err: unknown) => {
    failure = err;
    closed = true;
    const fn = notify;
    notify = undefined;
    fn?.();
  };
  async function* iterable(): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent> {
    while (true) {
      while (queue.length > 0) {
        yield queue.shift()!;
      }
      if (failure !== undefined) throw failure;
      if (closed) return;
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }
  return { push, close, fail, iterable };
}

// 【補足】フックのバッチ処理間隔（BATCH_INTERVAL_MS = 50ms）より少し長く実時間で待ち、まとめて反映された
// 状態を act() 内で確定させる。
async function flushBatch(delayMs = 60) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  });
}

describe('flattenAndSortWorkspaceArtifacts', () => {
  // 【補足】並べ替え規則: updatedAt の新しい順。updatedAt が空なら createdAt を使う。同時刻なら
  // (sessionId, artifactId) の昇順で安定させる。成果物が 0 件のセッションは行を作らない。
  // 例: art-fallback は updatedAt='' だが createdAt=11:00 なので先頭、残り 3 件は 10:00 の同時刻なので
  // sess-a → sess-b、同セッション内は art-1 → art-2 の順になる。
  it('sorts newest-first by updatedAt with createdAt fallback and stable (sessionId, artifactId) tiebreak, omitting empty sessions', () => {
    const rows = flattenAndSortWorkspaceArtifacts([
      makeEnvelope('sess-empty', []),
      makeEnvelope('sess-b', [
        makeArtifact('art-2', {
          updatedAt: '2026-11-21T10:00:00.000Z',
        }),
        makeArtifact('art-1', {
          updatedAt: '2026-11-21T10:00:00.000Z',
        }),
      ]),
      makeEnvelope('sess-a', [
        makeArtifact('art-tie', {
          updatedAt: '2026-11-21T10:00:00.000Z',
        }),
        makeArtifact('art-fallback', {
          updatedAt: '',
          createdAt: '2026-11-21T11:00:00.000Z',
        }),
      ]),
    ]);

    expect(rows.map((r) => `${r.sessionId}:${r.artifact.id}`)).toEqual([
      'sess-a:art-fallback',
      'sess-a:art-tie',
      'sess-b:art-1',
      'sess-b:art-2',
    ]);
  });
});

describe('useWorkspaceArtifactLibrary', () => {
  // 【補足】daemon が「ライブラリ」機能と「そのストリーム版」機能の両方を広告している状態。
  const bothFeatures = [
    WORKSPACE_ARTIFACT_LIBRARY_FEATURE,
    WORKSPACE_ARTIFACT_LIBRARY_STREAM_FEATURE,
  ];

  // 【補足】daemon がライブラリ機能を広告していなければ、JSON・ストリームのどちらの API も呼ばないこと。
  it('does not query when workspace_artifact_library capability is absent', async () => {
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(),
    };
    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: ['session_artifacts'],
      }),
    );
    await flushBatch();
    expect(result.current.scanning).toBe(false);
    expect(result.current.complete).toBe(false);
    expect(reader.artifactLibrary).not.toHaveBeenCalled();
    expect(reader.artifactLibraryStream).not.toHaveBeenCalled();
  });

  // 【補足】SSE の基本動作を一通り確認する:
  // 1. start で total=4。成果物 0 件のセッションも「受信済み」として進捗に数える（received=3: 空・アーカイブ済み・エラー）
  // 2. 表示行はアーカイブ済みセッションの 1 件のみ（空セッションは行を作らない）
  // 3. session_error（例: 413 トランスクリプトが大きすぎる）は status/code/message を保ったまま sessionErrors へ渡す
  // 4. complete の集計値（成功 2 + 失敗 1 + スキップ 1 = 4）で最終的な進捗を補正し、complete=true、partial=false
  it('accumulates SSE envelopes in batches, counts zero-artifact sessions toward progress, forwards full session_error records, and reconciles terminal counters on complete', async () => {
    const stream = createControlledStream();
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => stream.iterable()),
    };

    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: bothFeatures,
      }),
    );

    stream.push({ type: 'start', v: 1, total: 4 });
    stream.push({
      type: 'session',
      ...makeEnvelope('sess-empty', []),
    });
    stream.push({
      type: 'session',
      ...makeEnvelope(
        'sess-archived',
        [makeArtifact('art-arch')],
        'archived',
        'Archived audit',
      ),
    });
    stream.push({
      type: 'session_error',
      v: 1,
      sessionId: 'sess-big',
      status: 413,
      code: 'transcript_too_large',
      message: 'Transcript too large',
    });
    await flushBatch();

    expect(result.current.scanning).toBe(true);
    expect(result.current.progress).toEqual({ received: 3, total: 4 });
    expect(result.current.rows).toHaveLength(1);
    expect(result.current.rows[0]?.session.archiveState).toBe('archived');
    expect(result.current.sessionErrors).toEqual([
      {
        sessionId: 'sess-big',
        status: 413,
        code: 'transcript_too_large',
        message: 'Transcript too large',
      },
    ]);

    // One candidate was silently skipped mid-scan (no event emitted);
    // `complete` reconciles terminal progress to 2 + 1 + 1 = 4.
    // （日本語）候補の 1 つはスキャン途中で黙ってスキップされた（イベントは送られない）。
    // `complete` が最終進捗を 2 + 1 + 1 = 4 に補正する。
    stream.push({
      type: 'complete',
      v: 1,
      total: 4,
      succeeded: 2,
      failed: 1,
      skipped: 1,
    });
    stream.close();
    await flushBatch();

    expect(result.current.scanning).toBe(false);
    expect(result.current.complete).toBe(true);
    expect(result.current.partial).toBe(false);
    expect(result.current.progress).toEqual({
      received: 4,
      total: 4,
    });
  });

  // 【補足】性能の確認: 大量のセッションイベントが届いても、1 件ごとに並べ替え（Array.prototype.sort）を
  // 実行せず、まとめて並べ替えること。sort をスパイして呼び出し回数を数える。
  // (1) 20 件が一気に届く場合は 2 回以下、(2) 12 件が 1ms ずつ別のマクロタスク（setTimeout）で届く場合も
  // 50ms の下限間隔でまとめられ 6 回未満になること。
  it('coalesces a burst of arriving session events into a single projection sort across a macrotask checkpoint', async () => {
    const stream = createControlledStream();
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => stream.iterable()),
    };
    const sortSpy = vi.spyOn(Array.prototype, 'sort');

    try {
      const { result } = renderHook(() =>
        useWorkspaceArtifactLibrary({
          workspaceSelector: '/work/a',
          reader,
          features: bothFeatures,
        }),
      );

      stream.push({ type: 'start', v: 1, total: 20 });
      for (let i = 0; i < 20; i += 1) {
        stream.push({
          type: 'session',
          ...makeEnvelope(`sess-${i}`, [
            makeArtifact(`art-${i}`, {
              updatedAt: `2026-11-21T10:${String(i).padStart(2, '0')}:00.000Z`,
            }),
          ]),
        });
      }
      await flushBatch();

      expect(result.current.rows).toHaveLength(20);
      expect(sortSpy.mock.calls.length).toBeLessThanOrEqual(2);

      // Trickle path: 12 events arriving across separate macrotask turns within
      // the 50ms floor coalesce rather than sorting once per event.
      // （日本語）ぽつぽつ届く経路: 50ms の下限間隔の中で、別々のマクロタスクのターンに分かれて届く 12 件の
      // イベントは、1 件ごとに並べ替えるのではなく、まとめて処理される。
      sortSpy.mockClear();
      for (let i = 20; i < 32; i += 1) {
        stream.push({
          type: 'session',
          ...makeEnvelope(`sess-${i}`, [
            makeArtifact(`art-${i}`, {
              updatedAt: `2026-11-21T11:${String(i).padStart(2, '0')}:00.000Z`,
            }),
          ]),
        });
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await flushBatch();
      expect(result.current.rows).toHaveLength(32);
      expect(sortSpy.mock.calls.length).toBeLessThan(6);
    } finally {
      sortSpy.mockRestore();
    }
  });

  // 【補足】(1) complete を受け取る前にストリームが閉じたら、受け取った行は残したまま partial=true（部分結果）。
  // (2) refresh() 後のストリームが終端の error フレーム（例: 503 ランタイム停止）を送った場合も partial=true とし、
  // そのエラー内容を requestError として公開すること。
  it('marks the result partial when the stream disconnects without complete or emits a terminal error frame', async () => {
    const stream = createControlledStream();
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => stream.iterable()),
    };

    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: bothFeatures,
      }),
    );

    stream.push({ type: 'start', v: 1, total: 3 });
    stream.push({
      type: 'session',
      ...makeEnvelope('sess-1', [makeArtifact('art-1')]),
    });
    stream.close();
    await flushBatch();

    expect(result.current.scanning).toBe(false);
    expect(result.current.complete).toBe(false);
    expect(result.current.partial).toBe(true);
    expect(result.current.rows).toHaveLength(1);

    // Refresh into a stream that emits a terminal `error` frame
    // （日本語）再取得すると、終端の `error` フレームを送るストリームになる
    const streamErr = createControlledStream();
    vi.mocked(reader.artifactLibraryStream).mockReturnValueOnce(
      streamErr.iterable(),
    );
    act(() => {
      result.current.refresh();
    });
    streamErr.push({ type: 'start', v: 1, total: 2 });
    streamErr.push({
      type: 'error',
      v: 1,
      status: 503,
      code: 'workspace_runtime_unavailable',
      message: 'Runtime down',
    });
    streamErr.close();
    await flushBatch();

    expect(result.current.complete).toBe(false);
    expect(result.current.partial).toBe(true);
    expect(result.current.requestError).toEqual({
      status: 503,
      code: 'workspace_runtime_unavailable',
      message: 'Runtime down',
    });
  });

  // 【補足】complete を受け取った後に通信エラーが起きても、結果は完了済みのまま（complete=true、partial=false、
  // requestError なし）とすること。complete は一度立ったら戻らない（sticky）。
  it('keeps complete sticky when a transport error occurs after the complete frame', async () => {
    const stream = createControlledStream();
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => stream.iterable()),
    };

    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: bothFeatures,
      }),
    );

    stream.push({ type: 'start', v: 1, total: 1 });
    stream.push({
      type: 'session',
      ...makeEnvelope('sess-1', [makeArtifact('art-1')]),
    });
    stream.push({
      type: 'complete',
      v: 1,
      total: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    stream.fail(new TypeError('terminated after complete'));
    await flushBatch();

    expect(result.current.scanning).toBe(false);
    expect(result.current.complete).toBe(true);
    expect(result.current.partial).toBe(false);
    expect(result.current.requestError).toBeUndefined();
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual(['art-1']);
  });

  // 【補足】(1) スキャン途中の通信失敗（HTTP 500）では、受け取った行を残して partial=true、requestError を設定する。
  // (2) 中断シグナル（AbortSignal）: refresh・ワークスペース変更・アンマウントのそれぞれで、直前のスキャンに
  // 渡した signal が abort されること。古い通信を確実に止めて、無駄な負荷と結果の混入を防ぐため。
  it('preserves delivered rows on mid-scan transport rejection and aborts options.signal on refresh, workspace change, and unmount', async () => {
    const stream1 = createControlledStream();
    const stream2 = createControlledStream();
    const stream3 = createControlledStream();
    const capturedSignals: Array<AbortSignal | undefined> = [];
    let call = 0;
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn((_ws, opts) => {
        capturedSignals.push(opts?.signal);
        call += 1;
        if (call === 1) return stream1.iterable();
        if (call === 2) return stream2.iterable();
        return stream3.iterable();
      }),
    };

    const { result, rerender, unmount } = renderHook(
      ({ ws }: { ws: string }) =>
        useWorkspaceArtifactLibrary({
          workspaceSelector: ws,
          reader,
          features: bothFeatures,
        }),
      { initialProps: { ws: '/work/a' } },
    );

    stream1.push({ type: 'start', v: 1, total: 3 });
    stream1.push({
      type: 'session',
      ...makeEnvelope('sess-1', [makeArtifact('art-1')]),
    });
    stream1.push({
      type: 'session',
      ...makeEnvelope('sess-2', [makeArtifact('art-2')]),
    });
    stream1.fail(
      new DaemonHttpError(
        500,
        { code: 'internal_error', message: 'Stream dropped' },
        'HTTP 500',
      ),
    );
    await flushBatch();

    expect(result.current.scanning).toBe(false);
    expect(result.current.complete).toBe(false);
    expect(result.current.partial).toBe(true);
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual([
      'art-1',
      'art-2',
    ]);
    expect(result.current.requestError?.status).toBe(500);
    expect(capturedSignals[0]?.aborted).toBe(false);

    // Refresh aborts signal 0
    // （日本語）再取得で signal 0 が中断される
    act(() => {
      result.current.refresh();
    });
    expect(capturedSignals[0]?.aborted).toBe(true);
    expect(capturedSignals[1]?.aborted).toBe(false);

    // Workspace change aborts signal 1
    // （日本語）ワークスペースの変更で signal 1 が中断される
    rerender({ ws: '/work/b' });
    expect(capturedSignals[1]?.aborted).toBe(true);
    expect(capturedSignals[2]?.aborted).toBe(false);

    // Unmount aborts signal 2
    // （日本語）アンマウントで signal 2 が中断される
    unmount();
    expect(capturedSignals[2]?.aborted).toBe(true);
  });

  // 【補足】SSE 接続数の上限超過（503 sse_connection_limit_exceeded、Retry-After 相当の '5' 付き）でストリームが
  // 拒否されたら、同じ世代（generation=1 のまま）で JSON API にフォールバックし、その結果で完了すること。
  // ここでは next() が即 reject する AsyncIterable を手書きして、最初の読み取りで失敗する状況を作っている。
  it('falls back to JSON within the same generation on 503 sse_connection_limit_exceeded', async () => {
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibraryStream: vi.fn(
        (): AsyncIterable<DaemonWorkspaceArtifactLibraryStreamEvent> => ({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.reject(
                new DaemonHttpError(
                  503,
                  {
                    code: 'sse_connection_limit_exceeded',
                    error: 'Limit exceeded',
                  },
                  'HTTP 503',
                  '5',
                ),
              ),
          }),
        }),
      ),
      artifactLibrary: vi.fn().mockResolvedValue({
        v: 1,
        sessions: [makeEnvelope('sess-json', [makeArtifact('art-json')])],
        errors: [],
      }),
    };

    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: bothFeatures,
      }),
    );
    await flushBatch();

    expect(reader.artifactLibraryStream).toHaveBeenCalledTimes(1);
    expect(reader.artifactLibrary).toHaveBeenCalledTimes(1);
    expect(result.current.complete).toBe(true);
    expect(result.current.partial).toBe(false);
    expect(result.current.owner?.generation).toBe(1);
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual(['art-json']);
  });

  // 【補足】競合の再現（negative = 起きてはいけないことの確認）: 同じワークスペースでスキャン A の途中に
  // refresh してスキャン B が完了した後、通信層が中断を無視して A の遅延イベント（session と complete）を届けても、
  // 表示・進捗・世代はすべて B のものだけであること（generation=2）。
  it('interleaving witness (negative): same-workspace overlapping refresh ignores delayed session(A) and complete(A) even when delivered after abort', async () => {
    const streamA = createControlledStream();
    const streamB = createControlledStream();
    let call = 0;
    // Transport ignores abort and keeps delivering queued events from A after B settles.
    // （日本語）通信層は中断を無視し、B が確定した後も A のキューに積まれたイベントを届け続ける。
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => {
        call += 1;
        return call === 1 ? streamA.iterable() : streamB.iterable();
      }),
    };

    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: bothFeatures,
      }),
    );

    // Scan A emits an older envelope for session S
    // （日本語）スキャン A がセッション S の古い封筒を送る
    streamA.push({ type: 'start', v: 1, total: 2 });
    streamA.push({
      type: 'session',
      ...makeEnvelope('sess-s', [
        makeArtifact('art-old-from-a', {
          updatedAt: '2026-11-21T08:00:00.000Z',
        }),
      ]),
    });
    await flushBatch();
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual([
      'art-old-from-a',
    ]);

    // User triggers refresh -> Scan B starts
    // （日本語）ユーザーが再取得を実行 → スキャン B が始まる
    act(() => {
      result.current.refresh();
    });
    streamB.push({ type: 'start', v: 1, total: 1 });
    streamB.push({
      type: 'session',
      ...makeEnvelope('sess-s', [
        makeArtifact('art-new-from-b', {
          updatedAt: '2026-11-21T11:00:00.000Z',
        }),
      ]),
    });
    streamB.push({
      type: 'complete',
      v: 1,
      total: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    streamB.close();
    await flushBatch();

    expect(result.current.complete).toBe(true);
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual([
      'art-new-from-b',
    ]);

    // Delayed events from superseded scan A arrive after B completed
    // （日本語）追い越されたスキャン A の遅延イベントが、B の完了後に届く
    streamA.push({
      type: 'session',
      ...makeEnvelope('sess-s', [makeArtifact('art-stale-late-a')]),
    });
    streamA.push({
      type: 'complete',
      v: 1,
      total: 2,
      succeeded: 2,
      failed: 0,
      skipped: 0,
    });
    streamA.close();
    await flushBatch();

    // Final view, progress, and generation must reflect only B
    // （日本語）最終的な表示・進捗・世代は B だけを反映していなければならない
    expect(result.current.owner?.generation).toBe(2);
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual([
      'art-new-from-b',
    ]);
    expect(result.current.progress.total).toBe(1);
  });

  // 【補足】ワークスペースを A → B → A と往復した場合、最初の A（A1）のスキャンは、ワークスペースのキーが
  // 現在と同じ '/work/a' でも「世代」が古いので無視されること（ゾンビ結果の復活防止）。現在の A2 の結果だけが
  // 採用され、owner は { workspaceKey: '/work/a', generation: 3 } になる。
  it('interleaving witness (negative): A -> B -> A workspace round-trip does not revive old A scan on workspace-key equality', async () => {
    const streamA1 = createControlledStream();
    const streamB = createControlledStream();
    const streamA2 = createControlledStream();
    let call = 0;
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => {
        call += 1;
        if (call === 1) return streamA1.iterable();
        if (call === 2) return streamB.iterable();
        return streamA2.iterable();
      }),
    };

    const { result, rerender } = renderHook(
      ({ ws }: { ws: string }) =>
        useWorkspaceArtifactLibrary({
          workspaceSelector: ws,
          reader,
          features: bothFeatures,
        }),
      { initialProps: { ws: '/work/a' } },
    );

    // Switch A -> B -> A before A1 settles
    // （日本語）A1 が確定する前に A → B → A と切り替える
    rerender({ ws: '/work/b' });
    rerender({ ws: '/work/a' });

    // Now old A1 emits an envelope and complete (workspaceKey '/work/a' matches current!)
    // （日本語）ここで古い A1 が封筒と complete を送る（workspaceKey '/work/a' は現在のものと一致してしまう！）
    streamA1.push({
      type: 'session',
      ...makeEnvelope('sess-zombie-a1', [makeArtifact('art-zombie-a1')]),
    });
    streamA1.push({
      type: 'complete',
      v: 1,
      total: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    streamA1.close();
    await flushBatch();

    expect(result.current.rows).toHaveLength(0);
    expect(result.current.complete).toBe(false);

    // Current A2 settles
    // （日本語）現在の A2 が確定する
    streamA2.push({
      type: 'session',
      ...makeEnvelope('sess-a2', [makeArtifact('art-a2')]),
    });
    streamA2.push({
      type: 'complete',
      v: 1,
      total: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    streamA2.close();
    await flushBatch();

    expect(result.current.owner).toEqual({
      workspaceKey: '/work/a',
      generation: 3,
    });
    expect(result.current.complete).toBe(true);
    expect(result.current.rows.map((r) => r.artifact.id)).toEqual(['art-a2']);
  });

  // 【補足】終了処理（terminal commit）の所有権の確認: 追い越された古いスキャンが「何もイベントを送らずに閉じる」
  // だけでも、その終了処理で B の結果（完了状態・進捗）を上書きしないこと。
  // 後半は JSON 経路版: ストリーム機能なしで、遅れて解決した古い JSON 応答が新しい結果を上書きしないこと。
  it('terminal-commit ownership witness: a superseded stream or JSON scan closing with no further events after B settles does not overwrite B', async () => {
    const streamA = createControlledStream();
    const streamB = createControlledStream();
    let call = 0;
    const reader: WorkspaceArtifactLibraryReader = {
      artifactLibrary: vi.fn(),
      artifactLibraryStream: vi.fn(() => {
        call += 1;
        return call === 1 ? streamA.iterable() : streamB.iterable();
      }),
    };

    const { result } = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader,
        features: bothFeatures,
      }),
    );

    streamA.push({ type: 'start', v: 1, total: 5 });
    await flushBatch();
    act(() => {
      result.current.refresh();
    });
    streamB.push({ type: 'start', v: 1, total: 1 });
    streamB.push({
      type: 'session',
      ...makeEnvelope('sess-b', [makeArtifact('art-b')]),
    });
    streamB.push({
      type: 'complete',
      v: 1,
      total: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    streamB.close();
    await flushBatch();

    // Superseded stream A closes cleanly with no further queued events
    // （日本語）追い越されたストリーム A が、キューに残りのイベントが無いまま正常に閉じる
    streamA.close();
    await flushBatch();

    expect(result.current.rows.map((r) => r.artifact.id)).toEqual(['art-b']);
    expect(result.current.complete).toBe(true);
    expect(result.current.partial).toBe(false);
    expect(result.current.progress.total).toBe(1);

    // JSON arm: stale promise resolves after the refreshed scan completed
    // （日本語）JSON 経路: 再取得したスキャンが完了した後で、古い Promise が解決する
    let resolveStale!: (val: DaemonWorkspaceArtifactLibraryResult) => void;
    let jsonCall = 0;
    const jsonReader: WorkspaceArtifactLibraryReader = {
      artifactLibraryStream: vi.fn(),
      artifactLibrary: vi.fn(() => {
        jsonCall += 1;
        if (jsonCall === 1) {
          return new Promise<DaemonWorkspaceArtifactLibraryResult>(
            (resolve) => {
              resolveStale = resolve;
            },
          );
        }
        return Promise.resolve({
          v: 1 as const,
          sessions: [makeEnvelope('sess-b-json', [makeArtifact('art-b-json')])],
          errors: [],
        });
      }),
    };

    const jsonHook = renderHook(() =>
      useWorkspaceArtifactLibrary({
        workspaceSelector: '/work/a',
        reader: jsonReader,
        features: [WORKSPACE_ARTIFACT_LIBRARY_FEATURE],
      }),
    );
    act(() => {
      jsonHook.result.current.refresh();
    });
    await flushBatch();
    expect(jsonHook.result.current.rows.map((r) => r.artifact.id)).toEqual([
      'art-b-json',
    ]);

    resolveStale({
      v: 1,
      sessions: [makeEnvelope('sess-a-json', [makeArtifact('art-a-json')])],
      errors: [],
    });
    await flushBatch();
    expect(jsonHook.result.current.rows.map((r) => r.artifact.id)).toEqual([
      'art-b-json',
    ]);
  });
});
