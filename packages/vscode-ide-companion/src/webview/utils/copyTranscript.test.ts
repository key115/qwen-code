/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  findBlockByRowKey,
  findLastAssistantText,
  formatBlocksForCopyAll,
  getBlockCopyText,
} from './copyTranscript.js';

// 【補足】このファイルの役割: copyTranscript.ts（会話ログのブロックをクリップボード用テキストに変換する関数群）のテスト。
// これらの関数は webview/EmbeddedApp.tsx の copyCommand 処理（「メッセージをコピー」「すべてコピー」
// 「最後の応答をコピー」）から呼ばれるため、コピー結果の文字列フォーマットそのものを厳密に検証している。
// 以下の textBlock / toolBlock / shellBlock / userShellBlock / statusBlock は、テスト用に最小限の
// DaemonTranscriptBlock を作るヘルパー（テストデータのファクトリ）。時刻系フィールドはすべて 0 で固定。
// `satisfies DaemonTranscriptBlock` は「この値が型に適合するか」をコンパイル時に検査しつつ、
// 推論されたリテラル型（例: kind: 'tool'）を保ったままにする TypeScript の構文（Java には無い）。

type TextKind = 'user' | 'assistant' | 'thought' | 'error' | 'debug';

function textBlock(kind: TextKind, id: string, text: string) {
  return {
    kind,
    id,
    text,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } satisfies DaemonTranscriptBlock;
}

function toolBlock(
  id: string,
  title: string,
  details?: string,
  toolKind?: string,
) {
  return {
    kind: 'tool',
    id,
    toolCallId: `${id}-call`,
    title,
    status: 'completed',
    preview: { kind: 'generic', summary: '' },
    details,
    toolKind,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } satisfies DaemonTranscriptBlock;
}

function shellBlock(id: string, text: string) {
  return {
    kind: 'shell',
    id,
    text,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } satisfies DaemonTranscriptBlock;
}

function userShellBlock(id: string, command: string, text: string) {
  return {
    kind: 'user_shell',
    id,
    command,
    text,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } satisfies DaemonTranscriptBlock;
}

function statusBlock(id: string, text: string) {
  return {
    kind: 'status',
    id,
    text,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  } satisfies DaemonTranscriptBlock;
}

// 【補足】getBlockCopyText: 1 ブロック分のコピー文字列を作る。右クリックメニューの「このメッセージをコピー」で使われる。
// 空白だけのブロックは null（コピー対象なし）、ツールブロックは「タイトル + 詳細 + 出力内容/差分」を改行で連結する。
describe('getBlockCopyText', () => {
  it('copies text blocks', () => {
    expect(getBlockCopyText(textBlock('assistant', 'a-1', 'hello'))).toBe(
      'hello',
    );
  });

  it('skips whitespace-only blocks', () => {
    expect(getBlockCopyText(textBlock('user', 'u-1', '   '))).toBeNull();
  });

  it('copies tool title and details', () => {
    expect(getBlockCopyText(toolBlock('t-1', 'Ran ls', '2 files'))).toBe(
      'Ran ls\n2 files',
    );
    expect(getBlockCopyText(toolBlock('t-2', 'Ran ls'))).toBe('Ran ls');
  });

  // 【補足】ツールの content（テキスト出力やファイル差分）がタイトル・詳細の後ろに付くことを確認する。
  // 差分（diff）は unified diff 風に「--- パス / +++ パス / -旧 / +新」の形へ整形される。
  it('copies tool content text and diffs after title and details', () => {
    const tool: DaemonTranscriptBlock = {
      ...toolBlock('t-1', 'Edited app.ts', '{"path":"src/app.ts"}'),
      content: [
        { type: 'content', content: { type: 'text', text: 'Updated 1 path.' } },
        {
          type: 'diff',
          path: 'src/app.ts',
          oldText: 'const a = 1;',
          newText: 'const a = 2;',
        },
      ],
    };
    expect(getBlockCopyText(tool)).toBe(
      [
        'Edited app.ts',
        '{"path":"src/app.ts"}',
        'Updated 1 path.',
        '--- src/app.ts\n+++ src/app.ts\n-const a = 1;\n+const a = 2;',
      ].join('\n'),
    );
  });

  // 【補足】新規作成のように oldText が無い差分は、--- / +++ ではなく「パス:」+ 新しい内容だけで表す。
  it('renders creation-style diffs without an old text', () => {
    const tool: DaemonTranscriptBlock = {
      ...toolBlock('t-1', 'Created notes.md'),
      content: [{ type: 'diff', path: 'notes.md', newText: 'hello' }],
    };
    expect(getBlockCopyText(tool)).toBe('Created notes.md\nnotes.md:\nhello');
  });

  // 【補足】content はデーモンから受け取る外部データなので、null・未対応の type（terminal）・素の文字列など
  // 想定外の要素が混ざっても例外にせず読み飛ばすことを確認する（防御的な実装の検証）。
  it('ignores malformed tool content entries', () => {
    const tool: DaemonTranscriptBlock = {
      ...toolBlock('t-1', 'Ran ls'),
      content: [null, { type: 'terminal', terminalId: 'x' }, 'str'],
    };
    expect(getBlockCopyText(tool)).toBe('Ran ls');
  });
});

// 【補足】formatBlocksForCopyAll: 会話全体を Markdown 形式でまとめる（「すべてコピー」）。
// 各ブロックに **User:** / **Qwen Code:** などの見出しを付け、ブロック間を `\n\n---\n\n`（水平線）で区切る。
// 最初のテストは、旧タイムライン（pre-PR）と同じラベル表記になっていること（後方互換）を全種類のブロックで確認する。
describe('formatBlocksForCopyAll', () => {
  it('labels conversation blocks like the pre-PR timeline, including tool and shell output', () => {
    const blocks = [
      textBlock('user', 'u-1', 'question'),
      toolBlock('t-1', 'Ran ls', '2 files', 'execute'),
      shellBlock('s-1', 'agent shell output'),
      userShellBlock('us-1', 'ls -la', 'user shell output'),
      statusBlock('st-1', 'Compacting context'),
      textBlock('error', 'e-1', 'Model stream interrupted'),
      textBlock('debug', 'd-1', 'retrying request'),
      textBlock('thought', 'th-1', 'pondering'),
      textBlock('assistant', 'a-1', 'answer'),
    ];
    expect(formatBlocksForCopyAll(blocks)).toBe(
      [
        '**User:** question',
        '**[Tool: execute]**\n\nRan ls\n2 files',
        '**Shell:** agent shell output',
        '**User Shell:** ls -la\nuser shell output',
        '**Status:** Compacting context',
        '**Error:** Model stream interrupted',
        '**Debug:** retrying request',
        '**Thinking:** pondering',
        '**Qwen Code:** answer',
      ].join('\n\n---\n\n'),
    );
  });

  // 【補足】ツールのラベルは toolKind → toolName → 'tool' の優先順で決まる（フォールバック）ことを確認する。
  it('falls back to the tool name or a generic label when no tool kind is set', () => {
    const namedTool: DaemonTranscriptBlock = {
      ...toolBlock('t-1', 'Read file'),
      toolName: 'read_file',
    };
    const blocks = [namedTool, toolBlock('t-2', 'Did work')];
    expect(formatBlocksForCopyAll(blocks)).toBe(
      '**[Tool: read_file]**\n\nRead file\n\n---\n\n**[Tool: tool]**\n\nDid work',
    );
  });

  // 【補足】中身が空のブロックは見出しだけの行や余分な区切り線を出さず、丸ごと省かれることを確認する。
  it('skips tool, shell, and status blocks without copyable text', () => {
    const blocks = [
      toolBlock('t-1', '   '),
      shellBlock('s-1', '  '),
      statusBlock('st-1', ''),
      textBlock('assistant', 'a-1', 'answer'),
    ];
    expect(formatBlocksForCopyAll(blocks)).toBe('**Qwen Code:** answer');
  });

  it('returns an empty string when there is nothing to copy', () => {
    expect(formatBlocksForCopyAll([])).toBe('');
  });
});

// 【補足】findLastAssistantText: 「最後の応答をコピー」用。末尾から探し、空白だけのアシスタントブロック
// （ストリーミング途中など）は飛ばして、直近の中身があるアシスタント応答を返す。
describe('findLastAssistantText', () => {
  it('returns the most recent non-empty assistant block', () => {
    const blocks = [
      textBlock('assistant', 'a-1', 'first'),
      textBlock('user', 'u-1', 'next'),
      textBlock('assistant', 'a-2', 'second'),
      textBlock('assistant', 'a-3', '   '),
    ];
    expect(findLastAssistantText(blocks)).toBe('second');
  });

  it('returns null without an assistant block', () => {
    expect(findLastAssistantText([textBlock('user', 'u-1', 'hi')])).toBeNull();
  });
});

// 【補足】findBlockByRowKey: 画面の行キー（MessageList が付ける React の key、例 'msg:a-1'）から元のブロックを探す。
// 右クリックされた行に対応するブロックを特定するために使う。行キーには次の揺れがあるため、その解決規則を検証する:
// - 'msg:' 接頭辞がないキー（'slot:header' など）や null は対象外 → null。
// - ツール行は 'msg:tg-<ブロックID>' 形式なので 'tg-' を取り除いて照合する。
// - 1 ブロックを複数行に分けて表示する場合、'<ブロックID>-ip' のような接尾辞付きキーになる（projected key）。
//   そのため「キー === ID」の完全一致を最優先し、無ければ「キーが `ID-` で始まる」ブロックのうち ID が最長のものを選ぶ。
//   単純な前方一致だと 'a-10' が 'a-1' に誤マッチしたり、'a' と 'a-1' を取り違えたりするため。
describe('findBlockByRowKey', () => {
  const blocks = [
    textBlock('user', 'u-1', 'question'),
    textBlock('assistant', 'a-1', 'answer'),
  ];

  it('matches an exact message key', () => {
    expect(findBlockByRowKey(blocks, 'msg:a-1')).toBe(blocks[1]);
  });

  it('matches projected message keys derived from a block id', () => {
    expect(findBlockByRowKey(blocks, 'msg:a-1-ip')).toBe(blocks[1]);
  });

  it('resolves tool-group row keys carrying the tg- prefix', () => {
    const toolBlocks = [
      textBlock('user', 'user-1', 'question'),
      textBlock('assistant', 'assistant-2', 'answer'),
      toolBlock('tool-3', 'Ran ls'),
      toolBlock('tool-4', 'Ran pwd'),
    ];
    // MessageList keys tool rows as msg:tg-<block id>; merged groups share
    // the first block's key, which resolves to the group's first block.
    // （訳）MessageList はツール行のキーを msg:tg-<ブロックID> にする。複数のツールをまとめたグループは
    // 先頭ブロックのキーを共有するので、そのキーはグループの先頭ブロックに解決される。
    expect(findBlockByRowKey(toolBlocks, 'msg:tg-tool-3')).toBe(toolBlocks[2]);
    expect(findBlockByRowKey(toolBlocks, 'msg:tg-tool-3-ip')).toBe(
      toolBlocks[2],
    );
    expect(findBlockByRowKey(toolBlocks, 'msg:tg-zz-9')).toBeNull();
  });

  it('ignores non-message rows and unknown keys', () => {
    expect(findBlockByRowKey(blocks, 'slot:header')).toBeNull();
    expect(findBlockByRowKey(blocks, 'msg:zz-9')).toBeNull();
    expect(findBlockByRowKey(blocks, null)).toBeNull();
  });

  it('does not match across block id prefixes', () => {
    expect(findBlockByRowKey(blocks, 'msg:a-10')).toBeNull();
  });

  it('prefers the exact block when one id dash-prefixes a sibling id', () => {
    const ambiguous = [
      textBlock('user', 'a', 'first'),
      textBlock('assistant', 'a-1', 'second'),
    ];
    expect(findBlockByRowKey(ambiguous, 'msg:a-1')).toBe(ambiguous[1]);
    expect(findBlockByRowKey(ambiguous, 'msg:a')).toBe(ambiguous[0]);
  });

  it('matches projection suffixes against the longest block id, not the first', () => {
    const ambiguous = [
      textBlock('user', 'a', 'first'),
      textBlock('assistant', 'a-1', 'second'),
    ];
    expect(findBlockByRowKey(ambiguous, 'msg:a-1-ip')).toBe(ambiguous[1]);
    expect(findBlockByRowKey(ambiguous, 'msg:a-1-t-2')).toBe(ambiguous[1]);
    expect(findBlockByRowKey(ambiguous, 'msg:a-ip')).toBe(ambiguous[0]);
  });
});
