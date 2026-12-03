/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 开放 headless 会话在 open 之后、initialize 之前的通用装配：fast hooks。
 * 认证、进程身份等产品能力由产品会话实现自行组合。
 *
 * 日本語
 * headless セッションで、open（セッション生成）の後・initialize（初期化）の前に行う共通の組み立て処理。
 * 現在の内容は「fast hooks（高速フックモード）」の適用のみ。
 * 認証やプロセスの識別情報といった製品固有の機能は、各製品のセッション実装が自分で組み合わせる。
 */

// 【補足】このファイルの役割: headless 起動時の共通準備（prepareHeadlessSession）を提供する。
// 呼び出し元は headlessSession.ts の HeadlessSession.openSession()。
// fast hooks モードが有効なら、そのセッションの Config でユーザー定義フックをすべて無効化し、
// フック実行の待ち時間なしで素早く結果を返せるようにする。

import {
  BRAND_FIXED_ENV_PREFIX,
  type Config,
  runLogger,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import { isEnvTruthy } from '../ink/stubs/envUtils.js';

// 【補足】環境変数名はブランドごとの固定接頭辞（既定は QWEN_、core/src/config/brand.ts）＋ HEADLESS_FAST_HOOKS。
const HEADLESS_FAST_HOOKS_ENV = `${BRAND_FIXED_ENV_PREFIX}HEADLESS_FAST_HOOKS`;

export interface HeadlessStartupOptions {
  readonly config: Config;
  readonly settings: LoadedSettings;
  readonly cliArgs: CliArgs;
}

export async function prepareHeadlessSession(
  options: HeadlessStartupOptions,
): Promise<void> {
  applyFastHooks(options.config, options.settings, options.cliArgs);
}

// 【補足】fast hooks を有効にする条件は次のいずれか（OR）:
//   1. CLI 引数 --headless-fast-hooks（cliArgs.headlessFastHooks）が true
//   2. 環境変数 HEADLESS_FAST_HOOKS_ENV が真値
//   3. 設定 hooksConfig.headlessFastMode が true
// どれも当てはまらなければ何もしない。有効なら config.setAllHooksDisabled(true) で全フックを止め、
// 運用ログに警告を残す（フックが動かない理由を後から追えるようにするため）。
function applyFastHooks(
  config: Config,
  settings: LoadedSettings,
  cliArgs: CliArgs,
): void {
  if (
    cliArgs.headlessFastHooks !== true &&
    !isEnvTruthy(HEADLESS_FAST_HOOKS_ENV) &&
    settings.merged.hooksConfig.headlessFastMode !== true
  ) {
    return;
  }
  config.setAllHooksDisabled(true);
  runLogger.warn(
    '[hooks] Headless fast hook mode enabled; user hooks are disabled for this headless session.',
  );
}
