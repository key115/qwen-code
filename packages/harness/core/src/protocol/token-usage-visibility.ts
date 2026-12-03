/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_EXPOSE_TOKEN_USAGE, readBrandEnv } from '../config/brand.js';

// 【補足】このファイルの役割: トークン使用量（入力/出力トークン数）を外部向け出力に載せるかを、
// ブランド付き環境変数 EXPOSE_TOKEN_USAGE（例: `QWEN_EXPOSE_TOKEN_USAGE` のような名前【推測】）で切り替える。
// 既定では非公開（0 に置き換える）。
// 主な利用箇所: core/src/services/transcript/session-writer.ts（トランスクリプト保存）、
// core/src/engine/headless-projection.ts（ヘッドレス出力）、core/src/utils/diagnosticLogger.ts（診断ログ）。

// 【補足】環境変数が '1' / 'true' / 'yes'（大文字小文字・前後空白は無視）のときだけ true。
// 毎回環境変数を読むので、テストなどで実行中に値を変えても反映される。
export function shouldExposeTokenUsage(): boolean {
  return isTruthyEnv(readBrandEnv(ENV_EXPOSE_TOKEN_USAGE));
}

// 【補足】公開が許可されていればトークン数をそのまま、許可されていなければ 0 を返す（マスク処理）。
export function maskTokenCountForPublicOutput(value: number): number {
  return shouldExposeTokenUsage() ? value : 0;
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}
