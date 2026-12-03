/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Browser-safe runtime guard for `ShellResultDisplay` matching
 * `@qwen-code/qwen-code-core/shellResult` so shared tool-output renderers do
 * not pull `@qwen-code/sdk/daemon` into the managed-only bundle.
 *
 * 日本語
 * `@qwen-code/qwen-code-core/shellResult` と同じ形の `ShellResultDisplay` を判定する、
 * ブラウザで安全に使える実行時ガード。共有のツール出力レンダラーが、managed 専用バンドルに
 * `@qwen-code/sdk/daemon` を取り込まずに済むようにするために、ここで型と判定を複製している。
 *
 * 【補足】このファイルの役割: シェルツール（run_shell_command 等）の実行結果を、ツール呼び出しの
 * 表示データ（unknown 型）から安全に取り出すための型定義と型ガード。
 * 呼び出し元: components/messages/tools/ShellToolOutput.tsx、ToolDetailsContext.tsx、
 * components/artifacts/tool-call-content.tsx。判定に通れば専用のシェル結果 UI で描画する。
 */
export interface ShellResultDisplay {
  type: 'shell_result';
  version: 1;
  text: string;
  output: string;
  directory: string;
  exitCode: number | null;
  signal: number | null;
  pid: number | null;
  error: string | null;
  outcome: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  notices: string[];
  truncated: boolean;
  outputFiles: string[];
}

// 【補足】型ガード（type guard）: 戻り値の型 `value is ShellResultDisplay` により、true を返した後の
// 呼び出し側では value を ShellResultDisplay 型として扱える（Java の instanceof 後のキャストに相当するが、
// こちらはフィールドを 1 つずつ手で検査する）。サーバー由来の信頼できないデータなので、
// 型だけでなく上限も確認する:
//   - exitCode / signal / pid は null か安全な整数
//   - outcome は 4 種類のいずれか
//   - notices / outputFiles は最大 32 件の文字列配列
//   - directory と outputFiles の合計文字数は 8192 以下（巨大データによる描画負荷を防ぐ【推測】）
export function isShellResultDisplay(
  value: unknown,
): value is ShellResultDisplay {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v['type'] === 'shell_result' &&
    v['version'] === 1 &&
    typeof v['text'] === 'string' &&
    typeof v['output'] === 'string' &&
    typeof v['directory'] === 'string' &&
    ['exitCode', 'signal', 'pid'].every(
      (k) =>
        v[k] === null ||
        (typeof v[k] === 'number' && Number.isSafeInteger(v[k])),
    ) &&
    (v['error'] === null || typeof v['error'] === 'string') &&
    typeof v['outcome'] === 'string' &&
    ['completed', 'failed', 'cancelled', 'timed_out'].includes(v['outcome']) &&
    typeof v['truncated'] === 'boolean' &&
    Array.isArray(v['notices']) &&
    v['notices'].length <= 32 &&
    v['notices'].every((s) => typeof s === 'string') &&
    Array.isArray(v['outputFiles']) &&
    v['outputFiles'].length <= 32 &&
    v['outputFiles'].every((s) => typeof s === 'string') &&
    v['directory'].length +
      (v['outputFiles'] as string[]).reduce((n, s) => n + s.length, 0) <=
      8192
  );
}
