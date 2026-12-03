/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission checks for creating and cancelling scheduled prompts.
 *
 * The baseline has no permission self-check for either tool, so this aligns
 * with it: absent a rule the call runs silently. Rules still apply, so a user
 * can deny or ask for one. Listing the entries is session-local and lives
 * with the default checkers.
 *
 * 日本語
 * スケジュール実行するプロンプト（cron エントリー）の作成・取り消しの権限チェック。
 *
 * 基準となる実装（baseline）はどちらのツールにも権限の自己チェックを持たないので、それに合わせる:
 * ルールがなければ確認なしで実行する。ルールは適用されるので、ユーザーは deny や ask を指定できる。
 * エントリーの一覧表示はセッション内で完結するので、既定チェッカー（default-checker.ts）側にある。
 *
 * 【補足】このファイルの役割: CronCreate / CronDelete 用のチェッカーを alwaysAllowChecker() で作り、
 * 決定ポイントだけツールごとに分ける。checker-registry.ts で登録される。
 */

import { alwaysAllowChecker, type HostToolChecker } from '../rule-precedence.js';

export function createCronCreateToolChecker(
  toolName: string,
): HostToolChecker {
  return alwaysAllowChecker(toolName, 'cron_create_default.allow');
}

export function createCronDeleteToolChecker(
  toolName: string,
): HostToolChecker {
  return alwaysAllowChecker(toolName, 'cron_delete_default.allow');
}
