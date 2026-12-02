/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `create_sub_session` tool — spawns a FRESH top-level sub-session (a sibling
 * of the current session, its own transcript) and runs a prompt in it.
 *
 * Daemon-only: it only ever exists under `qwen serve`, where the ACP session
 * both wires a {@link SubSessionSpawner} (routing the request to the daemon
 * bridge via `spawnOrAttach` + `sendPrompt`) and registers this tool. In
 * interactive TUI / headless there is no bridge, so the tool is never
 * registered and never pollutes the model's action space. The
 * spawner-missing check in `execute()` stays as a defensive guard for the
 * one path that can still reach it — a daemon session whose spawner was
 * cleared mid-flight (yielding `DAEMON_ONLY_MESSAGE`). In non-daemon
 * sessions the tool is absent from the registry entirely, so a stale
 * direct call is rejected by the registry-miss error before `execute()`
 * is ever reached.
 *
 * Two completion modes:
 *  - `'sent'`      — resolve as soon as the prompt is dispatched (fire-and-
 *                    forget); the sub-session keeps running independently.
 *  - `'first-turn'`— wait for the sub-session's first turn to finish and return
 *                    its result to the caller (default).
 *
 * 日本語
 * `create_sub_session` ツール ―― 新しいトップレベルのサブセッション（現在のセッションの兄弟で、
 * 独自のトランスクリプトを持つ）を生成し、その中でプロンプトを実行する。
 *
 * デーモン専用: このツールは `qwen serve` 配下でしか存在しない。そこでは ACP セッションが
 * {@link SubSessionSpawner}（`spawnOrAttach` + `sendPrompt` でリクエストをデーモンブリッジへ回す）を
 * 配線し、かつこのツールを登録する。対話型 TUI / ヘッドレスではブリッジが無いので、ツールは一切登録されず、
 * モデルの行動空間を汚さない。`execute()` 内の spawner 欠如チェックは、まだそこへ到達しうる唯一の経路
 * ―― 実行途中で spawner が解除されたデーモンセッション（`DAEMON_ONLY_MESSAGE` を返す）―― のための
 * 防御的なガードとして残している。非デーモンセッションではツールがレジストリにまったく存在しないので、
 * 古くなった直接呼び出しは `execute()` に到達する前にレジストリ未登録エラーで拒否される。
 *
 * 完了モードは 2 種類:
 *  - `'sent'`      ―― プロンプトを送出した時点で解決する（送りっぱなし、fire-and-forget）。
 *                    サブセッションは独立して動き続ける。
 *  - `'first-turn'`―― サブセッションの最初のターンの完了を待ち、その結果を呼び出し元に返す（既定）。
 *
 * 【補足】このファイルの役割: 上記ツールの実装。関連箇所:
 * - spawner / ワークスペース解決関数の配線: packages/cli/src/acp-integration/session/Session.ts
 *   （config.setSubSessionSpawner() など）。型 SubSessionWorkspaceBinding / SubSessionSpawnResult は config.ts。
 * - `sessionId` 指定時は新規作成ではなく既存セッションへの追加プロンプト（follow-up）になる。
 * - `workspace` 指定時は別ワークスペースでの実行になり、権限まわり（ask/deny ルール、承認モード、
 *   一度きりの承認）が複雑になる。下の getDefaultPermission / getConfirmationDetails / execute を参照。
 */

import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { StructuredToolError, ToolErrorType } from './tool-error.js';
import { buildPermissionCheckContext } from '../core/permission-helpers.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config, SubSessionWorkspaceBinding } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  MAX_SUB_SESSION_PROMPT_CHARS,
  MAX_SUB_SESSION_WORKSPACE_CHARS,
} from './sub-session-constants.js';
import {
  isValidCronTaskRoutingId,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
} from '../services/cronTasksFile.js';

export { MAX_SUB_SESSION_PROMPT_CHARS } from './sub-session-constants.js';

// 【補足】モデルから渡される引数。prompt 以外は省略可能。completion は完了モード、model/name は新規
// サブセッション用（sessionId とは併用不可）、workspace は別ワークスペース指定、sessionId は既存セッション指定。
export interface CreateSubSessionParams {
  prompt: string;
  completion?: 'sent' | 'first-turn';
  model?: string;
  name?: string;
  workspace?: string;
  sessionId?: string;
}

const DAEMON_ONLY_MESSAGE =
  'create_sub_session is only available when running under `qwen serve` ' +
  '(daemon mode). There is no session bridge in this environment, so a ' +
  'sub-session cannot be spawned.';

/** Sentinel for "the caller's turn was cancelled while the spawn was in
 * flight". A symbol, so it can never collide with a spawner result.
 *
 * 日本語
 * 「生成処理の実行中に呼び出し元のターンがキャンセルされた」ことを表す番兵値。Symbol なので、
 * spawner の結果と衝突することは決してない。
 * 【補足】Symbol は毎回一意な値を作る JavaScript のプリミティブ型。`=== CANCELLED` で確実に判別できる。 */
const CANCELLED = Symbol('create_sub_session:cancelled');

/**
 * Resolve as soon as EITHER the spawn settles or `signal` aborts.
 *
 * `Session.ts` awaits `invocation.execute(signal)` without racing the abort
 * itself, so a tool that ignores its signal pins the caller's tool loop for as
 * long as it runs — here, up to the daemon's 5-minute `first-turn` ceiling.
 *
 * Takes a thunk, not a promise: an already-aborted turn must not create daemon
 * work at all. Passing `spawner(…)` directly would evaluate it as an argument,
 * spawning a sub-session before the abort was ever checked.
 *
 * 日本語
 * 生成処理が決着するか、`signal` が中断されるか、どちらか早い方で解決する。
 *
 * `Session.ts` は `invocation.execute(signal)` を中断と競争させずにそのまま await するので、シグナルを
 * 無視するツールは実行中ずっと呼び出し元のツールループを拘束してしまう ―― ここでは最大でデーモンの
 * `first-turn` 上限である 5 分間。
 *
 * Promise ではなくサンク（引数なしの関数）を受け取る: 既に中断されたターンでは、デーモン側の作業を
 * 一切発生させてはならない。`spawner(…)` を直接渡すと引数として評価されてしまい、中断を確認する前に
 * サブセッションが生成されてしまう。
 * 【補足】ジェネリクス `<T>` と戻り値 `T | typeof CANCELLED`（結果か番兵値のユニオン）で、呼び出し側は
 * `res === CANCELLED` で分岐した後は TypeScript が自動的に T 型へ絞り込む（型の絞り込み / narrowing）。
 */
async function raceCancellation<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof CANCELLED> {
  if (signal.aborted) return CANCELLED;
  const spawn = start();
  // The losing branch's rejection still needs a handler, or Node reports an
  // unhandled rejection once the cancel branch wins.
  // 競争に負けた側の reject にもハンドラが必要。さもないとキャンセル側が勝った後に Node が
  // 「未処理の reject（unhandled rejection）」を報告してしまう。
  void spawn.catch(() => {});
  return new Promise<T | typeof CANCELLED>((resolve, reject) => {
    const onAbort = (): void => resolve(CANCELLED);
    signal.addEventListener('abort', onAbort, { once: true });
    spawn.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

class CreateSubSessionInvocation extends BaseToolInvocation<
  CreateSubSessionParams,
  ToolResult
> {
  // 【補足】権限判定・確認・実行の各段階をまたいで保持する状態（workspace 指定時に使う）:
  //   destination            = resolveDestination() で解決した宛先ワークスペース（キャッシュ）
  //   approvedDestination    = 確認ダイアログ/自動承認で承認された宛先（execute() で一度だけ消費）
  //   automaticApprovalMode  = 自動承認されたときの承認モード（実行前にモードが変わっていないかの検査用）
  //   isAutomaticallyApproved = 自動承認（人手でない）で承認されたか
  //   permissionApprovalMode = 権限判定時点の承認モード
  //   requestedWorkspaceAsk  = 宛先に一致する明示的な ask ルールがあるか（あれば人手承認が必須）
  private destination?: SubSessionWorkspaceBinding;
  private approvedDestination?: SubSessionWorkspaceBinding;
  private automaticApprovalMode?: ApprovalMode;
  private isAutomaticallyApproved = false;
  private permissionApprovalMode?: ApprovalMode;
  private requestedWorkspaceAsk = false;

  constructor(
    private config: Config,
    params: CreateSubSessionParams,
  ) {
    super(params);
  }

  getDescription(): string {
    const mode = this.params.completion ?? 'first-turn';
    // Sanitize: strip control chars / markdown-injection from user-controlled
    // label so the description can't break tool-call UI or prompt injection.
    // サニタイズ: ユーザー（モデル）が制御できるラベルから制御文字や Markdown 注入を取り除き、説明文が
    // ツール呼び出し UI を壊したり、プロンプトインジェクションに使われたりしないようにする。
    // 【補足】ラベルは 80 文字を超えたら 77 文字 + '…' に切り詰める。
    const raw = this.params.name ?? this.params.prompt;
    // eslint-disable-next-line no-control-regex -- stripping C0 control chars
    const cleaned = raw.replace(/[\r\n\t\x00-\x1f]/g, ' ').trim();
    const label = cleaned.length > 80 ? cleaned.slice(0, 77) + '…' : cleaned;
    const workspace = this.destination?.workspaceCwd ?? this.params.workspace;
    const target = [
      this.params.sessionId
        ? `to ${JSON.stringify(this.params.sessionId)}`
        : undefined,
      workspace ? `in ${JSON.stringify(workspace)}` : undefined,
    ]
      .filter((part) => part !== undefined)
      .join(' ');
    return target ? `[${mode}] ${target}: ${label}` : `[${mode}] ${label}`;
  }

  /**
   * `create_sub_session` runs a model-authored prompt with full tool access in
   * a fresh session — the same privileged-sink shape as `cron_create`,
   * `send_message` and `task_create`, which all return `'ask'`. The L3 default
   * must NOT be `'allow'`: AUTO mode short-circuits before the L5 classifier
   * when `finalPermission === 'allow'`, and DEFAULT mode skips confirmation,
   * so the delegated prompt would never be reviewed. `'ask'` lets AUTO route
   * the call through the classifier, which resolves it without a human.
   *
   * 日本語
   * `create_sub_session` は、モデルが書いたプロンプトを新しいセッションで全ツールへのアクセス付きで実行する
   * ―― `cron_create`・`send_message`・`task_create` と同じ「特権的な出口（privileged sink）」の形であり、
   * それらはすべて `'ask'` を返す。L3 の既定値を `'allow'` にしてはならない: AUTO モードは
   * `finalPermission === 'allow'` のとき L5 の分類器より前に短絡し、DEFAULT モードは確認を省くので、
   * 委譲されたプロンプトが一度も審査されなくなる。`'ask'` にすると AUTO はこの呼び出しを分類器に回し、
   * 人手なしで解決できる。
   * 【補足】workspace 指定時はここで宛先を解決し、ask ルールの有無と権限判定時の承認モードを記録しておく
   * （後続の requiresUserInteraction() / getConfirmationDetails() / execute() が参照する）。
   * deny ルールに一致した場合も、ここでは 'ask' を返し、実際の拒否は後段（L4 のルール適用や
   * assertWorkspaceAllowed()）に任せている。
   */
  override async getDefaultPermission(
    abortSignal?: AbortSignal,
  ): Promise<PermissionDecision> {
    abortSignal?.throwIfAborted();
    if (this.params.workspace !== undefined) {
      const permissions = this.config.getPermissionManager?.();
      if (permissions) {
        const context = buildPermissionCheckContext(
          ToolNames.CREATE_SUB_SESSION,
          { ...this.params },
          this.config.getTargetDir?.() ?? '',
        );
        this.requestedWorkspaceAsk = permissions.hasMatchingAskRule(context);
        if (permissions.findMatchingDenyRule(context)) return 'ask';
      }
      await this.resolveDestination(abortSignal);
      this.permissionApprovalMode = this.config.getApprovalMode();
    }
    return 'ask';
  }

  // 【補足】allow 判定でも AUTO モードの分類器審査が必要か: 別ワークスペース（sameWorkspace でない）を
  // 指定した場合は必要。ルールで許可されていても、他ワークスペースでの実行内容は確認させる。
  override requiresAutoReviewOnAllow(): boolean {
    return (
      this.params.workspace !== undefined &&
      this.destination?.sameWorkspace !== true
    );
  }

  // 【補足】ルールや自動承認では満たせない「人手の承認」が必須か:
  //   - workspace 未指定 → 不要
  //   - PLAN モード、または宛先に一致する ask ルールがある → 必須
  //   - 同じワークスペース → 不要（通常の権限フローに従う）
  //   - 別ワークスペース → YOLO / AUTO 以外のモードでは必須（一度きりの承認）
  override requiresUserInteraction(): boolean {
    if (this.params.workspace === undefined) return false;
    if (this.destination) {
      this.updateRequestedWorkspaceAsk(this.destination);
    }
    const approvalMode = this.config.getApprovalMode();
    if (approvalMode === ApprovalMode.PLAN || this.requestedWorkspaceAsk) {
      return true;
    }
    if (this.destination?.sameWorkspace === true) return false;
    return !this.isYolo() && approvalMode !== ApprovalMode.AUTO;
  }

  private isYolo(): boolean {
    return this.config.getApprovalMode() === ApprovalMode.YOLO;
  }

  // 【補足】確認ダイアログの内容を作る。3 パターン:
  //   1. workspace 未指定 → 基底クラスの汎用ダイアログ
  //   2. 同じワークスペース（PLAN 以外）→ 汎用ダイアログを包み、承認時に approvedDestination を記録する
  //      onAutoConfirm（自動承認時）/ onConfirm（人手承認時）を差し込む
  //   3. 別ワークスペース → 宛先とプロンプトを表示する exec 型ダイアログ。「常に許可」は出さない
  //      （ツール全体のルールではどのワークスペースを承認したか記録できないため）
  // ask ルールに一致する宛先は自動承認を拒否（StructuredToolError）し、人手承認を強制する。
  // 「今回だけ許可」系の結果のときだけ宛先を承認済みにする。
  override async getConfirmationDetails(
    abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    if (this.params.workspace === undefined) {
      return super.getConfirmationDetails(abortSignal);
    }
    const destination = await this.resolveDestination(abortSignal);
    if (
      destination.sameWorkspace &&
      this.config.getApprovalMode() !== ApprovalMode.PLAN
    ) {
      const confirmation = await super.getConfirmationDetails(abortSignal);
      return {
        ...confirmation,
        onAutoConfirm: async () => {
          this.updateRequestedWorkspaceAsk(destination);
          if (this.requestedWorkspaceAsk) {
            throw new StructuredToolError(
              'This named workspace requires one-time human approval under the current permission rules.',
              ToolErrorType.EXECUTION_DENIED,
            );
          }
          this.automaticApprovalMode = undefined;
          this.approvedDestination = destination;
          this.isAutomaticallyApproved = true;
        },
        onConfirm: async (outcome, payload) => {
          this.automaticApprovalMode = undefined;
          this.isAutomaticallyApproved = false;
          this.approvedDestination =
            outcome === ToolConfirmationOutcome.ProceedOnce ||
            outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault
              ? destination
              : undefined;
          await confirmation.onConfirm(outcome, payload);
        },
      };
    }
    return {
      type: 'exec',
      title: this.getDescription(),
      command: this.params.prompt.trim(),
      approvalText:
        `Workspace: ${JSON.stringify(destination.workspaceCwd)}\n` +
        (this.params.sessionId
          ? `Session: ${JSON.stringify(this.params.sessionId)}\n`
          : '') +
        `\n${this.params.prompt.trim()}`,
      rootCommand: ToolNames.CREATE_SUB_SESSION,
      // A tool-wide rule cannot record which workspace the user approved.
      // ツール全体に対するルールでは、ユーザーがどのワークスペースを承認したかを記録できない（だから「常に許可」を隠す）。
      hideAlwaysAllow: true,
      permissionRules: [],
      onAutoConfirm: async (approvalMode) => {
        this.updateRequestedWorkspaceAsk(destination);
        if (this.requestedWorkspaceAsk) {
          throw new StructuredToolError(
            'This named workspace requires one-time human approval under the current permission rules.',
            ToolErrorType.EXECUTION_DENIED,
          );
        }
        this.approvedDestination = destination;
        this.automaticApprovalMode = approvalMode;
        this.isAutomaticallyApproved = true;
      },
      onConfirm: async (outcome) => {
        this.automaticApprovalMode = undefined;
        this.isAutomaticallyApproved = false;
        this.approvedDestination =
          outcome === ToolConfirmationOutcome.ProceedOnce ||
          outcome === ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault
            ? destination
            : undefined;
      },
    };
  }

  // 【補足】workspace 引数（パスまたは ID）を、デーモンに登録されたワークスペースの束縛情報へ解決する。
  // 解決関数は config.getSubSessionWorkspaceResolver()（デーモンでのみ設定される）。一度解決したら
  // this.destination にキャッシュし、以後は deny ルールと ask ルールの再評価だけを行う。
  // 解決中の中断は raceCancellation() で検知し、中断理由（abortSignal.reason）を投げる。
  // `this.params.workspace!` の `!` は非 null アサーション（呼び出し側で workspace 指定済みが前提）。
  private async resolveDestination(
    abortSignal?: AbortSignal,
  ): Promise<SubSessionWorkspaceBinding> {
    abortSignal?.throwIfAborted();
    if (this.destination) {
      this.assertWorkspaceAllowed(this.destination);
      this.updateRequestedWorkspaceAsk(this.destination);
      return this.destination;
    }
    const resolveWorkspace = this.config.getSubSessionWorkspaceResolver();
    if (!resolveWorkspace) throw new Error(DAEMON_ONLY_MESSAGE);
    const destination = abortSignal
      ? await raceCancellation(
          () => resolveWorkspace(this.params.workspace!),
          abortSignal,
        )
      : await resolveWorkspace(this.params.workspace!);
    if (destination === CANCELLED) throw abortSignal!.reason;
    abortSignal?.throwIfAborted();
    this.assertWorkspaceAllowed(destination);
    this.updateRequestedWorkspaceAsk(destination);
    this.destination = destination;
    return destination;
  }

  // 【補足】宛先に一致する明示的な ask ルールがあるかを再計算して requestedWorkspaceAsk に保存する。
  // 指定値（params.workspace）・解決後のパス（workspaceCwd）・ID（workspaceId）のどれで書かれたルールでも
  // 一致するよう、3 つすべてで照合する（Set で重複を除いている）。
  private updateRequestedWorkspaceAsk(
    destination: SubSessionWorkspaceBinding,
  ): void {
    const permissions = this.config.getPermissionManager?.();
    if (!permissions) {
      this.requestedWorkspaceAsk = false;
      return;
    }
    const selectors = new Set([
      this.params.workspace,
      destination.workspaceCwd,
      destination.workspaceId,
    ]);
    this.requestedWorkspaceAsk = [...selectors].some((workspace) => {
      if (workspace === undefined) return false;
      const context = buildPermissionCheckContext(
        ToolNames.CREATE_SUB_SESSION,
        { ...this.params, workspace },
        this.config.getTargetDir?.() ?? '',
      );
      return permissions.hasMatchingAskRule(context);
    });
  }

  private assertWorkspaceAllowed(
    destination: SubSessionWorkspaceBinding,
  ): void {
    const permissions = this.config.getPermissionManager?.();
    if (!permissions) return;

    // Rules apply to both the requested selector and the registered identity.
    // ルールは、要求された指定値と、登録済みの識別情報（パス・ID）の両方に適用される。
    // 【補足】どれか 1 つでも deny ルールに一致したら EXECUTION_DENIED のエラーを投げる。
    const selectors = new Set([
      this.params.workspace,
      destination.workspaceCwd,
      destination.workspaceId,
    ]);
    for (const workspace of selectors) {
      const context = buildPermissionCheckContext(
        ToolNames.CREATE_SUB_SESSION,
        { ...this.params, workspace },
        this.config.getTargetDir?.() ?? '',
      );
      if (permissions.findMatchingDenyRule(context)) {
        throw new StructuredToolError(
          'This create_sub_session destination was denied by permission rules.',
          ToolErrorType.EXECUTION_DENIED,
        );
      }
    }
  }

  // 【補足】実行の流れ:
  //   1. spawner（デーモンでのみ設定）が無ければデーモン専用エラー
  //   2. workspace 指定で未解決なら宛先を解決（中断と競争）
  //   3. 承認状態を一度だけ消費し、承認モードの組み合わせから「実際に使う宛先」「requiresYolo / requiresAutoMode
  //      （デーモン側で宛先セッションに要求する承認モード条件）」を決める。承認後にモードが変わっていたら拒否
  //   4. 宛先の deny / ask ルールを最終確認し、spawner でサブセッションを生成（または既存セッションへ送信）
  //   5. 中断・'sent'・タイムアウト・'first-turn' の各ケースに応じた結果文を返す
  async execute(signal: AbortSignal): Promise<ToolResult> {
    const spawner = this.config.getSubSessionSpawner();
    if (!spawner) {
      return {
        llmContent: DAEMON_ONLY_MESSAGE,
        returnDisplay: 'Unavailable (daemon-only)',
        error: { message: DAEMON_ONLY_MESSAGE },
      };
    }

    const completion = this.params.completion ?? 'first-turn';
    const prompt = this.params.prompt.trim();
    const followUp = this.params.sessionId !== undefined;

    let requestStarted = false;

    try {
      const resolution =
        this.params.workspace !== undefined && !this.destination
          ? await raceCancellation(
              () => this.resolveDestination(signal),
              signal,
            )
          : undefined;
      const res =
        resolution === CANCELLED
          ? CANCELLED
          : await raceCancellation(async () => {
              // 【補足】承認状態はローカル変数に退避してからフィールドをクリアする（承認の再利用を防ぐ一回限りの消費）。
              // autoApproved: 権限判定時と現在の承認モードがともに AUTO、または現在 YOLO で判定時が AUTO/YOLO なら、
              // 人手の承認なしで解決済みの宛先を使ってよい。PLAN モードでは宛先を使わない（= 名前付きワークスペースは拒否）。
              // `??=` は「左辺が null/undefined のときだけ代入」する演算子。
              const approvedDestination = this.approvedDestination;
              const isAutomaticallyApproved = this.isAutomaticallyApproved;
              this.approvedDestination = undefined;
              this.isAutomaticallyApproved = false;
              const approvalMode = this.config.getApprovalMode();
              this.permissionApprovalMode ??= approvalMode;
              const autoApproved =
                (approvalMode === ApprovalMode.AUTO &&
                  this.permissionApprovalMode === ApprovalMode.AUTO) ||
                (approvalMode === ApprovalMode.YOLO &&
                  (this.permissionApprovalMode === ApprovalMode.AUTO ||
                    this.permissionApprovalMode === ApprovalMode.YOLO));
              const destination =
                approvalMode === ApprovalMode.PLAN
                  ? undefined
                  : (approvedDestination ??
                    (this.destination?.sameWorkspace === true || autoApproved
                      ? this.destination
                      : undefined));
              const requiresYolo =
                approvalMode === ApprovalMode.YOLO &&
                (this.automaticApprovalMode === ApprovalMode.YOLO ||
                  (approvedDestination === undefined && autoApproved));
              const requiresAutoMode =
                this.params.workspace !== undefined &&
                this.destination?.sameWorkspace !== true &&
                !requiresYolo &&
                (this.automaticApprovalMode === ApprovalMode.AUTO ||
                  (approvedDestination === undefined &&
                    autoApproved &&
                    approvalMode === ApprovalMode.AUTO));
              const automaticApprovalMode = this.automaticApprovalMode;
              if (
                automaticApprovalMode !== undefined &&
                automaticApprovalMode !== approvalMode
              ) {
                this.approvedDestination = undefined;
                this.automaticApprovalMode = undefined;
                throw new StructuredToolError(
                  'Approval mode changed before execution. Please retry.',
                  ToolErrorType.EXECUTION_DENIED,
                );
              }
              this.automaticApprovalMode = undefined;
              if (this.params.workspace !== undefined && !destination) {
                throw new Error(
                  'A named workspace requires one-time approval.',
                );
              }
              if (destination) {
                this.assertWorkspaceAllowed(destination);
                if (
                  !approvedDestination ||
                  automaticApprovalMode !== undefined ||
                  isAutomaticallyApproved
                ) {
                  this.updateRequestedWorkspaceAsk(destination);
                  if (this.requestedWorkspaceAsk) {
                    this.approvedDestination = undefined;
                    this.automaticApprovalMode = undefined;
                    throw new StructuredToolError(
                      'This named workspace requires one-time human approval under the current permission rules.',
                      ToolErrorType.EXECUTION_DENIED,
                    );
                  }
                }
              }
              // 【補足】ここから先はデーモンへの要求を開始したとみなす（キャンセル時のメッセージを変えるためのフラグ）。
              // 省略可能な項目は値があるときだけスプレッド構文で追加する。
              requestStarted = true;
              return spawner({
                prompt,
                completion,
                ...(this.params.model ? { model: this.params.model } : {}),
                ...(this.params.name ? { name: this.params.name } : {}),
                ...(this.params.workspace !== undefined
                  ? {
                      workspace: this.params.workspace,
                      workspaceGeneration: destination?.workspaceGeneration,
                      ...(requiresYolo ? { requiresYolo: true } : {}),
                      ...(requiresAutoMode ? { requiresAutoMode: true } : {}),
                    }
                  : {}),
                ...(this.params.sessionId
                  ? { sessionId: this.params.sessionId }
                  : {}),
              });
            }, signal);

      if (res === CANCELLED) {
        // Cancellation here stops the caller's wait. The daemon owns any
        // admitted prompt and its concurrency slot.
        // ここでのキャンセルは呼び出し元の待機を止めるだけ。受理済みのプロンプトとその同時実行枠は
        // デーモンが管理する（つまりサブセッション自体は止まらない）。
        const message = followUp
          ? requestStarted
            ? 'create_sub_session was cancelled. The follow-up prompt may already be queued and can still run.'
            : 'create_sub_session was cancelled before sending the follow-up.'
          : requestStarted
            ? 'create_sub_session was cancelled. A sub-session may already have ' +
              'been created; it runs independently and is not cancelled.'
            : 'create_sub_session was cancelled before it started. No ' +
              'sub-session was created.';
        return {
          llmContent: message,
          returnDisplay: 'Cancelled',
          // The turn was cancelled mid-flight, so the call never reported a
          // spawn result; the scheduler must not call it completed.
          // ターンが実行途中でキャンセルされたので、この呼び出しは生成結果を報告していない。
          // スケジューラはこれを「完了」と扱ってはならない。
          interruptedBeforeCompletion: true,
        };
      }

      // Embed a clickable session link in the display output so the web shell
      // can render a "jump to session" button. The `qwen-session://` scheme is
      // intercepted by the markdown renderer and dispatched as a DOM event.
      // 表示用出力にクリック可能なセッションリンクを埋め込み、Web シェルが「セッションへ移動」ボタンを
      // 描画できるようにする。`qwen-session://` スキームは Markdown レンダラーが横取りし、DOM イベントとして送出する。
      const workspaceQuery = res.workspaceCwd
        ? `?${new URLSearchParams({ workspace: res.workspaceCwd })}`
        : '';
      const sessionLink = `[${res.sessionId.slice(0, 8)}](qwen-session://${res.sessionId}${workspaceQuery})`;

      // The sub-session exists and is linked in memory, but the daemon reported
      // that the parent lineage was NOT durably written to its transcript — so
      // the parent→child relationship will disappear from the persisted session
      // list after a daemon restart. Surface it (rather than reporting an
      // indistinguishable success) so the caller knows the link is degraded.
      // サブセッションは存在し、メモリ上では親とリンクされているが、デーモンは親子関係がトランスクリプトに
      // 永続的に書き込まれなかったと報告した ―― つまりデーモン再起動後、保存済みセッション一覧から親→子の関係が
      // 消える。（通常の成功と見分けがつかない報告をせず）これを表に出して、リンクが劣化していることを呼び出し元に伝える。
      const parentWarning =
        res.parentSessionPersisted === false
          ? ' Note: the parent-session link could not be persisted and is ' +
            'live-only — it will not survive a daemon restart.'
          : '';

      if (completion === 'sent') {
        // Fire-and-forget: report the id; the caller did not wait for a result.
        // 送りっぱなし: ID だけを報告する。呼び出し元は結果を待っていない。
        return {
          llmContent:
            `Sub-session ${sessionLink} ` +
            (followUp
              ? 'accepted the prompt into its queue. '
              : 'created and the prompt was dispatched. ') +
            'It runs independently — this call did not wait for a ' +
            `result.${parentWarning}`,
          returnDisplay: `${sessionLink} ${followUp ? 'queued' : 'started'}`,
        };
      }

      // 【補足】既存セッションへの追加プロンプトがタイムアウトした場合は、元のプロンプトがまだキューにあるか
      // 実行中の可能性を伝え、途中までの出力があれば添える（エラー扱いにはしない）。
      if (followUp && res.stopReason === 'timeout') {
        return {
          llmContent:
            `Timed out waiting for ${sessionLink}. The original prompt may still be queued or running.` +
            (res.result ? `\n\nPartial output:\n\n${res.result}` : '') +
            parentWarning,
          returnDisplay: `${sessionLink} timed out`,
        };
      }

      // first-turn: return the output of the turn this prompt started.
      // first-turn: このプロンプトが開始したターンの出力を返す。
      const stop = res.stopReason ? ` (stopReason: ${res.stopReason})` : '';
      const body =
        res.result && res.result.length > 0
          ? res.result
          : `Sub-session ${sessionLink} completed its ` +
            `${followUp ? 'turn' : 'first turn'} but produced no text output.`;
      return {
        llmContent: `Sub-session ${sessionLink} ${followUp ? 'result' : 'first-turn result'}${stop}:\n\n${body}${parentWarning}`,
        returnDisplay: `${sessionLink} completed${stop}`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        llmContent:
          this.params.sessionId !== undefined
            ? `Error sending to sub-session ${this.params.sessionId}: ${message}`
            : `Error creating sub-session: ${message}`,
        returnDisplay: message,
        error: {
          message,
          ...(error instanceof StructuredToolError
            ? { type: error.errorType }
            : {}),
        },
      };
    }
  }
}

// 【補足】ツール定義。説明文（モデルへのプロンプト）で完了モード・別ワークスペース・フォローアップの
// 使い方と承認ルールを説明している。登録は packages/cli/src/acp-integration/session/Session.ts の
// registerCreateSubSessionTool()（packages/cli/src/acp-integration/acpAgent.ts から呼ばれる）で行われる。
export class CreateSubSessionTool extends BaseDeclarativeTool<
  CreateSubSessionParams,
  ToolResult
> {
  static readonly Name = ToolNames.CREATE_SUB_SESSION;

  constructor(private config: Config) {
    super(
      CreateSubSessionTool.Name,
      ToolDisplayNames.CREATE_SUB_SESSION,
      'Run a prompt in a separate sub-session. Omit `sessionId` to create ' +
        'a fresh session with its own context and transcript. Give a new ' +
        'sub-session a self-contained prompt.\n\n' +
        'ONLY available when running under `qwen serve` (daemon mode); it is ' +
        'not declared at all in plain interactive or headless sessions.\n\n' +
        '## Completion modes\n' +
        '- `first-turn` (default): waits for the turn started by this prompt ' +
        'and returns its result.\n' +
        '- `sent`: returns without waiting for the result. A follow-up ' +
        'returns once queued. When the sub-session runs in another workspace, or ' +
        'when you follow one up, you are told when it finishes, with its ' +
        'result. That result comes back on its own, so do not ask the ' +
        'sub-session to report back (for example with send_message).\n\n' +
        '## Another workspace\n' +
        'Set `workspace` to run the sub-session in another workspace ' +
        "registered with this daemon, with that workspace's own instructions, " +
        'skills and settings. A selector for the current workspace follows ' +
        'the ordinary permission flow; explicitly named workspaces stay ' +
        'blocked in Plan mode. Cross-workspace calls need one-time ' +
        'approval in default/auto-edit, use the classifier in auto, and are ' +
        'auto-approved in yolo; deny and explicit ask rules still apply. ' +
        'Both workspaces must be trusted; an unknown name is refused with ' +
        'the list of workspaces you can use.' +
        '\n\n' +
        '## Following up\n' +
        'Set `sessionId` to send the prompt to an existing session instead ' +
        "of creating a new one; it keeps that session's context. Any session " +
        'but this one can be named. The destination must support follow-ups ' +
        'and have a compatible approval mode. Also set `workspace` if it is ' +
        'in another workspace.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description:
              'The prompt to run. Give a new sub-session all the context ' +
              "it needs. A follow-up can use the target session's prior turns.",
          },
          completion: {
            type: 'string',
            enum: ['sent', 'first-turn'],
            description:
              "'first-turn' (default) waits for this prompt's turn and " +
              "returns its result. 'sent' submits the prompt and returns " +
              'without waiting for the result.',
          },
          model: {
            type: 'string',
            description:
              'Optional model service id for the sub-session. Omit to use the ' +
              'default model. Must be a non-empty string of at most ' +
              `${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control ` +
              'characters; the daemon rejects the call otherwise.',
          },
          name: {
            type: 'string',
            description:
              'Optional display name for the sub-session in the session list.',
          },
          workspace: {
            type: 'string',
            description:
              'Optional absolute path or id of another workspace registered ' +
              'with this daemon to run the sub-session in. Omit to use the ' +
              'current workspace.',
          },
          sessionId: {
            type: 'string',
            description:
              'Optional id of an existing session to send this prompt to ' +
              'instead of creating a new one. Cannot be combined ' +
              'with `model` or `name`.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として描画する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — spawning is infrequent （サブセッション生成は頻度が低いので遅延ロード）
      false, // alwaysLoad （常時ロードはしない）
      'sub-session spawn delegate fan-out isolated session',
    );
  }

  protected createInvocation(
    params: CreateSubSessionParams,
  ): ToolInvocation<CreateSubSessionParams, ToolResult> {
    return new CreateSubSessionInvocation(this.config, params);
  }

  // 【補足】実行前の引数検証（エラー文字列を返すと実行されない）。prompt の空・長さ上限、completion の値、
  // model / workspace / sessionId の形式（空でない・長さ上限・制御文字なし）、sessionId と model/name の併用禁止を確認する。
  protected override validateToolParamValues(
    params: CreateSubSessionParams,
  ): string | null {
    if (!params.prompt || params.prompt.trim() === '') {
      return 'Parameter "prompt" must be a non-empty string.';
    }
    if (params.prompt.length > MAX_SUB_SESSION_PROMPT_CHARS) {
      return `Parameter "prompt" exceeds the ${MAX_SUB_SESSION_PROMPT_CHARS}-character limit.`;
    }
    if (
      params.completion !== undefined &&
      params.completion !== 'sent' &&
      params.completion !== 'first-turn'
    ) {
      return 'Parameter "completion" must be "sent" or "first-turn".';
    }
    // Mirror the daemon's boundary check so the model gets the rejection
    // here, with the limit, instead of as an opaque spawn failure.
    // デーモン側の境界チェックと同じ検査をここでも行い、モデルが分かりにくい生成失敗としてではなく、
    // 上限値付きの拒否理由をここで受け取れるようにする。
    if (params.model !== undefined && !isValidCronTaskRoutingId(params.model)) {
      return `Parameter "model" must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters.`;
    }
    if (
      params.workspace !== undefined &&
      !isValidWorkspaceSelector(params.workspace)
    ) {
      return `Parameter "workspace" must be a non-empty string of at most ${MAX_SUB_SESSION_WORKSPACE_CHARS} characters without control characters.`;
    }
    if (
      params.sessionId !== undefined &&
      !isValidCronTaskRoutingId(params.sessionId)
    ) {
      return `Parameter "sessionId" must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters.`;
    }
    if (
      params.sessionId !== undefined &&
      (params.model !== undefined || params.name !== undefined)
    ) {
      return 'Parameters "model" and "name" apply to a new sub-session and cannot be combined with "sessionId".';
    }
    return null;
  }

  /**
   * Surface the delegated prompt + mode to the AUTO classifier. The sub-session
   * executes this prompt with tool access, so it must face the same scrutiny as
   * a direct command — without this the classifier sees `create_sub_session({})`
   * and is blind to what the sub-session will be asked to do.
   *
   * 日本語
   * 委譲されたプロンプトとモードを AUTO モードの分類器に見せる。サブセッションはこのプロンプトをツールへの
   * アクセス付きで実行するので、直接のコマンドと同じ審査を受けるべきである ―― これが無いと分類器には
   * `create_sub_session({})` しか見えず、サブセッションが何を頼まれるのか分からない。
   */
  override toAutoClassifierInput(
    params: CreateSubSessionParams,
  ): Record<string, unknown> {
    return {
      prompt: params.prompt,
      completion: params.completion ?? 'first-turn',
      ...(params.model ? { model: params.model } : {}),
      ...(params.workspace ? { workspace: params.workspace } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    };
  }
}

// 【補足】workspace 引数の形式検査: 空白のみでない・長さ上限以内・C0 制御文字と DEL（\x7f）を含まない。
function isValidWorkspaceSelector(value: string): boolean {
  return (
    value.trim().length > 0 &&
    value.length <= MAX_SUB_SESSION_WORKSPACE_CHARS &&
    // eslint-disable-next-line no-control-regex -- rejecting C0 control chars
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
