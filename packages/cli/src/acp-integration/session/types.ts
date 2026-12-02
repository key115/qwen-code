/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッション層（session/ 配下）で共有する型定義と、小さな補助関数・定数を集める。
// - SessionUpdateSender / SessionEmitterContext / SessionContext: Emitter（emitters/*.ts）が ACP クライアントへ
//   更新を送るための「送信先」インターフェース。Session.ts が実装し、HistoryReplayer やエクスポートでは
//   最小構成のコンテキストが渡される。
// - AgentIdentity / SubagentMeta: フレーム（送信する更新）がどのエージェント（ルート／サブエージェント）由来かを示す。
// - ToolCallStartParams / ToolCallResultParams: ToolCallEmitter の入力パラメータ。
// - TodoItem / TodoPlanSnapshot: PlanEmitter が送る todo プランの形。
// 多くは `interface`（実行時には消える型情報のみ）で、Java のインターフェースと異なり構造が一致すれば
// implements 宣言なしで適合する（構造的型付け）。
import type {
  ApprovalModeValue,
  Config,
  ToolArtifact,
  ToolResultBoundaryArtifact,
} from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';
import type {
  SessionUpdate,
  ToolCallLocation,
  ToolKind,
} from '@agentclientprotocol/sdk';
import { DEFAULT_BUILTIN_SUBAGENT_TYPE } from '@qwen-code/qwen-code-core/subagents/builtin-agents.js';

// 【補足】core の型をこのモジュールから再エクスポートし、session 配下の利用側が core を直接参照しなくて済むようにする。
export type { ApprovalModeValue };

/**
 * Interface for sending session updates to the ACP client.
 * Implemented by Session class and used by all emitters.
 *
 * 日本語
 * ACP クライアントへセッション更新を送るためのインターフェース。
 * Session クラスが実装し、すべての Emitter が利用する。
 */
export interface SessionUpdateSender {
  sendUpdate(update: SessionUpdate): Promise<void>;
}

/**
 * Running cumulative usage for the conversation, mutated in place as usage
 * metadata is emitted (MessageEmitter) and snapshotted onto each plan/todo
 * update (PlanEmitter). The web-shell diffs consecutive snapshots to show a
 * finished task's token/time spend.
 *
 * `apiTimeMs` only advances on the live path: history replay re-emits usage
 * metadata without per-turn durations, so on `/resume` it stays 0 — the
 * intended "API time is live-only" behaviour. Tokens accumulate on both paths
 * because replayed usage metadata carries the counts.
 *
 * 日本語
 * 会話全体の累積使用量（実行中の合計）。使用量メタデータが送出されるたびに（MessageEmitter で）その場で
 * 書き換えられ、各プラン／todo 更新にスナップショットとして付与される（PlanEmitter）。web-shell は連続する
 * スナップショットの差分を取り、完了したタスクが消費したトークン数・時間を表示する。
 *
 * `apiTimeMs` が増えるのはライブ実行の経路だけ。履歴再生はターンごとの所要時間を含まずに使用量メタデータを
 * 再送するので、`/resume` 時は 0 のままになる。これは「API 時間はライブ時のみ」という意図どおりの動作。
 * トークン数は再生された使用量メタデータにも件数が含まれるため、両方の経路で累積される。
 *
 * 【補足】promptTokens: 入力トークン、cachedTokens: キャッシュヒットした入力トークン、
 * candidateTokens: 出力（生成）トークン、apiTimeMs: API 呼び出しにかかった累計ミリ秒。
 */
export interface CumulativeUsage {
  promptTokens: number;
  cachedTokens: number;
  candidateTokens: number;
  apiTimeMs: number;
}

// 【補足】Emitter が必要とする最小限のコンテキスト。履歴再生やエクスポートなど Config を持たない場面でも使える。
export interface SessionEmitterContext extends SessionUpdateSender {
  readonly sessionId: string;
  /** History replay hook used to correlate emitted updates with disk records. （履歴再生用のフック。送出した更新をディスク上の記録（レコード ID とタイムスタンプ）に対応付けるために使う） */
  setActiveRecordId?: (id: string | null, timestamp?: string) => void;
  /**
   * Running cumulative usage, when the context wants per-todo resource detail.
   * Mutated by MessageEmitter as usage is emitted and read by PlanEmitter to
   * stamp plan updates. Optional so contexts that don't need it (export, etc.)
   * can omit it.
   *
   * 日本語
   * 実行中の累積使用量。コンテキストが todo ごとの資源消費の詳細を必要とする場合に持つ。
   * MessageEmitter が使用量送出時に書き換え、PlanEmitter がプラン更新に刻印する際に読む。
   * 不要なコンテキスト（エクスポートなど）が省略できるよう任意項目にしている。
   */
  readonly cumulativeUsage?: CumulativeUsage;
}

/**
 * Session context shared by live emitters that may resolve runtime metadata.
 *
 * 日本語
 * 実行時メタデータ（ツールレジストリ等）を解決し得るライブ Emitter が共有する、完全なセッションコンテキスト。
 * 【補足】Config を持つ点が SessionEmitterContext との違い。isDisposed はセッション破棄後の送信を抑止するのに使う。
 */
export interface SessionContext extends SessionEmitterContext {
  readonly config: Config;
  isDisposed?(): boolean;
}

// 【補足】型ガード。'config' プロパティを持つかで SessionContext（完全版）かを判定する。
// true の分岐では context が SessionContext 型に絞り込まれ、config にアクセスできる。
// 主な利用箇所: emitters/tool-call-emitter.ts、emitters/MessageEmitter.ts。
export function hasFullSessionContext(
  context: SessionEmitterContext,
): context is SessionContext {
  return 'config' in context;
}

/**
 * The agent associated with a frame.
 *
 * Mirrors the shape OpenAI's Responses multi-agent contract standardizes —
 * every output item carries `agent: { agent_name }` with a path-style name
 * (`/root`, `/root/security`) — so a client can attribute output and rebuild
 * the tree without cross-frame association state. For ordinary output and
 * activity frames this names the producer; for an inter-agent message it
 * names the recipient, while `author` and `recipient` carry direction, matching
 * OpenAI's `agent_message` semantics. Field names stay camelCase to match this
 * wire's existing `_meta` keys (`subagentType`, `parentToolCallId`); it is the
 * shape that is borrowed, not the spelling.
 *
 * 日本語
 * フレームに関連付けられたエージェント。
 *
 * OpenAI の Responses のマルチエージェント契約が標準化している形に倣っている。そこでは各出力項目が
 * パス形式の名前（`/root`, `/root/security`）を持つ `agent: { agent_name }` を伴うので、クライアントは
 * フレーム間の対応付け状態を持たずに、出力の帰属先を特定しエージェントの木構造を再構築できる。
 * 通常の出力・アクティビティのフレームではこれは生成元を指し、エージェント間メッセージでは受信者を指す。
 * 方向は `author` と `recipient` が表し、OpenAI の `agent_message` のセマンティクスに合わせている。
 * フィールド名はこのワイヤー形式の既存 `_meta` キー（`subagentType`, `parentToolCallId`）に合わせて
 * camelCase のままにしている。借りているのは形であって綴りではない。
 */
export interface AgentIdentity {
  /**
   * Path-style name from the session's root agent, e.g. `/root/security`.
   *
   * Derived from the spawning agent's path plus the subagent type. This is a
   * readable role path, not a unique execution id: concurrent subagents of the
   * same type share it, and renaming the agent definition changes it. Use
   * `parentToolCallId` when a consumer must distinguish subagent executions.
   *
   * 日本語
   * セッションのルートエージェントからのパス形式の名前。例: `/root/security`。
   *
   * 起動元エージェントのパスにサブエージェント種別を足して導出する。読みやすい役割パスであって、
   * 一意な実行 ID ではない。同じ種別のサブエージェントを並行実行すると同じ名前になり、エージェント定義の
   * 名前を変えると変わる。サブエージェントの実行を区別する必要がある利用側は `parentToolCallId` を使うこと。
   */
  agentName: string;
  /** 0 for the root agent, 1 for a direct subagent or teammate, and so on. （ルートエージェントは 0、直下のサブエージェントやチームメイトは 1、以下同様の深さ） */
  depth: number;
  // 【補足】文字列リテラルのユニオン型。Java の enum のように取り得る値をこの 3 つに限定する。
  kind: 'root' | 'subagent' | 'teammate';
}

/** The identity of the agent a session's own frames come from. （セッション自身のフレームの送出元となるエージェント（ルート）の識別情報） */
export const ROOT_AGENT_IDENTITY: AgentIdentity = {
  agentName: '/root',
  depth: 0,
  kind: 'root',
};

/**
 * Subagent metadata for tracking parent tool call context.
 *
 * 日本語
 * 親のツール呼び出しのコンテキストを追跡するためのサブエージェントのメタデータ。
 */
export interface SubagentMeta {
  /** ID of the parent AgentTool call that created this subagent （このサブエージェントを生成した親 AgentTool 呼び出しの ID） */
  parentToolCallId?: string;
  /** Resolved definition name once the subagent starts. （サブエージェント開始時に解決された定義名） */
  subagentType?: string;
  /** The agent that produced this frame. Absent means the root agent. （このフレームを生成したエージェント。未設定ならルートエージェント） */
  agent?: AgentIdentity;
}

/**
 * Preserve definition casing: live tracking replaces the request with START's
 * resolved name before emitting frames.
 *
 * 日本語
 * 定義名の大文字小文字はそのまま保つ。ライブ追跡では、フレームを送出する前に、要求された名前を
 * START イベントで解決された名前に置き換える。
 *
 * 【補足】親の識別情報からサブエージェントの識別情報を導出する。例: 親 `/root` + 種別 `security`
 * → `/root/security`（depth は親 + 1）。種別が空白のみなら既定の組み込みサブエージェント種別を使う。
 * parent の既定値はルート（`= ROOT_AGENT_IDENTITY` はデフォルト引数。Java のオーバーロードの代わりに使える）。
 */
export function deriveSubagentIdentity(
  subagentType: string,
  parent: AgentIdentity = ROOT_AGENT_IDENTITY,
): AgentIdentity {
  const segment = subagentType.trim() || DEFAULT_BUILTIN_SUBAGENT_TYPE;
  return {
    agentName: `${parent.agentName}/${segment}`,
    depth: parent.depth + 1,
    kind: 'subagent',
  };
}

/**
 * Parameters for emitting a tool call start event.
 *
 * 日本語
 * ツール呼び出し開始イベントを送出するためのパラメータ（ToolCallEmitter.emitStart の入力）。
 */
export interface ToolCallStartParams {
  /** Name of the tool being called （呼び出すツールの名前） */
  toolName: string;
  /** Unique identifier for this tool call （このツール呼び出しの一意な識別子） */
  callId: string;
  /** Arguments passed to the tool （ツールに渡す引数） */
  args?: Record<string, unknown>;
  /** Status of the tool call （ツール呼び出しの状態） */
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  /** Transient phase recognized by clients that support tool preparation. （ツール準備表示に対応したクライアントが認識する一時的なフェーズ。tool-call-preparation-tracker.ts が 'preparing' を付ける） */
  phase?: 'preparing';
  /** Optional subagent metadata （任意のサブエージェントメタデータ） */
  subagentMeta?: SubagentMeta;
  /** Server-side timestamp (ISO string or ms) for message ordering （メッセージの並び順を決めるためのサーバー側タイムスタンプ。ISO 文字列またはミリ秒） */
  timestamp?: string | number;
  // 【補足】ツール実行の開始時刻（エポックミリ秒）【推測】。
  startedAt?: number;
}

/**
 * Parameters for emitting a tool call result event.
 *
 * 日本語
 * ツール呼び出し結果イベントを送出するためのパラメータ（ToolCallEmitter の結果送出の入力）。
 */
export interface ToolCallResultParams {
  /** Name of the tool that was called （呼び出されたツールの名前） */
  toolName: string;
  /** Unique identifier for this tool call （このツール呼び出しの一意な識別子） */
  callId: string;
  /** Whether the tool execution succeeded （ツール実行が成功したか） */
  success: boolean;
  /** The response parts from tool execution (maps to content in update event) （ツール実行の応答パーツ。更新イベントの content に対応する） */
  message: Part[];
  /** Display result from tool execution (maps to rawOutput in update event) （ツール実行の表示用結果。更新イベントの rawOutput に対応する） */
  resultDisplay?: unknown;
  /** Error if tool execution failed （ツール実行が失敗した場合のエラー） */
  error?: Error;
  /** Structured artifacts produced by the tool result. （ツール結果が生成した構造化アーティファクト） */
  artifacts?: ToolArtifact[];
  // 【補足】persistedOutputFiles: ディスクに永続化されたツール出力ファイルのパス一覧。boundaryArtifact が
  // 渡されない場合、tool-call-emitter.ts がこれと artifacts から境界アーティファクトを組み立てる。
  persistedOutputFiles?: string[];
  boundaryArtifact?: ToolResultBoundaryArtifact;
  /** Original args (fallback for TodoWriteTool todos extraction) （元の引数。TodoWriteTool の todo 抽出時のフォールバックとして使う） */
  args?: Record<string, unknown>;
  /** Optional subagent metadata （任意のサブエージェントメタデータ） */
  subagentMeta?: SubagentMeta;
  /** Server-side timestamp (ISO string or ms) for message ordering （メッセージの並び順を決めるためのサーバー側タイムスタンプ。ISO 文字列またはミリ秒） */
  timestamp?: string | number;
  // 【補足】開始時刻と所要時間（ミリ秒）。クライアントでの実行時間表示に使われる【推測】。
  startedAt?: number;
  durationMs?: number;
}

/**
 * Todo item structure for plan updates.
 *
 * 日本語
 * プラン更新に含める todo 項目の構造。blockedBy は先行して完了が必要な todo の ID 一覧。
 */
export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  blockedBy?: string[];
}

// 【補足】PlanEmitter.emitPlan() に渡す todo プランのスナップショット。
// planId でプランを識別し、sessionWorkflow が true なら更新の extra に qwenSessionWorkflow: true を付けて送る
// （セッションワークフロー由来のプランであることをクライアントに伝える）。
export interface TodoPlanSnapshot {
  planId?: string;
  sessionWorkflow?: boolean;
  todos: TodoItem[];
}

/**
 * Resolved tool metadata from the registry.
 *
 * 日本語
 * ツールレジストリから解決したツールのメタデータ（表示タイトル・関連ファイル位置・ACP のツール種別）。
 */
export interface ResolvedToolMetadata {
  title: string;
  locations: ToolCallLocation[];
  kind: ToolKind;
}
