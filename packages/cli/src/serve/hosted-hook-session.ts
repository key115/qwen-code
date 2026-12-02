/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションでユーザー定義の Hook（PreToolUse / PostToolUse /
// PermissionRequest / Stop など、エージェントの各イベントで実行される拡張処理）を実行する
// HostedHookSession を実装する。Hook のカタログ（定義一覧）登録と、1 回のイベント発生
// （occurrence）ごとの実行計画（plan）・各 Hook の実行結果を、セッションのジャーナル
// （extension record の 'hook_registration' / 'hook_execution' ドメイン）に先行書き込みしながら、
// HostedWorkspaceBroker（hosted-workspace-broker.ts）経由でワークスペースのランタイムへ配送する。
// プロセス再起動後も記録から実行状況を照合（reconcile）・再開でき、二重実行を避けられる。
// 主な呼び出し元:
// - hosted-harness-session/session-open.ts / configuration-routes.ts: new HostedHookSession(...)
// - hosted-harness-model.ts / hosted-harness-session/lifecycle-routes.ts: fire() でイベント発火
// - hosted-workspace-tool-turn.ts: ツール実行前後の Hook、semanticInputDigest() 等の補助関数
// Hook の種類: command（シェルコマンド）/ http / function はブローカー経由でランタイム実行、
// prompt（LLM に判断させる Hook）だけはプロセス内で HostedPromptHookRunner により実行する。
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { HookAggregator } from '@qwen-code/qwen-code-core/hooks/hookAggregator.js';
import { applyHookOutputToInput } from '@qwen-code/qwen-code-core/hooks/hook-sequential-input.js';
import {
  getHookMatcherTarget,
  getToolMatcherTargets,
} from '@qwen-code/qwen-code-core/hooks/hookPlanner.js';
import { matchesHookPattern } from '@qwen-code/qwen-code-core/hooks/hook-matcher.js';
import {
  HookEventName,
  HookType,
  StopHookOutput,
  createHookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  HookConfig,
  HookInput,
  HookOutput,
  HookExecutionResult,
  PromptHookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionKey,
  ManagedSessionSubject,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedHookRestoreActivationId } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-activation.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { ExtensionRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import {
  parseHookExecution,
  parseHookRegistration,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import type {
  HookExecution,
  HookRegistration,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { MANAGED_HOOK_MAX_REQUEST_BYTES } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type {
  ManagedHookCatalog,
  ManagedHookCatalogPin,
  ManagedHookControl,
  ManagedHookDescriptor,
  ManagedHookOperationView,
  ManagedHookResult,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  fencedMountHandback,
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import type { HostedWorkspaceBrokerOptions } from './hosted-workspace-broker.js';
import { waitForTurn } from './hosted-turn-wait.js';
import { hostedShellInputError } from './hosted-shell-input.js';

// 【補足】Hook の永続記録と実状態が食い違う/結果不明などで、元の実行の照合が必要なことを示す例外。
export class HostedHookRecoveryRequiredError extends Error {
  constructor() {
    super('Hosted Hook requires reconciliation of its original execution.');
  }
}

// 【補足】同じ occurrence ID で異なる入力が渡された（冪等キーの衝突）ことを示す例外。
export class HostedHookInputConflictError extends Error {
  constructor() {
    super('Hook occurrence input conflict.');
  }
}

// 【補足】prompt 型 Hook をプロセス内で実行する関数の型。呼び出し側（モデル実行層）が
// LLM 呼び出しを含む実装を注入する。
export type HostedPromptHookRunner = (
  config: PromptHookConfig,
  event: HookEventName,
  input: HookInput,
  signal: AbortSignal,
) => Promise<HookExecutionResult>;

/**
 * Marks the PreToolUse and PermissionRequest plans of a tool call whose
 * PermissionRequest ran on the input PreToolUse left. An untagged plan
 * belongs to the earlier order, which ran PermissionRequest first.
 *
 * 日本語
 * PreToolUse が残した入力に対して PermissionRequest を実行したツール呼び出しの、PreToolUse と
 * PermissionRequest の計画（plan）に付ける印。この印が無い計画は、PermissionRequest を先に実行して
 * いた以前の順序に属する。
 * 【補足】保存済み計画の再開時に、実行順序の取り違えを防ぐためのバージョンタグ。
 * `typeof HOSTED_TOOL_INPUT_ORDER` は定数値そのもの（'pre-permission/2'）をリテラル型にする。
 */
export const HOSTED_TOOL_INPUT_ORDER = 'pre-permission/2';
export type HostedToolInputOrder = typeof HOSTED_TOOL_INPUT_ORDER;

// 【補足】1 回のイベント発生（occurrence）に対する実行計画。永続リソースとして保存され、
// 再開時にも同じ計画で実行される。
// - registrationId: どのカタログ登録に基づく計画か
// - input: Hook に渡す入力
// - hooks: 実行対象の Hook 一覧（マッチ済み・重複除去済み）
// - sequential: true なら順次実行し、前の Hook の出力で入力を書き換えながら進む
// - messagesRef: function 型 Hook に渡す会話履歴の参照
// - refusedInputDigest: サイズ超過で入力を保存できなかった場合の入力ダイジェスト（hooks は空になる）
// - toolInputOrder: ツール入力の実行順序タグ
interface HookPlan {
  readonly registrationId: string;
  readonly input: HookInput;
  readonly hooks: readonly ManagedHookDescriptor[];
  readonly sequential: boolean;
  readonly messagesRef?: ManagedSessionDurableRef;
  readonly refusedInputDigest?: string;
  readonly toolInputOrder?: HostedToolInputOrder;
}

// 【補足】非同期でない command 型 Hook か。
function isSynchronousCommand(hook: ManagedHookDescriptor): boolean {
  return !hook.async && hook.config.type === HookType.Command;
}

// 【補足】計画内の同期 command Hook の序数（1 始まり）一覧。Stop の旧形式ブロック判定に使う。
function synchronousCommandOrdinals(plan: HookPlan): number[] {
  return plan.hooks.flatMap((hook, index) =>
    isSynchronousCommand(hook) ? [index + 1] : [],
  );
}

function isLegacyCommandStopBlock(receipt: ManagedHookResult): boolean {
  // Older Stop consumers used the continue flag to recognize this block.
  // 日本語: 古い Stop の利用側は continue フラグでこのブロックを認識していた。
  return (
    !receipt.success &&
    receipt.outcome === 'blocking' &&
    receipt.output?.continue === false
  );
}

// 【補足】非同期 Hook が「受け付けられた」ことを示す成功結果（完了を待たずに返す）。
function asyncAdmission(): ManagedHookResult {
  return { success: true, outcome: 'success', duration: 0 };
}

function isCommandCompletion(result: ManagedHookResult): boolean {
  // The runner also synthesizes a deny decision for a silent exit 2.
  // 日本語: 実行側は、何も出力せず終了コード 2 で終わった場合にも deny の判定を合成する。
  // 【補足】command Hook が実際に完了した結果か（未開始でなく、成功・出力あり・deny 判定のいずれか）。
  return (
    !result.notStarted &&
    (result.success ||
      result.stdout !== undefined ||
      result.stderr !== undefined ||
      (result.outcome === 'blocking' && result.output?.decision === 'deny'))
  );
}

function hookExecutionResult(
  result: ManagedHookResult,
  hook: ManagedHookDescriptor,
  event: HookEventName,
): HookExecutionResult {
  // A saved async receipt may settle after the occurrence was admitted.
  // 日本語: 保存済みの非同期 Hook の受領結果は、発生（occurrence）が受け付けられた後に確定することがある。
  // 【補足】Stop イベントの非同期 Hook は、後から完了結果が出ても「受け付け」結果として扱い、
  // 判定に影響させない。また旧形式の同期 command の Stop ブロックは decision='deny' に補正する。
  const { error, ...receipt } =
    event === HookEventName.Stop && hook.async && isCommandCompletion(result)
      ? asyncAdmission()
      : result;
  const output = receipt.output;
  if (
    event === HookEventName.Stop &&
    isSynchronousCommand(hook) &&
    isLegacyCommandStopBlock(result) &&
    output?.decision !== 'block' &&
    output?.decision !== 'deny'
  ) {
    receipt.output = { ...output, decision: 'deny' };
  }
  return {
    ...receipt,
    hookConfig: hook.config as HookConfig,
    eventName: event,
    ...(error ? { error: new Error(error) } : {}),
  };
}

// 【補足】拡張機能バンドル由来の構成スコープ・オーナー ID の接頭辞と、Hook レコードのコミット操作名。
const CONFIG_SCOPED_OWNER_PREFIX = 'extensions-components-';
const HOOK_COMMIT_OPERATION = 'commitHookRecord';

/**
 * The config-scoped owner an active extension bundle names. The same id is
 * recomputed on every load of that configRevision, so a terminal release
 * tombstones the id a later load must re-acquire (R13-1). One builder for every
 * producer, so the predicate below cannot silently stop recognising an owner
 * the Harness still constructs.
 *
 * 日本語
 * アクティブな拡張機能バンドルが指名する構成スコープのオーナー ID。同じ configRevision を読み込む
 * たびに同じ ID が再計算されるため、終端的な解放は後の読み込みが再取得しなければならない ID を
 * 墓標化してしまう（R13-1）。生成側はすべてこの 1 つのビルダーを使い、下の判定関数が、ハーネスが
 * まだ生成しているオーナーを黙って認識しなくなることがないようにする。
 * 【補足】呼び出し元: hosted-harness-session/session-open.ts、configuration-routes.ts、runtime-ownership.ts。
 */
export function hostedConfigScopedOwnerId(
  sessionKey: ManagedSessionKey,
  configRevision: number,
): string {
  return `${CONFIG_SCOPED_OWNER_PREFIX}${digest([sessionKey, configRevision])}`;
}

/**
 * Recognises an id built by `hostedConfigScopedOwnerId`. Only trustworthy
 * for ids the Harness constructed: a channel `inputId` is client-chosen and
 * carries no prefix rule, so shape alone never proves ownership.
 *
 * 日本語
 * `hostedConfigScopedOwnerId` で作られた ID かを判定する。ハーネス自身が組み立てた ID に対してのみ
 * 信頼できる: チャネルの `inputId` はクライアントが選ぶもので接頭辞の規則が無いため、形だけでは
 * 所有権の証明にならない。
 */
export function isHostedConfigScopedOwner(runtimeSessionId: string): boolean {
  return runtimeSessionId.startsWith(CONFIG_SCOPED_OWNER_PREFIX);
}

// 【補足】JSON 化した値が 60 KiB を超えるか。Hook の計画・入力・結果は 1 リソースあたり
// 60 KiB に制限されている。
function exceedsHookResourceLimit(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value)) > 60 * 1024;
}

// 【補足】サイズ制限超過時に返すブロック出力。PermissionRequest では明示的に deny + interrupt
// （中断）にし、制限超過がツール許可として扱われないようにする（フェイルクローズ）。
function byteLimitOutput(event: HookEventName): HookOutput {
  return {
    continue: false,
    decision: 'block',
    reason:
      'Hook data exceeds the 60 KiB resource or 8 MiB control/transaction limit.',
    ...(event === HookEventName.PermissionRequest
      ? {
          hookSpecificOutput: {
            decision: { behavior: 'deny', interrupt: true },
          },
        }
      : {}),
  };
}

// 【補足】順次実行（sequential）で、前の Hook の出力を次の Hook の入力に反映する。
// 共有ヘルパー applyHookOutputToInput() で基本反映し、PreToolUse 以外では updatedInput
// （PermissionRequest では decision.updatedInput）を tool_input に、updatedPrompt を prompt に反映する。
function sequentialInput(
  input: HookInput,
  result: Pick<ManagedHookResult, 'success' | 'output'>,
  event: HookEventName,
): HookInput {
  if (!result.success || !result.output) return input;
  const effective = applyHookOutputToInput(input, result.output, event);
  const output = result.output.hookSpecificOutput;
  const decision =
    event === HookEventName.PermissionRequest
      ? (output?.['decision'] as { updatedInput?: unknown } | undefined)
      : undefined;
  const updatedInput = decision?.updatedInput ?? output?.['updatedInput'];
  return {
    ...effective,
    // PreToolUse replacements are validated by the shared helper above.
    // 日本語: PreToolUse の置き換えは上の共有ヘルパーで検証済み。
    ...(event !== HookEventName.PreToolUse &&
    updatedInput &&
    typeof updatedInput === 'object'
      ? { tool_input: updatedInput }
      : {}),
    ...(typeof output?.['updatedPrompt'] === 'string'
      ? { prompt: output['updatedPrompt'] }
      : {}),
  };
}

// 【補足】PreToolUse / PermissionRequest で、Hook による書き換え後のシェルツール入力が不正か
// （hostedShellInputError で検出）。不正なら以降の Hook 実行を打ち切る。
function malformedShellInput(input: HookInput, event: HookEventName): boolean {
  return (
    (event === HookEventName.PreToolUse ||
      event === HookEventName.PermissionRequest) &&
    'tool_name' in input &&
    'tool_input' in input &&
    hostedShellInputError(input['tool_name'], input['tool_input']) !== undefined
  );
}

// 【補足】シェル入力が不正になった場合、Hook 出力中の入力置き換え（tool_input / updatedInput）を
// 取り除き、元の（不正な）入力をそのまま updatedInput として返す。これによりツール側の検証で
// 拒否されるようにする【推測】。出力がサイズ超過なら byteLimitOutput に理由を付けて返す。
function shellRefusalOutput(
  output: HookOutput | undefined,
  input: HookInput,
  event: HookEventName,
): HookOutput | undefined {
  if (
    !('tool_name' in input) ||
    !('tool_input' in input) ||
    !malformedShellInput(input, event)
  )
    return output;
  const specific = { ...output?.hookSpecificOutput };
  delete specific['tool_input'];
  delete specific['updatedInput'];
  const refusal = {
    ...output,
    hookSpecificOutput: {
      ...specific,
      ...(event === HookEventName.PermissionRequest
        ? {
            decision: {
              ...(specific?.['decision'] as
                | Record<string, unknown>
                | undefined),
              updatedInput: input['tool_input'],
            },
          }
        : { updatedInput: input['tool_input'] }),
    },
  };
  return exceedsHookResourceLimit({ output: refusal })
    ? {
        ...byteLimitOutput(event),
        stopReason: hostedShellInputError(
          input['tool_name'],
          input['tool_input'],
        ),
      }
    : refusal;
}

// 【補足】Hook 入力から、実行ごとに変わる付随情報（session_id、cwd、timestamp、messages 等）を
// 取り除いた「意味的な入力」を返す。同一イベントかどうかの比較に使う。
// JSON 往復で undefined 等を落とし、比較可能なプレーンオブジェクトにする。
function semanticInput(value: object): Record<string, unknown> {
  const fields = { ...value } as Record<string, unknown>;
  for (const key of [
    'session_id',
    'transcript_path',
    'cwd',
    'hook_event_name',
    'timestamp',
    'messages',
  ])
    delete fields[key];
  return JSON.parse(JSON.stringify(fields)) as Record<string, unknown>;
}

// 【補足】意味的な入力の SHA-256。JSON.stringify の replacer でオブジェクトのキーを毎回ソートし、
// キー順序に依存しない安定したダイジェストにする。hosted-workspace-tool-turn.ts でも計画照合に使う。
export function semanticInputDigest(value: object): string {
  return createHash('sha256')
    .update(
      JSON.stringify(semanticInput(value), (_key, item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([left], [right]) =>
                left < right ? -1 : left > right ? 1 : 0,
              ),
            )
          : item,
      ),
    )
    .digest('hex');
}

// 【補足】保存済み計画と一致するツール Hook のフィールドを復元する。permission_mode（default /
// auto-edit / yolo）を候補として当てはめ、計画の入力ダイジェストと一致したものを返す。
// サイズ超過で入力が保存されていない計画（refusedInputDigest あり）では 3 モードすべてを試す。
// 一致しなければ undefined。呼び出し元: hosted-workspace-tool-turn.ts。
export function recordedToolHookFields(
  plan: { input: Record<string, unknown>; refusedInputDigest?: string },
  fields: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const modes = plan.refusedInputDigest
    ? ['default', 'auto-edit', 'yolo']
    : [plan.input['permission_mode']];
  for (const mode of modes) {
    if (
      typeof mode !== 'string' ||
      !['default', 'auto-edit', 'yolo'].includes(mode)
    )
      continue;
    const candidate = { ...fields, permission_mode: mode };
    if (
      (plan.refusedInputDigest ?? semanticInputDigest(plan.input)) ===
      semanticInputDigest(candidate)
    )
      return candidate;
  }
  return undefined;
}

/** Whether a saved plan was made for these event fields. （保存済み計画がこのイベントフィールド用に作られたものか） */
function plannedFor(plan: HookPlan, fields: object): boolean {
  return plan.refusedInputDigest
    ? plan.refusedInputDigest === semanticInputDigest(fields)
    : isDeepStrictEqual(semanticInput(plan.input), semanticInput(fields));
}

// 【補足】キャンセル時の Hook 結果（continue=false・block）。
function cancelledResult(): ManagedHookResult {
  return {
    success: false,
    outcome: 'cancelled',
    duration: 0,
    output: {
      continue: false,
      decision: 'block',
      reason: 'Hook execution cancelled.',
    },
  };
}

// 【補足】ランタイム側にハンドラーが無い/コマンド隔離が使えないため実行できなかったか。
// この場合は「未開始が証明済み」だがリカバリー要として扱う。
function executionUnavailable(response: ManagedHookOperationView): boolean {
  return (
    response.state === 'settled' &&
    (response.error?.code === 'managed_hook_handler_unavailable' ||
      response.error?.code === 'managed_hook_command_isolation_unavailable')
  );
}

/**
 * A release the Broker refuses because the owner still holds unfinished work —
 * the shape an operation whose module evaluation was abandoned answers with
 * when its Runtime certified the cancellation as settled; a current Runtime
 * fences such an evaluation as outcome_unknown before any release is
 * attempted. The producers name that one condition with a dedicated code:
 * every other 409 stays a plain refusal, because the class defaults are
 * catch-alls an identity mismatch or any unexpected provider error shares —
 * absorbing those as fences wedged close() into a recovery-required error
 * for a Session holding no Hook work at all. `runtime_session_held` joins the
 * fence (#13856): a live background run holding the owner's Runtime is the
 * same "keep it attached, retry once it exits" shape as the module-evaluation
 * hold.
 *
 * 日本語
 * オーナーが未完了の作業をまだ保持しているためにブローカーが拒否する解放。これは、モジュール評価が
 * 放棄された操作について、ランタイムがキャンセルを確定済みと認定したときに返す形である（現行の
 * ランタイムは、解放を試みる前にそうした評価を outcome_unknown として遮断（fence）する）。生成側は
 * この 1 つの状態を専用コードで示す: それ以外の 409 はすべて単なる拒否のままにする。クラスの既定値は
 * ID の不一致や想定外のプロバイダーエラーも共有する包括的なものなので、それらをフェンスとして吸収すると、
 * Hook 作業を何も持たないセッションの close() がリカバリー要エラーで詰まってしまったからである。
 * `runtime_session_held` もフェンスに加える（#13856）: オーナーのランタイムを保持している実行中の
 * バックグラウンド処理は、モジュール評価の保持と同じ「接続したままにし、終了したら再試行する」形だから。
 */
function holdFencedRelease(cause: unknown): boolean {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 409 &&
    (cause.code === 'managed_runtime_owner_hold_pending' ||
      cause.code === 'runtime_session_held')
  );
}

// 【補足】値の JSON の SHA-256（ID 生成・内容比較用）。
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const debugLogger = createDebugLogger('HOSTED_HOOK_SESSION');

// Committed record revisions are immutable objects, so each is validated
// once however often the Session's history is scanned.
// 日本語: コミット済みのレコードリビジョンはイミュータブルなオブジェクトなので、セッション履歴を
// 何度走査しても各リビジョンの検証は 1 回で済ませる。
// 【補足】WeakMap はキーのオブジェクトが不要になれば GC で自動的にエントリが消えるマップ
// （Java の WeakHashMap に近い）。パース結果のキャッシュに使っている。
const parsedExecutions = new WeakMap<object, HookExecution>();

function savedExecution(record: unknown): HookExecution {
  let parsed = parsedExecutions.get(record as object);
  if (parsed === undefined) {
    parsed = parseHookExecution(record);
    parsedExecutions.set(record as object, parsed);
  }
  return parsed;
}

// 【補足】イベント名と発生 ID から、計画マーカー（'__plan__'）レコードの ID を作る。
export function hostedHookOccurrenceId(
  event: HookEventName,
  occurrenceId: string,
): string {
  return `hook-plan-${digest([event, occurrenceId])}`;
}

// 【補足】Hook カタログのピン（catalogId / catalogRevision / definitionDigest のちょうど 3 キー）を
// 厳格に検証してパースする。呼び出し元: session-open.ts、configuration-routes.ts。
export function parseHostedHookPin(value: unknown): ManagedHookCatalogPin {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hook catalog pin.');
  const pin = value as Record<string, unknown>;
  if (
    Object.keys(pin).sort().join(',') !==
      'catalogId,catalogRevision,definitionDigest' ||
    typeof pin['catalogId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(pin['catalogId']) ||
    !Number.isSafeInteger(pin['catalogRevision']) ||
    (pin['catalogRevision'] as number) < 1 ||
    typeof pin['definitionDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(pin['definitionDigest'])
  )
    throw new Error('Invalid Hook catalog pin.');
  return {
    catalogId: pin['catalogId'],
    catalogRevision: pin['catalogRevision'] as number,
    definitionDigest: pin['definitionDigest'],
  };
}

// 【補足】1 セッション分の Hook 実行を管理するクラス。主なフィールド:
// - broker / ownsBroker: ランタイムへの窓口と、それを自分が所有しているか（MCP に委譲すると false）
// - acquired / acquiring: オーナー（マウント）取得済みか / 取得処理中の共有 Promise
// - catalog / registration: 現在有効な Hook カタログとその登録レコード
// - pending: 実行中の個々の Hook（結果 Promise・非同期受付 Promise・中断用 AbortController）
// - recoveredBrokers / releasedOwners / fencedOwners: 以前のオーナー（前回起動分など）用ブローカー、
//   解放済み、解放がフェンスで保留されたオーナーの集合
// - occurrences / occurrenceQueue: 実行中の発生と、それらを 1 件ずつ直列実行するためのキュー
// - writes: ジャーナルへのコミットを直列化するチェーン
// - stopPlans / children: Stop 計画と子実行のグルーピングのキャッシュ
// - messagesProvider: function Hook に渡す会話履歴の供給関数
export class HostedHookSession {
  readonly broker: HostedWorkspaceBroker;
  private ownsBroker: boolean;
  private acquired = false;
  private acquiring?: Promise<void>;
  private readonly aggregator = new HookAggregator();
  private catalog?: ManagedHookCatalog;
  private registration?: HookRegistration;
  private readonly pending = new Map<
    string,
    {
      result: Promise<ManagedHookResult>;
      admitted: Promise<void>;
      abort: AbortController;
    }
  >();
  private readonly recoveredBrokers = new Map<string, HostedWorkspaceBroker>();
  private readonly releasedOwners = new Set<string>();
  private readonly fencedOwners = new Set<string>();
  private retrying?: Promise<void>;
  private readonly occurrences = new Map<
    string,
    {
      input: Record<string, unknown>;
      toolInputOrder?: HostedToolInputOrder;
      result: Promise<HookOutput | undefined>;
    }
  >();
  private writes: Promise<void> = Promise.resolve();
  private occurrenceQueue: Promise<void> = Promise.resolve();
  private readonly stopPlans = new Map<
    string,
    { promptId: unknown; commandOrdinals: number[] }
  >();
  private children?: {
    readonly sequence: number;
    readonly byOccurrence: Map<string, HookExecution[]>;
  };
  private messagesProvider?: () => Array<Record<string, unknown>>;

  /**
   * Construct only on a load activation. Release finds earlier owners by
   * load activations alone, so an owner named after a Hook operation's
   * activation or its restore would never be released by a successor.
   *
   * 日本語
   * ロード時のアクティベーション（activation）でのみ生成すること。解放処理はロード時の
   * アクティベーションだけから以前のオーナーを探すため、Hook 操作のアクティベーションやその復元の
   * 名前を付けたオーナーは、後継のインスタンスによって決して解放されなくなる。
   * 【補足】lifecycleV2 が有効なら最後の hook_execution レコードのオーナー ID を引き継ぎ、そうでなければ
   * 'hooks-activation-' + ハッシュ(activationId, epoch) をオーナー ID にする（runtimeSessionId 指定時はそれを使う）。
   * broker が渡された場合はそれを共有し、このインスタンスは所有しない（ownsBroker=false）。
   */
  constructor(
    private readonly options: HostedWorkspaceBrokerOptions,
    private readonly session: ManagedSession,
    private readonly initialPin: ManagedHookCatalogPin,
    broker?: HostedWorkspaceBroker,
    private readonly lifecycleV2: () => boolean = () => false,
    runtimeSessionId?: string,
  ) {
    this.ownsBroker = broker === undefined;
    const previous = lifecycleV2()
      ? session.authority.extensionRecordsInDomain('hook_execution').at(-1)
      : undefined;
    this.broker =
      broker ??
      new HostedWorkspaceBroker(
        options,
        this.key,
        runtimeSessionId ??
          (previous
            ? parseHookExecution(previous.record).runtimeSessionId
            : `hooks-activation-${digest([session.activation.activationId, session.activation.epoch])}`),
      );
  }

  private get key() {
    return this.session.authority.sessionHeader.sessionKey;
  }

  // 【補足】Hook カタログを読み込む。既に登録レコードがあれば確定させてからカタログを読み、
  // 無ければ初期ピンで configure() してカタログを取得・登録する。
  async ensureReady(signal?: AbortSignal): Promise<void> {
    if (this.catalog) return;
    const registrations =
      this.session.authority.extensionRecordsInDomain('hook_registration');
    const latest = registrations.at(-1);
    if (latest) {
      const registration = parseHookRegistration(latest.record);
      await this.settleRegistration(registration);
      this.registration = parseHookRegistration(
        this.session.authority.extensionRecord(
          'hook_registration',
          registration.registrationId,
        )!.record,
      );
      this.catalog = await this.read<ManagedHookCatalog>(
        registration.catalogRef,
      );
      return;
    }
    await this.configure(
      `hook-catalog-${digest(this.initialPin)}`,
      this.initialPin,
      0,
      signal,
    );
  }

  // 【補足】現在選択されているカタログのピン（確定済みの最新登録、無ければ初期ピン）。
  get selectedPin(): ManagedHookCatalogPin {
    const latest = this.session.authority
      .extensionRecordsInDomain('hook_registration')
      .filter((entry) => entry.run.state === 'settled')
      .at(-1);
    if (!latest) return this.initialPin;
    const registration = parseHookRegistration(latest.record);
    return {
      catalogId: registration.catalogId,
      catalogRevision: registration.catalogRevision,
      definitionDigest: registration.run.definition!.definitionDigest,
    };
  }

  // 【補足】ブローカー上でこのセッションの Hook オーナーを取得する。
  // - 取得済みなら、フェンスで保留中の以前のオーナーの解放だけ再試行する。
  // - 並行する Hook は 1 つの取得処理（acquiring）を共有する。
  // - lifecycleV2 でなければ、先に以前のオーナーを解放してから warm → acquire する。
  // - lifecycleV2 なら、実行レコードに記録されたランタイムがすべて同一であることを確認し、
  //   そのランタイムを指定して取得する。
  async acquire(): Promise<void> {
    if (this.acquired) {
      // A release absorbed on an earlier turn is retried here, so a fenced
      // owner does not stay attached for the rest of this instance's life.
      // 日本語: 以前のターンで吸収された解放をここで再試行し、フェンスされたオーナーがこの
      // インスタンスの存続期間中ずっと接続されたままにならないようにする。
      await this.retryFencedOwners();
      return;
    }
    // Parallel Hooks share one acquisition, so each earlier owner is
    // released once.
    // 日本語: 並行する Hook は 1 つの取得処理を共有するので、以前の各オーナーの解放は 1 回だけ行われる。
    this.acquiring ??= (async () => {
      try {
        if (!this.lifecycleV2()) await this.releaseEarlierOwners(false);
        if (this.lifecycleV2()) {
          const pins = this.session.authority
            .extensionRecordsInDomain('hook_execution')
            .filter(
              (entry) =>
                parseHookExecution(entry.record).runtimeSessionId ===
                this.broker.runtimeSessionId,
            )
            .flatMap((entry) => (entry.run.runtime ? [entry.run.runtime] : []));
          const runtime = this.broker.runtime;
          const expected =
            pins[0] ??
            (runtime && {
              runtimeBindingId: runtime.bindingId,
              generation: runtime.generation,
            });
          if (
            !expected ||
            pins.some(
              (pin) =>
                pin.runtimeBindingId !== expected.runtimeBindingId ||
                pin.generation !== expected.generation,
            )
          )
            throw new HostedHookRecoveryRequiredError();
          await this.broker.acquire(expected);
        } else {
          await this.broker.warm();
          await this.broker.acquire();
        }
        if (!this.broker.runtime) throw new HostedHookRecoveryRequiredError();
        this.acquired = true;
      } finally {
        this.acquiring = undefined;
      }
    })();
    await this.acquiring;
  }

  /**
   * `drain` belongs to the close alone: an acquire hands an earlier owner
   * back while the Session lives, so it must never stop a background run
   * that still provably holds that owner's Runtime (#13856).
   *
   * 日本語
   * `drain` は close 専用: 取得（acquire）はセッションが生きている間に以前のオーナーを返却するので、
   * そのオーナーのランタイムをまだ確実に保持しているバックグラウンド実行を止めてはならない（#13856）。
   * 【補足】以前のオーナー ID は (1) ジャーナルの activation.changed イベント（Hook 操作由来と復元を除く）
   * と (2) 実行レコードの runtimeSessionId から集め、確定済みのものだけを releaseOwner() する。
   */
  private async releaseEarlierOwners(drain: boolean): Promise<void> {
    if (!this.ownsBroker) return;
    const owners = new Map<string, boolean>();
    const { authority } = this.session;
    const restores = new Set<string>();
    // Activation is durable before even the first catalog request acquires.
    // 日本語: アクティベーションは、最初のカタログ要求が取得を行うより前に永続化されている。
    for (const event of authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    )) {
      if (event.kind !== 'activation.changed') continue;
      // Only a load constructs a Hook owner. A Hook operation's activation,
      // and the one it restores on finishing, never acquire.
      // 日本語: Hook オーナーを生成するのはロードだけ。Hook 操作のアクティベーションや、
      // その終了時に復元されるアクティベーションは取得を行わない。
      const activationId = event.payload['activationId'] as string;
      restores.add(managedHookRestoreActivationId(activationId));
      if (
        restores.has(activationId) ||
        (event.payload['subject'] as ManagedSessionSubject).type ===
          'hook_operation'
      )
        continue;
      const id = `hooks-activation-${digest([activationId, event.payload['epoch']])}`;
      if (id !== this.broker.runtimeSessionId && !this.releasedOwners.has(id))
        owners.set(id, true);
    }
    for (const record of this.executions()) {
      const id = record.runtimeSessionId;
      if (id === this.broker.runtimeSessionId || this.releasedOwners.has(id))
        continue;
      const settled =
        record.run.state !== 'recovery_blocked' &&
        (record.resultRef !== null ||
          record.run.execution === 'not_started_proven');
      owners.set(id, (owners.get(id) ?? true) && settled);
    }
    for (const [id, settled] of owners) {
      if (!settled) continue;
      await this.releaseOwner(id, drain);
    }
  }

  /**
   * Releases one earlier owner, absorbing the two refusals that are not
   * failures. A hold-fenced owner is kept in `fencedOwners` so a later turn
   * retries it: booking it released here would strand the Runtime owner for
   * the worker's lifetime, which is what blocks tools in the whole Workspace.
   * `drain` belongs to the close alone, as in `releaseEarlierOwners`.
   *
   * 日本語
   * 以前のオーナーを 1 つ解放し、失敗ではない 2 種類の拒否を吸収する。保持でフェンスされたオーナーは
   * `fencedOwners` に残して後のターンで再試行させる: ここで解放済みと記録すると、ワーカーの存続期間中
   * ランタイムのオーナーが取り残され、それがワークスペース全体のツールをブロックするからである。
   * `drain` は `releaseEarlierOwners` と同様に close 専用。
   * 【補足】吸収する拒否: (a) 404 runtime_session_not_found（既に存在しない → 解放済み扱い）、
   * (b) holdFencedRelease()（未完了作業で保持中 → fencedOwners に入れて後で再試行）。
   */
  private async releaseOwner(id: string, drain: boolean): Promise<void> {
    if (this.releasedOwners.has(id)) return;
    const broker =
      this.recoveredBrokers.get(id) ??
      new HostedWorkspaceBroker(this.options, this.key, id);
    try {
      await broker.release(drain ? { drain: true } : undefined);
    } catch (cause) {
      const absent =
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 404 &&
        cause.code === 'runtime_session_not_found';
      const holdFenced = holdFencedRelease(cause);
      if (!absent && !holdFenced) throw cause;
      const refusal =
        cause instanceof HostedWorkspaceBrokerRejection
          ? `${cause.status} ${cause.code}`
          : String(cause);
      this.recoveredBrokers.delete(id);
      if (holdFenced) {
        // The class defaults are the catch-alls an identity mismatch or any
        // unexpected provider error also answers with, so only the dedicated
        // hold code is absorbed as a fence. It keeps the Runtime owner
        // attached — the one outcome worth a line on the daemon's default
        // channel, where a debug logger is silent without --debug.
        // 日本語: クラスの既定値は ID 不一致や想定外のプロバイダーエラーも返す包括的なものなので、
        // フェンスとして吸収するのは専用の保持コードだけ。これはランタイムのオーナーを接続したままに
        // する —— デーモンの既定出力（stderr）に 1 行出す価値がある唯一の結果である（デバッグロガーは
        // --debug 無しでは何も出さない）。
        writeStderrLineSafe(
          `qwen serve: earlier Hook owner release refused (left attached, retried on a later turn): ${id} ${refusal}`,
        );
        this.fencedOwners.add(id);
        return;
      }
      // An absent owner is the routine, self-healing outcome — every
      // reconstructed Session re-walks its whole activation history — so it
      // stays off the daemon's default channel.
      // 日本語: オーナーが存在しないのは日常的で自己回復する結果（再構築されたセッションはすべて
      // アクティベーション履歴全体を走査し直す）なので、デーモンの既定出力には出さない。
      debugLogger.debug(
        `qwen serve: earlier Hook owner release refused (owner absent, booked released): ${id} ${refusal}`,
      );
    }
    this.recoveredBrokers.delete(id);
    this.fencedOwners.delete(id);
    this.releasedOwners.add(id);
  }

  // 【補足】fencedOwners に残っているオーナーの解放を再試行する（失敗は吸収して stderr に出す）。
  private async retryFencedOwners(): Promise<void> {
    if (this.fencedOwners.size === 0) return;
    // Parallel Hooks share one retry pass, and releasedOwners still guards
    // against releasing an owner twice. A refusal here must not escape: this
    // runs on an already-acquired Session, so failing the turn would let a
    // stale earlier owner break a healthy live one. Absorb, report, and leave
    // the owner fenced for the next turn.
    // 日本語: 並行する Hook は 1 回の再試行処理を共有し、releasedOwners が二重解放を防ぐ。ここでの拒否は
    // 外に漏らしてはならない: これは既に取得済みのセッション上で実行されるので、ターンを失敗させると
    // 古い以前のオーナーが健全な現行オーナーを壊すことになる。吸収して報告し、オーナーは次のターンの
    // ためにフェンスされたまま残す。
    this.retrying ??= (async () => {
      try {
        for (const id of [...this.fencedOwners]) {
          try {
            await this.releaseOwner(id, false);
          } catch (cause) {
            writeStderrLineSafe(
              `qwen serve: earlier Hook owner release retry failed, left attached: ${id} ${String(cause)}`,
            );
          }
        }
      } finally {
        this.retrying = undefined;
      }
    })();
    await this.retrying;
  }

  /**
   * Whether this Session's Hook owner currently holds the Workspace
   * mount — the tool turn must not mistake that hold for its own
   * acquisition-free state when a foreground child would need the mount.
   *
   * 日本語
   * このセッションの Hook オーナーが現在ワークスペースのマウントを保持しているか。フォアグラウンドの
   * 子プロセスがマウントを必要とするとき、ツールターン側がこの保持を「自分は何も取得していない状態」
   * と取り違えてはならないため公開している。
   */
  get mountHeld(): boolean {
    return this.acquired || this.broker.acquired;
  }

  /**
   * The config-scoped owner an active extension bundle names at construction
   * (`extensions-components-<hash(sessionKey, configRevision)>`). Unlike a
   * per-load `hooks-activation-*` owner, the same id is recomputed on every
   * load of the same configRevision, so a terminal release would tombstone
   * the id a later load must re-acquire (R13-1).
   *
   * 日本語
   * アクティブな拡張機能バンドルが生成時に指名する構成スコープのオーナー
   * （`extensions-components-<hash(sessionKey, configRevision)>`）か。ロードごとの
   * `hooks-activation-*` オーナーと違い、同じ configRevision のロードのたびに同じ ID が再計算される
   * ため、終端的な解放をすると後のロードが再取得しなければならない ID を墓標化してしまう（R13-1）。
   */
  private get deterministicOwner(): boolean {
    return isHostedConfigScopedOwner(this.broker.runtimeSessionId);
  }

  // 【補足】ブローカーの所有権を MCP セッションに委譲する（以後このクラスは解放しない）。
  // 未確定の Hook 作業があれば委譲できずリカバリー要。呼び出し元: configuration-routes.ts。
  delegateBrokerToMcp(): void {
    if (this.mountWorkUnproven()) throw new HostedHookRecoveryRequiredError();
    this.ownsBroker = false;
  }

  /**
   * The recovery-blocked turn's handback of this Session-scoped mount
   * (#13800), under the claim of the acquire that holds it now. Only Hook
   * work proven settled or never dispatched lets it go — the Broker cannot
   * see a Hook run — and the next acquire claims the mount again. The
   * owner's lease stays booked, so close() still runs the full release.
   *
   * 日本語
   * リカバリーでブロックされたターンが、このセッションスコープのマウントを返却するための関数を返す
   * （#13800）。現在マウントを保持している取得のクレームの下で行う。確定済み、または一度も送信されて
   * いないと証明された Hook 作業だけが返却を許す —— ブローカーは Hook の実行を見られないため ——
   * そして次の取得で再びマウントを要求する。オーナーのリースは記録されたままなので、close() では
   * 完全な解放処理が実行される。
   */
  mountHandback(): (() => Promise<void>) | undefined {
    const claim = this.broker.mountClaim();
    if (!this.ownsBroker || claim === undefined) return undefined;
    return async () => {
      if (!this.ownsBroker) return;
      if (this.mountWorkUnproven())
        throw new Error('Hook work on the Workspace mount is unproven.');
      await this.broker.releaseMount(claim);
      if (this.broker.mountClaim() === claim) this.acquired = false;
    };
  }

  /** Whether a Hook run on this owner's mount may still be running. （このオーナーのマウント上で Hook の実行がまだ動いている可能性があるか） */
  mountWorkUnproven(): boolean {
    return (
      this.acquiring !== undefined ||
      this.pending.size > 0 ||
      this.occurrences.size > 0 ||
      this.executions().some(
        (record) =>
          record.runtimeSessionId === this.broker.runtimeSessionId &&
          record.hookId !== '__plan__' &&
          !record.resultRef &&
          record.run.execution !== 'not_started_proven' &&
          record.run.execution !== 'intent',
      )
    );
  }

  /**
   * Whether this Session's Hook catalog holds an eligible non-prompt Hook
   * on a tool-result event. Any such Hook acquires the Session-owned mount
   * when its results complete — possibly after child-agent admission — so a
   * child must not be admitted while one exists. Command, http and function
   * Hooks all dispatch through the broker (`executionBroker`), so all three
   * hold the mount; only prompt Hooks run in-process and never take it.
   *
   * Scans the catalog without the `matcher` predicate dispatch applies, and
   * that breadth is the intent. A foreground child cannot share a batch with
   * a non-agent tool, so the only PostToolUse its parent fires that turn
   * carries `tool_name: 'agent'` and a narrower matcher could never match;
   * but a background child outlives the turn and later tools can match it.
   *
   * The `null` agent id matches this path's `hooks.fire(...)` payloads, which
   * never carry `agent_id`, so an agent-scoped Hook never counts here.
   *
   * 日本語
   * このセッションの Hook カタログに、ツール結果イベント上の対象となる非 prompt 型 Hook があるか。
   * そのような Hook は結果の完了時に（子エージェントの受け入れ後である可能性もある）セッション所有の
   * マウントを取得するので、それが存在する間は子エージェントを受け入れてはならない。command・http・
   * function の Hook はすべてブローカー（`executionBroker`）経由で送信されるため 3 種ともマウントを
   * 保持する。プロセス内で動く prompt Hook だけはマウントを取らない。
   *
   * 送信時に適用される `matcher` 条件を使わずにカタログを走査しており、その広さは意図的である。
   * フォアグラウンドの子は非エージェントツールとバッチを共有できないので、そのターンに親が発火する
   * PostToolUse は `tool_name: 'agent'` を持つものだけで、より狭い matcher では決して一致しない。
   * しかしバックグラウンドの子はターンより長く生き、後のツールがそれに一致しうる。
   *
   * エージェント ID に `null` を使うのは、この経路の `hooks.fire(...)` のペイロードが `agent_id` を
   * 持たないことに合わせたもので、エージェントスコープの Hook はここでは数えられない。
   */
  get hasMountableToolResultHooks(): boolean {
    // Only settled executions are spent: an unsettled once-Hook is what
    // executeHook re-drives on a restored Session, and re-driving it takes
    // the Session-owned mount. dispatch keeps its own broader set.
    // 日本語: 使用済みとみなすのは確定済みの実行だけ。未確定の once Hook は、復元されたセッションで
    // executeHook が再実行するものであり、再実行はセッション所有のマウントを取る。送信側（dispatch）は
    // 独自のより広い集合を持つ。
    const usedOnce = new Set(
      this.executions()
        .filter(
          (entry) =>
            entry.run.state !== 'recovery_blocked' &&
            (entry.resultRef !== null ||
              entry.run.execution === 'not_started_proven'),
        )
        .map((entry) => entry.onceKey),
    );
    return (
      this.catalog?.hooks.some(
        (hook) =>
          hook.config.type !== HookType.Prompt &&
          this.isHookEligible(hook, usedOnce, null) &&
          (hook.eventName === HookEventName.PostToolUse ||
            hook.eventName === HookEventName.PostToolUseFailure ||
            hook.eventName === HookEventName.PostToolBatch),
      ) ?? false
    );
  }

  // 【補足】Hook が実行対象になりうるか: 有効、信頼済みソース、オーナーがこのセッション、
  // エージェントスコープなら同じエージェント、once Hook なら未使用。
  private isHookEligible(
    hook: ManagedHookDescriptor,
    usedOnce: ReadonlySet<string | null>,
    agentId: string | null,
  ): boolean {
    return (
      hook.enabled !== false &&
      hook.sourceTrusted !== false &&
      (!hook.owner || hook.owner.sessionId === this.key.sessionId) &&
      (!hook.agentScope ||
        (hook.owner !== undefined && hook.owner.agentId === agentId)) &&
      (!hook.onceKey || !usedOnce.has(hook.onceKey))
    );
  }

  // 【補足】未確定の Hook 実行レコードがあるか（あれば新しい発生の送信前にリカバリーが必要）。
  get hasPendingOperations(): boolean {
    return this.pendingRecords().length > 0;
  }

  // 【補足】保留中とみなすレコード: recovery_blocked、または結果が無く未開始証明もないもので、
  // 計画マーカー自体か、マーカーの結果がまだ無い発生の子。
  private pendingRecords(): HookExecution[] {
    return this.executions().filter((record) => {
      if (record.run.state === 'recovery_blocked') return true;
      if (record.resultRef || record.run.execution === 'not_started_proven')
        return false;
      if (record.hookId === '__plan__') return true;
      const marker = this.session.authority.extensionRecord(
        'hook_execution',
        record.occurrenceId,
      );
      return !marker || savedExecution(marker.record).resultRef === null;
    });
  }

  /**
   * One non-cancelling status poll for exactly the records the pending gate
   * counts — never the wider unsettled set, since a failed lookup commits and
   * an acknowledged async Hook whose marker already carries its result must
   * not be tombstoned by an unrelated fence's reconciliation. A child whose
   * own occurrence marker is pending is reached through the marker's fan-out
   * rather than polled again here. Poll only: a fenced occurrence is never
   * re-dispatched.
   *
   * 日本語
   * 保留ゲートが数えるレコードちょうどに対して、キャンセルを伴わない状態ポーリングを 1 回ずつ行う ——
   * より広い未確定集合は対象にしない。失敗した照会はコミットを伴い、マーカーが既に結果を持つ受理済みの
   * 非同期 Hook が、無関係なフェンスの照合によって墓標化されてはならないから。自身の発生マーカーが
   * 保留中の子は、ここで再度ポーリングせず、マーカーからの展開（fan-out）で到達する。
   * ポーリングのみ: フェンスされた発生を再送信することは決してない。
   */
  async reconcileUnsettled(signal?: AbortSignal): Promise<void> {
    const pending = this.pendingRecords();
    const markers = new Set(
      pending
        .filter((record) => record.hookId === '__plan__')
        .map((record) => record.hookExecutionId),
    );
    for (const record of pending) {
      if (record.hookId !== '__plan__' && markers.has(record.occurrenceId))
        continue;
      await waitForTurn(this.status(record.hookExecutionId), signal);
    }
  }

  // 【補足】結果が無く未開始証明もない実行レコードがあるか（pendingRecords より広い判定）。
  get hasUnsettledExecutions(): boolean {
    return this.executions().some(
      (record) =>
        !record.resultRef && record.run.execution !== 'not_started_proven',
    );
  }

  // 【補足】指定した発生が完了済み（結果あり、または未開始が証明済み）か。
  hasCompletedOccurrence(event: HookEventName, occurrenceId: string): boolean {
    const saved = this.session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(event, occurrenceId),
    );
    if (!saved) return false;
    const record = parseHookExecution(saved.record);
    return (
      record.resultRef !== null || record.run.execution === 'not_started_proven'
    );
  }

  // 【補足】指定したプロンプト（ターン）で、Stop Hook が「会話を続けよ」という継続理由を返した
  // 発生 ID の集合を返す。latestGuidanceId が指定された場合は、そのガイダンスより前に開かれた
  // 発生は除外する。呼び出し元: hosted-harness-model.ts（Stop Hook による継続判定）。
  async getStopContinuationOccurrences(
    promptId: string,
    latestGuidanceId?: string,
  ): Promise<Set<string>> {
    const guidanceSequence = latestGuidanceId
      ? this.session.authority.committedEvent(`message:${latestGuidanceId}`)
          ?.sequence
      : undefined;
    const occurrences = new Set<string>();
    for (const record of this.executions()) {
      if (
        record.hookId !== '__plan__' ||
        record.eventName !== HookEventName.Stop ||
        !record.resultRef
      )
        continue;
      // A plan never changes, so each one is read once rather than on
      // every turn of a long Session.
      // 日本語: 計画は変わらないので、長いセッションのターンごとに読むのではなく 1 回だけ読む。
      const planId = record.planRef.resourceId;
      let cached = this.stopPlans.get(planId);
      if (!cached) {
        const plan = await this.read<HookPlan>(record.planRef);
        cached = {
          promptId: plan.input.prompt_id,
          commandOrdinals: synchronousCommandOrdinals(plan),
        };
        this.stopPlans.set(planId, cached);
      }
      if (cached.promptId !== promptId) continue;
      if (guidanceSequence !== undefined) {
        const opening = this.session.authority.committedExtensionOperation(
          HOOK_COMMIT_OPERATION,
          record.occurrenceId,
        );
        if (
          opening?.kind === 'record' &&
          opening.result.receipt.firstSequence < guidanceSequence
        )
          continue;
      }
      const output = await this.readOccurrenceOutput(
        record.occurrenceId,
        record.resultRef,
        cached.commandOrdinals,
      );
      if (
        output &&
        new StopHookOutput(output).getContinuationReason() !== undefined
      )
        occurrences.add(record.occurrenceId);
    }
    return occurrences;
  }

  // 【補足】この発生の実行に prompt 型 Hook（LLM ランナー）が必要か。呼び出し側はこれを見て
  // ランナーの用意要否を判断する（lifecycle-routes.ts）。
  async needsPromptRunner(
    event: HookEventName,
    occurrenceId: string,
  ): Promise<boolean> {
    await this.ensureReady();
    const saved = this.session.authority.extensionRecord(
      'hook_execution',
      hostedHookOccurrenceId(event, occurrenceId),
    );
    if (saved) {
      const record = parseHookExecution(saved.record);
      if (record.resultRef || record.run.execution === 'not_started_proven')
        return false;
    }
    const hooks = saved
      ? (await this.read<HookPlan>(parseHookExecution(saved.record).planRef))
          .hooks
      : this.catalog!.hooks.filter((hook) => hook.eventName === event);
    return hooks.some((hook) => hook.config.type === HookType.Prompt);
  }

  // 【補足】カタログのディープコピー（structuredClone）を返し、呼び出し側による書き換えを防ぐ。
  getCatalog(): ManagedHookCatalog | undefined {
    return this.catalog && structuredClone(this.catalog);
  }

  setMessagesProvider(provider?: () => Array<Record<string, unknown>>): void {
    this.messagesProvider = provider;
  }

  // 【補足】Hook カタログを登録する。
  // 1. 同じ operationId の既存登録があれば、定義が一致することを確認して確定させ、最新カタログを読む（冪等）。
  // 2. 新規なら登録数が expectedRevision と一致し、同じカタログのリビジョンが前進していることを確認。
  // 3. オーナーを取得し 'hook-catalog' をランタイムへ送ってカタログを取得、ピンとの一致と
  //    「非同期の prompt Hook が無いこと」を検証。
  // 4. カタログをリソース保存し、登録レコードをコミットして確定させる。
  async configure(
    operationId: string,
    pin: ManagedHookCatalogPin,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const records =
      this.session.authority.extensionRecordsInDomain('hook_registration');
    const previous = this.session.authority.extensionRecord(
      'hook_registration',
      operationId,
    );
    if (previous) {
      const registration = parseHookRegistration(previous.record);
      if (!isDeepStrictEqual(registration.run.definition, this.definition(pin)))
        throw new Error('Hook registration identity conflict.');
      await this.settleRegistration(registration);
      const latest = this.session.authority
        .extensionRecordsInDomain('hook_registration')
        .filter((entry) => entry.run.state === 'settled')
        .at(-1);
      if (!latest) throw new HostedHookRecoveryRequiredError();
      this.registration = parseHookRegistration(latest.record);
      this.catalog = await this.read<ManagedHookCatalog>(
        this.registration.catalogRef,
      );
      return;
    }
    if (records.length !== expectedRevision)
      throw new Error('Hook catalog revision conflict.');
    if (
      records.some((entry) => {
        const registration = parseHookRegistration(entry.record);
        return (
          registration.catalogId === pin.catalogId &&
          registration.catalogRevision >= pin.catalogRevision
        );
      })
    )
      throw new Error('Hook catalog revision must advance within its catalog.');
    await waitForTurn(this.acquire(), signal);
    const response = await waitForTurn(
      this.broker.hookControl({
        kind: 'hook-catalog',
        sessionKey: this.key,
        operationId,
        pin,
      }),
      signal,
    );
    const catalog = response.catalog;
    if (
      response.state !== 'settled' ||
      !catalog ||
      catalog.hooks.some(
        (hook) => hook.async && hook.config.type === HookType.Prompt,
      ) ||
      !isDeepStrictEqual(
        parseHostedHookPin({
          catalogId: catalog.catalogId,
          catalogRevision: catalog.catalogRevision,
          definitionDigest: catalog.definitionDigest,
        }),
        pin,
      )
    )
      throw new Error('Hook catalog unavailable.');
    const registration: HookRegistration = {
      registrationId: operationId,
      catalogId: pin.catalogId,
      catalogRevision: pin.catalogRevision,
      catalogRef: await this.publish('managed-hook-catalog', catalog),
      run: { ...this.run(operationId, pin), execution: null },
    };
    signal?.throwIfAborted();
    await this.commit('hook_registration', operationId, registration);
    await this.settleRegistration(registration);
    this.registration = registration;
    this.catalog = catalog;
  }

  // 【補足】登録レコードを admitted → running → settled へ進める（途中で中断されても再開可能）。
  private async settleRegistration(
    registration: HookRegistration,
  ): Promise<void> {
    if (registration.run.state === 'admitted') {
      registration = {
        ...registration,
        run: { ...registration.run, state: 'running' },
      };
      await this.commit(
        'hook_registration',
        registration.registrationId,
        registration,
      );
    }
    if (registration.run.state === 'running')
      await this.commit('hook_registration', registration.registrationId, {
        ...registration,
        run: { ...registration.run, state: 'settled' },
      });
  }

  /**
   * `earlier` holds the fields an earlier release built for the same
   * occurrence. A saved plan made for them is resumed as saved; a new
   * occurrence is always planned for `fields`. `toolInputOrder` is saved
   * on a new plan, and a saved or running occurrence must carry the same.
   *
   * 日本語
   * `earlier` は、同じ発生に対して以前のリリースが組み立てたフィールドを保持する。それ用に作られた
   * 保存済み計画は保存どおりに再開され、新しい発生は常に `fields` で計画される。`toolInputOrder` は
   * 新しい計画に保存され、保存済みまたは実行中の発生は同じ値を持っていなければならない。
   * 【補足】Hook イベントを発火する公開エントリーポイント。同じ発生が実行中なら、入力が同一であることを
   * 確認してその結果 Promise を共有する（入力が違えば HostedHookInputConflictError）。新しい発生は
   * occurrenceQueue で 1 件ずつ直列に fireOccurrence() を実行する。
   * 戻り値は集約された Hook 出力（Hook が無ければ undefined の場合あり）。
   */
  async fire(
    event: HookEventName,
    occurrenceId: string,
    fields: Record<string, unknown>,
    signal: AbortSignal,
    prompt?: HostedPromptHookRunner,
    earlier?: Record<string, unknown>,
    toolInputOrder?: HostedToolInputOrder,
  ): Promise<HookOutput | undefined> {
    const key = hostedHookOccurrenceId(event, occurrenceId);
    const input = semanticInput(fields);
    const running = this.occurrences.get(key);
    if (running) {
      if (
        !isDeepStrictEqual(running.input, input) ||
        running.toolInputOrder !== toolInputOrder
      )
        throw new HostedHookInputConflictError();
      return running.result;
    }
    const promise = this.occurrenceQueue.then(() =>
      this.fireOccurrence(
        event,
        key,
        fields,
        signal,
        prompt,
        earlier,
        toolInputOrder,
      ),
    );
    this.occurrenceQueue = promise.then(
      () => undefined,
      () => undefined,
    );
    this.occurrences.set(key, { input, toolInputOrder, result: promise });
    try {
      return await promise;
    } finally {
      this.occurrences.delete(key);
    }
  }

  // 【補足】1 回の発生を処理する本体。
  // 1. 既存マーカーがあれば保存済み計画を読み、入力と順序タグが一致するか確認。完了済みなら結果を返す。
  // 2. 新規なら、保留中の作業があれば照合を試み、それでも残ればリカバリー要。
  //    次にマッチャー（ツール名など）・対象条件・plannerKey/onceKey の重複除去で Hook を選び、計画を作る。
  //    function Hook があれば会話履歴を（必要なら分割して）保存する。サイズ超過なら入力を保存せず
  //    ダイジェストだけの空計画にする。計画マーカー（hookId='__plan__'）を intent でコミットする。
  // 3. マーカーを dispatch_started に進め、各 Hook を順次または並列（Promise.allSettled）で実行する。
  // 4. キャンセル・サイズ超過・シェル入力不正を考慮して出力を集約し、結果を保存してマーカーを確定する。
  private async fireOccurrence(
    event: HookEventName,
    occurrenceId: string,
    fields: Record<string, unknown>,
    signal: AbortSignal,
    prompt?: HostedPromptHookRunner,
    earlier?: Record<string, unknown>,
    toolInputOrder?: HostedToolInputOrder,
  ): Promise<HookOutput | undefined> {
    await this.ensureReady(signal);
    const previous = this.session.authority.extensionRecord(
      'hook_execution',
      occurrenceId,
    );
    let marker: HookExecution;
    let plan: HookPlan;
    if (previous) {
      marker = parseHookExecution(previous.record);
      plan = await this.read<HookPlan>(marker.planRef);
      if (
        (!plannedFor(plan, fields) &&
          !(earlier && plannedFor(plan, earlier))) ||
        plan.toolInputOrder !== toolInputOrder
      )
        throw new HostedHookInputConflictError();
      if (marker.run.execution === 'not_started_proven')
        return cancelledResult().output;
      if (marker.resultRef)
        return this.readOccurrenceOutput(
          occurrenceId,
          marker.resultRef,
          event === HookEventName.Stop ? synchronousCommandOrdinals(plan) : [],
        );
    } else {
      if (this.hasPendingOperations) {
        // A recovery fence is not terminal: once an abandoned module
        // evaluation definitively ends, the Runtime republishes its receipt,
        // so give every pending record one status poll before refusing.
        // Otherwise a live Session would reject every later turn until a
        // DELETE-path drain reconciled it.
        // 日本語: リカバリーのフェンスは終端ではない。放棄されたモジュール評価が最終的に終われば
        // ランタイムは受領結果を再公開するので、拒否する前に保留中の各レコードを 1 回ずつポーリングする。
        // そうしないと、DELETE 経路のドレインが照合するまで、生きているセッションが以後のターンを
        // すべて拒否してしまう。
        try {
          await this.reconcileUnsettled(signal);
        } catch (cause) {
          if (signal.aborted) throw cause;
          // A failed poll is not a definite turn error: the re-check below
          // is the fence, and only its typed refusal may reach the caller
          // while a record's outcome is still unknown.
          // 日本語: ポーリングの失敗はターンの確定的なエラーではない。下の再確認こそがフェンスであり、
          // レコードの結果がまだ不明な間に呼び出し元へ届いてよいのは、その型付きの拒否だけである。
          writeStderrLineSafe(
            `qwen serve: Hook reconcile before dispatch failed: ${String(cause)}`,
          );
        }
        if (this.hasPendingOperations)
          throw new HostedHookRecoveryRequiredError();
      }
      // 【補足】分割代入: fields から messages を suppliedMessages として取り出し、残りを eventFields に集める。
      const { messages: suppliedMessages, ...eventFields } = fields;
      const input: HookInput = {
        ...eventFields,
        session_id: this.key.sessionId,
        transcript_path: '',
        cwd: '',
        hook_event_name: event,
        timestamp: new Date().toISOString(),
      };
      // 【補足】イベント種別ごとにマッチ対象（ツール名・コマンド名・トリガーなど）を決め、
      // 各 Hook の matcher パターンと照合する。ツール名にはエイリアスも考慮する。
      const target = getHookMatcherTarget(event, {
        toolName: fields['tool_name'] as string | undefined,
        commandName: fields['command_name'] as string | undefined,
        trigger: (fields['source'] ?? fields['reason'] ?? fields['trigger']) as
          | string
          | undefined,
        agentType: fields['agent_type'] as string | undefined,
        notificationType: fields['notification_type'] as string | undefined,
        filePath: fields['file_path'] as string | undefined,
        error: fields['error'] as string | undefined,
      });
      const usedOnce = new Set(
        this.executions()
          .map((entry) => entry.onceKey)
          .filter(Boolean),
      );
      const hooks = this.catalog!.hooks.filter(
        (hook) =>
          hook.eventName === event &&
          this.isHookEligible(
            hook,
            usedOnce,
            (fields['agent_id'] as string | undefined) ?? null,
          ) &&
          (!hook.matcher ||
            !target?.target ||
            matchesHookPattern(
              hook.matcher,
              target.target,
              target.kind === 'toolName'
                ? { aliases: getToolMatcherTargets(target.target) }
                : {},
            )),
      )
        .filter(
          (hook, index, matched) =>
            !hook.plannerKey ||
            matched.findIndex(
              (candidate) => candidate.plannerKey === hook.plannerKey,
            ) === index,
        )
        .filter(
          (hook, index, matched) =>
            !hook.onceKey ||
            matched.findIndex(
              (candidate) => candidate.onceKey === hook.onceKey,
            ) === index,
        );
      plan = {
        registrationId: this.registration!.registrationId,
        input,
        hooks,
        sequential: hooks.some((hook) => hook.sequential),
        ...(toolInputOrder ? { toolInputOrder } : {}),
      };
      let messagesLimitExceeded = false;
      if (
        !exceedsHookResourceLimit(plan) &&
        hooks.some((hook) => hook.config.type === HookType.Function)
      ) {
        const messages =
          suppliedMessages ??
          this.messagesProvider?.() ??
          (await this.session.sink.project()).flatMap((record) =>
            (record.type === 'user' ||
              record.type === 'assistant' ||
              record.type === 'tool_result') &&
            record.message
              ? [record.message]
              : [],
          );
        const bytes = Buffer.from(JSON.stringify(messages));
        // Reserve space for the plan, input, chunk manifest and record closure.
        // 日本語: 計画・入力・チャンク一覧・レコードの閉じ部分のための領域（256 KiB）を確保しておく。
        messagesLimitExceeded =
          bytes.length > MANAGED_HOOK_MAX_REQUEST_BYTES - 256 * 1024;
        if (!messagesLimitExceeded)
          plan = {
            ...plan,
            messagesRef: await this.publishMessages(bytes),
          };
      }
      if (messagesLimitExceeded || exceedsHookResourceLimit(plan)) {
        plan = {
          registrationId: plan.registrationId,
          refusedInputDigest: semanticInputDigest(input),
          input: {
            session_id: input.session_id,
            transcript_path: '',
            cwd: '',
            hook_event_name: event,
            timestamp: input.timestamp,
            ...(typeof input.prompt_id === 'string' &&
            Buffer.byteLength(input.prompt_id) <= 512
              ? { prompt_id: input.prompt_id }
              : {}),
          },
          hooks: [],
          sequential: false,
          ...(toolInputOrder ? { toolInputOrder } : {}),
        };
      }
      const planRef = await this.publish('managed-hook-plan', plan);
      marker = {
        hookExecutionId: occurrenceId,
        occurrenceId,
        runtimeSessionId: this.broker.runtimeSessionId,
        registrationId: plan.registrationId,
        eventName: event,
        ordinal: 0,
        hookId: '__plan__',
        planRef,
        inputRef: await this.publish('managed-hook-input', plan.input),
        resultRef: null,
        onceKey: null,
        cancelRequested: false,
        run: this.run(occurrenceId, this.catalog!),
      };
      await this.commit('hook_execution', occurrenceId, marker);
    }
    // 【補足】送信前にライフサイクル上の実行権限を確認し、マーカーを dispatch_started に進める。
    if (marker.run.execution === 'intent') {
      await this.broker.authorizeLifecycle();
      marker = {
        ...marker,
        run: { ...marker.run, state: 'running', execution: 'dispatch_started' },
      };
      await this.commit('hook_execution', occurrenceId, marker);
    }
    const results: HookExecutionResult[] = [];
    let effectiveInput: HookInput = {
      ...structuredClone(plan.input),
    };
    let inputLimitExceeded = plan.refusedInputDigest !== undefined;
    const execute = async (
      hook: ManagedHookDescriptor,
      index: number,
    ): Promise<HookExecutionResult> => {
      const result = await this.executeHook(
        marker,
        hook,
        index + 1,
        plan.sequential ? effectiveInput : plan.input,
        signal,
        prompt,
      );
      return hookExecutionResult(result, hook, event);
    };
    // 【補足】順次実行: 前の Hook の出力で入力を更新しながら 1 つずつ実行する（入力がサイズ超過、
    // またはシェル入力が不正になったら打ち切り）。並列実行: 全 Hook を同時に実行し、1 つでも
    // 例外なら再スローする。
    if (plan.sequential) {
      for (const [index, hook] of plan.hooks.entries()) {
        if (exceedsHookResourceLimit(effectiveInput)) {
          inputLimitExceeded = true;
          break;
        }
        const result = await execute(hook, index);
        results.push(result);
        effectiveInput = sequentialInput(effectiveInput, result, event);
        if (malformedShellInput(effectiveInput, event)) break;
      }
    } else {
      const settled = await Promise.allSettled(plan.hooks.map(execute));
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason;
        results.push(result.value);
      }
    }
    const cancelled =
      this.cancelRequested(marker.hookExecutionId) || signal.aborted;
    const output = cancelled
      ? cancelledResult().output
      : inputLimitExceeded
        ? byteLimitOutput(event)
        : shellRefusalOutput(
            this.aggregateOutput(results, event),
            effectiveInput,
            event,
          );
    const resultRef = await this.publish('managed-hook-result', {
      ...(output ? { output: createHookOutput(event, output) } : {}),
    });
    await this.commit('hook_execution', occurrenceId, {
      ...marker,
      resultRef,
      run: {
        ...marker.run,
        state: cancelled ? 'cancelled' : 'settled',
        execution: 'settled',
        reason: null,
      },
    });
    return output;
  }

  // 【補足】計画内の 1 つの Hook を実行する。子レコード ID は 'hook-' + ハッシュ(発生 ID, 序数)。
  // 1. 子レコードが無ければ intent でコミット。結果があればそれを返す（再開時の冪等性）。
  // 2. 同じ ID が実行中なら、その結果（非同期 Hook なら受付）を共有する。
  // 3. perform(): キャンセルを何度も確認しながら、ブローカー取得 → dispatch_started コミット →
  //    prompt Hook はプロセス内ランナーで、その他は 'hook-execute' 制御メッセージ（8 MiB 制限あり）で実行。
  //    実行中は 100ms 間隔で最長 660 秒 lookup() をポーリングし、中断されたら 1 回 'hook-cancel' を送る。
  //    実行不能・結果不明ならリカバリー要、確定したら settleExecution() で記録する。
  // 4. 非同期 Hook は「受付（running になった）」か完了の早い方で戻る（asyncAdmission）。
  // 同期 Hook はターンの中断シグナルと連動し、非同期 Hook は独自の AbortController だけで止まる。
  private async executeHook(
    marker: HookExecution,
    hook: ManagedHookDescriptor,
    ordinal: number,
    input: HookInput,
    signal: AbortSignal,
    prompt?: HostedPromptHookRunner,
  ): Promise<ManagedHookResult> {
    const id = `hook-${digest([marker.occurrenceId, ordinal])}`;
    const existing = this.session.authority.extensionRecord(
      'hook_execution',
      id,
    );
    if (
      !existing &&
      (signal.aborted || this.cancelRequested(marker.hookExecutionId))
    )
      return cancelledResult();
    if (hook.async && hook.config.type === HookType.Prompt)
      throw new Error('Prompt Hooks cannot run asynchronously.');
    let record: HookExecution = existing
      ? parseHookExecution(existing.record)
      : {
          ...marker,
          hookExecutionId: id,
          ordinal,
          hookId: hook.hookId,
          inputRef: await this.publish('managed-hook-input', input),
          resultRef: null,
          onceKey: hook.onceKey,
          run: {
            ...marker.run,
            state: 'admitted',
            execution: 'intent',
            effectId: id,
            runtime: null,
          },
        };
    if (!existing) await this.commit('hook_execution', id, record);
    if (record.resultRef) return this.read<ManagedHookResult>(record.resultRef);
    if (record.run.execution === 'not_started_proven') {
      if (record.run.state === 'recovery_blocked')
        throw new HostedHookRecoveryRequiredError();
      return cancelledResult();
    }
    const pending = this.pending.get(id);
    if (pending) {
      if (!hook.async) return pending.result;
      const completed = await Promise.race([
        pending.admitted.then(() => null),
        pending.result,
      ]);
      return completed ?? asyncAdmission();
    }
    // 【補足】AbortSignal.any() は複数のシグナルのどれかが中断されたら中断されるシグナルを作る。
    const abort = new AbortController();
    const executionSignal = hook.async
      ? abort.signal
      : AbortSignal.any([signal, abort.signal]);
    let admit: () => void;
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const cancelBeforeDispatch = async () => {
      await this.commit('hook_execution', id, {
        ...record,
        cancelRequested: true,
        run: {
          ...record.run,
          state: 'cancelled',
          execution: 'not_started_proven',
        },
      });
      return cancelledResult();
    };
    const perform = async (): Promise<ManagedHookResult> => {
      let response: ManagedHookOperationView;
      if (record.run.execution === 'intent') {
        if (
          executionSignal.aborted ||
          this.cancelRequested(id) ||
          this.cancelRequested(marker.hookExecutionId)
        )
          return cancelBeforeDispatch();
        const broker =
          hook.config.type === HookType.Prompt
            ? undefined
            : await this.executionBroker(record);
        if (
          executionSignal.aborted ||
          this.cancelRequested(id) ||
          this.cancelRequested(marker.hookExecutionId)
        )
          return cancelBeforeDispatch();
        if (hook.config.type === HookType.Prompt && !prompt)
          throw new Error('Hook model activation is unavailable.');
        await this.broker.authorizeLifecycle();
        record = {
          ...record,
          run: {
            ...record.run,
            state: 'running',
            execution: 'dispatch_started',
            runtime:
              hook.config.type === HookType.Prompt
                ? null
                : {
                    runtimeBindingId: broker!.runtime!.bindingId,
                    generation: broker!.runtime!.generation,
                  },
          },
        };
        await this.commit('hook_execution', id, record);
        if (
          executionSignal.aborted ||
          this.cancelRequested(id) ||
          this.cancelRequested(marker.hookExecutionId)
        )
          return cancelBeforeDispatch();
        if (hook.config.type === HookType.Prompt) {
          const originalInput = await this.read<HookInput>(record.inputRef);
          const result = await prompt!(
            hook.config,
            marker.eventName as HookEventName,
            {
              ...originalInput,
              managed_hook_execution_id: id,
              managed_hook_occurrence_id: marker.occurrenceId,
              managed_hook_origin_turn_id: originalInput.prompt_id ?? null,
            } as HookInput,
            executionSignal,
          );
          response = {
            operationId: id,
            state: 'settled',
            result: {
              success: result.success,
              outcome:
                result.outcome ??
                (result.success ? 'success' : 'non_blocking_error'),
              duration: result.duration,
              ...(result.output ? { output: result.output } : {}),
              ...(result.error ? { error: 'managed_hook_model_failed' } : {}),
            },
          };
        } else {
          const originalInput = await this.read<HookInput>(record.inputRef);
          const plan = await this.read<HookPlan>(record.planRef);
          const messages =
            hook.config.type === HookType.Function && plan.messagesRef
              ? await this.readMessages(plan.messagesRef)
              : undefined;
          const operation: ManagedHookControl = {
            kind: 'hook-execute',
            sessionKey: this.key,
            operationId: id,
            pin: {
              catalogId: record.run.definition!.definitionId,
              catalogRevision: record.run.definition!.definitionRevision,
              definitionDigest: record.run.definition!.definitionDigest,
            },
            hookId: hook.hookId,
            input: {
              ...originalInput,
              ...(messages ? { messages } : {}),
            },
            grant: this.session.authority.issueOperationGrant({
              domain: 'hook_execution',
              recordId: id,
              ownerId: this.session.authority.currentActivation!.workerId,
              workspaceGeneration: broker!.runtime!.workspaceGeneration,
              phases: ['execute'],
              leaseDurationMs: 300_000,
            }),
          };
          if (
            Buffer.byteLength(
              JSON.stringify({
                protocolVersion: 1,
                requestId: '00000000-0000-0000-0000-000000000000',
                harnessSessionId: this.key.sessionId,
                runtimeSessionId: record.runtimeSessionId,
                operation,
              }),
            ) > MANAGED_HOOK_MAX_REQUEST_BYTES
          ) {
            await this.commit('hook_execution', id, {
              ...record,
              run: {
                ...record.run,
                state: 'failed',
                execution: 'not_started_proven',
                reason: 'byte_limit',
              },
            });
            return {
              success: false,
              outcome: 'non_blocking_error',
              duration: 0,
              error: 'managed_hook_control_too_large',
              output: {
                continue: false,
                decision: 'block',
                reason: 'Hook control exceeds the 8 MiB limit.',
                ...(marker.eventName === HookEventName.PermissionRequest
                  ? { hookSpecificOutput: { decision: { behavior: 'deny' } } }
                  : {}),
              },
            };
          }
          try {
            response = await broker!.hookControl(operation);
          } catch {
            response = await this.lookup(record);
          }
        }
      } else response = await this.lookup(record);
      if (response.state === 'running') admit!();
      const deadline = Date.now() + 660_000;
      let cancelled = false;
      while (response.state === 'running' && Date.now() < deadline) {
        if (executionSignal.aborted && !cancelled) {
          cancelled = true;
          response = await this.lookup(record, true);
        }
        await delay(100);
        response = await this.lookup(record);
      }
      if (executionUnavailable(response)) {
        await this.commit('hook_execution', id, {
          ...record,
          run: {
            ...record.run,
            state: 'recovery_blocked',
            execution: 'not_started_proven',
            reason: 'handler_unavailable',
          },
        });
        throw new HostedHookRecoveryRequiredError();
      }
      if (response.state !== 'settled' || !response.result) {
        await this.commit('hook_execution', id, {
          ...record,
          run: {
            ...record.run,
            state: 'recovery_blocked',
            execution: 'outcome_unknown',
            reason: 'outcome_unknown',
          },
        });
        throw new HostedHookRecoveryRequiredError();
      }
      return this.settleExecution(record, response.result);
    };
    // 【補足】perform() を起動して pending に登録し、完了（成否問わず）で削除する。
    // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
    const result = perform();
    this.pending.set(id, { result, admitted, abort });
    void result.catch(() => undefined).finally(() => this.pending.delete(id));
    if (!hook.async) return result;
    const completed = await Promise.race([admitted.then(() => null), result]);
    return completed ?? asyncAdmission();
  }

  // 【補足】永続レコード上でキャンセルが要求されているか。
  private cancelRequested(id: string): boolean {
    const record = this.session.authority.extensionRecord('hook_execution', id);
    return (
      record !== undefined && parseHookExecution(record.record).cancelRequested
    );
  }

  // 【補足】実行レコードのオーナーに対応するブローカーを返す（現オーナーなら自分のもの、以前のオーナーなら
  // recoveredBrokers から取得・作成）。取得後、記録済みランタイムと実ランタイムが一致しなければリカバリー要。
  // reacquire=true は lookup() でランタイムセッションが見つからなかったときの再取得用。
  private async executionBroker(
    record: HookExecution,
    reacquire = false,
  ): Promise<HostedWorkspaceBroker> {
    const current = record.runtimeSessionId === this.broker.runtimeSessionId;
    let broker = current
      ? this.broker
      : this.recoveredBrokers.get(record.runtimeSessionId);
    if (!broker) {
      broker = new HostedWorkspaceBroker(
        this.options,
        this.key,
        record.runtimeSessionId,
      );
      this.recoveredBrokers.set(record.runtimeSessionId, broker);
    }
    if (current && !reacquire) {
      await this.acquire();
      if (this.options.lifecycleAuthority?.() && broker.runtime)
        await broker.acquire({
          runtimeBindingId: broker.runtime.bindingId,
          generation: broker.runtime.generation,
        });
    } else
      await broker.acquire(
        reacquire && record.run.runtime ? record.run.runtime : undefined,
      );
    if (
      !broker.runtime ||
      this.executions().some(
        (execution) =>
          execution.runtimeSessionId === record.runtimeSessionId &&
          execution.run.runtime !== null &&
          (execution.run.runtime.runtimeBindingId !==
            broker!.runtime!.bindingId ||
            execution.run.runtime.generation !== broker!.runtime!.generation),
      )
    )
      throw new HostedHookRecoveryRequiredError();
    if (current) this.acquired = true;
    return broker;
  }

  // 【補足】Hook の生の結果を確定して保存する。結果がサイズ超過ならエラー結果に置き換え、
  // failClosed な Hook が成功/ブロック以外で終わったら block（PermissionRequest では deny + interrupt）に
  // する（フェイルクローズ）。並行して別経路が先に確定していれば、そちらの結果を返す。
  private async settleExecution(
    record: HookExecution,
    raw: ManagedHookResult,
  ): Promise<ManagedHookResult> {
    const saved = parseHookExecution(
      this.session.authority.extensionRecord(
        'hook_execution',
        record.hookExecutionId,
      )!.record,
    );
    if (saved.resultRef) return this.read<ManagedHookResult>(saved.resultRef);
    const plan = await this.read<HookPlan>(record.planRef);
    const hook = plan.hooks[record.ordinal - 1];
    if (hook?.hookId !== record.hookId)
      throw new Error('Hook execution plan conflict.');
    if (exceedsHookResourceLimit(raw))
      raw = {
        success: false,
        outcome: 'non_blocking_error',
        duration: raw.duration,
        error: 'Managed hook output exceeds the size limit.',
      };
    const result =
      hook.failClosed && raw.outcome !== 'success' && raw.outcome !== 'blocking'
        ? {
            ...raw,
            output: {
              ...raw.output,
              continue: false,
              decision: 'block' as const,
              reason: 'Hook evaluation failed.',
              ...(record.eventName === HookEventName.PermissionRequest
                ? {
                    hookSpecificOutput: {
                      ...raw.output?.hookSpecificOutput,
                      decision: {
                        behavior: 'deny',
                        message: 'Hook evaluation failed.',
                        interrupt: true,
                      },
                    },
                  }
                : {}),
            },
          }
        : raw;
    const resultRef = await this.publish('managed-hook-result', result);
    await this.commit('hook_execution', record.hookExecutionId, (latest) =>
      latest.resultRef
        ? latest
        : {
            ...latest,
            resultRef,
            run: {
              ...latest.run,
              state: result.outcome === 'cancelled' ? 'cancelled' : 'settled',
              execution: 'settled',
              reason: null,
            },
          },
    );
    const committed = parseHookExecution(
      this.session.authority.extensionRecord(
        'hook_execution',
        record.hookExecutionId,
      )!.record,
    );
    return this.read<ManagedHookResult>(committed.resultRef!);
  }

  // 【補足】ランタイムに 'hook-status'（cancel=true なら 'hook-cancel'）を送って実行状態を問い合わせる。
  // ランタイムが未記録（prompt Hook 等）なら outcome_unknown。ランタイムセッションが見つからなければ
  // 再取得して 1 回だけ再試行し、それでも失敗したら outcome_unknown を返す（例外にしない）。
  private async lookup(
    record: HookExecution,
    cancel = false,
  ): Promise<ManagedHookOperationView> {
    if (record.run.runtime === null)
      return { operationId: record.hookExecutionId, state: 'outcome_unknown' };
    let broker =
      record.runtimeSessionId === this.broker.runtimeSessionId
        ? this.broker
        : this.recoveredBrokers.get(record.runtimeSessionId);
    if (!broker) {
      broker = new HostedWorkspaceBroker(
        this.options,
        this.key,
        record.runtimeSessionId,
      );
      this.recoveredBrokers.set(record.runtimeSessionId, broker);
    }
    const operation: ManagedHookControl = {
      kind: cancel ? 'hook-cancel' : 'hook-status',
      sessionKey: this.key,
      operationId: record.hookExecutionId,
      targetOperationId: record.hookExecutionId,
    };
    try {
      try {
        return await broker.hookControl(operation);
      } catch (cause) {
        if (
          !(cause instanceof HostedWorkspaceBrokerRejection) ||
          cause.code !== 'runtime_session_not_found'
        )
          throw cause;
        broker = await this.executionBroker(record, true);
        return await broker.hookControl(operation);
      }
    } catch {
      return { operationId: record.hookExecutionId, state: 'outcome_unknown' };
    }
  }

  // 【補足】ジャーナル上の全 hook_execution レコード（WeakMap キャッシュ経由でパース）。
  private executions(): HookExecution[] {
    return this.session.authority
      .extensionRecordsInDomain('hook_execution')
      .map((entry) => savedExecution(entry.record));
  }

  /**
   * The child executions of an occurrence. Records change only by commit,
   * so the grouping is rebuilt only after one, not for every occurrence a
   * drain inspects.
   *
   * 日本語
   * 発生の子実行一覧。レコードはコミットによってのみ変わるので、グルーピングはコミット後にだけ再構築し、
   * ドレインが調べる発生ごとに作り直すことはしない（committedSequence が変わったかで判定）。
   */
  private childrenOf(occurrenceId: string): HookExecution[] {
    const sequence = this.session.authority.committedSequence;
    if (this.children?.sequence !== sequence) {
      const byOccurrence = new Map<string, HookExecution[]>();
      for (const entry of this.executions()) {
        if (entry.hookId === '__plan__') continue;
        const siblings = byOccurrence.get(entry.occurrenceId);
        if (siblings) siblings.push(entry);
        else byOccurrence.set(entry.occurrenceId, [entry]);
      }
      this.children = { sequence, byOccurrence };
    }
    return this.children.byOccurrence.get(occurrenceId) ?? [];
  }

  // 【補足】発生を照合し、マーカーに結果が無い、または未確定の子があればリカバリー要とする。
  async settleOccurrence(occurrenceId: string): Promise<void> {
    const marker = await this.status(occurrenceId);
    if (
      !marker.resultRef ||
      this.childrenOf(occurrenceId).some(
        (child) =>
          child.run.state === 'recovery_blocked' ||
          (!child.resultRef && child.run.execution !== 'not_started_proven'),
      )
    )
      throw new HostedHookRecoveryRequiredError();
  }

  // 【補足】実行レコード（ID 直指定、または発生 ID からマーカーを検索）の状態を照合し、最新レコードを返す。
  // cancel=true ならキャンセル要求も行う。
  // - 計画マーカー: 子を再帰的に照合し、キャンセル時は全子が終わればマーカーを cancelled で確定、
  //   通常時は settleSavedMarker() で保存済みの子結果から集約出力を再構築して確定する。
  // - 未開始証明済み / intent の子: キャンセル要求があれば cancelled で確定する。
  // - 送信済みの子: lookup() で問い合わせ、確定なら settleExecution()、実行中以外なら recovery_blocked を記録。
  // ローカルで実行中（pending / occurrences にある）のものは、実行側が確定させるので触らない。
  async status(id: string, cancel = false): Promise<HookExecution> {
    const direct = this.session.authority.extensionRecord('hook_execution', id);
    const matches = direct
      ? [parseHookExecution(direct.record)]
      : this.executions().filter(
          (entry) =>
            entry.hookId === '__plan__' &&
            entry.hookExecutionId ===
              hostedHookOccurrenceId(entry.eventName as HookEventName, id),
        );
    if (matches.length !== 1)
      throw new Error('Hook execution does not exist or is ambiguous.');
    let record = matches[0];
    id = record.hookExecutionId;
    const terminal =
      record.resultRef !== null ||
      (record.run.execution === 'not_started_proven' &&
        record.run.state !== 'recovery_blocked');
    if (terminal && record.hookId !== '__plan__') return record;
    if (cancel && !terminal) {
      this.pending.get(id)?.abort.abort();
      if (!record.cancelRequested) {
        await this.commit('hook_execution', id, (latest) =>
          latest.resultRef || latest.run.state === 'cancelled'
            ? latest
            : { ...latest, cancelRequested: true },
        );
        record = parseHookExecution(
          this.session.authority.extensionRecord('hook_execution', id)!.record,
        );
        if (record.resultRef && record.hookId !== '__plan__') return record;
      }
    }
    if (record.hookId === '__plan__') {
      const children = this.childrenOf(id);
      if (cancel || record.cancelRequested) {
        const settled = await Promise.all(
          children.map((child) => this.status(child.hookExecutionId, true)),
        );
        if (
          !terminal &&
          !this.occurrences.has(id) &&
          settled.every(
            (child) =>
              child.resultRef || child.run.execution === 'not_started_proven',
          )
        ) {
          record = {
            ...record,
            resultRef:
              record.run.execution === 'intent'
                ? null
                : await this.publish('managed-hook-result', {
                    output: cancelledResult().output,
                  }),
            run: {
              ...record.run,
              state: 'cancelled',
              execution:
                record.run.execution === 'intent'
                  ? 'not_started_proven'
                  : 'settled',
              reason: null,
            },
          };
          await this.commit('hook_execution', id, record);
        }
      }
      if (!record.cancelRequested && !cancel && !this.occurrences.has(id)) {
        await Promise.all(
          children.map((child) => this.status(child.hookExecutionId)),
        );
        if (!terminal) return this.settleSavedMarker(record);
      }
      return record;
    }
    if (record.run.execution === 'not_started_proven') {
      if (cancel) {
        record = {
          ...record,
          run: { ...record.run, state: 'cancelled', reason: null },
        };
        await this.commit('hook_execution', id, record);
      }
      return record;
    }
    if (record.run.execution === 'intent') {
      if (record.cancelRequested && !this.pending.has(id)) {
        record = {
          ...record,
          run: {
            ...record.run,
            state: 'cancelled',
            execution: 'not_started_proven',
          },
        };
        await this.commit('hook_execution', id, record);
      }
      return record;
    }
    const response = await this.lookup(
      record,
      cancel || record.cancelRequested,
    );
    if (
      response.state === 'settled' &&
      response.result &&
      !this.pending.has(id)
    )
      await this.settleExecution(record, response.result);
    else if (!this.pending.has(id) && response.state !== 'running') {
      const unavailable = executionUnavailable(response);
      await this.commit('hook_execution', id, (latest) =>
        latest.resultRef
          ? latest
          : {
              ...latest,
              run: {
                ...latest.run,
                state: 'recovery_blocked',
                execution: unavailable
                  ? 'not_started_proven'
                  : 'outcome_unknown',
                reason: unavailable ? 'handler_unavailable' : 'outcome_unknown',
              },
            },
      );
    }
    return parseHookExecution(
      this.session.authority.extensionRecord('hook_execution', id)!.record,
    );
  }

  // 【補足】プロセス再起動などで集約されずに残った計画マーカーを、保存済みの子結果から再集約して確定する。
  // 子の結果が揃っていなければ何もせずに返す。fireOccurrence() の後半と同じ集約ロジックを再現する。
  private async settleSavedMarker(
    record: HookExecution,
  ): Promise<HookExecution> {
    const plan = await this.read<HookPlan>(record.planRef);
    const results: HookExecutionResult[] = [];
    const event = record.eventName as HookEventName;
    let effectiveInput = plan.input;
    let inputLimitExceeded = plan.refusedInputDigest !== undefined;
    for (const [index, hook] of plan.hooks.entries()) {
      if (plan.sequential && exceedsHookResourceLimit(effectiveInput)) {
        inputLimitExceeded = true;
        break;
      }
      const id = `hook-${digest([record.occurrenceId, index + 1])}`;
      const saved = this.session.authority.extensionRecord(
        'hook_execution',
        id,
      );
      if (!saved) return record;
      const child = parseHookExecution(saved.record);
      if (
        !child.resultRef &&
        !(
          child.run.state === 'cancelled' &&
          child.run.execution === 'not_started_proven'
        )
      )
        return record;
      const result = child.resultRef
        ? await this.read<ManagedHookResult>(child.resultRef)
        : cancelledResult();
      const execution = hookExecutionResult(result, hook, event);
      results.push(execution);
      if (plan.sequential) {
        effectiveInput = sequentialInput(effectiveInput, execution, event);
        if (malformedShellInput(effectiveInput, event)) break;
      }
    }
    if (record.run.execution === 'intent') {
      await this.commit('hook_execution', record.hookExecutionId, (latest) =>
        latest.run.execution === 'intent'
          ? {
              ...latest,
              run: {
                ...latest.run,
                state: 'running',
                execution: 'dispatch_started',
              },
            }
          : latest,
      );
    }
    const output = inputLimitExceeded
      ? byteLimitOutput(event)
      : shellRefusalOutput(
          this.aggregateOutput(results, event),
          effectiveInput,
          event,
        );
    const resultRef = await this.publish('managed-hook-result', {
      ...(output ? { output } : {}),
    });
    await this.commit('hook_execution', record.hookExecutionId, (latest) =>
      latest.resultRef || latest.run.execution === 'not_started_proven'
        ? latest
        : {
            ...latest,
            resultRef,
            run: {
              ...latest.run,
              state: 'settled',
              execution: 'settled',
              reason: null,
            },
          },
    );
    return parseHookExecution(
      this.session.authority.extensionRecord(
        'hook_execution',
        record.hookExecutionId,
      )!.record,
    );
  }

  // 【補足】core の HookAggregator で複数 Hook の結果をイベント種別のルールに従って 1 つの出力に集約する。
  private aggregateOutput(
    results: HookExecutionResult[],
    event: HookEventName,
  ): HookOutput | undefined {
    const output = this.aggregator.aggregateResults(results, event).finalOutput;
    return exceedsHookResourceLimit({ output })
      ? byteLimitOutput(event)
      : output;
  }

  // 【補足】発生の保存済み出力を読み、Stop の旧形式（continue=false だけで decision 無し）の場合は
  // 同期 command の子結果を確認して decision='deny' を補う。
  private async readOccurrenceOutput(
    occurrenceId: string,
    resultRef: ManagedSessionDurableRef,
    commandOrdinals: readonly number[],
  ): Promise<HookOutput | undefined> {
    const { output } = await this.read<{ output?: HookOutput }>(resultRef);
    if (
      commandOrdinals.length === 0 ||
      output?.continue !== false ||
      output?.decision === 'block' ||
      output?.decision === 'deny'
    )
      return output;

    // Older aggregate results lack the decision for a command's exit 2.
    // A detached command can settle after the Stop decision was committed.
    // 日本語: 古い集約結果には、コマンドの終了コード 2 に対する decision が欠けている。
    // また、切り離された（detached）コマンドは Stop の判定がコミットされた後に確定しうる。
    for (const child of this.childrenOf(occurrenceId)) {
      if (!child.resultRef || !commandOrdinals.includes(child.ordinal))
        continue;
      const receipt = await this.read<ManagedHookResult>(child.resultRef);
      if (isLegacyCommandStopBlock(receipt))
        return { ...output, decision: 'deny' };
    }
    return output;
  }

  // 【補足】全ての Hook 実行をキャンセル付きで照合し、ローカルで実行中のものの終了を待ち、
  // それでも未確定のものが残ればリカバリー要とする（close の前段）。excludedOccurrences は対象外にする発生。
  async drain(
    excludedOccurrences: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const prior = () =>
      this.executions().filter(
        (record) =>
          !excludedOccurrences.has(record.hookExecutionId) &&
          !excludedOccurrences.has(record.occurrenceId),
      );
    for (const record of prior()) {
      if (!record.resultRef) await this.status(record.hookExecutionId, true);
    }
    await Promise.allSettled(
      [...this.pending.values()].map((pending) => pending.result),
    );
    await Promise.allSettled(
      [...this.occurrences.values()].map((occurrence) => occurrence.result),
    );
    for (const record of prior()) {
      const latest = await this.status(record.hookExecutionId, true);
      if (!latest.resultRef && latest.run.execution !== 'not_started_proven')
        throw new HostedHookRecoveryRequiredError();
    }
  }

  async close(opts: { terminal?: boolean } = {}): Promise<void> {
    // A detach keeps the deterministic owner re-acquirable (R13-1).
    // Public close/delete opt into terminal release after lifecycle effects;
    // applying it to a detach would fence every later same-revision load.
    // 日本語: デタッチは決定的なオーナーを再取得可能なまま残す（R13-1）。公開の close/delete は
    // ライフサイクル上の副作用の後に終端解放を選択する。それをデタッチに適用すると、以後の同じ
    // リビジョンのロードがすべて遮断されてしまう。
    // 【補足】close の手順: drain → 以前のオーナーを drain 付きで解放 → 回復用ブローカーを解放 →
    // フェンス済みオーナーを再試行（残ればリカバリー要）→ 自分のオーナーを解放
    // （非終端かつ決定的オーナーならマウント返却のみ）。
    const terminal = opts.terminal ?? false;
    await this.drain();
    // The close is the drain arm. A Hook-configured Shell turn shares this
    // broker and its `finish()` skips the release, so a background run that
    // outlives the turn holds this Runtime, and a routine release here
    // would refuse `runtime_session_held` and fail the Session's close
    // before its own drain ever runs (#13856).
    // 日本語: close はドレインを行う側である。Hook が構成された Shell ターンはこのブローカーを共有し、
    // その `finish()` は解放をスキップするので、ターンより長く生きるバックグラウンド実行がこの
    // ランタイムを保持する。ここで通常の解放を行うと `runtime_session_held` で拒否され、セッション
    // 自身のドレインが実行される前に close が失敗してしまう（#13856）。
    await this.releaseEarlierOwners(true);
    // A recovered earlier owner goes through the same absorbing release as
    // any other: its hold fence is recorded, not thrown, so one refused
    // release neither escapes close() as a raw Broker refusal nor strands
    // every owner behind it in the map.
    // 日本語: 回復された以前のオーナーも他と同じく吸収型の解放を通す: その保持フェンスは例外ではなく
    // 記録されるので、1 つの拒否された解放が生のブローカー拒否として close() から漏れることも、
    // マップ内でその後ろにあるオーナーすべてを取り残すこともない。
    for (const id of [...this.recoveredBrokers.keys()])
      await this.releaseOwner(id, true);
    this.recoveredBrokers.clear();
    // The clear above empties the state a DELETE retry would release from,
    // so the recorded fences are retried before they are named: without this
    // pass the next close finds no recovered broker and throws off the
    // still-fenced owner again without attempting any release. The retry
    // absorbs every per-id refusal, so a fence it cannot clear is still
    // named by the check below.
    // 日本語: 上の clear は DELETE の再試行が解放に使う状態を空にするので、記録されたフェンスは
    // 名指しする前に再試行しておく: このパスが無いと、次の close は回復用ブローカーを見つけられず、
    // まだフェンスされたオーナーについて解放を一切試みずに再び例外を投げてしまう。再試行は ID ごとの
    // 拒否をすべて吸収するので、解消できなかったフェンスは下のチェックで引き続き名指しされる。
    await this.retryFencedOwners();
    // An earlier owner still fenced keeps its Runtime owner attached, so a
    // DELETE that answered 204 here would drop the only state that could ever
    // retry that release. The check sits below the loop and the retry: a
    // fence recorded by either must still be named. Report recovery required
    // before releasing the Session's own owner: the Session stays attached
    // with it, so a later turn can still run and retry the fenced release.
    // 日本語: まだフェンスされている以前のオーナーはランタイムのオーナーを接続したままにするので、
    // ここで 204 を返した DELETE は、その解放を再試行できる唯一の状態を捨ててしまう。このチェックは
    // ループと再試行の後に置く: どちらで記録されたフェンスも名指ししなければならない。セッション自身の
    // オーナーを解放する前にリカバリー要を報告する: セッションはそれと共に接続されたままなので、
    // 後のターンが実行されフェンスされた解放を再試行できる。
    if (this.fencedOwners.size > 0) throw new HostedHookRecoveryRequiredError();
    // A DELETE must terminally release the deterministic owner even when this
    // instance never acquired it (R15-4): a reload builds a fresh instance whose
    // mountHeld stays false until a Hook turn acquires, so keying the terminal
    // arm off the transient mount hold alone would orphan the owner on every
    // load -> detach -> reload -> delete cycle. broker.release() resolves stored
    // rows and needs no prior acquisition.
    // 日本語: DELETE は、このインスタンスが一度も取得していなくても決定的なオーナーを終端解放しなければ
    // ならない（R15-4）。再読み込みは新しいインスタンスを作り、その mountHeld は Hook ターンが取得する
    // まで false のままなので、終端分岐を一時的なマウント保持だけで判定すると、ロード→デタッチ→
    // 再読み込み→削除のサイクルのたびにオーナーが孤立する。broker.release() は保存済みの行を解決するので、
    // 事前の取得は不要。
    if (
      this.ownsBroker &&
      (this.mountHeld || (terminal && this.deterministicOwner))
    ) {
      if (!terminal && this.deterministicOwner) {
        // R13-1: a detach hands the mount back but keeps the deterministic
        // config-scoped owner re-acquirable. A terminal release here would
        // persist a RELEASED tombstone under the id the next load recomputes
        // from (sessionKey, configRevision), and acquireNewSession refuses any
        // non-ACQUIRING row, so every Hook after the reload would fail. The
        // mount is the scarce shared resource; releasing it lets other
        // Sessions acquire while this owner's row stays re-acquirable.
        // 日本語: R13-1 —— デタッチはマウントを返却するが、決定的な構成スコープのオーナーは再取得可能な
        // まま残す。ここで終端解放すると、次のロードが (sessionKey, configRevision) から再計算する ID の
        // 下に RELEASED の墓標が永続化され、acquireNewSession は ACQUIRING 以外の行を拒否するので、
        // 再読み込み後の Hook はすべて失敗する。マウントは希少な共有資源なので、それを解放して他の
        // セッションが取得できるようにしつつ、このオーナーの行は再取得可能なままにする。
        const claim = this.broker.mountClaim();
        if (claim !== undefined) {
          try {
            await this.broker.releaseMount(claim);
          } catch (cause) {
            // The handback sweeps nothing, so live or unproven work refuses
            // it (R14-2). Name that condition the way the terminal arm names
            // its hold fence: the Session stays attached and retryable rather
            // than letting a bare Broker rejection escape as a close failure.
            // 日本語: 返却処理は何も掃除しないので、実行中または未証明の作業があると拒否される（R14-2）。
            // 終端分岐が保持フェンスを名指しするのと同じようにこの状態を名指しする: 生のブローカー拒否を
            // close の失敗として漏らすのではなく、セッションを接続したまま再試行可能にする。
            if (!fencedMountHandback(cause)) throw cause;
            writeStderrLineSafe(
              `qwen serve: Hook owner mount handback held by unfinished work: ${
                this.broker.runtimeSessionId
              } ${
                cause instanceof HostedWorkspaceBrokerRejection
                  ? `${cause.status} ${cause.code}`
                  : String(cause)
              }`,
            );
            throw new HostedHookRecoveryRequiredError();
          }
        }
        this.acquired = false;
        return;
      }
      try {
        await this.broker.release({ drain: true });
      } catch (cause) {
        // A DELETE of a never-acquired deterministic owner can answer 404 (no
        // stored row exists) or, after a Broker restart, 503 reconciliation-
        // required. Both are benign for an un-acquired owner: book it released
        // exactly as releaseOwner does, instead of letting the refusal escape
        // close() and wedge the session undeletable (R17-1). An acquired mount
        // keeps the strict behavior — a missing row there is not routine. The
        // release itself still runs, so a stored ACQUIRING row of a reloaded
        // instance is terminally released as before (R15-4).
        // 日本語: 一度も取得されていない決定的オーナーの DELETE は、404（保存行が無い）や、ブローカー
        // 再起動後なら 503 reconciliation-required を返しうる。どちらも未取得のオーナーにとっては無害なので、
        // releaseOwner と全く同じように解放済みとして記録し、拒否が close() から漏れてセッションが削除不能に
        // なるのを防ぐ（R17-1）。取得済みのマウントでは厳格な挙動を保つ —— そこで行が無いのは日常的では
        // ない。解放処理自体は実行されるので、再読み込みされたインスタンスの保存済み ACQUIRING 行は
        // 従来どおり終端解放される（R15-4）。
        const rejection =
          cause instanceof HostedWorkspaceBrokerRejection ? cause : undefined;
        if (
          !this.mountHeld &&
          rejection !== undefined &&
          ((rejection.status === 404 &&
            rejection.code === 'runtime_session_not_found') ||
            (rejection.status === 503 &&
              rejection.code === 'runtime_reconciliation_required'))
        ) {
          debugLogger.debug(
            `qwen serve: Hook owner terminal release ${rejection.status} ${rejection.code} (owner un-acquired, booked released): ${this.broker.runtimeSessionId}`,
          );
          this.acquired = false;
          return;
        }
        // A Runtime that settled an abandoned module evaluation as cancelled
        // lets drain() pass while the evaluation still runs, so this release
        // can be hold-fenced. Name that condition instead of letting a bare
        // Broker refusal reach the route.
        // 日本語: 放棄されたモジュール評価を cancelled として確定したランタイムは、評価がまだ動いている間に
        // drain() を通してしまうので、この解放は保持フェンスされうる。生のブローカー拒否をルートに届かせる
        // のではなく、その状態を名指しする。
        if (!holdFencedRelease(cause)) throw cause;
        writeStderrLineSafe(
          `qwen serve: Hook owner release held by unfinished work: ${
            this.broker.runtimeSessionId
          } ${
            cause instanceof HostedWorkspaceBrokerRejection
              ? `${cause.status} ${cause.code}`
              : String(cause)
          }`,
        );
        throw new HostedHookRecoveryRequiredError();
      }
      this.acquired = false;
    }
  }

  // 【補足】以下は内部ヘルパー: definition()/run() はレコードの初期値、publish()/read() は
  // 永続リソースの JSON 保存・読み出し。
  private definition(pin: ManagedHookCatalogPin) {
    return {
      definitionId: pin.catalogId,
      definitionRevision: pin.catalogRevision,
      definitionDigest: pin.definitionDigest,
    };
  }
  private run(id: string, pin: ManagedHookCatalogPin): ExtensionRun {
    return {
      state: 'admitted',
      execution: 'intent',
      effectId: id,
      executionCallId: null,
      dispatchId: null,
      deliveryId: null,
      delivery: null,
      definition: this.definition(pin),
      reason: null,
      runtime: null,
    };
  }
  private publish(kind: string, value: unknown) {
    return this.session.resources.publish(
      kind,
      Buffer.from(JSON.stringify(value)),
    );
  }
  // 【補足】会話履歴を保存する。60 KiB 以下ならそのまま、超えるなら 60 KiB ごとのパートに分割して
  // 保存し、パート一覧（chunks）を保存する（1 リソース 60 KiB 制限のため）。readMessages() で再結合する。
  private async publishMessages(
    bytes: Buffer,
  ): Promise<ManagedSessionDurableRef> {
    if (bytes.length <= 60 * 1024)
      return this.session.resources.publish('managed-hook-messages', bytes);
    const parts: ManagedSessionDurableRef[] = [];
    for (let offset = 0; offset < bytes.length; offset += 60 * 1024)
      parts.push(
        await this.session.resources.publish(
          'managed-hook-message-part',
          bytes.subarray(offset, offset + 60 * 1024),
        ),
      );
    return this.publish('managed-hook-message-chunks', { parts });
  }
  private async readMessages(ref: ManagedSessionDurableRef): Promise<unknown> {
    if (ref.kind !== 'managed-hook-message-chunks') return this.read(ref);
    const { parts } = await this.read<{ parts: ManagedSessionDurableRef[] }>(
      ref,
    );
    const buffers = [];
    for (const part of parts)
      buffers.push(await this.session.resources.read(part));
    return JSON.parse(Buffer.concat(buffers).toString('utf8')) as unknown;
  }
  private async read<T>(ref: ManagedSessionDurableRef): Promise<T> {
    return JSON.parse(
      (await this.session.resources.read(ref)).toString('utf8'),
    ) as T;
  }
  // 【補足】レコードをジャーナルへコミットする（writes チェーンで直列化）。
  // - record に関数を渡すと、直前の最新レコードを元に次の値を計算する（読み取り→更新の競合回避）。
  // - 一度キャンセル要求された実行レコードは cancelRequested=true を維持する（後退させない）。
  // - 内容が同じなら書き込まない。commandId（新規は ID、更新は '<ID>:<次のリビジョン>'）で重複コミットを防ぐ。
  private commit(
    domain: 'hook_registration' | 'hook_execution',
    id: string,
    record:
      | HookRegistration
      | HookExecution
      | ((previous: HookExecution) => HookExecution),
  ): Promise<void> {
    const write = this.writes.then(async () => {
      const previous = this.session.authority.extensionRecord(domain, id);
      let next =
        typeof record === 'function'
          ? record(parseHookExecution(previous!.record))
          : record;
      if (
        domain === 'hook_execution' &&
        previous &&
        parseHookExecution(previous.record).cancelRequested &&
        'cancelRequested' in next
      )
        next = { ...next, cancelRequested: true };
      if (previous && isDeepStrictEqual(previous.record, next)) return;
      await this.session.authority.commitExtensionRecord(
        {
          operation: HOOK_COMMIT_OPERATION,
          commandId: previous ? `${id}:${previous.revision + 1}` : id,
          sessionKey: this.key,
          contentDigest: digest(next),
        },
        { domain, record: next },
        { class: 'trusted_entry' },
      );
    });
    this.writes = write.catch(() => undefined);
    return write;
  }
}
