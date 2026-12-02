/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: unified diff 形式のテキスト（git diff と同じ形式）を解析し、
// 行番号・+/- 記号・背景色・シンタックスハイライト付きでターミナルに描画するコンポーネント。
// 新規ファイル（追加行のみ）の場合は diff 表示ではなく、追加内容をコードとしてハイライト表示する。
// 主な呼び出し元:
//   - packages/cli/src/ui/components/messages/ToolConfirmationMessage.tsx（ファイル編集の承認ダイアログでの差分表示）
//   - packages/cli/src/ui/components/messages/ToolMessage.tsx（編集系ツールの結果表示）
//   - packages/cli/src/ui/components/DiffDialog.tsx、ThemeDialog.tsx（テーマのプレビュー）
// ハイライトは ../../utils/CodeColorizer.js、高さ・幅の制限は ../shared/MaxSizedBox.js に委譲する。
import type React from 'react';
import { Box, Text, useIsScreenReaderEnabled } from 'ink';
import crypto from 'node:crypto';
import { colorizeCode, colorizeLine } from '../../utils/CodeColorizer.js';
import { MaxSizedBox } from '../shared/MaxSizedBox.js';
import { theme as semanticTheme } from '../../semantic-colors.js';
import type { Theme } from '../../themes/theme.js';
import type { LoadedSettings } from '../../../config/settings.js';

// 【補足】解析済みの diff 1 行。type は文字列リテラルのユニオン型（Java の enum に近いが、値そのものが文字列）。
//   add: 追加行（+）/ del: 削除行（-）/ context: 変更なしの前後行（空白始まり）
//   hunk: @@ ... @@ のハンク見出し / other: 「\ No newline at end of file」など
// oldLine / newLine はそれぞれ変更前・変更後ファイルでの行番号（該当しない側は undefined）。
interface DiffLine {
  type: 'add' | 'del' | 'context' | 'hunk' | 'other';
  oldLine?: number;
  newLine?: number;
  content: string;
}

// 【補足】unified diff を 1 行ずつ走査して DiffLine 配列に変換する。
// ハンク見出し「@@ -旧開始行,行数 +新開始行,行数 @@」から開始行番号を取り出し、以降の行ごとに
// 旧/新の行番号をインクリメントしながら割り当てる。最初のハンクより前のヘッダー行（diff --git, ---, +++ 等）は捨てる。
function parseDiffWithLineNumbers(diffContent: string): DiffLine[] {
  const lines = diffContent.split('\n');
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
      // We need to adjust the starting point because the first line number applies to the *first* actual line change/context,
      // but we increment *before* pushing that line. So decrement here.
      // 見出しの行番号は「最初の実際の変更行/文脈行」に対応するが、各行は push する *前に* インクリメントする。
      // そのため、ここで 1 減らして帳尻を合わせる。
      currentOldLine--;
      currentNewLine--;
      continue;
    }
    if (!inHunk) {
      // Skip standard Git header lines more robustly
      // 標準的な Git のヘッダー行を（より確実に）読み飛ばす
      if (line.startsWith('--- ')) {
        continue;
      }
      // If it's not a hunk or header, skip (or handle as 'other' if needed)
      // ハンクでもヘッダーでもない行も読み飛ばす（必要なら 'other' として扱う余地がある）
      // 【補足】実装上は '--- ' の判定に関わらず、ハンク開始前の行はすべて読み飛ばされる。
      continue;
    }
    if (line.startsWith('+')) {
      currentNewLine++; // Increment before pushing （push する前にインクリメント）
      result.push({
        type: 'add',
        newLine: currentNewLine,
        content: line.substring(1),
      });
    } else if (line.startsWith('-')) {
      currentOldLine++; // Increment before pushing （push する前にインクリメント）
      result.push({
        type: 'del',
        oldLine: currentOldLine,
        content: line.substring(1),
      });
    } else if (line.startsWith(' ')) {
      currentOldLine++; // Increment before pushing （push する前にインクリメント。文脈行は旧・新の両方を進める）
      currentNewLine++;
      result.push({
        type: 'context',
        oldLine: currentOldLine,
        newLine: currentNewLine,
        content: line.substring(1),
      });
    } else if (line.startsWith('\\')) {
      // Handle "\ No newline at end of file"
      // 「\ No newline at end of file」（ファイル末尾に改行なし）の行を扱う
      result.push({ type: 'other', content: line });
    }
  }
  return result;
}

interface DiffRendererProps {
  diffContent: string;
  filename?: string;
  tabWidth?: number;
  availableTerminalHeight?: number;
  contentWidth: number;
  theme?: Theme;
  settings?: LoadedSettings;
}

const DEFAULT_TAB_WIDTH = 4; // Spaces per tab for normalization （正規化時にタブ 1 つを何個の空白に置き換えるか）

export const DiffRenderer: React.FC<DiffRendererProps> = ({
  diffContent,
  filename,
  tabWidth = DEFAULT_TAB_WIDTH,
  availableTerminalHeight,
  contentWidth,
  theme,
  settings,
}) => {
  // 【補足】描画の分岐:
  //   1) diff が空/文字列でない → 警告「No diff content.」
  //   2) 解析結果が 0 行 → 枠付きで「No changes detected.」
  //   3) スクリーンリーダー有効 → 色や記号に頼らない「type: 内容」のプレーンな列挙
  //   4) 新規ファイル → 追加内容全体をコードとしてハイライト（colorizeCode）
  //   5) それ以外 → renderDiffContent で行番号付きの差分表示
  // 【補足】フック（useIsScreenReaderEnabled）は早期 return より前に呼ぶ必要がある（React のフック規則）。
  const screenReaderEnabled = useIsScreenReaderEnabled();
  if (!diffContent || typeof diffContent !== 'string') {
    return <Text color={semanticTheme.status.warning}>No diff content.</Text>;
  }

  const parsedLines = parseDiffWithLineNumbers(diffContent);

  if (parsedLines.length === 0) {
    return (
      <Box
        borderStyle="round"
        borderColor={semanticTheme.border.default}
        padding={1}
      >
        <Text dimColor>No changes detected.</Text>
      </Box>
    );
  }
  if (screenReaderEnabled) {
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

  // Check if the diff represents a new file (only additions and header lines)
  // diff が新規ファイルを表しているか（追加行とヘッダー行のみか）を判定する
  const isNewFile = parsedLines.every(
    (line) =>
      line.type === 'add' ||
      line.type === 'hunk' ||
      line.type === 'other' ||
      line.content.startsWith('diff --git') ||
      line.content.startsWith('new file mode'),
  );

  let renderedOutput;

  if (isNewFile) {
    // Extract only the added lines' content
    // 追加行の内容だけを取り出す
    const addedContent = parsedLines
      .filter((line) => line.type === 'add')
      .map((line) => line.content)
      .join('\n');
    // Attempt to infer language from filename, default to plain text if no filename
    // ファイル名（拡張子）から言語を推定する。ファイル名が無ければプレーンテキスト扱い
    const fileExtension = filename?.split('.').pop() || null;
    const language = fileExtension
      ? getLanguageFromExtension(fileExtension)
      : null;
    renderedOutput = colorizeCode(
      addedContent,
      language,
      availableTerminalHeight,
      contentWidth,
      { theme, settings, tabWidth },
    );
  } else {
    renderedOutput = renderDiffContent(
      parsedLines,
      filename,
      tabWidth,
      availableTerminalHeight,
      contentWidth,
      settings,
    );
  }

  return renderedOutput;
};

// 【補足】通常の（既存ファイルへの）差分を描画する本体。手順:
//   1) タブを空白に正規化 2) ハンク見出し等の表示しない行を除外 3) 行番号の桁幅（溝 gutter の幅）を計算
//   4) 全行に共通する最小インデントを求めて取り除く（深いネストのコードでも横幅を節約するため）
//   5) 行番号が大きく飛ぶ箇所に区切り線（═）を入れながら、各行を +/-/空白 と背景色付きで描画
// 全体を MaxSizedBox で包み、利用可能な高さ・幅を超える分は省略表示させる。
const renderDiffContent = (
  parsedLines: DiffLine[],
  filename: string | undefined,
  tabWidth = DEFAULT_TAB_WIDTH,
  availableTerminalHeight: number | undefined,
  contentWidth: number,
  settings?: LoadedSettings,
) => {
  // 1. Normalize whitespace (replace tabs with spaces) *before* further processing
  // 1. 以降の処理の *前に* 空白を正規化する（タブを空白に置き換える）
  const normalizedLines = parsedLines.map((line) => ({
    ...line,
    content: line.content.replace(/\t/g, ' '.repeat(tabWidth)),
  }));

  // Filter out non-displayable lines (hunks, potentially 'other') using the normalized list
  // 正規化済みのリストから、表示しない行（ハンク見出しや 'other'）を除外する
  const displayableLines = normalizedLines.filter(
    (l) => l.type !== 'hunk' && l.type !== 'other',
  );

  if (displayableLines.length === 0) {
    return (
      <Box
        borderStyle="round"
        borderColor={semanticTheme.border.default}
        padding={1}
      >
        <Text dimColor>No changes detected.</Text>
      </Box>
    );
  }

  // 【補足】設定 ui.showLineNumbers（既定 true）。settings はユーザー/ワークスペース設定をマージした LoadedSettings。
  const showLineNumbers = settings?.merged.ui?.showLineNumbers ?? true;

  const maxLineNumber = Math.max(
    0,
    ...displayableLines.map((l) => l.oldLine ?? 0),
    ...displayableLines.map((l) => l.newLine ?? 0),
  );
  const gutterWidth = Math.max(1, maxLineNumber.toString().length);

  const fileExtension = filename?.split('.').pop() || null;
  const language = fileExtension
    ? getLanguageFromExtension(fileExtension)
    : null;

  // Calculate the minimum indentation across all displayable lines
  // 表示対象の全行に共通する最小インデントを計算する
  let baseIndentation = Infinity; // Start high to find the minimum （最小値を探すため大きな値から始める）
  for (const line of displayableLines) {
    // Only consider lines with actual content for indentation calculation
    // インデント計算には、実際に内容がある行だけを対象にする（空白だけの行は無視）
    if (line.content.trim() === '') continue;

    const firstCharIndex = line.content.search(/\S/); // Find index of first non-whitespace char （最初の非空白文字の位置）
    const currentIndent = firstCharIndex === -1 ? 0 : firstCharIndex; // Indent is 0 if no non-whitespace found （非空白文字が無ければインデント 0）
    baseIndentation = Math.min(baseIndentation, currentIndent);
  }
  // If baseIndentation remained Infinity (e.g., no displayable lines with content), default to 0
  // baseIndentation が Infinity のまま（内容のある表示行が無い等）なら 0 にする
  if (!isFinite(baseIndentation)) {
    baseIndentation = 0;
  }

  // 【補足】MaxSizedBox の React key。ファイル名があればそれを、無ければ差分内容の SHA-1 ハッシュを使い、
  // 内容が変わったときに別要素として再マウントされるようにする。
  const key = filename
    ? `diff-box-${filename}`
    : `diff-box-${crypto.createHash('sha1').update(JSON.stringify(parsedLines)).digest('hex')}`;

  // 【補足】直前に描画した行の行番号。次の行の番号がこれより MAX_CONTEXT_LINES_WITHOUT_GAP + 1 を超えて
  // 離れていたら、間が省略されていることを示す区切り線（═）を入れる。
  let lastLineNumber: number | null = null;
  const MAX_CONTEXT_LINES_WITHOUT_GAP = 5;

  return (
    <MaxSizedBox
      maxHeight={availableTerminalHeight}
      maxWidth={contentWidth}
      key={key}
    >
      {displayableLines.reduce<React.ReactNode[]>((acc, line, index) => {
        // 【補足】reduce で各行を JSX 要素の配列（acc）に積み上げる。区切り線の挿入があるため map ではなく reduce を使う。
        // Determine the relevant line number for gap calculation based on type
        // 行の種類に応じて、間隔（ギャップ）判定に使う行番号を決める
        let relevantLineNumberForGapCalc: number | null = null;
        if (line.type === 'add' || line.type === 'context') {
          relevantLineNumberForGapCalc = line.newLine ?? null;
        } else if (line.type === 'del') {
          // For deletions, the gap is typically in relation to the original file's line numbering
          // 削除行の場合、間隔は通常、元のファイルの行番号を基準に考える
          relevantLineNumberForGapCalc = line.oldLine ?? null;
        }

        if (
          lastLineNumber !== null &&
          relevantLineNumberForGapCalc !== null &&
          relevantLineNumberForGapCalc >
            lastLineNumber + MAX_CONTEXT_LINES_WITHOUT_GAP + 1
        ) {
          acc.push(
            <Box key={`gap-${index}`}>
              <Text wrap="truncate" color={semanticTheme.text.secondary}>
                {'═'.repeat(contentWidth)}
              </Text>
            </Box>,
          );
        }

        const lineKey = `diff-line-${index}`;
        let gutterNumStr = '';
        let prefixSymbol = ' ';

        switch (line.type) {
          case 'add':
            gutterNumStr = (line.newLine ?? '').toString();
            prefixSymbol = '+';
            lastLineNumber = line.newLine ?? null;
            break;
          case 'del':
            gutterNumStr = (line.oldLine ?? '').toString();
            prefixSymbol = '-';
            // For deletions, update lastLineNumber based on oldLine if it's advancing.
            // This helps manage gaps correctly if there are multiple consecutive deletions
            // or if a deletion is followed by a context line far away in the original file.
            // 削除行では、oldLine が進んでいればそれで lastLineNumber を更新する。
            // 削除行が連続する場合や、削除行の後に元ファイルで遠く離れた文脈行が続く場合でも、
            // 間隔を正しく扱えるようにするため。
            if (line.oldLine !== undefined) {
              lastLineNumber = line.oldLine;
            }
            break;
          case 'context':
            gutterNumStr = (line.newLine ?? '').toString();
            prefixSymbol = ' ';
            lastLineNumber = line.newLine ?? null;
            break;
          default:
            return acc;
        }

        // 【補足】共通の最小インデントを取り除いた内容を表示する。文脈行は記号 + ハイライト、
        // 追加/削除行は行全体に背景色を付け、記号を緑/赤で表示する。
        const displayContent = line.content.substring(baseIndentation);

        acc.push(
          <Box key={lineKey} flexDirection="row">
            {showLineNumbers && (
              <Text
                selectable={false}
                color={semanticTheme.text.secondary}
                backgroundColor={
                  line.type === 'add'
                    ? semanticTheme.background.diff.added
                    : line.type === 'del'
                      ? semanticTheme.background.diff.removed
                      : undefined
                }
              >
                {gutterNumStr.padStart(gutterWidth)}{' '}
              </Text>
            )}
            {line.type === 'context' ? (
              <>
                <Text>{prefixSymbol} </Text>
                <Text wrap="wrap">
                  {colorizeLine(displayContent, language)}
                </Text>
              </>
            ) : (
              <Text
                backgroundColor={
                  line.type === 'add'
                    ? semanticTheme.background.diff.added
                    : semanticTheme.background.diff.removed
                }
                wrap="wrap"
              >
                <Text
                  color={
                    line.type === 'add'
                      ? semanticTheme.status.success
                      : semanticTheme.status.error
                  }
                >
                  {prefixSymbol}
                </Text>{' '}
                {colorizeLine(displayContent, language)}
              </Text>
            )}
          </Box>,
        );
        return acc;
      }, [])}
    </MaxSizedBox>
  );
};

// 【補足】拡張子からハイライト用の言語名へ変換する簡易マップ。未登録の拡張子は null（ハイライトなし）。
const getLanguageFromExtension = (extension: string): string | null => {
  const languageMap: { [key: string]: string } = {
    js: 'javascript',
    ts: 'typescript',
    py: 'python',
    json: 'json',
    css: 'css',
    html: 'html',
    sh: 'bash',
    md: 'markdown',
    yaml: 'yaml',
    yml: 'yaml',
    txt: 'plaintext',
    java: 'java',
    c: 'c',
    cpp: 'cpp',
    rb: 'ruby',
  };
  return languageMap[extension] || null; // Return null if extension not found （拡張子が見つからなければ null を返す）
};
