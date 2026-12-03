/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One log line per tool check, at the outermost wrapper of every assembled
 * checker — main map, eager MCP, and each fork's restricted map. Forks enter
 * the check table differently, so the label names where the check happened;
 * reading the run log is enough to regress the fork permission surfaces.
 *
 * Only the verdict shape is logged (kind, decision point, attribution kind,
 * and the rule as written when a rule decided) — never the tool input.
 *
 * 日本語
 * 組み立て済みのすべてのチェッカー（メインのマップ、eager MCP、各フォークの制限付きマップ）の
 * 一番外側のラッパーで、ツールチェック 1 回につき 1 行のログを出す。フォーク（fork）はチェック表への
 * 入り方がそれぞれ異なるため、ラベルでどこでチェックが行われたかを示す。実行ログを読むだけで、
 * フォークの権限まわりの挙動を回帰確認（regress）できる。
 *
 * ログに出すのは判定の形だけ（kind、決定ポイント decisionPoint、帰属 attribution の種類、
 * ルールが決めた場合はそのルールの記述）で、ツールの入力そのものは決して出さない。
 */

import { runLogger } from '../../utils/runLogger.js';
import type { HostToolChecker } from './rule-precedence.js';

// 【補足】このファイルの役割: withCheckLog() はチェッカー（HostToolChecker）を包むデコレータ。
// 本来のチェックをそのまま呼び、結果を runLogger に `[permission-check] ...` 形式で 1 行記録して
// 結果を素通しで返す（判定は一切変えない）。呼び出し元は checker-registry.ts の register()
// （label = `main <ツール名>`）や fork-restrictions.ts など。入力を出さないのは、コマンドや
// ファイル内容に秘密情報が含まれ得るため。
// 出力の形（例）: `[permission-check] main Bash mode=default → ask point=<決定ポイント> attribution=rule rule="Bash(git:*)"`

export function withCheckLog(
  label: string,
  checker: HostToolChecker,
): HostToolChecker {
  return {
    async check(input, ctx) {
      const result = await checker.check(input, ctx);
      // 【補足】決定ポイントは結果の kind で格納場所が違う。ask なら reason.decisionPoint、
      // allow/deny なら extra?.decisionPoint（extra は省略可能なので ?. で安全に読む）。
      const point =
        result.kind === 'ask'
          ? result.reason.decisionPoint
          : result.extra?.decisionPoint;
      const attribution =
        result.kind === 'ask' ? result.reason.attribution.type : undefined;
      const rule =
        result.kind === 'ask' && result.reason.attribution.type === 'rule'
          ? result.reason.attribution.rule
          : undefined;
      const ruleText = rule
        ? rule.ruleValue.ruleContent === undefined
          ? rule.ruleValue.toolName
          : `${rule.ruleValue.toolName}(${rule.ruleValue.ruleContent})`
        : undefined;
      runLogger.log(
        `[permission-check] ${label} mode=${ctx.mode} → ${result.kind}` +
          (point ? ` point=${point}` : '') +
          (attribution ? ` attribution=${attribution}` : '') +
          (ruleText ? ` rule=${JSON.stringify(ruleText)}` : ''),
      );
      return result;
    },
  };
}
