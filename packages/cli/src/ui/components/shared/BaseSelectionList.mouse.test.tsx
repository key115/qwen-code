/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BaseSelectionList（RadioButtonSelect などの選択リストの共通土台）が、
// 行ごとのマウス操作を担当する RowMouseController を「いつマウントするか」というゲート条件を検証する。
// 条件は BaseSelectionList.tsx の mouseEnabled（= 仮想ビューポート（VP: ui.useTerminalBuffer、
// 代替画面モード）が有効 かつ ui.mouseTracking が有効）と、isFocused かつ項目が 1 件以上であること。
// VP の有効/無効は起動時に VirtualViewportContext で確定した値が設定値より優先される点も確認している。
// 実際の描画は RadioButtonSelect 経由で行い、BaseSelectionList を間接的にテストしている。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithProviders } from '../../../test-utils/render.js';
import { LoadedSettings } from '../../../config/settings.js';
import { VirtualViewportContext } from '../../contexts/VirtualViewportContext.js';
import { RadioButtonSelect } from './RadioButtonSelect.js';

// Track whether BaseSelectionList mounts RowMouseController. The component's
// own gate (`mouseEnabled`) decides this — asserting on the mount directly
// pins BaseSelectionList's logic, not the downstream useMouseEvents gate.
//
// 日本語
// BaseSelectionList が RowMouseController をマウントしたかどうかを記録する。マウントするかは
// コンポーネント自身のゲート（`mouseEnabled`）が決める。マウントの有無を直接検証することで、
// 下流の useMouseEvents 側のゲートではなく、BaseSelectionList のロジックそのものを固定（pin）できる。
// 【補足】vi.hoisted() は vi.mock() より先に評価される値を作るための仕組み。vi.mock は
// ファイル先頭へ巻き上げ（hoist）られるため、普通の const ではモックファクトリから参照できない。
// RowMouseController はカウンタを増やして null を返すだけのダミーに差し替えている。
const rowMouseRendered = vi.hoisted(() => ({ count: 0 }));

vi.mock('./RowMouseController.js', () => ({
  RowMouseController: () => {
    rowMouseRendered.count++;
    return null;
  },
}));

// 【補足】ui.useTerminalBuffer だけを指定した LoadedSettings を作るヘルパー。
// コンストラクタ引数は（system, systemDefaults, user, workspace, isTrusted, migratedScopes）の順と
// 【推測】され、3 番目のユーザー設定に値を入れている。mouseTracking は未指定（既定で有効）。
function settingsWithMouse(enabled: boolean): LoadedSettings {
  const ui = { ui: { useTerminalBuffer: enabled } };
  return new LoadedSettings(
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: {}, originalSettings: {} },
    { path: '', settings: ui, originalSettings: ui },
    { path: '', settings: {}, originalSettings: {} },
    true,
    new Set(),
  );
}

describe('BaseSelectionList mouse gate', () => {
  const items = [
    { label: 'Alpha', value: 'a', key: 'a' },
    { label: 'Beta', value: 'b', key: 'b' },
  ];

  beforeEach(() => {
    rowMouseRendered.count = 0;
  });

  // 【補足】VP とマウス追跡の両方が有効なら、行マウス制御がマウントされる（正常系）。
  it('mounts RowMouseController when VP and mouseTracking are both on', () => {
    const { lastFrame } = renderWithProviders(
      <RadioButtonSelect items={items} onSelect={() => {}} />,
      { settings: settingsWithMouse(true) },
    );
    expect(lastFrame()).toContain('Alpha');
    expect(lastFrame()).toContain('Beta');
    expect(rowMouseRendered.count).toBeGreaterThan(0);
  });

  // 【補足】設定値が未指定でも、起動時に確定した VP 判定（Context の true）が使われることを確認。
  it('uses the startup VP decision when the raw setting is unset', () => {
    const { lastFrame } = renderWithProviders(
      <VirtualViewportContext.Provider value={true}>
        <RadioButtonSelect items={items} onSelect={() => {}} />
      </VirtualViewportContext.Provider>,
    );
    expect(lastFrame()).toContain('Alpha');
    expect(rowMouseRendered.count).toBeGreaterThan(0);
  });

  // 【補足】設定では有効でも、起動時の VP 判定が false ならそちらが優先されマウントされない。
  // 起動後に設定だけ変わっても画面モードは切り替わらないため、起動時の判定を正とする設計。
  it('does not mount RowMouseController when startup VP overrides an enabled setting', () => {
    const { lastFrame } = renderWithProviders(
      <VirtualViewportContext.Provider value={false}>
        <RadioButtonSelect items={items} onSelect={() => {}} />
      </VirtualViewportContext.Provider>,
      { settings: settingsWithMouse(true) },
    );
    expect(lastFrame()).toContain('Alpha');
    expect(rowMouseRendered.count).toBe(0);
  });

  // 【補足】VP（代替画面）が無効なら、マウスの当たり判定ができないためマウントしない。
  it('does not mount RowMouseController when ui.useTerminalBuffer is off', () => {
    const { lastFrame } = renderWithProviders(
      <RadioButtonSelect items={items} onSelect={() => {}} />,
      { settings: settingsWithMouse(false) },
    );
    expect(lastFrame()).toContain('Alpha');
    expect(rowMouseRendered.count).toBe(0);
  });

  // 【補足】VP が有効でも、ユーザーが ui.mouseTracking を明示的に false にしていればマウントしない。
  it('does not mount RowMouseController when ui.mouseTracking is false despite VP being on', () => {
    const ui = { ui: { useTerminalBuffer: true, mouseTracking: false } };
    const settingsNoMouse = new LoadedSettings(
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: {}, originalSettings: {} },
      { path: '', settings: ui, originalSettings: ui },
      { path: '', settings: {}, originalSettings: {} },
      true,
      new Set(),
    );
    const { lastFrame } = renderWithProviders(
      <RadioButtonSelect items={items} onSelect={() => {}} />,
      { settings: settingsNoMouse },
    );
    expect(lastFrame()).toContain('Alpha');
    expect(lastFrame()).toContain('Beta');
    expect(rowMouseRendered.count).toBe(0);
  });
});
