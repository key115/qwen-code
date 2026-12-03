/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import { Box, Text, useIsScreenReaderEnabled } from 'ink';
import { type Hunk } from '../../utils/color-diff.js';
import { RawAnsi } from '../shared/RawAnsi.js';
import {
  theme as semanticTheme,
  getThemeType,
  getThemeName,
} from '../../semantic-colors.js';
import { useAlternateBuffer } from '../../hooks/useAlternateBuffer.js';
import {
  getHunksFromDiffString,
  renderHunkCached,
  renderNewFileCached,
  type DiffRenderCacheEntry,
} from './diffRenderCore.js';

// 【補足】このファイルの役割: unified diff 形式の差分文字列を、色付き・行番号付きでターミナルに描画する。
// ファイル編集ツールの承認画面（confirmation-bodies.tsx）やツール結果（ToolResultDisplay.tsx）、
// 差分ビュー（DiffFileView.tsx）、テーマ選択のプレビュー（ThemeDialog.tsx の renderDiffToLines）から使われる。
// 処理の流れ:
// 1. diffContent をハンク（hunk: `@@ -a,b +c,d @@` で始まる変更のかたまり）に分割する
// 2. 新規ファイルなら追加行だけを取り出し、通常のソースとして構文強調して表示する
// 3. それ以外はハンクごとに diffRenderCore.ts の renderHunkCached() で ANSI エスケープ付きの行に変換（キャッシュあり）し、
//    RawAnsi でそのまま出力する。変換できなければ +/- に色を付けただけのプレーンな表示に切り替える
// スクリーンリーダー有効時は色に頼らない「add: 内容」形式のテキストに切り替える。

/**
 * Map our theme to color-diff's theme name string.
 * color-diff uses substring matching: 'dark' → Monokai, 'ansi' → 16-color,
 * anything else → GitHub Light.
 */
// 画面テーマを color-diff のテーマ名に対応付ける。
// color-diff は部分一致で選び、dark は Monokai、ansi は16色、それ以外は GitHub Light を使う。
export function getColorDiffThemeName(): string {
  const name = getThemeName();
  if (/ansi/i.test(name)) return 'ansi';
  const type = getThemeType();
  return type === 'light' ? 'light' : 'dark';
}

// ---------------------------------------------------------------------------
// DiffLine / parseDiffWithLineNumbers (screen reader path)
// ---------------------------------------------------------------------------
// スクリーンリーダー向けの DiffLine と行番号付き差分の解析

interface DiffLine {
  type: 'add' | 'del' | 'context' | 'hunk' | 'other';
  oldLine?: number;
  newLine?: number;
  content: string;
}

// 【補足】差分を 1 行ずつ解析し、旧ファイル/新ファイルそれぞれの行番号を付ける。
// ハンク見出し `@@ -10,3 +12,4 @@` から開始行（旧 10、新 12）を読み、直後に 1 引いておくことで、
// 以降の行で「先にインクリメントしてから使う」形にしている。'+' は新だけ、'-' は旧だけ、' '（文脈行）は両方を進める。
// バックスラッシュで始まる行は「\ No newline at end of file」のような注記。最初のハンクより前のヘッダー行は捨てる。
export function parseDiffWithLineNumbers(diffContent: string): DiffLine[] {
  const lines = diffContent.split(/\r?\n/);
  const result: DiffLine[] = [];
  let currentOldLine = 0;
  let currentNewLine = 0;
  let inHunk = false;
  const hunkHeaderRegex = /^@@ -(\d+),?\d* \+(\d+),?\d* @@/;

  for (const line of lines) {
    const hunkMatch = line.match(hunkHeaderRegex);
    if (hunkMatch) {
      currentOldLine = parseInt(hunkMatch[1], 10);
      currentNewLine = parseInt(hunkMatch[2], 10);
      inHunk = true;
      result.push({ type: 'hunk', content: line });
      currentOldLine--;
      currentNewLine--;
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line.startsWith('+')) {
      currentNewLine++;
      result.push({
        type: 'add',
        newLine: currentNewLine,
        content: line.substring(1),
      });
    } else if (line.startsWith('-')) {
      currentOldLine++;
      result.push({
        type: 'del',
        oldLine: currentOldLine,
        content: line.substring(1),
      });
    } else if (line.startsWith(' ')) {
      currentOldLine++;
      currentNewLine++;
      result.push({
        type: 'context',
        oldLine: currentOldLine,
        newLine: currentNewLine,
        content: line.substring(1),
      });
    } else if (line.startsWith('\\')) {
      result.push({ type: 'other', content: line });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// isNewFile resolution
// ---------------------------------------------------------------------------
// 新規ファイルかどうかの判定

/**
 * Heuristic fallback: a diff is "new file" when every content line is an addition.
 */
// 他に情報がなければ、内容がすべて追加行の差分を新規ファイルと推定する。
function isNewFileDiffHeuristic(hunks: Hunk[]): boolean {
  if (hunks.length === 0) return false;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const marker = line.charAt(0);
      if (marker === ' ' || marker === '-') return false;
    }
  }
  return true;
}

/**
 * Check patch headers for /dev/null or "new file mode".
 */
// パッチのヘッダーに /dev/null または「new file mode」があるかを調べる。
function isNewFileFromHeaders(diffContent: string): boolean | undefined {
  const headerEnd = diffContent.indexOf('@@');
  if (headerEnd === -1) return undefined;
  const header = diffContent.slice(0, headerEnd);
  if (/^---\s+\/dev\/null/m.test(header)) return true;
  if (/^new file mode/m.test(header)) return true;
  return undefined;
}

/**
 * Priority: explicit prop > patch headers > hunk heuristic.
 */
// 明示的なプロパティ、パッチヘッダー、ハンクからの推定の順に優先する。
function resolveIsNewFile(
  hunks: Hunk[],
  diffContent: string,
  isNewFileProp?: boolean,
): boolean {
  if (isNewFileProp === true) return true;
  if (isNewFileProp === false) return false;
  const fromHeaders = isNewFileFromHeaders(diffContent);
  if (fromHeaders !== undefined) return fromHeaders;
  return isNewFileDiffHeuristic(hunks);
}

// ---------------------------------------------------------------------------
// Hunk helpers
// ---------------------------------------------------------------------------
// 差分のハンクを扱う補助関数

// 【補足】最初の追加行または文脈行の内容を返す。構文強調の言語判定や状態の手がかりに使われる【推測】
// （renderHunkCached の firstLine 引数として渡される）。
function extractFirstLine(hunks: Hunk[]): string | null {
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const marker = line.charAt(0);
      if (marker === '+' || marker === ' ') {
        return line.slice(1);
      }
    }
  }
  return null;
}

// 【補足】新規ファイル用: すべての追加行から先頭の '+' を外して連結し、ファイル本文を復元する。
function extractAddedContentFromHunks(hunks: Hunk[]): string {
  return hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.charAt(0) === '+')
    .map((l) => l.slice(1))
    .join('\n');
}

const NO_CHANGES = (
  <Box padding={1}>
    <Text dimColor>No changes detected.</Text>
  </Box>
);

// ---------------------------------------------------------------------------
// Plain-text fallback when ColorDiff.render() returns null
// ---------------------------------------------------------------------------
// ColorDiff.render() が null のときのプレーンテキストによる表示

// 【補足】構文強調付きの描画ができないときの代替表示。追加行は成功色（緑系）、削除行はエラー色（赤系）にするだけ。
function renderFallbackHunk(
  hunk: Hunk,
  hunkIndex: number,
  disableColor: boolean,
): React.ReactNode[] {
  return hunk.lines.map((line, i) => {
    const marker = line.charAt(0);
    const color =
      marker === '+'
        ? semanticTheme.status.success
        : marker === '-'
          ? semanticTheme.status.error
          : undefined;
    return (
      <Text
        key={`fb-h${hunkIndex}-${i}`}
        color={color}
        dimColor={disableColor}
        wrap="truncate-end"
      >
        {line}
      </Text>
    );
  });
}

// ---------------------------------------------------------------------------
// Unified hunk rendering core
// ---------------------------------------------------------------------------
// ハンクの描画に共通する処理

/**
 * Strategy callback: converts a cached render entry into React nodes.
 * Called once per hunk after cache lookup.
 */
// キャッシュした描画結果を React 要素に変換するコールバック。
// キャッシュを調べた後でハンクごとに1回呼ばれる。
type HunkEntryRenderer = (
  entry: DiffRenderCacheEntry,
  hi: number,
  width: number,
) => React.ReactNode[];

/**
 * Shared scaffold for iterating hunks: separator insertion, cache lookup,
 * fallback on miss, and delegation to a strategy for final React output.
 */
// ハンクを順に処理する共通部分。
// 区切りを入れ、キャッシュを確認し、結果がなければ代替表示に切り替え、最後の React 要素への変換は描画方式ごとの処理に任せる。
function renderHunksCore(
  hunks: Hunk[],
  firstLine: string | null,
  resolvedPath: string,
  colorDiffTheme: string,
  width: number,
  disableColor: boolean,
  splitGutter: boolean,
  renderEntry: HunkEntryRenderer,
): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  for (let hi = 0; hi < hunks.length; hi++) {
    const hunk = hunks[hi];
    if (hi > 0) {
      out.push(
        <Text key={`sep-${hi}`} dimColor>
          ...
        </Text>,
      );
    }

    const cached = renderHunkCached(
      hunk,
      firstLine,
      resolvedPath,
      colorDiffTheme,
      width,
      disableColor,
      splitGutter,
    );

    if (!cached) {
      out.push(...renderFallbackHunk(hunk, hi, disableColor));
      continue;
    }

    out.push(...renderEntry(cached, hi, width));
  }
  return out;
}

// Strategy: one React node per line (for ScrollableList)
// ScrollableList 向けに、表示行ごとに1つの React 要素を作る描画方式。
const lineEntryRenderer: HunkEntryRenderer = (entry, hi, width) => {
  const { lines, gutterWidth, gutters, contents } = entry;
  const out: React.ReactNode[] = [];

  if (gutterWidth > 0 && gutters && contents) {
    for (let i = 0; i < gutters.length; i++) {
      out.push(
        <Box key={`h${hi}-${i}`} flexDirection="row">
          <Box noSelect="from-left-edge">
            <RawAnsi lines={[gutters[i]]} width={gutterWidth} />
          </Box>
          <RawAnsi lines={[contents[i]]} width={width - gutterWidth} />
        </Box>,
      );
    }
  } else if (lines) {
    for (let i = 0; i < lines.length; i++) {
      out.push(
        <RawAnsi key={`h${hi}-${i}`} lines={[lines[i]]} width={width} />,
      );
    }
  }
  return out;
};

// Strategy: bulk nodes (one RawAnsi per hunk) for message stream
// メッセージのストリーム向けに、1つのハンクを1つの RawAnsi にまとめる描画方式。
const blockEntryRenderer: HunkEntryRenderer = (entry, hi, width) => {
  const { lines, gutterWidth, gutters, contents } = entry;

  if (gutterWidth > 0 && gutters && contents) {
    return [
      <Box key={`blk-${hi}`} flexDirection="row">
        <Box noSelect="from-left-edge">
          <RawAnsi lines={gutters} width={gutterWidth} />
        </Box>
        <RawAnsi lines={contents} width={width - gutterWidth} />
      </Box>,
    ];
  }
  if (lines) {
    return [<RawAnsi key={`blk-${hi}`} lines={lines} width={width} />];
  }
  return [];
};

// ---------------------------------------------------------------------------
// New-file rendering
// ---------------------------------------------------------------------------
// 新規ファイルの描画

function renderNewFile(
  hunks: Hunk[],
  filePath: string,
  colorDiffTheme: string,
  width: number,
  disableColor: boolean,
  bulk: boolean,
): React.ReactNode[] {
  const code = extractAddedContentFromHunks(hunks);
  const rendered = renderNewFileCached(
    code,
    filePath,
    colorDiffTheme,
    width,
    disableColor,
  );
  if (!rendered) return [];

  if (bulk) {
    return [<RawAnsi key="new-file-block" lines={rendered} width={width} />];
  }
  return rendered.map((line, i) => (
    <RawAnsi key={i} lines={[line]} width={width} />
  ));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// 公開 API（他のファイルから呼ばれる関数）

export interface RenderDiffParams {
  diffContent: string;
  filePath?: string;
  colorDiffTheme: string;
  terminalWidth: number;
  disableColor?: boolean;
  splitGutter?: boolean;
  isNewFile?: boolean;
}

/**
 * Renders diff as per-line ReactNode[] for ScrollableList.
 */
// ScrollableList に渡すため、差分から行単位の ReactNode 配列を作る。
export function renderDiffToLines(params: RenderDiffParams): React.ReactNode[] {
  return renderDiffImpl(params, false);
}

/**
 * Renders diff as block-level ReactNode[] (one RawAnsi per hunk).
 */
// 1ハンクにつき1つの RawAnsi を作り、差分をブロック単位の ReactNode 配列にする。
export function renderDiffToBlocks(
  params: RenderDiffParams,
): React.ReactNode[] {
  return renderDiffImpl(params, true);
}

// 【補足】renderDiffToLines / renderDiffToBlocks の共通実装。bulk=true ならハンク単位、false なら行単位の要素を返す。
// 行単位はスクロール可能なリスト（ScrollableList）が 1 行ずつ表示位置を計算するために必要。
function renderDiffImpl(
  {
    diffContent,
    filePath,
    colorDiffTheme,
    terminalWidth,
    disableColor = false,
    splitGutter = false,
    isNewFile,
  }: RenderDiffParams,
  bulk: boolean,
): React.ReactNode[] {
  const hunks = getHunksFromDiffString(diffContent);
  if (hunks.length === 0) return [];

  const resolvedPath = filePath ?? '';

  if (resolveIsNewFile(hunks, diffContent, isNewFile)) {
    return renderNewFile(
      hunks,
      resolvedPath,
      colorDiffTheme,
      terminalWidth,
      disableColor,
      bulk,
    );
  }

  return renderHunksCore(
    hunks,
    extractFirstLine(hunks),
    resolvedPath,
    colorDiffTheme,
    terminalWidth,
    disableColor,
    splitGutter,
    bulk ? blockEntryRenderer : lineEntryRenderer,
  );
}

// ---------------------------------------------------------------------------
// DiffRenderer component
// ---------------------------------------------------------------------------
// 差分表示のコンポーネント

interface DiffRendererProps {
  diffContent: string;
  filePath?: string;
  terminalWidth: number;
  disableColor?: boolean;
  /** When provided, overrides hunk-based heuristic for new-file detection. */
  // 指定されていれば、新規ファイルかどうかをハンクから推定せずこの値を使う。
  isNewFile?: boolean;
}

export const DiffRenderer: React.FC<DiffRendererProps> = ({
  diffContent,
  filePath,
  terminalWidth,
  disableColor = false,
  isNewFile,
}) => {
  // 【補足】isAlternateBuffer = 全画面（代替スクリーンバッファ）表示中か。その場合は行番号の欄（gutter）を
  // 本文と分けて描画し（splitGutter）、noSelect により本文だけをマウスで選択・コピーできるようにする【推測】。
  const themeRevision = useThemeRevision();
  const screenReaderEnabled = useIsScreenReaderEnabled();
  const isAlternateBuffer = useAlternateBuffer();

  const colorDiffTheme = getColorDiffThemeName();

  // 【補足】差分の描画は重いので useMemo で結果をキャッシュし、依存値（差分、幅、テーマなど）が変わったときだけ再計算する。
  const renderedOutput = useMemo(() => {
    void themeRevision;
    if (!diffContent || typeof diffContent !== 'string') {
      return <Text color={semanticTheme.status.warning}>No diff content.</Text>;
    }

    if (screenReaderEnabled) {
      const parsedLines = parseDiffWithLineNumbers(diffContent);
      return (
        <Box flexDirection="column">
          {parsedLines.map((line, index) => (
            <Text key={index}>
              {line.type}: {line.content}
            </Text>
          ))}
        </Box>
      );
    }

    const renderWidth = Math.max(1, terminalWidth);

    try {
      const blocks = renderDiffToBlocks({
        diffContent,
        filePath,
        colorDiffTheme,
        terminalWidth: renderWidth,
        disableColor,
        splitGutter: isAlternateBuffer,
        isNewFile,
      });

      if (blocks.length === 0) return NO_CHANGES;

      return (
        <Box flexDirection="column" width={renderWidth}>
          {blocks}
        </Box>
      );
    } catch {
      // If diff rendering fails (e.g. corrupted diff from a restored session),
      // fall back to displaying the raw diff text instead of crashing the UI.
      // 復元したセッションの差分が破損しているなど、差分の描画に失敗した場合は、画面を落とさず元の差分テキストを表示する。
      return (
        <Box flexDirection="column" width={renderWidth}>
          <Text color={semanticTheme.status.warning}>
            Failed to render diff. Raw content:
          </Text>
          <Text>{diffContent}</Text>
        </Box>
      );
    }
  }, [
    themeRevision,
    diffContent,
    screenReaderEnabled,
    isAlternateBuffer,
    colorDiffTheme,
    filePath,
    terminalWidth,
    disableColor,
    isNewFile,
  ]);

  return renderedOutput;
};
