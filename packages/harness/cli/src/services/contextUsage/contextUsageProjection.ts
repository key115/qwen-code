/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: contextUsageCollector.ts が作った詳細なスナップショット
// （トークン数を含む）を、SDK クライアントへ返す軽量なレスポンス形式に変換（射影, projection）する。
// トークンの絶対値は返さず、コンテキストウィンドウに対する割合（%）だけを返すのが特徴。
// 呼び出し元: packages/harness/cli/src/thread-manager/thread-session/handlers/contextHandlers.ts
// （get_context_usage 要求の処理）。
import type { SkillSource } from '@qwen-code/core';
import {
  calculateContextPercentage,
  type ContextUsageCategoryType,
  type ContextUsageSnapshot,
} from './contextUsageCollector.js';

export interface ContextUsageResponseCategory {
  type: ContextUsageCategoryType;
  percentage: number;
}

export interface ContextUsageResponseSkill {
  name: string;
  source: SkillSource;
  percentageOfContext: number;
}

// 【補足】`extends Record<string, unknown>` により、任意キーの JSON オブジェクトとしても
// 扱える（汎用のレスポンス型を期待する送信処理へそのまま渡せるようにするため【推測】）。
// `ContextUsageSnapshot['session']` はインデックスアクセス型で、既存型のフィールドの型を再利用する。
export interface ContextUsageResponse extends Record<string, unknown> {
  model: string;
  contextWindow: {
    usedPercentage: number;
  };
  categories: ContextUsageResponseCategory[];
  autoCompact: {
    enabled: boolean;
    thresholdPercentage: number;
  };
  skills: {
    count: number;
    percentageOfContext: number;
    items: ContextUsageResponseSkill[];
  };
  duplicateFileReads: Array<{
    path: string;
    count: number;
  }>;
  session: ContextUsageSnapshot['session'];
}

// 【補足】スナップショットの各トークン数を calculateContextPercentage() で割合に変換し、
// 重複読み込み（duplicateFileReads）は無駄トークン数を落としてパスと回数だけにする。
export function projectContextUsageForSdk(
  snapshot: ContextUsageSnapshot,
): ContextUsageResponse {
  const contextWindowTokens = snapshot.rawContextWindowTokens;

  return {
    model: snapshot.model,
    contextWindow: {
      usedPercentage: calculateContextPercentage(
        snapshot.tokenUsage,
        contextWindowTokens,
      ),
    },
    categories: snapshot.categories.map((category) => ({
      type: category.type,
      percentage: category.percentage,
    })),
    autoCompact: {
      enabled: snapshot.autoCompactEnabled,
      thresholdPercentage: calculateContextPercentage(
        snapshot.autoCompactThresholdTokens,
        contextWindowTokens,
      ),
    },
    skills: {
      count: snapshot.skillDetails.length,
      percentageOfContext: calculateContextPercentage(
        snapshot.skillFrontmatterTokens,
        contextWindowTokens,
      ),
      items: snapshot.skillDetails.map((skill) => ({
        name: skill.name,
        source: skill.source,
        percentageOfContext: calculateContextPercentage(
          skill.tokens,
          contextWindowTokens,
        ),
      })),
    },
    duplicateFileReads: snapshot.duplicateFileReads.map((entry) => ({
      path: entry.path,
      count: entry.count,
    })),
    session: snapshot.session,
  };
}
