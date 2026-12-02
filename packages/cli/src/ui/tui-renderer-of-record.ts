/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話セッションで「実際に起動できた」TUI レンダラー（ink か opentui）を
// モジュールスコープの変数 1 つで記録する小さなレジストリ。
// - 書き込み: packages/cli/src/llm.tsx の起動処理が、OpenTUI の起動成功時に 'opentui'、
//   ink で起動したときに 'ink' を setTuiRendererOfRecord() で記録する。
// - 読み出し: packages/cli/src/ui/systemInfo.ts が /about や /bug の診断情報を作るときに
//   getTuiRendererOfRecord() で参照する。
// 【補足】ESM のモジュールはプロセス内で 1 回だけ評価されるため、`let` 変数は Java の static
// フィールドのようにプロセス全体で共有されるシングルトン状態として働く。
import type { TuiRendererChoice } from './opentui/renderer-selection.js';

/**
 * The renderer that actually mounted for this interactive session.
 *
 * `selectTuiRenderer` only decides eligibility; a requested OpenTUI can still
 * fail to import or boot and fall back to ink without the environment changing.
 * The entry records the renderer that successfully started here so diagnostics
 * (`/about`, `/bug`) report the session that is really running, not the one
 * that was requested.
 *
 * 日本語
 * この対話セッションで実際にマウントされた（起動に成功した）レンダラー。
 *
 * `selectTuiRenderer` は「使ってよいか」を判定するだけで、OpenTUI を要求しても、
 * import や起動に失敗して環境変数などはそのままに ink へフォールバックすることがある。
 * そこで起動処理（エントリ）はここで実際に起動できたレンダラーを記録し、診断（`/about`、`/bug`）が
 * 要求されたレンダラーではなく本当に動いているセッションを報告できるようにする。
 * 【補足】undefined は「まだ記録されていない」（非対話モードや起動前）を表す。
 */
let rendererOfRecord: TuiRendererChoice | undefined;

// 【補足】起動に成功したレンダラーを記録する。packages/cli/src/llm.tsx から呼ばれる。
export function setTuiRendererOfRecord(renderer: TuiRendererChoice): void {
  rendererOfRecord = renderer;
}

// 【補足】記録済みのレンダラーを返す（未記録なら undefined）。packages/cli/src/ui/systemInfo.ts から呼ばれる。
export function getTuiRendererOfRecord(): TuiRendererChoice | undefined {
  return rendererOfRecord;
}
