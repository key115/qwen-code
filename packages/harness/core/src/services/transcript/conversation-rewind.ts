/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Message,
  UserMessage,
} from '../../protocol/transcript/message.js';
import type { TranscriptMessage } from '../../protocol/transcript/entry.js';
import {
  getDisplayableUserText,
  getUserTextBlocks,
  parseBashInputPromptText,
  parseCommandPromptText,
} from '../../protocol/transcript/message-utils.js';
import { runLogger } from '../../utils/runLogger.js';
import { isChainParticipant } from './session-writer.js';
import type { RecordActiveLeafOptions } from './session-writer.js';
import { randomUUID } from 'node:crypto';
import { selectHistoricalLineage } from './historical-lineage.js';

// 【補足】このファイルの役割: 会話の「巻き戻し（Rewind）」機能のコアロジック。
// ユーザーが過去の自分の入力を選ぶと、その入力の直前まで会話を戻し、入力欄にその文を再表示する。
// 主な流れ:
// 1. getRewindCandidates: 巻き戻し先として選べる「人間の入力」メッセージを抽出する。
// 2. planConversationRewind / planHistoricalConversationRewind: 残すメッセージと新しい葉（leaf）を計算する。
// 3. executeConversationRewind: 状態の確認 → 永続化（active-leaf を記録）→ メモリ上の状態に反映、
//    途中失敗時は元に戻す補償処理（compensation）を行う。
// 主な呼び出し元: CLI 側の ui/hooks/useLocalTuiSessionOrchestrator.ts、
// thread-manager/thread-session/query/sessionQueryRunner.ts。
// ファイルの内容は削除せず、「どのメッセージが現在の末端か」を示す active-leaf レコードを追記するだけで巻き戻す
// （追記専用ログなので、履歴自体は残り、後から fork 等で参照できる）。

// 【補足】巻き戻し候補。displayText は一覧表示用（空白を 1 つに詰めた 1 行表示）、
// prefillText は巻き戻し後に入力欄へ再表示する元の文、inputMode は通常プロンプトか bash（! コマンド）か。
export interface RewindCandidate {
  message: UserMessage;
  displayText: string;
  prefillText: string;
  inputMode: 'prompt' | 'bash';
}

// 【補足】巻き戻し計画。retainedMessages は残す実行時メッセージ、retainedLeafUuid は残す末端の UUID
// （null なら会話の先頭まで戻る）、removedMessageIds は画面等から取り除くメッセージの ID。
export interface ConversationRewindPlan {
  target: RewindCandidate;
  retainedMessages: readonly Message[];
  retainedLeafUuid: string | null;
  removedMessageIds?: readonly string[];
}

// 【補足】巻き戻し判定に使うセッション状態のスナップショット。guardRevision は状態が変わるたびに
// 増える世代番号で、準備中に別の処理（新しい応答など）が割り込んでいないかの検出に使う（楽観的ロック）。
export interface ConversationRewindState {
  sessionId: string;
  messages: readonly Message[];
  leafUuid: string | null;
  guardRevision: number;
}

// 【補足】UI/セッション側との接続口（アダプター）。readState で現在状態を読み、assertReady で
// 巻き戻し可能か（応答生成中でない等）を確認、commit で計画をメモリ上の状態に反映、restore で元に戻す。
// コアロジックを TUI やスレッドセッションの実装から切り離すためのインターフェース。
export interface ConversationRewindAdapter {
  readState(): ConversationRewindState;
  assertReady(state: ConversationRewindState): void;
  commit(plan: ConversationRewindPlan): void;
  restore(): void;
}

// 【補足】計画の作り方を差し替えるための関数型（例: 圧縮前の履歴まで含めて計画する場合）。
// 戻り値は同期値でも Promise でもよい。
export type ConversationRewindPlanResolver = (
  state: ConversationRewindState,
  targetUuid: string,
) => ConversationRewindPlan | Promise<ConversationRewindPlan>;

// 【補足】永続化に必要な最小インターフェース。実体は session-writer.ts のライター。
export interface ConversationRewindWriter {
  recordActiveLeaf(
    leafUuid: string | null,
    options: RecordActiveLeafOptions,
  ): Promise<void>;
}

// 【補足】エラーコード: not-ready（巻き戻し不可の状態）、target-not-found（対象が候補でない）、
// state-changed（準備中に状態が変化）、persistence-failed（ファイル記録に失敗）、
// compensation-failed（失敗後の復元にも失敗。永続化と画面状態が不整合の可能性あり）。
export type ConversationRewindErrorCode =
  | 'not-ready'
  | 'target-not-found'
  | 'state-changed'
  | 'persistence-failed'
  | 'compensation-failed';

// 【補足】onOutcome コールバックに渡す結果レポート（テレメトリ用）。
export interface ConversationRewindOutcome {
  rewindId: string;
  targetMessageId: string;
  targetTaskId?: string;
  preMessageCount?: number;
  postMessageCount?: number;
  outcome: 'success' | 'failed';
  errorCode?: ConversationRewindErrorCode;
}

// 【補足】巻き戻し専用の例外。cause（元の原因）は ES2022 の Error 標準オプションで、Java の例外チェーンに相当。
// compensationCause は「復元処理自体が失敗した原因」を別に保持する。
export class ConversationRewindError extends Error {
  readonly compensationCause?: unknown;

  constructor(
    readonly code: ConversationRewindErrorCode,
    message: string,
    options?: {
      cause?: unknown;
      compensationCause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : {});
    this.name = 'ConversationRewindError';
    if (options?.compensationCause !== undefined) {
      this.compensationCause = options.compensationCause;
    }
  }
}

// 【補足】メッセージ一覧から巻き戻し候補だけを抽出する。flatMap で「候補なら [x]、違えば []」を返すのは
// map + filter を 1 回で行う TS/JS の慣用句。
export function getRewindCandidates(
  messages: readonly Message[],
): RewindCandidate[] {
  return messages.flatMap((message) => {
    const candidate = toRewindCandidate(message);
    return candidate ? [candidate] : [];
  });
}

// 【補足】現在メモリ上にある実行時メッセージ列から巻き戻し計画を作る（既定の計画方法）。
// 対象の直前までを残し、残した中で最後のチェーン参加メッセージを新しい葉とする。
export function planConversationRewind(
  messages: readonly Message[],
  targetUuid: string,
): ConversationRewindPlan {
  const target = getRewindCandidates(messages).find(
    (candidate) => candidate.message.uuid === targetUuid,
  );
  const targetIndex = messages.findIndex(
    (message) => message.type === 'user' && message.uuid === targetUuid,
  );
  if (!target || targetIndex < 0) {
    throw new ConversationRewindError(
      'target-not-found',
      `Rewind target is not an eligible human input: ${targetUuid}`,
    );
  }
  const retainedMessages = messages.slice(0, targetIndex);
  let retainedLeafUuid: string | null = null;
  for (let index = retainedMessages.length - 1; index >= 0; index--) {
    const message = retainedMessages[index];
    if (message && isChainParticipant(message)) {
      retainedLeafUuid = message.uuid;
      break;
    }
  }
  return {
    target,
    retainedMessages,
    retainedLeafUuid,
    removedMessageIds: messages.slice(targetIndex).map((message) => message.uuid),
  };
}

/** Builds a Rewind plan from the complete historical lineage. （完全な過去の系列から Rewind 計画を作る。） */
// 【補足】圧縮（compact）前の地点にも戻れるよう、ファイルから復元した生の系列を使う版。
// 削除対象からは圧縮要約と圧縮境界を除く（それらは画面上の通常メッセージとしては存在しないため）。
export function planHistoricalConversationRewind(
  lineage: readonly TranscriptMessage[],
  targetUuid: string,
): ConversationRewindPlan {
  const selection = selectHistoricalLineage(
    lineage,
    targetUuid,
    'before-target',
  );
  const target = selection ? toRewindCandidate(selection.target) : undefined;
  if (!selection || !target) {
    throw new ConversationRewindError(
      'target-not-found',
      `Rewind target is not an eligible human input: ${targetUuid}`,
    );
  }
  return {
    target,
    retainedMessages: selection.runtimeMessages,
    retainedLeafUuid: selection.retainedLeafUuid,
    removedMessageIds: selection.discardedChain
      .filter(
        (message) =>
          message.isCompactSummary !== true &&
          !(message.type === 'system' && message.subtype === 'compact_boundary'),
      )
      .map((message) => message.uuid),
  };
}

// 【補足】巻き戻しの実行エントリーポイント。引数はオブジェクトの分割代入（名前付き引数のように使える）。
// writer が無い（永続化できない）場合は not-ready。成否にかかわらず onOutcome で結果を報告し、
// 報告コールバックの例外は握りつぶす（テレメトリの失敗で本処理を失敗させないため）。
export async function executeConversationRewind({
  targetUuid,
  writer,
  adapter,
  resolvePlan,
  onOutcome,
}: {
  targetUuid: string;
  writer?: ConversationRewindWriter;
  adapter: ConversationRewindAdapter;
  resolvePlan?: ConversationRewindPlanResolver;
  onOutcome?: (outcome: ConversationRewindOutcome) => void;
}): Promise<ConversationRewindPlan> {
  const rewindId = randomUUID();
  let before: ConversationRewindState | undefined;
  const report = (
    outcome: ConversationRewindOutcome['outcome'],
    extra: {
      postMessageCount?: number;
      errorCode?: ConversationRewindErrorCode;
    },
  ): void => {
    try {
      onOutcome?.({
        rewindId,
        targetMessageId: targetUuid,
        targetTaskId: getTargetTaskId(before, targetUuid),
        preMessageCount: before?.messages.length,
        outcome,
        ...extra,
      });
    } catch (error) {
      runLogger.debug('conversation.rewind', 'outcome_callback_failed', error);
    }
  };

  try {
    if (!writer) {
      throw new ConversationRewindError(
        'not-ready',
        'Conversation Rewind requires an active transcript writer.',
      );
    }
    before = adapter.readState();
    adapter.assertReady(before);
    const plan = await executeConversationRewindImpl({
      targetUuid,
      writer,
      adapter,
      before,
      resolvePlan,
    });
    report('success', { postMessageCount: plan.retainedMessages.length });
    return plan;
  } catch (error) {
    const rewindError = normalizeReadinessError(error);
    report('failed', { errorCode: rewindError.code });
    throw rewindError;
  }
}

// 【補足】巻き戻しの本体。Saga パターンに似た「実行 + 補償」の構成:
// 1. prepare: 計画を作る（resolvePlan があればそれを使う。非同期の可能性あり）。
// 2. 計画作成中に状態が変わっていないか確認（assertSameState）。
// 3. persist: active-leaf（rewound: true）をファイルに耐久的に記録する。失敗したら persistence-failed。
// 4. commit: 再度状態を確認してからメモリ上の状態に反映する。
// 5. 4 で失敗したら compensate: メモリ状態を restore し、ファイルにも元の葉を active-leaf として再記録する。
//    この再記録まで失敗すると compensation-failed（ファイルとメモリが食い違う最悪のケース）。
async function executeConversationRewindImpl({
  targetUuid,
  writer,
  adapter,
  before,
  resolvePlan,
}: {
  targetUuid: string;
  writer: ConversationRewindWriter;
  adapter: ConversationRewindAdapter;
  before: ConversationRewindState;
  resolvePlan?: ConversationRewindPlanResolver;
}): Promise<ConversationRewindPlan> {
  logPhase('prepare', before, targetUuid);
  const plan = resolvePlan
    ? await resolvePlan(before, targetUuid)
    : planConversationRewind(before.messages, targetUuid);

  try {
    const prePersist = adapter.readState();
    adapter.assertReady(prePersist);
    assertSameState(before, prePersist);
  } catch (error) {
    logFailure(before, targetUuid, error);
    throw normalizeReadinessError(error);
  }

  logPhase('persist', before, targetUuid, plan.retainedLeafUuid);
  try {
    await writer.recordActiveLeaf(plan.retainedLeafUuid, {
      explicit: true,
      rewound: true,
      durable: true,
    });
  } catch (error) {
    const rewindError = new ConversationRewindError(
      'persistence-failed',
      'Failed to persist the rewound conversation branch.',
      { cause: error },
    );
    logFailure(before, targetUuid, rewindError);
    throw rewindError;
  }

  try {
    const preCommit = adapter.readState();
    adapter.assertReady(preCommit);
    assertSameState(before, preCommit);
    adapter.commit(plan);
    logPhase('commit', before, targetUuid, plan.retainedLeafUuid);
    return plan;
  } catch (error) {
    let restoreError: unknown;
    try {
      adapter.restore();
    } catch (nextError) {
      restoreError = nextError;
    }

    logPhase('compensate', before, targetUuid, before.leafUuid);
    try {
      await writer.recordActiveLeaf(before.leafUuid, {
        explicit: true,
        rewound: false,
        durable: true,
      });
    } catch (compensationCause) {
      const rewindError = new ConversationRewindError(
        'compensation-failed',
        'Rewind failed and the previous active branch could not be restored.',
        {
          cause: combineCauses(error, restoreError),
          compensationCause,
        },
      );
      logFailure(before, targetUuid, rewindError);
      throw rewindError;
    }

    const rewindError = normalizePostPersistError(error, restoreError);
    logFailure(before, targetUuid, rewindError);
    throw rewindError;
  }
}

// 【補足】対象メッセージの requestSetId（1 回のユーザー要求に紐づくタスク ID）をレポート用に取り出す。
function getTargetTaskId(
  state: ConversationRewindState | undefined,
  targetUuid: string,
): string | undefined {
  const target = state?.messages.find(
    (message): message is UserMessage =>
      message.type === 'user' && message.uuid === targetUuid,
  );
  return target?.requestSetId;
}

// 【補足】メッセージが「人間が実際に入力したもの」かを判定し、候補に変換する。除外対象:
// サブエージェント/チームのメッセージ、圧縮要約、表示専用・仮想メッセージ、ツール結果、人間以外が起点のもの。
// 判定の優先順位:
// 1. humanInput スナップショット（新形式）があればそれを使う（メタ扱いは bash 以外除外）。
// 2. 旧形式の bash 入力（"! コマンド"）を本文から復元。
// 3. メタメッセージやスラッシュコマンドは除外。
// 4. それ以外は表示可能なユーザーテキストを使う（旧形式）。
function toRewindCandidate(message: Message): RewindCandidate | undefined {
  if (
    message.type !== 'user' ||
    message.parent_tool_use_id ||
    message.agentId ||
    message.teamName ||
    message.isCompactSummary === true ||
    message.isVisibleInTranscriptOnly === true ||
    message.isVirtual === true ||
    message.toolUseResult !== undefined ||
    (message.origin !== undefined && message.origin.kind !== 'human') ||
    containsToolResult(message)
  ) {
    return undefined;
  }

  const snapshot = message.humanInput;
  if (snapshot?.text.trim()) {
    if (message.isMeta === true && snapshot.mode !== 'bash') {
      return undefined;
    }
    return {
      message,
      displayText: normalizeDisplayText(snapshot.text),
      prefillText: snapshot.text,
      inputMode: snapshot.mode,
    };
  }

  const bashCommand = getLegacyBashCommand(message);
  if (bashCommand) {
    return {
      message,
      displayText: normalizeDisplayText(bashCommand),
      prefillText: bashCommand,
      inputMode: 'bash',
    };
  }
  if (message.isMeta === true) {
    return undefined;
  }
  if (containsSlashCommandMetadata(message)) {
    return undefined;
  }
  const legacyText = getDisplayableUserText(message);
  if (!legacyText) {
    return undefined;
  }
  return {
    message,
    displayText: normalizeDisplayText(legacyText),
    prefillText: legacyText,
    inputMode: 'prompt',
  };
}

function containsSlashCommandMetadata(message: UserMessage): boolean {
  return getUserTextBlocks(message).some(
    (text) => parseCommandPromptText(text) !== null,
  );
}

function getLegacyBashCommand(message: UserMessage): string | undefined {
  for (const text of getUserTextBlocks(message)) {
    const display = parseBashInputPromptText(text);
    if (display?.startsWith('! ')) {
      return display.slice(2);
    }
  }
  return undefined;
}

function containsToolResult(message: UserMessage): boolean {
  return (
    Array.isArray(message.message.content) &&
    message.message.content.some((block) => block.type === 'tool_result')
  );
}

function normalizeDisplayText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

// 【補足】準備開始時と現在の状態が同一か（セッション ID・葉・世代番号・メッセージ UUID 列）を確認する。
// 違えば state-changed。非同期処理の合間にユーザー操作や応答が入った場合に、古い前提で巻き戻さないため。
function assertSameState(
  expected: ConversationRewindState,
  actual: ConversationRewindState,
): void {
  const sameMessages =
    expected.messages.length === actual.messages.length &&
    expected.messages.every(
      (message, index) => message.uuid === actual.messages[index]?.uuid,
    );
  if (
    expected.sessionId !== actual.sessionId ||
    expected.leafUuid !== actual.leafUuid ||
    expected.guardRevision !== actual.guardRevision ||
    !sameMessages
  ) {
    throw new ConversationRewindError(
      'state-changed',
      'Conversation state changed while Rewind was being prepared.',
    );
  }
}

// 【補足】任意の例外を ConversationRewindError に揃える（既にそうならそのまま、違えば not-ready で包む）。
function normalizeReadinessError(error: unknown): ConversationRewindError {
  return error instanceof ConversationRewindError
    ? error
    : new ConversationRewindError(
        'not-ready',
        'Conversation is not ready to rewind.',
        { cause: error },
      );
}

// 【補足】永続化後（commit 段階）の失敗を ConversationRewindError に揃える。restore も失敗していれば
// 両方の原因を AggregateError にまとめて cause に入れる。
function normalizePostPersistError(
  error: unknown,
  restoreError: unknown,
): ConversationRewindError {
  const cause = combineCauses(error, restoreError);
  if (error instanceof ConversationRewindError && restoreError === undefined) {
    return error;
  }
  return new ConversationRewindError(
    error instanceof ConversationRewindError ? error.code : 'state-changed',
    error instanceof Error
      ? error.message
      : 'Conversation state could not be committed after Rewind.',
    { cause },
  );
}

function combineCauses(error: unknown, restoreError: unknown): unknown {
  return restoreError === undefined
    ? error
    : new AggregateError(
        [error, restoreError],
        'Rewind and runtime restoration both failed.',
      );
}

// 【補足】各フェーズの進行をデバッグログに出す（障害調査用）。
function logPhase(
  phase: 'prepare' | 'persist' | 'commit' | 'compensate',
  state: ConversationRewindState,
  targetUuid: string,
  nextLeafUuid?: string | null,
): void {
  runLogger.debug(
    'conversation.rewind',
    `phase=${phase}`,
    `session=${state.sessionId}`,
    `target=${targetUuid}`,
    `old_leaf=${state.leafUuid ?? 'null'}`,
    ...(nextLeafUuid !== undefined
      ? [`new_leaf=${nextLeafUuid ?? 'null'}`]
      : []),
  );
}

function logFailure(
  state: ConversationRewindState,
  targetUuid: string,
  error: unknown,
): void {
  runLogger.debug(
    'conversation.rewind',
    'phase=failed',
    `session=${state.sessionId}`,
    `target=${targetUuid}`,
    `old_leaf=${state.leafUuid ?? 'null'}`,
    `code=${
      error instanceof ConversationRewindError ? error.code : 'unknown'
    }`,
  );
}
