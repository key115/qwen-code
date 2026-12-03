/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useState,
  useMemo,
  useEffect,
} from 'react';

import type {
  SessionStats,
  ModelStats,
  RoleStats,
  ToolCallStats,
} from '@qwen-code/core';
import { sessionStatsService, sessionId } from '@qwen-code/core';

// 【補足】このファイルの役割: セッションの利用統計（API 呼び出し回数・レイテンシ・トークン数・ツール呼び出しの成否・
// 変更行数など）を UI に配る Context。統計の集計自体は core パッケージの sessionStatsService が行い、
// ここではその 'update' / 'clear' イベントを購読して React の state に写すだけ。
// Provider は interactiveCli.tsx で `<SessionStatsProvider>` として配置され、
// components/StatsDisplay.tsx（/stats コマンドの表示）などが useSessionStats() で読む。
// 中盤の are*Equal 関数群は「中身が同じなら state を更新しない」ための比較処理で、不要な再描画を防ぐ。

// 【補足】ツール実行の確認ダイアログでユーザーが下した判断の種類（承認 / 拒否 / 修正して実行 / 自動承認）。
// 値が文字列の enum（string enum）なので、統計オブジェクトのキーとしてそのまま使える。

export enum ToolCallDecision {
  ACCEPT = 'accept',
  REJECT = 'reject',
  MODIFY = 'modify',
  AUTO_ACCEPT = 'auto_accept',
}

// 【補足】モデル単位の統計（API 呼び出しとトークン内訳）が値として等しいかを比べる。
// tokens の内訳: prompt はプロンプト、candidates は生成、cached はキャッシュヒット、thoughts は思考、tool はツール関連のトークン数【推測】。
function areModelStatsEqual(a: ModelStats, b: ModelStats): boolean {
  if (
    a.api.totalRequests !== b.api.totalRequests ||
    a.api.totalErrors !== b.api.totalErrors ||
    a.api.totalLatencyMs !== b.api.totalLatencyMs
  ) {
    return false;
  }
  if (
    a.tokens.input !== b.tokens.input ||
    a.tokens.prompt !== b.tokens.prompt ||
    a.tokens.candidates !== b.tokens.candidates ||
    a.tokens.total !== b.tokens.total ||
    a.tokens.cached !== b.tokens.cached ||
    a.tokens.thoughts !== b.tokens.thoughts ||
    a.tokens.tool !== b.tokens.tool
  ) {
    return false;
  }
  return true;
}

function areToolCallStatsEqual(a: ToolCallStats, b: ToolCallStats): boolean {
  if (
    a.count !== b.count ||
    a.success !== b.success ||
    a.fail !== b.fail ||
    a.durationMs !== b.durationMs
  ) {
    return false;
  }
  if (
    a.decisions[ToolCallDecision.ACCEPT] !==
      b.decisions[ToolCallDecision.ACCEPT] ||
    a.decisions[ToolCallDecision.REJECT] !==
      b.decisions[ToolCallDecision.REJECT] ||
    a.decisions[ToolCallDecision.MODIFY] !==
      b.decisions[ToolCallDecision.MODIFY] ||
    a.decisions[ToolCallDecision.AUTO_ACCEPT] !==
      b.decisions[ToolCallDecision.AUTO_ACCEPT]
  ) {
    return false;
  }
  return true;
}

// 【補足】セッション統計全体の深い比較（deep equality）。同一参照なら即 true。
// ファイル → ツール合計 → ツールの判断 → ツール名別 → モデル別、の順に比べ、違いが見つかった時点で false を返す。
// キー数を先に比べてから片側のキーで回すことで、「片方にだけ存在するキー」も検出できる。
function areStatsEqual(a: SessionStats, b: SessionStats): boolean {
  if (a === b) return true;
  if (!a || !b) return false;

  // Compare files
  // ファイルの情報を比較する。
  if (
    a.files.totalLinesAdded !== b.files.totalLinesAdded ||
    a.files.totalLinesRemoved !== b.files.totalLinesRemoved
  ) {
    return false;
  }

  // Compare tools
  // ツールの情報を比較する。
  const toolsA = a.tools;
  const toolsB = b.tools;
  if (
    toolsA.totalCalls !== toolsB.totalCalls ||
    toolsA.totalSuccess !== toolsB.totalSuccess ||
    toolsA.totalFail !== toolsB.totalFail ||
    toolsA.totalDurationMs !== toolsB.totalDurationMs
  ) {
    return false;
  }

  // Compare tool decisions
  // ツールの判断結果を比較する。
  if (
    toolsA.totalDecisions[ToolCallDecision.ACCEPT] !==
      toolsB.totalDecisions[ToolCallDecision.ACCEPT] ||
    toolsA.totalDecisions[ToolCallDecision.REJECT] !==
      toolsB.totalDecisions[ToolCallDecision.REJECT] ||
    toolsA.totalDecisions[ToolCallDecision.MODIFY] !==
      toolsB.totalDecisions[ToolCallDecision.MODIFY] ||
    toolsA.totalDecisions[ToolCallDecision.AUTO_ACCEPT] !==
      toolsB.totalDecisions[ToolCallDecision.AUTO_ACCEPT]
  ) {
    return false;
  }

  // Compare tools.byName
  // tools.byName を比較する。
  const toolsByNameAKeys = Object.keys(toolsA.byName);
  const toolsByNameBKeys = Object.keys(toolsB.byName);
  if (toolsByNameAKeys.length !== toolsByNameBKeys.length) return false;

  for (const key of toolsByNameAKeys) {
    const toolA = toolsA.byName[key];
    const toolB = toolsB.byName[key];
    if (!toolB || !areToolCallStatsEqual(toolA, toolB)) {
      return false;
    }
  }

  // Compare models
  // モデルの情報を比較する。
  const modelsAKeys = Object.keys(a.models);
  const modelsBKeys = Object.keys(b.models);
  if (modelsAKeys.length !== modelsBKeys.length) return false;

  for (const key of modelsAKeys) {
    if (!b.models[key] || !areModelStatsEqual(a.models[key], b.models[key])) {
      return false;
    }
  }

  return true;
}

export type { SessionStats, ModelStats, RoleStats };

// 【補足】Context が保持する状態。lastPromptTokenCount は直近のプロンプトのトークン数
// （コンテキストウィンドウの使用量表示に使われる【推測】）、promptCount はこのセッションで送ったプロンプトの回数。

export interface SessionStatsState {
  sessionId: string;
  sessionStartTime: Date;
  stats: SessionStats;
  lastPromptTokenCount: number;
  promptCount: number;
}

// 【補足】統計から派生させた表示用の値（API 時間の割合、キャッシュ効率、ツール成功率、承認率など）の型。
// 計算処理はこのファイルには無く、表示側のユーティリティで行われる【推測】。
export interface ComputedSessionStats {
  totalApiTime: number;
  totalToolTime: number;
  agentActiveTime: number;
  apiTimePercent: number;
  toolTimePercent: number;
  cacheEfficiency: number;
  totalDecisions: number;
  successRate: number;
  agreementRate: number;
  totalCachedTokens: number;
  totalInputTokens: number;
  totalPromptTokens: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
}

// Defines the final "value" of our context, including the state
// and the functions to update it.
// 状態とそれを更新する関数を含め、コンテキストが最終的に提供する値を定義する。
interface SessionStatsContextValue {
  stats: SessionStatsState;
  startNewPrompt: () => void;
  getPromptCount: () => number;
}

// --- Context Definition ---
// コンテキストの定義。

const SessionStatsContext = createContext<SessionStatsContextValue | undefined>(
  undefined,
);

// --- Provider Component ---
// プロバイダーのコンポーネント。

export const SessionStatsProvider: React.FC<{
  children: React.ReactNode;
  getSessionId?: () => string;
}> = ({ children, getSessionId }) => {
  // 【補足】セッション ID の決め方: getSessionId が渡されていればその結果、無ければ core のグローバルな sessionId。
  const resolveSessionId = useCallback(
    () => getSessionId?.() ?? sessionId,
    [getSessionId],
  );
  const initialSessionId = resolveSessionId();
  const [stats, setStats] = useState<SessionStatsState>({
    sessionId: initialSessionId,
    sessionStartTime: new Date(),
    stats: sessionStatsService.getStats(),
    lastPromptTokenCount: 0,
    promptCount: 0,
  });

  // 【補足】sessionStatsService（Node の EventEmitter 風オブジェクト）のイベントを購読する。
  // - 'update': 統計が更新された。中身が変わっていなければ prevState をそのまま返し、再描画させない。
  // - 'clear': 新しいセッションの開始（/clear など）。ID・開始時刻・プロンプト回数をリセットする。
  // 購読直後に handleUpdate を 1 回手動で呼ぶのは、初期 state を作ってから購読を始めるまでの間に
  // 発生した更新を取りこぼさないため。クリーンアップで購読を解除する。
  useEffect(() => {
    const handleUpdate = ({
      stats,
      lastPromptTokenCount,
    }: {
      stats: SessionStats;
      lastPromptTokenCount: number;
    }) => {
      setStats((prevState) => {
        if (
          prevState.lastPromptTokenCount === lastPromptTokenCount &&
          areStatsEqual(prevState.stats, stats)
        ) {
          return prevState;
        }
        return {
          ...prevState,
          stats,
          lastPromptTokenCount,
        };
      });
    };

    const handleClear = (newSessionId?: string) => {
      setStats((prevState) => ({
        ...prevState,
        sessionId: newSessionId || resolveSessionId(),
        sessionStartTime: new Date(),
        promptCount: 0,
      }));
    };

    sessionStatsService.on('update', handleUpdate);
    sessionStatsService.on('clear', handleClear);
    handleUpdate({
      stats: sessionStatsService.getStats(),
      lastPromptTokenCount: sessionStatsService.getLastPromptTokenCount(),
    });

    return () => {
      sessionStatsService.off('update', handleUpdate);
      sessionStatsService.off('clear', handleClear);
    };
  }, [resolveSessionId]);

  // 【補足】ユーザーがプロンプトを送信するたびに呼ばれ、promptCount を 1 増やす【推測】。
  const startNewPrompt = useCallback(() => {
    setStats((prevState) => ({
      ...prevState,
      promptCount: prevState.promptCount + 1,
    }));
  }, []);

  const getPromptCount = useCallback(
    () => stats.promptCount,
    [stats.promptCount],
  );

  const value = useMemo(
    () => ({
      stats,
      startNewPrompt,
      getPromptCount,
    }),
    [stats, startNewPrompt, getPromptCount],
  );

  return (
    <SessionStatsContext.Provider value={value}>
      {children}
    </SessionStatsContext.Provider>
  );
};

// --- Consumer Hook ---
// コンテキストを利用するフック。

export const useSessionStats = () => {
  const context = useContext(SessionStatsContext);
  if (context === undefined) {
    throw new Error(
      'useSessionStats must be used within a SessionStatsProvider',
    );
  }
  return context;
};
