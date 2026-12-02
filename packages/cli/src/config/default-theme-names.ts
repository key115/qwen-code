/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既定のライト/ダークテーマの表示名を定数として定義する。
// テーマ定義（packages/cli/src/ui/themes/default-light.ts など）と設定の移行処理
// （packages/cli/src/config/settings.ts）の両方から参照されるので、テーマ実装を読み込まずに名前だけ使えるよう
// 小さな独立ファイルにしている【推測】。settings.json の ui.theme にはこの名前が保存される。
export const DEFAULT_LIGHT_THEME_NAME = 'Default Light';
export const DEFAULT_DARK_THEME_NAME = 'Default';
