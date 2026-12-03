/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import type { LoadedSettings } from '../../config/settings.js';
import { OverflowProvider } from '../contexts/OverflowContext.js';
import { getScreenBuffer } from '../selection/screen-buffer.js';
import { getSelectedText } from '../selection/selection-text.js';
import { colorizeCode } from './CodeColorizer.js';

// 【補足】このファイルの役割: CodeColorizer.tsx の colorizeCode()（コードブロックを構文ハイライトして
// Ink 要素に変換する関数）の「意味的（semantic）」な振る舞い、特にマウス選択によるコピーとの連携を検証する。
// 行番号表示（settings.ui.showLineNumbers=true）を有効にして描画し、画面バッファ（getScreenBuffer）から
// 全範囲を選択したときに取り出されるテキスト（getSelectedText）に行番号が含まれず、
// 元のコードだけがコピーされることを確認する。行番号まで貼り付けられるとユーザーが手で消す羽目になるため。
// OverflowProvider は colorizeCode が内部で使う「はみ出し」管理コンテキストの提供用。
// 【補足】このファイルは describe/it を import しておらず、vitest のグローバル API（globals 設定）に依存している。

it('excludes code line numbers from copied text', () => {
  const settings = {
    merged: { ui: { showLineNumbers: true } },
  } as LoadedSettings;
  const { stdout } = render(
    <OverflowProvider>
      {colorizeCode(
        'const value = 1;\nreturn value;',
        'javascript',
        undefined,
        20,
        {
          settings,
        },
      )}
    </OverflowProvider>,
  );
  const frame = getScreenBuffer(
    stdout as unknown as NodeJS.WriteStream,
  )!.frame!;

  expect(
    getSelectedText(frame, {
      sx: 0,
      sy: 0,
      ex: frame.width - 1,
      ey: frame.height - 1,
    }),
  ).toBe('const value = 1;\nreturn value;');
});
