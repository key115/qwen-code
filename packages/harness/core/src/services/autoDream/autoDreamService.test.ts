/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: autoDreamService.ts の collectAutoMemoryWritePaths のテスト。
// この関数は、AutoDream のフォークエージェントが出力したメッセージ列から
// 「メモリディレクトリ内に実際に書き込みが成功したファイル」のパスを集める。
// 結果は AutoDream の完了報告（どのメモリが更新されたか）に使われるため、
// 失敗した書き込みや結果が無い書き込みを数えてしまうと誤った報告になる。
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Message as TranscriptMessage } from '../../protocol/transcript/message.js';
import {
  EDIT_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../tools/tool-names.js';
import { collectAutoMemoryWritePaths } from './autoDreamService.js';

// 【補足】アシスタント（LLM）がツールを呼び出したメッセージ（tool_use ブロック）を作るヘルパー。
// 下の toolResult はそれに対応するツール実行結果（tool_result、tool_use_id で紐づく）を作る。
function assistantToolUse(
  id: string,
  name: string,
  filePath: string,
): TranscriptMessage {
  return {
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id,
          name,
          input: { file_path: filePath },
        },
      ],
    },
  } as unknown as TranscriptMessage;
}

function toolResult(id: string, isError: boolean): TranscriptMessage {
  return {
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: isError ? 'failed' : 'ok',
          is_error: isError,
        },
      ],
    },
  } as unknown as TranscriptMessage;
}

describe('collectAutoMemoryWritePaths', () => {
  // 【補足】3 つのツール呼び出しのうち:
  //   - write-ok: 成功結果あり → 数える
  //   - edit-failed: is_error: true の結果 → 数えない
  //   - write-missing: 対応する結果が無い（途中で中断された等）→ 数えない
  // 結果として ok.md だけが返ることを確認する。
  it('counts only write/edit tools with successful tool results', () => {
    const cwd = '/tmp/test-dream-project';
    const memoryDir = path.join(cwd, 'memory');
    const okPath = path.join(memoryDir, 'ok.md');
    const failedPath = path.join(memoryDir, 'failed.md');
    const missingResultPath = path.join(memoryDir, 'missing.md');

    expect(
      collectAutoMemoryWritePaths(
        [
          assistantToolUse('write-ok', WRITE_FILE_TOOL_NAME, okPath),
          assistantToolUse('edit-failed', EDIT_TOOL_NAME, failedPath),
          assistantToolUse(
            'write-missing',
            WRITE_FILE_TOOL_NAME,
            missingResultPath,
          ),
          toolResult('write-ok', false),
          toolResult('edit-failed', true),
        ],
        memoryDir,
        cwd,
      ),
    ).toEqual([okPath]);
  });
});
