// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonConnectionState } from '../daemon/session/types';
import { I18nProvider } from '../i18n';
import { SessionRecoveryBanner } from './SessionRecoveryBanner';

// 【補足】このファイルの役割: SessionRecoveryBanner.tsx（中断されたターンの「続行」バナー）の
// 単体テスト。jsdom 上で React ルートを直接作って描画し、ボタンのクリックや window.confirm を
// 操作して、次の点を検証する:
// - 明示的なクリックまで続行しないこと、二重送信しないこと
// - キャンセル理由が記録されていない旧セッションでは確認ダイアログを出すこと
// - セッション（所有者）が切り替わった後に古い要求の結果を表示しないこと
// - 表示してはいけない条件（未接続・ストリーミング中・別セッション等）ではボタンを出さないこと
// daemon-react-sdk のフックはすべてモックし、テストから state を書き換えて状況を再現する。

// 【補足】vi.hoisted() は vi.mock() と同様にファイル先頭へ巻き上げられて実行されるため、
// モック工場関数（下の vi.mock）から参照できる共有状態を作るのに使う。
// state はテストごとに書き換える「疑似的なデーモン接続状態」:
// - connection: useConnection() が返す接続状態（context.recovery がバナー表示の根拠）
// - streaming: useStreamingState() の値（'idle' 以外ならバナーは出ない）
// - generation / recoveryGeneration: 所有者ガードの世代。増やすと「セッションが替わった」
//   「リカバリー状態が変わった」ことを表す
// - continueSession: actions.continueSession のモック
const state = vi.hoisted(() => ({
  connection: {} as DaemonConnectionState,
  streaming: 'idle',
  generation: 0,
  recoveryGeneration: 0,
  continueSession:
    vi.fn<(options?: { confirmCancellation?: string }) => Promise<void>>(),
}));

// 【補足】daemon-react-sdk のフックを差し替える。useDaemonSessionOwnerGuard の capture() は、
// 本物（client/daemon/session/DaemonSessionProvider.tsx）と同じく、取得時点の世代を覚えておき
// isCurrent() で「今も同じ世代か」を返す。includeRecovery 指定時はリカバリー世代も比較する。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => state.connection,
  useActions: () => ({ continueSession: state.continueSession }),
  useStreamingState: () => state.streaming,
  useDaemonSessionOwnerGuard: () => ({
    capture: (options?: { includeRecovery?: boolean }) => {
      const generation = state.generation;
      const recoveryGeneration = state.recoveryGeneration;
      return {
        isCurrent: () =>
          generation === state.generation &&
          (!options?.includeRecovery ||
            recoveryGeneration === state.recoveryGeneration),
      };
    },
  }),
}));

// 【補足】各テストは root・container を共有し、beforeEach で作り直す。
describe('SessionRecoveryBanner', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テストの初期状態: セッション session-a に接続済みで、前回のプロンプトが中断され
  // 続行可能（interrupted_prompt / canContinue: true）。つまり「続行」ボタンが出る状態から始める。
  beforeEach(() => {
    state.connection = {
      status: 'connected',
      sessionId: 'session-a',
      workspaceCwd: '/workspace',
      context: {
        v: 1,
        sessionId: 'session-a',
        workspaceCwd: '/workspace',
        state: {},
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      },
    };
    state.streaming = 'idle';
    state.generation = 0;
    state.recoveryGeneration = 0;
    state.continueSession.mockReset().mockResolvedValue(undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  // 【補足】I18nProvider で包んで描画するヘルパー。同じ root に再度呼ぶと再レンダーになる
  // （state を書き換えた後に呼び直して、フックの新しい戻り値を反映させる）。
  function render(blocked = false, language: 'en' | 'zh-CN' = 'en') {
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <SessionRecoveryBanner blocked={blocked} />
        </I18nProvider>,
      );
    });
  }

  // 【補足】描画しただけでは続行しない（自動再実行しない）こと、同じ act 内で 2 回クリックしても
  // continueSession は 1 回だけ呼ばれボタンが無効化されることを確認する。
  // 解決を保留した Promise を返させ、「実行中」の状態を作っている。
  // `let finish!:` の `!` は「代入前に使わない」と型チェッカーに伝える明確な代入アサーション。
  it('waits for an explicit click and prevents duplicate submissions', async () => {
    let finish!: () => void;
    state.continueSession.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render();
    expect(container.textContent).toContain('Continue execution');
    expect(state.continueSession).not.toHaveBeenCalled();
    const button = container.querySelector('button')!;
    act(() => {
      button.click();
      button.click();
    });
    expect(state.continueSession).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
    await act(async () => finish());
  });

  // 【補足】キャンセル理由が記録されていない旧形式の中断（cancellationConfirmationId あり）では、
  // 説明文とラベル「Confirm and continue」を出し、window.confirm で拒否されたら続行しない。
  // 承認されたら confirmCancellation にその ID だけを付けて continueSession を呼ぶことを確認する。
  it('asks before continuing a legacy cancellation and carries only its current identity', async () => {
    state.connection.context!.recovery!.kind = 'interrupted_turn';
    state.connection.context!.recovery!.cancellationConfirmationId =
      'legacy-daemon';
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render();
    expect(container.textContent).toContain('reason was not recorded');
    expect(container.textContent).toContain('Some tool results were not saved');
    expect(container.querySelector('button')?.textContent).toBe(
      'Confirm and continue',
    );
    await act(async () => container.querySelector('button')!.click());
    expect(confirm).toHaveBeenCalledWith(
      'This turn may have been stopped intentionally. Do you want to continue it?',
    );
    expect(state.continueSession).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => container.querySelector('button')!.click());
    expect(state.continueSession).toHaveBeenCalledExactlyOnceWith({
      confirmCancellation: 'legacy-daemon',
    });
    confirm.mockRestore();
  });

  // 【補足】確認ダイアログの表示中にリカバリー状態が入れ替わった（世代と ID が変わった）場合、
  // 古い中断に対して得た承認を新しい中断に流用せず、続行しないことを確認する。
  // confirm のモック内で状態を書き換えて「ダイアログ中の変化」を再現している。
  it('does not reuse a confirmation after the recovery identity changes', async () => {
    state.connection.context!.recovery!.cancellationConfirmationId =
      'old-cancellation';
    const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => {
      state.recoveryGeneration++;
      state.connection.context!.recovery!.cancellationConfirmationId =
        'new-cancellation';
      return true;
    });
    render();
    await act(async () => container.querySelector('button')!.click());
    expect(state.continueSession).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  // 【補足】中国語（zh-CN）表示で、ツール実行途中の中断メッセージと確認付きボタンが出ること、
  // 履歴が欠けている（degraded_history・続行不可）場合は案内文だけ出てボタンは出ないことを確認する。
  it('shows tool interruption in Chinese and history gaps without a button', () => {
    state.connection.context!.recovery = {
      kind: 'interrupted_turn',
      canContinue: true,
      cancellationConfirmationId: 'legacy-daemon',
    };
    render(false, 'zh-CN');
    expect(container.textContent).toContain('部分工具结果未保存');
    expect(container.textContent).toContain('未记录来源');
    expect(container.querySelector('button')?.textContent).toBe('确认并继续');
    state.connection.context!.recovery = {
      kind: 'degraded_history',
      canContinue: false,
    };
    render(false, 'zh-CN');
    expect(container.textContent).toContain('会话历史不完整');
    expect(container.querySelector('button')).toBeNull();
  });

  // 【補足】続行ボタンを出してはいけない条件の網羅テスト。it.each は配列の各要素で同じテストを
  // 繰り返し、%s がテスト名に埋め込まれる。条件ごとに state を 1 つだけ変えて、ボタンが無く
  // continueSession も呼ばれないことを確認する:
  // unsupported=recovery 情報なし（古いデーモン）、clean=中断なし、cancelled=続行不可、
  // busy=ストリーミング中、disconnected=未接続、loading=トランスクリプト読込中、
  // catching-up=追いつき中、wrong-session=コンテキストが別セッション、blocked=呼び出し側が抑止。
  it.each([
    'unsupported',
    'clean',
    'cancelled',
    'busy',
    'disconnected',
    'loading',
    'catching-up',
    'wrong-session',
    'blocked',
  ])('does not offer continuation when %s', (condition) => {
    if (condition === 'unsupported')
      state.connection.context!.recovery = undefined;
    if (condition === 'clean')
      state.connection.context!.recovery = {
        kind: 'clean',
        canContinue: false,
      };
    if (condition === 'cancelled')
      state.connection.context!.recovery!.canContinue = false;
    if (condition === 'busy') state.streaming = 'responding';
    if (condition === 'disconnected') state.connection.status = 'disconnected';
    if (condition === 'loading') state.connection.loadingTranscript = true;
    if (condition === 'catching-up') state.connection.catchingUp = true;
    if (condition === 'wrong-session')
      state.connection.context!.sessionId = 'other';
    render(condition === 'blocked');
    expect(container.querySelector('button')).toBeNull();
    expect(state.continueSession).not.toHaveBeenCalled();
  });

  // 【補足】続行要求の実行中に所有者（世代）が替わった場合、古い要求が後から失敗しても
  // その失敗を新しい表示に出さず、ボタンも実行中のまま固まらないことを確認する。
  // 'session-a' は同じ ID のまま再接続したケース、'session-b' は別セッションへの切替ケース。
  // useEffect による sessionId 変化時のリセットだけに頼らず、世代比較で守られていることを見る。
  it.each(['session-a', 'session-b'])(
    'clears an old attempt without showing its failure after replacing the owner with %s',
    async (sessionId) => {
      let fail!: (error: Error) => void;
      state.continueSession.mockReturnValue(
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
      );
      render();
      act(() => container.querySelector('button')!.click());
      state.generation++;
      state.connection.sessionId = sessionId;
      state.connection.context!.sessionId = sessionId;
      render();
      await act(async () => fail(new Error('old session failed')));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('button')?.disabled).toBe(false);
    },
  );

  // 【補足】デーモンが続行を受け付けた後、ターン実行中に起きたエラー（_daemonTurnError: true で
  // isDaemonTurnError() が真になるもの。例: モデルのレート制限）は「続行に失敗した」扱いにせず、
  // バナーに失敗表示を出さないことを確認する。
  it('does not report an admitted turn error as a continuation failure', async () => {
    state.continueSession.mockRejectedValue(
      Object.assign(new Error('Model rate limit'), { _daemonTurnError: true }),
    );
    render();
    await act(async () => container.querySelector('button')!.click());
    expect(state.continueSession).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('button')?.disabled).toBe(false);
  });

  // 【補足】原因不明の失敗（ネットワークエラー等）で、しかも失敗後にサーバー側が canContinue: false に
  // した場合、失敗メッセージを出したまま再試行ボタンは出さない。その失敗表示が次の遷移で消えることを
  // 確認する: owner-replaced=所有者の世代交代、new-activity=ストリーミングが一度始まった、
  // reconciled-clean / reconciled-interrupted=リカバリー状態が再取得され clean / 続行可能になった。
  // 続行可能に戻った場合のみボタンが再表示され、いずれの場合も自動で再送はしない。
  it.each([
    'owner-replaced',
    'new-activity',
    'reconciled-clean',
    'reconciled-interrupted',
  ])(
    'keeps an unknown failure visible without retry until %s',
    async (transition) => {
      state.continueSession.mockImplementation(async () => {
        state.connection.context!.recovery = {
          ...state.connection.context!.recovery!,
          canContinue: false,
        };
        throw new TypeError('Failed to fetch');
      });
      render();
      await act(async () => container.querySelector('button')!.click());
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'Could not continue the conversation.',
      );
      expect(container.querySelector('button')).toBeNull();
      expect(state.continueSession).toHaveBeenCalledOnce();

      if (transition === 'owner-replaced') {
        state.generation++;
      } else if (transition === 'new-activity') {
        state.streaming = 'responding';
        render();
        state.streaming = 'idle';
      } else {
        state.recoveryGeneration++;
        state.connection.context!.recovery = {
          kind:
            transition === 'reconciled-clean' ? 'clean' : 'interrupted_prompt',
          canContinue: transition === 'reconciled-interrupted',
        };
      }
      render();
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('button') !== null).toBe(
        transition === 'reconciled-interrupted',
      );
      expect(state.continueSession).toHaveBeenCalledOnce();
    },
  );
});
