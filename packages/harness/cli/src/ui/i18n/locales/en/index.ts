/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 英語の画面別辞書（common, commands, help ...）を 1 つのオブジェクト enCatalog に統合する。
// スプレッド構文 ...obj は Java でいう putAll に近く、各辞書のキーと値を順にコピーする
// （キーが重複すると後のものが勝つため、キー名は画面ごとの接頭辞で衝突しないようにしている）。
// enCatalog は英語のキー集合の基準で、types.ts の UiMessageKey（全翻訳キーの型）の元になる。
// register.ts で DefaultI18nCatalog に登録される。
import { enCommon } from './common.js';
import { enCommands } from './commands.js';
import { enHelp } from './help.js';
import { enHome } from './home.js';
import { enModels } from './models.js';
import { enSettings } from './settings.js';
import { enSession } from './session.js';
import { enShortcuts } from './shortcuts.js';
import { enStatus } from './status.js';
import { enTrustPrivacy } from './trustPrivacy.js';
import { enUsage } from './usage.js';

export const enCatalog = {
  ...enCommon,
  ...enCommands,
  ...enHelp,
  ...enHome,
  ...enModels,
  ...enSettings,
  ...enSession,
  ...enShortcuts,
  ...enStatus,
  ...enTrustPrivacy,
  ...enUsage,
} as const;
