// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonTranscriptBlock,
  SessionAgentEventFrame,
  SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import type { DaemonAvailability } from '../../daemon/availability.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import type { AgentStreamState } from './agent-events';
import type { SessionAgentsApi } from './session-agents-api';
import {
  applyRunFrame,
  isSettledRunFrame,
  pruneRunFrames,
  settledAgentRunKey,
  useSessionAgentRuns,
} from './use-session-agent-runs';

// 【補足】このファイルの役割: ./use-session-agent-runs.ts のテスト。
// 1. 前半「run frame bookkeeping」: 純粋関数 applyRunFrame / isSettledRunFrame / pruneRunFrames /
//    settledAgentRunKey が「古いフレームで上書きしない」「終了した実行を復活させない」
//    「確定（settled）した実行は確定のまま」という規則を守るかを、React なしで直接検証する。
// 2. 後半「useSessionAgentRuns」: フックを実際に React でマウントし、スナップショット取得（listRuns）、
//    SSE ストリーム（subscribe）、ポーリング、再試行（retryRun）、デーモン可用性（availability）との
//    連携を、偽の SessionAgentsApi で検証する。
// 実際の利用側は client/App.tsx（実行カードの表示と「全停止」ボタンの判定）。
// 先頭の `// @vitest-environment jsdom` は vitest にブラウザ相当の DOM（jsdom）環境を使わせる指定。

// 【補足】React 18+ に「テスト環境なので act() で状態更新を包む」ことを知らせるグローバルフラグ。
// これが無いと act() を使っても「not configured to support act」という警告が出る。
// `globalThis as {...}` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テスト用の実行フレーム（SessionAgentRunFrame）を作るファクトリ。既定は「s1 セッションで実行中、
// activityAt=100」。`over` で必要なフィールドだけ上書きする（Partial<T> は全フィールドを省略可能にした型）。
// 末尾の `...over` はスプレッド構文で、後に書いたものが前の値を上書きする。
const frame = (
  runId: string,
  over: Partial<SessionAgentRunFrame> = {},
): SessionAgentRunFrame => ({
  type: 'run',
  sessionId: 's1',
  runId,
  author: { agentId: `a-${runId}`, name: `agent-${runId}` },
  status: 'running',
  activityAt: 100,
  ...over,
});

// 【補足】純粋関数（Map を受け取り新しい Map を返す）のテスト群。React を使わないので act() は不要。
describe('run frame bookkeeping', () => {
  // 【補足】applyRunFrame の基本規則を順に確認する:
  // 1. activityAt=200 の後に activityAt=100 の古いフレームが来ても無視される（outputText 'old' は入らない）。
  // 2. 終了フレーム（completed, recorded:false）は採用されるが、order（到着順）は最初の 0 のまま。
  // 3. 終了後に running のフレームが来ても無視され、Map の参照自体が同じまま（toBe で同一性を確認）。
  //    参照が同じ＝React の状態更新が起きない、という性質まで保証している。
  it('keeps the newest frame and never revives a finished run', () => {
    let map = applyRunFrame(new Map(), frame('r1', { activityAt: 200 }), 0);
    map = applyRunFrame(
      map,
      frame('r1', { activityAt: 100, outputText: 'old' }),
      1,
    );
    expect(map.get('r1')?.frame.outputText).toBeUndefined();
    map = applyRunFrame(
      map,
      frame('r1', { status: 'completed', activityAt: 300, recorded: false }),
      2,
    );
    expect(map.get('r1')?.frame.status).toBe('completed');
    expect(map.get('r1')?.order).toBe(0);
    const replayed = applyRunFrame(
      map,
      frame('r1', { status: 'running', activityAt: 400 }),
      3,
    );
    expect(replayed).toBe(map);
  });

  // 【補足】isSettledRunFrame が `recorded` フィールドの契約どおりに判定するかを確認する。
  // 「終了状態 かつ recorded !== false」なら確定（カードを消す）。recorded:false は記録待ちなので残す。
  it('reads the record state of a terminal frame as the contract says', () => {
    // Pending record, or retryable: the card stays.
    // 記録待ち、または再試行可能: カードは残る。
    expect(
      isSettledRunFrame(frame('r', { status: 'completed', recorded: false })),
    ).toBe(false);
    expect(
      isSettledRunFrame(
        frame('r', { status: 'failed', recorded: false, retryable: true }),
      ),
    ).toBe(false);
    // Recorded, or no record coming (dismissed, retried, cancelled queued).
    // 記録済み、または記録が今後書かれない（却下・再試行済み・キュー待ち中に取り消し）: 確定。
    expect(
      isSettledRunFrame(frame('r', { status: 'completed', recorded: true })),
    ).toBe(true);
    expect(isSettledRunFrame(frame('r', { status: 'cancelled' }))).toBe(true);
    expect(
      isSettledRunFrame(
        frame('r', { status: 'failed', retriedAsRunId: 'r-2' }),
      ),
    ).toBe(true);
    // Live runs carry no record state.
    // 実行中の run は記録状態を持たない（＝確定ではない）。
    expect(isSettledRunFrame(frame('r', { status: 'running' }))).toBe(false);
  });

  // 【補足】一度確定した実行に、記録が届く前に取得された古いスナップショット（recorded:false）が
  // 遅れて届いても、カードが復活しないことを確認する。確定時に outputText が捨てられる（軽量化）ことも確認。
  it('keeps a settled run settled against a stale snapshot', () => {
    const map = applyRunFrame(
      new Map(),
      frame('r1', {
        status: 'completed',
        outputText: 'done',
        recorded: true,
        activityAt: 300,
      }),
      0,
    );
    // Slimmed: the output now renders from the transcript record.
    // 軽量化済み: 出力は今後トランスクリプトの記録側から表示される。
    expect(map.get('r1')).toMatchObject({ settled: true });
    expect(map.get('r1')?.frame.outputText).toBeUndefined();
    // A snapshot polled before the record landed, delivered late.
    // 記録が届く前にポーリングしたスナップショットが、遅れて届いた状況。
    const stale = applyRunFrame(
      map,
      frame('r1', { status: 'completed', recorded: false, activityAt: 300 }),
      1,
    );
    expect(stale).toBe(map);
  });

  // 【補足】pruneRunFrames の検証。時間経過では消さず（タイムアウトの概念が無い）、
  // トランスクリプトに agent_message が現れた runId（settledRunIds）だけを確定させる。
  // 対象外の r1 はオブジェクト参照ごとそのまま、2 回目の呼び出しでは変更が無いので Map 参照も同じになる。
  it('keeps a pending record however long it takes, and settles it from the transcript', () => {
    let map = applyRunFrame(new Map(), frame('r1'), 0);
    map = applyRunFrame(
      map,
      frame('r2', { status: 'failed', outputText: 'partial', recorded: false }),
      1,
    );
    // No clock: a run whose record is pending stays as it is.
    // 時計は使わない: 記録待ちの実行はそのまま残る。
    expect(pruneRunFrames(map, new Set())).toBe(map);
    const pruned = pruneRunFrames(map, new Set(['r2']));
    expect(pruned.get('r2')).toMatchObject({ settled: true });
    expect(pruned.get('r2')?.frame.outputText).toBeUndefined();
    expect(pruned.get('r1')).toBe(map.get('r1'));
    expect(pruneRunFrames(pruned, new Set(['r2']))).toBe(pruned);
  });

  // 【補足】settledAgentRunKey がトランスクリプトのブロックから「assistant かつ agent_message 種別」の
  // runId だけを拾うことを確認する。user ブロックの agent_mention（@メンション）や meta の無い通常の
  // 返信は無視され、結果はソート済み（run-a, run-b）で改行連結される。
  // `as unknown as DaemonTranscriptBlock[]` はテスト用に型チェックを迂回する二段キャスト。
  it('reads settled run ids from agent_message blocks only', () => {
    const blocks = [
      {
        id: 'b1',
        kind: 'assistant',
        text: 'done',
        meta: {
          qwenAgentMessage: {
            kind: 'agent_message',
            runId: 'run-b',
            author: { agentId: 'a', name: 'a' },
          },
        },
      },
      {
        id: 'b2',
        kind: 'user',
        text: '@a',
        meta: { qwenAgentMessage: { kind: 'agent_mention', runId: 'x' } },
      },
      {
        id: 'b3',
        kind: 'assistant',
        text: 'plain',
      },
      {
        id: 'b4',
        kind: 'assistant',
        text: 'done',
        meta: { qwenAgentMessage: { kind: 'agent_message', runId: 'run-a' } },
      },
    ] as unknown as DaemonTranscriptBlock[];
    expect(settledAgentRunKey(blocks)).toBe('run-a\nrun-b');
  });
});

// 【補足】フック本体のテスト群。React Testing Library を使わず、createRoot で直接マウントし、
// Probe コンポーネント経由でフックの最新の戻り値を `latest` に保存して検証する。
describe('useSessionAgentRuns', () => {
  // 【補足】ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript の組み込み型。
  let latest: ReturnType<typeof useSessionAgentRuns>;
  const mounted: Array<{ root: ReturnType<typeof createRoot> }> = [];

  // 【補足】各テスト後にマウントした React ルートをすべてアンマウントする。
  // アンマウントでフックのクリーンアップ（購読解除・タイマー停止）が走り、次のテストへ漏れない。
  afterEach(() => {
    for (const { root } of mounted) act(() => root.unmount());
    mounted.length = 0;
  });

  // 【補足】偽の SessionAgentsApi を作るヘルパー。
  // - listRuns: 渡された snapshot を返す（初回取得・ポーリングの回数を検証できる vi.fn）。
  // - subscribe: フックが渡すコールバック（onEvent / onState）を捕まえておき、テストから
  //   emit()（SSE イベントの到着を再現）と setState()（ストリームの open/closed 切替を再現）で呼べるようにする。
  //   いずれも act() で包み、React の状態更新を同期的に反映させる。
  // - unsubscribe: クリーンアップで呼ばれたかを検証するためのモック。
  function fakeApi(snapshot: SessionAgentRunFrame[]) {
    let emit: ((event: SessionAgentEventFrame) => void) | undefined;
    let state: ((state: AgentStreamState) => void) | undefined;
    const unsubscribe = vi.fn();
    const api: SessionAgentsApi = {
      listRuns: vi.fn().mockResolvedValue({ frames: snapshot }),
      mention: vi.fn(),
      cancelRun: vi.fn(),
      retryRun: vi.fn().mockResolvedValue({}),
      stopAll: vi.fn(),
      respondToPermission: vi.fn(),
      subscribe: vi.fn((_sessionId, onEvent, onState) => {
        emit = onEvent;
        state = onState;
        return unsubscribe;
      }),
    };
    return {
      api,
      unsubscribe,
      emit: (event: SessionAgentEventFrame) => act(() => emit?.(event)),
      setState: (next: AgentStreamState) => act(() => state?.(next)),
    };
  }

  // 【補足】フックを呼ぶだけで何も描画しない検査用コンポーネント。毎回のレンダーで最新の戻り値を latest に保存する。
  // Parameters<typeof f>[0] は「関数 f の第 1 引数の型」。
  function Probe(props: Parameters<typeof useSessionAgentRuns>[0]) {
    latest = useSessionAgentRuns(props);
    return null;
  }

  // 【補足】Probe を DaemonAvailabilityContext で包んでマウントし、props を差し替えて再描画する関数を返す。
  // availability を省略すると Context 値は undefined（＝可用性チェック無し、常に取得可能として動く）。
  function mount(
    props: Parameters<typeof useSessionAgentRuns>[0],
    availability?: DaemonAvailability,
  ) {
    const root = createRoot(document.createElement('div'));
    mounted.push({ root });
    const render = (next: Parameters<typeof useSessionAgentRuns>[0]) =>
      act(() =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <Probe {...next} />
          </DaemonAvailabilityContext.Provider>,
        ),
      );
    render(props);
    return render;
  }

  // 【補足】一連の正常系: 初回スナップショット（queued）を表示 → ストリームで running → completed（recorded:false）
  // になっても出力 'ok' は表示されたまま（anyLive は false に）→ settledRunIds に r1 が入ると消える。
  // `await Promise.resolve()` を act で包むのは、listRuns の Promise 解決（マイクロタスク）を消化させるため。
  it('shows the snapshot, follows the stream, and hides a run once its reply is recorded', async () => {
    const stream = fakeApi([
      frame('r1', { status: 'queued', queuePosition: 1 }),
    ]);
    const rerender = mount({
      api: stream.api,
      sessionId: 's1',
      settledRunIds: new Set(),
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(latest.runs.map((run) => run.status)).toEqual(['queued']);
    expect(latest.anyLive).toBe(true);

    stream.emit(frame('r1', { status: 'running', activityAt: 200 }));
    stream.emit(
      frame('r1', {
        status: 'completed',
        activityAt: 300,
        outputText: 'ok',
        recorded: false,
      }),
    );
    // Finished, but its record may be deferred behind a main-model turn: the
    // output stays on screen.
    //
    // 日本語
    // 終了したが、記録はメインモデルの応答ターンの後ろに回される場合がある: 出力は画面に残る。
    expect(latest.runs.map((run) => run.outputText)).toEqual(['ok']);
    expect(latest.anyLive).toBe(false);

    rerender({
      api: stream.api,
      sessionId: 's1',
      settledRunIds: new Set(['r1']),
    });
    expect(latest.runs).toEqual([]);
  });

  // 【補足】トランスクリプト（settledRunIds）より先に、フレーム自身が recorded:true を伝えた場合でも
  // カードを消すこと、その後に古い recorded:false が来ても復活しないことを確認する。
  it('drops a finished run when its frame says recorded, before the transcript has it', async () => {
    const stream = fakeApi([]);
    mount({ api: stream.api, sessionId: 's1', settledRunIds: new Set() });
    const done = {
      status: 'completed' as const,
      activityAt: 300,
      outputText: 'ok',
    };
    stream.emit(frame('r1', { ...done, recorded: false }));
    expect(latest.runs).toHaveLength(1);
    stream.emit(frame('r1', { ...done, recorded: true, recordId: 'rec-1' }));
    expect(latest.runs).toEqual([]);
    // A late snapshot from before the record landed does not bring it back.
    // 記録が届く前の古いスナップショットが遅れて来ても、カードは戻らない。
    stream.emit(frame('r1', { ...done, recorded: false }));
    expect(latest.runs).toEqual([]);
  });

  // 【補足】recorded フィールドが無い終了フレーム（ここでは cancelled）は「記録が書かれない」ので即座に消える。
  it('drops a run that will write no record (dismissed, retried, cancelled)', async () => {
    const stream = fakeApi([]);
    mount({ api: stream.api, sessionId: 's1', settledRunIds: new Set() });
    stream.emit(frame('r1', { status: 'queued' }));
    stream.emit(frame('r1', { status: 'cancelled', activityAt: 200 }));
    expect(latest.runs).toEqual([]);
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で 1 時間進めても記録待ちのカードが消えないことを確認する。
  // 「一定時間で自動的に消す」ような実装を入れると、記録が遅れたときに出力が見えなくなるため、それを防ぐ回帰テスト。
  // try/finally で必ず実タイマーへ戻し、他のテストに影響させない。
  it('keeps a pending record past any timer', async () => {
    vi.useFakeTimers();
    try {
      const stream = fakeApi([]);
      mount({ api: stream.api, sessionId: 's1', settledRunIds: new Set() });
      stream.setState('open');
      stream.emit(
        frame('r1', { status: 'completed', activityAt: 300, recorded: false }),
      );
      await act(async () => {
        vi.advanceTimersByTime(60 * 60_000);
      });
      expect(latest.runs.map((run) => run.runId)).toEqual(['r1']);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再試行の流れ: デーモン再起動で失敗した（retryable:true）r1 を retry() すると、
  // 1. api.retryRun('s1','r1') が呼ばれ、2. r1 のカードは即座に消え、3. 古いスナップショットが来ても復活せず、
  // 4. デーモンから届く新しい実行 r2 のカードが表示される（r1 の最終フレームは retriedAsRunId:'r2'）。
  it('retries a retryable run through the route and lets the new run take over', async () => {
    const stream = fakeApi([]);
    mount({ api: stream.api, sessionId: 's1', settledRunIds: new Set() });
    const restarted = frame('r1', {
      status: 'failed',
      activityAt: 300,
      error: 'daemon restarted',
      recorded: false,
      retryable: true,
    });
    stream.emit(restarted);
    expect(latest.runs.map((run) => run.runId)).toEqual(['r1']);

    await act(async () => {
      await latest.retry('r1');
    });
    expect(stream.api.retryRun).toHaveBeenCalledWith('s1', 'r1');
    expect(latest.runs).toEqual([]);
    // A snapshot polled before the retry does not bring the old card back.
    // 再試行より前にポーリングしたスナップショットが来ても、古いカードは戻らない。
    stream.emit(restarted);
    expect(latest.runs).toEqual([]);
    // The daemon's frames: the new run, and the old one's final frame.
    // デーモンが送るフレーム: 新しい実行と、古い実行の最終フレーム。
    stream.emit(frame('r2', { status: 'queued', activityAt: 400 }));
    stream.emit(
      frame('r1', { status: 'failed', activityAt: 400, retriedAsRunId: 'r2' }),
    );
    expect(latest.runs.map((run) => run.runId)).toEqual(['r2']);
  });

  // 【補足】デーモンが再試行を拒否した（retryRun が reject）場合、retry() はそのエラーを呼び出し元へ伝え、
  // カードは消さずに残す（ユーザーが失敗を確認できるように）。
  it('keeps the run when the retry is refused', async () => {
    const stream = fakeApi([]);
    vi.mocked(stream.api.retryRun).mockRejectedValue(new Error('gone'));
    mount({ api: stream.api, sessionId: 's1', settledRunIds: new Set() });
    stream.emit(
      frame('r1', { status: 'failed', recorded: false, retryable: true }),
    );
    await act(async () => {
      await expect(latest.retry('r1')).rejects.toThrow('gone');
    });
    expect(latest.runs.map((run) => run.runId)).toEqual(['r1']);
  });

  // 【補足】別セッション（s2）のフレームは無視されること、セッションを s1→s2 に切り替えると
  // 旧購読が解除され（unsubscribe）、s1 の実行カードが消えることを確認する。
  it('ignores frames of another session and resets on a session switch', async () => {
    const stream = fakeApi([]);
    const rerender = mount({
      api: stream.api,
      sessionId: 's1',
      settledRunIds: new Set(),
    });
    stream.emit(frame('other', { sessionId: 's2' }));
    expect(latest.runs).toEqual([]);
    stream.emit(frame('r1'));
    expect(latest.runs).toHaveLength(1);

    rerender({ api: stream.api, sessionId: 's2', settledRunIds: new Set() });
    expect(stream.unsubscribe).toHaveBeenCalled();
    expect(latest.runs).toEqual([]);
  });

  // 【補足】フォールバックのポーリング: ストリームが closed の間は 5 秒（POLL_MS）ごとに listRuns を呼び、
  // open になったら 20 秒進めても呼ばない。取得回数（初回 1 → ポーリング後 2 → 据え置き 2）で確認する。
  it('polls the snapshot while the stream is down', async () => {
    vi.useFakeTimers();
    try {
      const stream = fakeApi([]);
      mount({ api: stream.api, sessionId: 's1', settledRunIds: new Set() });
      expect(stream.api.listRuns).toHaveBeenCalledTimes(1);
      stream.setState('closed');
      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(stream.api.listRuns).toHaveBeenCalledTimes(2);
      stream.setState('open');
      await act(async () => {
        vi.advanceTimersByTime(20_000);
      });
      expect(stream.api.listRuns).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】デーモン可用性（DaemonAvailability）との連携を検証する。offlineDaemon() は
  // ヘルスチェック先の偽サーバー（server.healthy で健康状態を切替）と availability コントローラーを返すフィクスチャ。
  // 手順:
  // 1. DaemonAvailability の初期状態は 'available' なので、マウント時に listRuns が 1 回呼ばれ r1 が表示される。
  // 2. 健康な状態でチェックを 2 回: 'available' のまま変化しないので、フックは再取得しない（1 回のまま）。
  // 3. オフラインにしてチェック → 'unavailable' になりポーリング停止。60 秒進めても listRuns は呼ばれず、
  //    r1 も消えない（オフラインでもカードを捨てない）。
  // 4. 回復 → 即座にスナップショット再取得（2 回目）し r2 が追加される。SSE の再購読はしない（subscribe は 1 回）。
  // 5. 可用性が変わらないチェックでは何もしない（2 回のまま）。
  it('pauses fallback polling, keeps run frames, and refreshes after recovery', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon();
    try {
      const stream = fakeApi([frame('r1')]);
      mount(
        { api: stream.api, sessionId: 's1', settledRunIds: new Set() },
        availability,
      );
      stream.setState('closed');
      await act(async () => {
        await Promise.resolve();
      });
      expect(latest.runs.map((run) => run.runId)).toEqual(['r1']);
      server.healthy = true;
      await act(async () => {
        await availability.check(true);
        await availability.check(true);
      });
      expect(stream.api.listRuns).toHaveBeenCalledTimes(1);
      server.healthy = false;
      await act(async () => {
        await availability.check(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(stream.api.listRuns).toHaveBeenCalledTimes(1);
      expect(latest.runs.map((run) => run.runId)).toEqual(['r1']);
      server.healthy = true;
      vi.mocked(stream.api.listRuns).mockResolvedValue({
        frames: [frame('r2')],
      });
      await act(async () => {
        await availability.check(true);
      });
      expect(stream.api.listRuns).toHaveBeenCalledTimes(2);
      expect(latest.runs.map((run) => run.runId)).toEqual(['r1', 'r2']);
      expect(stream.api.subscribe).toHaveBeenCalledTimes(1);
      await act(async () => availability.check(true));
      expect(stream.api.listRuns).toHaveBeenCalledTimes(2);
    } finally {
      act(() => availability.dispose());
      vi.useRealTimers();
    }
  });

  // 【補足】api または sessionId が未定義なら購読もせず、空の一覧を返すことを確認する（ログイン前・セッション未選択時）。
  it('does nothing without an API or a session', () => {
    const stream = fakeApi([]);
    mount({ api: stream.api, sessionId: undefined, settledRunIds: new Set() });
    mount({ api: undefined, sessionId: 's1', settledRunIds: new Set() });
    expect(stream.api.subscribe).not.toHaveBeenCalled();
    expect(latest.runs).toEqual([]);
  });
});
