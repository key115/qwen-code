/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルツール（packages/core/src/tools/shell.ts）の実行結果を
// UI・SDK・フックへ渡すための構造化された表示形式 ShellResultDisplay と、その型ガード・変換ヘルパー。
// 主な利用元: packages/core/src/hooks/hookEventHandler.ts（isShellResultDisplay）、
// packages/core/src/services/chatRecordingService.ts（shellResultText）、
// packages/core/src/services/container-execution-environment.ts、packages/cli の export 処理など。
// 型定義は sdk-typescript / web-shell 側にも同じ形のものがあり、wire 上の契約になっている。

// 【補足】シェル実行結果の表示データ。type と version で形式を識別する（判別用のタグ）。
// - text: モデル/UI 向けに整形済みのテキスト、output: コマンドの生出力
// - exitCode / signal / pid: 取得できなければ null
// - outcome: 完了・失敗・キャンセル・タイムアウトのいずれか
// - notices: 付随する通知文、truncated: 出力が切り詰められたか、outputFiles: 出力を保存したファイル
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

// 【補足】型ガード（type guard）: 戻り値型 `value is ShellResultDisplay` により、true を返した分岐では
// TypeScript が value を ShellResultDisplay として扱える（Java の instanceof 後の自動キャストに近いが、
// 実行時のクラス情報が無いので各フィールドを手作業で検査する）。
// 配列長（notices / outputFiles は 32 件まで）や合計文字数（directory + outputFiles で 8192 文字まで）にも
// 上限を設け、異常に大きな値を弾く。【推測】永続化データや外部（SDK 経由）から来た値も受けるための防御。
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

// 【補足】結果に含まれるテキスト系フィールド（output / text / error / notices）すべてに map 関数を適用した
// 新しいオブジェクトを返す（入力は変更しない）。map が値を変えた場合（例: 表示用の長さ制限での
// 切り詰め）は truncated を true にする。`||=` は左辺が偽のときだけ代入する論理代入演算子。
// パス系（directory / outputFiles）は変換対象外でそのままコピーする。
// 呼び出し元: packages/core/src/utils/toolResultDisplayCompaction.ts、
// packages/cli/src/acp-integration/session/acp-tool-result-text-projection.ts など。
export function mapShellResultText(
  result: ShellResultDisplay,
  map: (text: string) => string,
): ShellResultDisplay {
  let truncated = result.truncated;
  const apply = (value: string) => {
    const next = map(value);
    truncated ||= next !== value;
    return next;
  };
  return {
    type: result.type,
    version: result.version,
    directory: result.directory,
    exitCode: result.exitCode,
    signal: result.signal,
    pid: result.pid,
    outcome: result.outcome,
    outputFiles: [...result.outputFiles],
    output: apply(result.output),
    text: apply(result.text),
    error: result.error === null ? null : apply(result.error),
    notices: result.notices.map(apply),
    truncated,
  };
}

// 【補足】ツール結果の表示値（returnDisplay）からテキストを取り出す。文字列ならそのまま、
// ShellResultDisplay なら text フィールド、それ以外は undefined。
// 旧形式（文字列）と新形式（構造化）の両方を扱うための互換ヘルパー。
export function shellResultText(value: unknown): string | undefined {
  return typeof value === 'string'
    ? value
    : isShellResultDisplay(value)
      ? value.text
      : undefined;
}
