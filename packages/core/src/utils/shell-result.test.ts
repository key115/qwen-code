/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isShellResultDisplay,
  mapShellResultText,
  type ShellResultDisplay,
} from './shell-result.js';
import { compactToolResultDisplayForRecording } from './toolResultDisplayCompaction.js';

// 【補足】このファイルの役割: shell-result.ts の構造化シェル結果（ShellResultDisplay）に関するテスト。
// - isShellResultDisplay: 値が正しい形かを実行時に検査する型ガード（type guard）
// - mapShellResultText: 宣言済みフィールドだけを取り出し、テキスト部分を変換する関数
// - compactToolResultDisplayForRecording（toolResultDisplayCompaction.ts）: 会話記録（chatRecordingService.ts）
//   に保存する前に巨大なツール結果を切り詰める関数
// シェル結果は UI・SDK・セッション記録をまたいで受け渡される契約なので、形の検証と切り詰め時の
// メタデータ保持が壊れないことを確認する。

// 【補足】全テストで使う正しい形式のサンプル。各テストではスプレッド構文（`{ ...result, x: y }`）で
// 一部のフィールドだけ差し替えたコピーを作り、元オブジェクトは変更しない。
const result: ShellResultDisplay = {
  type: 'shell_result',
  version: 1,
  text: 'display',
  output: '(empty)',
  directory: '/tmp',
  exitCode: 0,
  signal: null,
  pid: 123,
  error: null,
  outcome: 'completed',
  notices: [],
  truncated: false,
  outputFiles: ['/tmp/output.log'],
};

describe('structured shell result', () => {
  // 【補足】version が 2、outcome が配列、exitCode が文字列など、型や値が契約と違えば false になることを確認。
  // 最後の行は、小さな結果なら記録用の圧縮処理でも内容が変わらない（そのまま保存される）ことを確認している。
  it('validates fields without interpreting output', () => {
    expect(isShellResultDisplay(result)).toBe(true);
    expect(isShellResultDisplay({ ...result, version: 2 })).toBe(false);
    expect(isShellResultDisplay({ ...result, outcome: ['completed'] })).toBe(
      false,
    );
    expect(isShellResultDisplay({ ...result, exitCode: '0' })).toBe(false);
    expect(compactToolResultDisplayForRecording(result)).toEqual(result);
  });
  // 【補足】入力に未宣言のフィールド（internalPayload, 20 万文字）が付いていても、出力には宣言済み
  // フィールドだけが残る（余計な巨大データを記録や送信に持ち込まない）こと、かつ入力オブジェクトを
  // 書き換えない（非破壊）ことを確認する。
  it('projects only declared fields without mutating the input', () => {
    const source = { ...result, internalPayload: 'x'.repeat(200_000) };
    expect(mapShellResultText(source, (text) => text)).toEqual(result);
    expect(source.internalPayload.length).toBe(200_000);
  });
  // 【補足】output や notices が 10 万文字ある結果を記録用に圧縮したときの振る舞いを検証する:
  // 1. 圧縮後も正しい ShellResultDisplay の形を保つ
  // 2. output と notices の長さが短くなる
  // 3. outcome / exitCode / outputFiles といった実行メタデータは保持され、truncated が true になる
  // 4. 元の入力（source）は変更されない
  it('bounds recorded text while preserving execution metadata and source', () => {
    const source = {
      ...result,
      output: 'x'.repeat(100_000),
      notices: ['n'.repeat(100_000)],
    };
    const compacted = compactToolResultDisplayForRecording(source);
    expect(isShellResultDisplay(compacted)).toBe(true);
    // 【補足】if で型ガードを通すことで、以降の行で compacted を ShellResultDisplay として扱える
    // （TypeScript の型の絞り込み。Java のキャストを書かなくても型が確定する）。
    if (!isShellResultDisplay(compacted))
      throw new Error('lost structured result');
    expect(compacted.output.length).toBeLessThan(100_000);
    expect(compacted.notices[0].length).toBeLessThan(100_000);
    expect(compacted).toMatchObject({
      outcome: 'completed',
      exitCode: 0,
      outputFiles: result.outputFiles,
      truncated: true,
    });
    expect(source.output.length).toBe(100_000);
    expect(source.truncated).toBe(false);
  });
});
