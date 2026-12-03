/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SystemPrompt } from '../prompts/types.js';
import type { FileStateCache } from '../utils/fileStateCache.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import type { Config } from './config.js';
import type { Message } from '../protocol/transcript/message.js';
import type { PermissionContext } from '../permissions/manager/types.js';
import type { SessionPermissionManager } from '../permissions/manager/session-permission-manager.js';
import type { ToolCallSnapshotStore } from '../tool-executor/tool-call-snapshot.js';
import type { TaskRegistry } from '../tasks/task-registry.js';
import type { InternalExecutionOwner } from '../tools/tool-types.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import type { PromptBuildResult } from '../prompts/types.js';

// 【補足】このファイルの役割: エージェントループ（モデル呼び出し → ツール実行 → 再度モデル呼び出し…を繰り返す処理）
// 1 回分の実行コンテキスト AgentLoopContext の型を定義する。メインセッション・サブエージェント・フォーク・
// フック用エージェント・バックグラウンドサービスなどが、それぞれ自分用のコンテキストを組み立てて
// ツール実行器や権限チェックに渡す。設定（Config）・ツールレジストリ・会話履歴へのアクセサ・権限マネージャー
// などを 1 つにまとめた「実行時のスコープ」で、グローバルな Config とは異なり実行単位ごとに作られる。
// 主な生成元: packages/harness/core/src/agents/agent-context-factory.ts、agents/agent-setup.ts、
// hooks/hookAgentLoopContext.ts、services/autoMemoryExtractionService.ts、services/autoDream/autoDreamService.ts。

// 【補足】会話履歴を提供する側（チャットセッション等）が満たすべき最小のインターフェース。
export interface ConversationMessageAccessorSource {
  getConversationMessages(): readonly Message[];
  stripThoughtsFromConversationHistory(): void;
}

/**
 * AgentLoopContext represents the execution-scoped view of the world for a single
 * agent turn or sub-agent loop.
 *
 * 日本語
 * AgentLoopContext は、1 回のエージェントターン、またはサブエージェントのループ 1 つに対する、
 * 実行スコープ単位の「世界の見え方」を表す。
 * 【補足】ほとんどのプロパティは readonly（再代入不可）。readonly でない doomLoopGuard と planModeActive は
 * 実行中に書き換えられる状態。`import('...').X` は型の位置で使うインライン import（import 文を書かずに型を参照する構文）。
 */
export interface AgentLoopContext {
  /** File baselines owned by this session/agent, never shared across sessions. （このセッション/エージェントが所有するファイルのベースライン。セッション間で共有されることはない） */
  // 【補足】Read で読んだファイル内容の記録。Edit ツールが「読んだ後に変更されていないか」を確認する基準になる。
  readonly fileReadState?: FileStateCache;
  /** Current subagent ID. Undefined for the main session. （現在のサブエージェント ID。メインセッションでは undefined） */
  readonly agentId?: string;
  /** Tool call that launched this agent, used to associate child tool events with it. （このエージェントを起動したツール呼び出しの ID。子のツールイベントを紐付けるのに使う） */
  readonly parentToolUseId?: string;

  /**
   * Doom-loop streak for this agent. Created lazily by the tool executor so the
   * streak follows the agent's lifetime instead of one model response.
   *
   * 日本語
   * このエージェントの「無限ループ（doom loop＝同じツール呼び出しを延々と繰り返す状態）」の連続回数を追跡するもの。
   * ツール実行器が必要になった時点で遅延生成するので、連続回数は 1 回のモデル応答ではなく
   * エージェントの生存期間にわたって引き継がれる。
   */
  doomLoopGuard?: import('../core/doom-loop-guard.js').DoomLoopGuard;

  /** Current subagent nesting depth. The main session is depth 0. （現在のサブエージェントの入れ子の深さ。メインセッションは 0） */
  readonly agentDepth?: number;

  /** Subagent type label used by tool gate reports. （ツールゲートのレポートで使われるサブエージェント種別のラベル） */
  readonly agentType?: string;

  /** UI observer for terminal tool calls; invoked by the owning executor. （終了したツール呼び出しを UI に通知するオブザーバー。所有する実行器が呼び出す） */
  readonly onCompletedToolCall?: (
    call: import('../tool-executor/types.js').CompletedToolCall,
  ) => void;

  /** The global runtime configuration. （グローバルなランタイム設定） */
  readonly config: Config;

  /** The unique ID for the current user turn or agent thought loop. （現在のユーザーターン、またはエージェントの思考ループの一意な ID） */
  readonly promptId: string;

  /** The unique ID for the parent session if this is a subagent. （サブエージェントの場合、親セッションの一意な ID） */
  readonly parentSessionId?: string;

  /** The registry of tools available to the agent in this context. （このコンテキストのエージェントが使えるツールのレジストリ） */
  readonly toolRegistry: ToolRegistry;

  /** Tool-call lifecycle snapshots for UI and remote observers. （UI やリモートの監視者向けの、ツール呼び出しのライフサイクルのスナップショット） */
  readonly toolCallSnapshots: ToolCallSnapshotStore;

  /** Returns the current conversation history for this execution context. （この実行コンテキストの現在の会話履歴を返す） */
  readonly getConversationMessages: () => readonly Message[];

  /**
   * Removes provider-specific "thought" entries from the current history.
   *
   * 日本語
   * 現在の履歴から、プロバイダー固有の「思考（thought）」エントリを取り除く。
   */
  readonly stripThoughtsFromConversationHistory: () => void;

  // ── Permission (optional — activated by CLI initialization) ──
  // ── 権限（任意。CLI の初期化で有効化される） ──

  /**
   * The permission object for this execution context: mode, rules, trusted
   * directories, the tool check table and the ask handler all live behind it,
   * and `checkPermission` is the only gate a tool call passes through.
   *
   * Shared by reference rather than copied, so a mode switch or a rule written
   * from a prompt is immediately visible to every holder — including subagents
   * that inherit this context. An entry point that needs to differ for its own
   * calls (a fork that must not prompt, a hook agent pinned to DontAsk) passes
   * a per-call override to `checkPermission` instead of constructing a second
   * object.
   *
   * Absent in contexts assembled without a host (some tests, some internal
   * bridges); the pre-execution gate refuses tool calls when it is missing,
   * because nothing else can judge them.
   *
   * 日本語
   * この実行コンテキストの権限オブジェクト。モード、ルール、信頼済みディレクトリ、ツールのチェック表、
   * 確認（ask）ハンドラーはすべてこの背後にあり、`checkPermission` がツール呼び出しが通る唯一の関門になる。
   *
   * コピーではなく参照で共有されるので、モード切り替えやプロンプトから書き込まれたルールは、
   * このコンテキストを継承するサブエージェントを含むすべての保持者に即座に反映される。
   * 自分の呼び出しだけ挙動を変える必要があるエントリーポイント（確認を出してはいけないフォークや、
   * DontAsk に固定されたフック用エージェント）は、2 つ目のオブジェクトを作るのではなく、
   * `checkPermission` に呼び出しごとの上書き（override）を渡す。
   *
   * ホスト無しで組み立てられたコンテキスト（一部のテストや内部ブリッジ）では存在しない。
   * その場合、他に判断できるものが無いので、実行前ゲートはツール呼び出しを拒否する。
   */
  readonly permission?: SessionPermissionManager;

  /**
   * How this context's calls diverge from the shared object, asked for once per
   * tool call rather than stored.
   *
   * It is a supplier because the divergence is usually relative to the live
   * parent state: a subagent's declared mode only takes effect while the parent
   * sits in Default, so a value pinned at construction time would be wrong the
   * moment the user switched modes. Forks that diverge unconditionally simply
   * return a constant.
   *
   * This is per-context data, not a second copy of the configuration, so it does
   * not bring back the drift the field collapse removed — there is still exactly
   * one place the mode and the rules live.
   *
   * 日本語
   * このコンテキストの呼び出しが共有オブジェクトからどう異なるか。値として保持せず、ツール呼び出しごとに 1 回問い合わせる。
   *
   * 関数（supplier＝Java の Supplier<T> に相当）になっているのは、差分が通常は親の「現在の」状態に対する
   * 相対的なものだから。サブエージェントが宣言したモードは親が Default モードの間だけ有効なので、
   * 生成時に固定した値は、ユーザーがモードを切り替えた瞬間に誤りになる。
   * 無条件に異なるフォークは単に定数を返す。
   *
   * これはコンテキストごとのデータであって設定の 2 つ目のコピーではないので、フィールド統合で解消した
   * 不整合（drift）を再び持ち込むことはない。モードとルールが存在する場所は依然として 1 か所だけである。
   */
  readonly permissionContext?: () => PermissionContext | undefined;

  /**
   * Whether this context is inside a plan session of its own.
   *
   * A plan-mode subagent must not touch the global plan state, or exiting the
   * subagent's plan would end the parent's too, so its flag lives here. Mutable
   * because ExitPlanMode clears it.
   *
   * This used to ride on the permission configuration, which was the wrong home:
   * plan state is execution state, not a rule or a mode, and keeping it there
   * meant two places had to be kept in step.
   *
   * 日本語
   * このコンテキストが独自のプランセッション（plan モード）の中にいるかどうか。
   *
   * plan モードのサブエージェントはグローバルなプラン状態に触れてはならない。触れるとサブエージェントの
   * プランを終了したときに親のプランも終わってしまうため、そのフラグはここに置く。
   * ExitPlanMode がこれをクリアするので変更可能（readonly ではない）。
   *
   * 以前は権限設定に載せていたが、それは置き場所として誤りだった。プランの状態は実行状態であって
   * ルールやモードではなく、そこに置くと 2 か所を同期させ続ける必要があったため。
   */
  planModeActive?: boolean;

  /**
   * Returns the parent's system prompt blocks.
   * Required for fork subagent prompt-cache sharing (byte-identical prefix).
   * Populated by QueryEngine; may be undefined in contexts without a live session.
   *
   * 日本語
   * 親のシステムプロンプトのブロックを返す。
   * フォーク型サブエージェントがプロンプトキャッシュを共有する（バイト単位で同一のプレフィックスにする）ために必要。
   * QueryEngine が設定する。稼働中のセッションが無いコンテキストでは undefined の場合がある。
   */
  readonly getSystemPrompt?: () => SystemPrompt | undefined;

  /** Returns the last successfully rendered main-agent prompt result. （最後に正常に描画されたメインエージェントのプロンプト構築結果を返す） */
  readonly getPromptBuildResult?: () => PromptBuildResult | undefined;

  /** Exact schemas from this caller's request snapshot; absent before its first request. （この呼び出し元のリクエストスナップショットにあるツールスキーマそのもの。最初のリクエスト前は存在しない） */
  readonly getParentToolSchemas?: () =>
    | CacheSafeQuerySnapshot['toolSchemas']
    | undefined;

  /**
   * Returns the last parent model request snapshot that is safe for prompt-cache
   * sharing. Used by forked agents and manual compaction to preserve the exact
   * resolved model and inline direct-connection credentials.
   *
   * 日本語
   * プロンプトキャッシュの共有に使っても安全な、最後の親モデルリクエストのスナップショットを返す。
   * フォークしたエージェントや手動圧縮が、解決済みのモデルと、直接接続用にインラインで埋め込まれた
   * 認証情報を正確に引き継ぐために使う。
   */
  readonly getCacheSafeQuerySnapshot?: () => CacheSafeQuerySnapshot | null;

  // ── Unified Task System (optional — activated by CLI initialization) ──
  // ── 統合タスクシステム（任意。CLI の初期化で有効化される） ──

  /** Registry for tracking all background tasks (shell + agent). （すべてのバックグラウンドタスク（シェル＋エージェント）を追跡するレジストリ） */
  readonly taskRegistry?: TaskRegistry;

  /** Internal owner metadata for tool executions spawned by this loop. （このループが起動したツール実行に付ける、内部的な所有者メタデータ） */
  readonly internalExecutionOwner?: InternalExecutionOwner;
}

// 【補足】ConversationMessageAccessorSource から、AgentLoopContext の getConversationMessages /
// stripThoughtsFromConversationHistory に設定するアロー関数のペアを作る。
// メソッドをそのまま渡すと this が外れる（JS ではメソッドを変数に取り出すと this の束縛が失われる）ため、
// source.xxx() を呼ぶクロージャに包んでいる。戻り値の型は推論に任せている。
// 利用例: packages/harness/core/src/services/autoMemoryExtractionService.ts（{ ...createConversationMessageAccessors(...) } で展開）。
export function createConversationMessageAccessors(
  source: ConversationMessageAccessorSource,
) {
  return {
    getConversationMessages: () => source.getConversationMessages(),
    stripThoughtsFromConversationHistory: () =>
      source.stripThoughtsFromConversationHistory(),
  };
}
