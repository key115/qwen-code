/** @jsxImportSource @opentui/react */
// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 版 /extensions ダイアログの「Discover（発見）」タブ
// OpenTuiExtensionDiscoverTab（./ExtensionDiscoverTab.tsx）のテスト。
// このタブは登録済みマーケットプレイスから拡張機能（plugin）の一覧を取得
// （ExtensionManager.discoverPlugins）し、検索・複数選択・詳細表示・スコープ選択・
// インストール・ホームページを開く、といった操作を提供する。
// テストの重点: 非同期の一覧取得やインストールが「途中で所有者（manager / cwd / isCurrent）が
// 替わった」「新しい再読み込みが始まった」「アンマウントされた」場合に、古い結果を
// 画面やコールバックへ反映しないこと（古いレスポンスによる上書き事故の防止）。
// 描画は test-utils/opentui-catalog.ts の疑似ランタイムで jsdom 上に行い、
// キー入力は mocks.state.keyboardHandlers に直接イベントを送って再現する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import {
  catalogKey,
  catalogDeferred as deferred,
} from '../../test-utils/opentui-catalog.js';
import type { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import type { DiscoveredPlugin } from '@qwen-code/qwen-code-core/extension/sourceRegistry.js';
import type { ExtensionsStatusMessage } from './dialogs-extensions.js';
import type { OpenTuiExtensionDiscoverTabProps } from './ExtensionDiscoverTab.js';

// 【補足】キーボード／貼り付けハンドラーの登録先、疑似端末サイズ、
// ブラウザでホームページを開く 'open' パッケージのモックを、vi.mock より先に用意する。
const mocks = vi.hoisted(() => {
  const state = {
    keyboardHandlers: [] as Array<(event: unknown) => void>,
    pasteHandlers: [] as Array<(event: unknown) => void>,
    width: 100,
    height: 70,
  };
  return { state, open: vi.fn() };
});

vi.mock('open', () => ({ default: mocks.open }));
vi.mock(
  '@opentui/core',
  async () =>
    (await import('../../test-utils/opentui-catalog.js')).catalogNativeCore,
);
vi.mock('@opentui/react', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogHooks(
    mocks.state.keyboardHandlers,
    mocks.state.pasteHandlers,
    () => ({ width: mocks.state.width, height: mocks.state.height }),
  ),
);
vi.mock('@opentui/react/jsx-runtime', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(false),
);
vi.mock('@opentui/react/jsx-dev-runtime', async () =>
  (await import('../../test-utils/opentui-catalog.js')).catalogRuntime(false),
);
vi.mock('./theme.js', () => ({ C: new Proxy({}, { get: () => '#ffffff' }) }));

import { OpenTuiExtensionDiscoverTab } from './ExtensionDiscoverTab.js';

// 【補足】テスト用の発見済み plugin データ。installSource は「マーケットプレイス:名前」で
// 一意に識別できる形にしている（同名 plugin が別マーケットにある場合の区別に使う）。
function plugin(overrides: Partial<DiscoveredPlugin> = {}): DiscoveredPlugin {
  return {
    name: 'alpha',
    marketplaceName: 'market-a',
    description: 'Alpha description',
    installSource: `/fixtures/${overrides.marketplaceName ?? 'market-a'}:${overrides.name ?? 'alpha'}`,
    installed: false,
    ...overrides,
  };
}
// 【補足】一覧の 1 行（"○ 名前 · マーケット"、インストール済みは "✓"）にマッチする正規表現を作る。
const row = (name: string, marketplace: string, installed = false) =>
  new RegExp(`^${installed ? '✓' : '○'} ${name} · ${marketplace}`);
// 【補足】指定の一覧を返す discoverPlugins を持つ最小の ExtensionManager モックを作る。
function managerFor(catalog: DiscoveredPlugin[]) {
  const discoverPlugins = vi.fn(
    async (_options: { refresh?: boolean; cwd?: string }) => catalog,
  );
  return {
    discoverPlugins,
    manager: { discoverPlugins } as unknown as ExtensionManager,
  };
}
// 【補足】既定 props でタブを描画する。update() で props を部分的に差し替えて再描画でき、
// props getter で最新の props（スパイ）を参照できる。
function renderTab(overrides: Partial<OpenTuiExtensionDiscoverTabProps> = {}) {
  const fallback = managerFor([plugin()]);
  let props: OpenTuiExtensionDiscoverTabProps = {
    manager: fallback.manager,
    cwd: '/captured/workspace',
    availableTerminalHeight: 60,
    isActive: true,
    isCurrent: vi.fn(() => true),
    reloadSignal: 0,
    marketplaceFilter: null,
    onLockChange: vi.fn(),
    onStatus: vi.fn(),
    onInstalled: vi.fn(),
    onFooter: vi.fn(),
    install: vi.fn(async () => ({
      type: 'success' as const,
      text: 'Committed alpha.',
    })),
    ...overrides,
  };
  const rendered = render(<OpenTuiExtensionDiscoverTab {...props} />);
  return {
    ...rendered,
    get props() {
      return props;
    },
    update: (next: Partial<OpenTuiExtensionDiscoverTabProps>) => {
      props = { ...props, ...next };
      rendered.rerender(<OpenTuiExtensionDiscoverTab {...props} />);
    },
  };
}
// 【補足】登録中の全キーボードハンドラーにキーイベントを送る（キー押下の再現）。
async function press(
  name: string,
  sequence = name,
  extra: Record<string, unknown> = {},
) {
  await act(async () => {
    for (const handler of [...mocks.state.keyboardHandlers])
      handler({ ...catalogKey(name, sequence), ...extra });
  });
}
// 【補足】外部から完了させられる Promise（deferred）を指定値で解決し、その反映まで待つ。
async function settle<T>(pending: ReturnType<typeof deferred<T>>, value: T) {
  await act(async () => {
    pending.resolve(value);
    await pending.promise;
  });
}
// 【補足】指定の行が画面に表示されるまで待つ（一覧取得は非同期のため）。
async function waitForRow(name: string, market: string, installed = false) {
  await waitFor(() =>
    expect(screen.getByText(row(name, market, installed))).toBeTruthy(),
  );
}

// 【補足】一覧で Enter を押して詳細画面（Extension details）を開く。
async function openDetail(name = 'alpha') {
  await waitForRow(name, 'market-a');
  await press('return');
  expect(screen.getByText('Extension details')).toBeTruthy();
  expect(screen.getByText(name)).toBeTruthy();
}

beforeEach(() => {
  mocks.state.keyboardHandlers.length = 0;
  mocks.state.pasteHandlers.length = 0;
  mocks.state.width = 100;
  mocks.state.height = 70;
  mocks.open.mockReset();
  mocks.open.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('OpenTuiExtensionDiscoverTab owned component wiring', () => {
  // 【補足】一覧取得中に manager / cwd / isCurrent 判定（所有者）が替わった場合、
  // 遅れて届いた古い取得結果（abandoned）を捨て、後継の結果だけを表示することを検証。
  it.each(['manager', 'cwd', 'predicate'] as const)(
    'discards an old discover result after %s replacement',
    async (replacement) => {
      const old = deferred<DiscoveredPlugin[]>();
      const a = managerFor([]);
      a.discoverPlugins.mockImplementationOnce(() => old.promise);
      const b = managerFor([
        plugin({ name: 'successor', description: 'Successor description' }),
      ]);
      let oldCurrent = true;
      const originalPredicate = () => oldCurrent;
      const tab = renderTab({
        manager: a.manager,
        isCurrent: originalPredicate,
      });
      expect(screen.getByText('Discovering extensions...')).toBeTruthy();
      if (replacement === 'manager') tab.update({ manager: b.manager });
      else {
        a.discoverPlugins.mockResolvedValue([plugin({ name: 'successor' })]);
        if (replacement === 'cwd')
          tab.update({ cwd: '/captured/other-workspace' });
        else {
          oldCurrent = false;
          tab.update({ isCurrent: () => true });
        }
      }
      await waitForRow('successor', 'market-a');
      await settle(old, [plugin({ name: 'abandoned' })]);
      expect(screen.queryByText(row('abandoned', 'market-a'))).toBeNull();
      expect(screen.getByText(row('successor', 'market-a'))).toBeTruthy();
      expect(tab.props.onInstalled).not.toHaveBeenCalled();
      if (replacement === 'cwd')
        expect(a.discoverPlugins).toHaveBeenLastCalledWith({
          refresh: false,
          cwd: '/captured/other-workspace',
        });
    },
  );

  // 【補足】同じ所有者で再読み込みが 2 回走ったら、最新の要求の結果だけを残す
  // （先に出した古い要求が後から返っても上書きしない）ことを検証。
  it('keeps the newest reload when two requests share the same current owner', async () => {
    const old = deferred<DiscoveredPlugin[]>();
    const service = managerFor([plugin({ name: 'newest' })]);
    service.discoverPlugins.mockImplementationOnce(() => old.promise);
    const tab = renderTab({ manager: service.manager });
    tab.update({ reloadSignal: 1 });
    await waitForRow('newest', 'market-a');
    await settle(old, [plugin({ name: 'superseded' })]);
    expect(screen.queryByText(row('superseded', 'market-a'))).toBeNull();
    expect(screen.getByText(row('newest', 'market-a'))).toBeTruthy();
    expect(service.discoverPlugins.mock.calls).toEqual([
      [{ refresh: false, cwd: '/captured/workspace' }],
      [{ refresh: false, cwd: '/captured/workspace' }],
    ]);
    expect(tab.props.onInstalled).not.toHaveBeenCalled();
  });

  // 【補足】インストール待ちの間に所有者が差し替わったら、古いインストールの結果
  // （警告など）を新しい所有者の画面やコールバックへ出さないことを検証。ロックも解除される。
  it('does not publish a held install into a same-manager same-cwd replacement owner', async () => {
    const held = deferred<ExtensionsStatusMessage>();
    const service = managerFor([plugin()]);
    const install = vi.fn(() => held.promise);
    let current = true;
    const tab = renderTab({
      manager: service.manager,
      install,
      isCurrent: () => current,
    });
    await openDetail();
    await press('return');
    expect(screen.getByText('Installing...')).toBeTruthy();
    current = false;
    service.discoverPlugins.mockResolvedValue([plugin({ name: 'successor' })]);
    tab.update({ isCurrent: () => true, install: vi.fn() });
    await waitForRow('successor', 'market-a');
    vi.mocked(tab.props.onStatus).mockClear();
    await settle(held, {
      type: 'warning',
      text: 'OLD_OWNER_COMMITTED_WARNING',
    });
    expect(tab.props.onStatus).not.toHaveBeenCalled();
    expect(tab.props.onInstalled).not.toHaveBeenCalled();
    expect(screen.queryByText('OLD_OWNER_COMMITTED_WARNING')).toBeNull();
    expect(screen.getByText(row('successor', 'market-a'))).toBeTruthy();
    expect(screen.queryByText('Installing...')).toBeNull();
    expect(tab.props.onLockChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】isActive=false（別の問い合わせ画面が入力を持っている間）はキー購読を外すが、
  // 検索語や詳細画面の状態はマウントしたまま保持し、再アクティブ化後に元に戻れることを検証。
  it('keeps query and detail mounted while a permission body owns input', async () => {
    const service = managerFor([
      plugin({ name: 'jk-tool' }),
      plugin({ name: 'other' }),
    ]);
    const tab = renderTab({ manager: service.manager });
    await waitForRow('other', 'market-a');
    await press('j', 'j');
    await press('k', 'k');
    expect(screen.getByText(row('jk-tool', 'market-a'))).toBeTruthy();
    expect(screen.queryByText(row('other', 'market-a'))).toBeNull();
    await press('return');
    expect(screen.getByText('jk-tool')).toBeTruthy();
    tab.update({ isActive: false });
    expect(mocks.state.keyboardHandlers).toHaveLength(0);
    await press('escape');
    await press('return');
    await press('x', 'x');
    expect(tab.props.install).not.toHaveBeenCalled();
    expect(screen.getByText('Extension details')).toBeTruthy();
    tab.update({ isActive: true });
    await press('escape');
    expect(screen.getByText(row('jk-tool', 'market-a'))).toBeTruthy();
    expect(screen.queryByText(row('other', 'market-a'))).toBeNull();
    expect(mocks.state.keyboardHandlers).toHaveLength(1);
    expect(service.discoverPlugins).toHaveBeenCalledTimes(1);
  });

  // 【補足】検索欄では j/k を移動キーではなく文字として扱い、貼り付け（preventDefault で
  // 既定処理を止める）・Backspace による編集が検索結果に反映されることを検証。
  it('treats j/k as search characters and edits a pasted query through the native field', async () => {
    const service = managerFor([plugin(), plugin({ name: 'jk-tool' })]);
    renderTab({ manager: service.manager });
    await waitForRow('alpha', 'market-a');
    const prevented = vi.fn();
    await act(async () => {
      for (const handler of mocks.state.pasteHandlers)
        handler({
          bytes: new TextEncoder().encode('j'),
          preventDefault: prevented,
        });
    });
    await press('k', 'k');
    expect(prevented).toHaveBeenCalledOnce();
    expect(screen.queryByText(row('alpha', 'market-a'))).toBeNull();
    await press('up');
    await press('down');
    await press('return');
    expect(screen.getByText('jk-tool')).toBeTruthy();
    await press('escape');
    await press('backspace', '\x7f');
    await press('backspace', '\x7f');
    expect(screen.getByText(row('alpha', 'market-a'))).toBeTruthy();
    expect(screen.getByText(row('jk-tool', 'market-a'))).toBeTruthy();
    expect(service.discoverPlugins).toHaveBeenCalledTimes(1);
  });

  // 【補足】フィルタ（マーケット絞り込み）を切り替えても選択（space）が保たれ、
  // 同名 plugin もマーケットごとの正確な識別子でインストールされることを検証。
  // 3 件まとめて project スコープで入れ、1 件失敗したら集計メッセージを出し、
  // その失敗分は詳細画面から再試行できる（2 回目で成功）ところまで確認する。
  it('keeps selections across filters and installs only their exact marketplace identities in project scope', async () => {
    const catalog = [
      plugin({ name: 'shared', installSource: '/fixtures/market-a:shared' }),
      plugin({
        name: 'shared',
        marketplaceName: 'market-b',
        installSource: '/fixtures/market-b:shared',
      }),
      plugin({
        name: 'broken',
        marketplaceName: 'market-c',
        installSource: '/fixtures/market-c:broken',
      }),
    ];
    const service = managerFor(catalog);
    let brokenAttempts = 0;
    const install = vi.fn(
      async (
        source: string,
        scope: 'user' | 'project',
      ): Promise<ExtensionsStatusMessage> => {
        expect(scope).toBe('project');
        const target = catalog.find((entry) => entry.installSource === source)!;
        if (target.name === 'broken' && ++brokenAttempts === 1)
          return { type: 'error', text: 'BROKEN_DOWNLOAD' };
        target.installed = true;
        return source.includes('market-a')
          ? { type: 'warning', text: 'COMMITTED_RELOAD_WARNING' }
          : { type: 'success', text: 'COMMITTED_B' };
      },
    );
    const tab = renderTab({
      manager: service.manager,
      install,
      marketplaceFilter: 'market-a',
    });
    await waitForRow('shared', 'market-a');
    await press('space', ' ');
    tab.update({ marketplaceFilter: 'market-b' });
    await press('space', ' ');
    tab.update({ marketplaceFilter: null });
    await press('down');
    await press('down');
    await press('space', ' ');
    await press('return');
    expect(
      screen.getByText('Install 3 extension(s) to which scope?'),
    ).toBeTruthy();
    await press('down');
    await press('return');
    await waitForRow('shared', 'market-a', true);
    expect(install.mock.calls).toEqual([
      ['/fixtures/market-a:shared', 'project'],
      ['/fixtures/market-b:shared', 'project'],
      ['/fixtures/market-c:broken', 'project'],
    ]);
    expect(screen.getByText(row('shared', 'market-b', true))).toBeTruthy();
    expect(screen.getByText(row('broken', 'market-c'))).toBeTruthy();
    expect(screen.queryByText(/^● /)).toBeNull();
    expect(screen.queryByText('Extension details')).toBeNull();
    expect(tab.props.onStatus).toHaveBeenLastCalledWith({
      type: 'error',
      text: 'Installed 2, failed 1: shared: COMMITTED_RELOAD_WARNING; broken: BROKEN_DOWNLOAD',
    });
    expect(service.discoverPlugins).toHaveBeenLastCalledWith({
      refresh: false,
      cwd: '/captured/workspace',
    });
    await press('return');
    expect(screen.getByText('broken')).toBeTruthy();
    expect(install).toHaveBeenCalledTimes(3);
    await press('down');
    await press('return');
    await waitForRow('broken', 'market-c', true);
    expect(install).toHaveBeenCalledTimes(4);
    expect(install).toHaveBeenLastCalledWith(
      '/fixtures/market-c:broken',
      'project',
    );
    expect(tab.props.onStatus).toHaveBeenLastCalledWith({
      type: 'success',
      text: 'Installed 1 extension(s).',
    });
  });

  // 【補足】インストールはコミット済みで、その後のカタログ再読み込みだけ失敗した場合でも、
  // 警告を残してインストール済み表示にし、再インストールの選択肢を出さないことを検証。
  it('retains a committed warning and installed UI when the final catalog reload fails', async () => {
    const service = managerFor([plugin()]);
    service.discoverPlugins
      .mockResolvedValueOnce([plugin()])
      .mockRejectedValueOnce(new Error('CATALOG_RELOAD_FAILED'));
    const install = vi.fn(
      async (): Promise<ExtensionsStatusMessage> => ({
        type: 'warning',
        text: 'COMMITTED_ARTIFACT',
      }),
    );
    const tab = renderTab({ manager: service.manager, install });
    await openDetail();
    await press('return');
    await waitForRow('alpha', 'market-a', true);
    expect(tab.props.onStatus).toHaveBeenLastCalledWith({
      type: 'warning',
      text: 'Installed 1 extension(s) with warnings: alpha: COMMITTED_ARTIFACT CATALOG_RELOAD_FAILED',
    });
    expect(tab.props.onInstalled).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledWith('/fixtures/market-a:alpha', 'user');
    await press('return');
    expect(screen.queryByText('Install for you (user scope)')).toBeNull();
    expect(
      screen.queryByText('Install for the current workspace (project scope)'),
    ).toBeNull();
    expect(screen.getByText('Back to extension list')).toBeTruthy();
    expect(install).toHaveBeenCalledOnce();
  });

  // 【補足】インストールに失敗した詳細画面は元の plugin のまま残り、Enter を押して
  // 明示的に再試行したときだけ同じ plugin を再インストールすることを検証。
  it('keeps a failed detail on its original identity and requires an explicit retry', async () => {
    const service = managerFor([
      plugin(),
      plugin({ name: 'beta', installSource: '/fixtures/market-a:beta' }),
    ]);
    const install = vi.fn(
      async (): Promise<ExtensionsStatusMessage> => ({
        type: 'error',
        text: 'ALPHA_FAILED',
      }),
    );
    const tab = renderTab({ manager: service.manager, install });
    await openDetail();
    await press('return');
    await waitFor(() =>
      expect(tab.props.onStatus).toHaveBeenLastCalledWith({
        type: 'error',
        text: 'Installed 0, failed 1: alpha: ALPHA_FAILED',
      }),
    );
    expect(screen.getByText('Extension details')).toBeTruthy();
    expect(screen.getByText('alpha')).toBeTruthy();
    expect(screen.queryByText('beta')).toBeNull();
    expect(install).toHaveBeenCalledOnce();
    await press('return');
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    expect(install.mock.calls).toEqual([
      ['/fixtures/market-a:alpha', 'user'],
      ['/fixtures/market-a:alpha', 'user'],
    ]);
  });

  // 【補足】スコープ選択を Escape でキャンセルしたらインストールせず、選択（●）とロック解除が戻ることを検証。
  it('does not install after Escape cancels the scope picker', async () => {
    const tab = renderTab();
    await waitForRow('alpha', 'market-a');
    await press('space', ' ');
    await press('return');
    expect(screen.getByText('Project (Workspace)')).toBeTruthy();
    await press('escape');
    expect(screen.queryByText('Project (Workspace)')).toBeNull();
    expect(screen.getByText(/^● alpha · market-a/)).toBeTruthy();
    expect(tab.props.install).not.toHaveBeenCalled();
    expect(tab.props.onLockChange).toHaveBeenLastCalledWith(false);
  });

  // 【補足】最初の取得失敗をエラー表示し、Ctrl+R（強制再取得 refresh:true）を連打しても
  // 取得中は 1 回にまとめられ（重複排除）、成功後は一覧と成功メッセージが出ることを検証。
  it('deduplicates Ctrl+R while refreshing and recovers from a genuine discovery error', async () => {
    const pending = deferred<DiscoveredPlugin[]>();
    const service = managerFor([plugin()]);
    service.discoverPlugins
      .mockRejectedValueOnce(new Error('INITIAL_CATALOG_FAILED'))
      .mockImplementationOnce(() => pending.promise);
    const tab = renderTab({ manager: service.manager });
    await waitFor(() =>
      expect(tab.props.onStatus).toHaveBeenLastCalledWith({
        type: 'error',
        text: 'INITIAL_CATALOG_FAILED',
      }),
    );
    expect(screen.getByText('No extensions discovered.')).toBeTruthy();
    await press('r', '\x12', { ctrl: true });
    await press('r', '\x12', { ctrl: true });
    expect(screen.getByText('Discovering extensions...')).toBeTruthy();
    expect(service.discoverPlugins.mock.calls).toEqual([
      [{ refresh: false, cwd: '/captured/workspace' }],
      [{ refresh: true, cwd: '/captured/workspace' }],
    ]);
    await settle(pending, [plugin({ name: 'fresh' })]);
    expect(screen.getByText(row('fresh', 'market-a'))).toBeTruthy();
    expect(tab.props.onStatus).toHaveBeenLastCalledWith({
      type: 'success',
      text: 'Refreshed 1 extension(s).',
    });
  });

  // 【補足】file:// や javascript: など安全でない／URL でないホームページは、
  // テストモード分岐（実際にブラウザを開かない処理）より前の段階で拒否されることを検証（セキュリティ）。
  // vi.stubEnv は環境変数を一時的に差し替える。
  it.each(['file:///private/secret', 'javascript:alert(1)', 'not-a-url'])(
    'rejects unsafe homepage %s before the test-mode branch',
    async (homepage) => {
      vi.stubEnv('NODE_ENV', 'test');
      const service = managerFor([plugin({ installed: true, homepage })]);
      const tab = renderTab({ manager: service.manager });
      await waitForRow('alpha', 'market-a', true);
      await press('return');
      await press('return');
      expect(mocks.open).not.toHaveBeenCalled();
      expect(tab.props.onStatus).toHaveBeenLastCalledWith({
        type: 'error',
        text: `Failed to open ${homepage}`,
      });
    },
  );

  // 【補足】許可された https のホームページは実際の open() で開かれ、詳細画面は残ることを検証。
  it('opens an allowed HTTPS homepage through the actual action while retaining detail', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const service = managerFor([
      plugin({ installed: true, homepage: 'https://example.test/plugin' }),
    ]);
    const tab = renderTab({ manager: service.manager });
    await waitForRow('alpha', 'market-a', true);
    await press('return');
    await press('return');
    expect(mocks.open).toHaveBeenCalledExactlyOnceWith(
      'https://example.test/plugin',
    );
    expect(screen.getByText('Extension details')).toBeTruthy();
    expect(tab.props.install).not.toHaveBeenCalled();
  });

  // 【補足】表示領域が狭く行が描画されていない間は、見えていない行を Enter/space で確定させない。
  // 高さを広げて行が表示されれば操作できることを検証。
  it('does not commit an unpainted row when the available region has no list capacity', async () => {
    const service = managerFor([plugin()]);
    const tab = renderTab({
      manager: service.manager,
      availableTerminalHeight: 8,
    });
    await waitFor(() =>
      expect(screen.queryByText('Discovering extensions...')).toBeNull(),
    );
    expect(screen.queryByText(row('alpha', 'market-a'))).toBeNull();
    await press('return');
    await press('space', ' ');
    expect(screen.queryByText('Extension details')).toBeNull();
    expect(tab.props.install).not.toHaveBeenCalled();
    tab.update({ availableTerminalHeight: 60 });
    expect(screen.getByText(row('alpha', 'market-a'))).toBeTruthy();
    await press('return');
    expect(screen.getByText('alpha')).toBeTruthy();
    expect(service.discoverPlugins).toHaveBeenCalledOnce();
  });

  // 【補足】一覧取得中にアンマウントしたら、後で取得が失敗してもコールバックを呼ばず、
  // キー／貼り付けハンドラーも全て解除されていることを検証（アンマウント後の状態更新を防ぐ）。
  it('unmounts a pending catalog without publishing callbacks from its later failure', async () => {
    const pending = deferred<DiscoveredPlugin[]>();
    const service = managerFor([]);
    service.discoverPlugins.mockImplementationOnce(() => pending.promise);
    const tab = renderTab({ manager: service.manager });
    tab.unmount();
    vi.mocked(tab.props.onStatus).mockClear();
    await act(async () => {
      pending.reject(new Error('OLD_UNMOUNTED_FETCH'));
      await pending.promise.catch(() => {});
    });
    expect(tab.props.onStatus).not.toHaveBeenCalled();
    expect(tab.props.onInstalled).not.toHaveBeenCalled();
    expect(mocks.state.keyboardHandlers).toEqual([]);
    expect(mocks.state.pasteHandlers).toEqual([]);
  });
});
