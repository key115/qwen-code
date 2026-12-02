/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The most a gate probe prints in one run. A scheduled task's gate hands the
 * session the first 16 KiB of the probe's stdout and cuts the rest
 * (`CRON_GATE_OUTPUT_CAP_BYTES` in core's `services/cron-gate.ts`, not
 * imported here: it would load the gate runner into every probe run), and a
 * probe writes its cursor before it prints, so whatever the gate cut would be
 * lost for good. The probes stay within this budget and leave what does not
 * fit to their next run.
 */
// ゲートのプローブが一回に出力するバイト数の上限。
// 定期タスクのゲートがセッションに渡すのは標準出力の先頭16 KiB だけ（core の services/cron-gate.ts の `CRON_GATE_OUTPUT_CAP_BYTES`。
// 毎回ゲートランナーをロードしないよう、ここでは import しない）。
// プローブは出力前にカーソルを保存するので、ゲートに切り捨てられた部分は戻らない。
// プローブ自身が上限に収め、入らなかったものを次回に回す。
export const GATE_OUTPUT_BUDGET_BYTES = 12 * 1024;

/**
 * The UTF-8 size of `value` printed as one JSON line, as a gate hands it on:
 * a Managed automation sanitizes the output before it cuts it, writing each
 * `<` as `&lt;` (core's `sanitizeGateOutput`, which otherwise only removes
 * characters), so a body full of `<` grows fourfold past the cut.
 */
// ゲートが渡す形式に合わせた、`value` を一行の JSON にした際の UTF-8 バイト数。
// Managed の自動処理では切り詰める前に出力を無害化し、各 `<` を `&lt;` にする（core の `sanitizeGateOutput`。
// それ以外の処理は文字の除去だけ）。
// `<` が続く本文は四倍に膨らんで上限を超え得る。
export function jsonBytes(value: unknown): number {
  const line = JSON.stringify(value);
  const lessThan = line.match(/</g)?.length ?? 0;
  return Buffer.byteLength(line, 'utf8') + 3 * lessThan;
}
