/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション単位の統計情報（API 呼び出し回数・トークン数・ツール呼び出し結果・
// 変更行数・スキル利用・生成速度など）を UI に配る Context（SessionStatsContext）。
// - データ源: core の uiTelemetryService（packages/core/src/telemetry/uiTelemetry.ts）。
//   これは EventEmitter で、計測値が変わるたびに 'update' イベントを発行する。Provider はそれを購読し、
//   React の state に写し取る（core の可変オブジェクトを UI に直接渡さないため複製する）。
// - Provider: ui/startInteractiveUI.tsx（opentui 版は ui/opentui/start-opentui-ui.tsx）がアプリ全体を包む。
// - 利用側: /stats の表示（StatsDisplay など）、ui/AppContainer.tsx（uiState.sessionStats として配る）、
//   hooks/use-llm-stream.ts（startNewPrompt / recordUserPrompt）、hooks/useResumeCommand.ts・
//   useBranchCommand.ts（AppContainer から引数で受け取った startNewSession / seedPromptCount を呼ぶ）。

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
  GenerationMetrics,
  SessionMetrics,
  ModelMetrics,
  ModelMetricsCore,
  ToolCallStats,
  SkillCallStats,
  SkillMetrics,
} from '@qwen-code/qwen-code-core';
import { uiTelemetryService } from '@qwen-code/qwen-code-core';

// 【補足】skills が未定義の古いメトリクスと比較するときに使う「ゼロ値」。
const EMPTY_SKILL_METRICS: SkillMetrics = {
  totalCalls: 0,
  totalSuccess: 0,
  totalFail: 0,
  byName: {},
};

// 【補足】ツール呼び出しに対するユーザーの判断種別（承認 / 拒否 / 修正して承認 / 自動承認）。
// TypeScript の enum は文字列値を持たせると実行時にもオブジェクトとして残る（Java の enum に近い）。
export enum ToolCallDecision {
  ACCEPT = 'accept',
  REJECT = 'reject',
  MODIFY = 'modify',
  AUTO_ACCEPT = 'auto_accept',
}

// 【補足】以下の are*Equal 関数群は、メトリクスの「値としての」深い比較（deep equality）を行う。
// uiTelemetryService の 'update' イベントは頻繁に飛ぶため、内容が変わっていなければ前回の state を
// そのまま返して React の再レンダリングを抑える目的で使われる（後述の handleUpdate を参照）。
function areModelMetricsCoreEqual(
  a: ModelMetricsCore,
  b: ModelMetricsCore,
): boolean {
  if (
    a.api.totalRequests !== b.api.totalRequests ||
    a.api.totalErrors !== b.api.totalErrors ||
    a.api.totalLatencyMs !== b.api.totalLatencyMs
  ) {
    return false;
  }
  if (
    a.tokens.prompt !== b.tokens.prompt ||
    a.tokens.candidates !== b.tokens.candidates ||
    a.tokens.total !== b.tokens.total ||
    a.tokens.cached !== b.tokens.cached ||
    a.tokens.thoughts !== b.tokens.thoughts
  ) {
    return false;
  }
  return true;
}

function areModelMetricsEqual(a: ModelMetrics, b: ModelMetrics): boolean {
  if (!areModelMetricsCoreEqual(a, b)) return false;

  const aKeys = Object.keys(a.bySource);
  const bKeys = Object.keys(b.bySource);
  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    const aSource = a.bySource[key];
    const bSource = b.bySource[key];
    if (!bSource || !areModelMetricsCoreEqual(aSource, bSource)) {
      return false;
    }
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

function areSkillCallStatsEqual(a: SkillCallStats, b: SkillCallStats): boolean {
  return a.count === b.count && a.success === b.success && a.fail === b.fail;
}

function areSkillMetricsEqual(a: SkillMetrics, b: SkillMetrics): boolean {
  if (
    a.totalCalls !== b.totalCalls ||
    a.totalSuccess !== b.totalSuccess ||
    a.totalFail !== b.totalFail
  ) {
    return false;
  }

  const aKeys = Object.keys(a.byName);
  const bKeys = Object.keys(b.byName);
  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    const skillA = a.byName[key];
    const skillB = b.byName[key];
    if (!skillB || !areSkillCallStatsEqual(skillA, skillB)) {
      return false;
    }
  }

  return true;
}

function areGenerationMetricsEqual(
  a: GenerationMetrics | undefined,
  b: GenerationMetrics | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.timedRequests !== b.timedRequests ||
    a.totalTtftMs !== b.totalTtftMs ||
    a.totalGenerationDurationMs !== b.totalGenerationDurationMs ||
    a.totalThroughputOutputTokens !== b.totalThroughputOutputTokens ||
    a.totalTimedGenerationDurationMs !== b.totalTimedGenerationDurationMs ||
    a.totalOutputSpeedTokens !== b.totalOutputSpeedTokens ||
    a.totalOutputSpeedDurationMs !== b.totalOutputSpeedDurationMs
  ) {
    return false;
  }

  if (a.last === b.last) return true;
  if (!a.last || !b.last) return false;
  return (
    a.last.model === b.last.model &&
    a.last.ttftMs === b.last.ttftMs &&
    a.last.generationDurationMs === b.last.generationDurationMs &&
    a.last.outputTokens === b.last.outputTokens
  );
}

// 【補足】SessionMetrics 全体の比較。生成速度 → ファイル変更行数 → ツール集計 → ツール判断 →
// ツール別集計 → スキル → 課金対象出力トークン → モデル別集計の順に、差異が見つかり次第 false を返す。
function areMetricsEqual(a: SessionMetrics, b: SessionMetrics): boolean {
  if (a === b) return true;
  if (!a || !b) return false;

  if (!areGenerationMetricsEqual(a.generation, b.generation)) {
    return false;
  }

  // Compare files
  // ファイル変更（追加・削除行数）を比較
  if (
    a.files.totalLinesAdded !== b.files.totalLinesAdded ||
    a.files.totalLinesRemoved !== b.files.totalLinesRemoved
  ) {
    return false;
  }

  // Compare tools
  // ツール呼び出しの集計を比較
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
  // ツール呼び出しに対するユーザー判断の集計を比較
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
  // ツール名ごとの集計（tools.byName）を比較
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

  if (
    !areSkillMetricsEqual(
      a.skills ?? EMPTY_SKILL_METRICS,
      b.skills ?? EMPTY_SKILL_METRICS,
    )
  ) {
    return false;
  }

  // 【補足】モデルごとの課金対象出力トークン（合計と発生源別内訳）を比較。
  const billableA = a.billableOutputTokens ?? {};
  const billableB = b.billableOutputTokens ?? {};
  if (Object.keys(billableA).length !== Object.keys(billableB).length) {
    return false;
  }
  for (const [model, costA] of Object.entries(billableA)) {
    const costB = billableB[model];
    if (
      !costB ||
      costA.total !== costB.total ||
      Object.keys(costA.bySource).length !==
        Object.keys(costB.bySource).length ||
      Object.entries(costA.bySource).some(
        ([source, count]) => costB.bySource[source] !== count,
      )
    ) {
      return false;
    }
  }

  // Compare models
  // モデルごとのメトリクスを比較
  const modelsAKeys = Object.keys(a.models);
  const modelsBKeys = Object.keys(b.models);
  if (modelsAKeys.length !== modelsBKeys.length) return false;

  for (const key of modelsAKeys) {
    if (!b.models[key] || !areModelMetricsEqual(a.models[key], b.models[key])) {
      return false;
    }
  }

  return true;
}

// 【補足】core の型を再エクスポートし、UI 側がこのファイルから型を import できるようにしている。
export type { SessionMetrics, ModelMetrics, ModelMetricsCore };

// 【補足】Context が保持するセッション統計の状態。
export interface SessionStatsState {
  sessionId: string;
  sessionStartTime: Date;
  metrics: SessionMetrics;
  lastPromptTokenCount: number;
  // Monotonic prompt-id mint counter. Advances for every top-level turn that
  // mints a fresh id (user, cron, teammate, notification, goal, retry) so each
  // minted id is unique; the model-availability ledger keys on it. Distinct
  // from userPromptCount, the user-visible statistic (R8-F3 decouple).
  // 単調増加するプロンプト ID 発行カウンター。新しい ID を発行するすべてのトップレベルのターン
  // （ユーザー入力、cron、チームメイト、通知、ゴール、リトライ）で増え、発行される ID が一意になる。
  // モデル利用可否の台帳（model-availability ledger）はこれをキーにする。ユーザーに見える統計値である
  // userPromptCount とは別物（R8-F3 で分離）。
  promptCount: number;
  // User-visible "Prompts" statistic (/stats, feedback threshold, tip cadence).
  // Advances for the historical prompt set (user query, cron, teammate), not
  // for background notification/goal/retry mints that still advance promptCount.
  // ユーザーに見える「Prompts」統計（/stats、フィードバック依頼の閾値、ヒント表示の頻度に使う）。
  // 従来どおりのプロンプト集合（ユーザーの問い合わせ、cron、チームメイト）でのみ増え、
  // promptCount は増やすバックグラウンドの通知／ゴール／リトライによる ID 発行では増えない。
  userPromptCount: number;
}

// 【補足】SessionMetrics から算出される表示用の派生統計（API 時間の割合、キャッシュ効率、
// ツール承認率など）。計算は ui/utils/computeStats.ts の computeSessionStats() で行われる。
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
  totalPromptTokens: number;
  totalLinesAdded: number;
  totalLinesRemoved: number;
}

// Defines the final "value" of our context, including the state
// and the functions to update it.
// この Context の最終的な「値」を定義する。状態と、それを更新する関数群を含む。
interface SessionStatsContextValue {
  stats: SessionStatsState;
  startNewSession: (sessionId: string) => void;
  startNewPrompt: () => void;
  recordUserPrompt: () => void;
  getPromptCount: () => number;
  seedPromptCount: (count: number, userPromptCountSeed?: number) => void;
}

// 【補足】SessionMetrics を深くコピー（deep copy）する。uiTelemetryService が内部で保持する
// オブジェクトは後から書き換えられるため、そのまま state に入れると「前回の state」まで一緒に
// 変わってしまい、areMetricsEqual による差分検出が機能しなくなる。それを防ぐためのスナップショット化。
// `...(cond ? { key: value } : {})` は、条件を満たすときだけプロパティを追加するイディオム
// （任意プロパティを undefined として生やさないため）。
function cloneSessionMetrics(metrics: SessionMetrics): SessionMetrics {
  return {
    models: Object.fromEntries(
      Object.entries(metrics.models).map(([name, model]) => [
        name,
        {
          api: { ...model.api },
          tokens: { ...model.tokens },
          bySource: Object.fromEntries(
            Object.entries(model.bySource).map(([source, sourceMetrics]) => [
              source,
              {
                api: { ...sourceMetrics.api },
                tokens: { ...sourceMetrics.tokens },
              },
            ]),
          ),
        },
      ]),
    ),
    ...(metrics.billableOutputTokens
      ? {
          billableOutputTokens: Object.fromEntries(
            Object.entries(metrics.billableOutputTokens).map(
              ([model, cost]) => [
                model,
                { total: cost.total, bySource: { ...cost.bySource } },
              ],
            ),
          ),
        }
      : {}),
    ...(metrics.generation
      ? {
          generation: {
            timedRequests: metrics.generation.timedRequests,
            totalTtftMs: metrics.generation.totalTtftMs,
            totalGenerationDurationMs:
              metrics.generation.totalGenerationDurationMs,
            totalThroughputOutputTokens:
              metrics.generation.totalThroughputOutputTokens,
            totalTimedGenerationDurationMs:
              metrics.generation.totalTimedGenerationDurationMs,
            totalOutputSpeedTokens: metrics.generation.totalOutputSpeedTokens,
            totalOutputSpeedDurationMs:
              metrics.generation.totalOutputSpeedDurationMs,
            ...(metrics.generation.last
              ? { last: { ...metrics.generation.last } }
              : {}),
          },
        }
      : {}),
    tools: {
      totalCalls: metrics.tools.totalCalls,
      totalSuccess: metrics.tools.totalSuccess,
      totalFail: metrics.tools.totalFail,
      totalDurationMs: metrics.tools.totalDurationMs,
      totalDecisions: { ...metrics.tools.totalDecisions },
      byName: Object.fromEntries(
        Object.entries(metrics.tools.byName).map(([name, stats]) => [
          name,
          {
            count: stats.count,
            success: stats.success,
            fail: stats.fail,
            durationMs: stats.durationMs,
            decisions: { ...stats.decisions },
          },
        ]),
      ),
    },
    files: {
      totalLinesAdded: metrics.files.totalLinesAdded,
      totalLinesRemoved: metrics.files.totalLinesRemoved,
    },
    ...(metrics.skills
      ? {
          skills: {
            totalCalls: metrics.skills.totalCalls,
            totalSuccess: metrics.skills.totalSuccess,
            totalFail: metrics.skills.totalFail,
            byName: Object.fromEntries(
              Object.entries(metrics.skills.byName).map(([name, stats]) => [
                name,
                {
                  count: stats.count,
                  success: stats.success,
                  fail: stats.fail,
                },
              ]),
            ),
          },
        }
      : {}),
  };
}

// 【補足】表示用メトリクスを取得する。sessionId があればそのセッション専用の集計を、
// 無ければ（起動直後など）プロセス全体の集計を使う。いずれも複製して返す。
function getMetricsForDisplay(sessionId: string): SessionMetrics {
  return cloneSessionMetrics(
    sessionId
      ? uiTelemetryService.getMetricsForSession(sessionId)
      : uiTelemetryService.getMetrics(),
  );
}

// --- Context Definition ---
// --- Context の定義 ---

const SessionStatsContext = createContext<SessionStatsContextValue | undefined>(
  undefined,
);

const createDefaultStats = (sessionId: string = ''): SessionStatsState => ({
  sessionId,
  sessionStartTime: uiTelemetryService.getSessionStartTime(),
  metrics: getMetricsForDisplay(sessionId),
  lastPromptTokenCount: 0,
  promptCount: 0,
  userPromptCount: 0,
});

// --- Provider Component ---
// --- Provider コンポーネント ---

export const SessionStatsProvider: React.FC<{
  sessionId?: string;
  children: React.ReactNode;
}> = ({ sessionId, children }) => {
  const [stats, setStats] = useState<SessionStatsState>(() =>
    createDefaultStats(sessionId ?? ''),
  );

  // 【補足】マウント時に uiTelemetryService の 'update' イベントを購読し、アンマウント時に解除する
  // （依存配列 [] なので 1 回だけ実行。return した関数がクリーンアップ）。
  // handleUpdate の処理:
  //   1. update に clockSessionId プロパティが「存在する」（値が undefined でも）なら時計更新イベントとみなし、
  //      core 側のセッション開始時刻を取り直す。Object.hasOwn は「キーの有無」を判定する点に注意。
  //   2. clockSessionId が別セッションを指す場合は、表示中のセッションとは無関係なので無視する。
  //   3. 表示中セッションの ID があればそのセッション専用の集計を取り直し、無ければイベントの値を複製する。
  //   4. 開始時刻・直近プロンプトのトークン数・メトリクスがすべて同じなら前回の state を返し、再レンダリングを避ける。
  useEffect(() => {
    const handleUpdate = (update: {
      metrics: SessionMetrics;
      lastPromptTokenCount: number;
      clockSessionId?: string;
    }) => {
      const { metrics, lastPromptTokenCount, clockSessionId } = update;
      const isClockUpdate = Object.hasOwn(update, 'clockSessionId');
      const eventClock = isClockUpdate
        ? uiTelemetryService.getSessionStartTime()
        : undefined;
      setStats((prevState) => {
        if (clockSessionId && prevState.sessionId !== clockSessionId) {
          return prevState;
        }
        const nextMetrics = prevState.sessionId
          ? getMetricsForDisplay(prevState.sessionId)
          : cloneSessionMetrics(metrics);
        const sessionStartTime = eventClock ?? prevState.sessionStartTime;
        if (
          prevState.sessionStartTime.getTime() === sessionStartTime.getTime() &&
          prevState.lastPromptTokenCount === lastPromptTokenCount &&
          areMetricsEqual(prevState.metrics, nextMetrics)
        ) {
          return prevState;
        }
        return {
          ...prevState,
          sessionStartTime,
          metrics: nextMetrics,
          lastPromptTokenCount,
        };
      });
    };

    uiTelemetryService.on('update', handleUpdate);
    // Set initial state
    // 初期状態を設定する（購読開始前に発生した更新を取りこぼさないため、現在値で一度反映する）
    handleUpdate({
      metrics: uiTelemetryService.getMetrics(),
      lastPromptTokenCount: uiTelemetryService.getLastPromptTokenCount(),
      clockSessionId: undefined,
    });

    return () => {
      uiTelemetryService.off('update', handleUpdate);
    };
  }, []);

  // 【補足】/resume や /branch でセッションが切り替わったときに呼ばれ、統計を新しいセッション用に初期化する。
  // promptCount 等は 0 に戻るので、呼び出し側（useResumeCommand.ts など）が直後に seedPromptCount で復元する。
  const startNewSession = useCallback((sessionId: string) => {
    setStats(() => ({
      ...createDefaultStats(sessionId),
      lastPromptTokenCount: uiTelemetryService.getLastPromptTokenCount(),
    }));
  }, []);

  // 【補足】新しいプロンプト ID を発行するたびに呼ばれる（hooks/use-llm-stream.ts）。
  const startNewPrompt = useCallback(() => {
    setStats((prevState) => ({
      ...prevState,
      promptCount: prevState.promptCount + 1,
    }));
  }, []);

  // 【補足】ユーザーに見える「Prompts」統計を 1 増やす（hooks/use-llm-stream.ts から呼ばれる）。
  const recordUserPrompt = useCallback(() => {
    setStats((prevState) => ({
      ...prevState,
      userPromptCount: prevState.userPromptCount + 1,
    }));
  }, []);

  const getPromptCount = useCallback(
    () => stats.promptCount,
    [stats.promptCount],
  );

  // 【補足】再開したセッションの既存プロンプト数でカウンターを底上げする。Math.max により、
  // 既に進んでいる値を巻き戻すことはない（ID の一意性を保つため）。
  const seedPromptCount = useCallback(
    (count: number, userPromptCountSeed?: number) => {
      setStats((prevState) => ({
        ...prevState,
        promptCount: Math.max(prevState.promptCount, count),
        // The visible Prompts statistic resumes from the user-turn count, not
        // the mint counter seed (which background mints can push higher).
        // 表示用の Prompts 統計は、ユーザーのターン数から再開する。ID 発行カウンターの
        // 初期値（バックグラウンドの発行でより大きくなりうる）からではない。
        userPromptCount: Math.max(
          prevState.userPromptCount,
          userPromptCountSeed ?? count,
        ),
      }));
    },
    [],
  );

  const value = useMemo(
    () => ({
      stats,
      startNewSession,
      startNewPrompt,
      recordUserPrompt,
      getPromptCount,
      seedPromptCount,
    }),
    [
      stats,
      startNewSession,
      startNewPrompt,
      recordUserPrompt,
      getPromptCount,
      seedPromptCount,
    ],
  );

  return (
    <SessionStatsContext.Provider value={value}>
      {children}
    </SessionStatsContext.Provider>
  );
};

// --- Consumer Hook ---
// --- 利用側フック ---

export const useSessionStats = () => {
  const context = useContext(SessionStatsContext);
  if (context === undefined) {
    throw new Error(
      'useSessionStats must be used within a SessionStatsProvider',
    );
  }
  return context;
};
