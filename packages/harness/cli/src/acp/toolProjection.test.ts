/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  projectToolCall,
  projectToolCallUpdate,
  projectTerminalOutputUpdate,
  toAcpToolCallContent,
} from './toolProjection.js';

// 【補足】このファイルの役割: toolProjection.ts のユニットテスト。エージェント内部のツール呼び出し（名前・入力・結果）を、
// ACP クライアント（IDE）が表示する ToolCall / ToolCallUpdate（タイトル・種類 kind・対象ファイル locations・
// 表示内容 content・端末メタデータ _meta）へ変換する純粋関数群を検証する。
// 呼び出し元は toolCallPublisher.ts（ツール進行の通知）と acpSessionHost.ts。IDE 上でツール呼び出しが
// 差分・端末・Markdown として正しく見えるかを左右する部分。
describe('toolProjection', () => {
  // 【補足】ファイル書き込み（Write）は kind: 'edit' になり、対象パスが locations に入り、content は
  // 新規作成の差分（oldText: null → newText）として IDE の差分ビューで表示できる形になること。
  // _meta.qwen.toolName に元のツール名を残す（クライアント側で識別するため）。
  it('projects write calls as edit diffs with locations', () => {
    expect(
      projectToolCall({
        toolCallId: 'call-1',
        name: 'Write',
        input: { file_path: '/tmp/file.txt', content: 'hello' },
      }),
    ).toMatchObject({
      toolCallId: 'call-1',
      title: 'Write /tmp/file.txt',
      _meta: { qwen: { toolName: 'Write' } },
      kind: 'edit',
      locations: [{ path: '/tmp/file.txt' }],
      content: [
        {
          type: 'diff',
          path: '/tmp/file.txt',
          oldText: null,
          newText: 'hello',
        },
      ],
    });
  });

  // 【補足】履歴に保存された「コンパクト」な結果（ファイル全体ではなくパッチ文字列 diff だけを持つ）は、
  // 全文の差分ブロックを復元しようとせず、```diff のコードブロック（テキスト）として表示すること。
  // ファイル全体を保持しないので表示サイズが抑えられる（bounded）。
  it('renders compact persisted file results as bounded patch text', () => {
    expect(
      toAcpToolCallContent({
        success: true,
        file_path: '/tmp/file.txt',
        diff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
        additions: 1,
        deletions: 1,
      }),
    ).toEqual([
      {
        type: 'content',
        content: {
          type: 'text',
          text: '```diff\n@@ -1,1 +1,1 @@\n-old\n+new\n```',
        },
      },
    ]);
  });

  // 【補足】ファイル本文が省略された結果（contentOmitted: true、newContent は空文字）を、
  // 「ファイルを空にした差分」と誤解して表示しないこと。代わりに fileDiff のパッチ文字列を表示する。
  // 誤解すると IDE 上で全行削除のように見え、利用者を混乱させるため。
  it('does not reinterpret omitted file bodies as an empty ACP diff', () => {
    expect(
      toAcpToolCallContent({
        fileName: 'file.txt',
        filePath: '/tmp/file.txt',
        fileDiff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
        contentOmitted: true,
        originalContent: null,
        newContent: '',
      }),
    ).toEqual([
      {
        type: 'content',
        content: {
          type: 'text',
          text: '```diff\n@@ -1,1 +1,1 @@\n-old\n+new\n```',
        },
      },
    ]);
  });

  // 【補足】以下、シェル系ツール（Bash / PowerShell）の表示。クライアントが端末表示に対応している場合（supportsTerminalOutput）:
  //   開始時: kind 'execute'、タイトルはコマンド文字列、content は端末ブロック（terminalId = toolCallId）、
  //           _meta.terminal_info で端末の開始を伝える。
  it.each(['Bash', 'PowerShell'])(
    'projects shell calls as pending terminal blocks when supported (%s)',
    (name) => {
      expect(
        projectToolCall({
          toolCallId: 'call-2',
          name,
          input: { command: 'npm test' },
          supportsTerminalOutput: true,
        }),
      ).toMatchObject({
        toolCallId: 'call-2',
        status: 'pending',
        title: 'npm test',
        kind: 'execute',
        content: [{ type: 'terminal', terminalId: 'call-2' }],
        _meta: {
          terminal_info: { terminal_id: 'call-2' },
        },
      });
    },
  );

  // 【補足】出力: status を含まない別の更新として _meta.terminal_output に出力データを載せる。
  it.each(['Bash', 'PowerShell'])(
    'projects terminal output as a separate metadata update (%s)',
    (name) => {
      expect(
        projectTerminalOutputUpdate({
          toolCallId: 'call-2',
          name,
          content: 'done',
          supportsTerminalOutput: true,
        }),
      ).toEqual({
        toolCallId: 'call-2',
        _meta: {
          terminal_output: {
            terminal_id: 'call-2',
            data: 'done',
          },
        },
      });
    },
  );

  // 【補足】完了: completed と、_meta.terminal_exit（終了コード 0、シグナルなし）で端末の終了を伝える。
  it.each(['Bash', 'PowerShell'])(
    'projects shell completion with terminal exit metadata when supported (%s)',
    (name) => {
      expect(
        projectToolCallUpdate({
          toolCallId: 'call-2',
          name,
          content: 'done',
          supportsTerminalOutput: true,
        }),
      ).toMatchObject({
        toolCallId: 'call-2',
        status: 'completed',
        content: [{ type: 'terminal', terminalId: 'call-2' }],
        rawOutput: 'done',
        _meta: {
          terminal_exit: {
            terminal_id: 'call-2',
            exit_code: 0,
            signal: null,
          },
        },
      });
    },
  );

  // 【補足】端末表示に非対応のクライアントでは、シェル出力を ```console の Markdown コードブロックにして表示する。
  it.each(['Bash', 'PowerShell'])(
    'formats shell output as console markdown when terminal output is unsupported (%s)',
    (name) => {
      expect(
        projectToolCallUpdate({
          toolCallId: 'call-3',
          name,
          content: 'Cargo.lock\nCargo.toml\n',
          supportsTerminalOutput: false,
        }).content,
      ).toEqual([
        {
          type: 'content',
          content: {
            type: 'text',
            text: '```console\nCargo.lock\nCargo.toml\n```',
          },
        },
      ]);
    },
  );

  // 【補足】ファイル読み取り（Read）の出力自体に ``` が含まれる場合、それより長いバッククォート列（````）で囲む
  // 「動的なフェンス」にすること。同じ長さで囲むと内側の ``` でコードブロックが途中で閉じ、表示が崩れるため。
  it('wraps read output in a dynamic markdown fence', () => {
    expect(
      projectToolCallUpdate({
        toolCallId: 'call-4',
        name: 'Read',
        content: 'for example:\n```markdown\nHello\n```\n',
      }).content,
    ).toEqual([
      {
        type: 'content',
        content: {
          type: 'text',
          text: '````\nfor example:\n```markdown\nHello\n```\n````',
        },
      },
    ]);
  });

  // 【補足】エラー（isError）の場合は、端末表示対応クライアントでも端末ブロックではなく、
  // 言語指定なしの ``` コードブロックでエラーメッセージを見せる。
  it.each(['Bash', 'PowerShell'])(
    'wraps error output in a markdown fence (%s)',
    (name) => {
      expect(
        projectToolCallUpdate({
          toolCallId: 'call-5',
          name,
          content: 'command not found: nope',
          isError: true,
          supportsTerminalOutput: true,
        }).content,
      ).toEqual([
        {
          type: 'content',
          content: {
            type: 'text',
            text: '```\ncommand not found: nope\n```',
          },
        },
      ]);
    },
  );

  // 【補足】結果がテキストブロックの配列（[{type:'text', text}, ...]）で届いた場合も、改行で連結してから
  // 整形すること（配列のまま JSON 表示などにならない）。
  it.each(['Bash', 'PowerShell'])(
    'joins text block arrays before formatting tool output (%s)',
    (name) => {
      expect(
        projectToolCallUpdate({
          toolCallId: 'call-6',
          name,
          content: [
            { type: 'text', text: 'line1' },
            { type: 'text', text: 'line2' },
          ],
        }).content,
      ).toEqual([
        {
          type: 'content',
          content: {
            type: 'text',
            text: '```console\nline1\nline2\n```',
          },
        },
      ]);
    },
  );
});
