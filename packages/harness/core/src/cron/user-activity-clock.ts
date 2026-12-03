/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process-level presence clock injected by the host.
 *
 * Turn submission is too coarse for a threshold of minutes. A `/loop` task
 * firing every five minutes means someone reading its output, typing nothing,
 * looks identical to someone who walked away — the submission clock only moves
 * when they send something. The TUI already keeps exactly the clock this needs,
 * updated on every real keypress with automated terminal responses and passive
 * cursor drift excluded.
 *
 * Injected rather than imported because that clock lives in the CLI package and
 * core cannot depend on it. Shared across sessions on purpose: a physical
 * keyboard belongs to the process, not to a conversation.
 * `CronManager.getUserIdleDurationMs` reads it first and falls back to that
 * session's own submission time.
 *
 * Hosts without a keyboard — headless, SDK, remote worker — register nothing and
 * keep the submission clock, which for them is the only interaction there is.
 *
 * 日本語
 * ホスト（CLI 等）から注入される、プロセス単位の「ユーザー在席（presence）クロック」。
 *
 * ターン送信時刻だけでは「数分」単位のしきい値判定には粗すぎる。例えば 5 分ごとに発火する
 * `/loop` タスクがあるとき、何も入力せずに出力を読んでいる人と、席を外した人は、送信時刻だけ
 * 見ると区別がつかない（送信時刻はメッセージを送ったときしか進まないため）。TUI はまさに必要な
 * クロックを既に持っており、実際のキー入力ごとに更新し、端末の自動応答やカーソルの受動的な
 * 移動は除外している。
 *
 * import ではなく注入（injection）にしているのは、そのクロックが CLI パッケージにあり、
 * core から CLI へは依存できないため（依存方向は CLI → core）。セッション間で共有するのは
 * 意図的で、物理キーボードは会話ではなくプロセスに属するからである。
 * `CronManager.getUserIdleDurationMs` はまずこれを読み、無ければそのセッション自身の
 * 送信時刻にフォールバックする。
 *
 * キーボードの無いホスト（headless、SDK、リモートワーカー）は何も登録せず、送信時刻の
 * クロックを使い続ける。それらにとってはそれが唯一のユーザー操作だからである。
 *
 * 【補足】このファイルの役割: Cron の「ユーザーが一定時間操作していなければ自動実行を
 * 控える／許す」といったアイドル判定のための最終操作時刻を、上位層から差し込む仕組み。
 * registerUserActivityClock はホスト（想定は CLI の TUI キー入力追跡）が呼ぶ入口で、
 * readUserActivityClock は cronManager.ts の getUserIdleDurationMs から読まれる。
 * 【注意】現時点のリポジトリ内では register を呼ぶ箇所はテスト以外に見当たらない
 * （その場合は常に未登録扱いで、送信時刻クロックが使われる）。
 * 値は「最後に操作した時刻（epoch ミリ秒）」を返す関数で、Java でいう Supplier<Long> に相当。
 */
let userActivityClock: (() => number | undefined) | undefined;

// 【補足】クロック関数を登録（undefined を渡すと解除）する。保持先はモジュールスコープ変数
// （Java の static フィールドに近い）で、プロセス内に 1 つだけ。
// 型 `(() => number | undefined) | undefined` は「number か undefined を返す関数、または未登録」。
export function registerUserActivityClock(
  clock: (() => number | undefined) | undefined,
): void {
  userActivityClock = clock;
}

/**
 * The host's answer, or undefined when no host registered a clock or the clock
 * has nothing to report.
 *
 * 日本語
 * ホストが返した値。ホストがクロックを登録していない場合や、クロックが報告すべき値を
 * 持たない場合は undefined。
 * 【補足】`userActivityClock?.()` はオプショナルチェーン呼び出しで、関数が undefined なら
 * 呼ばずに undefined を返す（Java の null チェック + 呼び出しを 1 式で書いたもの）。
 */
export function readUserActivityClock(): number | undefined {
  return userActivityClock?.();
}

/** Test-only. A test that registers a clock and does not clear it leaks it. */
// テスト専用。クロックを登録したテストがクリアし忘れると、他のテストに漏れて影響する。
export function resetUserActivityClockForTest(): void {
  userActivityClock = undefined;
}
