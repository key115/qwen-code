import {
  DAEMON_APPROVAL_MODES,
  type DaemonApprovalMode,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionClient,
  ReasoningSelection,
  SessionStartupConfig,
} from '@qwen-code/sdk/daemon';
import { WEB_SHELL_SESSION_SOURCE_TYPE } from '../constants/sessions';

// 【補足】このファイルの役割: ユーザーがセッション未作成の状態で最初のプロンプトを送ったときに、
// 「デーモンに新しいセッションを作る → 接続（attach）する → モデル・承認モード・Plan・推論強度を設定する」
// までを 1 つの関数（createAndAttachSessionForPrompt）で行う。途中で失敗したら作ったセッションを片付ける。
// 呼び出し元: App.tsx（最初のプロンプト送信時）。isDaemonApprovalMode は App.tsx / components/ChatPane.tsx でも使う。
// 用語:
//   - attach: ブラウザ側の接続（SSE 等）を作成済みセッションに結び付けること
//   - standalone セッション: 特定のワークスペースに属さない単独セッション（モデル指定を作成時に行える）
//   - approval mode: ツール実行時にユーザー承認をどこまで求めるかのモード。Plan はその上に重ねる計画モード
//   - detached（未バインド）: 作成中にユーザーが別画面へ移動し、接続がこのセッションに結び付かなかった状態

// 【補足】onSessionCreated コールバックが応答しない場合に待つ上限（30 秒）。数値の `_` は桁区切り。

const SESSION_CREATED_CALLBACK_TIMEOUT_MS = 30_000;

// 【補足】createSession の結果。worktree/branch は Git の worktree・ブランチを作って開始した場合の情報、
// modelApplied は standalone 作成時にモデル指定が反映されたか（false なら既定モデルで動いている）。
// `DaemonSessionClient['updateMetadata']` はインデックスアクセス型で、そのメソッドの型だけを取り出している。
type CreatedPromptSession = {
  sessionId: string;
  worktree?: { slug: string; path: string; branch: string };
  branch?: { name: string; baseBranch: string };
  modelApplied?: boolean;
  updateMetadata?: DaemonSessionClient['updateMetadata'];
};

// 【補足】この関数が必要とするセッション操作の集合（App.tsx のセッション管理フックが実装を渡す）。
// テストではここをモックに差し替えられる（Java のインターフェースによる依存性注入と同じ発想）。
type PromptSessionActions = {
  createSession: (options?: {
    workspaceCwd?: string;
    getCurrentWorkspaceCwd?: () => string | undefined;
    sessionContext?: DaemonProductSessionContext;
    modelServiceId?: string;
    startupConfig?: SessionStartupConfig;
    approvalMode?: DaemonApprovalMode;
    sourceType?: string;
    worktree?: { slug?: string };
    branch?: { name: string };
    keepOnNavigation?: boolean;
    navigationOutcome?: { bound: boolean };
    sourceVersion?: number;
    getCurrentSourceVersion?: () => number;
  }) => Promise<CreatedPromptSession>;
  attachSession: () => Promise<void>;
  clearSession: () => Promise<void>;
  releaseSession: (sessionId: string) => Promise<void>;
  setApprovalMode?: (
    mode: DaemonApprovalMode,
    opts?: { planMode?: boolean },
  ) => Promise<{ mode: string }>;
  setModel: (modelId: string) => Promise<unknown>;
  setReasoningEffort: (
    value: ReasoningSelection,
    opts?: { persist?: boolean },
  ) => Promise<void>;
};

// 【補足】文字列がデーモンの承認モード名かを判定する型ガード。true なら mode を DaemonApprovalMode 型として扱える。
export function isDaemonApprovalMode(mode: string): mode is DaemonApprovalMode {
  return DAEMON_APPROVAL_MODES.includes(mode as DaemonApprovalMode);
}

// 【補足】「より新しいリクエストに取って代わられた」ことによる中断（AbortError）かを判定する。
// これは失敗ではなく、後続の操作が優先された（latest-wins）結果なので、後始末の扱いを変える。
function isSupersededSessionLoad(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === 'AbortError' &&
    error.message.includes('superseded by a newer request')
  );
}

// 【補足】最初のプロンプト用にセッションを作成・接続・設定する。処理の流れ:
//   1. createSession で作成。承認モード（と standalone ならモデル/推論強度）を作成リクエストに含め、
//      デーモン側で起動時に原子的に適用させる
//   2. onSessionAllocated / onSessionCreated（最大 30 秒）で呼び出し側に通知
//   3a. 作成中にユーザーが別画面へ移動していた（detached）場合: attach はせず、作成したクライアント
//       経由で直接モデル等を設定して返す（呼び出し側はそのクライアントでプロンプトを送る）
//   3b. 通常の場合: セッション ID が途中で変わっていないか確認しつつ attach し、モデル → Plan → 推論強度の順に設定
//   4. どこかで失敗したら、作成したセッションを解放（release / close）して例外を再送出する。
//      preparationStep はどの段階で失敗したかをログに出すための変数
// 引数はオブジェクトの分割代入（destructuring）で受け取る。`planMode = false` のように既定値も書ける。
export async function createAndAttachSessionForPrompt({
  sessionActions,
  modelId,
  startupConfig,
  supportsSessionStartupConfig,
  reasoningEffort,
  modeId,
  planMode = false,
  workspaceCwd,
  sessionContext,
  worktree,
  branch,
  sessionSourceType = WEB_SHELL_SESSION_SOURCE_TYPE,
  onSessionCreated,
  onSessionAllocated,
  getCurrentSessionId,
  getCurrentWorkspaceCwd,
  sourceVersion,
  getCurrentSourceVersion,
  warn = console.warn,
}: {
  sessionActions: PromptSessionActions;
  modelId?: string;
  startupConfig?: SessionStartupConfig;
  supportsSessionStartupConfig?: boolean;
  reasoningEffort?: ReasoningSelection;
  modeId?: string;
  planMode?: boolean;
  workspaceCwd?: string;
  sessionContext?: DaemonProductSessionContext;
  worktree?: { slug?: string };
  branch?: { name: string };
  /**
   * Creator attribution recorded on the session. Embedded hosts pass their own
   * value so their sessions stay distinguishable from browser Web Shell ones.
   *
   * 日本語
   * セッションに記録される作成元の属性。埋め込みホストは独自の値を渡すことで、
   * 自分のセッションをブラウザ版 Web Shell のセッションと区別できるようにする。
   */
  sessionSourceType?: string;
  /**
   * `detachedSession` is set when the user navigated away during creation:
   * the connection was never bound to the created session, so session-targeted
   * actions (rename, attach, settings) must go through this client instead.
   *
   * 日本語
   * `detachedSession` は、作成中にユーザーが別画面へ移動した場合に設定される: 接続は作成した
   * セッションに一度も結び付いていないので、そのセッション宛ての操作（名前変更、attach、設定）は
   * 代わりにこのクライアント経由で行う必要がある。
   */
  onSessionCreated?: (
    sessionId: string,
    detachedSession: DaemonSessionClient | undefined,
    createdSession: CreatedPromptSession,
  ) => Promise<void> | void;
  // 【補足】getCurrentSessionId: 現在 UI が表示しているセッション ID を返す。非同期処理の途中で
  // 別セッションに切り替わっていないかの確認に使う。sourceVersion / getCurrentSourceVersion は
  // 作成を始めた入力ドラフトの世代番号とその最新値を読む関数。daemon/session/actions.ts の createSession が
  // 「新しいドラフトが始まった＝ユーザーが移動した」の判定に使う（daemon/session/types.ts の説明を参照）。
  // warn はテストで差し替えられるよう注入可能にしたログ関数。
  onSessionAllocated?: (sessionId: string) => void;
  getCurrentSessionId: () => string | undefined;
  getCurrentWorkspaceCwd?: () => string | undefined;
  sourceVersion?: number;
  getCurrentSourceVersion?: () => number;
  warn?: (message?: unknown, ...optionalParams: unknown[]) => void;
}): Promise<{
  worktree?: { slug: string; path: string; branch: string };
  branch?: { name: string; baseBranch: string };
  detachedSession?: DaemonSessionClient;
}> {
  // Seed the approval mode in the create request itself so the daemon applies
  // it atomically at spawn (`POST /session` → `spawnOrAttach({ approvalMode })`),
  // saving a follow-up round-trip. Approval mode is fail-closed at spawn: if the
  // requested mode can't be applied the session is not created (this call
  // rejects), rather than silently running in a different mode than requested.
  // Standalone also seeds the selected model atomically because its create
  // route already owns model selection and must not silently fall back after a
  // failed best-effort switch.
  //
  // 日本語
  // 承認モードは作成リクエスト自体に含めておき、デーモンが起動時に原子的に適用するようにする
  // （`POST /session` → `spawnOrAttach({ approvalMode })`）。これで追加の往復通信を 1 回省ける。
  // 承認モードは起動時に fail-closed（失敗したら安全側）: 要求したモードを適用できなければ
  // セッションは作られない（この呼び出しが reject する）。要求と違うモードで黙って動き続けることはない。
  // standalone では選択したモデルも原子的に設定する。standalone の作成ルートはすでにモデル選択を
  // 担っており、ベストエフォートの切り替えに失敗した後に黙って既定にフォールバックしてはならないため。
  const approvalMode =
    modeId && isDaemonApprovalMode(modeId) ? modeId : undefined;
  // A submitted prompt owns its session: when the user navigates away mid
  // create, keep the created client (unbound) instead of aborting, so the
  // prompt can still be dispatched. Only this first-prompt flow opts in.
  // （訳）送信済みのプロンプトは自分のセッションを所有する: 作成途中にユーザーが別画面へ移動しても、
  // 中断せずに作成したクライアントを（未バインドのまま）保持し、プロンプトを送れるようにする。
  // この挙動を有効にする（opt-in する）のは、この最初のプロンプトのフローだけ。
  // 【補足】navigationOutcome は createSession 側が書き換える出力用オブジェクト。作成後に
  // bound が false になっていれば「移動された＝detached」と判断する（下の detachedSession を参照）。
  const navigationOutcome = { bound: true };
  const navigationOwnership =
    sourceVersion !== undefined
      ? { sourceVersion, getCurrentSourceVersion }
      : {};
  // The SDK verifies that startupConfig was applied before returning. Older
  // backends keep the existing post-create reasoning setter.
  // （訳）SDK は startupConfig が適用されたことを確認してから返る。古いバックエンドでは
  // 従来どおり作成後に推論強度を設定する。
  // 【補足】standalone で、バックエンドが startupConfig に対応し、モデルと推論強度の両方が指定された
  // 場合だけ startupConfig を使う。それ以外は undefined になり、後段で個別に設定する。
  const standaloneStartupConfig =
    sessionContext?.kind === 'standalone' &&
    supportsSessionStartupConfig &&
    modelId &&
    reasoningEffort !== undefined
      ? { modelServiceId: modelId, reasoningEffort }
      : undefined;
  // 【補足】standalone とワークスペースのセッションでは作成オプションが異なる。
  // `...(条件 ? { key } : {})` は「条件を満たすときだけプロパティを追加する」TypeScript/JS の定番パターン。
  const created = await sessionActions.createSession(
    sessionContext?.kind === 'standalone'
      ? {
          sessionContext,
          ...(standaloneStartupConfig
            ? { startupConfig: standaloneStartupConfig }
            : modelId
              ? { modelServiceId: modelId }
              : {}),
          ...(approvalMode ? { approvalMode } : {}),
          keepOnNavigation: true,
          navigationOutcome,
          ...navigationOwnership,
        }
      : {
          workspaceCwd,
          getCurrentWorkspaceCwd,
          sessionContext,
          sourceType: sessionSourceType,
          ...(startupConfig ? { startupConfig } : {}),
          ...(approvalMode ? { approvalMode } : {}),
          ...(worktree ? { worktree } : {}),
          ...(branch ? { branch } : {}),
          keepOnNavigation: true,
          navigationOutcome,
          ...navigationOwnership,
        },
  );
  const {
    sessionId,
    worktree: worktreeInfo,
    branch: branchInfo,
    modelApplied,
  } = created;
  onSessionAllocated?.(sessionId);
  // The unbound keepOnNavigation path always returns the created session
  // client; the declared create result type only names its data fields.
  // （訳）未バインドの keepOnNavigation 経路では、常に作成したセッションクライアント自体が返る。
  // 宣言上の作成結果の型にはデータのフィールドしか書かれていないので、二段キャストで型を変換している。
  const detachedSession = navigationOutcome.bound
    ? undefined
    : (created as unknown as DaemonSessionClient);
  let preparationStep = 'prepare new session';
  try {
    if (onSessionCreated) {
      preparationStep = 'run onSessionCreated';
      // 【補足】Promise.race で「コールバックの完了」と「30 秒タイマー」を競わせ、先に終わった方を採用する
      // （タイムアウトの実装パターン）。finally でタイマーを必ず解除してリークを防ぐ。
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          onSessionCreated(sessionId, detachedSession, created),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('onSessionCreated timed out')),
              SESSION_CREATED_CALLBACK_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (detachedSession) {
      // The connection belongs to the session the user opened. Skip attach
      // and the identity checks, and apply the composer's choices through
      // the created client; the caller dispatches the prompt admission-only.
      // （訳）接続はユーザーが開いた（移動先の）セッションのものになっている。attach と ID の一致確認は
      // 省略し、入力欄で選ばれた設定は作成したクライアント経由で適用する。呼び出し側はプロンプトを
      // 受け付けのみ（admission-only）で送る。
      // 【補足】以下は通常経路（3b）と同じ設定処理を、detachedSession のメソッドで行っている。
      if (
        modelId &&
        sessionContext?.kind === 'standalone' &&
        modelApplied === false
      ) {
        if (reasoningEffort) {
          preparationStep = 'confirm the requested model was applied';
          throw new Error(
            `The requested model ${modelId} was not applied to the standalone session; it is running on the agent default model.`,
          );
        }
        warn(
          `[WebShell] standalone session is running on the agent default model: failed to apply ${modelId} at spawn.`,
        );
      }
      if (modelId && sessionContext?.kind !== 'standalone') {
        preparationStep = 'set model for new session';
        try {
          await detachedSession.setModel(modelId);
        } catch (error) {
          if (reasoningEffort) throw error;
          warn('[WebShell] failed to set model for new session:', error);
        }
      }
      if (planMode) {
        preparationStep = 'enable Plan for new session';
        if (!approvalMode || approvalMode === 'plan') {
          throw new Error(
            'Plan requires an execution approval mode and session mode control.',
          );
        }
        const result = await detachedSession.client.setSessionApprovalMode(
          sessionId,
          approvalMode,
          { clientId: detachedSession.clientId, planMode: true },
        );
        if (result.mode !== 'plan') {
          throw new Error('Daemon did not confirm Plan mode.');
        }
      }
      if (reasoningEffort && !standaloneStartupConfig) {
        preparationStep = 'set reasoning effort';
        await detachedSession.setConfigOption(
          'reasoning_effort',
          reasoningEffort,
          { persist: sessionContext?.kind !== 'standalone' },
        );
      }
      return {
        ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
        ...(branchInfo ? { branch: branchInfo } : {}),
        detachedSession,
      };
    }
    // 【補足】通常経路: attach の前後で「UI が別のセッションに切り替わっていないか」を確認する。
    // 切り替わっていたら、間違ったセッションに設定を適用しないよう例外にする。
    preparationStep = 'verify session identity';
    const sessionIdBeforeAttach = getCurrentSessionId();
    if (
      sessionIdBeforeAttach !== undefined &&
      sessionIdBeforeAttach !== sessionId
    ) {
      throw new Error(
        `Session changed before attach: expected ${sessionId}, found ${sessionIdBeforeAttach}`,
      );
    }
    preparationStep = 'attach new session';
    await sessionActions.attachSession();
    preparationStep = 'verify attached session';
    const sessionIdAfterAttach = getCurrentSessionId();
    if (
      sessionIdAfterAttach !== undefined &&
      sessionIdAfterAttach !== sessionId
    ) {
      throw new Error(
        `Session changed while attaching: expected ${sessionId}, found ${sessionIdAfterAttach}`,
      );
    }

    // The model is normally best-effort because the composer may already match
    // the daemon. An explicit model-bound reasoning choice is different: it
    // must never be applied after a failed switch to an unknown model.
    // Standalone sessions skip the post-attach switch because create already
    // carries modelServiceId. The daemon applies it best-effort at spawn and
    // reports the outcome as modelApplied on the create response — a failed
    // apply must not proceed to the model-bound reasoning switch on the wrong
    // model (the outer catch releases the session); without one we warn and
    // keep the session on the agent default model.
    //
    // 日本語
    // モデル設定は通常ベストエフォート（失敗しても続行）。入力欄の選択がすでにデーモンと一致している
    // 場合があるため。ただし、モデルに紐付いた推論強度が明示的に選ばれている場合は別: 未知のモデルへの
    // 切り替えに失敗した後で、それを適用してはならない。
    // standalone セッションは作成時に modelServiceId を渡しているので、attach 後の切り替えは行わない。
    // デーモンは起動時にベストエフォートで適用し、その結果を作成応答の modelApplied として返す —
    // 適用に失敗したら、間違ったモデルのままモデル依存の推論強度切り替えへ進んではいけない
    // （外側の catch がセッションを解放する）。推論強度の指定が無ければ警告を出し、エージェントの
    // 既定モデルのままセッションを続ける。
    if (
      modelId &&
      sessionContext?.kind === 'standalone' &&
      modelApplied === false
    ) {
      if (reasoningEffort) {
        preparationStep = 'confirm the requested model was applied';
        throw new Error(
          `The requested model ${modelId} was not applied to the standalone session; it is running on the agent default model.`,
        );
      }
      warn(
        `[WebShell] standalone session is running on the agent default model: failed to apply ${modelId} at spawn.`,
      );
    }
    if (modelId && sessionContext?.kind !== 'standalone') {
      preparationStep = 'set model for new session';
      try {
        await sessionActions.setModel(modelId);
      } catch (error) {
        if (reasoningEffort) throw error;
        warn('[WebShell] failed to set model for new session:', error);
      }
    }
    // 【補足】Plan モードは「実行用の承認モード（plan 以外）」の上に重ねる形で有効にする。
    // そのため承認モードが無い/plan 自体/setApprovalMode 未対応ならエラー。デーモンが 'plan' を
    // 返したことまで確認する。
    if (planMode) {
      preparationStep = 'enable Plan for new session';
      if (
        !approvalMode ||
        approvalMode === 'plan' ||
        !sessionActions.setApprovalMode
      )
        throw new Error(
          'Plan requires an execution approval mode and session mode control.',
        );
      const currentSessionId = getCurrentSessionId();
      if (currentSessionId !== undefined && currentSessionId !== sessionId) {
        throw new Error('Session changed before enabling Plan.');
      }
      const result = await sessionActions.setApprovalMode(approvalMode, {
        planMode: true,
      });
      if (result.mode !== 'plan') {
        throw new Error('Daemon did not confirm Plan mode.');
      }
    }
    if (reasoningEffort && !standaloneStartupConfig) {
      preparationStep = 'set reasoning effort';
      await sessionActions.setReasoningEffort(reasoningEffort, {
        persist: sessionContext?.kind !== 'standalone',
      });
    }
  } catch (error) {
    warn(`[WebShell] failed to ${preparationStep}:`, error);
    if (isSupersededSessionLoad(error)) {
      // A newer controlled session request won latest-wins and now owns the
      // provider; its switch already detached this client. Keep the created
      // session on the daemon as a normal list entry — a later loadSession
      // attaches it fresh — and skip cleanup that would target the winner's
      // (or a missing) client.
      // （訳）より新しいセッション制御リクエストが latest-wins（最新が勝つ）で勝ち、プロバイダーを所有している。
      // その切り替えによってこのクライアントはすでに切り離されている。作成したセッションはデーモン上に
      // 通常の一覧項目として残し（後で loadSession すれば新たに attach される）、勝った側の（あるいは
      // 存在しない）クライアントを対象にしてしまう後始末は行わない。
      warn(
        '[WebShell] first-prompt preparation superseded; keeping session for later attach:',
        sessionId,
      );
      throw error;
    }
    if (detachedSession) {
      // releaseSession/clearSession target the provider's current session,
      // which is the one the user navigated to; release through the created
      // client instead and leave the connection alone.
      // （訳）releaseSession / clearSession はプロバイダーの現在のセッション（＝ユーザーが移動した先）を
      // 対象にしてしまうので、代わりに作成したクライアント経由で解放し、接続には手を触れない。
      await detachedSession.close().catch((releaseError: unknown) => {
        warn('[WebShell] failed to release unattached session:', releaseError);
      });
      throw error;
    }
    // 【補足】通常経路の後始末: デーモン上のセッションを解放し、UI がまだこのセッション（または未選択）を
    // 指していれば表示もクリアする。別のセッションに移っていればそちらを壊さないよう clear しない。
    // 後始末自体の失敗は警告だけにし、元のエラーを再送出する。
    await sessionActions
      .releaseSession(sessionId)
      .catch((releaseError: unknown) => {
        warn('[WebShell] failed to release unattached session:', releaseError);
      });
    const currentSessionId = getCurrentSessionId();
    if (currentSessionId === undefined || currentSessionId === sessionId) {
      await sessionActions.clearSession().catch((clearError: unknown) => {
        warn('[WebShell] failed to clear unattached session:', clearError);
      });
    } else {
      warn(
        `[WebShell] skipping clearSession: expected ${sessionId}, found ${currentSessionId}`,
      );
    }
    throw error;
  }
  return {
    ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
    ...(branchInfo ? { branch: branchInfo } : {}),
  };
}
