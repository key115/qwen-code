/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Resolve the review effort for a capture command's plan — with the orchestrator
// taken OUT of the threading loop.
//
// The effort reaches every consumer (roster, check-coverage, compose-review) as
// `plan.effort`, which the capture commands (`capture-local`, `plan-diff`,
// `fetch-pr`) write. They learn it from `--effort <level>`, and the skill tells the
// orchestrator to pass the level `parse-args` resolved. But that is a *value the
// model must copy from one file into a flag*, and measured, it does not reliably
// happen: a `/review --effort medium` local run had the orchestrator omit the flag,
// so `plan.effort` was absent and the roster safe-fell-back to the FULL set — the
// user asked for the reduced medium roster and silently got every agent (6a/6b/6c
// included; 6d needs a PR identity, which a local run has none of). The fix is
// deterministic: when `--effort` is not given, read the level `parse-args`
// already wrote to its conventional report. No model action required.
// レビューの計画に記録する作業量を、オーケストレーターが転記する手順を介さずに決める。
// roster、check-coverage、compose-review は `capture-local`、`plan-diff`、`fetch-pr` が書いた `plan.effort` を参照する。
// 従来はスキルの指示に従い、モデルが parse-args の出力から `--effort <level>` へ値を写す必要があった。
// 実測ではローカルの `/review --effort medium` でこのフラグが抜け、plan.effort が未設定になり、安全側の既定として全エージェントが動いた。
// 利用者は縮小した medium の編成を求めたのに、知らされないまま全エージェント（6a/6b/6c も含む。6d はローカル実行にない PR 識別情報が必要）が使われた。
// 修正は決定的な方法で行う: --effort が省略されれば、parse-args が標準のレポートに保存したレベルを直接読む。モデル側の操作は不要。

// 【補足】このファイルの役割: `qwen review` サブコマンド群のうち、差分を取り込んで
// レビュー計画（plan）を書く 3 つのコマンドが共通で使う「作業量（effort）」の決定ロジック。
// - 呼び出し元: packages/cli/src/commands/review/capture-local.ts、plan-diff.ts、fetch-pr.ts
//   （いずれも `...planEffortField(args.effort)` で plan オブジェクトへ展開する）
// - 読み取るファイル: lib/paths.ts の PARSE_ARGS_REPORT（parse-args.ts が `--out` で書く JSON）
// - 有効なレベルの集合: parse-args.ts の EFFORT_LEVELS
// LLM（オーケストレーター）にフラグを転記させる代わりに、決定的なコードで値を引き継ぐのが設計意図。

import { readFileSync } from 'node:fs';
import { writeStderrLine } from '../../../utils/stdioHelpers.js';
import { PARSE_ARGS_REPORT } from './paths.js';
import { EFFORT_LEVELS } from '../parse-args.js';
import type { ReviewEffort } from '../parse-args.js';

/**
 * The effort to record in a capture command's plan. An explicit `--effort` wins;
 * otherwise fall back to the level `parse-args` resolved (read from
 * `PARSE_ARGS_REPORT`, relative to the same CWD the skill wrote it in). `undefined`
 * when neither is available — the roster then fail-safes to the full set, exactly as
 * before, so a missing report never *reduces* coverage.
 */
// 作成するレビュー計画に記録する作業量。
// 明示した `--effort` を優先し、それ以外ではスキルがレポートを書いたのと同じ cwd を基準に `PARSE_ARGS_REPORT` から parse-args の値を読む。
// どちらもなければ undefined とし、従来どおり全エージェントを使う。
// レポートの欠落で確認範囲が狭まることはない。
export function resolveEffort(
  explicit: string | undefined,
): ReviewEffort | undefined {
  if (explicit && EFFORT_LEVELS.has(explicit)) return explicit as ReviewEffort;

  // 【補足】優先順位: (1) 有効な `--effort` 値 → (2) parse-args レポート内の effort → (3) undefined。
  // 不正な `--effort` 値は無視されて (2) に進む。`as ReviewEffort` は TypeScript の型アサーション
  // （Java のキャストに近いが実行時チェックはしない）で、直前の EFFORT_LEVELS.has() が実質の検証。
  try {
    const parsed = JSON.parse(readFileSync(PARSE_ARGS_REPORT, 'utf8')) as {
      effort?: unknown;
    };
    if (typeof parsed.effort === 'string' && EFFORT_LEVELS.has(parsed.effort)) {
      return parsed.effort as ReviewEffort;
    }
  } catch {
    /* no report, or unreadable/unparseable — undefined (roster fail-safe to full) */
    // レポートがない、読めない、または解析できない場合は undefined。
    // 安全側の既定として全エージェントを使う。
  }
  return undefined;
}

/**
 * The resolved effort shaped for spreading into a capture command's plan:
 * `{ effort }` when a level resolves, `{}` otherwise (roster fail-safes to full).
 * The three capture commands spread this verbatim, so the conditional spread lives
 * here once rather than being re-spelled at each call site.
 */
// 作成する計画にそのまま展開できる作業量の情報。
// レベルが決まれば `{ effort }`、決まらなければ `{}` として全エージェントを使う。
// 三つのコマンドが同じ値を展開し、条件分岐を各所で書き直さずに済む。
export function planEffortField(explicit: string | undefined): {
  effort?: ReviewEffort;
} {
  const effort = resolveEffort(explicit);

  // 【補足】空オブジェクト `{}` を返すと、呼び出し側のスプレッド構文 `...planEffortField()` は
  // 何もプロパティを追加しない。つまり plan.effort キー自体が存在しない状態になる。
  if (!effort) return {};
  // The fallback this PR adds is silent by nature — name the resolved level and
  // where it came from so a review that ran at an unexpected effort is one stderr
  // line to diagnose, not a hunt for the parse-args report. Quiet when nothing
  // resolves: the full-roster fail-safe is the long-standing default, not news.
  // この PR で追加した代替経路は、何も知らせなければ分からない。
  // 決まった作業量と値の取得元を標準エラーに一行出し、想定外のレベルで動いたときに parse-args のレポートを探し回らず診断できるようにする。
  // 何も決まらず従来の既定どおり全員を使う場合は出力しない。
  writeStderrLine(
    `effort: ${effort} (from ${
      explicit && EFFORT_LEVELS.has(explicit) ? '--effort' : 'parse-args report'
    })`,
  );
  return { effort };
}
