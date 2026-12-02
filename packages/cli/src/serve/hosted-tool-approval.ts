/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  type ManagedSessionDurableRef,
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  parseManagedSessionRecordJson,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  ManagedSessionConflictError,
  type ManagedSessionAction,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  assertHostedQuestions,
  HOSTED_QUESTION_POLICY,
  hostedQuestionDecisionBytes,
  normalizeHostedQuestionAnswers,
  HostedQuestionInputError,
  type HostedActionQuestion,
  type HostedQuestionAnswer,
} from './hosted-user-question.js';

// 【補足】このファイルの役割: Hosted ハーネスにおけるツール実行承認（tool approval）の中核。
// モデルがツールを呼ぶと、承認モードに応じて「オペレーター（人間/クライアント）に尋ねるか」を決め、
// 尋ねる場合はセッション権威に「アクション（Action、承認/質問の要求）」を登録して回答を待つ。
// 主な構成:
//   - 承認モードとタイムアウト設定の解析（parseHostedApprovalSettings など; session-open.ts から）
//   - どのツールが事前承認か（hostedApprovalAsks; hosted-workspace-tool-turn.ts から）
//   - アクションのオプション（optionsRef リソース）の厳格な解析（parseHostedActionOptions）
//   - 回答待ちの待機者管理（HostedApprovalWaiters; 回答・期限・中断で待機 Turn を起こす）
//   - 回答の記録（resolveHostedAction; turn-cancellation.ts の HTTP ルートから）
//   - 承認モード変更時に待機中アクションを自動許可するポーリング（hostedLiveApprovalPoll）
// 決定（decision）は決定的なバイト列で保存し、その SHA-256 だけで allow/deny を判定できる設計。

// 【補足】承認アクションの保存形式（ポリシー）版数と、既定・最小・最大の承認タイムアウト。
export const HOSTED_TOOL_APPROVAL_POLICY = 'hosted-tool-approval/1';
export const HOSTED_APPROVAL_TIMEOUT_MS = 10 * 60_000;
const MIN_APPROVAL_TIMEOUT_MS = 1_000;
const MAX_APPROVAL_TIMEOUT_MS = 24 * 60 * 60_000;
// How often a waiter re-checks, so a Session whose writes stopped for any
// reason is noticed without an answer.
// 待機者が状態を再確認する間隔。何らかの理由で書き込みが停止したセッションを、
// 回答が無くても検知できるようにするため。
const WAIT_POLL_MS = 1_000;

// 【補足】ツール承認で提示する選択肢は常に allow / deny の 2 つ。`as const` で
// 値をリテラル型・読み取り専用として固定する（Java の不変リスト + enum 的な使い方）。
export const HOSTED_APPROVAL_OPTIONS = [
  { id: 'allow', label: 'Allow' },
  { id: 'deny', label: 'Deny' },
] as const;

// 【補足】承認モード: yolo=すべて自動許可、default=読み取り系のみ事前承認、
// auto-edit=ファイル編集も事前承認、auto=default と同じ事前承認リスト（他の判定は呼び出し側）。
export type HostedApprovalMode = 'yolo' | 'default' | 'auto-edit' | 'auto';

export interface HostedApprovalSettings {
  readonly mode: HostedApprovalMode;
  readonly timeoutMs: number;
  readonly permissionRules?: ManagedPermissionRules;
}

// Listing what each mode pre-approves means a tool added to a profile later
// is asked about until someone decides otherwise. `task_list` only reads the
// Session's own team board (H4e-b1). `todo_write` only writes the Session's
// own task list, so it is as safe to pre-approve as a read. A tool that
// reaches the network would not join this list: it contacts a URL nobody in
// the Session chose. `cron_list` reads the Session's own pending loop wakeups
// and `cron_delete` cancels one — the autonomous loop's list/cancel arm must
// not stall on an operator dialog (its sibling loop_wakeup is exempt via the
// funnel admission instead).
//
// 日本語
// 各モードが事前承認するツールを列挙方式にしているので、後でプロファイルに追加されたツールは、
// 誰かが別途決めるまで承認を求められる（安全側に倒れる）。`task_list` はセッション自身のチーム
// ボードを読むだけ（H4e-b1）。`todo_write` はセッション自身のタスクリストに書くだけなので、
// 読み取りと同程度に事前承認して安全。ネットワークに到達するツールはこのリストに入れない:
// セッション内の誰も選んでいない URL に接続してしまうため。`cron_list` はセッション自身の
// 保留中のループ起床を読み、`cron_delete` はその 1 つを取り消す — 自律ループの一覧/取り消し操作が
// オペレーターのダイアログで止まってはならない（兄弟の loop_wakeup はファネル受付（funnel
// admission）経由で免除される）。
// 【補足】`Exclude<HostedApprovalMode, 'yolo'>` はユニオン型から 'yolo' を除いた型。
// yolo はすべて許可なのでリスト不要。Record<K, V> は Java の Map<K, V> を型として表したもの。
const PREAPPROVED_TOOLS: Readonly<
  Record<Exclude<HostedApprovalMode, 'yolo'>, readonly string[]>
> = {
  default: [
    'read_file',
    'task_list',
    'todo_write',
    'exit_plan_mode',
    'team_plan_approval',
    'cron_list',
    'cron_delete',
  ],
  auto: [
    'read_file',
    'task_list',
    'todo_write',
    'exit_plan_mode',
    'team_plan_approval',
    'cron_list',
    'cron_delete',
  ],
  'auto-edit': [
    'read_file',
    'write_file',
    'edit',
    'task_list',
    'todo_write',
    'exit_plan_mode',
    'team_plan_approval',
    'cron_list',
    'cron_delete',
  ],
};

// Native glob is pre-approved only for profiles that support search.
// Undeclared calls are refused before approval; MCP names stay namespaced.
// ネイティブの glob は、検索をサポートするプロファイルでのみ事前承認される。
// 宣言されていない呼び出しは承認より前に拒否される。MCP ツール名は名前空間付きのまま扱う
// （同名の MCP ツールが事前承認に紛れ込まない）。
const SEARCH_PREAPPROVED_TOOLS: readonly string[] = ['glob'];

/**
 * Reads a tool profile's approval settings. `plan` needs its own planning
 * semantics and is refused as an execution approval mode. `yolo` retains a
 * valid timeout for
 * a later policy selection, while preserving its legacy invalid-timeout fallback.
 *
 * 日本語
 * ツールプロファイルの承認設定を読む。`plan` は独自の計画セマンティクスが必要なので、
 * 実行時の承認モードとしては拒否される（undefined を返す）。`yolo` は後でポリシーを選び直すときの
 * ために有効なタイムアウトを保持しつつ、旧来の「不正なタイムアウトなら既定値に戻す」挙動も維持する。
 *
 * 【補足】mode 未指定は yolo 扱い。yolo 以外でタイムアウトが範囲外（1 秒〜24 時間外）なら undefined。
 */
export function parseHostedApprovalSettings(
  mode: unknown,
  timeoutMs: unknown,
): HostedApprovalSettings | undefined {
  const parsed = mode === undefined ? 'yolo' : mode;
  if (
    parsed !== 'yolo' &&
    parsed !== 'default' &&
    parsed !== 'auto-edit' &&
    parsed !== 'auto'
  )
    return undefined;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < MIN_APPROVAL_TIMEOUT_MS ||
      timeoutMs > MAX_APPROVAL_TIMEOUT_MS)
  )
    return parsed === 'yolo'
      ? { mode: parsed, timeoutMs: HOSTED_APPROVAL_TIMEOUT_MS }
      : undefined;
  return {
    mode: parsed,
    timeoutMs: (timeoutMs as number | undefined) ?? HOSTED_APPROVAL_TIMEOUT_MS,
  };
}

/**
 * Reads the settings a Session definition pinned. A mode saved without its
 * timeout, or the reverse, was not written by this Harness and fails closed.
 *
 * 日本語
 * セッション定義に固定（pin）された設定を読む。モードだけ保存されてタイムアウトが無い（またはその逆の）
 * 定義は、このハーネスが書いたものではないので、安全側（fail closed、undefined）に倒す。
 */
export function readHostedApprovalDefinition(
  definition: Record<string, unknown> | null,
): HostedApprovalSettings | undefined {
  const mode = definition?.['approvalMode'];
  const timeoutMs = definition?.['approvalTimeoutMs'];
  if ((mode === undefined) !== (timeoutMs === undefined)) return undefined;
  return parseHostedApprovalSettings(mode, timeoutMs);
}

/** Legacy fixed `yolo` definitions stay empty; selectable ones retain the timeout. （旧来の固定 `yolo` 定義は空のまま。選択可能な定義はタイムアウトを保持する。） */
// 【補足】readHostedApprovalDefinition の逆変換。セッション定義に保存するフィールドを作る。
export function hostedApprovalDefinition(
  settings: HostedApprovalSettings,
  selectable = false,
): Record<string, unknown> {
  return settings.mode === 'yolo' && !selectable
    ? {}
    : { approvalMode: settings.mode, approvalTimeoutMs: settings.timeoutMs };
}

/**
 * Whether a call asks the operator. `globProfile` is the Session's own
 * search or read profile, the only places `glob` is pre-approved.
 *
 * 日本語
 * この呼び出しでオペレーターに尋ねるかどうか。`globProfile` はセッション自身の検索/読み取り
 * プロファイルであることを示し、`glob` が事前承認されるのはその場合だけ。
 */
export function hostedApprovalAsks(
  settings: HostedApprovalSettings,
  toolName: string,
  globProfile: boolean = false,
): boolean {
  if (settings.mode === 'yolo') return false;
  return (
    !PREAPPROVED_TOOLS[settings.mode].includes(toolName) &&
    !(globProfile && SEARCH_PREAPPROVED_TOOLS.includes(toolName))
  );
}

/** The Action's `optionsRef` resource, enough to project it without asking. （アクションの `optionsRef` リソース。問い合わせなしでアクションを投影（表示）できるだけの情報を持つ。） */
// 【補足】v3 / v4 共通のフィールド。inputRevision はツール入力の改訂番号で、古い入力への回答を防ぐ。
// requiresHumanDecision: true なら自動許可（hostedLiveApprovalPoll）の対象外で、人の判断が必須。
interface HostedActionOptionsBase {
  readonly requestId: string;
  readonly turnId: string;
  readonly functionCallId: string;
  readonly toolName: string;
  readonly policyRevision: string;
  readonly inputRevision: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly requiresHumanDecision?: true;
}

// 【補足】`A & (B | C)` は交差型とユニオン型の組み合わせ。共通部分 A に、v=3（ツール承認: allow/deny）
// または v=4（ask_user_question の質問）のどちらかが加わる。v をタグとする判別可能ユニオン
// （discriminated union）で、`options.v === 4` と書くと TypeScript が型を自動で絞り込む。
export type HostedActionOptions = HostedActionOptionsBase &
  (
    | {
        readonly v: 3;
        readonly options: ReadonlyArray<{
          readonly id: string;
          readonly label: string;
        }>;
        readonly inputRef?: ManagedSessionDurableRef;
        readonly continuationRef?: ManagedSessionDurableRef;
      }
    | {
        readonly v: 4;
        readonly questions: readonly HostedActionQuestion[];
        readonly requiresHumanDecision: true;
        readonly inputRef: ManagedSessionDurableRef;
        readonly continuationRef: ManagedSessionDurableRef;
      }
  );

// 【補足】保存済みのオプションリソース（最大 64 KiB の JSON）を厳格に検証して返す。
// 主な検査: キー集合が完全一致（余分・不足なし）、v は 3 か 4、ポリシー版数が v に対応、
// v=4 は inputRef/continuationRef 必須かつ toolName='ask_user_question'、時刻の整合
// （0 ≤ createdAt < expiresAt）、v=3 の選択肢は [allow, deny] の順でラベル付き、
// 各 ID が安定 ID、参照（ref）の種別と版数。拡張コマンド入力（managed-extension-command-input）を
// 参照する v3 は continuationRef も必須。呼び出し元: readHostedActionOptions()、workspace-restore.ts。
export function parseHostedActionOptions(bytes: Buffer): HostedActionOptions {
  const value = parseManagedSessionRecordJson(
    bytes.toString('utf8'),
    64 * 1024,
  );
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted Action options.');
  const options = value as Record<string, ManagedSessionJsonValue>;
  const question = options['v'] === 4;
  if (question) assertHostedQuestions(options['questions']);
  const fields = [
    'v',
    'requestId',
    'turnId',
    'functionCallId',
    'toolName',
    'policyRevision',
    'inputRevision',
    'createdAt',
    'expiresAt',
    question ? 'questions' : 'options',
  ];
  if (options['requiresHumanDecision'] !== undefined) {
    if (options['requiresHumanDecision'] !== true)
      throw new Error('Invalid Hosted Action human decision floor.');
    fields.push('requiresHumanDecision');
  }
  if (Object.hasOwn(options, 'inputRef')) fields.push('inputRef');
  if (Object.hasOwn(options, 'continuationRef')) fields.push('continuationRef');
  if (
    ![3, 4].includes(options['v'] as number) ||
    (question &&
      (!Object.hasOwn(options, 'inputRef') ||
        !Object.hasOwn(options, 'continuationRef'))) ||
    Object.keys(options).length !== fields.length ||
    fields.some((field) => !Object.hasOwn(options, field)) ||
    !Number.isSafeInteger(options['inputRevision']) ||
    (options['inputRevision'] as number) < 1 ||
    options['policyRevision'] !==
      (question ? HOSTED_QUESTION_POLICY : HOSTED_TOOL_APPROVAL_POLICY) ||
    (question &&
      (options['requiresHumanDecision'] !== true ||
        options['toolName'] !== 'ask_user_question')) ||
    !Number.isSafeInteger(options['createdAt']) ||
    !Number.isSafeInteger(options['expiresAt']) ||
    (options['createdAt'] as number) < 0 ||
    (options['expiresAt'] as number) <= (options['createdAt'] as number) ||
    (!question &&
      (!Array.isArray(options['options']) ||
        options['options'].length !== 2 ||
        !isDeepStrictEqual(
          options['options'].map((option) =>
            option && typeof option === 'object' && !Array.isArray(option)
              ? option['id']
              : null,
          ),
          ['allow', 'deny'],
        ) ||
        options['options'].some(
          (option) =>
            !option ||
            typeof option !== 'object' ||
            Array.isArray(option) ||
            Object.keys(option).length !== 2 ||
            typeof option['label'] !== 'string' ||
            !option['label'],
        )))
  )
    throw new Error('Invalid Hosted Action options.');
  for (const field of ['requestId', 'turnId', 'functionCallId', 'toolName'])
    assertManagedSessionStableId(options[field], field);
  for (const [field, kind] of [
    ['inputRef', 'managed-tool-input'],
    ['continuationRef', 'hosted-approval-continuation'],
  ]) {
    if (!Object.hasOwn(options, field)) continue;
    const ref = assertManagedSessionDurableRef(options[field], field);
    if (
      (ref.kind !== kind &&
        !(
          field === 'inputRef' &&
          options['v'] === 3 &&
          ref.kind === 'managed-extension-command-input'
        )) ||
      ref.schemaVersion !== 1
    )
      throw new Error('Invalid Hosted Action reference.');
  }
  if (
    Object.hasOwn(options, 'inputRef') &&
    (options['inputRef'] as { kind?: unknown }).kind ===
      'managed-extension-command-input' &&
    !Object.hasOwn(options, 'continuationRef')
  )
    throw new Error('Invalid Hosted Action reference.');
  return options as unknown as HostedActionOptions;
}

// 【補足】ツール承認の決定（allow/deny）の正規形バイト列。同じ入力からは常に同じバイト列になるので、
// その SHA-256 を比べるだけでどちらが選ばれたか分かる（本文を読まずに済む）。
function decisionBytes(
  optionId: string,
  inputRevision: number,
  policyRevision: string,
): Buffer {
  return Buffer.from(
    JSON.stringify({ v: 1, optionId, inputRevision, policyRevision }),
  );
}

// 【補足】決定済みアクションが deny を選んだかを、記録済みダイジェストとの比較で判定する。
export function hostedActionDenied(
  action: ManagedSessionAction,
  policyRevision: string,
): boolean {
  return (
    action.state === 'decided' &&
    action.decisionRef?.digest ===
      createHash('sha256')
        .update(decisionBytes('deny', action.inputRevision, policyRevision))
        .digest('hex')
  );
}

/**
 * Whether a decided Action chose `allow` under the policy revision its options
 * recorded. Decision bytes are deterministic, so their recorded digest says
 * which option was chosen without reading them.
 *
 * 日本語
 * 決定済みアクションが、オプションに記録されたポリシー版数の下で `allow` を選んだかどうか。
 * 決定のバイト列は決定的なので、記録されたダイジェストだけで、本文を読まずにどの選択肢かが分かる。
 */
export function hostedActionAllowed(
  action: ManagedSessionAction,
  policyRevision: string,
): boolean {
  return (
    action.state === 'decided' &&
    action.decisionRef?.digest ===
      createHash('sha256')
        .update(decisionBytes('allow', action.inputRevision, policyRevision))
        .digest('hex')
  );
}

// 【補足】待機者 1 件: resolve で待機を終わらせ、clear でタイマー類を止め、polling でポーリング実行中かを返す。
interface HostedApprovalWaiter {
  readonly resolve: () => void;
  readonly clear: () => void;
  readonly polling: () => boolean;
}

/** Wakes a waiting tool turn when its Action is answered. （アクションに回答があったとき、待機中のツール Turn を起こす。） */
// 【補足】セッションごとに 1 つ（session-state.ts の session.waiters）。requestId → 待機者の Map と、
// 回答処理中（resolveHostedAction 実行中）の件数を数える resolving を持つ。
// Java の CountDownLatch / CompletableFuture に近い役割を、Promise の resolve 関数を保持して実現している。
export class HostedApprovalWaiters {
  private readonly waiting = new Map<string, HostedApprovalWaiter>();
  private readonly resolving = new Map<string, number>();

  /**
   * Resolves once `isFinal` holds, the expiry passes, or the signal aborts.
   * The caller settles an Action that is still requested.
   *
   * 日本語
   * `isFinal` が成り立つ、期限が過ぎる、またはシグナルが中断される、のいずれかで解決する。
   * まだ requested のままのアクションを確定させるのは呼び出し側の責任。
   *
   * 【補足】3 つの仕組みで起床する:
   *   1. notify(requestId) による即時起床（回答が記録されたとき）
   *   2. expiresAt までの setTimeout（期限切れ）
   *   3. WAIT_POLL_MS ごとの setInterval で isFinal() を確認し、onPoll（自動許可の確認など）を
   *      多重実行しないよう polling フラグで直列化して呼ぶ。onPoll の失敗は reject で待機に伝える。
   * unref() はタイマーがプロセス終了を妨げないようにする Node.js の機能。
   */
  async wait(
    requestId: string,
    expiresAt: number,
    signal: AbortSignal,
    isFinal: () => boolean,
    onPoll?: () => Promise<void>,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let onAbort: () => void = () => undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        let polling = false;
        const clear = (): void => {
          clearTimeout(timer);
          clearInterval(poll);
          signal.removeEventListener('abort', onAbort);
        };
        this.waiting.set(requestId, {
          resolve,
          clear,
          polling: () => polling,
        });
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(resolve, Math.max(0, expiresAt - Date.now()));
        timer.unref();
        poll = setInterval(() => {
          if (isFinal()) resolve();
          else if (
            onPoll &&
            !polling &&
            !signal.aborted &&
            Date.now() < expiresAt
          ) {
            polling = true;
            void onPoll()
              .catch(reject)
              .finally(() => {
                polling = false;
              });
          }
        }, WAIT_POLL_MS);
        poll.unref();
        // An answer may have landed before the waiter was registered.
        // 待機者を登録する前に回答が届いている可能性があるので、ここで一度確認する。
        if (isFinal() || signal.aborted) resolve();
      });
    } finally {
      clearTimeout(timer);
      clearInterval(poll);
      signal.removeEventListener('abort', onAbort);
      this.waiting.delete(requestId);
    }
  }

  // 【補足】待機を「停靠（park）」する: タイマーを止めて待機者を外す（Promise は解決しないまま放置）。
  // セッションを停止（suspend）して Turn を凍結する際に呼ばれる（hosted-harness-session/turn.ts、
  // hosted-workspace-tool-turn.ts の freeze）。ポーリング中や回答処理中は安全に凍結できないので false。
  park(requestId: string): boolean {
    const waiter = this.waiting.get(requestId);
    if (!waiter || waiter.polling() || (this.resolving.get(requestId) ?? 0) > 0)
      return false;
    waiter.clear();
    this.waiting.delete(requestId);
    return true;
  }

  // 【補足】回答処理の開始/終了を参照カウントで記録する（同じ requestId への同時回答に対応）。
  // 処理中は park() が拒否されるので、回答の途中でセッションが凍結されることを防ぐ。
  beginResolution(requestId: string): void {
    this.resolving.set(requestId, (this.resolving.get(requestId) ?? 0) + 1);
  }

  endResolution(requestId: string): void {
    const remaining = (this.resolving.get(requestId) ?? 0) - 1;
    if (remaining > 0) this.resolving.set(requestId, remaining);
    else this.resolving.delete(requestId);
  }

  // 【補足】待機中の Turn を起こす（待機者がいなければ何もしない）。
  notify(requestId: string): void {
    this.waiting.get(requestId)?.resolve();
  }
}

/**
 * Ends a requested Action as expired or cancelled. A decision that won the
 * race is kept; the caller reads the final state afterwards.
 *
 * 日本語
 * requested 状態のアクションを expired（期限切れ）または cancelled（取り消し）として終わらせる。
 * 競合（race）で先に決定が記録されていれば、その決定を残す。呼び出し側は後で最終状態を読む。
 *
 * 【補足】resolveAction が ManagedSessionConflictError（既に別状態で確定済み）で失敗し、
 * かつ requested でなくなっているなら、その失敗は無視する。admit は書き込み直前に権威のキュー内で
 * 評価される受付条件（例: セッションがまだ書き込み可能か）。
 */
export async function endHostedAction(
  session: ManagedSession,
  requestId: string,
  state: 'expired' | 'cancelled',
  admit?: () => boolean,
): Promise<void> {
  const authority = session.authority;
  try {
    await authority.resolveAction(
      {
        operation: 'resolveAction',
        commandId: `resolveAction:${requestId}:${state}`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: createHash('sha256').update(state).digest('hex'),
      },
      { requestId, state, decisionRef: null },
      admit,
    );
  } catch (cause) {
    if (
      !(cause instanceof ManagedSessionConflictError) ||
      authority.action(requestId)?.state === 'requested'
    )
      throw cause;
  }
}

// 【補足】アクションの optionsRef を読み、解析したうえでアクション本体と整合しているか確認する
// （requestId・inputRevision の一致、kind が v4 なら 'question'、v3 なら 'permission'）。
export async function readHostedActionOptions(
  session: ManagedSession,
  action: ManagedSessionAction,
): Promise<HostedActionOptions> {
  if (action.optionsRef === null)
    throw new Error(`Action ${action.requestId} has no options.`);
  const options = parseHostedActionOptions(
    await session.resources.read(action.optionsRef),
  );
  if (
    options.requestId !== action.requestId ||
    options.inputRevision !== action.inputRevision ||
    action.kind !== (options.v === 4 ? 'question' : 'permission')
  )
    throw new Error('Hosted Action options do not match the Action.');
  return options;
}

/** The closed vocabulary the Hosted refusals carry in 'reason'. （Hosted の拒否応答が 'reason' に入れる閉じた語彙（列挙された値以外は使わない）。） */
export type HostedRefusalReason =
  | 'authorization_unreadable'
  | 'activation_inactive'
  | 'continuation_not_ready'
  | 'file_history_unsettled'
  | 'hook_operations_pending'
  | 'inputs_unsettled'
  | 'mcp_operations_pending'
  | 'not_runnable'
  | 'publication_incomplete'
  | 'recovery_unsupported'
  | 'restore_blocked'
  | 'restore_verification_failed'
  | 'takeover_failed'
  | 'takeover_unrecovered'
  | 'takeover_unsupported'
  | 'turn_blocked'
  | 'turn_unsettled'
  | 'undo_unsettled'
  | 'workspace_not_writable'
  | 'writes_stopped';

// 【補足】回答処理の結果。HTTP ステータスをそのまま持ち、呼び出し側（turn-cancellation.ts）が
// HTTP 応答に変換する。200 なら決定内容、400/404/409 ならエラーコードと任意の理由。
export type HostedActionResolution =
  | {
      readonly status: 200;
      readonly body: {
        readonly requestId: string;
        readonly state: 'decided';
        readonly optionId?: string;
        readonly answers?: readonly HostedQuestionAnswer[];
      };
    }
  | {
      readonly status: 400 | 404 | 409;
      readonly code: string;
      readonly reason?: HostedRefusalReason;
    };

const recoveryRequired = (session: ManagedSession): HostedActionResolution => ({
  status: 409,
  code: 'hosted_turn_recovery_required',
  // A stopped writer is the narrower state, so it is named even when the
  // Session is also recovery-blocked.
  // 書き手の停止（writes stopped）の方がより限定的な状態なので、セッションが回復待ちで
  // ブロックされている場合でも、そちらを理由として示す。
  reason: session.authority.writesStopped ? 'writes_stopped' : 'turn_blocked',
});

const ENDED_CODES = {
  expired: 'action_expired',
  cancelled: 'action_cancelled',
} as const;

/**
 * Records a trusted final decision for a Hosted tool approval. The same
 * decision is idempotent; a different or late one is refused. A blocked
 * Session still answers what is already recorded but writes nothing; it is
 * checked just before each write, since the Turn may block meanwhile.
 *
 * 日本語
 * Hosted ツール承認について、信頼された最終決定を記録する。同じ決定の再送は冪等で、異なる決定や
 * 遅すぎる決定は拒否される。ブロック中のセッションでも、既に記録済みの内容には応答するが、
 * 何も書き込まない。その間に Turn がブロックされうるので、書き込みの直前ごとに確認する。
 *
 * 【補足】beginResolution/endResolution で囲むことで、処理中に待機者が park（凍結）されるのを防ぐ。
 * try/finally は Java と同じで、例外時も endResolution が必ず呼ばれる。
 */
export async function resolveHostedAction(
  session: ManagedSession,
  waiters: HostedApprovalWaiters,
  requestId: string,
  body: unknown,
  isBlocked: () => boolean = () => false,
): Promise<HostedActionResolution> {
  waiters.beginResolution(requestId);
  try {
    return await resolveHostedActionRegistered(
      session,
      waiters,
      requestId,
      body,
      isBlocked,
    );
  } finally {
    waiters.endResolution(requestId);
  }
}

// 【補足】resolveHostedAction の本体。手順:
//   1. アクションが無ければ 404。リクエスト本文を検証（キーはちょうど 3 つ: optionId か answers、
//      inputRevision、policyRevision）。不一致は 400。
//   2. v4 なら回答を正規化し、決定バイト列とダイジェストを作る。
//   3. 期限切れならまず expired として確定させる。
//   4. 既に記録済み（決定/期限切れ/取り消し）ならそれに応じて応答（同じ決定なら 200、違えば 409）。
//   5. 決定本文を managed-action-decision として公開し、再度競合を確認してから resolveAction で記録。
//   6. 待機中の Turn を notify で起こす。
// 書き込み失敗時（failed）は、競合で勝った状態を返すか、書き込み不能なら回復必要（409）を返し、
// それ以外は再スローして再試行可能なエラーとして扱う。
async function resolveHostedActionRegistered(
  session: ManagedSession,
  waiters: HostedApprovalWaiters,
  requestId: string,
  body: unknown,
  isBlocked: () => boolean = () => false,
): Promise<HostedActionResolution> {
  const authority = session.authority;
  const existing = authority.action(requestId);
  if (existing === undefined) return { status: 404, code: 'action_not_found' };
  const options = await readHostedActionOptions(session, existing);
  const request =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined;
  const optionId = request?.['optionId'];
  if (
    request === undefined ||
    Object.keys(request).length !== 3 ||
    (options.v === 4
      ? !Object.hasOwn(request, 'answers')
      : typeof optionId !== 'string' ||
        !options.options.some((option) => option.id === optionId)) ||
    request['inputRevision'] !== existing.inputRevision ||
    request['policyRevision'] !== options.policyRevision
  )
    return { status: 400, code: 'invalid_action_response' };
  const writable = () => !isBlocked() && !authority.writesStopped;
  let answers: HostedQuestionAnswer[] | undefined;
  try {
    if (options.v === 4)
      answers = normalizeHostedQuestionAnswers(
        options.questions,
        request['answers'],
      );
  } catch (cause) {
    if (!(cause instanceof HostedQuestionInputError)) throw cause;
    return { status: 400, code: 'invalid_action_response' };
  }
  const bytes = answers
    ? hostedQuestionDecisionBytes(
        answers,
        existing.inputRevision,
        options.policyRevision,
      )
    : decisionBytes(
        optionId as string,
        existing.inputRevision,
        options.policyRevision,
      );
  const response = {
    requestId,
    state: 'decided' as const,
    ...(answers ? { answers } : { optionId: optionId as string }),
  };
  const digest = createHash('sha256').update(bytes).digest('hex');
  const decided = (action: ManagedSessionAction): HostedActionResolution =>
    action.decisionRef?.digest === digest
      ? { status: 200, body: response }
      : { status: 409, code: 'action_already_resolved' };
  // What is already recorded is answered as it stands, blocked or not.
  // 既に記録済みのものは、ブロック中かどうかに関係なく、その状態のまま応答する。
  const recorded = (): HostedActionResolution | undefined => {
    const action = authority.action(requestId)!;
    if (action.state === 'expired' || action.state === 'cancelled')
      return { status: 409, code: ENDED_CODES[action.state] };
    return action.state === 'decided' ? decided(action) : undefined;
  };
  // A write that failed: answer what won the race, or report a Session that
  // can no longer write, where no retry can succeed, and wake the waiting
  // Turn so it stops now rather than at the expiry. Anything else is
  // retryable.
  // 書き込みが失敗した場合: 競合で勝った結果を応答するか、もう書き込めないセッション（再試行しても
  // 成功しない）であることを報告し、待機中の Turn を起こして期限を待たずに今すぐ止めさせる。
  // それ以外の失敗は再試行可能として扱う（例外を再スロー）。
  const failed = (cause: unknown): HostedActionResolution => {
    const raced = recorded();
    if (raced) {
      if (authority.action(requestId)!.state === 'decided')
        waiters.notify(requestId);
      return raced;
    }
    if (writable()) throw cause;
    waiters.notify(requestId);
    return recoveryRequired(session);
  };
  if (
    authority.action(requestId)!.state === 'requested' &&
    Date.now() >= options.expiresAt
  ) {
    if (!writable()) return recoveryRequired(session);
    try {
      await endHostedAction(session, requestId, 'expired', writable);
    } catch (cause) {
      return failed(cause);
    }
    waiters.notify(requestId);
  }
  const current = recorded();
  if (current) return current;
  if (!writable()) return recoveryRequired(session);
  const decisionRef = await session.resources.publish(
    'managed-action-decision',
    bytes,
  );
  // Another answer, the expiry or a cancel may have landed meanwhile.
  // 公開（publish）の await 中に、別の回答・期限切れ・取り消しが記録された可能性がある。
  const landed = recorded();
  if (landed) return landed;
  if (!writable()) return recoveryRequired(session);
  try {
    await authority.resolveAction(
      {
        operation: 'resolveAction',
        commandId: `resolveAction:${requestId}:decided`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: digest,
      },
      { requestId, state: 'decided', decisionRef },
      // Asked again inside the authority's queue, since the Turn may block
      // while this write waits behind others.
      // この書き込みが他の書き込みの後ろで待つ間に Turn がブロックされうるので、
      // 権威（authority）のキューの中でもう一度確認する。
      writable,
    );
  } catch (cause) {
    return failed(cause);
  }
  waiters.notify(requestId);
  return { status: 200, body: response };
}

// 【補足】HostedApprovalWaiters.wait() の onPoll に渡す関数を作る（クロージャを返す高階関数）。
// 待機中に承認設定が変わり（例: default → yolo）、このツールがもう承認不要になった場合、
// 自動的に allow を記録して待機を終わらせる。人の判断が必須（requiresHumanDecision）、中断済み、
// 書き込み停止、既に requested でない、まだ承認が必要、のいずれかなら何もしない。
// ブロック中は例外を投げて待機を失敗させる。呼び出し元: hosted-workspace-tool-turn.ts、
// hosted-harness-session/turn.ts、hosted-approval-selection.ts。
export function hostedLiveApprovalPoll(
  session: ManagedSession,
  waiters: HostedApprovalWaiters,
  options: HostedActionOptions,
  readSettings: () => Promise<HostedApprovalSettings>,
  signal: AbortSignal,
  globProfile = false,
  isBlocked: () => boolean = () => false,
): () => Promise<void> {
  return async () => {
    if (isBlocked())
      throw new Error('Hosted approval policy is recovery blocked.');
    const settings = await readSettings();
    if (isBlocked())
      throw new Error('Hosted approval policy is recovery blocked.');
    if (
      options.requiresHumanDecision === true ||
      signal.aborted ||
      session.authority.writesStopped ||
      session.authority.action(options.requestId)?.state !== 'requested' ||
      hostedApprovalAsks(settings, options.toolName, globProfile)
    )
      return;
    const result = await resolveHostedAction(
      session,
      waiters,
      options.requestId,
      {
        optionId: 'allow',
        inputRevision: options.inputRevision,
        policyRevision: options.policyRevision,
      },
      () => signal.aborted || isBlocked(),
    );
    if (result.status !== 200 && result.status !== 409)
      throw new Error(`Hosted live approval failed: ${result.code}`);
  };
}
