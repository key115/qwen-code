/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { enCatalog, zhCNCatalog } from './catalog.js';
import { getPlaceholderNames } from './formatMessage.js';
import { BUILTIN_COMMAND_DESCRIPTION_KEYS } from './commandText.js';

// 【補足】このファイルの役割: catalog.ts の翻訳カタログ（英語 enCatalog / 中国語 zhCNCatalog）の
// 整合性をチェックする「データの静的検査」テスト。翻訳キーの追加漏れや、
// プレースホルダー（例: {path}）の書き間違いを CI で検出するのが目的。

describe('UI message catalogs', () => {
  // 【補足】'commands.builtin.<名前>.description' 形式のキーが、commandText.ts の
  // BUILTIN_COMMAND_DESCRIPTION_KEYS（実在する組み込みコマンドの説明キー一覧）に必ず含まれることを検証。
  // コマンド削除後に訳だけ残る「使われない翻訳」を防ぐ。
  it('contains no command descriptions outside the CLI command key set', () => {
    const commandKeys = new Set<string>(Object.values(BUILTIN_COMMAND_DESCRIPTION_KEYS));
    const unused = Object.keys(enCatalog).filter(
      key => key.startsWith('commands.builtin.') && key.endsWith('.description') && !commandKeys.has(key),
    );
    expect(unused).toEqual([]);
  });
  // 【補足】中国語カタログのキー集合が英語カタログと完全一致する（不足も余分もない）ことを検証。
  it('keeps Chinese keys complete and free of extras', () => {
    expect(Object.keys(zhCNCatalog).sort()).toEqual(
      Object.keys(enCatalog).sort(),
    );
  });

  // 【補足】全キーについて (1) 英中とも空文字でない (2) テンプレート内のプレースホルダー名の集合が
  // 英中で一致する、を検証。(2) がずれると、訳文側で値が埋め込まれず "{name}" がそのまま表示される。
  // expect(値, key) の第 2 引数は失敗時のメッセージで、どのキーが壊れているかを示すため。
  // `as Array<keyof typeof enCatalog>` は Object.keys が string[] を返すのを、
  // カタログのキー型に絞り込む型アサーション（Java のキャストに近いが実行時チェックはない）。
  it('keeps values non-empty and placeholder names aligned', () => {
    for (const key of Object.keys(enCatalog) as Array<keyof typeof enCatalog>) {
      expect(enCatalog[key].trim(), key).not.toBe('');
      expect(zhCNCatalog[key].trim(), key).not.toBe('');
      expect([...getPlaceholderNames(zhCNCatalog[key])].sort(), key).toEqual(
        [...getPlaceholderNames(enCatalog[key])].sort(),
      );
    }
  });
});
