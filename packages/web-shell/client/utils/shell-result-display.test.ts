/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isShellResultDisplay as sdkIsShellResultDisplay } from '@qwen-code/sdk/daemon';
import {
  isShellResultDisplay,
  type ShellResultDisplay,
} from './shell-result-display';

// 【補足】このファイルの役割: utils/shell-result-display.ts の isShellResultDisplay() のテスト。
// シェル実行ツールの結果（終了コード・出力・ディレクトリ等）が正しい形のオブジェクトかを実行時に検査する
// 型ガード（type guard: 戻り値 `value is T` で、true なら以降その型として扱える TypeScript の仕組み）。
// 同じ関数が SDK（@qwen-code/sdk/daemon）にもあるが、Web Shell のマネージド版バンドルに SDK を
// 含めないため、ブラウザ用に複製している。ShellToolOutput.tsx などのツール出力表示で使われる。
// 複製なので、全ケースで「期待値どおり」かつ「SDK 版と同じ結果」になることを検証して、ずれを防ぐ。

// 【補足】すべてのフィールドが正しい基準データ。各ケースはこれを 1 項目だけ変えて使う。
const validResult: ShellResultDisplay = {
  type: 'shell_result',
  version: 1,
  text: 'ok',
  output: 'hello\n',
  directory: '/workspace',
  exitCode: 0,
  signal: null,
  pid: 1234,
  error: null,
  outcome: 'completed',
  notices: ['truncated none'],
  truncated: false,
  outputFiles: ['out.log'],
};

// 【補足】ケースの分類:
//   1. 正常系: completed / failed / cancelled / timed_out の各結果
//   2. オブジェクトでない値（null・文字列・配列）
//   3. 各フィールドの型違い（type・version・数値フィールドの整数/安全整数チェックなど）
//   4. サイズ上限の境界値: notices・outputFiles は 32 件まで、directory と outputFiles の
//      合計文字数は 8192 まで（巨大な結果で UI が固まらないようにするための上限）
describe('isShellResultDisplay', () => {
  it.each([
    { label: 'valid completed result', value: validResult, expected: true },
    {
      label: 'valid failed result with error string and null numeric fields',
      value: {
        ...validResult,
        exitCode: 1,
        signal: 9,
        pid: null,
        error: 'failed',
        outcome: 'failed',
        truncated: true,
      },
      expected: true,
    },
    {
      label: 'valid cancelled outcome with null exitCode',
      value: { ...validResult, exitCode: null, outcome: 'cancelled' },
      expected: true,
    },
    {
      label: 'valid timed_out outcome',
      value: { ...validResult, outcome: 'timed_out' },
      expected: true,
    },
    { label: 'null', value: null, expected: false },
    { label: 'undefined', value: undefined, expected: false },
    { label: 'primitive string', value: 'shell_result', expected: false },
    { label: 'array', value: [], expected: false },
    {
      label: 'wrong type discriminator',
      value: { ...validResult, type: 'other' },
      expected: false,
    },
    {
      label: 'wrong version',
      value: { ...validResult, version: 2 },
      expected: false,
    },
    {
      label: 'non-string text',
      value: { ...validResult, text: 123 },
      expected: false,
    },
    {
      label: 'non-string output',
      value: { ...validResult, output: null },
      expected: false,
    },
    {
      label: 'non-string directory',
      value: { ...validResult, directory: 123 },
      expected: false,
    },
    {
      label: 'non-integer exitCode',
      value: { ...validResult, exitCode: 1.5 },
      expected: false,
    },
    {
      label: 'unsafe-integer exitCode',
      value: { ...validResult, exitCode: Number.MAX_SAFE_INTEGER + 1 },
      expected: false,
    },
    {
      label: 'non-numeric signal',
      value: { ...validResult, signal: 'SIGTERM' },
      expected: false,
    },
    {
      label: 'non-numeric pid',
      value: { ...validResult, pid: '1234' },
      expected: false,
    },
    {
      label: 'non-string error',
      value: { ...validResult, error: 500 },
      expected: false,
    },
    {
      label: 'unknown outcome',
      value: { ...validResult, outcome: 'running' },
      expected: false,
    },
    {
      label: 'non-string outcome',
      value: { ...validResult, outcome: 0 },
      expected: false,
    },
    {
      label: 'non-boolean truncated',
      value: { ...validResult, truncated: 'false' },
      expected: false,
    },
    {
      label: 'non-array notices',
      value: { ...validResult, notices: 'notice' },
      expected: false,
    },
    {
      label: 'notices at exact 32 cap',
      value: { ...validResult, notices: Array.from({ length: 32 }, () => 'n') },
      expected: true,
    },
    {
      label: 'notices over 32 cap',
      value: { ...validResult, notices: Array.from({ length: 33 }, () => 'n') },
      expected: false,
    },
    {
      label: 'notices with non-string item',
      value: { ...validResult, notices: ['n', 1] },
      expected: false,
    },
    {
      label: 'non-array outputFiles',
      value: { ...validResult, outputFiles: 'out.log' },
      expected: false,
    },
    {
      label: 'outputFiles at exact 32 cap',
      value: {
        ...validResult,
        outputFiles: Array.from({ length: 32 }, () => 'f'),
      },
      expected: true,
    },
    {
      label: 'outputFiles over 32 cap',
      value: {
        ...validResult,
        outputFiles: Array.from({ length: 33 }, () => 'f'),
      },
      expected: false,
    },
    {
      label: 'outputFiles with non-string item',
      value: { ...validResult, outputFiles: ['out.log', 1] },
      expected: false,
    },
    {
      label: 'directory at exact 8192 cap with empty outputFiles',
      value: {
        ...validResult,
        directory: 'a'.repeat(8192),
        outputFiles: [],
      },
      expected: true,
    },
    {
      label: 'directory over 8192 cap',
      value: {
        ...validResult,
        directory: 'a'.repeat(8193),
        outputFiles: [],
      },
      expected: false,
    },
    {
      label: 'outputFiles-only at exact 8192 cap',
      value: {
        ...validResult,
        directory: '',
        outputFiles: ['a'.repeat(8192)],
      },
      expected: true,
    },
    {
      label: 'outputFiles-only over 8192 cap',
      value: {
        ...validResult,
        directory: '',
        outputFiles: ['a'.repeat(8193)],
      },
      expected: false,
    },
    {
      label: 'combined directory + outputFiles at exact 8192 cap',
      value: {
        ...validResult,
        directory: 'a'.repeat(4096),
        outputFiles: ['b'.repeat(2048), 'c'.repeat(2048)],
      },
      expected: true,
    },
    {
      label: 'combined directory + outputFiles over 8192 cap',
      value: {
        ...validResult,
        directory: 'a'.repeat(4096),
        outputFiles: ['b'.repeat(2048), 'c'.repeat(2049)],
      },
      expected: false,
    },
  ])('matches SDK guard on $label', ({ value, expected }) => {
    expect(isShellResultDisplay(value)).toBe(expected);
    expect(isShellResultDisplay(value)).toBe(sdkIsShellResultDisplay(value));
  });
});
