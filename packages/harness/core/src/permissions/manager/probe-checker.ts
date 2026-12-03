/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { READ_FILE_TOOL_NAME } from '../../tools/tool-names.js';
import { createReadToolChecker } from '../../tools/tool-checkers/checkers/read-checker.js';
import {
  withToolLevelRules,
  type HostToolChecker,
} from '../../tools/tool-checkers/rule-precedence.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../tools/filesystem-permissions/internal-path-deps.js';

/**
 * Read 是否可读的探针：只回答「内部读会不会被拒」，永不弹窗。
 *
 * ask 原样返回（由调用方的 canPrompt:false 流程收敛成 deny），这样写前
 * 预读能区分「硬拒绝」与「本来要询问」，不会替真实写入提前拒掉一次本可
 * 弹窗的读取。yolo 下普通 ask 放行；显式 ask 规则保持询问语义。
 *
 * 日本語
 * Read（ファイル読み取り）が可能かを調べるプローブ（探針）。「内部的な読み取りが拒否されるか」
 * だけを答え、確認ダイアログは決して出さない。
 *
 * ask はそのまま返す（呼び出し側の canPrompt:false の流れで deny に収束させる）。こうすることで、
 * 書き込み前の事前読み取りが「明確な拒否」と「本来は確認するはずだった」を区別でき、
 * 本来ダイアログで許可を求められた読み取りを、実際の書き込みより先に拒否してしまうことがない。
 * yolo モードでは通常の ask は許可するが、明示的な ask ルールは確認の意味を保つ。
 *
 * 【補足】このファイルの役割: session-permission-manager.ts と global-checkers.ts から呼ばれ、
 * 「書き込み前に既存ファイルを読めるか」等をユーザーに尋ねずに判定するためのチェッカーを作る。
 * 処理の流れ:
 * 1. withToolLevelRules で Read ツールの通常チェッカーにツール単位のルール（allow/deny/ask）を重ねる
 * 2. 結果が ask 以外（allow/deny）ならそのまま返す
 * 3. ask の場合、その理由が「ask ルールに一致したから」か（explicitAsk）を確認する
 * 4. yolo モードかつ明示 ask ルールでなければ allow に変換、それ以外は ask のまま返す
 */
export function createNonInteractiveReadChecker(
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  const ruleCheckedRead = withToolLevelRules(
    READ_FILE_TOOL_NAME,
    createReadToolChecker(internalPaths),
  );
  return {
    async check(input, context) {
      const result = await ruleCheckedRead.check(input, context);
      if (result.kind !== 'ask') return result;
      const explicitAsk =
        result.reason.attribution.type === 'rule' &&
        result.reason.attribution.rule.ruleBehavior === 'ask';
      return context.mode === 'yolo' && !explicitAsk
        ? { kind: 'allow' }
        : result;
    },
  };
}
