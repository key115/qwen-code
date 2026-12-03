/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MultiSelect（チェックボックス形式で複数項目を選ぶ選択 UI。
// 例: skills/SkillsManagerDialog.tsx などで使われる）の表示をテストする。
// 1) 無効化（disabled）された行でも実際の選択状態どおりのチェック表示になること、
// 2) ラベルが既定では省略（…）されず折り返されること、を確認する。
// KeypressProvider はキー入力を配信する Context で、MultiSelect 内のキー処理フックが必須とするため包んでいる。
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { KeypressProvider } from '../../contexts/KeypressContext.js';
import { MultiSelect } from './MultiSelect.js';

describe('MultiSelect', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // テスト名の $expected には各行の expected 値が埋め込まれる。
  // disabled 行は操作できないが、選択済みかどうかは正しく見せる必要がある（ロックされた選択を
  // 「未選択」に見せるとユーザーが誤解するため）。独自の checkedText/uncheckedText も尊重されることを確認する。
  it.each([
    {
      selected: false,
      checkedText: '[✓]',
      uncheckedText: '[ ]',
      expected: '[ ]',
    },
    {
      selected: true,
      checkedText: '[✓]',
      uncheckedText: '[ ]',
      expected: '[✓]',
    },
    {
      selected: false,
      checkedText: 'on',
      uncheckedText: 'off',
      expected: 'off',
    },
    { selected: true, checkedText: 'on', uncheckedText: 'off', expected: 'on' },
  ])(
    'shows the actual selection for a disabled row: $expected',
    ({ selected, checkedText, uncheckedText, expected }) => {
      const result = render(
        <KeypressProvider kittyProtocolEnabled={false}>
          <MultiSelect
            items={[
              {
                key: 'locked',
                value: 'locked',
                label: 'Locked item',
                disabled: true,
              },
            ]}
            selectedKeys={selected ? ['locked'] : []}
            checkedText={checkedText}
            uncheckedText={uncheckedText}
            onConfirm={vi.fn()}
          />
        </KeypressProvider>,
      );

      expect(result.lastFrame()?.startsWith(`${expected} `)).toBe(true);
      expect(result.lastFrame()).toContain('Locked item');
      result.unmount();
    },
  );

  // 【補足】'qwen3-max' と 'qwen3-max-preview' のように先頭が共通するラベルは、幅が狭いときに
  // 末尾を「…」で切り詰めると区別できなくなる。そこで既定（truncateLabels=false）では折り返し表示する。
  // stdout.columns を 28 桁に上書きして再描画し、ラベル全体が表示され「…」が出ないことを確認している。
  it('wraps labels by default so shared prefixes stay distinguishable', () => {
    const ui = (
      <KeypressProvider kittyProtocolEnabled={false}>
        <MultiSelect
          items={[
            {
              key: 'qwen3-max',
              value: 'qwen3-max',
              label: '[openai] qwen3-max',
            },
            {
              key: 'qwen3-max-preview',
              value: 'qwen3-max-preview',
              label: '[openai] qwen3-max-preview',
            },
          ]}
          onConfirm={vi.fn()}
        />
      </KeypressProvider>
    );
    const result = render(ui);
    Object.defineProperty(result.stdout, 'columns', { value: 28 });
    result.rerender(ui);

    expect(result.lastFrame()).toContain('qwen3-max-preview');
    expect(result.lastFrame()).not.toContain('…');
  });
});
