/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 現在のセッションがコンテキストウィンドウ（context window）を
// どれだけ消費しているかを集計し、分類別（システムプロンプト・ツール定義・スキル・
// メッセージ・その他・空き容量・自動圧縮バッファ）のスナップショットを作る。
// 主な呼び出し元:
//   - packages/harness/cli/src/ui/commands/contextCommand.tsx（/context コマンドの TUI 表示）
//   - packages/harness/cli/src/thread-manager/thread-session/handlers/contextHandlers.ts
//     （SDK 向け get_context_usage。結果は contextUsageProjection.ts で割合だけに変換される）
// 分類ごとの値は文字数ベースの概算だが、合計は countRequestTokens()（実リクエストと同じ計算）
// に揃えるよう補正している（collectContextUsage() 内の categoryScale を参照）。
import {
  countHumanPromptMessages,
  SessionStateStore,
  loadLatestSessionUsage,
  buildStartupMemoryPrefix,
  createStartupMemoryContext,
  countRequestTokens,
  buildModelProjectionOptions,
  buildModelStreamTools,
  getAutoCompactThresholdForContextWindow,
  getRawContextWindowSize,
  getSummaryReserveTokens,
  type CacheSafeQuerySnapshot,
  type Config,
  type Message,
  type ModelStreamTool,
  type SessionStats,
  type SkillSource,
  type SystemPrompt,
  estimateRequestBlockTokens,
} from '@qwen-code/core';
import {
  analyzeContext,
  estimateString,
  getModelMessageTokens,
  roughEstimate,
  type TokenStats,
} from '../../utils/analyzeContext.js';

// 【補足】表示上の分類キー。TypeScript の文字列リテラルのユニオン型（union type）で、
// Java の enum に近いが実体はただの文字列なので JSON にそのまま載せられる。
export type ContextUsageCategoryType =
  | 'system_prompt'
  | 'system_tools'
  | 'skills'
  | 'messages'
  | 'other'
  | 'free_space'
  | 'auto_compact';

export interface ContextUsageSkillDetail {
  name: string;
  source: SkillSource;
  tokens: number;
}

export interface ContextUsageSnapshotCategory {
  type: ContextUsageCategoryType;
  tokens: number;
  percentage: number;
}

export interface ContextUsageDuplicateRead {
  path: string;
  count: number;
  wastedTokens: number;
}

export interface ContextUsageSessionInput {
  stats: SessionStats;
}

export interface ContextUsageSessionSnapshot {
  messageCount: number;
  promptCount: number;
  toolCalls: {
    total: number;
    succeeded: number;
    failed: number;
  };
  linesChanged: {
    added: number;
    removed: number;
  };
}

// 【補足】collectContextUsage() の入力。
// - requestSnapshot: 直前に実際に送ったリクエストの情報（CacheSafeQuerySnapshot）。
//   Pick<> / Partial<> で「model と contextWindow は必須、他は任意」という部分型を作っている
//   （Java にはない、既存型からフィールドを抜き出して新しい型を作る TypeScript のユーティリティ型）。
//   まだ一度も送信していない場合は null/undefined。
// - cached*: 呼び出し元が既に持っているシステムプロンプトやツール定義。あれば再計算を省く。
export interface CollectContextUsageInput {
  config: Config;
  messages: readonly Message[];
  requestSnapshot?:
    | (Pick<CacheSafeQuerySnapshot, 'model' | 'contextWindow'> &
        Partial<
          Pick<
            CacheSafeQuerySnapshot,
            | 'systemPrompt'
            | 'toolSchemas'
            | 'requestPrefixMessages'
            | 'modelResolution'
            | 'contextWindowSelection'
          >
        >)
    | null;
  cachedSystemPrompt?: SystemPrompt;
  cachedRenderedSystemPrompt?: string;
  cachedParentToolSchemas?: readonly ModelStreamTool[];
  session: ContextUsageSessionInput;
}

export interface ContextUsageSnapshot {
  model: string;
  tokenUsage: number;
  rawContextWindowTokens: number;
  autoCompactThresholdTokens: number;
  autoCompactBufferTokens: number;
  autoCompactEnabled: boolean;
  tokenStats: TokenStats;
  systemPromptTokens: number;
  toolSchemaTokens: number;
  skillDetails: ContextUsageSkillDetail[];
  skillFrontmatterTokens: number;
  categories: ContextUsageSnapshotCategory[];
  duplicateFileReads: ContextUsageDuplicateRead[];
  session: ContextUsageSessionSnapshot;
}

// 【補足】tokens がウィンドウの何 % かを小数点 1 桁で返す（上限 100、ウィンドウ 0 以下なら 0）。
// contextUsageProjection.ts でも SDK 向けの割合計算に再利用される。
export function calculateContextPercentage(
  tokens: number,
  contextWindowTokens: number,
): number {
  if (contextWindowTokens <= 0) return 0;
  return Math.min(100, Math.round((tokens / contextWindowTokens) * 1_000) / 10);
}

// 【補足】モデルに渡すツール定義（Tool Calling 用の JSON スキーマ）を得る。
// キャッシュ済みがあればそれを優先し（`??` は null/undefined のときだけ右辺を使う演算子）、
// なければツールレジストリから組み立て直す。
function getToolSchemas(
  config: Config,
  cachedParentToolSchemas?: readonly ModelStreamTool[],
): readonly ModelStreamTool[] {
  return (
    cachedParentToolSchemas ??
    buildModelStreamTools(
      config.getToolRegistry().getFunctionDeclarations(),
    )
  );
}

// 【補足】スキルごとに、システムプロンプトへ注入される要約（名前・説明・使い所）の
// 推定トークン数を求め、多い順に並べる。`?.()` はメソッドが存在しない場合に
// 呼び出さず undefined を返すオプショナルチェーン（テスト用の簡易 Config でも落ちないため）。
function getSkillDetails(config: Config): ContextUsageSkillDetail[] {
  const skills = config.getSkillManager?.()?.getDisplayableSkills?.() ?? [];
  return skills
    .map((skill) => {
      const frontmatterText = [skill.name, skill.description, skill.whenToUse]
        .filter(Boolean)
        .join(' ');
      return {
        name: skill.name,
        source: skill.source ?? 'built-in',
        tokens: estimateString(frontmatterText),
      };
    })
    .sort((left, right) => right.tokens - left.tokens);
}

function makeCategory(
  type: ContextUsageCategoryType,
  tokens: number,
  contextWindowTokens: number,
): ContextUsageSnapshotCategory {
  return {
    type,
    tokens,
    percentage: calculateContextPercentage(tokens, contextWindowTokens),
  };
}

function scaleTokenMap(
  values: Map<string, number>,
  scale: number,
): Map<string, number> {
  return new Map(
    [...values.entries()].map(([key, tokens]) => [key, tokens * scale]),
  );
}

// 【補足】概算の内訳を一律に scale 倍する。合計が実測より大きいときに
// 内訳の比率を保ったまま合計を実測値へ縮めるために使う。
function scaleTokenStats(stats: TokenStats, scale: number): TokenStats {
  if (scale === 1) return stats;

  return {
    ...stats,
    toolRequests: scaleTokenMap(stats.toolRequests, scale),
    toolResults: scaleTokenMap(stats.toolResults, scale),
    humanMessages: stats.humanMessages * scale,
    assistantMessages: stats.assistantMessages * scale,
    thinkingTokens: stats.thinkingTokens * scale,
    other: stats.other * scale,
    attachments: scaleTokenMap(stats.attachments, scale),
    skillTokens: scaleTokenMap(stats.skillTokens, scale),
    duplicateFileReads: new Map(
      [...stats.duplicateFileReads.entries()].map(([path, info]) => [
        path,
        { ...info, tokens: info.tokens * scale },
      ]),
    ),
    total: stats.total * scale,
  };
}

// 【補足】コンテキスト使用量スナップショットを作るメイン関数。処理の流れ:
//   1. 現在のメインモデルを取得し、メッセージ履歴を analyzeContext() で分類別に概算する。
//   2. システムプロンプト・ツール定義・スキル要約の概算トークン数を求める。
//   3. コンテキストウィンドウの大きさと自動圧縮（auto compact）の閾値を求める。
//   4. countRequestTokens() で実リクエストと同じ方法の合計（tokenUsage）を計算する。
//   5. 概算の合計を tokenUsage に合わせて補正し、分類リストを組み立てて返す。
// async 関数なので戻り値は Promise（Java の CompletableFuture に相当）。
export async function collectContextUsage(
  input: CollectContextUsageInput,
): Promise<ContextUsageSnapshot> {
  const { config, messages } = input;
  const manager = config.getModelProviderManager();
  const listedModel = await manager.getMainModel();
  const model = listedModel.key;
  // 【補足】直前リクエストが同じモデル宛てだった場合だけ、そのときのモデル解決結果を再利用する。
  const modelResolution =
    input.requestSnapshot?.model === model
      ? input.requestSnapshot.modelResolution
      : undefined;
  let tokenStats = analyzeContext(messages);
  // 【補足】システムプロンプトは「キャッシュ済みブロック → 直前リクエストのもの →
  // 描画済みテキストを 1 ブロックに包んだもの」の優先順で採用する。
  const systemPrompt =
    input.cachedSystemPrompt ??
    input.requestSnapshot?.systemPrompt ??
    (input.cachedRenderedSystemPrompt === undefined
      ? undefined
      : [{ type: 'text' as const, text: input.cachedRenderedSystemPrompt }]);
  let systemPromptTokens = (systemPrompt ?? []).reduce(
    (total, block) =>
      total +
      estimateRequestBlockTokens(block),
    0,
  );
  const toolSchemas = getToolSchemas(
    config,
    input.requestSnapshot?.toolSchemas ?? input.cachedParentToolSchemas,
  );
  let toolSchemaTokens =
    toolSchemas.length > 0 ? roughEstimate(toolSchemas) : 0;
  let skillDetails = getSkillDetails(config);
  let skillFrontmatterTokens = skillDetails.reduce(
    (sum, skill) => sum + skill.tokens,
    0,
  );

  const selectedContextWindow = config.getEffectiveContextWindow(listedModel, model);
  const windowSelection = input.requestSnapshot?.contextWindowSelection;
  // 【補足】直前リクエストのウィンドウサイズを使ってよいのは、モデルの取得元・選択の
  // リビジョン・選択されたウィンドウがすべて現在と一致する場合だけ。モデル切替後に
  // 古いウィンドウサイズで割合を出してしまうのを防ぐ。
  const useRequestWindow =
    modelResolution?.model.source === listedModel.source &&
    windowSelection !== undefined &&
    windowSelection.revision === manager.getContextUsageSelectionRevision() &&
    windowSelection.contextWindow === selectedContextWindow;
  const rawContextWindowTokens = getRawContextWindowSize(
    listedModel,
    useRequestWindow
      ? input.requestSnapshot?.contextWindow ?? selectedContextWindow
      : selectedContextWindow,
  );
  // 【補足】要約（圧縮）処理のために確保しておく分を引いた実効ウィンドウから
  // 自動圧縮の閾値を求め、閾値〜ウィンドウ上限の差を「自動圧縮バッファ」として表示する。
  const warningContextWindowTokens = Math.max(
    0,
    rawContextWindowTokens - getSummaryReserveTokens(listedModel),
  );
  const autoCompactThresholdTokens = getAutoCompactThresholdForContextWindow(
    warningContextWindowTokens,
  );
  const autoCompactBufferTokens = Math.max(
    0,
    rawContextWindowTokens - autoCompactThresholdTokens,
  );

  const categoryEstimate =
    tokenStats.total +
    systemPromptTokens +
    toolSchemaTokens +
    skillFrontmatterTokens;
  // 【補足】セッション状態ファイルから、直近の API 応答で報告された実トークン使用量を読む。
  // 読み込み失敗（ファイルなし等）は致命的ではないので null として扱う。
  // その値は countRequestTokens() が概算より実測を優先するために使う【推測】。
  const latestUsage = await loadLatestSessionUsage(
    new SessionStateStore({
      projectRoot: config.getSessionArtifactProjectRoot(),
      sessionId: config.getSessionId(),
    }),
  ).catch(() => null);
  // 【補足】実際のリクエストと同じ構成（起動時メモリ等の前置きメッセージ + 履歴 +
  // システムプロンプト + ツール）で合計トークン数を数える。
  const tokenUsage = countRequestTokens({
    model,
    messages: [
      ...(input.requestSnapshot?.requestPrefixMessages ??
        buildStartupMemoryPrefix(createStartupMemoryContext(config))),
      ...messages,
    ],
    systemPrompt,
    tools: toolSchemas,
    latestUsage,
    projectionOptions: buildModelProjectionOptions(
      config,
      model,
      modelResolution,
    ),
  }).tokens;
  // Reconcile categories with the same total used by request counting. Skill
  // frontmatter is a breakdown of injected context, not extra request overhead.
  // リクエストの集計に使う合計に各分類の内訳を合わせる。スキルのフロントマターは
  // 注入済みコンテキストの一部であり、リクエストの追加負荷として二重に数えない。
  // 【補足】概算合計 > 実測なら比率で縮め（scale < 1）、概算合計 < 実測なら差分を
  // 下の if で「other（帰属不明）」に足す。どちらでも分類の合計が tokenUsage と一致する。
  const categoryScale =
    categoryEstimate > tokenUsage && categoryEstimate > 0
      ? tokenUsage / categoryEstimate
      : 1;

  tokenStats = scaleTokenStats(tokenStats, categoryScale);
  systemPromptTokens *= categoryScale;
  toolSchemaTokens *= categoryScale;
  skillDetails = skillDetails.map((skill) => ({
    ...skill,
    tokens: skill.tokens * categoryScale,
  }));
  skillFrontmatterTokens *= categoryScale;
  if (categoryEstimate < tokenUsage) {
    const unattributedTokens = tokenUsage - categoryEstimate;
    tokenStats = {
      ...tokenStats,
      other: tokenStats.other + unattributedTokens,
      total: tokenStats.total + unattributedTokens,
    };
  }
  const totalMessageTokens = getModelMessageTokens(tokenStats);
  const remainingContextTokens = Math.max(
    0,
    rawContextWindowTokens - tokenUsage,
  );
  // 【補足】バッファは残り容量を超えて表示しない（使用量が閾値を超えている場合など）。
  // 空き容量 = 残り容量 − 表示上のバッファ。
  const displayedAutoCompactBufferTokens = Math.min(
    autoCompactBufferTokens,
    remainingContextTokens,
  );
  const freeTokens = remainingContextTokens - displayedAutoCompactBufferTokens;

  // 【補足】system_prompt と free_space は常に含め、それ以外はトークンが 0 より大きい
  // ときだけ追加する（表示順はこの push 順）。
  const categories: ContextUsageSnapshotCategory[] = [
    makeCategory('system_prompt', systemPromptTokens, rawContextWindowTokens),
  ];
  if (toolSchemaTokens > 0) {
    categories.push(
      makeCategory('system_tools', toolSchemaTokens, rawContextWindowTokens),
    );
  }
  if (skillFrontmatterTokens > 0) {
    categories.push(
      makeCategory('skills', skillFrontmatterTokens, rawContextWindowTokens),
    );
  }
  if (totalMessageTokens > 0) {
    categories.push(
      makeCategory('messages', totalMessageTokens, rawContextWindowTokens),
    );
  }
  if (tokenStats.other > 0) {
    categories.push(
      makeCategory('other', tokenStats.other, rawContextWindowTokens),
    );
  }
  categories.push(
    makeCategory('free_space', freeTokens, rawContextWindowTokens),
  );
  if (autoCompactBufferTokens > 0) {
    categories.push(
      makeCategory(
        'auto_compact',
        displayedAutoCompactBufferTokens,
        rawContextWindowTokens,
      ),
    );
  }

  const toolsStats = input.session.stats?.tools;
  const filesStats = input.session.stats?.files;

  return {
    model,
    tokenUsage,
    rawContextWindowTokens,
    autoCompactThresholdTokens,
    autoCompactBufferTokens,
    autoCompactEnabled: config.isContextManagementEnabled?.() ?? false,
    tokenStats,
    systemPromptTokens,
    toolSchemaTokens,
    skillDetails,
    skillFrontmatterTokens,
    categories,
    duplicateFileReads: [...tokenStats.duplicateFileReads.entries()].map(
      ([path, info]) => ({
        path,
        count: info.count,
        wastedTokens: info.tokens,
      }),
    ),
    session: {
      messageCount: messages.length,
      promptCount: countHumanPromptMessages(messages),
      toolCalls: {
        total: toolsStats?.totalCalls ?? 0,
        succeeded: toolsStats?.totalSuccess ?? 0,
        failed: toolsStats?.totalFail ?? 0,
      },
      linesChanged: {
        added: filesStats?.totalLinesAdded ?? 0,
        removed: filesStats?.totalLinesRemoved ?? 0,
      },
    },
  };
}
