import type { Message } from '../adapters/types';
import { writeClipboardText } from './clipboard';

// 【補足】このファイルの役割: `/copy` スラッシュコマンドの実装。直前の AI の回答（Markdown）から、
// 回答全体・コードブロック・LaTeX 数式ブロック・インライン数式のいずれかを選んでクリップボードにコピーする。
// 呼び出し元: App.tsx のローカルコマンド処理。
// 使い方の例:
//   /copy                 → 直前の回答全体
//   /copy code            → 最後のコードブロック（"code" は省略可能なキーワード）
//   /copy 2               → 2 番目のコードブロック
//   /copy ts 1            → TypeScript（```ts）のコードブロックのうち 1 番目
//   /copy latex           → 最後の $$...$$ ブロック（"math" も同じ）
//   /copy inline-latex 3  → 3 番目のインライン数式 $...$（"latex inline 3" でも可）
// 番号は 1 始まり。番号を省略すると最後のものを選ぶ。

// 【補足】``` または ~~~ で囲まれたコードブロック。index は全体での通し番号、
// langIndex は同じ言語内での通し番号（言語指定がなければ null）。
interface FencedCodeBlock {
  lang: string | null;
  content: string;
  index: number;
  langIndex: number | null;
}

interface LatexBlock {
  content: string;
  index: number;
}

interface InlineLatexExpression {
  content: string;
  index: number;
}

interface CopySelection {
  content: string;
  label: string | null;
}

export interface CopyCommandResult {
  status: 'info' | 'error';
  message: string;
}

// 【補足】コマンド結果として表示するメッセージ（英語固定。i18n されていない）。
export const COPY_MESSAGES = {
  NO_OUTPUT: 'No output in history',
  NO_TEXT: 'Last AI output contains no text to copy.',
  CODE_MISSING: 'No matching code block found in the last AI output.',
  LATEX_MISSING: 'No matching LaTeX block found in the last AI output.',
  INLINE_LATEX_MISSING:
    'No matching inline LaTeX expression found in the last AI output.',
  OUTPUT_COPIED: 'Last output copied to the clipboard',
  CLIPBOARD_PREFIX: 'Failed to copy to the clipboard. ',
  COPIED_SUFFIX: ' copied to the clipboard',
} as const;

type ClipboardWriter = (text: string) => Promise<void>;

// 【補足】インライン数式 $...$ を探す正規表現。金額表記（"$5 and $10"）などの誤検出を避けるため:
// - 開き $ の直前が英数字や $ でない（否定の後読み `(?<!...)`）
// - 開き $ の直後が空白・数字・$ でない
// - 閉じ $ の直前が空白でなく、直後が英数字や $ でない
// - 中身は改行や $ を含まず 1〜1024 文字（極端に長い行での性能劣化を防ぐ上限）
const INLINE_MATH_MAX_CHARS = 1024;
const INLINE_MATH_REGEX = new RegExp(
  String.raw`(?<![\w$])\$(?![\s\d$])(?=[^$\n]{1,${INLINE_MATH_MAX_CHARS}}\S\$)([^$\n]{1,${INLINE_MATH_MAX_CHARS}})\$(?![\w$])`,
  'g',
);

// 【補足】Markdown を 1 行ずつ走査してコードブロックを抽出する簡易パーサー。
// 開きフェンス（``` や ~~~、3 文字以上）を見つけたら言語名を記録し、同じ記号で同じ長さ以上の
// 閉じフェンス（後ろに何も書かれていない行）が来るまでの行を中身として集める。
// 閉じられていないブロックは結果に含めない。
function parseFencedCodeBlocks(markdown: string): FencedCodeBlock[] {
  const blocks: FencedCodeBlock[] = [];
  const lines = markdown.split(/\r?\n/);
  const fenceRegex = /^ *(`{3,}|~{3,}) *([^`]*)$/;
  const languageCounts = new Map<string, number>();
  let activeFence: string | null = null;
  let activeLang: string | null = null;
  let activeLangIndex: number | null = null;
  let activeLines: string[] = [];

  for (const line of lines) {
    const match = line.match(fenceRegex);
    if (!activeFence) {
      if (match) {
        activeFence = match[1] ?? null;
        activeLang = match[2]?.trim().split(/\s+/)[0]?.toLowerCase() || null;
        if (activeLang) {
          const nextLangIndex = (languageCounts.get(activeLang) ?? 0) + 1;
          languageCounts.set(activeLang, nextLangIndex);
          activeLangIndex = nextLangIndex;
        } else {
          activeLangIndex = null;
        }
        activeLines = [];
      }
      continue;
    }

    if (
      match &&
      match[1]?.startsWith(activeFence[0] ?? '') &&
      match[1].length >= activeFence.length &&
      /^[ \t]*$/.test(match[2] ?? '')
    ) {
      blocks.push({
        lang: activeLang,
        content: activeLines.join('\n'),
        index: blocks.length + 1,
        langIndex: activeLangIndex,
      });
      activeFence = null;
      activeLang = null;
      activeLangIndex = null;
      activeLines = [];
      continue;
    }

    activeLines.push(line);
  }

  return blocks;
}

// 【補足】$$ だけの行で挟まれた LaTeX ブロックを抽出する。コードブロック内の $$ は数式ではないので、
// コードフェンスの中にいる間は無視する。
function parseLatexBlocks(markdown: string): LatexBlock[] {
  const blocks: LatexBlock[] = [];
  const lines = markdown.split(/\r?\n/);
  const codeFenceRegex = /^ *(`{3,}|~{3,}) *([^`]*)$/;
  const mathFenceRegex = /^ *\$\$ *$/;
  let activeCodeFence: string | null = null;
  let inLatexBlock = false;
  let activeLines: string[] = [];

  for (const line of lines) {
    const codeFenceMatch = line.match(codeFenceRegex);
    if (activeCodeFence) {
      if (
        codeFenceMatch &&
        codeFenceMatch[1]?.startsWith(activeCodeFence[0] ?? '') &&
        codeFenceMatch[1].length >= activeCodeFence.length &&
        /^[ \t]*$/.test(codeFenceMatch[2] ?? '')
      ) {
        activeCodeFence = null;
      }
      continue;
    }

    if (!inLatexBlock) {
      if (codeFenceMatch) {
        activeCodeFence = codeFenceMatch[1] ?? null;
        continue;
      }

      if (mathFenceRegex.test(line)) {
        inLatexBlock = true;
        activeLines = [];
      }
      continue;
    }

    if (mathFenceRegex.test(line)) {
      blocks.push({
        content: activeLines.join('\n'),
        index: blocks.length + 1,
      });
      inLatexBlock = false;
      activeLines = [];
      continue;
    }

    activeLines.push(line);
  }

  return blocks;
}

// 【補足】インライン数式 $...$ を抽出する。コードブロック内と $$ ブロック内は対象外。
function parseInlineLatexExpressions(
  markdown: string,
): InlineLatexExpression[] {
  const expressions: InlineLatexExpression[] = [];
  const lines = markdown.split(/\r?\n/);
  const codeFenceRegex = /^ *(`{3,}|~{3,}) *([^`]*)$/;
  const mathFenceRegex = /^ *\$\$ *$/;
  let activeCodeFence: string | null = null;
  let inLatexBlock = false;

  for (const line of lines) {
    const codeFenceMatch = line.match(codeFenceRegex);
    if (activeCodeFence) {
      if (
        codeFenceMatch &&
        codeFenceMatch[1]?.startsWith(activeCodeFence[0] ?? '') &&
        codeFenceMatch[1].length >= activeCodeFence.length &&
        /^[ \t]*$/.test(codeFenceMatch[2] ?? '')
      ) {
        activeCodeFence = null;
      }
      continue;
    }

    if (inLatexBlock) {
      if (mathFenceRegex.test(line)) {
        inLatexBlock = false;
      }
      continue;
    }

    if (codeFenceMatch) {
      activeCodeFence = codeFenceMatch[1] ?? null;
      continue;
    }

    if (mathFenceRegex.test(line)) {
      inLatexBlock = true;
      continue;
    }

    for (const match of line.matchAll(INLINE_MATH_REGEX)) {
      const content = match[1];
      if (content) {
        expressions.push({
          content,
          index: expressions.length + 1,
        });
      }
    }
  }

  return expressions;
}

function formatCodeBlockLabel(
  block: FencedCodeBlock,
  selectedLanguage: string | null,
): string {
  if (selectedLanguage && block.langIndex !== null) {
    return `${selectedLanguage} code block ${block.langIndex}`;
  }
  return `Code block ${block.index}`;
}

// 【補足】引数からコードブロックを選ぶ。戻り値の 3 状態:
// - undefined: 引数なし（コードブロック指定ではない → 回答全体をコピー）
// - null: 指定に合うコードブロックがない
// - CopySelection: 選ばれたブロック
// 言語指定がある場合、番号はその言語内での番号（langIndex）として解釈する。
function selectCodeBlock(
  markdown: string,
  args: string,
): CopySelection | null | undefined {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const firstToken = tokens[0]?.toLowerCase();
  if (!firstToken) return undefined;

  const blocks = parseFencedCodeBlocks(markdown);
  if (blocks.length === 0) return null;

  let lang: string | null = null;
  let requestedIndex: number | null = null;
  // Only the leading `code` keyword is consumed here. Every other token is
  // classified by the loop below, which already assigns `lang` for anything
  // that is not a number. Seeding `lang` from the first token beforehand was
  // redundant for `/copy ts` and actively wrong for a bare index: `/copy 3`
  // set lang to "3" here and requestedIndex to 3 in the loop, so the filter
  // looked for blocks written in a language called "3", found none, and
  // reported that no code block matched. The argument hint advertises
  // `[code|<lang>|latex|inline-latex] [index]` with both groups optional, so
  // a bare index is exactly what users are told to type.
  // ここで消費するのは先頭の `code` キーワードだけ。それ以外のトークンはすべて下のループで分類され、
  // 数字でないものはそこで `lang` に設定される。以前は事前に先頭トークンから `lang` を設定していたが、
  // `/copy ts` では冗長で、番号だけの指定では明確に誤っていた。`/copy 3` だとここで lang が "3" になり、
  // ループで requestedIndex が 3 になるため、"3" という言語で書かれたブロックを探して見つからず、
  // 一致するコードブロックがないと報告していた。引数のヒントは `[code|<lang>|latex|inline-latex] [index]`
  // （どちらも省略可）と案内しているので、番号だけの指定はまさにユーザーが入力するよう案内されている形である。
  const selectorTokens = firstToken === 'code' ? tokens.slice(1) : tokens;

  for (const token of selectorTokens) {
    if (/^\d+$/.test(token)) {
      requestedIndex = Number(token);
    } else if (token.toLowerCase() !== 'code') {
      lang = token.toLowerCase();
    }
  }

  const candidates = lang
    ? blocks.filter((block) => block.lang === lang)
    : blocks;
  if (candidates.length === 0) return null;

  if (requestedIndex !== null) {
    const requested = lang
      ? candidates.find((block) => block.langIndex === requestedIndex)
      : blocks.find((block) => block.index === requestedIndex);
    return requested
      ? {
          content: requested.content,
          label: formatCodeBlockLabel(requested, lang),
        }
      : null;
  }

  const selected = candidates[candidates.length - 1];
  return selected
    ? {
        content: selected.content,
        label: formatCodeBlockLabel(selected, lang),
      }
    : null;
}

function selectInlineLatexExpression(
  markdown: string,
  tokens: string[],
): CopySelection | null {
  const expressions = parseInlineLatexExpressions(markdown);
  if (expressions.length === 0) return null;

  let requestedIndex: number | null = null;
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      requestedIndex = Number(token);
    }
  }

  const selected =
    requestedIndex !== null
      ? expressions.find((expression) => expression.index === requestedIndex)
      : expressions[expressions.length - 1];

  return selected
    ? {
        content: selected.content,
        label: `Inline LaTeX expression ${selected.index}`,
      }
    : null;
}

// 【補足】先頭トークンが latex / math / inline-latex のときだけ LaTeX の選択を行う（それ以外は undefined）。
// "latex inline <番号>" のように inline が含まれればインライン数式として扱う。
function selectLatexBlock(
  markdown: string,
  args: string,
): CopySelection | null | undefined {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const firstToken = tokens[0]?.toLowerCase();
  if (
    firstToken !== 'latex' &&
    firstToken !== 'math' &&
    firstToken !== 'inline-latex'
  ) {
    return undefined;
  }

  if (firstToken === 'inline-latex') {
    return selectInlineLatexExpression(markdown, tokens.slice(1));
  }

  const selectorTokens = tokens.slice(1);
  const inlineSelectorIndex = selectorTokens.findIndex(
    (token) => token.toLowerCase() === 'inline',
  );
  if (inlineSelectorIndex !== -1) {
    return selectInlineLatexExpression(
      markdown,
      selectorTokens.filter((_, index) => index !== inlineSelectorIndex),
    );
  }

  const blocks = parseLatexBlocks(markdown);
  if (blocks.length === 0) return null;

  let requestedIndex: number | null = null;
  for (const token of selectorTokens) {
    if (/^\d+$/.test(token)) {
      requestedIndex = Number(token);
    }
  }

  const selected =
    requestedIndex !== null
      ? blocks.find((block) => block.index === requestedIndex)
      : blocks[blocks.length - 1];

  return selected
    ? { content: selected.content, label: `LaTeX block ${selected.index}` }
    : null;
}

function getLastAssistantOutput(messages: readonly Message[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant' && message.content) {
      return message.content;
    }
  }
  return null;
}

function defaultClipboardWriter(text: string): Promise<void> {
  return writeClipboardText(text);
}

// 【補足】`/copy` の本体。手順:
// 1. 最後のアシスタント回答を探す（なければ NO_OUTPUT、空なら NO_TEXT）。
// 2. LaTeX 指定ならその選択結果をコピー（該当なしならメッセージを返す）。
// 3. そうでなければコードブロックの選択を試み、指定がなければ回答全体をコピーする。
// 4. クリップボード書き込みの失敗は error ステータスで返す（例外は投げない）。
// writeText は差し替え可能で、テストではモック関数を渡してクリップボードを使わずに検証できる。
export async function copyFromLastAssistantMessage(
  messages: readonly Message[],
  args: string,
  writeText: ClipboardWriter = defaultClipboardWriter,
): Promise<CopyCommandResult> {
  const lastAiOutput = getLastAssistantOutput(messages);
  if (lastAiOutput === null) {
    return {
      status: 'info',
      message: COPY_MESSAGES.NO_OUTPUT,
    };
  }

  if (!lastAiOutput) {
    return {
      status: 'info',
      message: COPY_MESSAGES.NO_TEXT,
    };
  }

  try {
    const selectedLatexBlock = selectLatexBlock(lastAiOutput, args);
    if (selectedLatexBlock === null) {
      const wantsInline = args
        .trim()
        .split(/\s+/)
        .some((token) => token === 'inline');
      return {
        status: 'info',
        message:
          wantsInline || args.trim().toLowerCase().startsWith('inline-latex')
            ? COPY_MESSAGES.INLINE_LATEX_MISSING
            : COPY_MESSAGES.LATEX_MISSING,
      };
    }
    if (selectedLatexBlock !== undefined) {
      await writeText(selectedLatexBlock.content);
      return {
        status: 'info',
        message: `${selectedLatexBlock.label}${COPY_MESSAGES.COPIED_SUFFIX}`,
      };
    }

    const selectedCodeBlock = selectCodeBlock(lastAiOutput, args);
    if (selectedCodeBlock === null) {
      return {
        status: 'info',
        message: COPY_MESSAGES.CODE_MISSING,
      };
    }

    const copiedText = selectedCodeBlock?.content ?? lastAiOutput;
    await writeText(copiedText);

    return {
      status: 'info',
      message: selectedCodeBlock
        ? `${selectedCodeBlock.label}${COPY_MESSAGES.COPIED_SUFFIX}`
        : COPY_MESSAGES.OUTPUT_COPIED,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'error',
      message: `${COPY_MESSAGES.CLIPBOARD_PREFIX}${message}`,
    };
  }
}
