/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { sessionLogger } from '@qwen-code/core';
import type { ConfiguredStartupContext } from '../startupContext.js';

// 【補足】このファイルの役割: 設定完了後に「どの起動経路（route）に入ったか」を
// セッション診断ログ（sessionLogger）へ 'cli.route.entered' イベントとして記録する。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts と
// packages/harness/cli/src/startup/options/*.ts の各起動経路。

// 【補足】`A & { ... }` は交差型（intersection type）で、両方のプロパティを併せ持つ型。
// config は省略可能で、getSessionId だけ持っていればよい。

type RouteLogContext = Pick<
  ConfiguredStartupContext,
  'settings' | 'policy'
> & {
  config?: Pick<ConfiguredStartupContext['config'], 'getSessionId'>;
};

/** 记录已完成配置后实际进入的启动分支，关联到当前会话诊断日志。 */
// （上の中国語コメントの訳）設定完了後に実際に入った起動分岐を記録し、現在のセッションの
// 診断ログに関連付ける。
// 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文。
// セッション ID があるときだけ ids フィールドを付ける。
export function logRouteEntered(
  context: RouteLogContext,
  route: string,
): void {
  const sessionId = context.config?.getSessionId?.();
  const argv = context.settings?.argv;
  sessionLogger.event({
    level: 'info',
    kind: 'cli',
    type: 'cli.route.entered',
    ...(sessionId ? { ids: { session_id: sessionId } } : {}),
    data: {
      route,
      mode: context.policy?.mode.kind,
      input_format: argv?.inputFormat,
      output_format: argv?.outputFormat,
    },
  });
}
