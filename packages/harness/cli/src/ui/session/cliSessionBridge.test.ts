/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionMessageChannel } from '../../session/sessionMessageChannel.js';
import {
  CoreToolCallStatus,
  StreamingState,
  type HistoryItemWithoutId,
  type IndividualToolCallDisplay,
} from '../types.js';
import {
  createCliSessionBridge,
  type CliSessionBridge,
  type CliSessionDisplayInitialState,
  type CliSessionDisplayChange,
} from './cliSessionBridge.js';

// 【補足】このファイルの役割: cliSessionBridge.ts の createCliSessionBridge()（1 セッション分の
// TUI 表示状態を React なしで管理するオブジェクト）の細かい表示ロジックを検証する。
// 主な観点:
// - ストリーミング差分（delta）のまとめ処理と通知回数（再描画を減らす最適化）
// - 思考（thinking）の重複排除: ストリームで届いた思考と完了メッセージ内の同じ思考を二重に履歴へ書かない
// - 「進行中の表示（pending）」と「確定した正式履歴（addHistoryItem に書く）」の区別
// - エラー・中断・切断・復元時に、どの表示状態を消し、どれを残すか
// SessionPort との配線は cliSessionBridge.port.test.ts 側で検証している。
//
// 【補足】共通のテストデータ:
// - thinking: モデルの思考テキスト。'**件名**\n説明' の形で、ブリッジが thought（件名+説明）に解析する。
// - approval: ユーザーの承認待ち（AwaitingApproval）状態のツール呼び出し表示。
const thinking = '**Checking cwd**\nInspecting';
const thought = { subject: 'Checking cwd', description: 'Inspecting' };
const approval: IndividualToolCallDisplay = {
  callId: 'call-1',
  correlationId: 'approval-1',
  name: 'Read',
  description: 'Read file',
  status: CoreToolCallStatus.AwaitingApproval,
  resultDisplay: undefined,
  confirmationDetails: undefined,
};

// 【補足】初期表示状態（すべて空・idle）を作り、overrides で一部を上書きするヘルパー。
function initial(
  overrides: Partial<CliSessionDisplayInitialState> = {},
): CliSessionDisplayInitialState {
  return {
    pendingAssistantText: '',
    pendingApprovalTools: [],
    workerStatus: 'idle',
    pendingDisplayHistory: null,
    historyAvailable: false,
    ...overrides,
  };
}

// 【補足】port なし（セッションに接続しない）のブリッジを作り、apply() で表示用の変更を直接流し込んで検証する。
// 正式履歴への書き込みは history 配列に記録される。
function createSession(overrides: Partial<CliSessionDisplayInitialState> = {}) {
  const history: HistoryItemWithoutId[] = [];
  const addHistoryItem = vi.fn((item: HistoryItemWithoutId) => {
    history.push(item);
  });
  const session = createCliSessionBridge({
    initialState: initial(overrides),
    addHistoryItem,
  });
  return { session, history, addHistoryItem };
}

// 【補足】ストリーミング差分（思考 or 本文）を 1 件適用するヘルパー。
function delta(
  session: CliSessionBridge,
  type: 'thinking_delta' | 'text_delta',
  text: string,
) {
  session.apply({ type: 'assistant_stream_delta', delta: { type, text } });
}

// 【補足】「保留中の表示履歴（pending）」を差し替えるヘルパー。正式履歴にはまだ書かない一時表示。
function pending(session: CliSessionBridge, items: HistoryItemWithoutId[]) {
  session.apply({
    type: 'display_history',
    change: { type: 'pending', items },
  });
}

describe('createCliSessionBridge', () => {
  // 【補足】一部のテストで偽タイマー（vi.useFakeTimers）を使うので、毎回本物のタイマーに戻す。
  afterEach(() => {
    vi.useRealTimers();
  });
  // 【補足】本物のメッセージチャンネルに接続し、購読開始済みのブリッジを作るヘルパー。
  // push() で 'live' 配信のストリーミング差分をチャンネルへ流し込める。
  function streamingSession() {
    const channel = createSessionMessageChannel({
      pendingAssistantText: '',
      activityStatus: 'idle',
    });
    const history = vi.fn();
    const session = createCliSessionBridge({
      initialState: initial(),
      addHistoryItem: history,
      port: {
        observe: channel.observe,
        submitMessage: vi.fn(),
        interrupt: vi.fn(),
      },
    });
    session.observeSession();
    const source = { delivery: 'live' as const, hasDisplayHistory: false };
    const push = (
      text: string,
      type: 'text_delta' | 'thinking_delta' = 'text_delta',
    ) =>
      channel.applyEvent({
        type: 'assistant_stream',
        delta: { type, text },
        source,
      });
    return { session, channel, source, history, push };
  }

  // 【補足】ストリーミング差分のまとめ処理（バッチング）を検証する:
  //   1. 最初の 'first' は即座に反映・通知（1 回目の通知）
  //   2. 続く 1000 件の 'x' は時間窓の間スナップショットを変えず、通知もしない（再描画を抑える）
  //   3. ただしチャンネルの生の購読者（raw）には 1001 件すべて届く（データは失われない）
  //   4. 16ms 進めるとまとめて反映され、本文は 'first' + 'x'×1000 になり 2 回目の通知が出る
  // vi.useFakeTimers で時間を手動で進め、onTestFinished で後片付け（dispose・購読解除）を登録している。
  it('coalesces display parsing and notifications while retaining every session delta', ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    const { session, channel, push } = streamingSession();
    onTestFinished(() => session.dispose());
    const raw = vi.fn();
    const stop = channel.observe(raw);
    onTestFinished(stop);
    const notifications = vi.fn();
    session.subscribe(notifications);
    push('first');
    const first = session.getSnapshot();
    for (let i = 0; i < 1000; i++) push('x');
    expect(session.getSnapshot()).toBe(first);
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(
      raw.mock.calls.filter(([change]) => change.type === 'assistant_stream'),
    ).toHaveLength(1001);
    vi.advanceTimersByTime(16);
    expect(session.getSnapshot().pendingAssistantText).toBe(
      'first' + 'x'.repeat(1000),
    );
    expect(notifications).toHaveBeenCalledTimes(2);
  });

  // 【補足】2 回に分かれて届いた思考は結合して解析され、本文の差分が来た時点で思考が先に履歴へ書かれる。
  // その後の完了メッセージ（同じ思考を含む）では思考を重複して書かず、本文 'Hello' を 1 回だけ確定する。
  // 完了後は進行中テキストが空、状態は idle に戻る。
  it('flushes thinking before text and commits the complete message once', ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    const { session, channel, source, history, push } = streamingSession();
    onTestFinished(() => session.dispose());
    push('**Checking', 'thinking_delta');
    push(' cwd**\nInspecting', 'thinking_delta');
    push('Hel');
    push('lo');
    expect(history).toHaveBeenCalledWith({ type: 'thinking', thought });
    channel.applyEvent({
      type: 'assistant_message',
      source,
      endsTurn: true,
      content: { text: 'Hello', thinkingTexts: [thinking] },
    });
    vi.runAllTimers();
    expect(history.mock.calls.map(([item]) => item)).toEqual([
      { type: 'thinking', thought },
      { type: 'gemini', text: 'Hello' },
    ]);
    expect(session.getSnapshot().pendingAssistantText).toBe('');
    expect(session.getSnapshot().workerStatus).toBe('idle');
  });

  // 【補足】中断・エラー・接続切断の後で、まとめ待ちだった遅れた差分（'late'）が
  // タイマー発火で表示を復活させないことを検証（止めたはずの応答が再表示される不具合を防ぐ）。
  it.each(['interrupted', 'error', 'connection_closed'] as const)(
    'does not let a trailing delta revive display after %s',
    (type) => {
      vi.useFakeTimers();
      const { session, channel, push } = streamingSession();
      push('first');
      push('late');
      channel.applyEvent(
        type === 'connection_closed' ? { type } : { type, message: 'stopped' },
      );
      const stopped = session.getSnapshot();
      vi.runAllTimers();
      expect(session.getSnapshot()).toBe(stopped);
      expect(stopped.pendingAssistantText).toBe('');
      session.dispose();
    },
  );

  // 【補足】まとめ待ちの差分は、(1) チャンネルの restore（再接続時の状態復元）、(2) initialize（表示の初期化）、
  // (3) dispose（破棄）のいずれでも捨てられ、復元後の値を上書きしないことを検証。
  it('discards pending display work on restore and dispose', ({
    onTestFinished,
  }) => {
    vi.useFakeTimers();
    const { session, channel, push } = streamingSession();
    onTestFinished(() => session.dispose());
    push('old');
    push(' pending');
    channel.restore({
      pendingAssistantText: 'reconnected',
      activityStatus: 'running',
    });
    vi.runAllTimers();
    expect(session.getSnapshot().pendingAssistantText).toBe('reconnected');
    push(' old');
    push(' pending');
    session.initialize(initial({ pendingAssistantText: 'restored' }));
    vi.runAllTimers();
    expect(session.getSnapshot().pendingAssistantText).toBe('restored');
    push(' new');
    push(' pending');
    session.dispose();
    const disposed = session.getSnapshot();
    vi.runAllTimers();
    expect(session.getSnapshot()).toBe(disposed);
  });

  // 【補足】保留表示のツール（correlationId なし）と承認待ちツール（correlationId あり）は同一とみなせないので、
  // 承認待ちを表示から落とさず別グループとして追加する（承認ボタンが消えるとユーザーが応答できなくなる）。
  it('keeps a live approval when the display tool lacks its request id', () => {
    const nativeTool = { ...approval, correlationId: undefined };
    const { session } = createSession({ pendingApprovalTools: [approval] });
    pending(session, [{ type: 'tool_group', tools: [nativeTool] }]);
    expect(session.getSnapshot().pendingHistoryItems).toEqual([
      { type: 'tool_group', tools: [nativeTool] },
      { type: 'tool_group', tools: [approval] },
    ]);
  });
  // 【補足】hasDisplayHistory（送り元が別途表示用履歴を持つか）の両方で、思考・本文の進行中表示は保たれる。
  // ただし思考を正式履歴に書くのは、送り元に表示用履歴が無い場合（false）だけ（重複を防ぐ）。
  it.each([false, true])(
    'preserves streaming display and writes thinking only without source history (%s)',
    (hasDisplayHistory) => {
      const channel = createSessionMessageChannel({
        pendingAssistantText: '',
        activityStatus: 'idle',
      });
      const history = vi.fn();
      const session = createCliSessionBridge({
        initialState: initial(),
        addHistoryItem: history,
        port: {
          observe: channel.observe,
          submitMessage: vi.fn(),
          interrupt: vi.fn(),
        },
      });
      const stop = session.observeSession();
      const source = { delivery: 'live' as const, hasDisplayHistory };
      channel.applyEvent({
        type: 'assistant_stream',
        delta: { type: 'thinking_delta', text: thinking },
        source,
      });
      expect(session.getSnapshot().thought).toEqual(thought);
      channel.applyEvent({
        type: 'assistant_stream',
        delta: { type: 'text_delta', text: 'answer' },
        source,
      });
      expect(session.getSnapshot().pendingAssistantText).toBe('answer');
      expect(history.mock.calls).toEqual(
        hasDisplayHistory ? [] : [[{ type: 'thinking', thought }]],
      );
      stop();
      session.dispose();
    },
  );
  // 【補足】初期状態に応答テキストがある（復元された）場合、スナップショットで保留中の応答として見せるが
  // 正式履歴には書かない。getSnapshot() を 2 回呼んでも同じオブジェクト（参照が安定）であることも確認。
  // 参照が安定しないと useSyncExternalStore が無限に再描画してしまう。
  it('reads restored display without appending formal history', () => {
    const { session, history } = createSession({
      pendingAssistantText: ' restored ',
    });
    expect(session.getSnapshot()).toMatchObject({
      pendingAssistantText: ' restored ',
      thought: null,
      pendingHistoryItems: [{ type: 'gemini', text: ' restored ' }],
      pendingApprovalCount: 0,
      workerStatus: 'idle',
      activeModelQueue: null,
    });
    expect(session.getSnapshot()).toBe(session.getSnapshot());
    expect(history).toEqual([]);
  });

  // 【補足】空の差分・同じ状態・何も変えない更新関数などの「実質変化なし」の操作では、
  // スナップショットを作り直さず通知もしない（無駄な再描画をしない）ことを検証。
  it('retains snapshot identity and sends no notification for unchanged display', () => {
    const { session } = createSession();
    const listener = vi.fn();
    session.subscribe(listener);
    const before = session.getSnapshot();
    delta(session, 'text_delta', '');
    session.apply({ type: 'worker_status', status: 'idle' });
    session.apply({ type: 'approval_tools', update: (items) => items });
    session.prepareHistory({});
    expect(session.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  // 【補足】port なしで apply した差分は（まとめずに）1 件ごとに完全なスナップショットを公開する。
  // 本文が来ると思考は正式履歴に確定され、スナップショットの thought は null になる。
  // 公開済みのスナップショットは不変（イミュータブル）で、後の更新で書き換わらない。
  it('publishes a complete snapshot after each stream update', () => {
    const { session, history } = createSession();
    const snapshots: Array<ReturnType<CliSessionBridge['getSnapshot']>> = [];
    session.subscribe(() => snapshots.push(session.getSnapshot()));
    delta(session, 'thinking_delta', '**Checking');
    delta(session, 'thinking_delta', ' cwd**\nInspecting');
    delta(session, 'text_delta', 'Hello');
    expect(snapshots).toHaveLength(3);
    expect(snapshots[1].thought).toEqual(thought);
    expect(snapshots[2]).toMatchObject({
      thought: null,
      pendingAssistantText: 'Hello',
      pendingHistoryItems: [{ type: 'gemini', text: 'Hello' }],
    });
    expect(history).toEqual([{ type: 'thinking', thought }]);
    // Already published snapshots do not change after a later stream update.
    // 後からストリームの更新があっても、公開済みのスナップショットは変わらない。
    expect(snapshots[0].pendingAssistantText).toBe('');
  });

  // 【補足】ストリームで記録済みの思考は、完了メッセージ（assistant_message）に同じ思考があっても再記録しない。
  // assistant_received（terminal: true = ターンの終了）で保留表示が片付き、StreamingState は Idle になる。
  it('shares thinking deduplication across streaming and full assistant messages', () => {
    const { session, history } = createSession();
    delta(session, 'thinking_delta', thinking);
    delta(session, 'text_delta', 'stream');
    session.apply({
      type: 'assistant_message',
      thinkingTexts: [thinking],
      text: ' final ',
    });
    session.apply({ type: 'assistant_received', terminal: true });
    expect(history).toEqual([
      { type: 'thinking', thought },
      { type: 'gemini', text: ' final ' },
    ]);
    expect(session.getSnapshot().pendingHistoryItems).toEqual([]);
    expect(session.getStreamingState(session.getSnapshot())).toBe(
      StreamingState.Idle,
    );
  });

  // 【補足】ユーザーメッセージとツール結果（成功・失敗）は正式履歴に書かれ、ツール結果は isError に応じて
  // Success / Error 状態のツールグループになる。スナップショットに履歴そのものは含めない（履歴は historyManager 側の責務）。
  it('forwards user messages and tool results to the single supplied history writer', () => {
    const { session, history } = createSession();
    session.apply({
      type: 'user_message',
      content: { text: 'question', images: [] },
    });
    session.apply({
      type: 'tool_results',
      results: [
        {
          toolUse: { id: 'ok', name: 'mcp__demo__lookup', input: undefined },
          toolResult: { content: 'yes', isError: false },
        },
        {
          toolUse: { id: 'bad', name: 'mcp__demo__lookup', input: undefined },
          toolResult: { content: 'no', isError: true },
        },
      ],
    });
    expect(history).toEqual([
      { type: 'user', text: 'question' },
      expect.objectContaining({
        type: 'tool_group',
        tools: [
          expect.objectContaining({
            callId: 'ok',
            status: CoreToolCallStatus.Success,
          }),
          expect.objectContaining({
            callId: 'bad',
            status: CoreToolCallStatus.Error,
          }),
        ],
      }),
    ]);
    expect(session.getSnapshot()).not.toHaveProperty('history');
  });

  // 【補足】操作ごとに渡した writer（latestWriter）は、その操作の書き込み（入力・送信エラー）にだけ使われ、
  // セッションから届いた応答は既定の addHistoryItem に書かれる。
  it('preserves the per-operation history writer for optimistic input and send failures', () => {
    const { session, addHistoryItem } = createSession();
    const latestWriter = vi.fn();
    session.apply(
      { type: 'user_message', content: { text: 'new input', images: [] } },
      latestWriter,
    );
    session.apply({ type: 'request_error', text: 'send failed' }, latestWriter);
    session.apply({
      type: 'assistant_message',
      thinkingTexts: [],
      text: 'inbound',
    });
    expect(latestWriter.mock.calls).toEqual([
      [{ type: 'user', text: 'new input' }],
      [{ type: 'error', text: 'send failed' }],
    ]);
    expect(addHistoryItem.mock.calls).toEqual([
      [{ type: 'gemini', text: 'inbound' }],
    ]);
  });

  // 【補足】保留表示がある場合の組み立てルールを検証:
  //   - model_queue（モデル待ち行列の進捗表示）は先頭の 1 件だけを activeModelQueue として取り出し、一覧からは除く
  //   - 保留表示があれば進行中の本文（hidden body）より保留表示を優先する
  //   - 保留表示に含まれない承認待ちツールは末尾に追加する（含まれていれば重複させない）
  //   - 承認待ちがあれば StreamingState は WaitingForConfirmation
  it('prioritizes pending display items, extracts the first model queue and adds missing approvals', () => {
    const queue = { status: 'queued' as const, progress: 10 };
    const { session } = createSession({
      pendingAssistantText: 'hidden body',
      pendingApprovalTools: [approval],
      pendingDisplayHistory: [
        { type: 'model_queue', modelQueue: queue },
        { type: 'model_queue', modelQueue: { status: 'ready', progress: 100 } },
        { type: 'gemini', text: 'overlay' },
      ],
    });
    expect(session.getSnapshot().activeModelQueue).toBe(queue);
    expect(session.getSnapshot().pendingHistoryItems).toEqual([
      { type: 'gemini', text: 'overlay' },
      { type: 'tool_group', tools: [approval] },
    ]);
    expect(session.getStreamingState(session.getSnapshot())).toBe(
      StreamingState.WaitingForConfirmation,
    );
    pending(session, [{ type: 'tool_group', tools: [approval] }]);
    expect(session.getSnapshot().pendingHistoryItems).toHaveLength(1);
    pending(session, []);
    expect(session.getSnapshot().pendingHistoryItems).toEqual([
      { type: 'tool_group', tools: [approval] },
    ]);
  });

  // 【補足】保留表示は深いコピーで保持する（渡した元オブジェクトを後で書き換えても表示に影響しない）。
  // 一方、正式履歴へ append する項目はコピーせず同じ参照のまま渡す（toBe で確認）。
  it('deep-copies pending snapshots while keeping formal-history item identity', () => {
    const { session, history } = createSession();
    const item: HistoryItemWithoutId = {
      type: 'thinking',
      thought: { ...thought },
    };
    pending(session, [item]);
    item.thought.description = 'changed';
    expect(session.getSnapshot().pendingHistoryItems[0]).toMatchObject({
      thought,
    });
    session.apply({
      type: 'display_history',
      change: { type: 'append', item },
    });
    expect(history[0]).toBe(item);
  });

  // 【補足】表示履歴の snapshot / append / prepareHistory の意味を検証:
  //   1. 最初の snapshot は正式履歴に書く。2 回目の snapshot は無視（初期履歴は 1 回だけ）
  //   2. append はその後に順番どおり追加される
  //   3. prepareHistory の戻り値は「メッセージを正式履歴へ書くのを抑止するか（suppress）」
  //      （ui/utils/displayHistoryProjection.ts の prepareMessageHistory）。表示履歴が既にあれば true。
  //      永続履歴からの再生（allowDurableDisplayFallback）を許すと false になり、保留表示も捨てて本文だけに戻す
  it('keeps initial history snapshots, append order and replay fallback semantics', () => {
    const { session, history } = createSession({
      pendingAssistantText: 'body',
    });
    const first: HistoryItemWithoutId = { type: 'gemini', text: 'first' };
    session.apply({
      type: 'display_history',
      change: { type: 'snapshot', items: [first] },
    });
    session.apply({
      type: 'display_history',
      change: {
        type: 'snapshot',
        items: [{ type: 'gemini', text: 'ignored' }],
      },
    });
    session.apply({
      type: 'display_history',
      change: { type: 'append', item: { type: 'info', text: 'next' } },
    });
    pending(session, [{ type: 'gemini', text: 'overlay' }]);
    expect(session.prepareHistory({})).toBe(true);
    expect(
      session.prepareHistory({
        allowDurableDisplayFallback: true,
        preferDisplayEvents: true,
      }),
    ).toBe(false);
    expect(session.getSnapshot().pendingHistoryItems).toEqual([
      { type: 'gemini', text: 'body' },
    ]);
    expect(session.prepareHistory({})).toBe(true);
    expect(history).toEqual([first, { type: 'info', text: 'next' }]);
  });

  // 【補足】「履歴が利用可能（historyAvailable）」になるタイミングの違いを検証。prepareHistory({}) は
  // 利用可能なら true（抑止）を返すので、その値で観測できる: snapshot は書き込みの後に利用可能となるので
  // 書き込み中は false、append は書き込みの前に利用可能となるので true。書き込み関数の中から観測している。
  it('marks a history snapshot available after writes and an append before its write', () => {
    const observed: boolean[] = [];
    const session: CliSessionBridge = createCliSessionBridge({
      initialState: initial(),
      addHistoryItem: () => observed.push(session.prepareHistory({})),
    });
    session.apply({
      type: 'display_history',
      change: { type: 'snapshot', items: [{ type: 'gemini', text: 'first' }] },
    });
    session.apply({
      type: 'display_history',
      change: { type: 'append', item: { type: 'info', text: 'next' } },
    });
    expect(observed).toEqual([false, true]);
  });

  // 【補足】書き込み関数が例外を投げた場合: snapshot 失敗では利用可能にならず、append は書き込み前に
  // 利用可能になっているので失敗しても true のまま。例外自体は呼び出し元へ伝わる。
  it('preserves history availability when a history writer fails', () => {
    const session = createCliSessionBridge({
      initialState: initial(),
      addHistoryItem: () => {
        throw new Error('write failed');
      },
    });
    const item: HistoryItemWithoutId = { type: 'gemini', text: 'x' };
    expect(() =>
      session.apply({
        type: 'display_history',
        change: { type: 'snapshot', items: [item] },
      }),
    ).toThrow('write failed');
    expect(session.prepareHistory({})).toBe(false);
    expect(() =>
      session.apply({
        type: 'display_history',
        change: { type: 'append', item },
      }),
    ).toThrow('write failed');
    expect(session.prepareHistory({})).toBe(true);
  });

  // 【補足】エラーと中断で「どの表示を片付けるか」の範囲が違うことを表形式で検証:
  //   - error: 本文と思考を消し、保留表示と承認待ちは残す。エラーは履歴に書く
  //   - interruption（permissionOnly: true = 承認待ちだけを取り消す中断）: 承認待ちだけ消し、本文・思考・保留表示は残す
  //   - interruption（permissionOnly: false = 実行全体の中断）: 本文・思考・保留表示を消し、承認待ちは残す
  it.each([
    {
      change: { type: 'error', text: 'failed' },
      body: '',
      currentThought: null,
      overlay: true,
      approvals: true,
    },
    {
      change: {
        type: 'interruption',
        message: 'stopped',
        permissionOnly: true,
      },
      body: 'body',
      currentThought: thought,
      overlay: true,
      approvals: false,
    },
    {
      change: {
        type: 'interruption',
        message: 'stopped',
        permissionOnly: false,
      },
      body: '',
      currentThought: null,
      overlay: false,
      approvals: true,
    },
  ] satisfies Array<{
    change: CliSessionDisplayChange;
    body: string;
    currentThought: typeof thought | null;
    overlay: boolean;
    approvals: boolean;
  }>)(
    'preserves the cleanup scope for $change',
    ({ change, body, currentThought, overlay, approvals }) => {
      const { session, history } = createSession({
        pendingAssistantText: 'body',
        pendingApprovalTools: [approval],
        workerStatus: 'running',
      });
      delta(session, 'thinking_delta', thinking);
      pending(session, [{ type: 'gemini', text: 'overlay' }]);
      session.apply(change);
      expect(session.getSnapshot().pendingAssistantText).toBe(body);
      expect(session.getSnapshot().thought).toEqual(currentThought);
      expect(session.getSnapshot().pendingHistoryItems).toEqual([
        ...(overlay ? [{ type: 'gemini', text: 'overlay' }] : []),
        ...(approvals ? [{ type: 'tool_group', tools: [approval] }] : []),
      ]);
      // Pending display marked formal history available, so interruption adds no notice.
      // 保留中の表示で正式な履歴があることが示されたため、中断時の通知は追加しない。
      expect(history).toEqual(
        change.type === 'error' ? [{ type: 'error', text: 'failed' }] : [],
      );
    },
  );

  // 【補足】正式な表示履歴が無い場合に限り、中断のお知らせ（info）を履歴に追加する。
  it('adds interruption notices only when formal display history is unavailable', () => {
    const { session, history } = createSession();
    session.apply({
      type: 'interruption',
      permissionOnly: false,
      message: 'stopped',
    });
    expect(history).toEqual([{ type: 'info', text: 'stopped' }]);
  });

  // 【補足】送信要求のエラー（request_error）は履歴にエラーを出すだけで、進行中の応答表示には触れない
  // （スナップショットが同一参照のまま）。
  it('keeps request errors display-only without cleaning an active message', () => {
    const { session, history } = createSession({
      pendingAssistantText: 'body',
      pendingApprovalTools: [approval],
    });
    delta(session, 'thinking_delta', thinking);
    const before = session.getSnapshot();
    session.apply({ type: 'request_error', text: 'send failed' });
    expect(session.getSnapshot()).toBe(before);
    expect(history).toEqual([{ type: 'error', text: 'send failed' }]);
  });

  // 【補足】worker_status: 'idle'（状態値の更新だけ）では表示を消さず、worker_idle（アイドル化の確定イベント）で
  // 本文・思考・保留表示を片付ける。2 つを区別しないと、状態のスナップショットが届いただけで表示が消えてしまう。
  it('distinguishes an idle state snapshot from the idle display cleanup entry', () => {
    const { session } = createSession({
      pendingAssistantText: 'body',
      workerStatus: 'running',
    });
    delta(session, 'thinking_delta', thinking);
    pending(session, [{ type: 'gemini', text: 'overlay' }]);
    session.apply({ type: 'worker_status', status: 'idle' });
    expect(session.getSnapshot().pendingAssistantText).toBe('body');
    expect(session.getSnapshot().thought).toEqual(thought);
    session.apply({ type: 'worker_idle' });
    expect(session.getSnapshot()).toMatchObject({
      pendingAssistantText: '',
      thought: null,
      pendingHistoryItems: [],
    });
  });

  // 【補足】切断時は本文と承認待ちだけを消し、思考と保留表示は残す。
  // その後に本文が来れば、残っていた思考が正式履歴に確定される。
  it('clears only body and approvals on disconnect and preserves pending thinking', () => {
    const { session, history } = createSession({
      pendingAssistantText: 'body',
      pendingApprovalTools: [approval],
    });
    delta(session, 'thinking_delta', thinking);
    pending(session, [{ type: 'gemini', text: 'overlay' }]);
    session.apply({ type: 'disconnected' });
    expect(session.getSnapshot()).toMatchObject({
      pendingAssistantText: '',
      thought,
      pendingHistoryItems: [{ type: 'gemini', text: 'overlay' }],
    });
    delta(session, 'text_delta', 'later');
    expect(history).toEqual([{ type: 'thinking', thought }]);
  });

  // 【補足】新しいユーザー入力の受信や送信開始は「新しいターン」の始まりなので、思考の重複排除の記録を
  // リセットする。同じ思考テキストでも別ターンなら 2 回記録される。
  it.each([
    { type: 'user_received' },
    { type: 'submission_started' },
  ] satisfies CliSessionDisplayChange[])(
    'resets thinking deduplication at $type',
    (change) => {
      const { session, history } = createSession();
      delta(session, 'thinking_delta', thinking);
      delta(session, 'text_delta', 'body');
      session.apply(change);
      session.apply({
        type: 'assistant_message',
        thinkingTexts: [thinking],
        text: '',
      });
      expect(history.filter((item) => item.type === 'thinking')).toHaveLength(
        2,
      );
    },
  );

  // 【補足】ターン途中の区切り（非終端の応答受信・アイドル化・エラー・中断）では、重複排除の記録は保ったまま、
  // まだ確定していない思考（'Unfinished'）だけを捨てる。結果として思考の記録は最初の 1 件だけになる。
  it.each([
    { type: 'assistant_received', terminal: false },
    { type: 'worker_idle' },
    { type: 'error', text: 'failed' },
    { type: 'interruption', permissionOnly: false, message: 'stopped' },
  ] satisfies CliSessionDisplayChange[])(
    'retains deduplication but discards pending thinking at $type',
    (change) => {
      const { session, history } = createSession();
      delta(session, 'thinking_delta', thinking);
      delta(session, 'text_delta', 'body');
      delta(session, 'thinking_delta', '**Unfinished**\nPending');
      session.apply(change);
      delta(session, 'text_delta', 'next');
      session.apply({
        type: 'assistant_message',
        thinkingTexts: [thinking],
        text: '',
      });
      expect(history.filter((item) => item.type === 'thinking')).toEqual([
        { type: 'thinking', thought },
      ]);
    },
  );

  // 【補足】initialize（表示の復元）は本文を差し替え、思考の重複排除の記録もリセットするが、
  // 画面上の現在の思考表示は消さない。そのため復元後に同じ思考が来ると再度記録される（2 件）。
  it('restores display and resets raw thinking without clearing the existing current thought', () => {
    const { session, history } = createSession();
    delta(session, 'thinking_delta', thinking);
    delta(session, 'text_delta', 'old body');
    delta(session, 'thinking_delta', '**Unfinished**\nPending');
    const currentThought = session.getSnapshot().thought;
    session.initialize(initial({ pendingAssistantText: 'new body' }));
    expect(session.getSnapshot().pendingAssistantText).toBe('new body');
    expect(session.getSnapshot().thought).toBe(currentThought);
    delta(session, 'text_delta', 'more');
    session.apply({
      type: 'assistant_message',
      thinkingTexts: [thinking],
      text: '',
    });
    expect(history.filter((item) => item.type === 'thinking')).toEqual([
      { type: 'thinking', thought },
      { type: 'thinking', thought },
    ]);
  });

  // 【補足】getStreamingState は「呼び出し側が描画に使ったスナップショット」を引数に計算する。
  // 送信中（submission_started 〜 submission_finished）は idle でも Responding。
  // submission_finished はスナップショットを変えず通知もしない（静かに完了）が、getIsResponding は false になる。
  // 古いスナップショット（running）を渡せば、現在の状態ではなくその入力で計算される（描画の一貫性のため）。
  it('keeps submission completion silent and computes from the supplied render inputs', () => {
    const { session } = createSession();
    session.apply({ type: 'submission_started' });
    const running = session.getSnapshot();
    session.apply({ type: 'worker_status', status: 'idle' });
    const idle = session.getSnapshot();
    expect(session.getStreamingState(idle)).toBe(StreamingState.Responding);
    const listener = vi.fn();
    session.subscribe(listener);
    session.apply({ type: 'submission_finished' });
    expect(session.getSnapshot()).toBe(idle);
    expect(listener).not.toHaveBeenCalled();
    expect(session.getIsResponding()).toBe(false);
    expect(session.getStreamingState(idle)).toBe(StreamingState.Idle);
    // A caller still rendering the prior inputs must not read the live worker status.
    // 以前の入力をまだ描画している呼び出し側が、ワーカーの現在の状態を読み込んではならない。
    expect(session.getStreamingState(running)).toBe(StreamingState.Responding);
  });

  // 【補足】ブリッジを 2 つ作っても状態・重複排除の記録・購読者は互いに独立している
  // （モジュールレベルのグローバル状態を共有していない）ことを検証。
  it('keeps state, thinking deduplication and subscribers isolated between sessions', () => {
    const first = createSession();
    const second = createSession({ pendingAssistantText: 'second' });
    const listener = vi.fn();
    second.session.subscribe(listener);
    delta(first.session, 'thinking_delta', thinking);
    delta(first.session, 'text_delta', 'first');
    first.session.dispose();
    expect(second.session.getSnapshot().pendingAssistantText).toBe('second');
    expect(listener).not.toHaveBeenCalled();
    second.session.apply({
      type: 'assistant_message',
      thinkingTexts: [thinking],
      text: '',
    });
    expect(second.history).toEqual([{ type: 'thinking', thought }]);
  });

  // 【補足】購読解除関数は自分の購読だけを外す。dispose 後は既存の購読者に通知しないが、
  // dispose 後に新たに購読すれば通知を受けられる（同じブリッジを再利用できる）。
  it('removes only the requested subscription and supports subscription after disposal', () => {
    const { session } = createSession();
    const removed = vi.fn();
    const retained = vi.fn();
    const unsubscribe = session.subscribe(removed);
    session.subscribe(retained);
    unsubscribe();
    delta(session, 'text_delta', 'one');
    expect(removed).not.toHaveBeenCalled();
    expect(retained).toHaveBeenCalledOnce();
    session.dispose();
    delta(session, 'text_delta', 'two');
    expect(retained).toHaveBeenCalledOnce();
    session.subscribe(removed);
    delta(session, 'text_delta', 'three');
    expect(removed).toHaveBeenCalledOnce();
  });
});
