/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Command, Option } from '@commander-js/extra-typings';
import { describe, expect, it, vi } from 'vitest';
import { registerAppPluginRootOptions } from './commands.js';

// 【補足】このファイルの役割: commands.ts の registerAppPluginRootOptions() が、
// ホスト CLI に既にあるルートオプション（例: `qwen --list-models`）と同じ長いフラグを
// アプリプラグインが提供したとき、「重複エラー」ではなく「置き換え」として扱うことを確認する。
// 置き換え機能が無いと、製品（プラグイン）側でホストの既存オプションの挙動を差し替えられない。
// 関連: commandCatalog.test.ts / commands.test.ts（同じ関数のより網羅的なテスト）。

describe('app plugin root option replacement', () => {
  // 【補足】検証内容:
  //   1. ホストに --list-models を定義した program に、同じフラグを持つプラグインのオプションを登録する。
  //   2. 解析後、program.options に --list-models が 1 つだけ残る（二重登録されていない）。
  //   3. replacedRootOptions に属性名 'listModels'（Commander が --list-models を
  //      camelCase に変換した名前）が記録される。
  //   4. validate() がプラグイン側のオプションを「指定済み・アクション付き」として 1 件返し、
  //      selectAction() が実行関数を返す（= プラグイン側のアクションが選ばれる）。
  // exitOverride() は Commander がエラー時に process.exit せず例外を投げるようにする設定（テスト用）。
  it('replaces a host option with the same primary flag', async () => {
    const program = new Command()
      .addOption(new Option('--list-models'))
      .exitOverride();
    const action = vi.fn(async () => ({ exitCode: 0 }));
    const registration = registerAppPluginRootOptions(program, [
      {
        getRootOptions: () => [
          {
            option: new Option('--list-models'),
            action,
          },
        ],
      },
    ]);

    await program.parseAsync(['--list-models'], { from: 'user' });
    const options = program.opts();

    expect(program.options.filter((o) => o.long === '--list-models')).toHaveLength(
      1,
    );
    expect(registration.replacedRootOptions.has('listModels')).toBe(true);
    const candidates = registration.validate(options);
    expect(candidates).toHaveLength(1);
    expect(
      registration.selectAction(candidates, options),
    ).toBeTypeOf('function');
  });
});
