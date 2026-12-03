/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { createHookConfigurationRef } from './hookConfigurationRef.js';
// 【補足】このファイルの役割:
// - hookConfigurationRef.ts の createHookConfigurationRef() が生成する hook_ref（SHA-256 の参照キー）の
//   「v1 形式の契約」を固定するテスト。hook_ref は診断情報（hookDiagnostics）とフック定義の対応付けに使われ、
//   CLI 側やプロトコル利用者とも共有されるため、計算方法が勝手に変わると対応が取れなくなる。
// - 引数は (出所 source, イベント名, グループ位置, フック位置, フック定義) の順。
describe('Hook reference v1 contract', () => {
  const hook = { type: 'command', command: '' };
  // 【補足】プロトコルで決められた期待値（テストベクター）と一致することを確認する。
  // 2 つ目の呼び出しはフック定義のキー順を { command, type } と入れ替えているが、
  // 実装がキーをソートした正規形でハッシュ化するので同じ値になるはず。
  // これが崩れると、設定ファイルのキー順を書き換えただけで別のフック扱いになってしまう。
  it('matches the protocol vector regardless of object key order', () => {
    expect(
      createHookConfigurationRef('settings:user', 'PreToolUse', 0, 1, hook),
    ).toBe('b482fef8d6b4c312afa67bad19502b6e3874767dd3c3b4f4e95891ecd782619c');
    expect(
      createHookConfigurationRef('settings:user', 'PreToolUse', 0, 1, {
        command: '',
        type: 'command',
      }),
    ).toBe('b482fef8d6b4c312afa67bad19502b6e3874767dd3c3b4f4e95891ecd782619c');
  });
  // 【補足】出所（user 設定 / project 設定 / プラグインごとの hooks.json）、グループ位置、フック位置、
  // フック内容（command の変更）のどれか 1 つでも違えば別の hook_ref になることを確認する。
  // Set に入れて要素数が減らない＝すべて異なる値、という確認方法。
  it('separates source, position and changed configuration', () => {
    const refs = [
      createHookConfigurationRef('settings:user', 'PreToolUse', 0, 1, hook),
      createHookConfigurationRef('settings:project', 'PreToolUse', 0, 1, hook),
      createHookConfigurationRef(
        'plugin:/a/hooks.json',
        'PreToolUse',
        0,
        1,
        hook,
      ),
      createHookConfigurationRef(
        'plugin:/b/hooks.json',
        'PreToolUse',
        0,
        1,
        hook,
      ),
      createHookConfigurationRef('settings:user', 'PreToolUse', 0, 0, hook),
      createHookConfigurationRef('settings:user', 'PreToolUse', 1, 1, hook),
      createHookConfigurationRef('settings:user', 'PreToolUse', 0, 1, {
        ...hook,
        command: 'echo fixed',
      }),
    ];
    expect(new Set(refs).size).toBe(refs.length);
  });
});
