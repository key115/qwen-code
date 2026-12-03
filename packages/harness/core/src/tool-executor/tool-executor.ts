/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行器（ToolExecutor）の「契約」（インターフェースと
// 受け渡しデータの型）を定義する。実装は tool-executor/streaming/streaming-tool-executor.ts の
// StreamingToolExecutor。呼び出し側は event-bus/tool/tool-handler.ts で、
//   1. モデル応答中に tool_use ブロックが届くたびに execute() で個別実行を開始し、
//   2. 応答が終わったら waitForExecutions()（または中断時は stopExecution()）でまとめて決着させる。
// ここには「実行の仕組み」だけを置き、権限判定などのプロダクト固有ルールは持ち込まない方針。

import type { AgentLoopContext } from '../config/agent-loop-context.js';
import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';
import type { QueryEvent } from '../core/query-event.js';
import type {
  ToolExecutionSummary,
  ToolExecutionSummaryOptions,
} from './streaming/tool-execution-summary.js';
import type { ToolResultBlock } from '../core/tool-result.js';
import type { ToolPermissionDenial } from '../core/tool-result.js';
import type { HookAttachment } from '../attachments/types.js';
import type { UserMessage } from '../protocol/transcript/message.js';
import type { ImagePreparationContext } from '../hooks/imagePrepare.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import type { ToolSettlement } from './types.js';
import type { ToolLiveOutput } from '../tools/tools.js';
import type { Model } from '../provider/model/model.js';
import type { RepeatedCallStats } from './streaming/repeated-tool-call.js';

/** Reason carried by the response signal when the model refused the turn. （モデルがそのターンを拒否（refusal）したとき、応答の中断シグナルに載せる理由文字列） */
export const REFUSAL_REASON = 'model-refusal';

// 【補足】モデル応答が refusal で終わり、ツールの結果が確定できなかった場合のメッセージ。
// _MODEL_CONTENT はモデルへ返す tool_result 本文（「実行されたかどうか不明なので、状態を確認してから
// 再実行せよ」と伝え、副作用の二重実行を防ぐ）。_DISPLAY はユーザー向け表示用。
// streaming-tool-executor.ts で signal.reason === REFUSAL_REASON のときに使われる。
export const REFUSAL_UNKNOWN_TOOL_MODEL_CONTENT =
  'The tool execution outcome is unknown because the model response ended in refusal. ' +
  'The tool may not have run, may have partially completed, or may have completed. ' +
  'Do not assume rollback or repeat side-effecting work without first inspecting the current state.';

export const REFUSAL_UNKNOWN_TOOL_DISPLAY =
  'The model response ended in refusal before the tool result could be confirmed. ' +
  'The tool may not have run, may have partially completed, or may have completed. ' +
  'Inspect the current state before retrying or continuing.';

/** Per-call facts handed to the executor; never carries product rules. （ツール呼び出し 1 件ごとに実行器へ渡す事実情報。プロダクト固有のルールは含めない） */
export interface ToolExecuteContext {
  /** Agent that owns this execution; carries registry, snapshots and config. （この実行を所有するエージェント。ツールレジストリ・スナップショット・設定を持つ） */
  agentContext: AgentLoopContext;
  /** Loop-level context shared by every tool call in the query. （クエリ内の全ツール呼び出しで共有されるループ単位のコンテキスト） */
  toolUseContext: ToolUseContext;
  // 【補足】ユーザーの Esc などで中断されると abort される。refusal 時は reason に REFUSAL_REASON が入る。
  signal: AbortSignal;
  /** Groups calls belonging to the same model response. （同じモデル応答に属する呼び出しをまとめるための ID） */
  responseId: string;
  promptId: string;
  /** Session owning the query; established for every tool execution. （クエリを所有するセッション。すべてのツール実行で設定される） */
  sessionId?: string;
  /** Parent request-set attribution for the execution context. （実行コンテキストが属する親リクエストセットの帰属情報） */
  requestSetId?: string;
  /** Parent business attribution for the execution context. （実行コンテキストの親ビジネス帰属情報） */
  // 【補足】import('...').X は「型だけをインラインで参照する」TypeScript の書き方（実行時の import は発生しない）。
  businessInfo?: import('../qoder/business-info.js').BusinessInfo;
  assistantMessageUuid?: string;
  modelEntry?: Model;
  updateOutput?: (output: ToolLiveOutput) => void;
  /** Turn-scoped counters the executor increments; the loop only reports them. （ターン単位のカウンタ。実行器が加算し、ループ側は報告するだけ。同一ツールの繰り返し呼び出し検知に使う） */
  repeatedCallStats?: RepeatedCallStats;
  /** Session-scoped allow list for repeated calls, owned by the host. （繰り返し呼び出しを許可するキーのセッション単位の許可リスト。ホスト側が所有） */
  repeatedCallAllowedKeys?: Set<string>;
  /** Subagent label for gate reports; absent for the main agent. （ゲート報告用のサブエージェント名。メインエージェントでは未設定） */
  agentType?: string;
  // 【補足】parentCallId: サブエージェント内の呼び出しなら、起動元ツール呼び出しの ID。
  // maxConcurrency: 並列実行できるツール数の上限。
  parentCallId?: string;
  maxConcurrency?: number;
  /** Schema-only fork: reject execution instead of running tools. （スキーマだけを共有するフォーク用。ツールを実行せず拒否する） */
  executionDisabled?: boolean;
  // 【補足】ツール呼び出しが完了するたびに呼ばれるコールバック（記録・テレメトリ等に使う）。
  onCompletedToolCall?: (
    call: import('./types.js').CompletedToolCall,
  ) => void;
  /** Enables image upload/preparation for the history message. （履歴メッセージに含める画像のアップロード/前処理を有効にする） */
  imagePreparation?: ImagePreparationContext;
}

/** Control metadata the query loop uses to branch the turn. （クエリループがターンの分岐（続行/停止など）に使う制御用メタデータ） */
interface ToolResultControl {
  // 【補足】settlement: 成功/失敗/キャンセル等の決着種別。terminalReason・stopRequested が
  // 立つとループはそのターンで終了する。permissionDenial は権限拒否の記録。
  settlement: ToolSettlement;
  terminalReason?: string;
  permissionDenial?: ToolPermissionDenial;
  stopRequested?: boolean;
  attachments?: HookAttachment[];
  /** Skill overrides and permission overlays carried by the tool result. （ツール結果が運ぶスキル上書き・権限オーバーレイ。後続ツール用のコンテキストを書き換える関数） */
  contextModifier?: (context: ToolUseContext) => ToolUseContext;
}

/** Everything one tool call produces: the protocol block plus history and control. （ツール呼び出し 1 件が生む成果物一式: プロトコルブロック・履歴・制御情報） */
export interface ToolCallResult {
  block: ToolResultBlock;
  /** Extra meta messages the tool asked the query to inject. （ツールが会話へ追加挿入を要求したメタメッセージ） */
  supplementaryMessages: UserMessage[];
  /** The protocol message to append to conversation history. （会話履歴に追加するプロトコルメッセージ） */
  historyMessage: UserMessage;
  control: ToolResultControl;
}

/**
 * Session-level tool execution contract. Implementations own per-agent
 * isolation internally (streaming, remote, ...).
 *
 * 日本語
 * セッション単位のツール実行の契約。エージェントごとの分離は実装側
 * （ストリーミング実行、リモート実行など）が内部で担う。
 * 【注意: 実装との差異】この JSDoc は本来 ToolExecutor インターフェース向けの説明だが、
 * 直後に別の JSDoc があるため位置がずれて ToolExecutionBatch の前に置かれている。
 */
/** One agent's model-response batch and how to settle it. （1 エージェントのモデル応答 1 回分のツール呼び出し群と、その決着方法） */
export interface ToolExecutionBatch extends ToolExecutionSummaryOptions {
  /** Model response that produced the batch. （このバッチを生んだモデル応答の ID） */
  responseId: string;
  signal: AbortSignal;
  sessionId: string;
  /** Forward session-wide task snapshots (root agent only). （セッション全体のタスクスナップショットも転送する。ルートエージェントのみ） */
  includeSessionSnapshots?: boolean;
  /** Host deadline (epoch ms) bounding terminal settlement. （最終決着までの期限。エポックミリ秒。ホストが指定） */
  settlementDeadlineMs?: number;
  /** Present when waiting failed; every call settles as an error. （待機が失敗したときのみ設定され、全呼び出しがエラーとして決着する） */
  failure?: { error: unknown; cancelled: boolean };
}

// 【補足】ツール実行器の本体インターフェース。tool-handler.ts から次の順で使われる:
//   1. execute(): tool_use ブロック 1 件の実行を開始し、結果の Promise を返す（並列実行される）。
//   2. waitForExecutions(): バッチ内の全実行を待つ。AsyncGenerator なので、待っている間に
//      サブエージェントのイベントを yield で流し、最後に return 値として集計（ToolExecutionSummary）を返す。
//   3. stopExecution(): キャンセル・失敗時に、イベントを流さず決着だけさせる。
//   4. dispose(): 後片付け。
export interface ToolExecutor {
  execute(
    block: ModelToolUseBlock,
    ctx: ToolExecuteContext,
  ): Promise<ToolCallResult>;
  /** Settle this batch, forwarding subagent events. （このバッチを決着させる。サブエージェントのイベントを転送しながら待つ） */
  waitForExecutions(
    batch: ToolExecutionBatch,
  ): AsyncGenerator<QueryEvent, ToolExecutionSummary>;
  /** Settle this batch without forwarding subagent events. （サブエージェントのイベントは転送せずにバッチを決着させる） */
  stopExecution(batch: ToolExecutionBatch): Promise<ToolExecutionSummary>;
  dispose(): void;
}
