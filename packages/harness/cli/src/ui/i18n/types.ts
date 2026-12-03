/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { enCatalog } from './locales/en/index.js';

// 【補足】このファイルの役割: CLI UI の翻訳まわりの型定義。
// UiMessageKey は英語カタログ（locales/en/index.ts）のキー名をすべて列挙したユニオン型
// （例: 'shortcut.close' | 'status.permission.mode.auto' | ...）。
// keyof typeof enCatalog は「値 enCatalog の型」から「そのキー名の型」を取り出す TypeScript 特有の書き方で、
// Java のように別途 enum を定義しなくても、辞書にキーを足すだけで型が自動で増える。
// これにより存在しないキーを t('typo.key') と書くとコンパイルエラーになる。
// enCatalog は import type なので実行時には読み込まれない（型情報だけ使う）。
export type UiMessageKey = keyof typeof enCatalog;
export type { MessageParams, UiLanguagePreference } from '@qwen-code/core';
