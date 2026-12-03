/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionMode } from '@qwen-code/core';
import type { I18nService } from '@qwen-code/core';
import type { UiMessageKey } from './types.js';

// 【補足】このファイルの役割: 権限モード（PermissionMode = ツール実行時にユーザー承認をどこまで求めるか）
// の表示名を、現在の言語で取得する。PermissionModeIndicator.tsx や InputPrompt.tsx などから使われる。
// モード: default（都度確認）/ acceptEdits（編集は自動承認）/ auto / dontAsk / yolo（全自動承認）。

// 【補足】モード → 翻訳キーの対応表。
// `as const satisfies Record<PermissionMode, UiMessageKey>` は TypeScript 特有の書き方:
// - as const: 値をリテラル型（'status.permission.mode.default' など）として固定する
// - satisfies: 「全モードを網羅し、値が実在する翻訳キーであること」をコンパイル時に検査しつつ、
//   変数の型自体は広げない。PermissionMode にモードが追加されたのに対応表を直し忘れるとエラーになる。
const PERMISSION_MODE_TITLE_KEYS = {
  default: 'status.permission.mode.default',
  acceptEdits: 'status.permission.mode.acceptEdits',
  auto: 'status.permission.mode.auto',
  dontAsk: 'status.permission.mode.dontAsk',
  yolo: 'status.permission.mode.yolo',
} as const satisfies Record<PermissionMode, UiMessageKey>;

// 【補足】狭い場所（ステータスバーなど）向けの短い表示名。auto だけ短縮版キーに差し替え、
// 他はスプレッド構文 ...（オブジェクトのコピー）で通常版を流用している。
const PERMISSION_MODE_SHORT_TITLE_KEYS = {
  ...PERMISSION_MODE_TITLE_KEYS,
  auto: 'status.permission.mode.autoShort',
} as const satisfies Record<PermissionMode, UiMessageKey>;

// 【補足】t には i18nService.get を渡す（I18nService['get'] は「I18nService の get メソッドの型」という意味）。
// mode が undefined なら 'default' として扱う。
export function getLocalizedPermissionModeTitle(
  mode: PermissionMode | undefined,
  t: I18nService['get'],
): string {
  return t(PERMISSION_MODE_TITLE_KEYS[mode ?? 'default']);
}

export function getLocalizedPermissionModeShortTitle(
  mode: PermissionMode | undefined,
  t: I18nService['get'],
): string {
  return t(PERMISSION_MODE_SHORT_TITLE_KEYS[mode ?? 'default']);
}
