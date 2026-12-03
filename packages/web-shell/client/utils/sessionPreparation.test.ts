import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAndAttachSessionForPrompt } from './sessionPreparation';

// 【補足】このファイルの役割: utils/sessionPreparation.ts の createAndAttachSessionForPrompt() のテスト。
// セッションがない状態で最初のプロンプトを送ったとき（App.tsx の送信処理）に、
// デーモン上に新しいセッションを作り、画面に接続（attach）し、モデル等の設定を反映する一連の準備処理。
// 基本の順序:
//   1. createSession（承認モード・ワークスペース・ブランチ・起動設定などを作成リクエストに同梱）
//   2. onSessionCreated コールバック（呼び出し側の準備。30 秒でタイムアウト）
//   3. attachSession（画面の接続をこのセッションに切り替える）
//   4. setModel → setReasoningEffort → Plan モード有効化（必要な場合のみ）
// 失敗時の後始末（releaseSession: デーモン側の解放、clearSession: 画面の接続解除）と、
// 処理中にユーザーが別セッションへ移動した場合（現在のセッション ID が変わる）の扱いを重点的に検証する。
// 末尾の createDeferred は「外から resolve できる Promise」を作るヘルパーで、非同期処理の途中で止めて
// 状況を変えるために使う。

// 【補足】Parameters<typeof f>[0] は「関数 f の第 1 引数の型」を取り出す TypeScript のユーティリティ型。
type CreateSessionArgs = Parameters<typeof createAndAttachSessionForPrompt>[0];
const sessionResult = { sessionId: 'session-1' };
const modelResult = { model: 'qwen3' };

// 【補足】偽タイマー（vi.useFakeTimers）を使うテストの後で、必ず本物のタイマーに戻す。
afterEach(() => vi.useRealTimers());

// 【補足】セッション操作群（sessionActions）のモックを作る。既定ではすべて成功し、overrides で個別に差し替える。
function createActions(
  overrides: Partial<CreateSessionArgs['sessionActions']> = {},
): CreateSessionArgs['sessionActions'] {
  return {
    createSession: vi.fn(async () => sessionResult),
    attachSession: vi.fn(async () => {}),
    clearSession: vi.fn(async () => {}),
    releaseSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => modelResult),
    setReasoningEffort: vi.fn(async () => {}),
    ...overrides,
  };
}

// 【補足】getCurrentSessionId を省略可能にしたラッパー。既定では「現在のセッション = 作成した session-1」
// （＝ユーザーが途中で移動していない）状態になる。Omit<T, K> は T から K を除いた型、
// Partial<Pick<T, K>> は K だけを省略可能にした型で、& でそれらを合成している。
function prepareSession(
  args: Omit<CreateSessionArgs, 'getCurrentSessionId'> &
    Partial<Pick<CreateSessionArgs, 'getCurrentSessionId'>>,
) {
  return createAndAttachSessionForPrompt({
    getCurrentSessionId: () => sessionResult.sessionId,
    ...args,
  });
}

describe('createAndAttachSessionForPrompt', () => {
  it('folds the approval mode into createSession and applies the model after attach', async () => {
    const order: string[] = [];
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setModel: vi.fn(async () => {
        order.push('model');
        return modelResult;
      }),
    });

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3',
      modeId: 'yolo',
      workspaceCwd: '/ws/secondary',
    });

    // Approval mode rides along with creation — no follow-up round-trip.
    // 承認モードは作成リクエストに同梱される — 後から追加の往復通信はしない。
    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: '/ws/secondary',
      approvalMode: 'yolo',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    // Model is still a post-create call, sequenced after attach.
    // モデルは依然として作成後の呼び出しで、attach の後に実行される。
    expect(order).toEqual(['create', 'attach', 'model']);
    expect(actions.setModel).toHaveBeenCalledWith('qwen3');
  });

  // 【補足】起動設定（startupConfig）で作成時にモデルを指定し、デーモンが modelApplied: true（適用済み）を
  // 返した場合は、後から setModel を呼ばない（二重設定を避ける）。
  it('sends the authenticated draft model with the create request', async () => {
    const actions = createActions({
      createSession: vi.fn(async () => ({
        ...sessionResult,
        modelApplied: true,
      })),
    });
    const startupConfig = { modelServiceId: 'qwen3.8-max(qwen-subscription)' };
    await prepareSession({
      sessionActions: actions,
      startupConfig,
    });
    expect(actions.createSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ startupConfig }),
    );
    expect(actions.setModel).not.toHaveBeenCalled();
  });

  // 【補足】Plan モードは作成時の承認モード（yolo）とは別に、attach 後に setApprovalMode で
  // 「実行権限 yolo のまま planMode: true」として有効化する（planMode.ts の「Plan は権限ではない」設計と対応）。
  it('enables Plan with the selected execution permission after attach', async () => {
    const order: string[] = [];
    const actions = createActions({
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setApprovalMode: vi.fn(async () => {
        order.push('plan');
        return { mode: 'plan' };
      }),
    });
    await prepareSession({
      sessionActions: actions,
      modeId: 'yolo',
      planMode: true,
    });
    expect(actions.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ approvalMode: 'yolo' }),
    );
    expect(actions.setApprovalMode).toHaveBeenCalledWith('yolo', {
      planMode: true,
    });
    expect(order).toEqual(['attach', 'plan']);
  });

  // 【補足】Plan の有効化が拒否された（例外）、または応答のモードが plan でなく確認できない場合は、
  // ユーザーの意図（計画のみ）と違うモードでプロンプトが実行される危険があるため、セッションを解放して失敗させる。
  it.each(['rejected', 'unconfirmed'])(
    'releases the new session if Plan is %s',
    async (failure) => {
      const actions = createActions({
        setApprovalMode: vi.fn(async () => {
          if (failure === 'rejected') throw new Error('Denied');
          return { mode: 'yolo' };
        }),
      });
      await expect(
        prepareSession({
          sessionActions: actions,
          modeId: 'yolo',
          planMode: true,
          warn: vi.fn(),
        }),
      ).rejects.toThrow();
      expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
      expect(actions.clearSession).toHaveBeenCalled();
    },
  );

  // 【補足】モデル設定中にユーザーが別セッション（session-2）を選んだ場合、そのセッションに Plan を
  // 誤って適用しない。作成した session-1 は解放するが、clearSession（画面の接続解除）は今表示中の
  // session-2 を壊してしまうので呼ばない。
  it('does not enable Plan on a session selected during model preparation', async () => {
    let currentSession = 'session-1';
    const actions = createActions({
      setModel: vi.fn(async () => {
        currentSession = 'session-2';
        return modelResult;
      }),
      setApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
    });
    await expect(
      prepareSession({
        sessionActions: actions,
        modeId: 'yolo',
        modelId: 'qwen3',
        planMode: true,
        getCurrentSessionId: () => currentSession,
        warn: vi.fn(),
      }),
    ).rejects.toThrow('Session changed');
    expect(actions.setApprovalMode).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  // 【補足】独立セッション（standalone: ワークスペースに属さない）では、workspaceCwd・worktree・branch・
  // sourceType などワークスペース専用の項目を作成リクエストに含めない（'must-not-leak' が漏れないこと）。
  // モデルは modelServiceId として作成時に渡し、推論強度（reasoning effort）は persist: false（保存しない）で適用する。
  it('creates standalone sessions without workspace-only fields', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3.8-max(USE_OPENAI)',
      reasoningEffort: 'high',
      modeId: 'yolo',
      workspaceCwd: '/must-not-leak',
      sessionContext: { kind: 'standalone' },
      worktree: { slug: 'must-not-leak' },
      branch: { name: 'must-not-leak' },
      sessionSourceType: 'must-not-leak',
    });

    expect(actions.createSession).toHaveBeenCalledWith({
      sessionContext: { kind: 'standalone' },
      modelServiceId: 'qwen3.8-max(USE_OPENAI)',
      approvalMode: 'yolo',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(actions.setReasoningEffort).toHaveBeenCalledWith('high', {
      persist: false,
    });
  });

  // 【補足】次の 2 件は独立セッションで指定モデルが適用されなかった（modelApplied: false）場合:
  //   - 推論強度も指定していた → 別モデルに推論強度を適用するのは不正なので、解放して失敗させる
  //   - 推論強度なし → 既定モデルのまま使えるので、警告だけ出してセッションは残す
  it('releases the standalone session when the create landed on the wrong model with a reasoning effort bound', async () => {
    const warn = vi.fn();
    const actions = createActions({
      createSession: vi.fn(async () => ({
        sessionId: 'session-1',
        modelApplied: false,
      })),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max(USE_OPENAI)',
        reasoningEffort: 'high',
        sessionContext: { kind: 'standalone' },
        warn,
      }),
    ).rejects.toThrow(/was not applied to the standalone session/);

    expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
  });

  it('warns and keeps a standalone session that landed on the default model', async () => {
    const warn = vi.fn();
    const actions = createActions({
      createSession: vi.fn(async () => ({
        sessionId: 'session-1',
        modelApplied: false,
      })),
    });

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3.8-max(USE_OPENAI)',
      sessionContext: { kind: 'standalone' },
      warn,
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('agent default model'),
    );
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  // 【補足】推論強度はモデルごとの設定なので、必ずモデル設定の後に適用する（ワークスペースでは persist: true）。
  it('applies an explicit reasoning effort after the model and before resolving', async () => {
    const order: string[] = [];
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setModel: vi.fn(async () => {
        order.push('model');
        return modelResult;
      }),
      setReasoningEffort: vi.fn(async () => {
        order.push('reasoning');
      }),
    });

    await prepareSession({
      sessionActions: actions,
      modelId: 'qwen3.8-max',
      reasoningEffort: 'medium',
    });

    expect(order).toEqual(['create', 'attach', 'model', 'reasoning']);
    expect(actions.setReasoningEffort).toHaveBeenCalledWith('medium', {
      persist: true,
    });
  });

  // 【補足】明示的に指定した推論強度、またはそのためのモデル設定に失敗したら、セッションを解放・接続解除して
  // 失敗させる（fail closed）。指定と違う設定のまま実行するよりも安全側に倒す。
  it('releases and clears the session when an explicit reasoning effort cannot be applied', async () => {
    const error = new Error('reasoning failed');
    const warn = vi.fn();
    const actions = createActions({
      setReasoningEffort: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max',
        reasoningEffort: 'medium',
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to set reasoning effort:',
      error,
    );
  });

  it('fails closed when the target model cannot be set for an explicit reasoning effort', async () => {
    const error = new Error('model failed');
    const warn = vi.fn();
    const actions = createActions({
      setModel: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3.8-max',
        reasoningEffort: 'medium',
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to set model for new session:',
      error,
    );
  });

  // 【補足】未知の承認モードは作成リクエストに含めない（デーモンの既定に任せる）。
  // undefined の workspaceCwd はキーとして残る点も toHaveBeenCalledWith で厳密に確認している。
  it('omits approvalMode when the mode is not a recognized daemon approval mode', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      modeId: 'not-a-mode',
    });

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  it('creates the session without a model call when no model is selected', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      modeId: 'plan',
    });

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      approvalMode: 'plan',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    expect(actions.setModel).not.toHaveBeenCalled();
  });

  // 【補足】接続状態の更新が追いついておらず現在のセッション ID がまだ undefined の場合は、
  // 「別セッションへ移動した」とはみなさず、通常どおり attach する。
  it('attaches without a callback while connection state catches up', async () => {
    const actions = createActions();

    await prepareSession({
      sessionActions: actions,
      getCurrentSessionId: () => undefined,
    });

    expect(actions.attachSession).toHaveBeenCalledOnce();
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  // 【補足】推論強度の指定がない場合、作成後のモデル切り替え失敗は致命的ではない。警告を出し、
  // 既定モデルのまま準備完了とする（上の fail closed のケースとの違いに注意）。
  it('warns but resolves when the post-create model switch fails', async () => {
    const order: string[] = [];
    const error = new Error('model failed');
    const warn = vi.fn();
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
      setModel: vi.fn(async () => {
        order.push('model');
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        modeId: 'yolo',
        warn,
      }),
    ).resolves.toEqual({});

    expect(order).toEqual(['create', 'attach', 'model']);
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to set model for new session:',
      error,
    );
  });

  it('propagates a create failure (fail-closed approval mode) without attaching or setting the model', async () => {
    // The daemon tears the session down and rejects `POST /session` when the
    // requested approval mode can't be applied at spawn. That rejection must
    // abort the whole flow — no session, no model call — rather than leaving a
    // half-created session in the wrong mode.
    //
    // 日本語
    // 要求された承認モードを起動時に適用できない場合、デーモンはセッションを破棄して
    // `POST /session` を拒否する。その拒否は処理全体を中止させなければならない —
    // セッションなし・モデル呼び出しなし — 誤ったモードの作りかけセッションを残してはいけない。
    const error = new Error('approval_mode_initialization_failed');
    const actions = createActions({
      createSession: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        modeId: 'yolo',
      }),
    ).rejects.toThrow(error);

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      approvalMode: 'yolo',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.setModel).not.toHaveBeenCalled();
    // Nothing was created client-side, so there is nothing to release/clear.
    // クライアント側では何も作られていないので、解放・接続解除するものもない。
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
  });

  // 【補足】attach に失敗したら、作成済みセッションを release → clear の順で後始末し、モデル設定は行わない。
  it('releases and clears the created session when attach fails', async () => {
    const order: string[] = [];
    const error = new Error('attach failed');
    const warn = vi.fn();
    const actions = createActions({
      releaseSession: vi.fn(async () => {
        order.push('release');
      }),
      clearSession: vi.fn(async () => {
        order.push('clear');
      }),
      attachSession: vi.fn(async () => {
        throw error;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        modeId: 'yolo',
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(order).toEqual(['release', 'clear']);
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to attach new session:',
      error,
    );
  });

  // 【補足】後始末（release / clear）自体も失敗した場合、それらは警告に記録するだけで、
  // 呼び出し元へは原因である attach のエラーを投げる（後始末のエラーで原因を隠さない）。
  it('preserves the original error when release and clear both fail', async () => {
    const attachError = new Error('attach failed');
    const releaseError = new Error('release failed');
    const clearError = new Error('clear failed');
    const warn = vi.fn();
    const actions = createActions({
      attachSession: vi.fn(async () => {
        throw attachError;
      }),
      releaseSession: vi.fn(async () => {
        throw releaseError;
      }),
      clearSession: vi.fn(async () => {
        throw clearError;
      }),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        warn,
      }),
    ).rejects.toThrow(attachError);

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to release unattached session:',
      releaseError,
    );
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to clear unattached session:',
      clearError,
    );
  });

  it('forwards workspaceCwd to createSession', async () => {
    const actions = createActions();
    await prepareSession({
      sessionActions: actions,
      workspaceCwd: '/ws/secondary',
    });
    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: '/ws/secondary',
      sourceType: 'default',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  // 【補足】VS Code 拡張などに埋め込まれた Web Shell から作ったセッションは sourceType で作成元を記録し、
  // 後で「どこから作られたセッションか」を区別できるようにする。
  it('records the host source type so embedded channels stay attributable', async () => {
    const actions = createActions();
    await prepareSession({
      sessionActions: actions,
      sessionSourceType: 'vscode',
    });
    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      sourceType: 'vscode',
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  // 【補足】Git ブランチ指定を作成リクエストに渡し、デーモンが実際に作ったブランチ情報（派生元 baseBranch 含む）を返す。
  it('forwards branch to createSession and returns the created branch', async () => {
    const actions = createActions({
      createSession: vi.fn(async () => ({
        ...sessionResult,
        branch: { name: 'feat/x', baseBranch: 'main' },
      })),
    });

    await expect(
      prepareSession({
        sessionActions: actions,
        branch: { name: 'feat/x' },
      }),
    ).resolves.toEqual({ branch: { name: 'feat/x', baseBranch: 'main' } });

    expect(actions.createSession).toHaveBeenCalledWith({
      workspaceCwd: undefined,
      sourceType: 'default',
      branch: { name: 'feat/x' },
      keepOnNavigation: true,
      navigationOutcome: { bound: true },
    });
  });

  // 【補足】onSessionCreated（非同期）の完了を待ってから attach すること。
  // コールバックを Deferred で止めておき、その間は attach されていないことを確認してから解放する。
  it('waits for onSessionCreated before attaching the session', async () => {
    const order: string[] = [];
    const callbackFinished = createDeferred<void>();
    const actions = createActions({
      createSession: vi.fn(async () => {
        order.push('create');
        return sessionResult;
      }),
      attachSession: vi.fn(async () => {
        order.push('attach');
      }),
    });

    const result = prepareSession({
      sessionActions: actions,
      onSessionCreated: vi.fn(async (sessionId) => {
        order.push(`callback:${sessionId}`);
        await callbackFinished.promise;
        order.push('callback-finished');
      }),
    });

    await vi.waitFor(() => {
      expect(order).toEqual(['create', 'callback:session-1']);
    });
    callbackFinished.resolve();
    await result;

    expect(order).toEqual([
      'create',
      'callback:session-1',
      'callback-finished',
      'attach',
    ]);
  });

  // 【補足】次の 2 件は「処理中にユーザーが session-2 へ移動した」ケース（attach 前 / attach 中）。
  // どちらも作成した session-1 だけを解放し、session-2 の表示を壊す clearSession は呼ばない。
  it('releases only the created session when the current session changes', async () => {
    let currentSessionId = 'session-1';
    const callbackFinished = createDeferred<void>();
    const actions = createActions();
    const warn = vi.fn();

    const result = prepareSession({
      sessionActions: actions,
      getCurrentSessionId: () => currentSessionId,
      onSessionCreated: () => callbackFinished.promise,
      warn,
    });
    await vi.waitFor(() => {
      expect(actions.createSession).toHaveBeenCalledOnce();
    });
    currentSessionId = 'session-2';
    callbackFinished.resolve();

    await expect(result).rejects.toThrow(
      'Session changed before attach: expected session-1, found session-2',
    );
    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] skipping clearSession: expected session-1, found session-2',
    );
  });

  it('does not set the model when the session changes during attach', async () => {
    let currentSessionId = 'session-1';
    const attachFinished = createDeferred<void>();
    const actions = createActions({
      attachSession: vi.fn(() => attachFinished.promise),
    });
    const warn = vi.fn();

    const result = prepareSession({
      sessionActions: actions,
      modelId: 'qwen3',
      getCurrentSessionId: () => currentSessionId,
      warn,
    });
    await vi.waitFor(() => {
      expect(actions.attachSession).toHaveBeenCalledOnce();
    });
    currentSessionId = 'session-2';
    attachFinished.resolve();

    await expect(result).rejects.toThrow(
      'Session changed while attaching: expected session-1, found session-2',
    );
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] skipping clearSession: expected session-1, found session-2',
    );
  });

  // 【補足】attach が新しいリクエストに取って代わられた（superseded の AbortError）場合は、
  // 後で接続し直せるようにセッションを解放せず残す（エラーはそのまま呼び出し元へ伝える）。
  it('keeps the created session when the attach is superseded by a newer request', async () => {
    const superseded = new DOMException(
      'Session load superseded by a newer request',
      'AbortError',
    );
    const actions = createActions({
      attachSession: vi.fn(() => Promise.reject(superseded)),
    });
    const warn = vi.fn();

    await expect(
      prepareSession({
        sessionActions: actions,
        warn,
      }),
    ).rejects.toBe(superseded);

    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] first-prompt preparation superseded; keeping session for later attach:',
      'session-1',
    );
  });

  // 【補足】onSessionCreated が失敗したら attach せず、作成済みセッションを後始末する。
  // 現在のセッション ID が undefined（接続状態の更新待ち）でも clear まで行う（次のテスト）。
  it('cleans up the created session when onSessionCreated rejects', async () => {
    const error = new Error('callback failed');
    const actions = createActions();
    const warn = vi.fn();

    await expect(
      prepareSession({
        sessionActions: actions,
        onSessionCreated: vi.fn(async () => {
          throw error;
        }),
        warn,
      }),
    ).rejects.toThrow(error);

    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
    expect(actions.setModel).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] failed to run onSessionCreated:',
      error,
    );
  });

  it('clears a rejected session while connection state catches up', async () => {
    const actions = createActions();

    await expect(
      prepareSession({
        sessionActions: actions,
        getCurrentSessionId: () => undefined,
        onSessionCreated: vi.fn(async () => {
          throw new Error('callback failed');
        }),
        warn: vi.fn(),
      }),
    ).rejects.toThrow('callback failed');

    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
  });

  // 【補足】onSessionCreated が永遠に終わらない場合、30 秒でタイムアウトして後始末する。
  // 偽タイマーで 29,999ms 進めた時点では何も起きず、あと 1ms 進めるとタイムアウトすることを境界値で確認。
  // result.catch で先にエラーを受け止めておくのは、未処理の Promise 拒否（unhandled rejection）警告を避けるため。
  it('cleans up when onSessionCreated times out', async () => {
    vi.useFakeTimers();
    const actions = createActions();

    const result = prepareSession({
      sessionActions: actions,
      onSessionCreated: () => new Promise<void>(() => {}),
      warn: vi.fn(),
    });
    const rejection = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(29_999);

    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).not.toHaveBeenCalled();
    expect(actions.clearSession).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(await rejection).toEqual(new Error('onSessionCreated timed out'));
    expect(actions.attachSession).not.toHaveBeenCalled();
    expect(actions.releaseSession).toHaveBeenCalledWith('session-1');
    expect(actions.clearSession).toHaveBeenCalledOnce();
  });

  // 【補足】作成中にユーザーが別画面へ移動したため、作られたセッションが画面に紐付かなかった（detached）場合。
  // このときは画面の接続（attachSession / clearSession）には一切触れず、作成時に返された
  // セッションクライアント経由でモデル・Plan・推論強度を設定し、呼び出し側に detachedSession として返す
  // （プロンプトはそのセッションへ直接送られる）。
  describe('detached creation (user navigated during create)', () => {
    // 【補足】作成されたセッションのクライアント（DaemonSessionClient 相当）の偽物。
    function createDetachedClient() {
      return {
        sessionId: 'session-1',
        clientId: 'client-1',
        setModel: vi.fn(async () => modelResult),
        setConfigOption: vi.fn(async () => ({})),
        updateMetadata: vi.fn(async () => ({})),
        close: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        client: {
          setSessionApprovalMode: vi.fn(async () => ({ mode: 'plan' })),
        },
      };
    }

    // 【補足】createSession が navigationOutcome.bound を false に書き換える＝「画面に紐付かなかった」ことを模擬する。
    // navigationOutcome は呼び出し側が渡す出力用オブジェクト（Java でいう out 引数のような使い方）。
    function createUnboundActions(
      client: ReturnType<typeof createDetachedClient>,
    ) {
      return createActions({
        createSession: vi.fn(async (options) => {
          if (options?.navigationOutcome) {
            options.navigationOutcome.bound = false;
          }
          return client;
        }),
      });
    }

    it('returns the unbound client without attaching or touching the connection', async () => {
      const client = createDetachedClient();
      const actions = createUnboundActions(client);
      const onSessionCreated = vi.fn();

      const result = await prepareSession({
        sessionActions: actions,
        modelId: 'qwen3',
        getCurrentSessionId: () => 'session-2',
        onSessionCreated,
      });

      expect(result.detachedSession).toBe(client);
      expect(actions.attachSession).not.toHaveBeenCalled();
      expect(actions.setModel).not.toHaveBeenCalled();
      expect(client.setModel).toHaveBeenCalledWith('qwen3');
      expect(onSessionCreated).toHaveBeenCalledWith(
        'session-1',
        client,
        client,
      );
      expect(actions.releaseSession).not.toHaveBeenCalled();
      expect(actions.clearSession).not.toHaveBeenCalled();
    });

    it('keeps the authenticated draft model when the created session is detached', async () => {
      const client = { ...createDetachedClient(), modelApplied: true };
      const actions = createUnboundActions(client);
      const startupConfig = {
        modelServiceId: 'qwen3.8-max(qwen-subscription)',
      };

      await prepareSession({
        sessionActions: actions,
        startupConfig,
        getCurrentSessionId: () => 'session-2',
      });

      expect(actions.createSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ startupConfig }),
      );
      expect(actions.attachSession).not.toHaveBeenCalled();
      expect(client.setModel).not.toHaveBeenCalled();
    });

    // 【補足】デーモンが起動設定（supportsSessionStartupConfig）に対応していれば、独立セッションの
    // モデルと推論強度は作成時の startupConfig に含まれるので、後から設定し直さない。
    it('keeps the startup effort when standalone creation is detached', async () => {
      const client = createDetachedClient();
      const actions = createUnboundActions(client);
      const modelId = 'qwen3.8-max(USE_OPENAI)';

      const result = await prepareSession({
        sessionActions: actions,
        modelId,
        reasoningEffort: 'none',
        supportsSessionStartupConfig: true,
        sessionContext: { kind: 'standalone' },
        getCurrentSessionId: () => 'session-2',
      });

      expect(actions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          startupConfig: { modelServiceId: modelId, reasoningEffort: 'none' },
        }),
      );
      expect(result.detachedSession).toBe(client);
      expect(client.setConfigOption).not.toHaveBeenCalled();
      expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    });

    it('applies Plan and reasoning through the created client', async () => {
      const client = createDetachedClient();
      const setApprovalMode = vi.fn(async () => ({ mode: 'plan' }));
      const actions = {
        ...createUnboundActions(client),
        setApprovalMode,
      };

      await prepareSession({
        sessionActions: actions,
        modeId: 'yolo',
        planMode: true,
        reasoningEffort: 'medium',
        getCurrentSessionId: () => 'session-2',
      });

      expect(client.client.setSessionApprovalMode).toHaveBeenCalledWith(
        'session-1',
        'yolo',
        { clientId: 'client-1', planMode: true },
      );
      expect(client.setConfigOption).toHaveBeenCalledWith(
        'reasoning_effort',
        'medium',
        { persist: true },
      );
      expect(setApprovalMode).not.toHaveBeenCalled();
      expect(actions.setReasoningEffort).not.toHaveBeenCalled();
    });

    // 【補足】detached 状態で準備に失敗したら、画面側の release/clear ではなくクライアントの close で解放する。
    it('releases through the created client when detached preparation fails', async () => {
      const client = createDetachedClient();
      client.setModel.mockRejectedValue(new Error('model failed'));
      const actions = createUnboundActions(client);

      await expect(
        prepareSession({
          sessionActions: actions,
          modelId: 'qwen3',
          reasoningEffort: 'medium',
          getCurrentSessionId: () => 'session-2',
          warn: vi.fn(),
        }),
      ).rejects.toThrow('model failed');

      expect(client.close).toHaveBeenCalledOnce();
      expect(actions.releaseSession).not.toHaveBeenCalled();
      expect(actions.clearSession).not.toHaveBeenCalled();
      expect(client.setConfigOption).not.toHaveBeenCalled();
    });
  });
});

// 【補足】Deferred パターン: Promise と、その resolve 関数を外に取り出して返す。
// テスト側が任意のタイミングで resolve() を呼べるので、非同期処理を途中で一時停止させられる
// （Java の CompletableFuture を手動で complete するのと同じ発想）。
function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
} {
  let resolve!: (value?: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = (value) => res(value as T | PromiseLike<T>);
  });
  return { promise, resolve };
}
