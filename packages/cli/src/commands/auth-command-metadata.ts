/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: トップレベルコマンド `qwen auth` のメタデータ（コマンド名・説明文）を
// 翻訳済みの説明文付きで提供する。
// register-top-level-commands.ts の registerTopLevelCommands() が、auth.ts 本体を遅延 import する前に
// このメタデータだけで「ヘルプ表示用のスタブコマンド」を登録するために使う（起動時間の短縮が目的）。
// auth.ts の authCommand もスプレッドでこれを取り込む。

import { t } from '../i18n/index.js';
import { commandMetadata } from './command-metadata.js';

// 【補足】`...commandMetadata.auth` はオブジェクトのスプレッド構文（Java には無い、浅いコピー）。
// command 等をそのまま引き継ぎ、describe だけを t()（i18n 翻訳関数）で現在の言語に置き換える。
// 【推測】t() はモジュール読み込み時点で 1 回だけ評価されるため、言語設定の確定後に import される前提。
export const authCommandMetadata = {
  ...commandMetadata.auth,
  describe: t(commandMetadata.auth.describe),
};
