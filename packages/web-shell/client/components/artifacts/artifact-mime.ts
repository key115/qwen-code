/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 成果物（artifact）やワークスペースファイルの拡張子・MIME タイプを
// 判定する小さな純粋関数群。依存ゼロにしてあり、ArtifactIcon.tsx（アイコン選択）と
// artifactUtils.ts（プレビュー種別の判定。ここから再エクスポートもされる）から import される。
// 【推測】artifactUtils.ts 全体を読み込まずに済むよう、軽量な判定だけをここに切り出している。

// 【補足】音声として扱う拡張子の集合。Set は Java の HashSet 相当で、has() で O(1) 判定する。
export const AUDIO_EXTENSIONS = new Set(['.m4a', '.mp3', '.ogg', '.wav']);

// 【補足】パスの最後の要素（ファイル名）から拡張子を小文字・ドット付きで取り出す（例: 'a/B.PNG' → '.png'）。
// 区切り文字は / と \ の両方を考慮（Windows パス対応）。拡張子が無ければ空文字を返す。
// `??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
export function workspaceFileExtension(workspacePath?: string): string {
  const name = (workspacePath ?? '').split(/[/\\]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

// 【補足】URL 風のパスにも対応した拡張子取得。'?' や '#' 以降（クエリ・フラグメント）を
// 切り落としてから workspaceFileExtension() に渡す（例: 'x.mp3?v=1' → '.mp3'）。
export function pathExtension(workspacePath?: string): string {
  return workspaceFileExtension((workspacePath ?? '').split(/[?#]/, 1)[0]);
}

// 【補足】MIME タイプを正規化する。'; charset=utf-8' などのパラメータを除き、空白除去・小文字化する
// （例: 'Text/HTML; charset=UTF-8' → 'text/html'）。未指定なら空文字。
// `?.` はオプショナルチェーンで、左辺が null/undefined なら以降を評価せず undefined を返す。
export function normalizeArtifactMimeType(mimeType?: string): string {
  return mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

// 【補足】拡張子または MIME タイプ（audio/*）のどちらかで音声と判定できれば true。
// 拡張子が無いファイルや、MIME だけ分かっている成果物の両方に対応するため OR 条件にしている。
export function isAudioArtifact(
  workspacePath?: string,
  mimeType?: string,
): boolean {
  return (
    AUDIO_EXTENSIONS.has(pathExtension(workspacePath)) ||
    normalizeArtifactMimeType(mimeType).startsWith('audio/')
  );
}
