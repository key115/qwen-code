/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from 'ink-testing-library';
import { KeyboardShortcuts } from './KeyboardShortcuts.js';

// 【補足】このファイルの役割: キーボードショートカット一覧コンポーネント
// （KeyboardShortcuts.tsx）のテスト。特に「画像の貼り付けキー」の表示が
// OS（process.platform）ごとに正しく切り替わるかを確認する。
// 例: macOS の端末は Cmd+V をテキスト貼り付けとして横取りするので、
// CLI に届く ctrl+v / option+v を案内する必要がある。誤ったキーを案内すると
// ユーザーが画像を貼り付けられないため、OS 別の表示を固定する。
// ink-testing-library は Ink（React で端末 UI を描くライブラリ）の描画結果を
// 文字列（lastFrame）として取り出せるテスト用ライブラリ。

// A narrow width forces the single-column layout so each shortcut renders on
// its own line. ink-testing-library hard-codes stdout to 100 columns, so a
// multi-column layout chosen from a wider mock can still wrap physically and
// break these assertions for reasons unrelated to the hint text.
//
// 日本語
// 端末幅を狭く（40 桁）しておくと 1 列レイアウトになり、各ショートカットが
// 1 行ずつ描画される。ink-testing-library は stdout の幅を 100 桁に固定しているため、
// モックでもっと広い幅を返すと複数列レイアウトが選ばれ、実際の出力が折り返されて
// ヒント文言とは無関係な理由でアサーションが壊れることがある。
// 【補足】vi.mock() はモジュールを丸ごと差し替える（Java の Mockito とは違い
// import 自体を置き換える）。vitest がファイル先頭へ巻き上げ（hoist）て実行する。
vi.mock('../hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 40, rows: 24 })),
}));

const originalPlatform = process.platform;

// 【補足】process.platform は通常読み取り専用なので、Object.defineProperty で
// 値を上書きして OS を偽装する。configurable: true にしておくことで
// afterEach で元の値へ戻せる（戻さないと後続テストが別 OS として動いてしまう）。
function stubPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

describe('KeyboardShortcuts', () => {
  afterEach(() => {
    stubPlatform(originalPlatform);
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行は [OS, 表示されるべき貼り付けセル, 表示されてはいけないキー一覧]。
  // `as const` で配列をタプル型（読み取り専用・要素ごとの型）として扱わせ、
  // コールバック引数の型推論を正確にしている。
  // %s にはテスト名として各行の第 1 要素（OS 名）が埋め込まれる。
  it.each([
    ['darwin', 'ctrl+v / option+v to paste images', ['alt+v']],
    ['win32', 'alt+v to paste images', ['option+v']],
    ['linux', 'ctrl+v to paste images', ['option+v', 'alt+v']],
  ] as const)(
    'advertises the %s image-paste key',
    (platform, expectedPasteCell, absentKeys) => {
      stubPlatform(platform);
      const { lastFrame } = render(<KeyboardShortcuts />);
      const frame = lastFrame() ?? '';
      expect(frame).toContain(expectedPasteCell);
      for (const absent of absentKeys) {
        expect(frame).not.toContain(absent);
      }
    },
  );
});
