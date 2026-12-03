/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: staticRender.tsx の renderToAnsiString() の単体テスト。
// renderToAnsiString() は React（Ink）の要素を画面に出さずに 1 フレームだけ描画し、
// ANSI エスケープ付き文字列として返す。会話のエクスポート（utils/exportRenderer.tsx）で使われる。
// 検証は stripAnsi で色などの制御コードを除いた純粋なテキストで比較している。

import { useLayoutEffect, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import { Text } from '../../ink/index.js';
import { renderToAnsiString } from './staticRender.js';

// 【補足】モックの意図: ink/terminal.js の SYNC_OUTPUT_SUPPORTED（端末が同期出力 DEC 2026 に対応しているか）
// をテストごとに切り替えたい。vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られて
// 通常の変数より先に実行されるため、共有する状態は vi.hoisted() で作る。
// getter にしているので、テスト中に terminal.syncOutputSupported を書き換えると参照値も変わる。
// importOriginal で本物のモジュールを読み込み、この 1 項目だけを差し替えている。
const terminal = vi.hoisted(() => ({ syncOutputSupported: false }));

vi.mock('../../ink/terminal.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ink/terminal.js')>()),
  get SYNC_OUTPUT_SUPPORTED() {
    return terminal.syncOutputSupported;
  },
}));

describe('renderToAnsiString', () => {
  beforeEach(() => {
    terminal.syncOutputSupported = false;
  });

  // 【補足】同期出力の対応有無どちらでも、中国語を含む複数行が欠けずに 1 フレーム丸ごと返り、
  // 末尾に改行が 1 つ付くこと。同期出力の制御コードの有無で結果が変わらないことを確認している。
  it.each([false, true])(
    'returns one complete frame with synchronized output %s',
    async (supported) => {
      terminal.syncOutputSupported = supported;

      const result = await renderToAnsiString(
        <Text>{'你好，世界\nExported answer'}</Text>,
        80,
      );

      expect(stripAnsi(result)).toBe('你好，世界\nExported answer\n');
    },
  );

  // 【補足】同じ行が続いても差分描画で間引かれず、両方とも出力されること。
  it('preserves repeated lines within a frame', async () => {
    const result = await renderToAnsiString(
      <Text>{'Repeated line\nRepeated line'}</Text>,
      80,
    );

    expect(stripAnsi(result)).toBe('Repeated line\nRepeated line\n');
  });

  // 【補足】useLayoutEffect で描画直後に state が更新される部品では、最初のフレーム（Initial）ではなく
  // 更新後の最終フレーム（Settled）を返すこと。
  it('returns the final frame after layout effects update the content', async () => {
    function SettledContent() {
      const [text, setText] = useState('Initial content');
      useLayoutEffect(() => {
        setText('Settled content');
      }, []);
      return <Text>{text}</Text>;
    }

    const result = await renderToAnsiString(<SettledContent />, 80);

    expect(stripAnsi(result)).toBe('Settled content\n');
  });

  // 【補足】何も描画しない（null）場合は改行も付けず空文字列を返すこと。
  it('returns an empty string for an empty render', async () => {
    expect(await renderToAnsiString(null, 80)).toBe('');
  });
});
