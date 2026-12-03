/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { snapshotCallArgs } from './call-args.js';
import { SCRIPT_LIMITS } from './types.js';

// 【補足】このファイルの役割: call-args.ts の snapshotCallArgs() のテスト。
// snapshotCallArgs() は CodeMode スクリプトが子ツールを呼んだときの引数を、トランスクリプトや UI 表示用に
// 「元オブジェクトから切り離し、サイズ上限（SCRIPT_LIMITS.summaryArgumentBytes）内に収めたコピー」にする。
// 呼び出し元は scope.ts（ScriptCallSummary.args の生成）。巨大なファイル内容などで記録が肥大化したり、
// 後から元オブジェクトが書き換えられて記録まで変わったりするのを防ぐのが目的。

describe('snapshotCallArgs', () => {
  // 【補足】小さな引数はそのまま保持され、かつディープコピーされていること（元の配列に push しても
  // スナップショット側は変わらない＝参照を共有していない）を確認する。
  it('preserves small JSON arguments and detaches nested values', () => {
    const input = {
      file_path: '/repo/a.ts',
      offset: 2,
      limit: 10,
      options: { enabled: false, values: [null, 0, 'text'] },
    };
    const snapshot = snapshotCallArgs(input);
    expect(snapshot).toEqual({ args: input });
    input.options.values.push('later');
    expect(snapshot.args['options']).toEqual({
      enabled: false,
      values: [null, 0, 'text'],
    });
  });

  // 【補足】100,000 文字の content は切り詰められ argsTruncated: true になるが、後ろにある file_path は
  // 残ること（どのファイルへの操作か分かる情報を失わない）。元の input は変更されないことも確認。
  it('bounds large content while retaining later file parameters', () => {
    const content = 'x'.repeat(100_000);
    const input = { content, file_path: '/repo/a.ts' };
    const snapshot = snapshotCallArgs(input);
    expect(snapshot.argsTruncated).toBe(true);
    expect(snapshot.args['file_path']).toBe('/repo/a.ts');
    expect(snapshot.args['content']).not.toBe(content);
    expect(
      Buffer.byteLength(JSON.stringify(snapshot.args)),
    ).toBeLessThanOrEqual(SCRIPT_LIMITS.summaryArgumentBytes);
    expect(input.content).toBe(content);
  });

  // 【補足】サイズ計算は「JSON 化後のバイト数」で行う必要がある。絵文字（UTF-8 で 4 バイト）、
  // 制御文字（\u0000 にエスケープされ 6 バイト）、引用符・バックスラッシュ（エスケープで倍）、漢字、結合文字など
  // 文字数とバイト数がずれる入力で上限を超えないこと、往復パース可能なこと、そして
  // サロゲートペアを途中で切って "\ud83d" のような壊れたエスケープが出ないこと（最後の正規表現）を検証する。
  it.each(['😀', '\u0000', '"\\', '汉字', 'e\u0301'])(
    'bounds serialized bytes including JSON escapes and preserves Unicode (%s)',
    (text) => {
      const snapshot = snapshotCallArgs({
        items: Array.from({ length: 40 }, () => ({ text: text.repeat(2_000) })),
      });
      const serialized = JSON.stringify(snapshot.args);
      expect(snapshot.argsTruncated).toBe(true);
      expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(
        SCRIPT_LIMITS.summaryArgumentBytes,
      );
      expect(JSON.parse(serialized)).toEqual(snapshot.args);
      expect(serialized).not.toMatch(/\\u[dD][89a-fA-F][0-9a-fA-F]{2}/);
    },
  );

  // 【補足】100 要素の配列は先頭から一部だけ（順序を保って）残し、自己参照する循環オブジェクトでも
  // 無限再帰せずに終わること（深さ制限で打ち切られる）を確認する。
  it('limits collection lengths and recursive objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const snapshot = snapshotCallArgs({
      items: Array.from({ length: 100 }, (_, i) => i),
      nested: cyclic,
    });
    expect(snapshot.argsTruncated).toBe(true);
    const items = snapshot.args['items'] as number[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBeLessThan(100);
    expect(items).toEqual(Array.from({ length: items.length }, (_, i) => i));
    expect(
      Buffer.byteLength(JSON.stringify(snapshot.args)),
    ).toBeLessThanOrEqual(SCRIPT_LIMITS.summaryArgumentBytes);
  });

  // 【補足】JSON.parse で作った "__proto__" や "constructor" は普通のキーとして保持されること
  // （代入でプロトタイプを書き換えてしまうプロトタイプ汚染（prototype pollution）的な事故の防止）。
  // また 10,000 文字の巨大なキー名は予算超過として省かれ、その分 argsTruncated: true になる。
  it('preserves literal object keys and omits keys that exceed the byte budget', () => {
    const input = JSON.parse(
      '{"__proto__":{"value":"kept"},"constructor":"plain"}',
    );
    input['x'.repeat(10_000)] = 'too long';
    input['file_path'] = '/repo/a.ts';
    const snapshot = snapshotCallArgs(input);
    expect(Object.hasOwn(snapshot.args, '__proto__')).toBe(true);
    expect(snapshot.args['__proto__']).toEqual({ value: 'kept' });
    expect(snapshot.args['constructor']).toBe('plain');
    expect(snapshot.args['file_path']).toBe('/repo/a.ts');
    expect(Object.keys(snapshot.args)).toHaveLength(3);
    expect(snapshot.argsTruncated).toBe(true);
  });
});
