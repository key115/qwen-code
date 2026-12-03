/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: useDaemonStatusReport.ts（デーモンの状態レポート = 稼働状況・問題点の一覧を
// loadDaemonStatus(detail) で取得する React フック。components/dialogs/DaemonStatusDialog.tsx が利用する）の単体テスト。
// 検証の観点:
//   1. 取得データが `report` という別名でも参照できること（ダイアログは .report を読む）
//   2. detail（'summary' / 'full' = 概要か詳細か）がそのまま loadDaemonStatus に渡り、既定は 'summary' であること

// The real provider memoizes its actions object; mirror that with a stable
// reference so `load`/`reload` identities stay put (a fresh object each render
// would loop the resource effect).
//
// 日本語
// 本物の Provider は actions オブジェクトをメモ化している。ここでも安定した参照にしてそれを再現し、
// `load`/`reload` の参照が変わらないようにする（レンダーごとに新しいオブジェクトだと
// リソースの effect が無限ループする）。
const { loadDaemonStatus, actions } = vi.hoisted(() => {
  const fn = vi.fn();
  return { loadDaemonStatus: fn, actions: { loadDaemonStatus: fn } };
});
vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspaceActions: () => actions,
}));

// 【補足】モック登録後に動的 import でテスト対象を読み込む。
const { useDaemonStatusReport } = await import('./useDaemonStatusReport.js');

describe('useDaemonStatusReport', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    loadDaemonStatus.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('exposes the loaded data through the `report` alias', async () => {
    // Guards the alias itself: the dialog reads `.report`, but its own test
    // mocks the whole hook, so only this real-hook test catches a regression
    // where `report: result.data` is dropped as "redundant".
    //
    // 日本語
    // 別名そのものを守るテスト: ダイアログは `.report` を読むが、ダイアログ自身のテストはフック全体を
    // モックしているため、`report: result.data` が「冗長」として削除される退行を検出できるのは
    // 本物のフックを使うこのテストだけである。
    const report = { v: 1, detail: 'summary', status: 'ok', issues: [] };
    loadDaemonStatus.mockResolvedValue(report);
    let result: ReturnType<typeof useDaemonStatusReport> | undefined;

    function TestComponent() {
      result = useDaemonStatusReport({ autoLoad: true });
      return null;
    }

    await act(async () => {
      root.render((<TestComponent />) as ReactNode);
    });

    expect(result?.report).toBe(report);
    expect(result?.report).toBe(result?.data);
  });

  // 【補足】detail: 'full' を指定すればそのまま渡り、未指定なら 'summary' が渡ることを検証する。
  // 'full' は重い詳細取得なので、既定が誤って 'full' になるとデーモンへの負荷が増える【推測】。
  it('forwards the detail level to loadDaemonStatus (default summary)', async () => {
    loadDaemonStatus.mockResolvedValue({ v: 1, detail: 'full' });

    function Full() {
      useDaemonStatusReport({ autoLoad: true, detail: 'full' });
      return null;
    }
    await act(async () => {
      root.render((<Full />) as ReactNode);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('full');

    loadDaemonStatus.mockClear();
    loadDaemonStatus.mockResolvedValue({ v: 1, detail: 'summary' });
    function Default() {
      useDaemonStatusReport({ autoLoad: true });
      return null;
    }
    await act(async () => {
      root.render((<Default />) as ReactNode);
    });
    expect(loadDaemonStatus).toHaveBeenCalledWith('summary');
  });
});
