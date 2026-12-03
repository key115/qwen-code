/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: OpenTUI 版の拡張機能インストール時に出す問い合わせ画面
// OpenTuiExtensionPermission（./ExtensionAcquisition.tsx）の UI 操作テスト。
// 問い合わせには 3 種類ある: setting（必須設定値の入力欄）、choice（マーケットプレイス内の
// plugin 選択リスト）、consent（インストールへの同意確認）。
// 実際の OpenTUI 描画の代わりに test-utils/opentui-catalog.ts の疑似 JSX ランタイムで
// DOM（jsdom）に描画し、キー入力（native.keys）と貼り付け（native.pastes）のハンドラーへ
// 直接イベントを送ってユーザー操作を再現する。
// 主な検証観点: 入力欄の編集（カーソル位置への挿入、Ctrl+C でのクリア）、機密値のマスク、
// 画面が小さすぎて見えていない項目は確定させない、Escape/Enter が 1 回だけ効く（二重送信防止）。
// 先頭の @jsxImportSource は、このファイルの JSX を OpenTUI 用 React ランタイムで変換する指定。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { cleanup, render, renderHook } from '@testing-library/react';
import { catalogKey } from '../../test-utils/opentui-catalog.js';
import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';

// 【補足】モックが登録するキー／貼り付けハンドラーの一覧と、スクロール呼び出しの記録。
// vi.hoisted() で vi.mock() より先に初期化する。
const native = vi.hoisted(() => ({
  keys: [] as Array<(e: unknown) => void>,
  pastes: [] as Array<(e: unknown) => void>,
  scroll: vi.fn(),
}));
async function jsxRuntime() {
  return (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(
    true,
    native.scroll,
  );
}
vi.mock('@opentui/react/jsx-runtime', jsxRuntime);
vi.mock('@opentui/react/jsx-dev-runtime', jsxRuntime);
vi.mock(
  '@opentui/core',
  async () =>
    (await import('../../test-utils/opentui-catalog.js')).catalogNativeCore,
);
// 【補足】テーマ色はどの名前を引いても '#fff' を返す Proxy にし、色定義の有無に依存しないようにする。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#fff' }),
  SYNTAX: {},
}));
vi.mock('@opentui/react', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogHooks(
    native.keys,
    native.pastes,
    () => ({ width: 100, height: 40 }),
  ),
);
import {
  OpenTuiExtensionPermission,
  useExtensionAcquisition,
} from './ExtensionAcquisition.js';
// 【補足】ComponentProps<typeof X>['permission'] は「コンポーネント X の permission プロパティの型」を取り出す。
// setting()/choice() は各種問い合わせのテスト用データを作り、resolve/cancel をスパイにする。
type Permission = ComponentProps<
  typeof OpenTuiExtensionPermission
>['permission'];
function setting(sensitive = false): Extract<Permission, { kind: 'setting' }> {
  return {
    kind: 'setting',
    id: 1,
    setting: {
      name: 'Owned setting',
      description: 'Owned description',
      envVar: 'OWNED_VALUE',
      sensitive,
    },
    resolve: vi.fn(),
    cancel: vi.fn(),
  };
}
function choice(): Extract<Permission, { kind: 'choice' }> {
  return {
    kind: 'choice',
    id: 2,
    marketplace: {
      name: 'Owned',
      owner: { name: 'Owned', email: 'owned@example.invalid' },
      plugins: [
        { name: 'first', version: '1', source: './first' },
        { name: 'chosen', version: '1', source: './chosen' },
      ],
    },
    resolve: vi.fn(),
    cancel: vi.fn(),
  };
}
function widget(permission: Permission, width = 60, height = 30) {
  return (
    <OpenTuiExtensionPermission
      permission={permission}
      width={width}
      availableTerminalHeight={height}
    />
  );
}
// 【補足】キー押下を再現する。eventType を 'release' にするとキーを離したイベントになる
// （押下時だけ反応し、離したときに二重に動かないことの確認に使う）。
async function key(
  name: string,
  sequence = name.length === 1 ? name : '',
  eventType = 'press',
) {
  await act(async () => {
    for (const fn of [...native.keys])
      fn(catalogKey(name, sequence, eventType));
  });
}
async function keys(...names: string[]) {
  for (const name of names) await key(name);
}
// 【補足】端末からの貼り付け（bracketed paste）を、バイト列のイベントとして再現する。
async function paste(text: string) {
  await act(async () => {
    for (const fn of [...native.pastes])
      fn({ bytes: new TextEncoder().encode(text), preventDefault() {} });
  });
}
beforeEach(() => {
  native.keys.length = 0;
  native.pastes.length = 0;
  native.scroll.mockClear();
});
afterEach(cleanup);

// 【補足】貼り付けた文字列の途中（左矢印 2 回）に X を挿入でき、Enter を連打・Escape しても
// 編集後の値で 1 回だけ確定（resolve）されることを検証。[data-caret] はカーソル位置の文字。
it('edits pasted setting text in the middle and submits its exact bytes once', async () => {
  const p = setting();
  const ui = render(widget(p));
  await paste('abcd');
  await keys('left', 'left', 'X');
  expect(ui.container.textContent).toContain('abXcd');
  expect(ui.container.querySelector('[data-caret]')?.textContent).toBe('c');
  await keys('return', 'return', 'escape');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('abXcd');
  expect(p.cancel).not.toHaveBeenCalled();
});

// 【補足】Ctrl+C（制御文字 \x03）の押下を再現する。shift=true で Shift+Ctrl+C。
async function controlC(shift = false) {
  await act(async () => {
    for (const fn of [...native.keys])
      fn({ ...catalogKey('c', '\x03'), ctrl: true, shift });
  });
}

// 【補足】非機密の入力欄では Ctrl+C で入力中の下書きだけを消し（問い合わせ自体はキャンセルしない）、
// その後の入力で確定できることを検証。
it('clears only the active non-sensitive draft on Ctrl+C before replacement', async () => {
  const p = setting();
  const ui = render(widget(p));
  await paste('old-value');
  expect(ui.container.textContent).toContain('old-value');
  await controlC();
  expect(ui.container.textContent).not.toContain('old-value');
  expect(p.resolve).not.toHaveBeenCalled();
  expect(p.cancel).not.toHaveBeenCalled();
  await paste('owned-value');
  await key('return');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('owned-value');
});

// 【補足】Ctrl なしの c は普通の文字として挿入されることを検証。
it('inserts plain c without clearing the non-sensitive draft', async () => {
  const p = setting();
  render(widget(p));
  await paste('old-');
  await key('c');
  await key('return');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('old-c');
});

// 【補足】Shift+Ctrl+C では下書きを消さないことを検証（コピー操作などと区別するためと【推測】）。
it('leaves the non-sensitive draft unchanged on Shift+Ctrl+C', async () => {
  const p = setting();
  render(widget(p));
  await paste('old-value');
  await controlC(true);
  await key('return');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('old-value');
});

// 【補足】機密（sensitive）入力欄はパスワード入力の方針を保ち、Ctrl+C で消さない。
// 画面には値を出さず、確定すれば元の値が渡ることを検証。
it('preserves the sensitive password policy instead of clearing on Ctrl+C', async () => {
  const p = setting(true);
  const ui = render(widget(p));
  await paste('secret-value');
  await controlC();
  expect(ui.container.textContent).not.toContain('secret-value');
  await key('return');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('secret-value');
  expect(p.cancel).not.toHaveBeenCalled();
});

// 【補足】機密入力は貼り付け・打鍵どちらも '*' で伏せ字表示しつつ、実際の編集後の値を保持することを検証。
it('masks sensitive pasted and typed input while retaining the actual edited value', async () => {
  const p = setting(true);
  const ui = render(widget(p));
  await paste('secret-value');
  await keys('left', 'X');
  expect(ui.container.textContent).not.toContain('secret');
  expect(ui.container.textContent).not.toContain('valu');
  expect(ui.container.textContent).not.toContain('X');
  expect(ui.container.textContent).toContain('*************');
  await key('return');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('secret-valuXe');
});

// 【補足】幅 7 や高さ 9 のように狭すぎて入力欄が見えない状態では Enter で確定させず、
// 通常サイズに戻した後は保持していた値で確定できることを検証（見えないまま誤送信しないため）。
it.each([
  { width: 7, height: 30 },
  { width: 60, height: 9 },
])(
  'does not submit a setting hidden by $width x $height, and recovers after resize',
  async ({ width, height }) => {
    const p = setting();
    const ui = render(widget(p, width, height));
    await paste('retained');
    await key('return');
    expect(p.resolve).not.toHaveBeenCalled();
    ui.rerender(widget(p));
    await key('return');
    expect(p.resolve).toHaveBeenCalledExactlyOnceWith('retained');
  },
);

// 【補足】Escape で 1 回だけキャンセルし、その後の入力や Enter は無視することを検証。
it('cancels setting on Escape once and ignores later input/Enter', async () => {
  const p = setting();
  render(widget(p));
  await paste('not-accepted');
  await keys('escape', 'escape');
  await paste('later');
  await key('return');
  expect(p.cancel).toHaveBeenCalledTimes(1);
  expect(p.resolve).not.toHaveBeenCalled();
});

// 【補足】PageUp/PageDown は押下時だけ説明文をスクロールし（離したときは無反応）、
// 確定や編集には影響しないことを検証。上下のスクロール量は符号違いの同じ値。
it('scrolls permission prose on presses only, without resolving or editing', async () => {
  const p = setting();
  render(widget(p));
  await key('pageup');
  await key('pageup', '', 'release');
  await key('pagedown');
  await key('pagedown', '', 'release');
  expect(native.scroll).toHaveBeenCalledTimes(2);
  expect(native.scroll.mock.calls[0][0]).toBeLessThan(0);
  expect(native.scroll.mock.calls[1][0]).toBe(-native.scroll.mock.calls[0][0]);
  expect(p.resolve).not.toHaveBeenCalled();
  expect(p.cancel).not.toHaveBeenCalled();
});

// 【補足】高さが足りず選択肢が見えていない状態では選べず、通常サイズに戻した後は
// 下矢印で既定以外の plugin（chosen）を選び、Enter 連打でも 1 回だけ確定することを検証。
it('cannot select an invisible choice, then selects the visible nondefault plugin once', async () => {
  const p = choice();
  const ui = render(widget(p, 60, 8));
  await key('return');
  expect(p.resolve).not.toHaveBeenCalled();
  ui.rerender(widget(p));
  await keys('down', 'return', 'return');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('chosen');
  expect(p.cancel).not.toHaveBeenCalled();
});

// 【補足】Escape は押下時のみ有効（release では反応しない）で、キャンセルは 1 回だけ、
// 代わりの plugin を勝手に選ばないことを検証。
it('Escape cancels a plugin choice once, without selecting a fallback plugin', async () => {
  const p = choice();
  render(widget(p));
  await key('escape', '', 'release');
  expect(p.cancel).not.toHaveBeenCalled();
  await keys('escape', 'escape', 'return');
  expect(p.cancel).toHaveBeenCalledTimes(1);
  expect(p.resolve).not.toHaveBeenCalled();
});

// 【補足】Ink 版と同じく数字キーで即座に選択できることを検証。9 件超でも数字 1 桁で即確定し、
// 見えていない状態（高さ 8）では選べない、範囲外の 0 は無視、確定後の入力も無視する。
it('matches Ink immediate digit selection even when the marketplace has more than nine plugins', async () => {
  const p = choice();
  p.marketplace.plugins = Array.from({ length: 12 }, (_, index) => ({
    name: `plugin-${index + 1}`,
    version: '1',
    source: `./plugin-${index + 1}`,
  }));
  const ui = render(widget(p, 60, 8));
  await key('9');
  expect(p.resolve).not.toHaveBeenCalled();
  ui.rerender(widget(p));
  await key('0');
  expect(p.resolve).not.toHaveBeenCalled();
  await key('9');
  expect(p.resolve).toHaveBeenCalledExactlyOnceWith('plugin-9');
  await key('1');
  expect(p.resolve).toHaveBeenCalledTimes(1);
});

// 【補足】実際のフックと実際の同意ウィジェットを組み合わせ、「いいえ」選択または Escape で
// インストール操作が 1 回だけ拒否され、コミットも再読み込みも行われないことを検証する結合寄りのテスト。
it.each(['no', 'escape'] as const)(
  'real consent widget %s rejects the hook operation once without completing install',
  async (action) => {
    const committed = vi.fn();
    const rejected = vi.fn<(error: unknown) => void>();
    const reload = vi.fn(async () => {});
    const install = vi
      .fn<ExtensionManager['installExtension']>()
      .mockImplementation(async (_metadata, consent) => {
        await consent!({
          originSource: 'QwenCode',
          extensionConfig: { name: 'owned', version: '1' },
        });
        committed();
        return { name: 'owned' } as Awaited<
          ReturnType<ExtensionManager['installExtension']>
        >;
      });
    const context = {
      manager: {
        parseInstallSource: vi.fn(async () => ({
          source: './owned',
          type: 'local',
        })),
        installExtension: install,
      } as unknown as ExtensionManager,
      cwd: '/owned',
      isCurrent: () => true,
      reload,
      onChanged: vi.fn(),
      onStatus: vi.fn(),
    };
    const hook = renderHook(() => useExtensionAcquisition(context));
    let outcome!: Promise<void>;
    await act(async () => {
      outcome = hook.result.current
        .install('./owned', 'user', false)
        .then(() => {
          throw new Error('Unexpected acceptance');
        }, rejected);
    });
    const p = hook.result.current.permission;
    if (!p) throw new Error('Missing actual permission');
    render(widget(p));
    if (action === 'no') await key('down');
    await key(action === 'no' ? 'return' : 'escape');
    await key('escape');
    await act(async () => {
      await outcome;
    });
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(committed).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    expect(hook.result.current.pending).toBe(false);
  },
);

// 【補足】同意画面が見えていないサイズでは Enter で承認しない（見えない同意を勝手に通さない）ことを検証。
it.each([
  { width: 7, height: 30 },
  { width: 60, height: 11 },
])(
  'does not approve consent outside its visible size boundary $width x $height',
  async ({ width, height }) => {
    const p = {
      kind: 'consent' as const,
      id: 3,
      text: 'Owned capability',
      resolve: vi.fn(),
    };
    const ui = render(widget(p, width, height));
    await key('return');
    expect(p.resolve).not.toHaveBeenCalled();
    ui.rerender(widget(p));
    await key('return');
    expect(p.resolve).toHaveBeenCalledWith(true);
  },
);
