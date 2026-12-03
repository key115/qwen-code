/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <EffortDialog />（EffortDialog.tsx）のテスト。
// EffortDialog は推論努力度（reasoning effort: low / medium / high / xhigh / max。モデルがどれだけ深く
// 考えるかの段階）を選ぶダイアログ。選択肢の表示、未設定時の案内、モデルが対応する段階だけを出すこと、
// 現在の設定値がそのモデルで使えないときの警告、Esc でのキャンセル（onSelect(undefined)）を検証する。
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderWithProviders } from '../../test-utils/render.js';
import { EffortDialog } from './EffortDialog.js';
import { useKeypress } from '../hooks/useKeypress.js';

// Mock only the keypress hook so we can exercise the Escape handler directly.
// RadioButtonSelect is left real so the rendered frame contains the tier list.
// 日本語
// キー入力フックだけをモックし、Esc キーのハンドラーを直接実行できるようにする。
// RadioButtonSelect は本物のままにして、描画結果に段階の一覧が含まれるようにする。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));
const mockedUseKeypress = vi.mocked(useKeypress);

describe('EffortDialog', () => {
  beforeEach(() => {
    mockedUseKeypress.mockClear();
  });

  it('renders the title and all five reasoning-effort tiers', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Reasoning Effort');
    for (const tier of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(frame).toContain(tier);
    }
    expect(frame).toContain('Use Enter to select, Esc to cancel');
  });

  // 【補足】currentEffort が未設定なら「モデル/プロバイダーの既定値を使用中」と案内する。
  it('shows the "no effort configured" hint when currentEffort is unset', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} />,
    );

    expect(lastFrame() ?? '').toContain(
      'No effort configured — using the model/provider default.',
    );
  });

  it('hides the "no effort configured" hint when currentEffort is set', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} currentEffort="high" />,
    );

    expect(lastFrame() ?? '').not.toContain('No effort configured');
  });

  // 【補足】efforts で渡された段階（解決済みモデルが対応するもの）だけを番号付きで表示する。
  it('lists only the tiers the resolved model exposes', () => {
    const { lastFrame } = renderWithProviders(
      <EffortDialog onSelect={vi.fn()} efforts={['high', 'max']} />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('1.');
    expect(frame).toContain('2.');
    expect(frame).not.toContain('3.');
    expect(frame).not.toContain('medium');
    expect(frame).not.toContain('xhigh');
  });

  it('reports a configured tier the resolved model does not expose', () => {
    // A global `model.reasoningEffort` carried over from another model reaches
    // the picker; mapping that miss onto the first listed tier would read as
    // "high is current" and a bare Enter would persist it over the stored value.
    // 日本語
    // 別モデル向けに設定されたグローバルな `model.reasoningEffort` がこの選択画面に来ることがある。
    // その不一致を一覧の先頭の段階に割り当ててしまうと「high が現在値」と読めてしまい、そのまま Enter を
    // 押すと保存済みの値を上書きしてしまう。そこで「low はこのモデルでは使えない」と明示する。
    const { lastFrame } = renderWithProviders(
      <EffortDialog
        onSelect={vi.fn()}
        currentEffort="low"
        efforts={['high', 'max']}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('low is not available for this model');
    expect(frame).not.toContain('No effort configured');
  });

  // 【補足】useKeypress に登録されたハンドラーとオプションを取り出し、Esc を送ると onSelect(undefined)（キャンセル）が呼ばれること。
  it('registers an active Escape handler that cancels with undefined', () => {
    const onSelect = vi.fn();
    renderWithProviders(<EffortDialog onSelect={onSelect} />);

    expect(mockedUseKeypress).toHaveBeenCalled();
    const [handler, options] = mockedUseKeypress.mock.calls[0];
    expect(options).toEqual({ isActive: true });

    handler({
      name: 'escape',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '',
    });

    expect(onSelect).toHaveBeenCalledWith(undefined);
  });

  // 【補足】Enter など Esc 以外のキーではキャンセルしない（選択は RadioButtonSelect 側が担当する）。
  it('does not cancel on non-Escape keys', () => {
    const onSelect = vi.fn();
    renderWithProviders(<EffortDialog onSelect={onSelect} />);

    const [handler] = mockedUseKeypress.mock.calls[0];
    handler({
      name: 'return',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '\r',
    });

    expect(onSelect).not.toHaveBeenCalled();
  });
});
