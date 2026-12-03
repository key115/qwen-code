/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-orchestration.ts の partitionToolCalls() のテスト。
// モデルは 1 回の応答で複数のツール呼び出しを返すことがある。partitionToolCalls はそれを
// 「並行実行してよいまとまり（concurrent バッチ）」と「1 つずつ順に実行するまとまり（serial バッチ）」に分ける。
//   - 各ツールの isConcurrencySafe(args) が true なら並行実行して安全（例: Read / Grep / Glob の読み取り）
//   - 連続する安全なツールは 1 つのバッチにまとめ、安全でないツール（Shell / Write 等）は 1 件ずつのバッチにする
//   - 元の呼び出し順序は保つ（例: [Glob, Grep, Shell, Read, Read] → [並行{Glob,Grep}, 直列{Shell}, 並行{Read,Read}]）
// 読み取りと書き込みが同時に走って結果が食い違うのを防ぎつつ、読み取りは並行化して速くするのが目的。
import { describe, it, expect, vi } from 'vitest';
import { partitionToolCalls, type ToolResolver } from './tool-orchestration.js';
import type { ToolCallRequestInfo } from '../tool-executor/types.js';
import type { AnyDeclarativeTool } from './tools.js';
import {
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from './tool-names.js';

/** Helper: build a minimal ToolCallRequestInfo stub. （訳）最小限の ToolCallRequestInfo スタブを作るヘルパー。 */
function makeRequest(name: string, callId?: string): ToolCallRequestInfo {
  return {
    callId: callId ?? `call-${name}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    args: {},
    prompt_id: 'test',
  };
}

/** Helper: build a minimal AnyDeclarativeTool stub with concurrency control. （訳）並行実行可否を指定できる最小限のツールスタブを作る。 */
function makeTool(name: string, isSafe: boolean): AnyDeclarativeTool {
  return {
    name,
    isConcurrencySafe: vi.fn().mockReturnValue(isSafe),
  } as unknown as AnyDeclarativeTool;
}

/** Helper: build a ToolResolver from a map of tool stubs. （訳）ツールスタブの辞書から ToolResolver（名前→ツール）を作る。 */
function makeResolver(tools: Record<string, AnyDeclarativeTool>): ToolResolver {
  return (name: string) => tools[name];
}

describe('partitionToolCalls', () => {
  it('returns empty array for empty input', () => {
    const resolver = makeResolver({});
    const result = partitionToolCalls([], resolver);
    expect(result).toEqual([]);
  });

  it('groups consecutive safe tools into a single concurrent batch', () => {
    const tools = {
      [GLOB_TOOL_NAME]: makeTool(GLOB_TOOL_NAME, true),
      [GREP_TOOL_NAME]: makeTool(GREP_TOOL_NAME, true),
      [READ_FILE_TOOL_NAME]: makeTool(READ_FILE_TOOL_NAME, true),
    };
    const resolver = makeResolver(tools);
    const requests = [
      makeRequest(GLOB_TOOL_NAME),
      makeRequest(GREP_TOOL_NAME),
      makeRequest(READ_FILE_TOOL_NAME),
    ];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(1);
    expect(result[0].isConcurrent).toBe(true);
    expect(result[0].requests).toHaveLength(3);
    expect(result[0].requests[0].name).toBe(GLOB_TOOL_NAME);
    expect(result[0].requests[1].name).toBe(GREP_TOOL_NAME);
    expect(result[0].requests[2].name).toBe(READ_FILE_TOOL_NAME);
  });

  it('puts each non-safe tool in its own serial batch', () => {
    const tools = {
      shell: makeTool('shell', false),
      [WRITE_FILE_TOOL_NAME]: makeTool(WRITE_FILE_TOOL_NAME, false),
    };
    const resolver = makeResolver(tools);
    const requests = [makeRequest('shell'), makeRequest(WRITE_FILE_TOOL_NAME)];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(2);
    expect(result[0].isConcurrent).toBe(false);
    expect(result[0].requests).toHaveLength(1);
    expect(result[0].requests[0].name).toBe('shell');
    expect(result[1].isConcurrent).toBe(false);
    expect(result[1].requests).toHaveLength(1);
    expect(result[1].requests[0].name).toBe(WRITE_FILE_TOOL_NAME);
  });

  it('interleaves concurrent and serial batches correctly', () => {
    // （訳/補足）[Glob, Grep, Shell, ReadFile, ReadFile] の 5 件は、
    // [{並行: Glob,Grep}, {直列: Shell}, {並行: ReadFile,ReadFile}] の 3 バッチになる。
    // [Glob, Grep, Shell, ReadFile, ReadFile]
    // -> [{concurrent: Glob,Grep}, {serial: Shell}, {concurrent: ReadFile,ReadFile}]
    const tools = {
      [GLOB_TOOL_NAME]: makeTool(GLOB_TOOL_NAME, true),
      [GREP_TOOL_NAME]: makeTool(GREP_TOOL_NAME, true),
      shell: makeTool('shell', false),
      [READ_FILE_TOOL_NAME]: makeTool(READ_FILE_TOOL_NAME, true),
    };
    const resolver = makeResolver(tools);
    const requests = [
      makeRequest(GLOB_TOOL_NAME),
      makeRequest(GREP_TOOL_NAME),
      makeRequest('shell'),
      makeRequest(READ_FILE_TOOL_NAME, 'read1'),
      makeRequest(READ_FILE_TOOL_NAME, 'read2'),
    ];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(3);

    expect(result[0].isConcurrent).toBe(true);
    expect(result[0].requests.map((r) => r.name)).toEqual([
      GLOB_TOOL_NAME,
      GREP_TOOL_NAME,
    ]);

    expect(result[1].isConcurrent).toBe(false);
    expect(result[1].requests.map((r) => r.name)).toEqual(['shell']);

    expect(result[2].isConcurrent).toBe(true);
    expect(result[2].requests.map((r) => r.name)).toEqual([
      READ_FILE_TOOL_NAME,
      READ_FILE_TOOL_NAME,
    ]);
  });

  // 【補足】登録されていないツールは安全かどうか分からないので、安全側に倒して直列扱いにする。
  it('treats unknown tools as non-safe (serial)', () => {
    const resolver = makeResolver({}); // no tools registered （ツールを 1 つも登録しない）
    const requests = [makeRequest('unknown_tool')];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(1);
    expect(result[0].isConcurrent).toBe(false);
    expect(result[0].requests[0].name).toBe('unknown_tool');
  });

  // 【補足】未知のツールが間に入ると、前後の安全なツールは別々のバッチに分かれる（順序を保つため）。
  it('unknown tool breaks a concurrent batch', () => {
    const tools = {
      [GLOB_TOOL_NAME]: makeTool(GLOB_TOOL_NAME, true),
      [GREP_TOOL_NAME]: makeTool(GREP_TOOL_NAME, true),
    };
    const resolver = makeResolver(tools);
    const requests = [
      makeRequest(GLOB_TOOL_NAME),
      makeRequest('mystery'), // unknown — serial （未知のツール → 直列扱い）
      makeRequest(GREP_TOOL_NAME),
    ];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(3);
    expect(result[0].isConcurrent).toBe(true);
    expect(result[0].requests[0].name).toBe(GLOB_TOOL_NAME);
    expect(result[1].isConcurrent).toBe(false);
    expect(result[1].requests[0].name).toBe('mystery');
    expect(result[2].isConcurrent).toBe(true);
    expect(result[2].requests[0].name).toBe(GREP_TOOL_NAME);
  });

  it('single safe tool forms a concurrent batch of one', () => {
    const tools = { [GLOB_TOOL_NAME]: makeTool(GLOB_TOOL_NAME, true) };
    const resolver = makeResolver(tools);
    const requests = [makeRequest(GLOB_TOOL_NAME)];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(1);
    expect(result[0].isConcurrent).toBe(true);
    expect(result[0].requests).toHaveLength(1);
  });

  it('single non-safe tool forms a serial batch of one', () => {
    const tools = { shell: makeTool('shell', false) };
    const resolver = makeResolver(tools);
    const requests = [makeRequest('shell')];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(1);
    expect(result[0].isConcurrent).toBe(false);
    expect(result[0].requests).toHaveLength(1);
  });

  // 【補足】並行安全性は引数で変わりうる（例: シェルコマンドが読み取り専用かどうか）ので、args を渡して判定する。
  it('passes request args to isConcurrencySafe', () => {
    const tool = makeTool('shell', false);
    const resolver = makeResolver({ shell: tool });
    const args = { command: 'ls -la' };
    const request = { ...makeRequest('shell'), args };

    partitionToolCalls([request], resolver);

    expect(tool.isConcurrencySafe).toHaveBeenCalledWith(args);
  });

  it('handles mixed pattern: safe, safe, unsafe, unsafe, safe', () => {
    const tools = {
      read: makeTool('read', true),
      write: makeTool('write', false),
      exec: makeTool('exec', false),
      grep: makeTool('grep', true),
    };
    const resolver = makeResolver(tools);
    const requests = [
      makeRequest('read', 'r1'),
      makeRequest('read', 'r2'),
      makeRequest('write'),
      makeRequest('exec'),
      makeRequest('grep'),
    ];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(4);
    expect(result[0]).toEqual(
      expect.objectContaining({
        isConcurrent: true,
        requests: expect.arrayContaining([
          expect.objectContaining({ name: 'read' }),
        ]),
      }),
    );
    expect(result[0].requests).toHaveLength(2);
    expect(result[1].isConcurrent).toBe(false);
    expect(result[1].requests[0].name).toBe('write');
    expect(result[2].isConcurrent).toBe(false);
    expect(result[2].requests[0].name).toBe('exec');
    expect(result[3].isConcurrent).toBe(true);
    expect(result[3].requests[0].name).toBe('grep');
  });

  it('preserves request ordering within batches', () => {
    const tools = {
      a: makeTool('a', true),
      b: makeTool('b', true),
      c: makeTool('c', true),
    };
    const resolver = makeResolver(tools);
    const requests = [
      makeRequest('a', 'id-1'),
      makeRequest('b', 'id-2'),
      makeRequest('c', 'id-3'),
    ];

    const result = partitionToolCalls(requests, resolver);

    expect(result).toHaveLength(1);
    expect(result[0].requests.map((r) => r.callId)).toEqual([
      'id-1',
      'id-2',
      'id-3',
    ]);
  });
});
