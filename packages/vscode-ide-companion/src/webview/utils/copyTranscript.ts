/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Clipboard copy support for the WebShell transcript timeline.
 *
 * The contributed `qwen-code.copyMessage` / `copyAllMessages` /
 * `copyLastReply` commands route through the extension host
 * (`WebViewProvider.sendCopyCommand`) and land back in the webview as a
 * `copyCommand` message. The pre-PR timeline copied from the legacy
 * `allMessages` list; the transcript timeline copies from the reduced
 * `DaemonTranscriptBlock`s instead.
 *
 * 日本語
 * WebShell の会話ログ（transcript）タイムラインからクリップボードへコピーする機能。
 *
 * 拡張が提供する `qwen-code.copyMessage` / `copyAllMessages` / `copyLastReply` コマンドは
 * 拡張ホスト（`WebViewProvider.sendCopyCommand`）を経由し、webview に `copyCommand` メッセージとして戻ってくる。
 * この PR 以前のタイムラインは旧来の `allMessages` リストからコピーしていたが、
 * transcript タイムラインでは集約済み（reduced）の `DaemonTranscriptBlock` からコピーする。
 */

// 【補足】このファイルの役割: 会話ログのブロック（ユーザー発言・アシスタント応答・ツール呼び出し・シェル出力など）を
// コピー用のプレーンテキスト / Markdown に変換する純粋関数群。DOM やクリップボード API には触れない。
// 呼び出し元: webview/EmbeddedApp.tsx の copyCommand 処理。
// - 「このメッセージをコピー」: findBlockByRowKey で右クリックされた行のブロックを特定 → getBlockCopyText
// - 「すべてコピー」: formatBlocksForCopyAll
// - 「最後の応答をコピー」: findLastAssistantText
// 【補足】DaemonTranscriptBlock は kind フィールドで種類を区別する判別可能ユニオン（discriminated union）。
// switch (block.kind) の各 case 内では TypeScript が型を自動的に絞り込むので、その種類固有のフィールドを安全に参照できる。

import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';

// 【補足】テキスト系ブロック（user / assistant / thought）のコピー文字列を作る。
// 本文と、添付画像を Markdown の画像記法 `![image](データ)` にしたものを空行区切りで連結する。
// 何も残らなければ null。`Extract<Union, {...}>` はユニオン型から条件に合うメンバーだけを取り出す型ユーティリティ。
function getTextBlockCopyText(
  block: Extract<
    DaemonTranscriptBlock,
    { kind: 'user' | 'assistant' | 'thought' }
  >,
): string | null {
  const parts = [
    block.text.trim(),
    ...(block.images ?? []).map((image) => `![image](${image.data})`),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('\n\n') : null;
}

// 【補足】Markdown のコードブロック用フェンス（```）を作る。
// 内容中に含まれるバッククォートの最長連続数より 1 本長い（最低 3 本）フェンスにすることで、
// 内容に ``` が含まれていてもコードブロックが途中で閉じないようにする。
// 例: 内容に ```` （4 本）があればフェンスは ````` （5 本）。
function buildFence(content: string): string {
  const longestRun = Math.max(
    0,
    ...Array.from(content.matchAll(/`+/g), (match) => match[0].length),
  );
  return '`'.repeat(Math.max(3, longestRun + 1));
}

/** Plain-text payload of one block, or null when it carries no copyable text. */
// 1 つのブロックのプレーンテキスト。コピーできる文字列が無ければ null を返す。
// 【補足】ブロック種類ごとの扱い:
// - user / assistant / thought: 本文 + 画像（getTextBlockCopyText）
// - status / error / debug / shell: text をそのまま
// - user_shell（ユーザーが ! で実行したシェル）: コマンドと出力を改行で連結
// - tool: タイトル → 入力の要約（details）→ 出力テキストや差分（getToolContentCopyParts）
// - prompt_cancelled などその他: コピー対象外（null）
export function getBlockCopyText(block: DaemonTranscriptBlock): string | null {
  switch (block.kind) {
    case 'user':
    case 'assistant':
    case 'thought':
      return getTextBlockCopyText(block);
    case 'status':
    case 'error':
    case 'debug':
    case 'shell': {
      const text = block.text.trim();
      return text ? text : null;
    }
    case 'user_shell': {
      const parts = [block.command, block.text].filter(
        (part) => typeof part === 'string' && part.trim().length > 0,
      );
      const text = parts.join('\n').trim();
      return text ? text : null;
    }
    case 'tool': {
      const parts: string[] = [];
      if (block.title.trim()) {
        parts.push(block.title.trim());
      }
      if (typeof block.details === 'string' && block.details.trim()) {
        parts.push(block.details.trim());
      }
      // `details` summarizes the tool input, not its result — also copy the
      // content parts the timeline renders (output text and diffs), matching
      // the pre-PR `formatToolCallForCopy` output.
      // `details` はツールの入力の要約であって結果ではない。そこでタイムラインが描画する
      // content 部分（出力テキストと差分）もコピーし、PR 以前の `formatToolCallForCopy` の出力に合わせる。
      for (const contentPart of getToolContentCopyParts(block)) {
        if (contentPart.trim()) {
          parts.push(contentPart);
        }
      }
      const text = parts.join('\n');
      return text ? text : null;
    }
    case 'prompt_cancelled':
      return null;
    default:
      return null;
  }
}

/**
 * Conversation-formatted copy of all message blocks (the "Copy All Messages"
 * command). Labels match the pre-PR timeline output, which included tool
 * call details alongside the text messages; shell output and status notices
 * are copied through the same `getBlockCopyText` helper so the transcript
 * timeline's extra block kinds are not silently dropped.
 *
 * 日本語
 * すべてのメッセージブロックを会話形式にまとめたコピー文字列（「Copy All Messages」コマンド用）。
 * ラベルは、テキストメッセージに加えてツール呼び出しの詳細も含めていた PR 以前のタイムライン出力に合わせている。
 * シェル出力やステータス通知も同じ `getBlockCopyText` ヘルパーでコピーするので、
 * transcript タイムラインで増えたブロック種類が黙って抜け落ちることはない。
 * 【補足】出力例:
 *   **User:** 質問文
 *   ---
 *   **[Tool: read]**
 *   ```（ツール出力をコードフェンスで囲む）```
 *   ---
 *   **Qwen Code:** 回答文
 * ブロック間は `\n\n---\n\n`（Markdown の水平線）で区切る。ツールは出力部分を見つけられればそれを
 * コードブロックで囲んで使い、無ければ getBlockCopyText の結果（タイトル等）を使う。
 */
export function formatBlocksForCopyAll(
  blocks: readonly DaemonTranscriptBlock[],
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (
      block.kind === 'tool' ||
      block.kind === 'shell' ||
      block.kind === 'user_shell' ||
      block.kind === 'status' ||
      block.kind === 'error' ||
      block.kind === 'debug'
    ) {
      const content = getBlockCopyText(block);
      if (!content) {
        continue;
      }
      if (block.kind === 'tool') {
        const label = block.toolKind ?? block.toolName ?? 'tool';
        const toolParts = getToolContentCopyParts(block, true);
        parts.push(
          `**[Tool: ${label}]**\n\n${toolParts.length > 0 ? toolParts.join('\n\n') : content}`,
        );
      } else if (block.kind === 'status') {
        parts.push(`**Status:** ${content}`);
      } else if (block.kind === 'user_shell') {
        parts.push(`**User Shell:** ${content}`);
      } else if (block.kind === 'error') {
        parts.push(`**Error:** ${content}`);
      } else if (block.kind === 'debug') {
        parts.push(`**Debug:** ${content}`);
      } else {
        parts.push(`**Shell:** ${content}`);
      }
      continue;
    }
    if (
      block.kind !== 'user' &&
      block.kind !== 'assistant' &&
      block.kind !== 'thought'
    ) {
      continue;
    }
    const content = getTextBlockCopyText(block);
    if (!content) {
      continue;
    }
    if (block.kind === 'user') {
      parts.push(`**User:** ${content}`);
    } else if (block.kind === 'thought') {
      parts.push(`**Thinking:** ${content}`);
    } else {
      parts.push(`**Qwen Code:** ${content}`);
    }
  }
  return parts.join('\n\n---\n\n');
}

/** Text of the most recent non-empty assistant block ("Copy Last Reply"). */
// 空でない最新のアシスタントブロックの本文（「Copy Last Reply」コマンド用）。末尾から逆順に探す。
export function findLastAssistantText(
  blocks: readonly DaemonTranscriptBlock[],
): string | null {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block && block.kind === 'assistant' && block.text.trim()) {
      return block.text;
    }
  }
  return null;
}

/**
 * Copy-text of a tool block's `content` entries (output text and diffs).
 * Mirrors the shapes `normalizeToolContent` accepts in web-shell and the
 * `---/+++` diff rendering of the pre-PR `formatToolCallForCopy`.
 *
 * 日本語
 * ツールブロックの `content` 要素（出力テキストと差分）のコピー用テキスト。
 * web-shell の `normalizeToolContent` が受け付ける形と、PR 以前の `formatToolCallForCopy` の
 * `---/+++` 形式の差分表示をなぞっている。
 * 【補足】content は unknown 型（中身の形が保証されない）なので、typeof / Array.isArray で 1 つずつ
 * 形を確認してから値を取り出している（Java で instanceof を確認してからキャストするのに近い）。
 * - type 'content': body.text を取り出す。
 * - type 'diff': oldText があれば全行に '-'、newText の全行に '+' を付けた簡易 diff を作る
 *   （行単位の差分計算はしない）。oldText が無い（新規ファイル）なら「パス:」+ 新しい内容。
 * wrapCodeBlock が true（Copy All 用）のときは Markdown のコードフェンスで囲む。
 */
function getToolContentCopyParts(
  block: { content?: unknown },
  wrapCodeBlock = false,
): string[] {
  if (!Array.isArray(block.content)) {
    return [];
  }
  const parts: string[] = [];
  for (const entry of block.content) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    if (record.type === 'content') {
      const body = record.content;
      if (
        body &&
        typeof body === 'object' &&
        typeof (body as Record<string, unknown>).text === 'string'
      ) {
        const text = (body as Record<string, unknown>).text as string;
        parts.push(
          wrapCodeBlock
            ? `${buildFence(text)}\n${text}\n${buildFence(text)}`
            : text,
        );
      }
      continue;
    }
    if (record.type === 'diff' && typeof record.newText === 'string') {
      const filePath = typeof record.path === 'string' ? record.path : '';
      const oldText = record.oldText;
      if (typeof oldText === 'string' && oldText.length > 0) {
        const oldLines = oldText
          .split('\n')
          .map((line) => `-${line}`)
          .join('\n');
        const newLines = record.newText
          .split('\n')
          .map((line) => `+${line}`)
          .join('\n');
        const diff = `--- ${filePath}\n+++ ${filePath}\n${oldLines}\n${newLines}`;
        parts.push(
          wrapCodeBlock
            ? `${buildFence(diff)}diff\n${diff}\n${buildFence(diff)}`
            : diff,
        );
      } else {
        const text = record.newText;
        parts.push(
          wrapCodeBlock
            ? `${filePath}:\n${buildFence(text)}\n${text}\n${buildFence(text)}`
            : `${filePath}:\n${text}`,
        );
      }
    }
  }
  return parts;
}

/**
 * Map a captured `data-message-row-key` value to its transcript block.
 * MessageList keys message rows as `msg:<message id>`; the message id is the
 * block id, optionally with a projection suffix (e.g. `-ip`, `-t-2`). Tool
 * rows carry the web-shell tool-group prefix `msg:tg-<block id>`; the prefix
 * is stripped before matching. Merged tool groups share the first block's
 * group key and the row key cannot identify a later tool inside the group
 * box, so a group row resolves to the group's first tool block. An exact id
 * match always wins; among projection prefixes the longest block id matches,
 * so one block's id can never shadow a sibling whose id extends it (e.g.
 * block `a` must not capture keys belonging to block `a-1`).
 *
 * 日本語
 * 取得した `data-message-row-key` の値を、対応する transcript ブロックに対応付ける。
 * MessageList はメッセージ行のキーを `msg:<message id>` とし、message id はブロック ID に、場合によって
 * 投影用のサフィックス（例: `-ip`, `-t-2`）が付いたもの。ツール行は web-shell のツールグループ接頭辞付きで
 * `msg:tg-<block id>` となるので、照合前に接頭辞を取り除く。結合されたツールグループは最初のブロックの
 * グループキーを共有し、行キーからはグループ枠内の 2 個目以降のツールを特定できないため、グループ行は
 * グループ先頭のツールブロックに解決される。ID の完全一致が常に優先され、接頭辞一致の中では最も長い
 * ブロック ID が選ばれる。これにより、あるブロックの ID が、それを延長した ID を持つ兄弟ブロックを
 * 覆い隠すことはない（例: ブロック `a` がブロック `a-1` のキーを横取りしてはならない）。
 * 【補足】rowKey は EmbeddedApp.tsx で右クリック（コンテキストメニュー）時に DOM 属性から記録された値。
 * 照合手順:
 * 1. 'msg:' で始まらなければ null。
 * 2. 'msg:' と 'tg-' を剥がしてメッセージキーにする。
 * 3. 完全一致するブロックがあれば即座に返す。
 * 4. 無ければ「キーが `<block.id>-` で始まる」ブロックのうち、ID が最も長いものを返す。
 */
export function findBlockByRowKey(
  blocks: readonly DaemonTranscriptBlock[],
  rowKey: string | null,
): DaemonTranscriptBlock | null {
  if (!rowKey || !rowKey.startsWith('msg:')) {
    return null;
  }
  let messageKey = rowKey.slice('msg:'.length);
  if (messageKey.startsWith('tg-')) {
    messageKey = messageKey.slice('tg-'.length);
  }
  let best: DaemonTranscriptBlock | null = null;
  for (const block of blocks) {
    if (messageKey === block.id) {
      return block;
    }
    if (
      messageKey.startsWith(`${block.id}-`) &&
      (best === null || block.id.length > best.id.length)
    ) {
      best = block;
    }
  }
  return best;
}
