/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { runLogger } from '../utils/runLogger.js';
import type { Message } from '../protocol/transcript/message.js';
import type { SessionCreditsSnapshot } from './session-state-usage.js';

// 【補足】このファイルの役割: 対話セッション中の統計（モデル別のリクエスト数・トークン数・レイテンシ、
// ツール呼び出しの成否・承認内訳、追加/削除行数、クレジット）をメモリ上で集計し、UI に通知する。
// - シングルトン sessionStatsService（ファイル末尾）として共有される。EventEmitter を継承しており、
//   'update' / 'clear' イベントで購読者（packages/harness/cli/src/ui/contexts/SessionContext.tsx、
//   packages/harness/cli/src/ui/components/StatusLineDefault.tsx など）に変化を伝える。
// - 書き込み元: ツール完了時は packages/harness/core/src/tool-executor/streaming/streaming-tool-executor.ts、
//   クレジットは ./session-state-usage.ts、セッション再開時は
//   packages/harness/cli/src/ui/hooks/useSessionResume.ts が hydrateFromMessages() で再構築する。
// - 集計は表示専用（/stats 画面など）で、課金や永続化の正本ではない。

/**
 * How a tool call was resolved by the user. Kept for the session-stats views.
 *
 * 日本語
 * ツール呼び出しをユーザーがどう処理したか（承認・拒否・修正・自動承認）。セッション統計の表示用に残している。
 * 【補足】TypeScript の文字列 enum。Java の enum と違い、各メンバーは指定した文字列値そのものになる。
 */
export enum ToolCallDecision {
  ACCEPT = 'accept',
  REJECT = 'reject',
  MODIFY = 'modify',
  AUTO_ACCEPT = 'auto_accept',
}

/** Who issued an LLM request; only used to bucket local session stats. （LLM リクエストの発行元。ローカルのセッション統計を分類するためだけに使う） */
// 【補足】MAIN = メインエージェント、SUBAGENT = サブエージェント、UTILITY_* = 圧縮・要約・ループ検出など
// 補助目的の内部呼び出し。
export enum LlmRole {
  MAIN = 'main',
  SUBAGENT = 'subagent',
  UTILITY_TOOL = 'utility_tool',
  UTILITY_COMPRESSOR = 'utility_compressor',
  UTILITY_SUMMARIZER = 'utility_summarizer',
  UTILITY_ROUTER = 'utility_router',
  UTILITY_LOOP_DETECTOR = 'utility_loop_detector',
  UTILITY_EDIT_CORRECTOR = 'utility_edit_corrector',
  UTILITY_AUTOCOMPLETE = 'utility_autocomplete',
  UTILITY_FAST_ACK_HELPER = 'utility_fast_ack_helper',
}

// 【補足】リクエストの終了状態（文字列リテラルのユニオン型。Java なら enum で表すところ）。
export type ModelRequestStatus = 'success' | 'error' | 'abort';

export interface ModelRequestTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thinkingTokens?: number;
  totalTokens?: number;
  credits?: number;
  originalCredits?: number;
  billable?: boolean;
}

// 【補足】1 回のモデルリクエストの結果（recordModelRequest() に渡す）。
export interface UiModelRequestResult {
  model: string;
  durationMs: number;
  status: ModelRequestStatus;
  usage?: ModelRequestTokenUsage;
}

export interface ToolCallStats {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  decisions: {
    [ToolCallDecision.ACCEPT]: number;
    [ToolCallDecision.REJECT]: number;
    [ToolCallDecision.MODIFY]: number;
    [ToolCallDecision.AUTO_ACCEPT]: number;
  };
}

// 【補足】トークン集計のフィールドは Gemini 系の命名を引き継いでいる【推測】:
// prompt = 入力トークン、candidates = 出力トークン、cached = キャッシュ読み込み分、thoughts = 思考（thinking）トークン、
// input = prompt から cached を引いた「実際に新規に処理された入力」。
export interface RoleStats {
  totalRequests: number;
  totalErrors: number;
  totalLatencyMs: number;
  tokens: {
    input: number;
    prompt: number;
    candidates: number;
    total: number;
    cached: number;
    thoughts: number;
    tool: number;
  };
}

export interface ModelStats {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
  };
  tokens: {
    input: number;
    prompt: number;
    candidates: number;
    total: number;
    cached: number;
    thoughts: number;
    tool: number;
  };
  roles: Partial<Record<LlmRole, RoleStats>>;
}

// 【補足】セッション全体の統計。models はモデル名ごと、tools はツール全体＋ツール名ごと、files は行数の増減。
export interface SessionStats {
  models: Record<string, ModelStats>;
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    totalDecisions: {
      [ToolCallDecision.ACCEPT]: number;
      [ToolCallDecision.REJECT]: number;
      [ToolCallDecision.MODIFY]: number;
      [ToolCallDecision.AUTO_ACCEPT]: number;
    };
    byName: Record<string, ToolCallStats>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
}

const createInitialModelStats = (): ModelStats => ({
  api: {
    totalRequests: 0,
    totalErrors: 0,
    totalLatencyMs: 0,
  },
  tokens: {
    input: 0,
    prompt: 0,
    candidates: 0,
    total: 0,
    cached: 0,
    thoughts: 0,
    tool: 0,
  },
  roles: {},
});

const createInitialStats = (): SessionStats => ({
  models: {},
  tools: {
    totalCalls: 0,
    totalSuccess: 0,
    totalFail: 0,
    totalDurationMs: 0,
    totalDecisions: {
      [ToolCallDecision.ACCEPT]: 0,
      [ToolCallDecision.REJECT]: 0,
      [ToolCallDecision.MODIFY]: 0,
      [ToolCallDecision.AUTO_ACCEPT]: 0,
    },
    byName: {},
  },
  files: {
    totalLinesAdded: 0,
    totalLinesRemoved: 0,
  },
});

// 【補足】`#stats` のような # 付きフィールドは JavaScript のネイティブ private フィールド（実行時にも
// 外部から見えない）。TypeScript の private キーワード（コンパイル時のみのチェック）より厳格。
export class SessionStatsService extends EventEmitter {
  #stats: SessionStats = createInitialStats();
  #lastPromptTokenCount = 0;
  #sessionCreditsSessionId: string | undefined;
  #sessionCredits: SessionCreditsSnapshot = {
    observed: false,
    totalCredits: 0,
    byModel: {},
  };

  // 【補足】'update' イベントを発火する。emit() を使わず rawListeners を 1 つずつ try/catch で呼ぶのは、
  // UI 側のリスナーが例外を投げても、統計を記録した側（エージェントループ）にエラーが伝播しないようにするため。
  private emitUpdate(): void {
    const update = {
      stats: this.#stats,
      lastPromptTokenCount: this.#lastPromptTokenCount,
      sessionCreditsSessionId: this.#sessionCreditsSessionId,
      sessionCredits: this.getSessionCreditsSnapshot(),
    };
    for (const listener of this.rawListeners('update')) {
      try {
        listener.call(this, update);
      } catch (error) {
        this.logUpdateListenerFailure(error);
      }
    }
  }

  private logUpdateListenerFailure(error: unknown): void {
    try {
      runLogger.warn('[session-stats] Update listener failed', error);
    } catch {
      // UI observers and diagnostic logging must not affect the agent loop.
      // UI の監視者や診断ログ出力がエージェントループに影響してはならない（ログ出力の失敗も握りつぶす）。
    }
  }

  /**
   * Records terminal model-request stats for the interactive session UI.
   * Reported separately by the model-request caller.
   * Aborted requests contribute their elapsed time, but not errors or tokens.
   *
   * 日本語
   * 対話セッション UI 向けに、完了したモデルリクエストの統計を記録する。
   * モデルリクエストの呼び出し側から別途報告される。
   * 中断（abort）されたリクエストは経過時間には加算するが、エラー数やトークン数には加算しない。
   *
   * 【補足】totalTokens が無ければ 入力+出力+思考 の和で代用する。input は prompt-cached を毎回再計算する。
   */
  recordModelRequest(result: UiModelRequestResult): void {
    const modelStats = this.getOrCreateModelStats(result.model);
    modelStats.api.totalRequests++;
    modelStats.api.totalLatencyMs += result.durationMs;

    if (result.status === 'error') {
      modelStats.api.totalErrors++;
    } else if (result.status === 'success' && result.usage) {
      const inputTokens = result.usage.inputTokens ?? 0;
      const outputTokens = result.usage.outputTokens ?? 0;
      const cachedTokens = result.usage.cacheReadTokens ?? 0;
      const thinkingTokens = result.usage.thinkingTokens ?? 0;

      modelStats.tokens.prompt += inputTokens;
      modelStats.tokens.candidates += outputTokens;
      modelStats.tokens.total +=
        result.usage.totalTokens ?? inputTokens + outputTokens + thinkingTokens;
      modelStats.tokens.cached += cachedTokens;
      modelStats.tokens.thoughts += thinkingTokens;
      modelStats.tokens.input = Math.max(
        0,
        modelStats.tokens.prompt - modelStats.tokens.cached,
      );
    }

    this.emitUpdate();
  }

  /**
   * Records a finished tool call for the interactive session UI.
   *
   * Fed by the streaming executor's terminal-call observer so tool counts,
   * durations, decisions and code deltas stay live within a session. Resumed
   * sessions rebuild the same fields from transcript messages instead.
   *
   * 日本語
   * 対話セッション UI 向けに、完了したツール呼び出しを記録する。
   *
   * ストリーミング実行器（streaming executor）の「呼び出し完了」オブザーバーから供給され、
   * セッション中はツール回数・所要時間・承認内訳・コードの増減が随時反映される。
   * 再開したセッションでは、代わりにトランスクリプトのメッセージから同じフィールドを再構築する。
   */
  recordToolCall(entry: {
    name: string;
    success: boolean;
    durationMs: number;
    decision?: ToolCallDecision;
    linesAdded?: number;
    linesRemoved?: number;
  }): void {
    const { tools, files } = this.#stats;
    tools.totalCalls++;
    tools.totalDurationMs += entry.durationMs;
    if (entry.success) {
      tools.totalSuccess++;
    } else {
      tools.totalFail++;
    }

    let toolStats = tools.byName[entry.name];
    if (!toolStats) {
      toolStats = {
        count: 0,
        success: 0,
        fail: 0,
        durationMs: 0,
        decisions: {
          [ToolCallDecision.ACCEPT]: 0,
          [ToolCallDecision.REJECT]: 0,
          [ToolCallDecision.MODIFY]: 0,
          [ToolCallDecision.AUTO_ACCEPT]: 0,
        },
      };
      tools.byName[entry.name] = toolStats;
    }

    toolStats.count++;
    toolStats.durationMs += entry.durationMs;
    if (entry.success) {
      toolStats.success++;
    } else {
      toolStats.fail++;
    }

    if (entry.decision) {
      tools.totalDecisions[entry.decision]++;
      toolStats.decisions[entry.decision]++;
    }

    // Live calls only: hydrateFromMessages() rebuilds counts from the
    // transcript on resume and clears first, so the two never overlap.
    // 実行中の呼び出しのみが対象: 再開時は hydrateFromMessages() が先にクリアしてから
    // トランスクリプトで数え直すので、二重に数えることはない。
    if (entry.linesAdded !== undefined) {
      files.totalLinesAdded += entry.linesAdded;
    }
    if (entry.linesRemoved !== undefined) {
      files.totalLinesRemoved += entry.linesRemoved;
    }

    this.emitUpdate();
  }

  // 【補足】内部オブジェクトをそのまま返す（コピーしない）。呼び出し側は読み取り専用として扱う前提。
  getStats(): SessionStats {
    return this.#stats;
  }

  getLastPromptTokenCount(): number {
    return this.#lastPromptTokenCount;
  }

  // 【補足】クレジット集計のコピーを返す。`true as const` はリテラル型 true として扱わせる指定
  // （historyIncomplete の型が `true` 限定のため、boolean に広がらないようにする）。
  getSessionCreditsSnapshot(): SessionCreditsSnapshot {
    return {
      observed: this.#sessionCredits.observed,
      ...(this.#sessionCredits.historyIncomplete
        ? { historyIncomplete: true as const }
        : {}),
      totalCredits: this.#sessionCredits.totalCredits,
      byModel: Object.fromEntries(
        Object.entries(this.#sessionCredits.byModel).map(([model, usage]) => [
          model,
          { credits: usage.credits },
        ]),
      ),
    };
  }

  getSessionCreditsSessionId(): string | undefined {
    return this.#sessionCreditsSessionId;
  }

  // 【補足】./session-state-usage.ts から呼ばれ、どのセッションのクレジットかと値を差し替えて通知する。
  setSessionCreditsSnapshot(
    sessionId: string,
    snapshot: SessionCreditsSnapshot,
  ): void {
    this.#sessionCreditsSessionId = sessionId;
    this.#sessionCredits = {
      observed: snapshot.observed,
      ...(snapshot.historyIncomplete
        ? { historyIncomplete: true as const }
        : {}),
      totalCredits: snapshot.totalCredits,
      byModel: Object.fromEntries(
        Object.entries(snapshot.byModel).map(([model, usage]) => [
          model,
          { credits: usage.credits },
        ]),
      ),
    };
    this.emitUpdate();
  }

  setLastPromptTokenCount(lastPromptTokenCount: number): void {
    this.#lastPromptTokenCount = lastPromptTokenCount;
    this.emitUpdate();
  }

  // 【補足】統計をリセットする（新規セッション開始・セッション切り替え時）。クレジットは別セッションへ
  // 切り替わる場合だけリセットし、同じセッションならそのまま残す（クレジットは別経路で管理されているため）。
  clear(newSessionId?: string): void {
    this.#stats = createInitialStats();
    this.#lastPromptTokenCount = 0;
    if (!newSessionId || this.#sessionCreditsSessionId !== newSessionId) {
      this.#sessionCreditsSessionId = newSessionId;
      this.#sessionCredits = {
        observed: false,
        totalCredits: 0,
        byModel: {},
      };
    }
    this.emit('clear', newSessionId);
    this.emitUpdate();
  }

  // 【補足】セッション再開時に、トランスクリプトのメッセージ列から統計を作り直す。
  // 1. assistant メッセージ: モデル別リクエスト数・トークン数を加算し、含まれる tool_use を
  //    「結果待ち」として id → ツール名で記録
  // 2. user メッセージ内の tool_result: 対応する tool_use のツール名を引き、成功/失敗を加算
  // 所要時間・承認内訳・行数の増減はトランスクリプトから復元できないので 0 のまま。
  hydrateFromMessages(sessionId: string, messages: readonly Message[]) {
    this.clear(sessionId);

    // Track the LAST assistant turn's tokens as the "current context window"
    // size, not the session-cumulative sum. Otherwise resume after several
    // turns (or after a /compact) would surface a much larger value than the
    // window actually holds, falsely tripping `atBlockingLimit`.
    //
    // 日本語
    // 「現在のコンテキストウィンドウ」のサイズとしては、セッション累計ではなく最後の assistant ターンの
    // トークン数を追跡する。そうしないと、何ターンも経た後（あるいは /compact 後）に再開した際、
    // ウィンドウが実際に保持している量よりずっと大きな値が出てしまい、誤って `atBlockingLimit`
    // （コンテキスト上限到達によるブロック）を発動させてしまう。
    let latestContextTokens = 0;
    const pendingToolNames = new Map<string, string>();

    for (const message of messages) {
      if (message.type === 'assistant') {
        const model = message.message.model || 'unknown';
        const modelStats = this.getOrCreateModelStats(model);
        const usage = message.message.usage;

        modelStats.api.totalRequests++;
        if (usage) {
          modelStats.tokens.prompt += usage.input_tokens;
          modelStats.tokens.candidates += usage.output_tokens;
          modelStats.tokens.total += usage.input_tokens + usage.output_tokens;
          modelStats.tokens.cached += usage.cache_read_input_tokens;
          modelStats.tokens.input = Math.max(
            0,
            modelStats.tokens.prompt - modelStats.tokens.cached,
          );
          latestContextTokens = usage.input_tokens;
        }

        for (const block of message.message.content) {
          if (block.type !== 'tool_use') {
            continue;
          }

          this.#stats.tools.totalCalls++;
          pendingToolNames.set(block.id, block.name);

          if (!this.#stats.tools.byName[block.name]) {
            this.#stats.tools.byName[block.name] = {
              count: 0,
              success: 0,
              fail: 0,
              durationMs: 0,
              decisions: {
                [ToolCallDecision.ACCEPT]: 0,
                [ToolCallDecision.REJECT]: 0,
                [ToolCallDecision.MODIFY]: 0,
                [ToolCallDecision.AUTO_ACCEPT]: 0,
              },
            };
          }

          this.#stats.tools.byName[block.name].count++;
        }
        continue;
      }

      if (message.type === 'user' && Array.isArray(message.message.content)) {
        for (const block of message.message.content) {
          if (block.type !== 'tool_result') {
            continue;
          }

          const toolName = pendingToolNames.get(block.tool_use_id) ?? 'unknown';
          const toolStats = this.#stats.tools.byName[toolName];
          if (!toolStats) {
            continue;
          }

          if (block.is_error) {
            this.#stats.tools.totalFail++;
            toolStats.fail++;
          } else {
            this.#stats.tools.totalSuccess++;
            toolStats.success++;
          }

          pendingToolNames.delete(block.tool_use_id);
        }
      }
    }

    this.#lastPromptTokenCount = latestContextTokens;

    this.emitUpdate();
  }

  // 【補足】モデル名ごとの統計を取得（無ければ作成）。通常の代入でなく Object.defineProperty を使うのは、
  // モデル名が '__proto__' のような特殊なキーだった場合にプロトタイプ汚染（prototype pollution）を
  // 起こさないため【推測】。Object.hasOwn も継承プロパティを無視して判定するため。
  private getOrCreateModelStats(modelName: string): ModelStats {
    if (!Object.hasOwn(this.#stats.models, modelName)) {
      Object.defineProperty(this.#stats.models, modelName, {
        value: createInitialModelStats(),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return this.#stats.models[modelName];
  }

}

// 【補足】プロセス全体で共有するシングルトンインスタンス。
export const sessionStatsService = new SessionStatsService();
