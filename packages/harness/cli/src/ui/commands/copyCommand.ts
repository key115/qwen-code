/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import {
  BRAND_CLI_SLUG,
  getErrorMessage,
  type Message,
} from '@qwen-code/core';
import { marked, type Tokens } from 'marked';
import stringWidth from 'string-width';
import { SettingScope } from '../../config/settings.js';
import {
  CopyDialog,
  type CopyDialogSelection,
} from '../components/CopyDialog.js';
import { copyToClipboard } from '../utils/commandUtils.js';
import {
  CommandKind,
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
} from './types.js';

// 【補足】このファイルの役割: スラッシュコマンド /copy [N] の定義。直近（または N 番目に新しい）
// アシスタント応答をクリップボードへコピーする。流れ:
//   1. 会話履歴を新しい順にたどり、テキストを含むアシスタント応答を最大 20 件集める
//   2. 対象応答の Markdown からコードブロックを抽出（marked ライブラリの字句解析 lexer を使用）
//   3. コードブロックがない、または設定 ui.copyFullResponse が true なら全文を即コピー
//   4. それ以外は CopyDialog を開き「全文 / 各コードブロック / 今後は常に全文」から選ばせる
// コピーした内容は OS の一時ディレクトリ（例: /tmp/<CLI名>-copy/response.md）にもファイルとして保存し、
// クリップボードが使えない環境（SSH 先など）でも内容を取り出せるようにしている。
// collectRecentAssistantTexts などは export されており、テストや他の箇所からも使われる。

// 【補足】保存ファイル名の既定値、遡るアシスタント応答の最大件数、ダイアログのラベル最大表示幅（端末の桁数）。
const RESPONSE_FILENAME = 'response.md';
const MAX_LOOKBACK = 20;
const COPY_DIALOG_MAX_LABEL_WIDTH = 60;

type CodeBlock = {
  code: string;
  lang?: string;
};

type SelectionContent = {
  text: string;
  filename: string;
};

// 【補足】text 中に needle が何回出現するかを数える（重ならない出現のみ）。改行数から行数を出すのに使う。
function countOccurrences(text: string, needle: string): number {
  if (!needle) {
    return 0;
  }

  let count = 0;
  let index = 0;
  while (true) {
    const foundIndex = text.indexOf(needle, index);
    if (foundIndex === -1) {
      return count;
    }

    count += 1;
    index = foundIndex + needle.length;
  }
}

function getConversationMessages(context: CommandContext): Message[] {
  if (!Array.isArray(context.messages)) {
    return [];
  }

  return context.messages as Message[];
}

// 【補足】アシスタントメッセージの content（テキスト・ツール呼び出し・思考などのブロック配列）から、
// 空でないテキストブロックだけを取り出し、空行区切りで連結する。
// Extract<Union, 条件> は「ユニオン型のうち条件に合う型だけを取り出す」型演算子で、
// filter の型ガード（block is ...）により、以降 block.text を安全に参照できる。
function extractAssistantText(
  message: Extract<Message, { type: 'assistant' }>,
): string {
  return message.message.content
    .filter(
      (
        block,
      ): block is Extract<
        Extract<Message, { type: 'assistant' }>['message']['content'][number],
        { type: 'text' }
      > => block.type === 'text' && block.text.trim().length > 0,
    )
    .map((block) => block.text)
    .join('\n\n');
}

// 【補足】新しい順に最大 MAX_LOOKBACK 件のアシスタント応答テキストを返す（texts[0] が最新）。
// ツール呼び出しだけでテキストのない応答は数に含めない。
export function collectRecentAssistantTexts(
  messages: readonly Message[],
): string[] {
  const texts: string[] = [];

  for (
    let i = messages.length - 1;
    i >= 0 && texts.length < MAX_LOOKBACK;
    i--
  ) {
    const message = messages[i];
    if (!message || message.type !== 'assistant') {
      continue;
    }

    const text = extractAssistantText(message);
    if (text) {
      texts.push(text);
    }
  }

  return texts;
}

// 【補足】Markdown をトークン列に分解し、```で囲まれたコードブロック（type === 'code'）だけを
// { code, lang } として取り出す。flatMap で「該当なしは空配列」にして除外している。
export function extractCodeBlocks(markdown: string): CodeBlock[] {
  return marked.lexer(markdown).flatMap((token) =>
    token.type === 'code'
      ? [
          {
            code: (token as Tokens.Code).text,
            lang: (token as Tokens.Code).lang,
          },
        ]
      : [],
  );
}

// 【補足】コードブロックの言語名から保存用の拡張子を作る（例: 'ts' → '.ts'、未指定・'plaintext' → '.txt'）。
// 英数字以外は除去し、言語名に '/' や '..' が含まれていてもパスとして解釈されないようにしている。
export function fileExtension(lang: string | undefined): string {
  if (!lang) {
    return '.txt';
  }

  const sanitized = lang.replace(/[^a-zA-Z0-9]/g, '');
  if (!sanitized || sanitized === 'plaintext') {
    return '.txt';
  }

  return `.${sanitized}`;
}

// 【補足】先頭行だけを取り出し、表示幅 maxWidth を超える場合は末尾を「…」にして切り詰める。
// stringWidth は全角文字（日本語など）を幅 2 として数えるため、文字数ではなく端末上の見た目の幅で揃えられる。
function truncateLine(text: string, maxWidth: number): string {
  const firstLine = text.split('\n')[0] ?? '';
  if (stringWidth(firstLine) <= maxWidth) {
    return firstLine;
  }

  let width = 0;
  let result = '';
  const targetWidth = Math.max(maxWidth - 1, 0);

  for (const char of firstLine) {
    const charWidth = stringWidth(char);
    if (width + charWidth > targetWidth) {
      break;
    }
    result += char;
    width += charWidth;
  }

  return `${result}\u2026`;
}

// 【補足】OS の一時ディレクトリ配下の「<CLI名>-copy」フォルダ（なければ作成）に内容を書き出し、そのパスを返す。
async function writeCopyFile(text: string, filename: string): Promise<string> {
  const copyDir = path.join(os.tmpdir(), `${BRAND_CLI_SLUG}-copy`);
  const filePath = path.join(copyDir, filename);
  await fs.mkdir(copyDir, { recursive: true });
  await fs.writeFile(filePath, text, 'utf8');
  return filePath;
}

function formatCopySuccess(text: string, filePath?: string): string {
  const lineCount = countOccurrences(text, '\n') + 1;
  const charCount = text.length;
  const copied = `Copied to clipboard (${charCount} characters, ${lineCount} lines)`;

  return filePath ? `${copied}\nAlso written to ${filePath}` : copied;
}

// 【補足】クリップボードへコピーし、さらに一時ファイルにも保存する。クリップボードへのコピー失敗は例外として
// 呼び出し元に伝えるが、ファイル保存の失敗は致命的ではないため、ファイルパスなしの成功メッセージにする。
async function copyAndPersist(
  text: string,
  filename: string,
  context: CommandContext,
): Promise<string> {
  await copyToClipboard(text, context.services.settings.merged);

  try {
    const filePath = await writeCopyFile(text, filename);
    return formatCopySuccess(text, filePath);
  } catch {
    return formatCopySuccess(text);
  }
}

// 【補足】CopyDialog に並べる選択肢を作る: 「全文」→ 各コードブロック（先頭行をラベル、言語と行数を補足）→
// 「今後は常に全文をコピー」。value はコードブロックなら配列の添字（number）、それ以外は 'full' / 'always'。
function buildDialogItems(
  fullText: string,
  codeBlocks: readonly CodeBlock[],
): Array<{
  key: string;
  label: string;
  sublabel?: string;
  value: CopyDialogSelection;
}> {
  const lineCount = countOccurrences(fullText, '\n') + 1;
  const items = [
    {
      key: 'full',
      label: 'Full response',
      sublabel: `${fullText.length} chars, ${lineCount} lines`,
      value: 'full' as const,
    },
    ...codeBlocks.map((block, index) => {
      const blockLines = countOccurrences(block.code, '\n') + 1;
      const parts = [
        block.lang,
        blockLines > 1 ? `${blockLines} lines` : undefined,
      ].filter(Boolean);

      return {
        key: `code-${index}`,
        label: truncateLine(block.code, COPY_DIALOG_MAX_LABEL_WIDTH),
        sublabel: parts.length > 0 ? parts.join(', ') : undefined,
        value: index,
      };
    }),
    {
      key: 'always',
      label: 'Always copy full response',
      sublabel: 'Skip this picker in the future',
      value: 'always' as const,
    },
  ];

  return items;
}

// 【補足】ダイアログでの選択値から、コピー（保存）する本文とファイル名を決める。
// コードブロックの場合は「copy.<拡張子>」というファイル名になる。
function getSelectionContent(
  selection: CopyDialogSelection,
  fullText: string,
  codeBlocks: readonly CodeBlock[],
): SelectionContent {
  if (selection === 'full' || selection === 'always') {
    return {
      text: fullText,
      filename: RESPONSE_FILENAME,
    };
  }

  const block = codeBlocks[selection];
  if (!block) {
    throw new Error(`Invalid copy selection: ${selection}`);
  }

  return {
    text: block.code,
    filename: `copy${fileExtension(block.lang)}`,
  };
}

// 【補足】ダイアログのボタン処理を実行し、結果を会話欄に INFO（失敗時は ERROR）で表示し、
// 成否にかかわらず最後にダイアログを閉じる共通ラッパー。
async function runDialogAction(
  context: CommandContext,
  action: () => Promise<string>,
): Promise<void> {
  try {
    const text = await action();
    context.ui.addItem({ type: 'info', text }, Date.now());
  } catch (error) {
    context.ui.addItem(
      {
        type: 'error',
        text: `Failed to copy to the clipboard. ${getErrorMessage(error)}`,
      },
      Date.now(),
    );
  } finally {
    context.ui.removeComponent();
  }
}

// 【補足】引数 N を解釈し、何番目に新しい応答か（0 始まりの age）を返す。
// 戻り値は { age } か { error } のどちらか（ユニオン型）で、呼び出し側は `'error' in parsedAge` で判別する。
// 例: 引数なし → age 0（最新）、'2' → age 1。1 未満や整数でなければ使い方を、件数超過なら情報メッセージを返す。
function parseRequestedMessageAge(
  args: string,
  availableTexts: readonly string[],
): { age: number } | { error: SlashCommandActionReturn } {
  const trimmed = args.trim();
  if (!trimmed) {
    return { age: 0 };
  }

  const nth = Number(trimmed);
  if (!Number.isInteger(nth) || nth < 1) {
    return {
      error: {
        type: 'message',
        messageType: 'error',
        content: `Usage: /copy [N] where N is 1 (latest), 2, 3, ... Got: ${trimmed}`,
      },
    };
  }

  if (nth > availableTexts.length) {
    return {
      error: {
        type: 'message',
        messageType: 'info',
        content: `Only ${availableTexts.length} assistant ${availableTexts.length === 1 ? 'message' : 'messages'} available to copy`,
      },
    };
  }

  return { age: nth - 1 };
}

export const copyCommand: SlashCommand = {
  name: 'copy',
  description:
    'Copy the last assistant response to clipboard, or /copy N for the Nth-latest',
  argumentHint: '[N]',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const texts = collectRecentAssistantTexts(getConversationMessages(context));
    if (texts.length === 0) {
      return {
        type: 'message',
        messageType: 'info',
        content: 'No assistant message to copy',
      };
    }

    const parsedAge = parseRequestedMessageAge(args, texts);
    if ('error' in parsedAge) {
      return parsedAge.error;
    }

    // 【補足】コードブロックが 1 つもなければ選ぶ意味がないので、設定に関係なく全文をコピーする。
    const fullText = texts[parsedAge.age];
    const codeBlocks = extractCodeBlocks(fullText);
    const copyFullResponse =
      Boolean(context.services.settings.merged.ui?.copyFullResponse) ||
      codeBlocks.length === 0;

    if (copyFullResponse) {
      try {
        const result = await copyAndPersist(
          fullText,
          RESPONSE_FILENAME,
          context,
        );
        return {
          type: 'message',
          messageType: 'info',
          content: result,
        };
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content: `Failed to copy to the clipboard. ${getErrorMessage(error)}`,
        };
      }
    }

    // 【補足】選択ダイアログを表示する。ダイアログからは 2 種類の操作が来る:
    // - onCopySelection: クリップボードへコピー（+ 一時ファイル保存）。'always' なら ui.copyFullResponse を
    //   ユーザー設定に保存し、次回からはダイアログを出さずに全文をコピーする
    // - onWriteSelection: クリップボードを使わず、一時ファイルへの書き出しだけを行う
    return {
      type: 'custom_dialog',
      component: createElement(CopyDialog, {
        items: buildDialogItems(fullText, codeBlocks),
        onCancel: () => {
          context.ui.removeComponent();
        },
        onCopySelection: (selection: CopyDialogSelection) =>
          runDialogAction(context, async () => {
            let preferenceSaved = false;
            if (selection === 'always') {
              preferenceSaved = context.services.settings.setValue(
                SettingScope.User,
                'ui.copyFullResponse',
                true,
              );
            }

            const content = getSelectionContent(
              selection,
              fullText,
              codeBlocks,
            );
            const result = await copyAndPersist(
              content.text,
              content.filename,
              context,
            );

            return selection === 'always' && preferenceSaved
              ? `${result}\nPreference saved. Use /settings to change it.`
              : result;
          }),
        onWriteSelection: (selection: CopyDialogSelection) =>
          runDialogAction(context, async () => {
            const content = getSelectionContent(
              selection,
              fullText,
              codeBlocks,
            );
            const filePath = await writeCopyFile(
              content.text,
              content.filename,
            );
            return `Written to ${filePath}`;
          }),
      }),
    };
  },
};
