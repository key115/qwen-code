/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createPermissionModes } from '../permissions/manager/permission-manager.js';
import type { ModeResolveContext } from '../permissions/manager/types.js';
import type { HostToolChecker } from '../tools/tool-checkers/rule-precedence.js';

// 【補足】このファイルの役割: ツール個別の権限チェッカー（HostToolChecker）のテストで、
// 「ask（ユーザー確認）」になった結果を本物の権限モード（default / acceptEdits / auto など）の定義に通し、
// 最終的に allow / deny / ask のどれになるかまで検証できるようにするラッパー。
// 利用元: src/permissions/manager/permission-modes.test.ts など。

// 【補足】ルールが空（allow/deny/ask すべて空）の最小構成で、本物の権限モード定義一式を作っておく。
// モジュール読み込み時に 1 回だけ作り、各呼び出しで使い回す。
const modes = createPermissionModes({
  getRules: () => ({ allow: {}, deny: {}, ask: {} }),
  getModeRestriction: () => undefined,
  dispose: () => {},
});

/** Run existing checker fixtures through the real Permission mode definitions. （既存のチェッカーのフィクスチャを、本物の権限モード定義に通して実行する） */
// 【補足】処理の流れ:
//   1. 元のチェッカーで判定する。結果が 'ask' 以外（allow / deny 確定）ならそのまま返す。
//   2. 'ask' の場合だけ、ctx.mode に対応するモードの resolve() に渡し、モードごとの最終判断を得る
//      （例: acceptEdits モードで編集系なら許可、など）。
// options の Pick<...> は ModeResolveContext から 2 つのプロパティだけを抜き出した型（TypeScript のユーティリティ型）。
export function checkInPermissionMode(
  checker: HostToolChecker,
  options: Pick<
    ModeResolveContext,
    'coveredByAcceptEdits' | 'autoClassifier'
  > = {},
): HostToolChecker {
  return {
    async check(input, ctx) {
      const result = await checker.check(input, ctx);
      if (result.kind !== 'ask') return result;
      return modes[ctx.mode].resolve(result, {
        ...options,
        mode: ctx.mode,
        toolName: 'TestTool',
        input,
        rules: ctx.rules,
        agentId: ctx.agentId,
        signal: ctx.signal,
        toolCheckContext: ctx,
      });
    },
  };
}
