// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  DaemonHttpError,
  type DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import {
  useQueuedPrompts,
  type UseQueuedPromptsResult,
} from './useQueuedPrompts';

// 【補足】このファイルの役割: hooks/useQueuedPrompts.ts の useQueuedPrompts() を、jsdom 上の本物の React ルートに
// マウントして検証する DOM テスト。
// - このフックはチャット入力の「キュー」を管理する: 応答中に打ったプロンプトの一時保持、実行中ターンへの途中挿入（mid-turn）、
//   Goal（目標モード）中のローカル保持（hold）、セッション切り替え時の退避（stash）、送信失敗時のエディタへの復元など。
// - デーモン（daemon）への通信は DaemonSessionActions のモック（createActions()）に置き換え、応答の到着タイミングを
//   deferred() で手動制御することで、非同期のレース（競合）条件を毎回同じ順序で再現する。
// - @qwen-code/web-shell/daemon-react-sdk はモック化し、保留プロンプトイベント（sdk.pendingEvents）・途中挿入バッチ
//   （sdk.batches）・所有者トークン（sdk.ownerVersion）をテストから直接書き換えて状況を作る。
// - canQueryMidTurn は常に false。つまり古いデーモン向けの「ローカル代替（legacy local-fallback）」経路が対象。
// 本番での呼び出し元: components/ChatPane.tsx。関連テスト: useQueuedPrompts.test.ts / useQueuedPrompts.midTurnReconcile.test.tsx。
//
// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作る仕組み（vi.mock はファイル先頭へ巻き上げられるため、
// 普通の const を参照するとまだ未初期化になる）。ここで作った sdk オブジェクトを、モック SDK とテスト本体の両方から共有する。
// - pendingEvents: デーモンから届いた「保留プロンプト」系イベント（開始・完了・ターン終了など）の代役
// - batches: 実行中ターンへ実際に注入された（injected）メッセージのバッチ。useDaemonMidTurnInjected() が返す
// - consume: 注入バッチを処理済みにする関数のスパイ
// - ownerVersion: セッション所有者の世代番号。+1 すると「所有者が交代した」ことになり、古い非同期応答を無効化（fence）できる
const sdk = vi.hoisted(() => ({
  pendingEvents: [] as Array<{
    type:
      | 'pending_prompt_started'
      | 'pending_prompt_completed'
      | 'turn_complete'
      | 'turn_error';
    originatorClientId?: string;
    data: {
      sessionId: string;
      promptId?: string;
      text?: string;
      state?: string;
      stopReason?: string;
    };
  }>,
  batches: [] as Array<{
    sessionId: string;
    messages: readonly string[];
    messageIds?: readonly string[];
    originatorClientId?: string;
  }>,
  consume: vi.fn(),
  ownerVersion: 0,
}));

// 【補足】フックが使う SDK 関数を最小限のスタブに差し替える。購読（subscribe*）は何もしない関数を返し、
// テストは sdk.pendingEvents / sdk.batches を書き換えてから render() し直すことで「イベントが届いた」状況を作る。
// useDaemonSessionOwnerGuard().capture() は、取得時の ownerVersion を覚え、isCurrent() で「今も同じ所有者か」を判定する。
// 本物の SDK でも同様に、セッション切り替え後に遅れて返った応答を捨てるために使われる。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  consumePendingPromptEvents: vi.fn(),
  getPendingPromptEvents: () => sdk.pendingEvents,
  getPendingPromptVersion: () => 0,
  subscribePendingPromptEvents: () => () => {},
  subscribePendingPromptVersion: () => () => {},
  useDaemonMidTurnInjected: () => ({
    batches: sdk.batches,
    consume: sdk.consume,
  }),
  useDaemonSessionOwnerGuard: () => ({
    capture: () => {
      const ownerVersion = sdk.ownerVersion;
      return { isCurrent: () => sdk.ownerVersion === ownerVersion };
    },
  }),
}));

// 【補足】React に「act() を使うテスト環境である」と知らせるフラグ。これが無いと act() 使用時に警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】翻訳関数 t。エラー報告の文言（例: t('queue.queueFailed')）を期待値と比較するために使う。
// latest には Harness が描画されるたびにフックの最新の戻り値が入る（テストはこれを通してフックの API を呼ぶ）。
const t = getTranslator('zh-CN');
let container: HTMLElement;
let root: Root;
let latest: UseQueuedPromptsResult;

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「デーモンの応答をまだ返さない」状態を作り、好きなタイミングで完了させてレース条件を再現するのに使う。
// `let resolve!:` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

// 【補足】Harness コンポーネントをマウントし、フックをテスト用の状態で起動するヘルパー。引数は位置引数なので順番に注意:
// 1. streamingState: ターンの状態（'idle' = 待機中、それ以外 = 応答中）
// 2. sessionActions: デーモン操作のモック（createActions() の戻り値）
// 3. canMutateMidTurn: 途中挿入メッセージの削除・編集ルートをデーモンが持つか
// 4. connected: デーモンに接続済みか（true だと起動時に保留プロンプト一覧を取得しにいく）
// 5. writeBlocked: キューへの書き込み禁止中か（セッション切り替え準備中など）
// 6. holdQueuedPromptsLocally: Goal 実行中のように、送信をローカルに保持するか
// 7. workspaceCwd: ワークスペースのパス（null = 未解決）
// 8. canQueryPendingPrompts: ネイティブなプロンプトキュー API を使えるか（false ならストリーミング送信 sendPrompt で代替）
// 9. getPromptDispatchError: 送信直前に呼ばれる送信可否ポリシー
// 戻り値の render() で状態を変えて再描画し、editor / reportError / store のスパイで副作用を検証する。
function mount(
  streamingState: 'idle' | 'waiting' | 'responding' | 'thinking',
  sessionActions: DaemonSessionActions,
  canMutateMidTurn = true,
  connected = false,
  writeBlocked = false,
  holdQueuedPromptsLocally = false,
  // `null` = the workspace has not resolved yet (an explicit `undefined`
  // argument would take the default).
  // `null` はワークスペース（cwd）がまだ解決していない状態を表す（`undefined` を明示的に渡すとデフォルト値が使われてしまうため null を使う）。
  workspaceCwd: string | null = '/workspace',
  canQueryPendingPrompts = true,
  getPromptDispatchError?: (text: string) => string | undefined,
) {
  // 【補足】入力欄（エディタ）のモック。送信に失敗したプロンプトを入力欄へ戻す処理（setText / restoreImages /
  // restoreInputAnnotations）が呼ばれたかを検証する。getText は「現在の下書き」を返す。
  const editor = {
    getText: vi.fn(() => ''),
    setText: vi.fn(),
    focus: vi.fn(),
    restoreImages: vi.fn(),
    restoreInputAnnotations: vi.fn(),
  };
  const store = {
    appendLocalUserMessage: vi.fn(),
    dispatch: vi.fn(),
  } as unknown as DaemonTranscriptStore;
  const reportError = vi.fn();

  // 【補足】フックを呼ぶだけで何も描画しない（null を返す）テスト用コンポーネント。props を変えて再描画すると、
  // セッション切り替え・Goal 保持の切り替え・cwd 解決・ランタイム停止などをフックに伝えられる。
  function Harness({
    state,
    activeSessionId,
    blocked,
    hold,
    cwd,
    stopped,
  }: {
    state: typeof streamingState;
    activeSessionId: string;
    blocked: boolean;
    hold: boolean;
    cwd: string | null;
    stopped: boolean;
  }) {
    latest = useQueuedPrompts({
      getPromptDispatchError,
      connected,
      writeBlocked: blocked || stopped,
      runtimeStopped: stopped,
      sessionId: activeSessionId,
      workspaceCwd: cwd ?? undefined,
      clientId: 'client-1',
      canMutateMidTurn,
      // This suite pins the legacy local-fallback lifecycle.
      // このスイートは古いデーモン向けの「ローカル代替（legacy local-fallback）」のライフサイクルを固定して検証する。
      canQueryMidTurn: false,
      canQueryPendingPrompts,
      canInjectMidTurnMedia: false,
      streamingState: state,
      holdQueuedPromptsLocally: hold,
      sessionActions,
      store,
      editorRef: { current: editor as never },
      reportError,
      t,
    });
    return null;
  }

  // 【補足】render() 呼び出しをまたいで現在値を保持する変数。render() の引数を省略すると前回の値が引き継がれる。
  let activeSessionId = 'session-1';
  let blocked = writeBlocked;
  let held = holdQueuedPromptsLocally;
  let cwd = workspaceCwd;
  let stopped = false;
  // 【補足】状態を変えて Harness を再描画する。引数（すべて位置引数）:
  // state = ターン状態、nextSessionId = 表示中のセッション、replaceOwner = true で所有者世代を進める（再アタッチ・切り替え相当）、
  // nextWriteBlocked = 書き込み禁止、nextHold = Goal 保持、nextCwd = ワークスペースパス、nextStopped = ランタイム停止。
  // 例: render('idle', 'session-2', true, false, true) は「アイドルになり、所有者を交代して session-2 へ切り替え、保持は継続」。
  const render = (
    state: typeof streamingState,
    nextSessionId = activeSessionId,
    replaceOwner = false,
    nextWriteBlocked = blocked,
    nextHold = held,
    nextCwd: string | null = cwd,
    nextStopped = stopped,
  ) => {
    if (replaceOwner) sdk.ownerVersion += 1;
    activeSessionId = nextSessionId;
    blocked = nextWriteBlocked;
    held = nextHold;
    cwd = nextCwd;
    stopped = nextStopped;
    act(() =>
      root.render(
        <Harness
          state={state}
          activeSessionId={activeSessionId}
          blocked={blocked}
          hold={held}
          cwd={cwd}
          stopped={stopped}
        />,
      ),
    );
  };
  render(streamingState);
  return { editor, render, reportError, store };
}

// 【補足】デーモン操作 DaemonSessionActions のモック一式を作る。主なもの:
// - submitPrompt: ネイティブキューへのプロンプト登録（admission）。既定では pendingSubmit が完了するまで応答しない
// - sendPrompt: ストリーミング送信（ネイティブキューを持たないホスト向けの代替経路）
// - enqueueMidTurnMessage / removeMidTurnMessage / sendMidTurnMessagesNow: 実行中ターンへの途中挿入・削除・即時送信
// - getPendingPrompts / removePendingPrompt: デーモン側の保留プロンプト一覧の取得・削除
// `as unknown as DaemonSessionActions` は、一部だけ実装したオブジェクトを型に合わせる二段キャスト。
function createActions() {
  const pendingSubmit = deferred<{
    promptId: string;
    removedAfterAbort?: true;
  }>();
  return {
    actions: {
      enqueueMidTurnMessage: vi.fn(),
      removeMidTurnMessage: vi.fn(),
      removePendingPrompt: vi.fn(),
      getPendingPrompts: vi.fn().mockResolvedValue({ pendingPrompts: [] }),
      submitPrompt: vi.fn(() => pendingSubmit.promise),
      sendPrompt: vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      sendMidTurnMessagesNow: vi.fn(),
    } as unknown as DaemonSessionActions,
    pendingSubmit,
  };
}

// 【補足】各テストの前に新しい DOM コンテナと React ルートを用意し、共有モック状態（sdk）を初期化する。
// テスト間で状態が漏れると、イベントや所有者世代が前のテストの影響を受けてしまう。
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  sdk.batches = [];
  sdk.pendingEvents = [];
  sdk.consume.mockReset();
  sdk.ownerVersion = 0;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】フックの主要なふるまいをまとめたスイート。大きく分けて次を検証する:
// - ネイティブキューがないホストでのストリーミング代替（sendPrompt）経路
// - Goal 中のローカル保持と、明示的な Insert（途中挿入）・send-now
// - 保持解除後の「リリースチェーン（release chain）」による 1 件ずつの順序どおりの送信
// - セッション切り替え時の退避（stash）と所有者世代による古い応答の無効化
// - デーモンの保留プロンプトイベントとローカル行の照合、トランスクリプトへの追記の重複防止
// - 途中挿入メッセージの削除・編集と、ターン終了（idle）とのレース
describe('useQueuedPrompts default mid-turn insertion', () => {
  // 【補足】ストリーミング代替経路で、キュー投入後に送信ポリシーが変わり送信直前（beforeDispatch）で拒否されたケース。
  // エラーは報告するが、ユーザーが意図的に禁止された送信なので入力欄には戻さず、キューから消して再送もしないことを確認する。
  it('reports a streaming fallback policy block without restoring the message', async () => {
    const { actions } = createActions();
    const policy = { error: undefined as string | undefined };
    vi.mocked(actions.sendPrompt).mockImplementation(async (_text, options) => {
      options?.beforeDispatch?.();
      return { stopReason: 'end_turn' };
    });
    const { render, editor, reportError } = mount(
      'responding',
      actions,
      false,
      true,
      false,
      false,
      '/workspace',
      false,
      () => policy.error,
    );
    act(() => latest.enqueuePrompt('queued before policy changed'));
    expect(latest.queuedTexts).toEqual(['queued before policy changed']);
    policy.error = 'Sending is now disabled by host policy';
    await act(async () => render('idle'));
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ message: policy.error }),
      t('queue.queueFailed'),
    );
    expect(editor.setText).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
    await act(async () => render('idle'));
    expect(actions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】送信準備中（preflight 待ち）にユーザーがキューから削除したメッセージが、準備完了後に復活・エラー報告・再送されないことを検証する。
  it('does not resurrect a cancelled streaming fallback message or report an error', async () => {
    const { actions } = createActions();
    const preflight = deferred<void>();
    vi.mocked(actions.sendPrompt).mockImplementation(async (_text, options) => {
      await preflight.promise;
      options?.beforeDispatch?.();
      return { stopReason: 'end_turn' };
    });
    const { render, editor, reportError } = mount(
      'responding',
      actions,
      false,
      true,
      false,
      false,
      '/workspace',
      false,
    );
    act(() => latest.enqueuePrompt('cancel this queued message'));
    await act(async () => render('idle'));
    expect(actions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(latest.queuedPrompts[0]?.serverState).toBe('submitting');
    await act(async () => latest.removeQueuedPrompt(1));
    expect(latest.queuedPrompts).toEqual([]);
    await act(async () => {
      preflight.resolve();
      await preflight.promise;
    });
    expect(editor.setText).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
    await act(async () => render('idle'));
    expect(actions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】canQueryPendingPrompts=false のホストでは getPendingPrompts（非対応ルート）を一度も呼ばず、
  // ローカルキューに貯めてアイドル時に sendPrompt で送ることを検証する。
  it('keeps the local queue usable without requesting unsupported native queue routes', async () => {
    const { actions } = createActions();
    const { render } = mount(
      'responding',
      actions,
      false,
      true,
      false,
      false,
      '/workspace',
      false,
    );
    await act(async () => {});
    expect(actions.getPendingPrompts).not.toHaveBeenCalled();

    act(() => latest.enqueuePrompt('follow-up question'));
    expect(actions.sendPrompt).not.toHaveBeenCalled();
    expect(latest.queuedTexts).toEqual(['follow-up question']);
    await act(async () => render('idle'));
    expect(actions.sendPrompt).toHaveBeenCalledWith(
      'follow-up question',
      expect.objectContaining({ beforeDispatch: expect.any(Function) }),
    );
    expect(actions.getPendingPrompts).not.toHaveBeenCalled();
  });

  // 【補足】ストリーミング代替経路では、1 件目の sendPrompt が終わる（ターン完了）まで 2 件目を送らないこと。
  // 同時に送るとターンが重なり順序が崩れるため。
  it('waits for a local streaming turn to finish before sending the next queued message', async () => {
    const { actions } = createActions();
    const first = deferred<{ stopReason: string }>();
    vi.mocked(actions.sendPrompt).mockReturnValueOnce(first.promise as never);
    const { render } = mount(
      'responding',
      actions,
      false,
      true,
      false,
      false,
      '/workspace',
      false,
    );
    act(() => {
      latest.enqueuePrompt('first');
      latest.enqueuePrompt('second');
    });
    await act(async () => render('idle'));
    expect(actions.sendPrompt).toHaveBeenCalledTimes(1);
    expect(vi.mocked(actions.sendPrompt).mock.calls[0]?.[0]).toBe('first');
    await act(async () => {
      first.resolve({ stopReason: 'end_turn' });
      await first.promise;
    });
    expect(
      vi.mocked(actions.sendPrompt).mock.calls.map(([text]) => text),
    ).toEqual(['first', 'second']);
    expect(latest.queuedTexts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(actions.getPendingPrompts).not.toHaveBeenCalled();
  });

  // 【補足】送出前（dispatch 前）に失敗した場合は本文を入力欄へ戻してエラー報告し、自動で再送はしない（二重送信を防ぐ）ことを検証する。
  it('restores a locally queued message after a send fails before dispatch without replaying it', async () => {
    const { actions } = createActions();
    vi.mocked(actions.sendPrompt).mockRejectedValueOnce(
      new Error('offline before dispatch'),
    );
    const { render, editor, reportError } = mount(
      'responding',
      actions,
      false,
      true,
      false,
      false,
      '/workspace',
      false,
    );
    act(() => {
      latest.enqueuePrompt('retry manually');
    });
    await act(async () => render('idle'));
    expect(editor.setText).toHaveBeenCalledWith('retry manually');
    expect(reportError).toHaveBeenCalled();
    await act(async () => render('idle'));
    expect(actions.sendPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】submittedPrompt（ホストが展開する前のユーザーの元入力）を渡したときだけ submitPrompt のオプションに含め、
  // 送信本文（展開後のペイロード）とは別に扱うことを検証する。undefined の場合はプロパティ自体を付けない。
  it.each([undefined, ' original question\n'])(
    'keeps an optional original submission separate from the queued payload: %s',
    async (submittedPrompt) => {
      const { actions } = createActions();
      const { render } = mount(
        'responding',
        actions,
        false,
        false,
        false,
        true,
      );
      act(() =>
        latest.enqueuePrompt(
          'host-expanded payload',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          submittedPrompt,
        ),
      );
      await act(async () => render('idle', 'session-1', false, false, false));
      expect(actions.submitPrompt).toHaveBeenCalledWith(
        'host-expanded payload',
        expect.objectContaining({ sessionId: 'session-1' }),
      );
      const options = vi.mocked(actions.submitPrompt).mock.calls[0]?.[1];
      if (submittedPrompt === undefined) {
        expect(options).not.toHaveProperty('submittedPrompt');
      } else {
        expect(options).toHaveProperty('submittedPrompt', submittedPrompt);
      }
    },
  );

  // 【補足】Goal 中（hold=true）は投入してもデーモンへ送らずローカル保持し、ユーザーが Insert したときだけ途中挿入されることを検証する。
  it('holds Goal follow-ups locally until an explicit insert', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'inserted-1',
    });
    mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('wait for explicit insert'));

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'wait for explicit insert' },
    ]);

    await act(async () => latest.insertQueuedPrompt(1));

    // An explicit insert is deliberately uncancellable: it carries no abort
    // signal so an owner rotation cannot kill a send the user asked for.
    // 明示的な挿入（Insert）はあえてキャンセル不可にしている。中断シグナル（AbortSignal）を付けないので、
    // 所有者の交代（owner rotation）があってもユーザーが頼んだ送信は止まらない。
    expect(actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
      'wait for explicit insert',
      expect.not.objectContaining({ signal: expect.anything() }),
    );
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: 'wait for explicit insert',
        midTurnState: 'queued',
        midTurnMessageId: 'inserted-1',
      },
    ]);
  });

  // 【補足】「今すぐ送る（send now）」の検証。保持中の行では何もしない → Insert 後に押すとデーモンへ要求 →
  // 失敗時はエラー報告 → 失敗しても次のクリックは受け付ける、の流れを順に確認する。
  it('sends a daemon-owned mid-turn row now and reports a failure', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'inserted-1',
    });
    const sendMidTurnMessagesNow = vi.mocked(actions.sendMidTurnMessagesNow);
    sendMidTurnMessagesNow
      .mockResolvedValueOnce({ requested: true })
      .mockRejectedValueOnce(new Error('daemon 500'))
      .mockResolvedValue({ requested: true });
    const { reportError } = mount(
      'responding',
      actions,
      true,
      false,
      false,
      true,
    );
    act(() => latest.enqueuePrompt('send this now'));

    // Still held locally: nothing the daemon could deliver yet.
    // まだローカル保持中で、デーモンが配信できるものはない（だから send-now 要求は出ない）。
    await act(async () => latest.sendQueuedPromptNow(1));
    expect(sendMidTurnMessagesNow).not.toHaveBeenCalled();

    await act(async () => latest.insertQueuedPrompt(1));
    // Inserting only queues it; sending now is the user's separate choice.
    // 挿入はキューに入れるだけ。「今すぐ送る」はユーザーが別に選ぶ操作。
    expect(sendMidTurnMessagesNow).not.toHaveBeenCalled();
    await act(async () => latest.sendQueuedPromptNow(1));
    expect(sendMidTurnMessagesNow).toHaveBeenCalledWith({
      sessionId: 'session-1',
    });
    expect(reportError).not.toHaveBeenCalled();

    await act(async () => latest.sendQueuedPromptNow(1));
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      t('queue.sendNowFailed'),
    );
    // A failed request does not block the next click.
    // 失敗したリクエストがあっても、次のクリックは妨げられない。
    await act(async () => latest.sendQueuedPromptNow(1));
    expect(sendMidTurnMessagesNow).toHaveBeenCalledTimes(3);
  });

  // 【補足】canQueryMidTurn=false のデーモンでは、send-now の後でも途中挿入キューの照会（getMidTurnMessages）をしないことを検証する。
  // Object.assign で関数を後付けし、「関数が存在しても機能フラグがなければ呼ばない」ことを確かめている。
  it('does not query the mid-turn queue after send-now without that capability', async () => {
    const { actions } = createActions();
    const getMidTurnMessages = vi.fn();
    Object.assign(actions, { getMidTurnMessages });
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'inserted-1',
    });
    vi.mocked(actions.sendMidTurnMessagesNow).mockResolvedValue({
      requested: false,
    });
    const { reportError } = mount(
      'responding',
      actions,
      true,
      false,
      false,
      true,
    );
    act(() => latest.enqueuePrompt('send this now'));
    await act(async () => latest.insertQueuedPrompt(1));

    await act(async () => latest.sendQueuedPromptNow(1));
    expect(actions.sendMidTurnMessagesNow).toHaveBeenCalledTimes(1);
    expect(getMidTurnMessages).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  // 【補足】応答中に入力したメッセージ（保持なし）は自動で途中挿入されるが、send-now までは要求しないことを検証する。
  it('inserts a message typed during a turn without asking to send it now', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
    });
    mount('responding', actions);

    await act(async () => {
      latest.enqueuePrompt('steer later');
    });

    expect(actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
      'steer later',
      expect.anything(),
    );
    expect(actions.sendMidTurnMessagesNow).not.toHaveBeenCalled();
    // An older daemon answered without a message id: nothing to send now.
    // 古いデーモンはメッセージ ID なしで応答した想定。ID がないので「今すぐ送る」対象もない。
    expect(latest.queuedPrompts).toMatchObject([
      { midTurnState: 'queued', midTurnMessageId: undefined },
    ]);
    await act(async () =>
      latest.sendQueuedPromptNow(latest.queuedPrompts[0]!.id),
    );
    expect(actions.sendMidTurnMessagesNow).not.toHaveBeenCalled();
  });

  // 【補足】ターンが動いていない（idle）ときは途中挿入する先がないので、Insert しても何もせず保持し続けることを検証する。
  it('does not insert a held prompt between turns', async () => {
    const { actions } = createActions();
    mount('idle', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('wait for a running turn'));
    await act(async () => latest.insertQueuedPrompt(1));

    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'wait for a running turn' },
    ]);
  });

  // 【補足】入力アノテーション（@ 参照などの付加情報）付きの行は、テキストだけの途中挿入では情報が失われるため Insert しない。
  it('does not insert a held prompt with input annotations', async () => {
    const { actions } = createActions();
    mount('responding', actions, true, false, false, true);

    act(() =>
      latest.enqueuePrompt(
        'inspect this file',
        undefined,
        undefined,
        undefined,
        [
          {
            type: 'reference',
            start: 8,
            end: 17,
            text: 'this file',
            reference: {
              id: 'file-1',
              kind: 'data-table',
              label: 'File',
              value: '/tmp/a.ts',
              serialized: 'this file',
            },
          },
        ],
      ),
    );
    await act(async () => latest.insertQueuedPrompt(1));

    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toHaveLength(1);
  });

  it('does not insert a held prompt carrying images', async () => {
    // `enqueueMidTurnMessage` transmits text only, so inserting an image-bearing
    // row would silently drop the attachment. The display hides Insert for this
    // shape; the hook guard is the backstop on the public API.
    // enqueueMidTurnMessage はテキストしか送れないため、画像付きの行を挿入すると添付が黙って失われる。
    // 表示側はこの形の行では Insert ボタンを隠すが、公開 API に対してはフック内のガードが最後の防波堤（backstop）になる。
    const { actions } = createActions();
    mount('responding', actions, true, false, false, true);

    act(() =>
      latest.enqueuePrompt('look at this', [
        { data: 'abc', media_type: 'image/png' },
      ]),
    );
    await act(async () => latest.insertQueuedPrompt(1));

    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'look at this', images: [{ media_type: 'image/png' }] },
    ]);
  });

  it('does not insert a held slash command', async () => {
    // A command injected mid-turn arrives as literal text the daemon never
    // executes, so it must stay queued for the ordinary path.
    // ターン途中に注入されたコマンドは、デーモンが実行しないただの文字列として届く。
    // そのためスラッシュコマンドは通常経路（次のターンとして送る）のためにキューに残しておく必要がある。
    const { actions } = createActions();
    mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('/compact'));
    await act(async () => latest.insertQueuedPrompt(1));

    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([{ text: '/compact' }]);
  });

  // 【補足】ファイル添付付きの行も画像と同じ理由（テキストのみの途中挿入では添付が失われる）で Insert しない。
  it('does not insert a held prompt with file attachments', async () => {
    const { actions } = createActions();
    mount('responding', actions, true, false, false, true);

    act(() =>
      latest.enqueuePrompt('inspect this file', undefined, [
        {
          name: 'a.ts',
          media_type: 'text/typescript',
          text: 'export {};',
        },
      ]),
    );
    await act(async () => latest.insertQueuedPrompt(1));

    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'inspect this file', files: [{ name: 'a.ts' }] },
    ]);
  });

  // 【補足】Insert の応答待ち中に別セッションへ切り替え、その間に受理されても、元のセッションに戻ったとき行が
  // 「受理済み（queued）・メッセージ ID 付き・挿入中でない」状態で残っていることを検証する。
  it('preserves an accepted explicit insert across a session switch', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('stay with session one'));
    let insertPromise: Promise<void> | undefined;
    act(() => {
      insertPromise = latest.insertQueuedPrompt(1);
    });
    render('idle', 'session-2', true, false, true);
    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'mid-1' });
      await insertPromise;
    });
    render('responding', 'session-1', true, false, true);

    expect(latest.queuedPrompts).toMatchObject([
      {
        text: 'stay with session one',
        midTurnState: 'queued',
        midTurnMessageId: 'mid-1',
        isInserting: false,
      },
    ]);
  });

  // 【補足】Insert の応答待ち中は、その行の編集・全消去を受け付けない（結果と矛盾する操作を防ぐ）。
  // editLastQueuedPrompt はキー入力を消費（true）するが何もしない、clearQueuedPrompts は false を返す。
  it('locks edit and clear while an explicit insert is in flight', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { editor } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('in flight'));
    act(() => {
      void latest.insertQueuedPrompt(1);
    });
    await act(async () => latest.editQueuedPrompt(1));
    let consumed = false;
    let cleared = false;
    act(() => {
      consumed = latest.editLastQueuedPrompt();
      cleared = latest.clearQueuedPrompts();
    });

    expect(consumed).toBe(true);
    expect(cleared).toBe(false);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'in flight', isInserting: true },
    ]);
  });

  // 【補足】ターンが終わっても、明示的な Insert は中断されないことを検証する。
  it('keeps an explicit insert in flight when the turn becomes idle', () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(
      new Promise(() => undefined),
    );
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('in flight'));
    act(() => {
      void latest.insertQueuedPrompt(1);
    });
    const signal = vi.mocked(actions.enqueueMidTurnMessage).mock.calls[0]?.[1]
      ?.signal;
    render('idle', 'session-1', false, false, true);

    // Nothing can cancel an explicit insert: it is issued without a signal.
    // 明示的な挿入は何によってもキャンセルされない。中断シグナルなしで発行されるため。
    expect(signal).toBeUndefined();
  });

  // 【補足】ターン終了と同時期に Insert が受理された場合、デーモンが既に受け取っているので通常送信で再送しない（二重送信防止）。
  it('does not resubmit a legacy explicit insert accepted as the turn becomes idle', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render, reportError } = mount(
      'responding',
      actions,
      true,
      false,
      false,
      true,
    );

    act(() => latest.enqueuePrompt('submit after settle'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    render('idle', 'session-1', false, false, false);
    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'accepted-once' });
      await insertion;
    });

    expect(reportError).not.toHaveBeenCalled();
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】逆に通信エラー（届いたか不明ではなく失敗）の場合は、エラー報告のうえ通常送信（submitPrompt）で 1 回だけ再送する。
  it('resubmits a legacy explicit insert after an idle transport failure', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render, reportError } = mount(
      'responding',
      actions,
      true,
      false,
      false,
      true,
    );

    act(() => latest.enqueuePrompt('recover after failure'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    render('idle', 'session-1', false, false, false);
    await act(async () => {
      admission.reject(new Error('connection lost'));
      await insertion;
    });

    expect(reportError).toHaveBeenCalledOnce();
    expect(actions.submitPrompt).toHaveBeenCalledWith(
      'recover after failure',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
    expect(actions.submitPrompt).toHaveBeenCalledOnce();
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: 'recover after failure',
        serverState: 'submitting',
        isInserting: false,
      },
    ]);
  });

  // 【補足】Goal が続いている間に Insert が拒否（accepted:false）されたら、通常送信せず保持状態に戻すことを検証する。
  // 【注意: 実装との差異】テスト名は "silently" だが reportError は 1 回呼ばれることを期待している。
  // 「黙って」は「再送せずに保持へ戻す」の意味と思われる【推測】。
  it('silently holds an explicit insert rejected while a Goal remains active', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render, reportError } = mount(
      'responding',
      actions,
      true,
      false,
      false,
      true,
    );

    act(() => latest.enqueuePrompt('keep held'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    render('idle', 'session-1', false, false, true);
    await act(async () => {
      admission.resolve({ accepted: false });
      await insertion;
    });

    expect(reportError).toHaveBeenCalledOnce();
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([{ text: 'keep held' }]);
    expect(latest.queuedPrompts[0]?.midTurnState).toBeUndefined();
    expect(latest.queuedPrompts[0]?.isInserting).toBe(false);
  });

  // 【補足】Insert 応答待ち中に別セッションへ移った場合、応答結果は元セッションの退避（stash）に反映され、
  // 戻ったときに受理済みの行として見えることを検証する。
  it('lets an explicit insert settle into its source-session stash', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockImplementation(
      (_message, opts) => {
        opts?.signal?.addEventListener(
          'abort',
          () => admission.reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
        return admission.promise;
      },
    );
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('insert once'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    const signal = vi.mocked(actions.enqueueMidTurnMessage).mock.calls[0]?.[1]
      ?.signal;
    render('idle', 'session-2', true, false, true);

    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'inserted-once' });
      await insertion;
    });
    render('responding', 'session-1', true, false, true);

    expect(signal).toBeUndefined();
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: 'insert once',
        midTurnState: 'queued',
        midTurnMessageId: 'inserted-once',
      },
    ]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  it('settles an explicit insert into the stash a cwd relocation moved', async () => {
    // The workspace half of the owner key resolves mid-insert, which relocates
    // the whole stash onto the new key and DELETES the old one. Settling
    // through the key captured when the insert started would write nothing:
    // the row would come back from the stash still `isInserting`, and every
    // release/edit/delete/clear path skips such a row — bricked until reload.
    // 所有者キーのうちワークスペース部分が挿入の途中で解決すると、退避全体が新しいキーへ移され、古いキーは削除される。
    // 挿入開始時に取ったキーのまま結果を反映すると何も書かれず、行は `isInserting` のまま退避から戻ってくる。
    // 解放・編集・削除・消去のどの処理もそのような行を飛ばすので、リロードするまで操作不能（bricked）になってしまう。
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount(
      'responding',
      actions,
      true,
      false,
      false,
      true,
      null,
    );

    act(() => latest.enqueuePrompt('insert once'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    // cwd resolves for the SAME session: the stash relocates.
    // 同じセッションのまま cwd が解決し、退避先のキーが移動する。
    render('responding', 'session-1', false, false, true, '/workspace');
    // Then the user leaves, so the settle lands with the row stashed.
    // その後ユーザーが別セッションへ移るので、挿入結果は行が退避された状態で届く。
    render('responding', 'session-2', false, false, true, '/workspace');

    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'inserted-once' });
      await insertion;
    });
    render('responding', 'session-1', false, false, true, '/workspace');

    expect(latest.queuedPrompts).toMatchObject([
      {
        text: 'insert once',
        midTurnState: 'queued',
        midTurnMessageId: 'inserted-once',
        isInserting: false,
      },
    ]);
  });

  // 【補足】A→B→A と切り替えても Insert の要求は 1 本のまま。戻った後にもう一度 Insert しても二重に送らず、
  // 受理後は行が消えて通常送信もされないことを検証する。
  it('keeps one explicit insert in flight across an A-to-B-to-A switch', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockImplementation(
      (_message, opts) => {
        opts?.signal?.addEventListener(
          'abort',
          () => admission.reject(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
        return admission.promise;
      },
    );
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('insert exactly once'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    const signal = vi.mocked(actions.enqueueMidTurnMessage).mock.calls[0]?.[1]
      ?.signal;
    render('responding', 'session-2', true, false, true);
    render('responding', 'session-1', true, false, true);

    expect(latest.queuedPrompts).toMatchObject([
      { text: 'insert exactly once', isInserting: true },
    ]);
    await act(async () => latest.insertQueuedPrompt(1));
    expect(actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);

    render('idle', 'session-1', false, false, true);
    expect(signal).toBeUndefined();
    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'inserted-once' });
      await insertion;
    });
    expect(actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】Goal が止まる（hold=false になる）と、保持していたプロンプトを通常送信（submitPrompt）することを検証する。
  // optimisticUserMessage:false は、送信時点でトランスクリプトに仮表示せず、デーモンからの開始イベントで表示する意味。
  it('submits locally held Goal follow-ups after the Goal stops', () => {
    const { actions } = createActions();
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('run after goal'));
    expect(actions.submitPrompt).not.toHaveBeenCalled();

    render('idle', 'session-1', false, false, false);

    expect(actions.submitPrompt).toHaveBeenCalledWith(
      'run after goal',
      expect.objectContaining({ optimisticUserMessage: false }),
    );
  });

  // 【補足】保持解除時は全件を一度に送らず、前の登録（admission）が完了してから次を送る（リリースチェーン）ことを検証する。
  it('releases held Goal follow-ups one at a time, in queue order', async () => {
    // A prompt carrying media waits for its uploads before its admission POST,
    // so releasing the whole batch at once lets a later plain prompt overtake
    // it and land in the daemon's queue first.
    // メディア付きのプロンプトはアップロード完了を待ってから登録 POST を送る。
    // まとめて一斉に解放すると、後ろの単純なプロンプトが追い越してデーモンのキューに先に入ってしまう。
    const { actions } = createActions();
    const firstAdmission = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstAdmission.promise as never)
      .mockResolvedValue({ promptId: 'second' } as never);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('first with media'));
    act(() => latest.enqueuePrompt('second plain'));

    render('idle', 'session-1', false, false, false);

    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    await act(async () => {
      firstAdmission.resolve({ promptId: 'first' });
    });

    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media', 'second plain']);
  });

  // 【補足】リリースチェーンの途中で Goal が再開したら、残りの送信を止めて保持に戻すことを検証する。
  it('stops the release chain when the Goal re-activates mid-drain', async () => {
    // The chain is built synchronously when the hold lifts, but each link runs
    // only after the previous admission settles. Resuming the Goal inside that
    // window must stop the remaining links — otherwise the queue keeps draining
    // into an active Goal after the user changed their mind.
    // チェーンは保持解除の時点で同期的に組み立てられるが、各リンク（各送信）は前の登録が完了してから実行される。
    // その間に Goal が再開したら残りのリンクを止めなければならない。止めないと、ユーザーが考えを変えた後も
    // 実行中の Goal にキューが流れ込み続けてしまう。
    const { actions } = createActions();
    const firstAdmission = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstAdmission.promise as never)
      .mockResolvedValue({ promptId: 'second' } as never);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('first'));
    act(() => latest.enqueuePrompt('second'));

    render('idle', 'session-1', false, false, false);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first']);

    // Goal resumed while the first admission is still in flight.
    // 1 件目の登録がまだ応答待ちの間に Goal が再開した。
    render('idle', 'session-1', false, false, true);
    await act(async () => {
      firstAdmission.resolve({ promptId: 'first' });
    });

    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first']);
    // The unsent row goes back to held, so the next inactive transition
    // re-drains it rather than stranding it as 'submitting'.
    // 未送信の行は保持状態（serverState なし）に戻るので、次に Goal が止まったときに改めて送られる。
    // 'submitting' のまま取り残されることはない。
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'second', serverState: undefined },
    ]);

    render('idle', 'session-1', false, false, false);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first', 'second']);
  });

  // 【補足】リリースチェーンの途中でセッションを切り替えたとき、未送信の行が失われず元セッションへ退避されることを検証する。
  it('stashes the undrained release chain when the session changes mid-drain', async () => {
    // The chain marks the whole batch `submitting` up front and then releases
    // it serially, so a switch inside that window used to orphan every row it
    // had not reached: the stash only saved `serverState === undefined` rows,
    // and the remaining links POSTed against the wrong session and were
    // swallowed by the chain's own `.catch`. Both prompts were gone for good.
    // チェーンはバッチ全体を最初に `submitting` と印付けしてから 1 件ずつ解放する。そのため以前は、この間に切り替えると
    // まだ到達していない行がすべて孤立していた。退避は `serverState === undefined` の行しか保存せず、
    // 残りのリンクは誤ったセッションへ POST し、そのエラーはチェーン自身の `.catch` に握りつぶされていた。結果、両方のプロンプトが永久に失われた。
    const { actions } = createActions();
    const firstAdmission = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstAdmission.promise as never)
      .mockResolvedValue({ promptId: 'second' } as never);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('first with media'));
    act(() => latest.enqueuePrompt('second plain'));

    render('idle', 'session-1', false, false, false);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    // The user switches away while the first admission is still in flight.
    // 1 件目の登録が応答待ちの間に、ユーザーが別セッションへ移る。
    render('idle', 'session-2', false, false, false);
    expect(latest.queuedPrompts).toEqual([]);
    await act(async () => {
      firstAdmission.resolve({ promptId: 'first' });
    });

    // The second link must not POST into session-2.
    // 2 件目のリンクが session-2 へ POST してはならない。
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    // Coming back, the row the chain never reached is in session-1's queue
    // again and the fresh drain releases it -- to session-1, in order.
    // 戻ってくると、チェーンが到達しなかった行は session-1 のキューに戻っており、新たな解放処理が順番どおり session-1 へ送る。
    render('idle', 'session-1', false, false, false);
    expect(latest.queuedPrompts).toMatchObject([{ text: 'second plain' }]);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media', 'second plain']);
  });

  // 【補足】リリースチェーン実行中に新しく入力されたプロンプトは、チェーンを追い越さずに最後尾で送られることを検証する。
  it('holds a prompt typed mid-drain behind the release chain', async () => {
    // The chain preserves order only inside the batch it drains. A prompt typed
    // while it is still in flight used to POST immediately -- overtaking the
    // older rows it was typed after, and, while link 1's uploads were still
    // running, even starting the turn ahead of link 1 itself.
    // チェーンが順序を守れるのは自分が解放するバッチの中だけ。以前は、チェーン実行中に入力されたプロンプトが即座に POST され、
    // 先に入力された古い行を追い越していた。リンク 1 のアップロード中なら、リンク 1 より先にターンを開始することすらあった。
    const { actions } = createActions();
    const firstAdmission = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstAdmission.promise as never)
      .mockResolvedValue({ promptId: 'later' } as never);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('first with media'));
    act(() => latest.enqueuePrompt('second plain'));

    render('idle', 'session-1', false, false, false);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    // Typed inside the drain window: it must queue behind the chain, not race
    // it. The row is still stamped `submitting` -- it is spoken for, just not
    // POSTed yet.
    // 解放処理中に入力されたので、チェーンと競争せずその後ろに並ぶ必要がある。行は `submitting` と印付けされたまま
    // （送信予定として確保済みだが、まだ POST されていない）。
    act(() => latest.enqueuePrompt('typed during drain'));
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    await act(async () => {
      firstAdmission.resolve({ promptId: 'first' });
      // 【補足】マイクロタスクを複数回進め、チェーンの後続リンクが順に実行されるのを待つ。
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media', 'second plain', 'typed during drain']);
  });

  // 【補足】所有者トークンが変わってから退避（stash）が実行されるまでの隙間でリンクが中止した場合でも、その行が退避対象として残ることを検証する。
  it('stashes a chain link that bails before the owner change commits', async () => {
    // The owner token is replaced in the render body while the stash is a
    // passive effect flushed after commit. A link firing in that window used
    // to delete its id from the unreleased set before the owner check, so the
    // stash -- which saves a stamped row only while its id is still there --
    // discarded a prompt the chain never POSTed.
    // 所有者トークンは描画（render）の本体で置き換わるが、退避はコミット後に実行される passive effect（useEffect）で行われる。
    // 以前はこの隙間で実行されたリンクが、所有者チェックより前に「未解放集合」から自分の ID を消していた。退避は
    // 印付き行を ID がまだ集合にある間しか保存しないため、チェーンが一度も POST していないプロンプトが捨てられていた。
    const { actions } = createActions();
    const firstAdmission = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstAdmission.promise as never)
      .mockResolvedValue({ promptId: 'second' } as never);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('first with media'));
    act(() => latest.enqueuePrompt('second plain'));

    render('idle', 'session-1', false, false, false);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    // Token replaced, stash not flushed yet -- link 2 runs inside the window.
    // トークンは交代済み、退避はまだ実行されていない。リンク 2 はこの隙間で動く。
    sdk.ownerVersion += 1;
    await act(async () => {
      firstAdmission.resolve({ promptId: 'first' });
      await Promise.resolve();
    });
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    // The commit that follows must still find the row stashable.
    // その後のコミットでも、この行は退避可能なままでなければならない。
    render('idle', 'session-2', false, false, false);
    render('idle', 'session-1', false, false, false);
    expect(latest.queuedPrompts).toMatchObject([{ text: 'second plain' }]);
  });

  // 【補足】リリースチェーン実行中にキューを全消去したら、未実行のリンクは送信されずに破棄されることを検証する。
  it('drops the undrained release chain when the queue is cleared mid-drain', async () => {
    // Before the serial chain, every `submitting` row had its abort controller
    // created synchronously with the stamp, so clearing the queue aborted it.
    // The chain defers submission past the stamp, so the links it has not
    // fired yet are reachable only through the row's absence from the queue.
    // シリアルなチェーンの導入前は、`submitting` の行はすべて印付けと同時に中断コントローラー（AbortController）が作られていたので、
    // キューを消去すれば中断できた。チェーンは印付けの後まで送信を遅らせるため、まだ発火していないリンクを止める手段は
    // 「その行がキューから消えているか」を確認することだけになる。
    const { actions } = createActions();
    const firstAdmission = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstAdmission.promise as never)
      .mockResolvedValue({ promptId: 'second' } as never);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('first with media'));
    act(() => latest.enqueuePrompt('second plain'));

    render('idle', 'session-1', false, false, false);
    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);

    act(() => {
      latest.clearQueuedPrompts();
    });
    await act(async () => {
      firstAdmission.resolve({ promptId: 'first' });
      await Promise.resolve();
    });

    expect(
      vi.mocked(actions.submitPrompt).mock.calls.map((call) => call[0]),
    ).toEqual(['first with media']);
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】Goal 中の保持キューはセッションごとに分かれて退避・復元され、混ざらないことを検証する。
  it('keeps locally held Goal follow-ups isolated across session switches', () => {
    const { actions } = createActions();
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('stay with session one'));
    render('responding', 'session-2', true, false, true);
    expect(latest.queuedPrompts).toEqual([]);

    act(() => latest.enqueuePrompt('stay with session two'));
    render('responding', 'session-1', true, false, true);
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'stay with session one' },
    ]);

    render('responding', 'session-2', true, false, true);
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'stay with session two' },
    ]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
  });

  // 【補足】まだ受理されていない途中挿入メッセージは、所有者が交代したら要求を中断（abort）して入力欄に本文を戻すことを検証する。
  it('restores an unaccepted mid-turn prompt when its owner is replaced', () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(
      new Promise(() => undefined),
    );
    const { editor, render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('belongs to the source attachment'));
    expect(latest.queuedPrompts).toHaveLength(1);

    render('responding', 'session-1', true);

    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).toHaveBeenCalledWith(
      'belongs to the source attachment',
    );
    const signal = vi.mocked(actions.enqueueMidTurnMessage).mock.calls[0]?.[1]
      ?.signal;
    expect(signal?.aborted).toBe(true);
  });

  // 【補足】画像だけのプロンプトはテキスト途中挿入では送れないので、通常の submitPrompt で送る。payloadCompleteness:'complete' は
  // ローカルに完全なペイロード（画像本体）を持っていることを示す。
  it('queues and submits an image-only prompt without using mid-turn text insertion', () => {
    const { actions } = createActions();
    mount('responding', actions);
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];

    act(() => latest.enqueuePrompt('', images));

    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(actions.submitPrompt).toHaveBeenCalledWith(
      '',
      expect.objectContaining({
        images,
        optimisticUserMessage: false,
      }),
    );
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: '',
        images,
        payloadCompleteness: 'complete',
        serverState: 'submitting',
      },
    ]);
  });

  // 【補足】デーモンにしかない保留行（リロード後や他クライアントの投入など）は、要約テキストだけを持つ summary-only の行として表示する。
  // 本体（画像など）が手元にないので、編集しても入力欄へは戻さない。
  it('materializes daemon-only queue rows as summary-only payloads', async () => {
    const { actions } = createActions();
    vi.mocked(actions.getPendingPrompts).mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'server-image',
          text: '[image]',
          state: 'queued',
        },
      ],
    });
    const { editor } = mount('responding', actions, true, true);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toMatchObject([
      {
        text: '[image]',
        serverPromptId: 'server-image',
        serverState: 'queued',
        payloadCompleteness: 'summary-only',
      },
    ]);
    await act(async () => latest.editQueuedPrompt(1));
    expect(editor.setText).not.toHaveBeenCalled();
    expect(editor.restoreImages).not.toHaveBeenCalled();
  });

  // 【補足】ローカルに対応する行がない「開始（pending_prompt_started）」イベントでも、promptId 付きでトランスクリプトに追記し、
  // 識別子を保持することを検証する。originatorClientId が未設定でも自クライアントでも同じ扱いになる。
  it.each([undefined, 'client-1'])(
    'retains unmatched started-event identity with originator %s',
    (originatorClientId) => {
      const { actions } = createActions();
      const { render, store } = mount('responding', actions);
      expect(latest.queuedPrompts).toEqual([]);

      sdk.pendingEvents = [
        {
          type: 'pending_prompt_started',
          originatorClientId,
          data: {
            sessionId: 'session-1',
            promptId: 'server-unmatched',
            text: 'started without a local queue row',
          },
        },
      ];
      render('responding');

      expect(store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(store.appendLocalUserMessage).toHaveBeenCalledWith(
        'started without a local queue row',
        undefined,
        { promptId: 'server-unmatched' },
      );
    },
  );

  // 【補足】画像のみのプロンプトの開始イベントは本文が '[image]' でローカル行と文字列照合できないため、
  // submitPrompt の応答で promptId が確定（bind）するまで追記を保留し、確定後に実際の画像付きで 1 回だけ追記することを検証する。
  // 画像は media_type → mimeType へ形式を変換して渡される。
  it('buffers an image-only started event until its exact response binds', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render, store } = mount('responding', actions);
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];

    act(() => latest.enqueuePrompt('', images));
    sdk.pendingEvents = [
      {
        type: 'pending_prompt_started',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-image',
          text: '[image]',
        },
      },
    ];
    render('responding');
    expect(store.appendLocalUserMessage).not.toHaveBeenCalled();

    await act(async () => {
      pendingSubmit.resolve({ promptId: 'server-image' });
      await Promise.resolve();
    });

    expect(store.appendLocalUserMessage).toHaveBeenCalledOnce();
    expect(store.appendLocalUserMessage).toHaveBeenCalledWith(
      '',
      [{ data: 'Ym1w', mimeType: 'image/bmp' }],
      { promptId: 'server-image' },
      undefined,
    );
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: '',
        images,
        serverPromptId: 'server-image',
        serverState: 'queued',
      },
    ]);
  });

  // 【補足】2 件の画像プロンプトのうち 1 件目の応答が失われ（結果不明）ても、2 件目の保留中の開始イベントは
  // 2 件目の応答で正しく紐付き、2 件目の画像だけで追記されることを検証する。
  it('keeps another prompt started buffer when one admission is unknown', async () => {
    const firstSubmit = deferred<{ promptId: string }>();
    const secondSubmit = deferred<{ promptId: string }>();
    const { actions } = createActions();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(firstSubmit.promise)
      .mockReturnValueOnce(secondSubmit.promise);
    const { render, store } = mount('responding', actions);
    const firstImages = [{ data: 'Zmlyc3Q=', media_type: 'image/png' }];
    const secondImages = [{ data: 'c2Vjb25k', media_type: 'image/png' }];

    act(() => latest.enqueuePrompt('', firstImages));
    act(() => latest.enqueuePrompt('', secondImages));
    sdk.pendingEvents = [
      {
        type: 'pending_prompt_started',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-second',
          text: '[image]',
        },
      },
    ];
    render('responding');

    await act(async () => {
      firstSubmit.reject(new TypeError('response lost'));
      await Promise.resolve();
      secondSubmit.resolve({ promptId: 'server-second' });
      await Promise.resolve();
    });

    expect(store.appendLocalUserMessage).toHaveBeenCalledOnce();
    expect(store.appendLocalUserMessage).toHaveBeenCalledWith(
      '',
      [{ data: 'c2Vjb25k', mimeType: 'image/png' }],
      { promptId: 'server-second' },
      undefined,
    );
  });

  // 【補足】開始イベントと終了イベント（turn_complete）の両方が登録応答より先に届いても、応答で紐付いた時点で 1 回だけ追記されることを検証する。
  it('binds an image prompt when its terminal event precedes admission response', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render, store } = mount('responding', actions);
    const images = [{ data: 'dGVybWluYWw=', media_type: 'image/png' }];

    act(() => latest.enqueuePrompt('', images));
    sdk.pendingEvents = [
      {
        type: 'pending_prompt_started',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-terminal',
          text: '[image]',
        },
      },
      {
        type: 'turn_complete',
        data: {
          sessionId: 'session-1',
          promptId: 'server-terminal',
        },
      },
    ];
    render('responding');

    await act(async () => {
      pendingSubmit.resolve({ promptId: 'server-terminal' });
      await Promise.resolve();
    });

    expect(store.appendLocalUserMessage).toHaveBeenCalledOnce();
    expect(store.appendLocalUserMessage).toHaveBeenCalledWith(
      '',
      [{ data: 'dGVybWluYWw=', mimeType: 'image/png' }],
      { promptId: 'server-terminal' },
      undefined,
    );
  });

  // 【補足】テキストのプロンプトは開始イベントの時点で本文照合して追記済みになる。その後に登録応答が届いても二重に追記しない。
  it('does not append text twice when its terminal precedes admission response', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render, store } = mount('idle', actions);

    act(() => latest.enqueuePrompt('run once'));
    sdk.pendingEvents = [
      {
        type: 'pending_prompt_started',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-text-terminal',
          text: 'run once',
        },
      },
      {
        type: 'turn_complete',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-text-terminal',
        },
      },
    ];
    render('idle');
    expect(store.appendLocalUserMessage).toHaveBeenCalledOnce();

    await act(async () => {
      pendingSubmit.resolve({ promptId: 'server-text-terminal' });
      await Promise.resolve();
    });

    expect(store.appendLocalUserMessage).toHaveBeenCalledOnce();
  });

  // 【補足】登録応答の前にデーモン側で削除（state:'removed'）されたプロンプトは、トランスクリプトに追記しない。
  it('does not append a prompt removed before its admission response', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render, store } = mount('responding', actions);

    act(() =>
      latest.enqueuePrompt('', [
        { data: 'cmVtb3ZlZA==', media_type: 'image/png' },
      ]),
    );
    sdk.pendingEvents = [
      {
        type: 'pending_prompt_completed',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-removed',
          state: 'removed',
        },
      },
      {
        type: 'turn_complete',
        originatorClientId: 'client-1',
        data: {
          sessionId: 'session-1',
          promptId: 'server-removed',
          stopReason: 'cancelled',
        },
      },
    ];
    render('idle');

    await act(async () => {
      pendingSubmit.resolve({ promptId: 'server-removed' });
      await Promise.resolve();
    });

    expect(store.appendLocalUserMessage).not.toHaveBeenCalled();
  });

  // 【補足】画像プロンプトの登録応答待ち中に一覧取得（refresh）でそのサーバー行が見えても、
  // summary-only の重複行を作らない（どのローカル行に対応するか未確定なため保留する）ことを検証する。
  it('does not create a duplicate summary while an image response is pending', async () => {
    const { actions } = createActions();
    const refresh = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        state: 'queued';
      }>;
    }>();
    vi.mocked(actions.getPendingPrompts).mockReturnValue(refresh.promise);
    mount('responding', actions, true, true);
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];

    act(() => latest.enqueuePrompt('', images));
    await act(async () => {
      refresh.resolve({
        pendingPrompts: [
          { promptId: 'server-image', text: '[image]', state: 'queued' },
        ],
      });
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toHaveLength(1);
    expect(latest.queuedPrompts[0]).toMatchObject({
      text: '',
      images,
      serverState: 'submitting',
      payloadCompleteness: 'complete',
    });
  });

  // 【補足】上の保留の続き。応答で紐付きが確定したら一覧を再取得し（getPendingPrompts が 2 回目）、
  // 保留していた他のサーバー行（server-other）を summary-only として表示することを検証する。
  it('refreshes deferred server summaries after an image response binds exactly', async () => {
    const { actions, pendingSubmit } = createActions();
    const initialRefresh = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        state: 'queued';
      }>;
    }>();
    vi.mocked(actions.getPendingPrompts)
      .mockReturnValueOnce(initialRefresh.promise)
      .mockResolvedValue({
        pendingPrompts: [
          { promptId: 'server-image', text: '[image]', state: 'queued' },
          { promptId: 'server-other', text: 'other', state: 'queued' },
        ],
      });
    mount('responding', actions, true, true);
    const images = [{ data: 'Ym1w', media_type: 'image/bmp' }];

    act(() => latest.enqueuePrompt('', images));
    await act(async () => {
      initialRefresh.resolve({
        pendingPrompts: [
          { promptId: 'server-image', text: '[image]', state: 'queued' },
          { promptId: 'server-other', text: 'other', state: 'queued' },
        ],
      });
      await Promise.resolve();
    });
    expect(latest.queuedPrompts).toHaveLength(1);

    await act(async () => {
      pendingSubmit.resolve({ promptId: 'server-image' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(actions.getPendingPrompts).toHaveBeenCalledTimes(2);
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: '',
        images,
        serverPromptId: 'server-image',
        payloadCompleteness: 'complete',
      },
      {
        text: 'other',
        serverPromptId: 'server-other',
        payloadCompleteness: 'summary-only',
      },
    ]);
  });

  // 【補足】S1→S2→S1 と切り替えると所有者の世代が変わる。古い世代で出した submitPrompt の応答は、
  // 同じセッション ID に戻っていても無視される（行の復活・削除要求・追記をしない）ことを検証する。
  it('ignores an old submit response after an S1 to S2 to S1 owner change', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render, store } = mount('responding', actions);

    act(() =>
      latest.enqueuePrompt('', [{ data: 'b2xk', media_type: 'image/png' }]),
    );
    render('responding', 'session-2');
    render('responding', 'session-1');
    await act(async () => {
      pendingSubmit.resolve({ promptId: 'old-server-prompt' });
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.removePendingPrompt).not.toHaveBeenCalled();
    expect(store.appendLocalUserMessage).not.toHaveBeenCalled();
  });

  // 【補足】所有者世代が変わった直後、再描画がまだ起きていない時点で届いた古い応答も無効化（fence）されることを検証する。
  it('fences an old submit before the replacement owner rerenders', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render, store } = mount('responding', actions);

    act(() =>
      latest.enqueuePrompt('', [{ data: 'b2xk', media_type: 'image/png' }]),
    );
    sdk.ownerVersion += 1;
    await act(async () => {
      pendingSubmit.resolve({ promptId: 'old-server-prompt' });
      await Promise.resolve();
    });

    expect(store.appendLocalUserMessage).not.toHaveBeenCalled();
    render('responding', 'session-1');
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】一覧取得（getPendingPrompts）でも同様に、古い世代の応答で表示を書き換えないことを検証する。
  it('ignores an old refresh after an S1 to S2 to S1 owner change', async () => {
    const { actions } = createActions();
    const oldRefresh = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        state: 'queued';
      }>;
    }>();
    vi.mocked(actions.getPendingPrompts)
      .mockReturnValueOnce(oldRefresh.promise)
      .mockResolvedValue({ pendingPrompts: [] });
    const { render } = mount('responding', actions, true, true);

    render('responding', 'session-2');
    render('responding', 'session-1');
    await act(async () => {
      oldRefresh.resolve({
        pendingPrompts: [
          { promptId: 'stale-prompt', text: 'stale', state: 'queued' },
        ],
      });
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】登録が始まる前に失敗（413 Too large）したら、画像を入力欄に戻す。本文が空なので setText は呼ばれない。
  it('restores image-only payloads when submission never starts', async () => {
    const { actions, pendingSubmit } = createActions();
    const { editor } = mount('responding', actions);
    const images = [{ data: 'cG5n', media_type: 'image/png' }];

    act(() => latest.enqueuePrompt('', images));
    await act(async () => {
      pendingSubmit.reject(new DaemonHttpError(413, undefined, 'Too large'));
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(editor.restoreImages).toHaveBeenCalledWith(images);
  });

  // 【補足】入力欄に別の下書きがあっても、画像だけを追加で戻し、下書きの本文は上書きしないことを検証する。
  it('restores image-only payloads alongside an existing draft', async () => {
    const { actions, pendingSubmit } = createActions();
    const { editor } = mount('responding', actions);
    vi.mocked(editor.getText).mockReturnValue('current draft');
    const images = [{ data: 'cG5n', media_type: 'image/png' }];

    act(() => latest.enqueuePrompt('', images));
    await act(async () => {
      pendingSubmit.reject(new DaemonHttpError(413, undefined, 'Too large'));
      await Promise.resolve();
    });

    expect(editor.setText).not.toHaveBeenCalled();
    expect(editor.restoreImages).toHaveBeenCalledWith(images);
  });

  // 【補足】入力欄に同じ本文が既にある場合は、復元済みとみなして画像やアノテーションを二重に戻さないことを検証する。
  it('does not duplicate attachments when restored text is already present', async () => {
    const { actions, pendingSubmit } = createActions();
    const { editor } = mount('responding', actions);
    vi.mocked(editor.getText).mockReturnValue('describe');
    const images = [{ data: 'cG5n', media_type: 'image/png' }];
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 8,
        text: 'describe',
        reference: { id: 'file:describe', kind: 'file', value: 'describe' },
      },
    ];

    act(() =>
      latest.enqueuePrompt(
        'describe',
        images,
        undefined,
        undefined,
        inputAnnotations,
      ),
    );
    await act(async () => {
      pendingSubmit.reject(new DaemonHttpError(413, undefined, 'Too large'));
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(editor.restoreImages).not.toHaveBeenCalled();
    expect(editor.restoreInputAnnotations).not.toHaveBeenCalled();
  });

  // 【補足】onAdmissionStarted が呼ばれた（POST を送り出した）後の通信エラーでは、デーモンに届いた可能性がある。
  // 入力欄に戻すと二重送信になり得るので戻さず、エラー報告のうえ一覧を再取得して実際の状態に合わせることを検証する。
  it('drops a dispatched payload and refreshes from the backend', async () => {
    const { actions, pendingSubmit } = createActions();
    const { editor, reportError } = mount('responding', actions, true, true);
    const images = [{ data: 'cG5n', media_type: 'image/png' }];

    act(() => latest.enqueuePrompt('', images));
    vi.mocked(actions.submitPrompt).mock.calls[0]?.[1]?.onAdmissionStarted?.();
    await act(async () => {
      pendingSubmit.reject(new TypeError('network disconnected'));
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.restoreImages).not.toHaveBeenCalled();
    expect(actions.submitPrompt).toHaveBeenCalledTimes(1);
    expect(actions.getPendingPrompts).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledWith(
      expect.any(TypeError),
      t('queue.queueFailed'),
    );
  });

  // 【補足】登録開始前の失敗では、本文と入力アノテーション（@file.ts 参照）の両方を入力欄に戻すことを検証する。
  it('restores queued input annotations when submission never starts', async () => {
    const { actions, pendingSubmit } = createActions();
    const { editor } = mount('responding', actions);
    const inputAnnotations = [
      {
        type: 'reference' as const,
        start: 0,
        end: 8,
        text: '@file.ts',
        reference: { id: 'file:file.ts', kind: 'file', value: 'file.ts' },
      },
    ];

    act(() =>
      latest.enqueuePrompt(
        '@file.ts\n\nfix it',
        undefined,
        undefined,
        undefined,
        inputAnnotations,
      ),
    );
    await act(async () => {
      pendingSubmit.reject(new TypeError('response lost'));
      await Promise.resolve();
    });
    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).toHaveBeenCalledWith('@file.ts\n\nfix it');
    expect(editor.restoreInputAnnotations).toHaveBeenCalledWith(
      inputAnnotations,
    );
  });

  // 【補足】受理された途中挿入メッセージは、実際にターンへ注入されたイベント（sdk.batches）が来るまで表示に残り、
  // 注入後に消える（consume でバッチを処理済みにする）。アイドルになっても再送しない。
  it('keeps an accepted message queued until its injection event', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-1',
    });
    const { render } = mount('responding', actions);

    act(() => {
      latest.enqueuePrompt('补充信息');
    });
    await act(async () => {});

    expect(actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
      '补充信息',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: '补充信息',
        midTurnState: 'queued',
        midTurnMessageId: 'mid-1',
      },
    ]);

    sdk.batches = [
      {
        sessionId: 'session-1',
        originatorClientId: 'client-1',
        messages: ['补充信息'],
        messageIds: ['mid-1'],
      },
    ];
    render('idle');

    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(sdk.consume).toHaveBeenCalledWith(sdk.batches);
  });

  // 【補足】受理応答より先に注入イベントが届いても、行を消して二度と送らないことを検証する。
  it('does not resend when injection arrives before admission resolves', async () => {
    const { actions } = createActions();
    const admission = deferred<{
      accepted: boolean;
      messageId?: string;
    }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('提前注入'));
    sdk.batches = [
      {
        sessionId: 'session-1',
        originatorClientId: 'client-1',
        messages: ['提前注入'],
        messageIds: ['mid-early'],
      },
    ];
    render('responding');

    expect(latest.queuedPrompts).toEqual([]);
    await act(async () =>
      admission.resolve({ accepted: true, messageId: 'mid-early' }),
    );
    render('idle');

    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】明示的 Insert でも同様。messageIds なしのバッチ（本文で照合）が受理応答より先に来ても再送しない。
  it('does not resend an explicit insert when its echo beats the admission ack', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('explicit early injection'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    sdk.batches = [
      {
        sessionId: 'session-1',
        originatorClientId: 'client-1',
        messages: ['explicit early injection'],
      },
    ];
    render('responding');
    expect(latest.queuedPrompts).toEqual([]);

    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'mid-early' });
      await insertion;
    });
    render('idle', 'session-1', false, false, false);

    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】途中挿入が拒否（accepted:false）されたら、通常送信へ 1 回だけ切り替えることを検証する。
  it('falls back to one ordinary submission when mid-turn admission fails', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: false,
    });
    mount('responding', actions);

    act(() => {
      latest.enqueuePrompt('下一步');
    });
    await act(async () => {});

    expect(actions.submitPrompt).toHaveBeenCalledTimes(1);
    expect(actions.submitPrompt).toHaveBeenCalledWith(
      '下一步',
      expect.objectContaining({ optimisticUserMessage: false }),
    );
    expect(latest.queuedPrompts).toMatchObject([
      { text: '下一步', serverState: 'submitting' },
    ]);
  });

  // 【補足】アイドル時に拒否が返っても Goal 中なら送らず保持し、Goal が止まってから 1 回送ることを検証する。
  it('holds an idle admission rejection while a Goal is active', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('wait for the Goal'));
    render('idle', 'session-1', false, false, true);
    await act(async () => admission.resolve({ accepted: false }));

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([{ text: 'wait for the Goal' }]);
    expect(latest.queuedPrompts[0]).not.toHaveProperty('serverState');

    render('idle', 'session-1', false, false, false);
    expect(actions.submitPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】アイドル後に受理された Insert は、Goal の保持・解除をまたいでも再送しないことを検証する。
  it('does not resubmit a legacy explicit insert accepted after idle', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount('responding', actions, true, false, false, true);

    act(() => latest.enqueuePrompt('do not lose me'));
    let insertion!: Promise<void>;
    act(() => {
      insertion = latest.insertQueuedPrompt(1);
    });
    render('idle', 'session-1', false, false, true);
    await act(async () => {
      admission.resolve({ accepted: true, messageId: 'legacy-accepted' });
      await insertion;
    });

    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();

    render('idle', 'session-1', false, false, false);
    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】Goal 保持が始まる前に受理済みのメッセージは、デーモンが配信済みとみなして消す。保持キューに入れて後で再送しない。
  it('does not hold a legacy insert accepted before Goal hold', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'accepted-before-idle',
    });
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('already accepted'));
    await act(async () => {});
    expect(latest.queuedPrompts).toMatchObject([
      { midTurnMessageId: 'accepted-before-idle', midTurnState: 'queued' },
    ]);

    render('idle', 'session-1', false, false, true);
    expect(latest.queuedPrompts).toEqual([]);
    render('idle', 'session-1', false, false, false);

    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】セッション切り替え準備中（writeBlocked=true）は、拒否された途中挿入の通常送信フォールバックを凍結する。
  // 書き込み可能に戻ったら 1 回だけ送る。
  it('freezes mid-turn fallback while a session switch is preparing', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('留在当前会话'));
    render('responding', 'session-1', false, true);
    await act(async () => admission.resolve({ accepted: false }));
    render('idle', 'session-1', false, true);

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: '留在当前会话', midTurnState: undefined },
    ]);

    render('idle', 'session-1', false, false);
    expect(actions.submitPrompt).toHaveBeenCalledOnce();
  });

  // 【補足】受理済みの途中挿入メッセージは、ターン終了後に通常送信で再送しない（デーモン側で処理されたとみなす）。
  it('does not resubmit an accepted legacy message when the running turn ends', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-2',
    });
    const { render } = mount('thinking', actions);

    act(() => {
      latest.enqueuePrompt('继续处理');
    });
    await act(async () => {});
    render('idle');
    await act(async () => {});

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】アイドルになった時点で応答待ちの要求は中断（abort）されず、その後に受理が返ったら再送しないことを検証する。
  it('does not resubmit a late accepted legacy admission at idle', async () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean }>();
    let signal: AbortSignal | undefined;
    vi.mocked(actions.enqueueMidTurnMessage).mockImplementation(
      (_message, options) => {
        signal = options?.signal;
        return admission.promise;
      },
    );
    const { render } = mount('responding', actions);

    act(() => {
      latest.enqueuePrompt('不要重复');
    });
    render('idle');
    expect(signal?.aborted).toBe(false);
    await act(async () =>
      admission.resolve({ accepted: true, messageId: 'mid-late' }),
    );

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】通信エラーで途中挿入に失敗した場合は、届いていないので通常送信で 1 回送り直すことを検証する。
  it('resubmits a legacy admission after a transport failure', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockRejectedValue(
      new Error('connection lost'),
    );
    mount('responding', actions);

    act(() => latest.enqueuePrompt('do not lose me'));
    await act(async () => {});

    expect(actions.submitPrompt).toHaveBeenCalledWith(
      'do not lose me',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
    expect(actions.submitPrompt).toHaveBeenCalledOnce();
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'do not lose me', serverState: 'submitting' },
    ]);
  });

  // 【補足】受理済みメッセージを削除すると、デーモンの途中挿入キューからも removeMidTurnMessage で消すことを検証する。
  it('deletes an accepted message from the daemon queue', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-delete',
    });
    vi.mocked(actions.removeMidTurnMessage).mockResolvedValue({
      removed: true,
    });
    mount('responding', actions);

    act(() => latest.enqueuePrompt('删除我'));
    await act(async () => {});
    await act(async () => latest.removeQueuedPrompt(1));

    expect(actions.removeMidTurnMessage).toHaveBeenCalledWith('mid-delete', {
      sessionId: 'session-1',
    });
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】編集は「デーモンから削除 → 成功したら入力欄に戻す」の順で行うことを検証する。
  it('edits by removing the daemon message before restoring the composer', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-edit',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { editor } = mount('responding', actions);

    act(() => latest.enqueuePrompt('修改我'));
    await act(async () => {});
    let editPromise!: Promise<void>;
    act(() => {
      editPromise = latest.editQueuedPrompt(1);
    });
    await act(async () => {});

    // Restoration must WAIT for the daemon removal: handing the composer back
    // while the message is still queued would let the user resubmit a message
    // that remains in the mid-turn queue.
    // 入力欄への復元はデーモンでの削除完了を「待つ」必要がある。メッセージがキューに残ったまま入力欄を返すと、
    // ユーザーが再送信でき、途中挿入キューにあるメッセージと二重になってしまう。
    expect(editor.setText).not.toHaveBeenCalled();
    expect(actions.removeMidTurnMessage).toHaveBeenCalledWith('mid-edit', {
      sessionId: 'session-1',
    });

    await act(async () => {
      removal.resolve({ removed: true });
      await editPromise;
    });

    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).toHaveBeenCalledWith('修改我');
    expect(editor.focus).toHaveBeenCalled();
  });

  // 【補足】編集中に同じセッションへの再アタッチ（所有者交代）が起きても、削除成功後に 1 回だけ入力欄へ戻すことを検証する。
  it('restores an edited prompt after a same-id attachment replacement', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-edit',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { editor, render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('修改后保留'));
    await act(async () => {});
    let editPromise!: Promise<void>;
    act(() => {
      editPromise = latest.editQueuedPrompt(1);
    });
    render('responding', 'session-1', true);
    await act(async () => {
      removal.resolve({ removed: true });
      await editPromise;
    });

    expect(editor.setText).toHaveBeenCalledWith('修改后保留');
    expect(editor.setText).toHaveBeenCalledOnce();
    expect(editor.focus).toHaveBeenCalled();
  });

  // 【補足】編集中に別セッションへ切り替えても、削除成功後に本文を入力欄へ戻すことを検証する。
  it('restores an edited prompt when switching to a different session', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-cross-session-edit',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { editor, render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('切换后保留'));
    await act(async () => {});
    let editPromise!: Promise<void>;
    act(() => {
      editPromise = latest.editQueuedPrompt(1);
    });
    render('responding', 'session-2', true);
    await act(async () => {
      removal.resolve({ removed: true });
      await editPromise;
    });

    expect(editor.setText).toHaveBeenCalledWith('切换后保留');
    expect(editor.setText).toHaveBeenCalledOnce();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】別セッションへ移った後に削除が間に合わなかった（removed:false = サーバーに残っている）場合は、二重送信を避けるため入力欄に戻さない。
  it('does not restore an edited prompt when cross-session removal loses', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-cross-session-edit-lost',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { editor, render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('仍在服务端'));
    await act(async () => {});
    let editPromise!: Promise<void>;
    act(() => {
      editPromise = latest.editQueuedPrompt(1);
    });
    render('responding', 'session-2', true);
    expect(editor.setText).not.toHaveBeenCalled();
    await act(async () => {
      removal.resolve({ removed: false });
      await editPromise;
    });

    expect(editor.setText).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】ターン中に削除が負けた（removed:false）場合は行を残して失敗フラグを付け、アイドル時に再送せず消すことを検証する。
  it('keeps the row when removal loses the race with drain or idle', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-race',
    });
    vi.mocked(actions.removeMidTurnMessage).mockResolvedValue({
      removed: false,
    });
    const { render, reportError } = mount('responding', actions);

    act(() => latest.enqueuePrompt('竞态消息'));
    await act(async () => {});
    await act(async () => latest.removeQueuedPrompt(1));

    // An active-turn rejection parks the row with a `delete` failed-action flag
    // (cleared of the in-flight marker) so the idle pass drops it without
    // resending.
    // ターン中に削除が拒否されたら、行に `delete` の失敗アクションフラグを付けて保留する（処理中マーカーは外す）。
    // これによりアイドル時の処理が再送せずに行を消す。
    expect(latest.queuedPrompts).toMatchObject([
      {
        text: '竞态消息',
        midTurnState: 'queued',
        isRemoving: false,
        midTurnFailedAction: 'delete',
      },
    ]);
    expect(reportError).toHaveBeenCalled();

    render('idle');
    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】ターン中の編集が失敗した行は、アイドル時に再送せず本文を入力欄に戻すことを検証する。
  it('restores a failed active-turn edit at idle without resending', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-active-edit',
    });
    vi.mocked(actions.removeMidTurnMessage).mockResolvedValue({
      removed: false,
    });
    const { editor, render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('稍后编辑'));
    await act(async () => {});
    await act(async () => latest.editQueuedPrompt(1));

    expect(editor.setText).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { midTurnFailedAction: 'edit' },
    ]);

    render('idle');
    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).toHaveBeenCalledWith('稍后编辑');
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】削除要求が応答待ちの間にアイドルになっても、すぐに再送などを決めず削除の結果を待つことを検証する。
  it('waits for a pending delete before handling the turn becoming idle', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-idle-delete',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('删除竞态'));
    await act(async () => {});
    act(() => latest.removeQueuedPrompt(1));
    render('idle');

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    await act(async () => removal.resolve({ removed: true }));

    expect(latest.queuedPrompts).toEqual([]);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】アイドルとのレースで削除が負けても（removed:false）、ユーザーは削除を望んだので再送しない。
  it('does not resend after a pending delete loses the idle race', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-idle-fallback',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('保留竞态'));
    await act(async () => {});
    act(() => latest.removeQueuedPrompt(1));
    render('idle');
    await act(async () => removal.resolve({ removed: false }));

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】アイドルとのレースで編集の削除が負けた場合は、再送せず本文をローカルに入力欄へ戻す。
  it('restores an edit locally without resending when removal loses the idle race', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-idle-edit',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { editor, render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('编辑竞态'));
    await act(async () => {});
    let editPromise!: Promise<void>;
    act(() => {
      editPromise = latest.editQueuedPrompt(1);
    });
    render('idle');
    await act(async () => {
      removal.resolve({ removed: false });
      await editPromise;
    });

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).toHaveBeenCalledWith('编辑竞态');
  });

  // 【補足】アイドル時に削除要求が通信エラーになっても、削除された行を再送しない。
  it('does not resend a deleted message after an idle transport failure', async () => {
    const { actions } = createActions();
    const removal = deferred<{ removed: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-idle-error',
    });
    vi.mocked(actions.removeMidTurnMessage).mockReturnValue(removal.promise);
    const { render } = mount('responding', actions);

    act(() => latest.enqueuePrompt('删除失败竞态'));
    await act(async () => {});
    act(() => latest.removeQueuedPrompt(1));
    render('idle');
    await act(async () => removal.reject(new Error('network failed')));

    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】アイドル時の入力、画像付き、スラッシュコマンド、入力アノテーション付きは途中挿入を使わず通常送信（submitPrompt）になることを検証する。
  it('keeps idle, image, and command submissions on the ordinary path', () => {
    const { actions } = createActions();
    const { render } = mount('idle', actions);

    act(() => latest.enqueuePrompt('普通消息'));
    expect(actions.submitPrompt).toHaveBeenCalledTimes(1);
    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();

    render('responding');
    act(() => latest.enqueuePrompt('图片', [{ data: 'x', media_type: 'x' }]));
    act(() => latest.enqueuePrompt('/help'));
    act(() =>
      latest.enqueuePrompt('@file.ts fix', undefined, undefined, undefined, [
        {
          type: 'reference',
          start: 0,
          end: 7,
          text: '@file.ts',
          reference: { id: 'ref-1' },
        },
      ]),
    );

    expect(actions.submitPrompt).toHaveBeenCalledTimes(4);
    expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
  });

  // 【補足】全消去では、送信中の通常行は捨てるが、デーモン側にある受理済み途中挿入行は残し、削除要求も出さないことを検証する。
  it('retains mid-turn rows and drops in-flight pending admissions on clear', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-1',
    });
    const { render } = mount('idle', actions);

    act(() => latest.enqueuePrompt('普通排队'));
    render('responding');
    act(() => latest.enqueuePrompt('中途消息'));
    await act(async () => {});

    expect(latest.queuedPrompts).toHaveLength(2);

    act(() => latest.clearQueuedPrompts());

    expect(latest.queuedPrompts).toMatchObject([
      { text: '中途消息', midTurnState: 'queued', midTurnMessageId: 'mid-1' },
    ]);
    expect(actions.removeMidTurnMessage).not.toHaveBeenCalled();
  });

  // 【補足】送信中の 2 件のうち 1 件だけ削除すると、その要求だけ中断（signal.aborted）される。
  // 中断後に返った応答（removedAfterAbort）で行が復活せず、残った行は正しく紐付くことを検証する。
  it('cancels only the selected in-flight submission and does not resurrect its late admission', async () => {
    const { actions, pendingSubmit } = createActions();
    const sibling = deferred<{ promptId: string }>();
    vi.mocked(actions.submitPrompt)
      .mockReturnValueOnce(pendingSubmit.promise)
      .mockReturnValueOnce(sibling.promise);
    vi.mocked(actions.getPendingPrompts).mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'kept-admission',
          text: 'keep this admission',
          state: 'queued',
        },
      ],
    });
    const { editor, reportError } = mount('responding', actions);
    const images = [{ data: 'eA==', media_type: 'image/png' }];

    act(() => latest.enqueuePrompt('cancel this admission', images));
    act(() => latest.enqueuePrompt('keep this admission', images));
    const calls = vi.mocked(actions.submitPrompt).mock.calls;
    act(() => latest.removeQueuedPrompt(1));

    expect(calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(calls[1]?.[1]?.signal?.aborted).toBe(false);
    expect(latest.queuedPrompts.map((prompt) => prompt.text)).toEqual([
      'keep this admission',
    ]);
    await act(async () => {
      pendingSubmit.resolve({
        promptId: 'removed-admission',
        removedAfterAbort: true,
      });
      sibling.resolve({ promptId: 'kept-admission' });
    });
    expect(latest.queuedPrompts).toMatchObject([
      { text: 'keep this admission', serverPromptId: 'kept-admission' },
    ]);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  // 【補足】登録前に中断（AbortError）された削除済みの行は、入力欄に戻さずエラー報告もしない（ユーザー自身の操作のため）。
  it('does not restore a deleted draft when cancellation aborts before admission', async () => {
    const { actions, pendingSubmit } = createActions();
    const { editor, reportError } = mount('idle', actions);
    act(() => latest.enqueuePrompt('cancel before upload completes'));
    act(() => latest.removeQueuedPrompt(1));
    await act(async () => {
      pendingSubmit.reject(new DOMException('Aborted', 'AbortError'));
    });
    expect(latest.queuedPrompts).toEqual([]);
    expect(editor.setText).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  // 【補足】リリースチェーンで順番待ちの行を削除したら、前の登録完了後もその行は送信されないことを検証する。
  it('does not dispatch a deleted row waiting for an earlier release-chain admission', async () => {
    const { actions, pendingSubmit } = createActions();
    const { render } = mount('idle', actions, true, false, false, true);
    act(() => latest.enqueuePrompt('first held prompt'));
    act(() => latest.enqueuePrompt('second held prompt'));
    render('idle', undefined, false, false, false);
    await act(async () => {});
    expect(actions.submitPrompt).toHaveBeenCalledTimes(1);
    expect(latest.queuedPrompts[1]?.serverState).toBe('submitting');
    act(() => latest.removeQueuedPrompt(2));
    await act(async () =>
      pendingSubmit.resolve({ promptId: 'first-admission' }),
    );
    expect(actions.submitPrompt).toHaveBeenCalledTimes(1);
    expect(latest.queuedPrompts.some((prompt) => prompt.id === 2)).toBe(false);
  });

  // 【補足】送信中の行を消去した後、サーバーが中断後の後始末（removedAfterAbort）を確認する応答を返しても、行が復活しないことを検証する。
  it('clears a submitting row after the server confirms abort cleanup', async () => {
    const { actions, pendingSubmit } = createActions();
    mount('responding', actions);

    act(() =>
      latest.enqueuePrompt('clear me', [
        { data: 'eA==', media_type: 'image/png' },
      ]),
    );
    act(() => latest.clearQueuedPrompts());
    expect(latest.queuedPrompts).toEqual([]);

    await act(async () => {
      pendingSubmit.resolve({
        promptId: 'server-cleared',
        removedAfterAbort: true,
      });
      await Promise.resolve();
    });

    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】editLastQueuedPrompt（↑キーなどで最後の行を編集する操作）でも、途中挿入行をデーモンから削除して入力欄へ戻すことを検証する。
  it('edits the last mid-turn row via editLastQueuedPrompt', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-1',
    });
    vi.mocked(actions.removeMidTurnMessage).mockResolvedValue({
      removed: true,
    });
    const { editor } = mount('responding', actions);

    act(() => latest.enqueuePrompt('编辑最后'));
    await act(async () => {});

    act(() => latest.editLastQueuedPrompt());
    await act(async () => {});

    expect(actions.removeMidTurnMessage).toHaveBeenCalledWith('mid-1', {
      sessionId: 'session-1',
    });
    expect(editor.setText).toHaveBeenCalledWith('编辑最后');
    expect(latest.queuedPrompts).toEqual([]);
  });

  // 【補足】途中挿入の受理待ち中は編集できないが、キー入力は消費（true）して他の処理（入力履歴など）に流さないことを検証する。
  it('consumes the keypress without editing while mid-turn is submitting', () => {
    const { actions } = createActions();
    const admission = deferred<{ accepted: boolean; messageId?: string }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(admission.promise);
    mount('responding', actions);

    act(() => latest.enqueuePrompt('正在提交'));

    const consumed = latest.editLastQueuedPrompt();
    expect(consumed).toBe(true);
    expect(actions.removeMidTurnMessage).not.toHaveBeenCalled();
  });

  // 【補足】canMutateMidTurn=false のデーモンには削除要求を送らず、行もそのまま残すことを検証する。
  it('does not send a mid-turn delete when the daemon lacks the mutation capability', async () => {
    const { actions } = createActions();
    vi.mocked(actions.enqueueMidTurnMessage).mockResolvedValue({
      accepted: true,
      messageId: 'mid-1',
    });
    const { editor } = mount('responding', actions, false);

    act(() => latest.enqueuePrompt('无能力'));
    await act(async () => {});

    // The keyboard path consumes the keypress but must not hit a route the
    // daemon doesn't advertise (an older daemon answers the DELETE with a 404).
    // キーボード操作の経路でもキー入力は消費するが、デーモンが広告していないルートを叩いてはならない（古いデーモンは DELETE に 404 を返す）。
    const consumed = latest.editLastQueuedPrompt();
    await act(async () => {});

    expect(consumed).toBe(true);
    expect(actions.removeMidTurnMessage).not.toHaveBeenCalled();
    expect(editor.setText).not.toHaveBeenCalled();
    expect(latest.queuedPrompts).toMatchObject([
      { text: '无能力', midTurnState: 'queued' },
    ]);
  });
});

// 【補足】書き込み禁止（writer fence）中に拒否された途中挿入を、禁止が解けるまで送らずに保持し、解除後に送ることを検証する。
describe('useQueuedPrompts writer-blocked recovery', () => {
  it('holds a rejected mid-turn draft until the writer fence clears', async () => {
    const { actions } = createActions();
    const enqueue = deferred<{ accepted: boolean }>();
    vi.mocked(actions.enqueueMidTurnMessage).mockReturnValueOnce(
      enqueue.promise,
    );
    const { render } = mount('responding', actions, true, false, false);
    act(() => latest.enqueuePrompt('queued follow-up'));
    render('idle', 'session-1', false, true);
    await act(async () => enqueue.resolve({ accepted: false }));
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    render('idle', 'session-1', false, true);
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    render('idle', 'session-1', true, false);
    expect(actions.submitPrompt).toHaveBeenCalledOnce();
  });
});

// 【補足】以下はランタイム停止（runtimeStopped）関連のテスト。ユーザーが明示的にランタイムを止めた場合、
// 保持していたプロンプトを再開後に勝手に再実行してはならない（停止前の意図とずれるため）。
// 停止で保持キューは空になり、再開しても送信・挿入・削除要求は出ないことを検証する。
it('does not resubmit locally held prompts after an explicit runtime stop and resume', () => {
  const { actions } = createActions();
  const { render } = mount('idle', actions, true, true, false, true);
  act(() => latest.enqueuePrompt('do not silently rerun'));
  expect(latest.queuedPrompts).toHaveLength(1);
  render('idle', 'session-1', true, false, true, '/workspace', true);
  expect(latest.queuedPrompts).toHaveLength(0);
  render('idle', 'session-1', true, false, false, '/workspace', false);
  expect(actions.submitPrompt).not.toHaveBeenCalled();
  expect(actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
  expect(actions.removePendingPrompt).not.toHaveBeenCalled();
});

// 【補足】同じワークスペースの別セッションに退避していたキューも停止で無効化（fence）され、
// 戻ったときに再送されず本文が入力欄に戻されることを検証する。
it('runtime stop fences sibling session stash in same workspace', async () => {
  const { actions } = createActions();
  const { editor, render } = mount(
    'responding',
    actions,
    true,
    true,
    false,
    true,
  );
  act(() => latest.enqueuePrompt('sibling text from before runtime stop'));
  render('responding', 'session-2', true, false, true);
  expect(latest.queuedPrompts).toEqual([]);
  render('idle', 'session-2', true, false, true, '/workspace', true);
  render('idle', 'session-2', true, false, false, '/workspace', false);
  render('idle', 'session-1', true, false, false, '/workspace', false);
  await act(async () => {
    await Promise.resolve();
  });
  expect(actions.submitPrompt).not.toHaveBeenCalled();
  expect(editor.setText).toHaveBeenCalledWith(
    'sibling text from before runtime stop',
  );
});
// 【補足】停止時に受理待ちだった途中挿入メッセージは、キューから外して本文を入力欄に戻すことを検証する。
it('runtime stop returns unaccepted mid-turn text to composer', () => {
  const { actions } = createActions();
  vi.mocked(actions.enqueueMidTurnMessage).mockReturnValue(
    new Promise(() => undefined),
  );
  const { editor, render } = mount('responding', actions);
  act(() => latest.enqueuePrompt('unaccepted before runtime stop'));
  expect(latest.queuedPrompts).toHaveLength(1);
  render('responding', 'session-1', true, false, false, '/workspace', true);
  expect(latest.queuedPrompts).toEqual([]);
  expect(editor.setText).toHaveBeenCalledWith('unaccepted before runtime stop');
});

// 【補足】停止したのは別ワークスペース（/other）なので、/workspace の保持キューは無効化されず、戻ったら通常どおり送られることを検証する。
it('preserves another workspace held queue when switching into a stopped workspace', async () => {
  const { actions } = createActions();
  const { render } = mount('responding', actions, true, true, false, true);
  act(() => latest.enqueuePrompt('unaffected workspace draft'));
  render('idle', 'session-2', true, false, false, '/other', true);
  render('idle', 'session-1', true, false, false, '/workspace', false);
  await act(async () => {});
  expect(actions.submitPrompt).toHaveBeenCalledOnce();
});

// 【補足】cwd 未解決のうちに書かれた退避も、そのワークスペースの停止と一緒に無効化されることを検証する。
it('runtime stop fences a stash written before the workspace cwd resolved', async () => {
  const { actions } = createActions();
  const { editor, render } = mount(
    'idle',
    actions,
    true,
    true,
    false,
    true,
    null,
  );
  act(() => latest.enqueuePrompt('queued before stop, cwd unresolved'));
  expect(latest.queuedPrompts).toHaveLength(1);
  // Switch away while the cwd is still unresolved: the stash keys as
  // `\u0000session-1`.
  // cwd が未解決のまま別セッションへ移るので、退避のキーは `\u0000session-1`（空の cwd + NUL + セッション ID）になる。
  render('idle', 'session-2', true, false, true, null);
  expect(latest.queuedPrompts).toHaveLength(0);
  // The cwd resolves and the stop is observed; the unresolved-cwd stash
  // belongs to the stopped workspace and must be fenced with it.
  // cwd が解決し停止が観測される。cwd 未解決時の退避も停止したワークスペースに属するので、一緒に無効化しなければならない。
  render('idle', 'session-2', true, false, true, '/workspace', true);
  render('idle', 'session-2', true, false, true, '/workspace', false);
  render('idle', 'session-1', true, false, false, '/workspace', false);
  await act(async () => {
    await Promise.resolve();
  });
  expect(actions.submitPrompt).not.toHaveBeenCalled();
  expect(editor.setText).toHaveBeenCalledWith(
    'queued before stop, cwd unresolved',
  );
});

// 【補足】cwd の解決と停止が同じ所有者変更で起きた場合でも、表示中のキュー（未解決 cwd のキーで退避される）が無効化されることを検証する。
it('runtime stop fences the live queue stashed while the workspace cwd is unresolved', async () => {
  const { actions } = createActions();
  const { editor, render } = mount(
    'idle',
    actions,
    true,
    true,
    false,
    true,
    null,
  );
  act(() => latest.enqueuePrompt('queued before cwd resolved'));
  // The cwd resolves and the stop is observed in the same owner change: the
  // departure stash is written under the unresolved-cwd key.
  // cwd の解決と停止の観測が同じ所有者変更で起きる。離脱時の退避は未解決 cwd のキーで書かれる。
  render('idle', 'session-1', false, false, true, '/workspace', true);
  expect(latest.queuedPrompts).toEqual([]);
  render('idle', 'session-1', false, false, false, '/workspace', false);
  await act(async () => {
    await Promise.resolve();
  });
  expect(actions.submitPrompt).not.toHaveBeenCalled();
  expect(editor.setText).toHaveBeenCalledWith('queued before cwd resolved');
});

// 【補足】ネイティブキューを持たずストリーミング送信だけを提供するホスト（canQueryPendingPrompts=false）の再現テスト。
// 非対応エンドポイントを試し打ち（probe）せず、sendPrompt でローカルキューを解放することを検証する。
describe('upstream streaming-only transport reproduction', () => {
  it('does not probe an unsupported native pending endpoint', async () => {
    const { actions } = createActions();
    vi.mocked(actions.getPendingPrompts).mockRejectedValue(
      new Error('native pending prompts unsupported'),
    );
    mount(
      'responding',
      actions,
      false,
      true,
      false,
      false,
      '/workspace',
      false,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(actions.getPendingPrompts).not.toHaveBeenCalled();
  });

  it('releases a local message through the supported streaming prompt action', async () => {
    const { actions } = createActions();
    actions.sendPrompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
    vi.mocked(actions.submitPrompt).mockRejectedValue(
      new DaemonHttpError(404, {}, 'native queue unsupported'),
    );
    const { render } = mount(
      'responding',
      actions,
      false,
      true,
      false,
      true,
      '/workspace',
      false,
    );
    act(() => latest.enqueuePrompt('queued question'));
    await act(async () => {
      render('idle', 'session-1', false, false, false);
      await Promise.resolve();
    });
    expect(actions.submitPrompt).not.toHaveBeenCalled();
    expect(actions.sendPrompt).toHaveBeenCalledWith(
      'queued question',
      expect.anything(),
    );
  });
});
