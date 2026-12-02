/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MAX_STATUS_BYTES,
  sandboxStatusError,
  type SandboxStatus,
} from './sandbox-status.js';

// 【補足】このファイルの役割: bwrap の --json-status-fd から届いた JSON 行（wire）を解析し、
// 「実行対象が確かに実行されて終了したか」を SandboxStatus として判定する。
// 呼び出し元: packages/core/src/sandbox/bwrap-relay.ts（bwrap 終了時）。共通の型・上限値・エラー生成は sandbox-status.ts にあり、
// ここでは後方互換のため再エクスポートしている。
// 設計方針: 確証が無い限り 'confirmed'（成功確認）にも「未実行」にもせず 'unconfirmed'（不明）とする。
// 不明な実行を自動リトライすると、副作用のあるコマンドを二重実行しかねないため。
export type BwrapStatus = SandboxStatus;
export { MAX_STATUS_BYTES, sandboxStatusError };
export type { SandboxStatus };

// 【補足】bwrap の状態ストリームを判定する。wire は改行区切りの JSON 行、exitCode はリレーが観測した bwrap の終了コード。
// 判定の順序:
// 1. 上限超過または改行で終わらない（途中で切れた）→ 不明。
// 2. 入力ブリッジ（qwen-landlock-run --relay-stdin）が stdin 中継の準備に失敗した行のみ ＋ 終了コード 125
//    → bwrap を起動していないので未実行が確定（payloadExitObserved: false）。
// 3. 入力ブリッジの中継失敗を表す 'stdio-failed' 行がある → 不明（exit-code 記録があれば「実行対象は終了した」ことだけ付記）。
//    （これらの状態行は packages/core/vendor/landlock-run/src/stdio-relay.h が fd 3 に書き出す）
// 4. ちょうど 2 行（child-pid 行と exit-code 行）で、exit-code がリレーの観測値と一致 → confirmed。
// 5. それ以外 → 不明（exit-code 記録の有無を payloadExitObserved に付記）。
export function parseBwrapStatus(
  wire: string,
  exitCode: number | null,
): SandboxStatus {
  if (Buffer.byteLength(wire) > MAX_STATUS_BYTES || !wire.endsWith('\n')) {
    return { state: 'unconfirmed' };
  }
  if (wire === '{"state":"stdio-setup-failed"}\n' && exitCode === 125)
    return { state: 'unconfirmed', payloadExitObserved: false };
  // Whether the wire carries any well-formed bwrap exit-code record,
  // independent of correlation — bwrap only emits it once the payload is
  // past exec, so its presence is proof the payload process ran to an exit.
  //
  // 日本語
  // 個々の対応関係にかかわらず、正しい形式の bwrap の終了コード記録がデータに含まれるかを示します。
  // bwrap がその記録を出すのは実行対象が exec を通過した後だけなので、
  // 記録があれば実行対象のプロセスが起動し、終了まで到達した証拠になります。
  const payloadExitObserved = wire
    .trim()
    .split('\n')
    .some((line) => {
      try {
        const record = JSON.parse(line) as Record<string, unknown>;
        const code = record['exit-code'];
        return (
          typeof code === 'number' &&
          Number.isInteger(code) &&
          code >= 0 &&
          code <= 255
        );
      } catch {
        return false;
      }
    });
  if (
    wire
      .trim()
      .split('\n')
      .some((line) => {
        try {
          return (
            (JSON.parse(line) as Record<string, unknown> | null)?.['state'] ===
            'stdio-failed'
          );
        } catch {
          return false;
        }
      })
  ) {
    return payloadExitObserved
      ? { state: 'unconfirmed', payloadExitObserved: true }
      : { state: 'unconfirmed' };
  }
  try {
    const lines = wire.trim().split('\n');
    if (lines.length !== 2)
      return { state: 'unconfirmed', payloadExitObserved };
    const initial = JSON.parse(lines[0]) as Record<string, unknown>;
    const final = JSON.parse(lines[1]) as Record<string, unknown>;
    const pid = initial['child-pid'];
    const code = final['exit-code'];
    if (
      typeof pid === 'number' &&
      Number.isInteger(pid) &&
      pid > 0 &&
      typeof code === 'number' &&
      Number.isInteger(code) &&
      code >= 0 &&
      code <= 255 &&
      code === exitCode
    ) {
      return { state: 'confirmed', exitCode: code };
    }
  } catch {
    // A partial or incompatible status stream cannot prove successful exec.
    //
    // 日本語
    // 不完全または互換性のない状態ストリームでは、exec の成功を証明できません。
  }
  return { state: 'unconfirmed', payloadExitObserved };
}
