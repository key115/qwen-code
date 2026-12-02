/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { copyToClipboard } from '../utils/commandUtils.js';
import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import { findInlineMathExpressions } from '../utils/inline-math.js';
import {
  CODE_FENCE_RE,
  isClosingCodeFence,
} from '../utils/pending-rendered-height.js';

// 【補足】このファイルの役割: スラッシュコマンド `/copy [N] [<lang>|code|latex|mermaid] [<index>]` の定義
// （対話モード専用）。AI の応答（モデルの発言）またはその一部をクリップボードにコピーする。
//   - `/copy`            : 直近の AI 応答全体（思考（thought）部分は除く）
//   - `/copy 2`          : 2 番目に新しい AI 応答（N=1 が最新）
//   - `/copy ts`         : 直近応答内の最後の ts コードブロック。`/copy ts 2` は 2 個目の ts ブロック
//   - `/copy code 3`     : 言語を問わず 3 番目のコードブロック
//   - `/copy latex [i]`  : `$$ ... $$` の LaTeX ブロック。`/copy inline-latex` や `/copy latex inline` は
//                          文中の `$...$` 数式
//   - `/copy mermaid`    : 言語名が mermaid のコードブロック（言語指定の一種として扱われる）
// 会話履歴は LLM クライアントのチャット（getHistoryShallow()）から取得する。
// コピー自体は ui/utils/commandUtils.ts の copyToClipboard()。services/BuiltinCommandLoader.ts で登録される。

// 【補足】Markdown 中のフェンス付きコードブロック（``` や ~~~ で囲まれた部分）。
// index は応答内の通し番号（1 始まり）、langIndex は同じ言語のブロックの中での番号（言語なしなら null）。
interface FencedCodeBlock {
  lang: string | null;
  content: string;
  index: number;
  langIndex: number | null;
}

interface SelectedCodeBlock {
  block: FencedCodeBlock;
  label: string;
}

interface LatexBlock {
  content: string;
  index: number;
}

interface SelectedLatexBlock {
  block: LatexBlock;
  label: string;
}

interface InlineLatexExpression {
  content: string;
  index: number;
}

interface SelectedInlineLatexExpression {
  expression: InlineLatexExpression;
  label: string;
}

// 【補足】Markdown を 1 行ずつ走査してフェンス付きコードブロックを抽出する簡易パーサー。
// 開始フェンスで「ブロック内」状態に入り、同じ種類で十分な長さの閉じフェンス（isClosingCodeFence）で
// ブロックを確定する。開始フェンスの情報文字列の最初の語を小文字にして言語名とする
// （例: ```TypeScript title="x" → 'typescript'）。閉じられないまま終わったブロックは捨てる。
function parseFencedCodeBlocks(markdown: string): FencedCodeBlock[] {
  const blocks: FencedCodeBlock[] = [];
  const lines = markdown.split(/\r?\n/);
  const fenceRegex = CODE_FENCE_RE;
  const languageCounts = new Map<string, number>();
  let activeFence: string | null = null;
  let activeLang: string | null = null;
  let activeLangIndex: number | null = null;
  let activeLines: string[] = [];

  for (const line of lines) {
    const match = line.match(fenceRegex);
    if (!activeFence) {
      if (match) {
        activeFence = match[1];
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

    if (isClosingCodeFence(match, activeFence)) {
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

// 【補足】文中のインライン数式（`$...$` など）を抽出する。コードブロック内と `$$` ブロック内は
// 数式として扱わないよう状態を持って読み飛ばす。各行の数式検出は ui/utils/inline-math.ts に委譲。
function parseInlineLatexExpressions(
  markdown: string,
): InlineLatexExpression[] {
  const expressions: InlineLatexExpression[] = [];
  const lines = markdown.split(/\r?\n/);
  const codeFenceRegex = CODE_FENCE_RE;
  const mathFenceRegex = /^ *\$\$ *$/;
  let activeCodeFence: string | null = null;
  let inLatexBlock = false;

  for (const line of lines) {
    const codeFenceMatch = line.match(codeFenceRegex);
    if (activeCodeFence) {
      if (isClosingCodeFence(codeFenceMatch, activeCodeFence)) {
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
      activeCodeFence = codeFenceMatch[1];
      continue;
    }

    if (mathFenceRegex.test(line)) {
      inLatexBlock = true;
      continue;
    }

    for (const content of findInlineMathExpressions(line)) {
      expressions.push({
        content,
        index: expressions.length + 1,
      });
    }
  }

  return expressions;
}

// 【補足】トークン中の数字（最後に現れたもの）を番号として該当するインライン数式を選ぶ。
// 番号指定が無ければ最後の数式を選ぶ。該当なしなら null（＝「見つからない」メッセージ用）。
function selectInlineLatexExpression(
  markdown: string,
  tokens: string[],
): SelectedInlineLatexExpression | null {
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
        expression: selected,
        label: `Inline LaTeX expression ${selected.index}`,
      }
    : null;
}

// 【補足】単独行の `$$` で囲まれた LaTeX ブロックを抽出する（コードブロック内の `$$` は無視）。
function parseLatexBlocks(markdown: string): LatexBlock[] {
  const blocks: LatexBlock[] = [];
  const lines = markdown.split(/\r?\n/);
  const codeFenceRegex = CODE_FENCE_RE;
  const mathFenceRegex = /^ *\$\$ *$/;
  let activeCodeFence: string | null = null;
  let inLatexBlock = false;
  let activeLines: string[] = [];

  for (const line of lines) {
    const codeFenceMatch = line.match(codeFenceRegex);
    if (activeCodeFence) {
      if (isClosingCodeFence(codeFenceMatch, activeCodeFence)) {
        activeCodeFence = null;
      }
      continue;
    }

    if (!inLatexBlock) {
      if (codeFenceMatch) {
        activeCodeFence = codeFenceMatch[1];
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

// 【補足】LaTeX 系の指定（latex / math / inline-latex）を解釈する。戻り値は 3 状態:
//   undefined: LaTeX 指定ではない（呼び出し元はコードブロック選択へ進む）
//   null     : LaTeX 指定だが該当するものが無い
//   オブジェクト: 選択されたブロックまたはインライン数式
// `latex inline 2` のように inline を含む場合はインライン数式の選択に切り替える。
function selectLatexBlock(
  markdown: string,
  args: string,
): SelectedLatexBlock | SelectedInlineLatexExpression | null | undefined {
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
    ? { block: selected, label: `LaTeX block ${selected.index}` }
    : null;
}

// 【補足】コードブロックの選択。戻り値は selectLatexBlock() と同じ 3 状態（引数なしなら undefined＝
// 応答全体をコピー）。数字のトークンは番号、それ以外（`code` 以外）は言語名として扱う。
// 言語指定ありのときの番号は「その言語のブロックの中での番号（langIndex）」、無しなら通し番号。
function selectCodeBlock(
  markdown: string,
  args: string,
): SelectedCodeBlock | null | undefined {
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
  // redundant for `/copy ts` and actively wrong once a message index has been
  // stripped off the front: `/copy 1 2` leaves "2" as the whole argument, so
  // this set lang to "2" while the loop set requestedIndex to 2, the filter
  // looked for blocks written in a language called "2", found none, and
  // reported that no code block matched.
  //
  // 日本語
  // ここで消費するのは先頭の `code` キーワードだけ。それ以外のトークンはすべて下のループで分類され、
  // 数字でないものには既にそのループが `lang` を設定する。事前に最初のトークンから `lang` を
  // 設定していたのは、`/copy ts` では冗長であり、さらにメッセージ番号が先頭から取り除かれた後では
  // 誤りだった。`/copy 1 2` では "2" だけが引数として残るため、事前処理が lang を "2" に設定し、
  // 一方でループは requestedIndex を 2 に設定した。その結果、フィルターは "2" という言語で
  // 書かれたブロックを探して見つけられず、一致するコードブロックが無いと報告していた。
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
      ? { block: requested, label: formatCodeBlockLabel(requested, lang) }
      : null;
  }

  const selected = candidates[candidates.length - 1];
  return selected
    ? { block: selected, label: formatCodeBlockLabel(selected, lang) }
    : null;
}

// 【補足】コピー完了メッセージ用のラベル（例: "ts code block 2" / "Code block 3"）を作る。
function formatCodeBlockLabel(
  block: FencedCodeBlock,
  selectedLanguage: string | null,
): string {
  if (selectedLanguage && block.langIndex !== null) {
    return `${selectedLanguage} code block ${block.langIndex}`;
  }
  return `Code block ${block.index}`;
}

// 【補足】引数の先頭が数字なら「何番目に新しい AI 応答か（N）」として取り出し、残りを subArgs として返す。
// 例: `/copy 2 ts 1` → messageIndex=2, subArgs='ts 1'。先頭が数字でなければ messageIndex=null。
// 注意: `/copy 1 2` のように数字が 2 つ続く場合、先頭が応答番号、2 つ目がブロック番号になる。
function parseLeadingMessageIndex(args: string): {
  messageIndex: number | null;
  subArgs: string;
} {
  const trimmed = args.trim();
  if (!trimmed) return { messageIndex: null, subArgs: '' };

  const firstWhitespace = trimmed.search(/\s/);
  const firstToken =
    firstWhitespace === -1 ? trimmed : trimmed.slice(0, firstWhitespace);

  if (!/^\d+$/.test(firstToken)) {
    return { messageIndex: null, subArgs: args };
  }

  return {
    messageIndex: Number(firstToken),
    subArgs: firstWhitespace === -1 ? '' : trimmed.slice(firstWhitespace + 1),
  };
}

export const copyCommand: SlashCommand = {
  name: 'copy',
  get description() {
    return t(
      'Copy to clipboard: reply, code (by lang), LaTeX, or Mermaid. N = Nth-latest message, index = block number',
    );
  },
  argumentHint: '[N] [<lang>|code|latex|mermaid] [<index>]',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive'] as const,
  action: async (context, args): Promise<SlashCommandActionReturn | void> => {
    // 【補足】会話履歴からモデル（role === 'model'）の発言だけを取り出す。
    // getHistoryShallow() は履歴を深くコピーせずに返すので、ここでは読み取り専用で扱う。
    const chat = await context.services.config?.getLlmClient()?.getChat();
    const history = chat?.getHistoryShallow();
    const aiMessages = history?.filter((item) => item.role === 'model') ?? [];

    if (aiMessages.length === 0) {
      return {
        type: 'message',
        messageType: 'info',
        content: 'No output in history',
      };
    }

    const { messageIndex, subArgs } = parseLeadingMessageIndex(args);

    let selectedAiMessage;
    if (messageIndex !== null) {
      if (messageIndex < 1) {
        return {
          type: 'message',
          messageType: 'info',
          content:
            'Message index must be a positive integer (1 = last AI message).',
        };
      }
      if (messageIndex > aiMessages.length) {
        const turnLabel =
          aiMessages.length === 1 ? 'AI message' : 'AI messages';
        return {
          type: 'message',
          messageType: 'info',
          content: `Only ${aiMessages.length} ${turnLabel} in this session.`,
        };
      }
      selectedAiMessage = aiMessages[aiMessages.length - messageIndex];
    } else {
      selectedAiMessage = aiMessages[aiMessages.length - 1];
    }

    const isIndexed = messageIndex !== null && messageIndex > 1;
    const sourceLabel = isIndexed
      ? `AI message ${messageIndex}`
      : 'the last AI output';
    const sourceLabelCapitalized = isIndexed
      ? `AI message ${messageIndex}`
      : 'Last AI output';

    // Extract text from the parts
    // parts からテキストを取り出す
    // 【補足】part.thought が true のもの（モデルの思考過程）は除外し、表示された回答本文だけを連結する。
    const aiOutput = selectedAiMessage.parts
      ?.filter((part) => part.text && !part.thought)
      .map((part) => part.text)
      .join('');

    if (aiOutput) {
      // 【補足】まず LaTeX 指定かを判定し、該当しなければコードブロック指定として処理する。
      // どちらの指定も無ければ（undefined）応答全体をコピーする。
      // クリップボード操作は OS コマンドに依存し失敗しうるので、例外はエラーメッセージに変換する。
      try {
        const selectedLatexBlock = selectLatexBlock(aiOutput, subArgs);
        if (selectedLatexBlock === null) {
          return {
            type: 'message',
            messageType: 'info',
            content:
              subArgs
                .trim()
                .split(/\s+/)
                .some((token) => token === 'inline') ||
              subArgs.trim().toLowerCase().startsWith('inline-latex')
                ? `No matching inline LaTeX expression found in ${sourceLabel}.`
                : `No matching LaTeX block found in ${sourceLabel}.`,
          };
        }
        if (selectedLatexBlock !== undefined) {
          const copiedLatex =
            'expression' in selectedLatexBlock
              ? selectedLatexBlock.expression.content
              : selectedLatexBlock.block.content;
          await copyToClipboard(copiedLatex);

          return {
            type: 'message',
            messageType: 'info',
            content: `${selectedLatexBlock.label} copied to the clipboard`,
          };
        }

        const selectedCodeBlock = selectCodeBlock(aiOutput, subArgs);
        if (selectedCodeBlock === null) {
          return {
            type: 'message',
            messageType: 'info',
            content: `No matching code block found in ${sourceLabel}.`,
          };
        }

        const copiedText = selectedCodeBlock?.block.content ?? aiOutput;
        await copyToClipboard(copiedText);

        return {
          type: 'message',
          messageType: 'info',
          content: selectedCodeBlock
            ? `${selectedCodeBlock.label} copied to the clipboard`
            : isIndexed
              ? `AI message ${messageIndex} copied to the clipboard`
              : 'Last output copied to the clipboard',
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        context.services.config?.getDebugLogger().debug(message);

        return {
          type: 'message',
          messageType: 'error',
          content: `Failed to copy to the clipboard. ${message}`,
        };
      }
    } else {
      return {
        type: 'message',
        messageType: 'info',
        content: `${sourceLabelCapitalized} contains no text to copy.`,
      };
    }
  },
};
