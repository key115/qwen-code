/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/context` 画面（ContextUsage.tsx）のラベルが、サポートする全言語の翻訳で
// 固定幅の列に収まることを検証する。CATEGORY_LABEL_WIDTH などの列幅定数は ContextUsage.tsx から export されている。
// stringWidth() は端末上の表示幅を返す（全角文字は 2 として数える）ので、日本語や中国語の翻訳も正しく測れる。
// 新しい翻訳を追加したときに表示崩れを CI で検出するためのテスト。

import { afterEach, describe, expect, it } from 'vitest';
import stringWidth from 'string-width';
import { setLanguageAsync, t } from '../../../i18n/index.js';
import { SUPPORTED_LANGUAGES } from '../../../i18n/languages.js';
import {
  BODY_LOADED_LABEL_WIDTH,
  CATEGORY_LABEL_WIDTH,
  THRESHOLD_LABEL_WIDTH,
} from './ContextUsage.js';

/**
 * `/context` renders each label in a fixed-width column. A translation wider
 * than its column wraps onto a second line and misaligns the whole block, which
 * is what the German and Japanese "Cached prefix" labels did (#12235).
 *
 * 日本語
 * `/context` は各ラベルを固定幅の列に描画する。列幅より広い翻訳は 2 行目に折り返し、ブロック全体の
 * 位置がずれてしまう。ドイツ語と日本語の「Cached prefix」のラベルで実際にこれが起きた（#12235）。
 */
const CATEGORY_LABELS = [
  'Used',
  'Cached prefix',
  'Free',
  'Autocompact buffer',
  'System prompt',
  'Built-in tools',
  'MCP tools',
  'Memory files',
  'Instruction files',
  'Auto memory',
  'Skills',
  'Startup context',
  'Messages',
  'Unattributed',
];

/**
 * No locale translates these five yet, so today this half compares English
 * nine times; it is here so the first translation cannot overflow its column.
 *
 * 日本語
 * これら 5 つを翻訳している言語はまだないので、現時点ではこちらの半分は英語を 9 回比較しているだけである。
 * 最初の翻訳が列からはみ出さないようにするために置いている。
 */
const THRESHOLD_LABELS = [
  'Effective window',
  'Warn threshold',
  'Auto threshold',
  'Hard threshold',
  'Current tier',
];

describe('/context label widths', () => {
  // 【補足】言語設定はグローバルな状態なので、各テスト後に英語へ戻して他のテストへの影響を防ぐ。
  afterEach(async () => {
    await setLanguageAsync('en');
  });

  // 【補足】サポートする言語ごとにテストを 1 件生成し、列幅を超えるラベルを「キー -> 翻訳」の形で集める。
  // はみ出しがなければ空配列になるので、失敗時にはどのラベルが原因か一目で分かる。
  it.each(SUPPORTED_LANGUAGES.map((language) => language.code))(
    'every %s label fits its column',
    async (code) => {
      await setLanguageAsync(code);
      const overflowing = [
        ...CATEGORY_LABELS.filter(
          (key) => stringWidth(t(key)) > CATEGORY_LABEL_WIDTH,
        ),
        ...THRESHOLD_LABELS.filter(
          (key) => stringWidth(t(key)) > THRESHOLD_LABEL_WIDTH,
        ),
        ...['body loaded'].filter(
          (key) => stringWidth(t(key)) > BODY_LOADED_LABEL_WIDTH,
        ),
      ].map((key) => `${key} -> ${t(key)}`);

      expect(overflowing).toEqual([]);
    },
  );
});
