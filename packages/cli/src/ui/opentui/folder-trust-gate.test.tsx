/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Component wiring tests for the folder-trust startup gate (#56). Same
 * fake-hook harness as dialogs-auth.test.tsx (the native renderer is
 * exercised by the PTY gate); the tests cover what the gate guarantees
 * against the ink useFolderTrust + FolderTrustDialog pair:
 *
 *  - the gate only opens for an undecided workspace and renders the three
 *    trust options with the cwd-derived labels;
 *  - Enter / digits select the highlighted option, persist it through
 *    loadTrustedFolders().setValue, and close the gate without a restart
 *    (a first run already assumes trusted);
 *  - Esc selects DO_NOT_TRUST, which flips the trust state and drives the
 *    250ms relaunch flow, ignoring further keys while restarting.
 *
 * 日本語
 * 起動時のフォルダー信頼ゲート（folder-trust gate、#56）のコンポーネント配線テスト。dialogs-auth.test.tsx と同じ
 * 偽フックの仕組みを使う（ネイティブレンダラーは PTY を使うゲートテストで検証する）。Ink 版の
 * useFolderTrust ＋ FolderTrustDialog の組み合わせに対して、このゲートが保証することを確認する:
 *
 *  - ゲートは信頼の判断がまだのワークスペースでだけ開き、カレントディレクトリから作ったラベルで 3 つの選択肢を表示する。
 *  - Enter／数字キーはハイライト中の選択肢を選び、loadTrustedFolders().setValue で保存して、再起動なしでゲートを閉じる
 *    （初回起動は既に「信頼済み」とみなして動いているため）。
 *  - Esc は DO_NOT_TRUST（信頼しない）を選び、信頼状態を切り替えて 250ms 後の再起動フローを進める。再起動中のキーは無視する。
 */

// 【補足】このファイルの役割: folder-trust-gate.tsx の OpenTuiFolderTrustGate を jsdom 上で描画して検証する。
// フォルダー信頼（folder trust）は、未知のフォルダーでプロジェクト設定・MCP サーバー・フックなどを勝手に
// 読み込まないためのセキュリティ機能。信頼しないを選ぶと、制限モードで動かすために CLI を再起動（relaunchApp）する。
// trustedFolders.js（信頼設定の読み書き）・processUtils.js（再起動）・node:process（cwd）をモックし、
// 実ファイルや実プロセスに触れずに「何が保存され、再起動が呼ばれたか」を確認する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render, screen } from '@testing-library/react';
import type { LoadedSettings } from '../../config/settings.js';

// 【補足】キー入力ハンドラーの登録先と偽レンダラー。Esc は useKeyboard ではなくレンダラーの生入力ハンドラー
// （addInputHandler）で受けるため、両方を用意している。生入力ハンドラーは true を返すと「入力を消費した」を意味する。
const mocks = vi.hoisted(() => {
  const state = {
    inputHandlers: [] as Array<(sequence: string) => boolean>,
    keyboardHandlers: [] as Array<(key: unknown) => void>,
  };
  const renderer = {
    addInputHandler(handler: (sequence: string) => boolean) {
      state.inputHandlers.push(handler);
    },
    removeInputHandler(handler: (sequence: string) => boolean) {
      const index = state.inputHandlers.indexOf(handler);
      if (index >= 0) state.inputHandlers.splice(index, 1);
    },
  };
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, renderer, buildJsxRuntime };
});

// 【補足】信頼判定・保存・再起動のモック関数。テストごとに戻り値や呼ばれ方を確認する。
const trust = vi.hoisted(() => ({
  isWorkspaceTrusted: vi.fn(),
  setValue: vi.fn(),
  relaunchApp: vi.fn(),
}));

vi.mock('@opentui/react', async () => ({
  useAppContext: (
    await import('../../test-utils/opentui-catalog.js')
  ).catalogAppContext(mocks.state.keyboardHandlers),
  useKeyboard: (handler: (key: unknown) => void) => {
    mocks.state.keyboardHandlers.push(handler);
  },
  useRenderer: () => mocks.renderer,
}));

vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// dialogs-shared imports MouseButton from the native core; stub the FFI
// surface like dialogs-misc.test.tsx does.
// 日本語: dialogs-shared はネイティブの core から MouseButton を import するので、dialogs-misc.test.tsx と同様に FFI 部分をスタブにする。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));
// 【補足】テーマの色定数 C は、どのプロパティを読んでも白を返す Proxy に置き換える（色は検証対象外）。
vi.mock('./theme.js', () => ({
  C: new Proxy({}, { get: () => '#ffffff' }),
}));
vi.mock('../../config/trustedFolders.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/trustedFolders.js')>();
  return {
    ...actual,
    isWorkspaceTrusted: trust.isWorkspaceTrusted,
    loadTrustedFolders: () => ({ setValue: trust.setValue }),
  };
});
vi.mock('../../utils/processUtils.js', () => ({
  relaunchApp: trust.relaunchApp,
}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLineSafe: vi.fn(),
}));
vi.mock('node:process', async () => {
  const actual =
    await vi.importActual<typeof import('node:process')>('node:process');
  return {
    ...actual,
    cwd: () => '/home/user/project',
  };
});

import { TrustLevel } from '../../config/trustedFolders.js';
import { OpenTuiFolderTrustGate } from './folder-trust-gate.js';

// 【補足】OpenTUI のキーイベントの形を一通り備えた既定値。overrides で必要な項目だけ上書きする。
function baseKeyEvent(overrides: Record<string, unknown> = {}) {
  return {
    name: 'a',
    sequence: 'a',
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    hyper: false,
    eventType: 'press',
    preventDefault: () => {},
    stopPropagation: () => {},
    ...overrides,
  };
}

async function press(name: string): Promise<void> {
  const handler = mocks.state.keyboardHandlers.at(-1);
  await act(async () => {
    handler?.(baseKeyEvent({ name, sequence: name }));
  });
}

// 【補足】Esc を生入力ハンドラーに送り、消費されたか（true/false）を返す。
async function pressEsc(): Promise<boolean> {
  const handler = mocks.state.inputHandlers.at(-1);
  if (!handler) throw new Error('no raw input handler registered');
  let consumed = false;
  await act(async () => {
    consumed = handler('\x1b');
  });
  return consumed;
}

function createMockSettings(): LoadedSettings {
  return {
    merged: { security: { folderTrust: { enabled: true } } },
    forScope: () => ({ settings: {}, path: '', originalSettings: {} }),
  } as unknown as LoadedSettings;
}

// 【補足】isWorkspaceTrusted が返す信頼状態（true / false / undefined＝未判断）を指定してゲートを描画し、
// 開閉の通知を受け取る onOpenChange のモックを返す。
async function renderGate(
  trustResult: boolean | undefined,
): Promise<ReturnType<typeof vi.fn>> {
  trust.isWorkspaceTrusted.mockReturnValueOnce({ isTrusted: trustResult });
  const onOpenChange = vi.fn();
  render(
    <OpenTuiFolderTrustGate
      settings={createMockSettings()}
      onOpenChange={onOpenChange}
    />,
  );
  // The mount effect decides the gate state asynchronously of render().
  // 日本語: ゲートの開閉はマウント時のエフェクトで、render() とは非同期に決まる。そのため空の act を await して反映を待つ。
  await act(async () => {});
  return onOpenChange;
}

describe('OpenTuiFolderTrustGate (#56 startup gate)', () => {
  beforeEach(() => {
    mocks.state.inputHandlers.length = 0;
    mocks.state.keyboardHandlers.length = 0;
    trust.isWorkspaceTrusted.mockReset();
    trust.setValue.mockReset();
    trust.relaunchApp.mockReset();
  });

  it('renders the three trust options for an undecided workspace', async () => {
    const onOpenChange = await renderGate(undefined);
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(screen.getByText('Do you trust this folder?')).toBeTruthy();
    expect(screen.getByText('Trust folder (project)')).toBeTruthy();
    expect(screen.getByText('Trust parent folder (user)')).toBeTruthy();
    expect(screen.getByText("Don't trust (esc)")).toBeTruthy();
  });

  // 【補足】既に信頼済みのワークスペースではゲートを開かない（onOpenChange は呼ばれない）。
  it('stays closed for a trusted workspace', async () => {
    const onOpenChange = await renderGate(true);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.queryByText('Do you trust this folder?')).toBeNull();
  });

  it('Enter persists the highlighted option and closes without restart', async () => {
    const onOpenChange = await renderGate(undefined);
    await press('return');
    expect(trust.setValue).toHaveBeenCalledWith(
      '/home/user/project',
      TrustLevel.TRUST_FOLDER,
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(trust.relaunchApp).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/restarting to apply the trust changes/),
    ).toBeNull();
    expect(screen.queryByText('Do you trust this folder?')).toBeNull();
  });

  it('arrow keys move the highlight and Enter picks the parent option', async () => {
    await renderGate(undefined);
    await press('down');
    await press('return');
    expect(trust.setValue).toHaveBeenCalledWith(
      '/home/user/project',
      TrustLevel.TRUST_PARENT,
    );
  });

  it('digit keys quick-select by row number', async () => {
    await renderGate(undefined);
    await press('3');
    expect(trust.setValue).toHaveBeenCalledWith(
      '/home/user/project',
      TrustLevel.DO_NOT_TRUST,
    );
  });

  // 【補足】Esc で「信頼しない」を保存し、再起動の案内を表示してから一定時間後（250ms）に relaunchApp が呼ばれる。
  it('Esc selects DO_NOT_TRUST, shows the restart notice, and relaunches', async () => {
    vi.useFakeTimers();
    try {
      await renderGate(undefined);
      const consumed = await pressEsc();
      expect(consumed).toBe(true);
      expect(trust.setValue).toHaveBeenCalledWith(
        '/home/user/project',
        TrustLevel.DO_NOT_TRUST,
      );
      expect(
        screen.getByText(/Qwen Code is restarting to apply the trust changes/),
      ).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(trust.relaunchApp).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores Esc and Enter while restarting', async () => {
    vi.useFakeTimers();
    try {
      await renderGate(undefined);
      await pressEsc(); // -> DO_NOT_TRUST, restarting （→ DO_NOT_TRUST を選び再起動中）
      await pressEsc();
      await press('return');
      expect(trust.setValue).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】信頼設定ファイルの保存に失敗した場合（ロック中など）は、標準エラーにメッセージを出し、ゲートを開いたままにする。
  it('keeps the gate open when persisting the decision fails', async () => {
    const stderr = vi.mocked(
      await import('../../utils/stdioHelpers.js'),
    ).writeStderrLineSafe;
    trust.setValue.mockImplementationOnce(() => {
      throw new Error('locked');
    });
    const onOpenChange = await renderGate(undefined);
    await press('return');
    expect(stderr).toHaveBeenCalledWith('Error saving trusted folders file.');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(trust.relaunchApp).not.toHaveBeenCalled();
  });
});
