/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスの「承認継続（approval continuation）」計画
// （`hosted-approval-continuation/1`）を耐久ストアから読み戻し、元の Turn と矛盾しないかを徹底的に
// 検証する。承認待ちや ask_user_question 待ちで止まった Turn を、プロセス停止・パーク（park）の後に
// 別のハーネスがコールドリカバリ（cold recovery）で「同じツールバッチを 1 回だけ」実行し直すための土台。
// 保存側（計画の作成）は ./hosted-workspace-tool-turn.ts などで、ここは読み取り・検証専用。
// 主な呼び出し元:
//   - ./hosted-harness-session/session-open.ts（takeover ロード時の回復分岐）
//   - ./hosted-harness-session/session-suspension.ts（パーク可否の判定）
//   - ./hosted-harness-session/wake-scheduler.ts、./hosted-plan-mode.ts
// 設計: docs/design/2026-10-09-hosted-g3-step3-recovery.md、2026-11-21-managed-action-parking.md。
// 検証が厳格（キー数の完全一致、ダイジェスト照合、ID 重複の禁止など）なのは、改ざん・取り違えた計画で
// 副作用のあるツールを二重実行・誤実行しないため。

import {
  parsePublicChildModelRoute,
  type PublicChildModelRoute,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Part } from '@google/genai';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { parseHostedRecoveryResource } from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  hostedActionAllowed,
  hostedActionDenied,
  readHostedActionOptions,
} from './hosted-tool-approval.js';
import {
  hostedQuestions,
  readHostedQuestionDecision,
} from './hosted-user-question.js';

import { isHostedMemoryTool } from './hosted-memory-session.js';
import { hostedRuntimeSessionId } from './hosted-workspace-broker.js';
import { isHostedConfigScopedOwner } from './hosted-hook-session.js';
import { isHostedDurableMcpOwner } from './hosted-mcp-session.js';
import { MANAGED_MCP_TOOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { readHostedTurnApprovalSelection } from './hosted-approval-selection.js';
import { isHostedWorkspacePublicShellProfile } from './hosted-workspace-profiles.js';

/**
 * #17260: the saved continuation was captured under a public-child
 * topology this Session no longer runs (a `hosted-workspace-shell/*`
 * child profile after the move off the shell topology). The mismatch is
 * a durable property of the journal, not a transient fault: the load
 * route answers the typed terminal decline instead of the retriable
 * refusal, so the coordinator abandons the stale recovery once.
 *
 * 日本語
 * #17260: 保存された継続は、このセッションがもう採用していない公開子エージェント（public-child）構成の下で
 * 捕捉されたものである（shell 構成から移行した後の `hosted-workspace-shell/*` の子プロファイル）。
 * この不一致は一時的な障害ではなくジャーナルの恒久的な性質なので、ロードルートは再試行可能な拒否ではなく
 * 型付きの終端的な辞退（terminal decline）を返し、コーディネーターは古い回復を 1 回で諦める。
 *
 * 【補足】session-open.ts は instanceof でこのエラーを判別し、再試行させない応答に変換する。
 */
export class HostedPublicChildRecoveryProfileChanged extends Error {
  constructor() {
    super('Public child recovery profile changed.');
  }
}

// An MCP tool's model name, built by HostedMcpSession from its catalog.
// MCP ツールのモデル向け名前。HostedMcpSession がカタログから生成する（`mcp_` + 32 桁の 16 進）。
function isHostedMcpModelToolName(name: unknown): boolean {
  return typeof name === 'string' && /^mcp_[0-9a-f]{32}$/u.test(name);
}

// 【補足】継続計画に含めてよい組み込み（ネイティブ）ツール名。これ以外は memory ツール、MCP ツール、
// コマンドステップの skill、plan 終了、公開子の agent、run_shell_command などの個別条件でのみ許可される。
const NATIVE_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit',
  'glob',
  'todo_write',
  'web_fetch',
  'ask_user_question',
]);

// 【補足】ネイティブバッチ内の 1 ツール呼び出しの保存形。主なフィールド:
//   - call: モデルが出した関数呼び出し（callId・name・args・prompt_id など）。
//   - runtimeCallId / prepareKey / prepareReference: Runtime 側での呼び出し ID と、準備（prepare）操作の
//     冪等キー（`<runtimeSessionId>:<runtimeCallId>`）。二重実行防止に使われる。
//   - inputRef / definitionRef: 保存済みのツール入力・ツール定義への耐久参照。
//   - requestDigest / argsDigest: リクエスト JSON と引数の `sha256:` ダイジェスト（改ざん検出）。
//   - partIndex: アシスタントメッセージの parts 配列内の位置（functionCall と対応付ける）。
//   - refusal / actionId: 実行拒否の理由、承認 Action の ID（いずれも無ければ null）。
//   - publicationId: run_shell_command だけが持つ出力公開用 ID。
export interface HostedNativePlannedCall {
  readonly call: ToolCallRequestInfo;
  readonly runtimeCallId: string;
  readonly inputRef: ManagedSessionDurableRef;
  readonly definitionRef: ManagedSessionDurableRef;
  readonly requestDigest: string;
  readonly argsDigest: string;
  readonly prepareKey: string;
  readonly prepareReference: {
    readonly sessionId: string;
    readonly promptId: string;
    readonly callId: string;
    readonly argsDigest: string;
  };
  readonly partIndex: number;
  readonly refusal: string | null;
  readonly actionId: string | null;
  readonly publicationId?: string | null;
  /** Set on every call of a Hooks Session's plan, and only there. （Hooks を持つセッションの計画では全呼び出しに設定され、それ以外では設定されない。） */
  readonly hookResults?: readonly HostedSavedHookResult[];
}

/** A tool Hook occurrence the call completed before the wait. （待機より前にその呼び出しで完了したツール Hook の発生記録。） */
export interface HostedSavedHookResult {
  readonly event: (typeof HOOK_RESULT_EVENTS)[number];
  readonly resultDigest: string;
}

// 【補足】`as const` で readonly タプル型 ['PreToolUse', 'PermissionRequest'] になり、
// `(typeof HOOK_RESULT_EVENTS)[number]` でその要素のユニオン型 'PreToolUse' | 'PermissionRequest' を得られる。
// 配列内の順序が「Hook が実行される順序」を表す（validHookResults で順序検証に使う）。
const HOOK_RESULT_EVENTS = ['PreToolUse', 'PermissionRequest'] as const;

// 【補足】承認継続計画（v1）の全体。保存時点の Turn を完全に再現できるだけの情報を持つ:
//   - sessionKey / promptId / definitionRef / rootSnapshotRef: どのセッション・Turn・定義で捕捉したか。
//   - sourceActivation: 捕捉したハーネスのアクティベーション（ID と epoch）。
//   - runtime: ツールを実行する Runtime セッションの束縛情報（null は memory ツールだけのバッチ）。
//     provisionerKind 'local-process' は単独の ask_user_question 待ちでだけ現れる。
//   - batchId / assistantRef: 元のアシスタントメッセージ（ツール呼び出しを含む）の ID と本文参照。
//   - stage: 'approval'（承認待ち中）か 'final'（全承認が決着済み、実行段階）。
//   - approvalOrdinal / actionId: calls のうち現在承認待ちの呼び出しの位置と、その Action ID。
//   - commandStep: 拡張機能 skill のコマンドステップ承認の場合のみ。
//   - publicChildModel: 公開子エージェント構成で捕捉した場合のみ（モデルとルート）。
// 必須キーは 15 個で、任意キー 2 つ（publicChildModel / commandStep）を合わせて厳密に数えて検証する。
export interface HostedApprovalContinuation {
  readonly v: 1;
  readonly publicChildModel?: {
    readonly modelId: string;
    readonly route: PublicChildModelRoute;
  };
  readonly sessionKey: ManagedSessionKey;
  readonly promptId: string;
  readonly definitionRef: ManagedSessionDurableRef;
  readonly rootSnapshotRef: ManagedSessionDurableRef;
  readonly sourceActivation: {
    readonly activationId: string;
    readonly epoch: number;
  };
  readonly runtime: {
    readonly runtimeSessionId: string;
    readonly bindingId: string;
    readonly generation: string;
    readonly workspaceGeneration: string;
    readonly provisionerKind?: 'local-process';
  } | null;
  readonly batchId: string;
  readonly assistantRef: ManagedSessionDurableRef;
  readonly model: string;
  readonly round: number;
  readonly stage: 'approval' | 'final';
  readonly approvalOrdinal: number;
  readonly actionId: string | null;
  readonly commandStep?: {
    readonly toolStageId: string;
    readonly toolName: 'read_file' | 'shell';
    readonly inputRef: ManagedSessionDurableRef;
    readonly configRevision: number;
  };
  readonly calls: readonly HostedNativePlannedCall[];
}

// 【補足】検証済みの継続の読み出し結果。plan（計画）、parts（元のアシスタントメッセージの parts）、
// inputs（各呼び出しの保存済み入力のバイト列・JSON 文字列・パース済み input）。
export interface RestoredHostedApprovalContinuation {
  readonly plan: HostedApprovalContinuation;
  readonly parts: Part[];
  readonly inputs: ReadonlyArray<{
    readonly bytes: Buffer;
    readonly payloadJson: string;
    readonly input: Record<string, unknown>;
  }>;
}

// Each event at most once, in the order the producer reads them.
// 各イベントは高々 1 回ずつ、生成側が読む順序どおりに並んでいなければならない。
// 【補足】next は「次に許される最小インデックス」。indexOf が -1（未知のイベント）でも index < next で弾かれる。
// 各要素はキーが event と resultDigest のちょうど 2 つで、resultDigest は 64 桁の 16 進であること。
function validHookResults(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  let next = 0;
  for (const entry of value as unknown[]) {
    const result = entry as Partial<HostedSavedHookResult> | null;
    const index = HOOK_RESULT_EVENTS.indexOf(
      result?.event as HostedSavedHookResult['event'],
    );
    if (
      index < next ||
      Object.keys(result!).sort().join(',') !== 'event,resultDigest' ||
      typeof result!.resultDigest !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(result!.resultDigest)
    )
      return false;
    next = index + 1;
  }
  return true;
}

// 【補足】継続計画を読み込み、元の Turn・ジャーナル・保存済みリソースとの整合性を全面的に検証する。
// どこかで矛盾すれば Error（または HostedPublicChildRecoveryProfileChanged）を投げ、回復を中止させる。
// 主な検証の流れ:
//   1. 参照の kind/schemaVersion と、リソース自体のセッションキー（parseHostedRecoveryResource）を確認。
//   2. 計画のトップレベル: キー数、promptId、stage、定義/ルートスナップショット参照、round、calls、
//      approvalOrdinal の範囲、sourceActivation の形。
//   3. runtime: null なら memory ツールだけのバッチに限る。非 null ならキー集合、provisionerKind の制約、
//      実行主体（Runtime セッション ID）の種類、generation 系が 1〜2^63-1 の 10 進文字列であることを確認
//      （BigInt を使うのは 2^53 を超える整数を正確に比べるため。`2n` は BigInt リテラル）。
//   4. commandStep / Hooks / 各種 ID の安定 ID 形式を確認。
//   5. ジャーナル上の元のアシスタントメッセージ（message.committed）と本文を照合し、functionCall の数が一致すること。
//   6. 公開子モデル・shell 計画なら、セッション定義のプロファイルが現在も一致すること。
//   7. 各呼び出し: 許可ツールか、ID の重複が無いか、parts との対応、prepare キー、ダイジェスト、保存入力・定義、
//      そして承認 Action の options と状態（決定済み/拒否/期限切れなど）が stage と矛盾しないか。
//   8. stage が 'approval' なら、approvalOrdinal 位置の呼び出しが plan.actionId を持つこと。
export async function readHostedApprovalContinuation(
  session: ManagedSession,
  ref: ManagedSessionDurableRef,
  promptId: string,
): Promise<RestoredHostedApprovalContinuation> {
  if (ref.kind !== 'hosted-approval-continuation' || ref.schemaVersion !== 1)
    throw new Error('Unsupported Hosted approval continuation.');
  const raw = parseHostedRecoveryResource(
    await session.resources.read(ref),
    session.authority.sessionHeader.sessionKey,
  );
  // 【補足】`as unknown as T` は二段階の型アサーション（実行時チェックは無い）。以降で手動検証する前提。
  const plan = raw as unknown as HostedApprovalContinuation;
  const header = session.authority.sessionHeader;
  const conflict =
    'Hosted approval continuation conflicts with the original Turn.';
  const runtimeSessionId =
    plan.runtime?.runtimeSessionId ?? hostedRuntimeSessionId(promptId);
  if (
    Object.keys(raw).length !==
      15 + (plan.publicChildModel ? 1 : 0) + (plan.commandStep ? 1 : 0) ||
    plan.promptId !== promptId ||
    !['approval', 'final'].includes(plan.stage) ||
    !isDeepStrictEqual(plan.definitionRef, header.definitionRef) ||
    !isDeepStrictEqual(plan.rootSnapshotRef, header.rootSnapshotRef) ||
    !Number.isSafeInteger(plan.round) ||
    plan.round < 0 ||
    !Array.isArray(plan.calls) ||
    plan.calls.length < 1 ||
    !Number.isSafeInteger(plan.approvalOrdinal) ||
    plan.approvalOrdinal < 0 ||
    plan.approvalOrdinal >= plan.calls.length ||
    !plan.sourceActivation ||
    Object.keys(plan.sourceActivation).length !== 2 ||
    !Number.isSafeInteger(plan.sourceActivation.epoch) ||
    plan.sourceActivation.epoch < 1
  )
    throw new Error(conflict);
  // 【補足】どれか 1 つでも hookResults を持てば Hooks セッションの計画とみなす。
  const hooksPlan = plan.calls.some((item) =>
    Object.hasOwn(item ?? {}, 'hookResults'),
  );
  if (plan.runtime === null) {
    if (
      plan.commandStep ||
      plan.publicChildModel ||
      hooksPlan ||
      plan.calls.some((item) => !isHostedMemoryTool(item.call?.name))
    )
      throw new Error(conflict);
  } else {
    const providerPinned = Object.hasOwn(plan.runtime ?? {}, 'provisionerKind');
    if (
      !plan.runtime ||
      Object.keys(plan.runtime).sort().join(',') !==
        (providerPinned
          ? 'bindingId,generation,provisionerKind,runtimeSessionId,workspaceGeneration'
          : 'bindingId,generation,runtimeSessionId,workspaceGeneration') ||
      (providerPinned &&
        (plan.runtime.provisionerKind !== 'local-process' ||
          plan.commandStep !== undefined ||
          plan.calls.length !== 1 ||
          plan.calls[0]?.call?.name !== 'ask_user_question')) ||
      // A Hooks or MCP Session's batch runs on the durable MCP owner or a
      // config-scoped one; any other batch on its Turn's Runtime session.
      // Hooks または MCP を持つセッションのバッチは、永続 MCP 所有者か設定スコープの所有者の上で実行される。
      // それ以外のバッチは、その Turn 自身の Runtime セッション上で実行される。
      (!plan.commandStep &&
        !(
          isHostedDurableMcpOwner(runtimeSessionId) ||
          isHostedConfigScopedOwner(runtimeSessionId) ||
          (!hooksPlan && runtimeSessionId === hostedRuntimeSessionId(promptId))
        )) ||
      !/^[1-9][0-9]{0,18}$/u.test(plan.runtime.generation) ||
      !/^[1-9][0-9]{0,18}$/u.test(plan.runtime.workspaceGeneration) ||
      BigInt(plan.runtime.generation) > 2n ** 63n - 1n ||
      BigInt(plan.runtime.workspaceGeneration) > 2n ** 63n - 1n
    )
      throw new Error(conflict);
  }
  if (plan.commandStep) {
    if (
      Object.keys(plan.commandStep).sort().join(',') !==
        'configRevision,inputRef,toolName,toolStageId' ||
      !Number.isSafeInteger(plan.commandStep.configRevision) ||
      plan.commandStep.configRevision < 1 ||
      !['read_file', 'shell'].includes(plan.commandStep.toolName) ||
      plan.stage !== 'approval' ||
      hooksPlan ||
      plan.calls.some((item) => item.call.name !== 'skill')
    )
      throw new Error('Invalid command step continuation.');
    assertManagedSessionStableId(plan.commandStep.toolStageId, 'command step');
    assertManagedSessionStableId(runtimeSessionId, 'command owner');
    assertManagedSessionDurableRef(
      plan.commandStep.inputRef as unknown as ManagedSessionJsonValue,
      'command approval input',
    );
  }
  if (hooksPlan) assertManagedSessionStableId(runtimeSessionId, 'Hook owner');
  for (const id of [
    plan.batchId,
    ...(plan.runtime ? [plan.runtime.bindingId] : []),
    plan.sourceActivation.activationId,
    plan.model,
  ])
    assertManagedSessionStableId(id, 'Hosted continuation identity');
  // 【補足】ジャーナルのコミット済みイベントから、batchId と同じ ID のアシスタントメッセージを探し、
  // その本文参照が計画の assistantRef と一致することを確認する（別メッセージへのすり替え防止）。
  const assistant = session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find(
      (event) =>
        event.kind === 'message.committed' &&
        event.payload['messageId'] === plan.batchId &&
        event.payload['role'] === 'assistant',
    );
  if (
    !assistant ||
    !isDeepStrictEqual(assistant.payload['contentRef'], plan.assistantRef)
  )
    throw new Error('Original assistant batch is missing.');
  const record = JSON.parse(
    (await session.resources.read(plan.assistantRef)).toString('utf8'),
  ) as { daemonPromptId?: string; message?: { parts?: Part[] } };
  const parts = record.message?.parts;
  if (
    record.daemonPromptId !== promptId ||
    !Array.isArray(parts) ||
    parts.filter((part) => part.functionCall).length !== plan.calls.length
  )
    throw new Error(
      'Original assistant batch does not match the continuation.',
    );
  const publicChildren = plan.publicChildModel !== undefined;
  const shellPlan = plan.calls.some(
    (item) =>
      item?.call?.name === 'run_shell_command' ||
      Object.hasOwn(item ?? {}, 'publicationId'),
  );
  // The pinned definition records the profile and Shell lane the plan was
  // captured under, and a load cannot change either.
  // ピン留めされた定義には、計画を捕捉したときのプロファイルと Shell レーンが記録されており、
  // ロードによってどちらも変えることはできない。
  const definition =
    publicChildren || shellPlan
      ? (JSON.parse(
          (await session.resources.read(header.definitionRef)).toString('utf8'),
        ) as {
          toolProfile?: unknown;
          publicChildAgentsVersion?: unknown;
          captureBytes?: unknown;
        })
      : undefined;
  if (publicChildren) {
    const model = plan.publicChildModel!;
    parsePublicChildModelRoute(model.route);
    if (
      Object.keys(model).sort().join(',') !== 'modelId,route' ||
      typeof model.modelId !== 'string' ||
      !model.modelId.trim() ||
      Buffer.byteLength(model.modelId) > 512
    )
      throw new Error('Invalid public child model pin.');
    if (
      definition!.publicChildAgentsVersion !== 1 ||
      !isHostedWorkspacePublicShellProfile(definition!.toolProfile)
    )
      throw new HostedPublicChildRecoveryProfileChanged();
  }
  if (
    shellPlan &&
    !isHostedWorkspacePublicShellProfile(definition!.toolProfile)
  )
    throw new Error(conflict);
  // 【補足】定義に captureBytes がある＝シェル出力の公開レーンが有効。この場合 run_shell_command の
  // publicationId は UUID 文字列、無効なら null でなければならない（下のループで検証）。
  const publicationLane = definition?.captureBytes !== undefined;
  const ids = new Set<string>();
  const runtimeIds = new Set<string>();
  const partIndexes = new Set<number>();
  const inputs = [];
  // 【補足】publicPlanExit: 単独の exit_plan_mode 呼び出しで、Turn が plan モードの承認選択を持つ場合。
  // questionBatch: 単独の ask_user_question 呼び出し（質問は他のツールとバッチを共有できない）。
  const publicPlanExit =
    plan.calls.length === 1 &&
    plan.calls[0].call?.name === 'exit_plan_mode' &&
    (await readHostedTurnApprovalSelection(session, promptId))?.planMode ===
      true;
  const questionBatch =
    plan.calls.length === 1 && plan.calls[0].call?.name === 'ask_user_question';
  if (
    !questionBatch &&
    plan.calls.some((item) => item.call?.name === 'ask_user_question')
  )
    throw new Error('Saved question cannot share a tool batch.');
  // 【補足】各呼び出しの検証。ordinal は calls 内の位置（approvalOrdinal との比較に使う）。
  // キー数は基本 11、publicationId があれば +1、Hooks 計画なら hookResults で +1。
  for (const [ordinal, item] of plan.calls.entries()) {
    if (
      Object.keys(item).length !==
        11 +
          (Object.hasOwn(item, 'publicationId') ? 1 : 0) +
          (hooksPlan ? 1 : 0) ||
      (hooksPlan && !validHookResults(item.hookResults)) ||
      Object.hasOwn(item, 'publicationId') !==
        (item.call?.name === 'run_shell_command') ||
      (Object.hasOwn(item, 'publicationId') &&
        (publicationLane
          ? typeof item.publicationId !== 'string' ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
              item.publicationId,
            )
          : item.publicationId !== null)) ||
      !item.call ||
      !(
        NATIVE_TOOLS.has(item.call.name) ||
        isHostedMemoryTool(item.call.name) ||
        isHostedMcpModelToolName(item.call.name) ||
        (plan.commandStep && item.call.name === 'skill') ||
        publicPlanExit ||
        (publicChildren && item.call.name === 'agent') ||
        item.call.name === 'run_shell_command'
      ) ||
      item.call.prompt_id !== promptId ||
      item.call.wasOutputTruncated ||
      item.call.hadIncompleteArguments ||
      ids.has(item.call.callId) ||
      runtimeIds.has(item.runtimeCallId) ||
      partIndexes.has(item.partIndex) ||
      !/^sha256:[a-f0-9]{64}$/u.test(item.argsDigest) ||
      !/^sha256:[a-f0-9]{64}$/u.test(item.requestDigest) ||
      !Number.isSafeInteger(item.partIndex) ||
      item.partIndex < 0 ||
      parts[item.partIndex]?.functionCall?.id !== item.call.callId ||
      parts[item.partIndex]?.functionCall?.name !== item.call.name ||
      item.prepareKey !== `${runtimeSessionId}:${item.runtimeCallId}` ||
      item.prepareReference?.sessionId !== runtimeSessionId ||
      item.prepareReference.promptId !== promptId ||
      item.prepareReference.callId !== item.runtimeCallId ||
      item.prepareReference.argsDigest !== item.requestDigest ||
      (item.refusal !== null && typeof item.refusal !== 'string') ||
      (item.actionId !== null && typeof item.actionId !== 'string')
    )
      throw new Error('Invalid Hosted native batch member.');
    ids.add(item.call.callId);
    runtimeIds.add(item.runtimeCallId);
    partIndexes.add(item.partIndex);
    assertManagedSessionStableId(item.call.callId, 'model call ID');
    assertManagedSessionStableId(item.runtimeCallId, 'Runtime call ID');
    for (const [resource, kind] of [
      [item.inputRef, 'managed-tool-input'],
      [item.definitionRef, 'managed-tool-definition'],
    ] as const) {
      const checked = assertManagedSessionDurableRef(
        resource,
        'Hosted batch resource',
      );
      if (checked.kind !== kind || checked.schemaVersion !== 1)
        throw new Error('Invalid Hosted batch resource kind.');
    }
    // 【補足】保存済み入力を読み、ハーネス/Runtime セッション ID が一致し、payloadJson の SHA-256 が
    // requestDigest と一致することを確認する。さらにツール名と input の形、argsDigest を照合する
    // （MCP ツールは Runtime 上では MANAGED_MCP_TOOL という単一ツール名で、operationId が runtimeCallId）。
    const bytes = await session.resources.read(item.inputRef);
    const saved = JSON.parse(bytes.toString('utf8')) as {
      harnessSessionId?: string;
      runtimeSessionId?: string;
      payloadJson?: string;
    };
    if (
      saved.harnessSessionId !== header.sessionKey.sessionId ||
      saved.runtimeSessionId !== runtimeSessionId ||
      typeof saved.payloadJson !== 'string' ||
      item.requestDigest !==
        `sha256:${createHash('sha256').update(saved.payloadJson).digest('hex')}`
    )
      throw new Error('Saved native request digest conflicts.');
    const payload = JSON.parse(saved.payloadJson) as {
      toolName?: string;
      input?: Record<string, unknown>;
    };
    const mcpCall = isHostedMcpModelToolName(item.call.name);
    if (
      payload.toolName !== (mcpCall ? MANAGED_MCP_TOOL : item.call.name) ||
      !payload.input ||
      typeof payload.input !== 'object' ||
      Array.isArray(payload.input) ||
      (mcpCall &&
        (payload.input['kind'] !== 'mcp-invoke' ||
          payload.input['operationId'] !== item.runtimeCallId)) ||
      item.argsDigest !== `sha256:${managedToolDigest(payload.input)}`
    )
      throw new Error('Saved native request is invalid.');
    if (
      publicPlanExit &&
      (Object.keys(payload.input).length !== 1 ||
        typeof payload.input['plan'] !== 'string' ||
        !payload.input['plan'].trim() ||
        payload.input['plan'].length > 24000 ||
        !isDeepStrictEqual(item.call.args, payload.input))
    )
      throw new Error('Saved public plan is invalid.');
    if (
      questionBatch &&
      (!isDeepStrictEqual(item.call.args, payload.input) ||
        (item.actionId === null && item.refusal === null))
    )
      throw new Error('Saved question input or Action is missing.');
    const definition = JSON.parse(
      (await session.resources.read(item.definitionRef)).toString('utf8'),
    ) as { name?: string };
    if (definition.name !== item.call.name)
      throw new Error('Saved tool definition conflicts.');
    // 【補足】承認 Action を持つ呼び出しは、Action の options（v3: 承認、v4: 質問）と状態が計画と整合するか確認する。
    // 例: stage 'approval' で approvalOrdinal より前の呼び出しは決定済みでなければならない、
    // stage 'final' では requested のまま残る Action があってはならない、
    // 拒否・期限切れ・取消の Action には refusal が記録されていなければならない、など。
    if (item.actionId) {
      const action = session.authority.action(item.actionId);
      if (!action) throw new Error('Original approval is missing.');
      const options = await readHostedActionOptions(session, action);
      if (options.v === 4) {
        if (
          !questionBatch ||
          !isDeepStrictEqual(hostedQuestions(payload.input), options.questions)
        )
          throw new Error('Saved question does not match its original input.');
        if (action.state === 'decided')
          await readHostedQuestionDecision(session, action, options);
      }
      if (
        !options.continuationRef ||
        (questionBatch && options.v !== 4) ||
        options.functionCallId !== item.call.callId ||
        options.turnId !== promptId ||
        options.toolName !==
          (plan.commandStep && ordinal === plan.approvalOrdinal
            ? plan.commandStep.toolName === 'shell'
              ? 'run_shell_command'
              : 'read_file'
            : item.call.name) ||
        (options.inputRef &&
          !isDeepStrictEqual(
            options.inputRef,
            plan.commandStep && ordinal === plan.approvalOrdinal
              ? plan.commandStep.inputRef
              : item.inputRef,
          )) ||
        (action.state === 'decided' &&
          options.v !== 4 &&
          !hostedActionAllowed(action, options.policyRevision) &&
          !hostedActionDenied(action, options.policyRevision)) ||
        (plan.stage === 'approval' &&
          ordinal < plan.approvalOrdinal &&
          action.state !== 'decided') ||
        (plan.stage === 'final' && action.state === 'requested') ||
        (plan.stage === 'final' &&
          ['expired', 'cancelled'].includes(action.state) &&
          item.refusal === null) ||
        (action.state === 'decided' &&
          hostedActionDenied(action, options.policyRevision) &&
          item.refusal === null &&
          (plan.stage === 'final' || ordinal !== plan.approvalOrdinal))
      )
        throw new Error('Original approval verdict conflicts.');
    }
    inputs.push({
      bytes,
      payloadJson: saved.payloadJson,
      input: payload.input,
    });
  }
  if (
    plan.stage === 'approval' &&
    (!plan.actionId ||
      plan.calls[plan.approvalOrdinal].actionId !== plan.actionId)
  )
    throw new Error('Original approval ordinal conflicts.');
  return { plan, parts, inputs };
}

// 【補足】Turn（promptId）の現在のジャーナル状態から、回復に使うべき継続計画を探して読み込む。
// 回復対象でなければ undefined を返す。手順:
//   1. ハーネス実行の認可が runnable で、チェックポイントのフェーズが before_model / await_action /
//      model_output_committed のいずれかであること。
//   2. 投影（project）したトランスクリプトから、この Turn の最新アシスタントメッセージを取り、
//      functionCall を含み、かつ未回答（tool_result が無い）の呼び出しが残っていること。
//   3. そのメッセージのコミット位置より後の hosted.batch.planned イベント（バッチ計画）を探す。
//   4. 同じ範囲を後ろから走査し、この Turn の呼び出しに対する承認 Action（action.changed の tool_call,
//      requested）の continuationRef を集める。1 つでも continuationRef の無い承認があれば（バッチ計画の
//      有無にかかわらず）回復不可で undefined。`??=` は「未設定なら代入」なので、後ろから見て最初に
//      見つかった（＝最新の）参照が残る。バッチ計画があればその planRef を、無ければこの参照を使う。
//   5. 見つかった参照を readHostedApprovalContinuation() で厳密に検証して返す。
export async function findHostedApprovalContinuation(
  session: ManagedSession,
  promptId: string,
): Promise<RestoredHostedApprovalContinuation | undefined> {
  const authorization = await session.authority.harnessRunAuthorization();
  if (
    authorization.status !== 'runnable' ||
    !['before_model', 'await_action', 'model_output_committed'].includes(
      authorization.checkpoint.continuation.phase,
    )
  )
    return undefined;
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const projected = await session.sink.project();
  const latestAssistant = projected.findLast(
    (item) => item.type === 'assistant' && item.daemonPromptId === promptId,
  );
  if (!latestAssistant?.message?.parts?.some((part) => part.functionCall))
    return undefined;
  const callIds = latestAssistant.message.parts.flatMap((part) =>
    part.functionCall?.id ? [part.functionCall.id] : [],
  );
  const answered = new Set(
    projected
      .filter(
        (item) =>
          item.type === 'tool_result' && item.daemonPromptId === promptId,
      )
      .flatMap(
        (item) =>
          item.message?.parts?.flatMap((part) =>
            part.functionResponse?.id ? [part.functionResponse.id] : [],
          ) ?? [],
      ),
  );
  if (callIds.every((id) => answered.has(id))) return undefined;
  const assistantSequence = events.findLast(
    (event) =>
      event.kind === 'message.committed' &&
      event.payload['messageId'] === latestAssistant.uuid &&
      event.payload['role'] === 'assistant',
  )?.sequence;
  if (assistantSequence === undefined) return undefined;
  const batch = [...events]
    .reverse()
    .find(
      (event) =>
        event.sequence > assistantSequence &&
        event.kind === 'hosted.batch.planned' &&
        event.payload['batchId'] === latestAssistant.uuid,
    );
  let approvalRef: ManagedSessionDurableRef | undefined;
  for (const event of [...events].reverse()) {
    if (event.sequence <= assistantSequence) break;
    if (
      event.kind !== 'action.changed' ||
      event.payload['source'] !== 'tool_call' ||
      event.payload['state'] !== 'requested'
    )
      continue;
    const action = session.authority.action(
      event.payload['requestId'] as string,
    );
    if (!action) continue;
    const options = await readHostedActionOptions(session, action);
    if (
      options.turnId !== promptId ||
      !callIds.includes(options.functionCallId)
    )
      continue;
    if (!options.continuationRef) return undefined;
    approvalRef ??= options.continuationRef;
  }
  const planRef = batch
    ? (batch.payload['planRef'] as unknown as ManagedSessionDurableRef)
    : approvalRef;
  return planRef
    ? readHostedApprovalContinuation(session, planRef, promptId)
    : undefined;
}
