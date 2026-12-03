/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能などが要求する設定値（API キー等）を 1 項目ずつ入力させる
// SettingInputPrompt（packages/cli/src/ui/components/SettingInputPrompt.tsx）のテスト。
// sensitive=false なら共通の TextInput、sensitive=true なら伏せ字（*）表示の PasswordInput を
// 使い分けること、ペースト時に制御文字を除去すること、Enter で値を確定することを検証する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { act } from 'react';
import { SettingInputPrompt } from './SettingInputPrompt.js';
import { TextInput } from './shared/TextInput.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';

// 【補足】TextInput を「何も描画しない（null を返す）」モックに置き換える。
// 実際の描画内容ではなく「呼ばれたか」「どんな props で呼ばれたか」だけを検証するため。
vi.mock('./shared/TextInput.js', () => ({
  TextInput: vi.fn(() => null),
}));

// 【補足】useKeypress をモックし、登録されたキーハンドラーを mock.calls から取り出して
// テストから直接キー入力を発火できるようにする（実ターミナルの stdin を使わずに済む）。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

const MockedTextInput = vi.mocked(TextInput);
const mockedUseKeypress = vi.mocked(useKeypress);

// 【補足】Key オブジェクトをデフォルト値で作り、必要な項目だけ上書きするヘルパー。
// Partial<Key> は「Key の全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。
function makeKey(overrides: Partial<Key>): Key {
  return {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
    ...overrides,
  };
}

describe('SettingInputPrompt', () => {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const terminalWidth = 80;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】設定名と説明文が画面に表示されることを検証する。
  it('renders setting name and description', () => {
    const { lastFrame } = render(
      <SettingInputPrompt
        settingName="API_KEY"
        settingDescription="Enter your API key"
        sensitive={false}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    expect(lastFrame()).toContain('API_KEY');
    expect(lastFrame()).toContain('Enter your API key');
  });

  // 【補足】機密でない値は通常の TextInput で入力させることを検証する。
  it('renders TextInput for non-sensitive values', () => {
    render(
      <SettingInputPrompt
        settingName="USERNAME"
        settingDescription="Enter your username"
        sensitive={false}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    expect(MockedTextInput).toHaveBeenCalled();
  });

  // 【補足】機密値では TextInput を使わず、伏せ字表示の PasswordInput を使うことを検証する
  // （TextInput は入力をそのまま表示してしまうため）。
  it('does not render TextInput for sensitive values (uses PasswordInput)', () => {
    MockedTextInput.mockClear();
    render(
      <SettingInputPrompt
        settingName="SECRET_KEY"
        settingDescription="Enter your secret key"
        sensitive={true}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    // TextInput should not be called for sensitive input
    // 機密入力では TextInput が呼ばれないはず
    expect(MockedTextInput).not.toHaveBeenCalled();
  });

  // 【補足】sensitive モードでも設定名と説明文は表示されることを検証する。
  it('shows masked input placeholder for sensitive mode', () => {
    const { lastFrame } = render(
      <SettingInputPrompt
        settingName="PASSWORD"
        settingDescription="Enter your password"
        sensitive={true}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    // Should show the sensitive placeholder hint
    // 機密入力用のプレースホルダーのヒントが表示されるはず
    expect(lastFrame()).toContain('PASSWORD');
    expect(lastFrame()).toContain('Enter your password');
  });

  // 【補足】PasswordInput の入力サニタイズの検証。
  // 1. 通常キー入力で 'X' を入力する。
  // 2. 制御文字（\x1f, \x7f(DEL), \r, \n, \x1b(ESC)）を末尾に含む文字列をペーストする。
  //    → 印字可能 ASCII の範囲（空白 ' ' 〜 '~'）は境界値も含めて残り、制御文字だけ除去される。
  //    → 画面には平文の秘密値が出ず、文字数分の '*' だけが出る。
  // 3. 制御文字だけのペーストは無視され、値が変わらない。
  // 4. Enter（return）で onSubmit に 'X' + 秘密値がそのまま渡る。
  // 端末のエスケープシーケンスが API キーなどに混入するのを防ぐための重要な検証。
  it('keeps printable ASCII boundaries and ignores control-only pastes', () => {
    const prefix = 'X';
    const secret = 'AIza~ test-key';
    const { lastFrame } = render(
      <SettingInputPrompt
        settingName="API_KEY"
        settingDescription="Enter your API key"
        sensitive={true}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    // 【補足】mock.calls.at(-1)?.[0] は「最後に登録された useKeypress のハンドラー」。
    // 子の PasswordInput が親より後に useKeypress を呼ぶため、最後の呼び出しが PasswordInput のもの。
    // act() は React の状態更新を確実に反映させてから次の検証に進むためのラッパー。
    act(() => {
      mockedUseKeypress.mock.calls.at(-1)?.[0](makeKey({ sequence: prefix }));
    });

    act(() => {
      mockedUseKeypress.mock.calls.at(-1)?.[0](
        makeKey({ paste: true, sequence: `${secret}\x1f\x7f\r\n\x1b` }),
      );
    });

    expect(lastFrame()).not.toContain(secret);
    expect(lastFrame()).toContain('*'.repeat(prefix.length + secret.length));

    act(() => {
      mockedUseKeypress.mock.calls.at(-1)?.[0](
        makeKey({ paste: true, sequence: '\x1f\x7f\r\n\x1b' }),
      );
    });

    expect(lastFrame()).toContain('*'.repeat(prefix.length + secret.length));

    act(() => {
      mockedUseKeypress.mock.calls.at(-1)?.[0](
        makeKey({ name: 'return', sequence: '\r' }),
      );
    });

    expect(onSubmit).toHaveBeenCalledWith(prefix + secret);
  });

  // 【補足】確定（Enter）とキャンセル（Escape）の操作ヘルプが表示されることを検証する。
  it('displays help text for submit and cancel', () => {
    const { lastFrame } = render(
      <SettingInputPrompt
        settingName="CONFIG"
        settingDescription="Enter config value"
        sensitive={false}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    expect(lastFrame()).toContain('Enter');
    expect(lastFrame()).toContain('Escape');
  });

  // 【補足】非機密入力時に TextInput へ初期値 ''・アクティブ状態・入力幅が渡されることを検証する。
  // 第 2 引数 undefined は React が関数コンポーネントを呼ぶ際の第 2 引数（旧 ref/context）に対応する。
  it('passes correct props to TextInput for non-sensitive input', () => {
    render(
      <SettingInputPrompt
        settingName="ENDPOINT"
        settingDescription="Enter endpoint URL"
        sensitive={false}
        onSubmit={onSubmit}
        onCancel={onCancel}
        terminalWidth={terminalWidth}
      />,
    );

    expect(MockedTextInput).toHaveBeenCalledWith(
      expect.objectContaining({
        value: '',
        isActive: true,
        inputWidth: expect.any(Number),
      }),
      undefined,
    );
  });
});
