/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Internal experiment for #13004: after an extraction that read memory and
 * saved nothing, skip up to N following turns. Off (0) unless set; not a user
 * setting until paired runs show no missed or late memories.
 *
 * Like recall-experiment.ts, this module has no imports so the flag name has
 * exactly one definition.
 *
 * 日本語
 * #13004 向けの内部実験です。メモリを読んだうえで何も保存しなかった抽出の後、続く最大 N ターンの
 * 抽出をスキップします。設定されない限り無効（0）です。比較実行（paired runs）でメモリの取りこぼしや
 * 遅れが無いと確認できるまでは、ユーザー向けの設定にはしません。
 *
 * recall-experiment.ts と同様に、このモジュールは何も import しないので、フラグ名の定義が
 * ただ 1 か所に保たれます。
 *
 * 【補足】このファイルの役割: 自動メモリ抽出（extract）を「毎ターン実行するか、スキップするか」を決める
 * 定数と環境変数の読み取り関数をまとめる。主な利用者: packages/core/src/memory/manager.ts（スキップ判定）、
 * packages/core/src/core/client.ts（抽出用の履歴末尾の切り出し）、packages/cli/src/config/shared-env-keys.ts（環境変数名の共有）。
 */
export const EXTRACT_NOOP_SKIP_TURNS_ENV =
  'QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS';

export const MAX_EXTRACT_NOOP_SKIP_TURNS = 3;

/**
 * The extractor reads the last 40 curated history entries captured after the
 * turn (`captureCacheSafeParams`), not the cursor's unprocessed slice. Named
 * once here so the capture site and the cadence gates cannot drift apart.
 *
 * 日本語
 * 抽出器（extractor）は、カーソルが指す未処理分ではなく、ターン後に取得した整形済み（curated）履歴の
 * 末尾 40 件（`captureCacheSafeParams`）を読みます。取得箇所と実行間隔の判定（cadence gate）がずれないよう、
 * ここで一度だけ名前を付けて定義します。
 */
export const EXTRACT_TAIL_ENTRIES = 40;

/**
 * A skip is safe only while every unprocessed entry stays inside the next
 * run's tail, so a skip needs at most half of it pending. The guard counts
 * raw entries, which are never fewer than curated ones, so it errs toward
 * running. It is checked at skip time only: a following turn that adds more
 * entries than the remaining room can still push a skipped turn out of the
 * next run's tail. The next extraction supplements its tail with the part of
 * that skipped slice the captured tail no longer holds, so skipped entries
 * remain visible — once, not twice.
 *
 * 日本語
 * スキップが安全なのは、未処理のエントリがすべて次回実行の末尾範囲（tail）に収まる間だけです。
 * そのため、スキップできるのは保留中が末尾範囲の半分以下のときに限ります。このガードは生（raw）の
 * エントリ数を数えます。生のエントリ数は整形済みの件数より少なくなることはないので、判定は「実行する」側に
 * 倒れます。確認はスキップする時点でしか行いません。後続のターンが残りの余裕より多くのエントリを追加すると、
 * スキップしたターンが次回実行の末尾範囲から押し出されることはあり得ます。次回の抽出では、取得した末尾範囲に
 * もう含まれていない、スキップ済み部分を末尾範囲に補います。こうしてスキップしたエントリは
 * 二重ではなく、ちょうど一度だけ見えるようになります。
 */
export const EXTRACT_CADENCE_MAX_PENDING_ENTRIES = EXTRACT_TAIL_ENTRIES / 2;

// 【補足】環境変数 QWEN_CODE_MEMORY_EXTRACT_NOOP_SKIP_TURNS を読み、スキップするターン数を返す。
// 未設定・空・非負整数以外は 0（無効）とし、値は MAX_EXTRACT_NOOP_SKIP_TURNS（3）で頭打ちにする。
export function getExtractNoopSkipTurns(): number {
  const raw = process.env[EXTRACT_NOOP_SKIP_TURNS_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 0;
  return Math.min(Number(raw), MAX_EXTRACT_NOOP_SKIP_TURNS);
}
