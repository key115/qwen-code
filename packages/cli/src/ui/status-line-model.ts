/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { SettingScope, type LoadedSettings } from '../config/settings.js';
import type { StatusLineState } from './hooks/useStatusLine.js';
import type { MultiSelectItem } from './components/shared/MultiSelect.js';
import {
  aggregateModelTokens,
  buildStatusLinePresetData,
  DEFAULT_STATUS_LINE_PRESET_CONFIG,
  normalizeStatusLinePresetConfig,
  orderStatusLinePresetItems,
  STATUS_LINE_PRESET_ITEMS,
  type StatusLinePresetConfig,
  type StatusLinePresetItemId,
} from './statusLinePresets.js';

// 【補足】このファイルの役割: `/statusline` のプリセット設定ダイアログで使う「表示モデル」
// （選択肢一覧・初期選択・選択結果→設定オブジェクトへの変換・保存先スコープ判定・プレビュー用データ生成）を
// UI 実装から切り離してまとめたもの。Ink 版の components/StatusLineDialog.tsx と
// OpenTUI 版の opentui/dialogs-statusline.tsx の両方から使われ、UI 実装が違っても同じロジックを共有する。
// 項目定義・描画ロジック本体は ./statusLinePresets.ts にある。

// 【補足】ダイアログの 1 行が表す選択肢の種類。判別可能ユニオン（kind で分岐）で、
// 「テーマ色を使う」トグル・区切り線・ステータスライン項目の 3 種類。
type StatusLineOption =
  | { kind: 'theme-colors' }
  | { kind: 'separator' }
  | { kind: 'item'; id: StatusLinePresetItemId };

export const THEME_COLORS_KEY = 'theme-colors';
// 【補足】ラベルを padEnd で揃える桁数。ラベルと説明文を 2 列の表のように見せるため。
const DESCRIPTION_COLUMN = 24;
// border + paddingY + title + subtitle + search + margins + preview + footer
// 枠線 + 上下パディング + タイトル + サブタイトル + 検索欄 + 余白 + プレビュー + フッター の合計行数
// 【補足】ダイアログ内で選択肢リスト以外が占める固定行数。端末の高さからこれを引いて、
// リストに何行使えるかを計算するために使われる。
export const STATUS_LINE_DIALOG_FIXED_ROWS = 15;

// 【補足】ダイアログに並べる全選択肢。先頭に「テーマ色を使う」トグル、選択不可の区切り線、
// その後に STATUS_LINE_PRESET_ITEMS 由来の各項目が続く。
// `'item' as const` は kind をリテラル型 'item' に固定するための指定（無いと string に広がり
// StatusLineOption のユニオンに当てはまらなくなる）。
export const STATUS_LINE_OPTIONS: Array<MultiSelectItem<StatusLineOption>> = [
  {
    key: THEME_COLORS_KEY,
    value: { kind: 'theme-colors' },
    label: `${'Use theme colors'.padEnd(DESCRIPTION_COLUMN)} Apply colors from the active /theme`,
  },
  {
    key: 'statusline-separator',
    value: { kind: 'separator' },
    label: '─'.repeat(23),
    disabled: true,
    separator: true,
  },
  ...STATUS_LINE_PRESET_ITEMS.map((item) => ({
    key: item.id,
    value: { kind: 'item' as const, id: item.id },
    label: `${item.label.padEnd(DESCRIPTION_COLUMN)} ${item.description}`,
  })),
];

// 【補足】現在の設定（settings.merged.ui.statusLine）から、ダイアログを開いた時点で
// チェック済みにしておくキー一覧を作る。設定が無い・プリセット形式でない場合は既定プリセットを使う。
export function buildInitialSelectedKeys(settings: LoadedSettings): string[] {
  const preset =
    normalizeStatusLinePresetConfig(settings.merged.ui?.statusLine) ??
    DEFAULT_STATUS_LINE_PRESET_CONFIG;
  return [
    ...(preset.useThemeColors ? [THEME_COLORS_KEY] : []),
    ...preset.items,
  ];
}

// 【補足】ダイアログで選ばれたキー一覧を、settings に保存するプリセット設定オブジェクトへ変換する。
// 項目の並び順は選択順ではなく orderStatusLinePresetItems() による定義順に正規化される。
export function buildConfigFromKeys(
  keys: readonly string[],
): StatusLinePresetConfig {
  const selected = new Set(keys);

  return {
    type: 'preset',
    useThemeColors: selected.has(THEME_COLORS_KEY),
    items: orderStatusLinePresetItems(keys),
  };
}

// 【補足】設定を保存する先のスコープを決める。優先順位は
// 1. System スコープに statusLine があればそこ（ユーザー設定より強いので、そこを書き換えないと反映されない）
// 2. 信頼済み（trusted）ワークスペースで Workspace スコープに statusLine があればそこ
// 3. それ以外は User スコープ
// 未信頼ワークスペースの設定は適用されないため、Workspace を書き換えても意味がなく除外している。
export function getEffectiveStatusLineScope(
  settings: LoadedSettings,
): SettingScope {
  if (settings.forScope(SettingScope.System).settings.ui?.statusLine) {
    return SettingScope.System;
  }
  if (
    settings.isTrusted &&
    settings.forScope(SettingScope.Workspace).settings.ui?.statusLine
  ) {
    return SettingScope.Workspace;
  }
  return SettingScope.User;
}

// 【補足】ダイアログ下部のプレビュー表示用に、現在のセッション状態から
// ステータスラインの描画データを組み立てる。実際のステータスライン（hooks/useStatusLine.ts）と
// 同じ buildStatusLinePresetData() を通すので、プレビューと本番表示が一致する。
// `Pick<T, K>` は型 T から指定プロパティだけを抜き出した型を作るユーティリティ型。
export function getPreviewData(
  config: Config,
  uiState: Pick<
    StatusLineState,
    'sessionStats' | 'branchName' | 'streamingState'
  >,
) {
  const stats = uiState.sessionStats;
  const metrics = stats.metrics;
  const { totalInputTokens, totalOutputTokens } = aggregateModelTokens(metrics);
  const contentGeneratorConfig = config.getContentGeneratorConfig();

  return buildStatusLinePresetData({
    sessionId: stats.sessionId,
    version: config.getCliVersion(),
    modelDisplayName: config.getModelDisplayName(),
    reasoning: contentGeneratorConfig?.reasoning,
    currentDir: config.getTargetDir(),
    branch: uiState.branchName,
    contextWindowSize: contentGeneratorConfig?.contextWindowSize || 0,
    currentUsage: stats.lastPromptTokenCount,
    totalInputTokens,
    totalOutputTokens,
    totalLinesAdded: metrics.files.totalLinesAdded,
    totalLinesRemoved: metrics.files.totalLinesRemoved,
    streamingState: uiState.streamingState,
  });
}
