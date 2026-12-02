import type { CSSProperties } from 'react';

// 【補足】このファイルの役割: 実行中のシェルツールが送ってくる「ライブ出力」（ANSI 色付きの
// 端末出力をトークン化したもの）を検証し、React で描画できるスタイル付きセグメント列に変換する。
// - 呼び出し元: messages/tools/ShellToolOutput.tsx（実行中の出力表示）、
//   artifacts/tool-call-content.tsx（ライブ出力のテキスト化）。
// - 入力（tool.rawOutput）はサーバーから届く信頼できない unknown 値なので、想定外の形なら
//   null を返して呼び出し側に「ライブ出力ではない」と判断させる。

// 【補足】表示の 1 断片。text と、色・太字などの CSS スタイル（インラインスタイル）を持つ。
interface ShellSegment {
  text: string;
  style?: CSSProperties;
}

// 【補足】解析結果。segments は表示用断片、timeoutMs はコマンドのタイムアウト、
// totalLines / totalBytes はこれまでの出力の総行数・総バイト数（進捗表示用）。
export interface ShellLiveOutput {
  segments?: ShellSegment[];
  timeoutMs?: number;
  totalLines?: number;
  totalBytes?: number;
}

// 【補足】型ガード（type guard）。戻り値型 `value is Record<...>` により、true を返した分岐内では
// TypeScript が value をオブジェクトとして扱える（Java の instanceof 後のキャスト不要に近い）。
// 配列と null は除外する（typeof [] / typeof null はどちらも 'object' になるため）。
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】処理の流れ:
// 1. オブジェクトでなければ null
// 2. 既知のキー（ansiOutput / timeoutMs / totalLines / totalBytes）以外を含めば null
//    （シェルの最終結果など別形式の rawOutput を誤ってライブ出力と解釈しないための厳格チェック）
// 3. 数値項目は有限かつ 0 以上のものだけ採用
// 4. ansiOutput（行の配列、各行はトークン配列）をセグメントに平坦化し、行の間に '\n' を挟む
// 5. トークンの色は `#rrggbb` 形式のみ許可（CSS インジェクション防止）。inverse（反転表示）なら
//    前景色と背景色を入れ替え、未指定側はテーマの CSS 変数で補う。
export function parseShellLiveOutput(value: unknown): ShellLiveOutput | null {
  if (!record(value)) return null;
  if (
    Object.keys(value).some(
      (key) =>
        !['ansiOutput', 'timeoutMs', 'totalLines', 'totalBytes'].includes(key),
    )
  )
    return null;
  const number = (key: string) =>
    typeof value[key] === 'number' &&
    Number.isFinite(value[key]) &&
    value[key] >= 0
      ? value[key]
      : undefined;
  const progress: ShellLiveOutput = {
    timeoutMs: number('timeoutMs'),
    totalLines: number('totalLines'),
    totalBytes: number('totalBytes'),
  };
  if (!Array.isArray(value.ansiOutput)) return null;
  const segments: ShellSegment[] = [];
  for (const [index, line] of value.ansiOutput.entries()) {
    if (!Array.isArray(line)) return null;
    if (index > 0) segments.push({ text: '\n' });
    for (const token of line) {
      if (!record(token) || typeof token.text !== 'string') return null;
      const color = (v: unknown) =>
        typeof v === 'string' && /^#[\da-f]{6}$/i.test(v) ? v : undefined;
      const fg = color(token.fg),
        bg = color(token.bg);
      segments.push({
        text: token.text,
        style: {
          color: token.inverse === true ? (bg ?? 'var(--background)') : fg,
          backgroundColor:
            token.inverse === true ? (fg ?? 'var(--foreground)') : bg,
          fontWeight: token.bold === true ? 'bold' : undefined,
          fontStyle: token.italic === true ? 'italic' : undefined,
          textDecoration: token.underline === true ? 'underline' : undefined,
          opacity: token.dim === true ? 0.6 : undefined,
        },
      });
    }
  }
  return { ...progress, segments };
}
