/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Box } from 'ink';
import { renderWithProviders } from '../../test-utils/render.js';
import { BUILT_IN_OUTPUT_STYLES } from '@qwen-code/qwen-code-core';
import { OutputStyleDialog } from './OutputStyleDialog.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: OutputStyleDialog（/output-style コマンドで開く「出力スタイル」選択ダイアログ。
// 出力スタイルはシステムプロンプトに追加され、AI の応答口調・振る舞い（簡潔/解説的/学習向け 等）を変える）のテスト。
// 呼び出し元は hooks/use-output-style-command.ts と DialogManager.tsx。
// 検証項目: 一覧表示、Esc でキャンセル、現在のスタイルの事前選択（大文字小文字の違いも吸収）、
// 80 桁端末での表示、カタログ読み込み前のローディング表示。

// Mock only the keypress hook so we can exercise the Escape handler directly.
// RadioButtonSelect is left real so the rendered frame contains the style list.
//
// 日本語
// キー入力フックだけをモック化し、Esc キーのハンドラをテストから直接呼べるようにする。
// RadioButtonSelect（選択リスト部品）は本物のままにして、描画結果にスタイル一覧が含まれるようにする。
// 【補足】モック化した useKeypress は呼び出し時の引数（ハンドラ関数）を mock.calls に記録するので、
// mock.calls[0][0] で「コンポーネントが登録したキー処理関数」を取り出して疑似キーを渡せる。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
const mockedUseKeypress = vi.mocked(useKeypress);

// 【補足】プロジェクト配下で定義されたカスタム出力スタイルのテストデータ。
// `as const` はリテラル型として固定し readonly にする TypeScript の構文（Java の final より強く、値の型まで固定）。
const REVIEWER_STYLE = {
  name: 'Reviewer',
  source: 'project',
  description: 'Reviews without editing',
  keepCodingInstructions: false,
  prompt: 'Review only.',
} as const;

describe('OutputStyleDialog', () => {
  beforeEach(() => {
    mockedUseKeypress.mockClear();
  });

  it('renders the title, the default entry, and all built-in styles', () => {
    const { lastFrame } = renderWithProviders(
      <OutputStyleDialog onSelect={vi.fn()} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Output Style');
    for (const name of [
      'default',
      'Concise',
      'Proactive',
      'Explanatory',
      'Learning',
    ]) {
      expect(frame).toContain(name);
    }
    expect(frame).toContain('Use Enter to select, Esc to cancel');
  });

  // 【補足】Esc 押下時は onSelect(undefined) で「キャンセル」を呼び出し元へ通知する仕様を検証。
  // `as Parameters<typeof keypressHandler>[0]` はハンドラ第 1 引数の型へキャストする書き方
  // （Key オブジェクトの全項目を用意せずに済ませるため）。
  it('reports cancellation via onSelect(undefined) on Escape', () => {
    const onSelect = vi.fn();
    renderWithProviders(<OutputStyleDialog onSelect={onSelect} />);

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    keypressHandler({ name: 'escape' } as Parameters<
      typeof keypressHandler
    >[0]);

    expect(onSelect).toHaveBeenCalledWith(undefined);
  });

  // 【補足】Enter など Esc 以外のキーではキャンセルしない（Enter の決定は RadioButtonSelect 側が担当）。
  it('does not cancel on other keys', () => {
    const onSelect = vi.fn();
    renderWithProviders(<OutputStyleDialog onSelect={onSelect} />);

    const keypressHandler = mockedUseKeypress.mock.calls[0][0];
    keypressHandler({ name: 'return' } as Parameters<
      typeof keypressHandler
    >[0]);

    expect(onSelect).not.toHaveBeenCalled();
  });

  // 【補足】現在設定中のスタイルにカーソル（›）が最初から合っていることを検証。
  // 合っていないと、ダイアログを開いて Enter を押しただけで別スタイルに変わってしまう。
  it('pre-selects the active style', () => {
    const { lastFrame } = renderWithProviders(
      <OutputStyleDialog onSelect={vi.fn()} currentStyleName="Concise" />,
    );

    expect(lastFrame()).toContain('› 2. Concise');
  });

  it('pre-selects default when no style is configured', () => {
    const { lastFrame } = renderWithProviders(
      <OutputStyleDialog onSelect={vi.fn()} />,
    );

    expect(lastFrame()).toContain('› 1. default');
  });

  it('lists custom styles and pre-selects the active one', () => {
    const { lastFrame } = renderWithProviders(
      <OutputStyleDialog
        onSelect={vi.fn()}
        currentStyleName="Reviewer"
        styles={[...BUILT_IN_OUTPUT_STYLES, REVIEWER_STYLE]}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('› 6. Reviewer');
    expect(frame).not.toContain('› 1. default');
  });

  it('pre-selects the active style when the catalog spells it differently', () => {
    // The level that wins can change the casing between startup and open — a
    // project `name: reviewer` taking over from a user-level `Reviewer`. An
    // exact compare would highlight `default` and one Enter would persist it.
    //
    // 日本語
    // 起動時からダイアログを開くまでの間に、優先される設定レベルが変わって大文字小文字の表記が
    // 変わることがある（例: ユーザーレベルの `Reviewer` をプロジェクトの `name: reviewer` が上書きする）。
    // 完全一致で比較すると `default` がハイライトされ、Enter 一回でそれが保存されてしまう。
    // 【補足】そのため大文字小文字を区別しない比較で事前選択することを検証している。
    const { lastFrame } = renderWithProviders(
      <OutputStyleDialog
        onSelect={vi.fn()}
        currentStyleName="reviewer"
        styles={[...BUILT_IN_OUTPUT_STYLES, REVIEWER_STYLE]}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('› 6. Reviewer');
    expect(frame).not.toContain('› 1. default');
  });

  it('keeps the source marker at a realistic terminal width', () => {
    // The rows truncate, so a marker asserted at the harness's incidental 100
    // columns proves nothing: pin it at 80 with a description that fills the
    // row, where losing a column would drop the marker off the end.
    //
    // 日本語
    // 各行は幅を超えると切り詰められるため、テストハーネスがたまたま使う 100 桁で
    // マーカー（"(project)" などの定義元表示）を確認しても何の証明にもならない。
    // 説明文で行を埋めた状態で 80 桁に固定し、1 桁でも失えばマーカーが末尾から落ちる条件で検証する。
    const { lastFrame } = renderWithProviders(
      <Box width={80}>
        <OutputStyleDialog
          onSelect={vi.fn()}
          styles={[
            ...BUILT_IN_OUTPUT_STYLES,
            {
              ...REVIEWER_STYLE,
              description: 'Reviews changes without editing any project files',
            },
          ]}
        />
      </Box>,
    );

    expect(lastFrame()).toContain(
      'Reviews changes without editing any project files (project)',
    );
  });

  it('shows a loading row instead of the list before the catalog arrives', () => {
    // `useOutputStyleCommand` opens with an empty list while it reads the
    // style directories. Mounting the rows then would offer `default` alone,
    // pre-selected, so one Enter would clear the user's configured style.
    //
    // 日本語
    // `useOutputStyleCommand` はスタイル定義ディレクトリを読み込む間、空のリストでダイアログを開く。
    // その時点で行を描画すると `default` だけが事前選択された一覧になり、
    // Enter 一回でユーザーが設定していたスタイルが消えてしまう。
    // 【補足】そのため styles=[] の間はリストではなく「Loading output styles…」行を出すことを検証している。
    const { lastFrame } = renderWithProviders(
      <OutputStyleDialog onSelect={vi.fn()} styles={[]} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Loading output styles…');
    expect(frame).not.toContain('1. default');
  });
});
