/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フックの設定元（HooksConfigSource）を画面表示用のラベルに変換する補助関数群。
// - 主な利用元: HandlerListBody.tsx（getConfigSourceDisplay）、HookEventMatcherListStep.tsx（formatSourceLabels）。
// - 2 種類の表示名があることに注意: formatSourceLabel は短い名前（User / Project …）、
//   getConfigSourceDisplay は constants.ts の対応表による長い名前（User Settings / Local Settings …）。
import { HooksConfigSource } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfigDisplayInfo } from './types.js';
import { getTranslatedSourceDisplayMap } from './constants.js';
import { t } from '../../../i18n/index.js';

// 【補足】設定元の短いラベル（翻訳済み）を返す。未知の値はそのまま文字列として返す。
export function formatSourceLabel(source: HooksConfigSource): string {
  switch (source) {
    case HooksConfigSource.User:
      return t('User');
    case HooksConfigSource.Project:
      return t('Project');
    case HooksConfigSource.System:
      return t('System');
    case HooksConfigSource.Extensions:
      return t('Extension');
    case HooksConfigSource.Session:
      return t('Session');
    default:
      return source;
  }
}

// 【補足】複数のフック設定の設定元ラベルを、重複を除いて「, 」区切りで連結する（マッチャー一覧の [User, Project] 表示用）。
// Set を使って重複排除し、Array.from で配列に戻している。
export function formatSourceLabels(configs: HookConfigDisplayInfo[]): string {
  return Array.from(
    new Set(configs.map((config) => formatSourceLabel(config.source))),
  ).join(', ');
}

// 【補足】1 件のフック設定の設定元表示。拡張機能由来の場合は「Extensions (拡張機能名)」のように拡張機能名を添える。
// 引数は HookConfigDisplayInfo 全体ではなく必要な 2 フィールドだけの構造的な型で受ける
// （TS は構造的型付けなので、このフィールドを持つオブジェクトなら何でも渡せる。Java の名前的型付けとの違い）。
export function getConfigSourceDisplay(config: {
  source: HooksConfigSource;
  sourceDisplay: string;
}): string {
  const sourceDisplayMap = getTranslatedSourceDisplayMap();
  if (config.source === HooksConfigSource.Extensions) {
    return `${sourceDisplayMap[HooksConfigSource.Extensions]} (${config.sourceDisplay})`;
  }
  return sourceDisplayMap[config.source] || config.source;
}
