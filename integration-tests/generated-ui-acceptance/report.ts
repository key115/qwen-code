/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Result types and the markdown rendering of an acceptance run. （受け入れテスト実行の結果型と、その Markdown 表示。） */
// 【補足】このファイルの役割: チェック結果（CheckResult）とケース結果（CaseResult）の型、
// および Markdown 表への変換。cases.ts がチェック結果を作り、live-case.ts / replay.ts がケース結果にまとめ、
// live.test.ts が renderMarkdown() でレポートを出力し、replay.test.ts が statusMap() で期待値と比較する。

export type CheckStatus = 'pass' | 'fail' | 'not-applicable';
// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
// 'not-applicable' は前提条件が満たせず判定できなかったチェック（README 参照）。

export interface CheckResult {
  /** Stable identifier, e.g. `bill.conserves-cents`. （安定した識別子。例: `bill.conserves-cents`。） */
  id: string;
  /** The #14019 requirement or acceptance line it covers, e.g. `R4`. （対応する #14019 の要件または受け入れ項目。例: `R4`。） */
  covers: string;
  status: CheckStatus;
  /** What was observed. Always set for `fail` and `not-applicable`. （観測された内容。`fail` と `not-applicable` では必ず設定される。） */
  detail?: string;
}

export interface CaseResult {
  case: string;
  /** Model identity, or `replay` for the deterministic reference documents. （モデルの識別名。決定的な参照ドキュメントを使う場合は `replay`。） */
  model: string;
  trial: number;
  /** Whether the model called `generated_ui_show` for the task. （タスクのためにモデルが `generated_ui_show` を呼んだかどうか。） */
  calledTool: boolean;
  /** `VIEW_ERROR` results the model received from `generated_ui_show`. （モデルが `generated_ui_show` から受け取った `VIEW_ERROR` 結果の数。） */
  viewErrors: number;
  /** Seconds from the first prompt to the first rendered card. （最初のプロンプトから最初のカード描画までの秒数。） */
  secondsToFirstCard?: number;
  checks: CheckResult[];
}

// 【補足】チェック ID → 状態 の平坦なマップを作る。ツール呼び出しの有無も `<ケース>.called-tool` として含める。
// replay.test.ts が、固定した期待値のマップと丸ごと比較するために使う。
export function statusMap(results: CaseResult[]): Record<string, CheckStatus> {
  const map: Record<string, CheckStatus> = {};
  for (const result of results) {
    map[`${result.case}.called-tool`] = result.calledTool ? 'pass' : 'fail';
    for (const check of result.checks) map[check.id] = check.status;
  }
  return map;
}

// 【補足】1 チェック = 1 行の Markdown 表を作る。detail 内の '|' はエスケープし、改行は空白にして
// 表が崩れないようにする。チェックが 1 件も無いケースは「カードが表示されなかった」fail 行として出す。
export function renderMarkdown(results: CaseResult[]): string {
  const lines = [
    '| Case | Model | Trial | Tool called | VIEW_ERROR | First card (s) | Check | Covers | Status | Detail |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const result of results) {
    for (const check of result.checks) {
      lines.push(
        `| ${result.case} | ${result.model} | ${result.trial} | ${result.calledTool ? 'yes' : 'no'} | ${result.viewErrors} | ${result.secondsToFirstCard ?? '—'} | ${check.id} | ${check.covers} | ${check.status} | ${(check.detail ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`,
      );
    }
    if (result.checks.length === 0) {
      lines.push(
        `| ${result.case} | ${result.model} | ${result.trial} | ${result.calledTool ? 'yes' : 'no'} | ${result.viewErrors} | — | — | — | fail | no card was shown |`,
      );
    }
  }
  return lines.join('\n') + '\n';
}
