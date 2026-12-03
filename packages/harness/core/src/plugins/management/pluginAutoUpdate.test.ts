/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginAutoUpdate.ts（プラグイン自動更新スケジューラー）のテスト。
// スケジューラーは対話セッションごとに 1 回だけ、0〜10 分のランダムな遅延（ジッター jitter）の後に
// 1. 自動更新が有効なマーケットプレイスを再取得（refresh）し、
// 2. インストール台帳から更新候補を選び、
// 3. 各候補を updatePluginOp で更新する。
// 依存モジュールはすべてモックし、vi.useFakeTimers() で時間を進めて（advanceTimersByTimeAsync）
// 「いつ・何回・どの順で」呼ばれるかを検証する。実時間を待たずに 10 分後の挙動を試せる。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InstalledPluginsState } from './installedPluginsManager.js';

// 【補足】vi.mock のファクトリから参照するモック関数は vi.hoisted で作る（vi.mock は import より先に実行されるため）。
const loadInstalledPluginsFresh = vi.hoisted(() => vi.fn());
const updatePluginOp = vi.hoisted(() => vi.fn());
const getPluginById = vi.hoisted(() => vi.fn());
const loadKnownMarketplacesConfig = vi.hoisted(() => vi.fn());
const refreshMarketplace = vi.hoisted(() => vi.fn());

vi.mock('./installedPluginsManager.js', () => ({
  loadInstalledPluginsFresh,
}));
vi.mock('./pluginOperations.js', () => ({ updatePluginOp }));
vi.mock('./marketplaceManager.js', () => ({
  getPluginById,
  loadKnownMarketplacesConfig,
  refreshMarketplace,
}));
vi.mock('../pluginLoader.js', () => ({ loadPluginFromDirectory: vi.fn() }));
vi.mock('../pluginPolicy.js', () => ({
  getEffectiveBlockedMarketplaces: vi.fn().mockReturnValue([]),
}));

// 【補足】モック登録後に対象モジュールを動的 import する（トップレベル await。ESM ならではの書き方）。
const { startAutoUpdateScheduler, stopAutoUpdateScheduler } = await import(
  './pluginAutoUpdate.js'
);

// 【補足】インストール台帳（loadInstalledPluginsFresh の戻り値）を差し替えるヘルパー。
function seedState(plugins: InstalledPluginsState['plugins']): void {
  loadInstalledPluginsFresh.mockReturnValue({ version: 2, plugins });
}

// 【補足】登録済みマーケットプレイス一覧を差し替えるヘルパー。既定は自動更新が有効な 'mp' 1 件。
function seedMarketplaces(
  marketplaces: Record<string, { autoUpdate?: boolean }> = {
    mp: { autoUpdate: true },
  },
): void {
  loadKnownMarketplacesConfig.mockReturnValue(marketplaces);
}

const userEntry = {
  scope: 'user' as const,
  installPath: '/cache/p/1.0.0',
  version: '1.0.0',
};

// 【補足】共通の前準備:
// - 偽タイマーを有効化し、Math.random を 0.5 固定にしてジッター（遅延）を 5 分に決め打ちする。
// - マーケットプレイスの refresh は成功、カタログ上の最新版は 2.0.0、更新処理も成功する設定にする。
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  seedMarketplaces();
  refreshMarketplace.mockResolvedValue({ name: 'mp', plugins: [] });
  getPluginById.mockResolvedValue({
    entry: { name: 'p', source: 'p', version: '2.0.0' },
    marketplaceName: 'mp',
    marketplaceInstallLocation: '/marketplaces/mp',
  });
  updatePluginOp.mockResolvedValue({ ok: true, version: '2.0.0' });
});

// 【補足】スケジューラーはモジュール内に状態（タイマー・実行済みフラグ）を持つため、毎回停止してリセットする。
afterEach(() => {
  stopAutoUpdateScheduler();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 【補足】スケジューリング（いつ・何回実行するか）に関するテスト群。
describe('pluginAutoUpdate scheduler', () => {
  // 【補足】manager（PluginManager 相当）を渡した場合は、候補の選定（collectAutoUpdateCandidates）と
  // 更新の実行（checkAndUpdatePlugin）をその manager に委ね、既定の処理（台帳読み込み・updatePluginOp）は使わない。
  // invocationCallOrder（モック全体での呼び出し通し番号）で「refresh が候補選定より先」であることも確認する。
  // 結果は onUpdateResult コールバックで通知される。ホスト製品が独自の管理ロジックを差し込むための拡張点。
  it('uses the supplied manager for selection and execution after refreshing marketplaces', async () => {
    const candidate = { pluginId: 'owned-by-product@mp', entry: userEntry };
    const manager = {
      collectAutoUpdateCandidates: vi.fn(() => [candidate]),
      checkAndUpdatePlugin: vi.fn(async () => ({
        pluginId: candidate.pluginId,
        scope: userEntry.scope,
        updated: true,
      })),
    };
    const onUpdateResult = vi.fn();
    startAutoUpdateScheduler({ enabled: true, manager, onUpdateResult });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(refreshMarketplace.mock.invocationCallOrder[0]).toBeLessThan(
      manager.collectAutoUpdateCandidates.mock.invocationCallOrder[0],
    );
    expect(manager.checkAndUpdatePlugin).toHaveBeenCalledWith(candidate);
    expect(onUpdateResult).toHaveBeenCalledWith([
      expect.objectContaining({ pluginId: candidate.pluginId, updated: true }),
    ]);
    expect(loadInstalledPluginsFresh).not.toHaveBeenCalled();
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】定期実行はしない（1 セッション 1 回）。8 時間進めても 2 回目は起きない。
  // 理由はソース冒頭のとおり、多数のプロセスが繰り返し確認すると再インストールが雪だるま式に増えるため。
  it('runs once per session, with no repeating timer', async () => {
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledTimes(1);

    // A periodic scheduler would fire again over the next several hours.
    // 定期実行のスケジューラーなら、この先数時間のうちに再び発火するはず。
    await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledTimes(1);
  });

  // 【補足】遅延は [0, 10 分) の範囲。Math.random = 0.99 なら約 9.9 分後なので、9 分時点では未実行、
  // 10 分時点では実行済みになる。多数のクライアントが同時刻にマーケットプレイスへ殺到しないための分散。
  it('delays the check by a jitter within [0, 10min)', async () => {
    seedState({ 'p@mp': [userEntry] });
    vi.spyOn(Math, 'random').mockReturnValue(0.99);

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledTimes(1);
  });

  // 【補足】インストール済みプラグインが無ければ、カタログ参照（getPluginById）も更新も行わない。
  it('updates nothing when there is no candidate', async () => {
    seedState({});

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();
    expect(getPluginById).not.toHaveBeenCalled();
  });

  // 【補足】遅延中に stop すれば、予定されていた確認は実行されない（セッション終了時のキャンセル）。
  it('skips the check entirely once stopped', async () => {
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });
    stopAutoUpdateScheduler();

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】1 回目の実行後に start を再度呼んでも 2 回目は予約されない。
  it('will not schedule a second check after the first one ran', async () => {
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledTimes(1);

    // The timer cleared itself; that must not look like "never scheduled".
    // タイマーは実行後に自分で消えるが、それを「一度も予約されていない」と誤認してはならない。
    // 【補足】タイマー変数が空かどうかだけで判定すると、ここで 2 回目が予約されてしまう。
    startAutoUpdateScheduler({ enabled: true });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledTimes(1);
  });

  // 【補足】台帳が読めない（loadInstalledPluginsFresh が null）ときは候補なしとして扱い、例外にしない。
  it('treats an unreadable state file as having no candidates', async () => {
    loadInstalledPluginsFresh.mockReturnValue(null);

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】設定で自動更新が無効（enabled: false）なら、台帳の読み込みすら行わない。
  it('does nothing when disabled by settings', async () => {
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: false });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(loadInstalledPluginsFresh).not.toHaveBeenCalled();
    expect(updatePluginOp).not.toHaveBeenCalled();
  });
});

// 【補足】どのプラグイン・どのインストール記録を更新対象にするか（候補選定）のテスト群。
describe('pluginAutoUpdate candidate selection', () => {
  // 【補足】最新版の判定は最新のカタログで行う必要があるため、refresh が getPluginById より先に呼ばれること。
  it('refreshes an auto-update marketplace before checking plugin versions', async () => {
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(refreshMarketplace).toHaveBeenCalledWith('mp');
    expect(refreshMarketplace.mock.invocationCallOrder[0]).toBeLessThan(
      getPluginById.mock.invocationCallOrder[0],
    );
  });

  // 【補足】マーケットプレイス単位で autoUpdate: false なら、refresh もそのプラグインの更新もしない。
  it('skips both refresh and plugin updates when marketplace auto-update is disabled', async () => {
    seedMarketplaces({ mp: { autoUpdate: false } });
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(refreshMarketplace).not.toHaveBeenCalled();
    expect(getPluginById).not.toHaveBeenCalled();
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】autoUpdate フラグを持たない古い登録情報は「有効」として扱う（後方互換のための既定値）。
  it('defaults an older marketplace without an auto-update flag to enabled', async () => {
    seedMarketplaces({ mp: {} });
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(refreshMarketplace).toHaveBeenCalledWith('mp');
    expect(updatePluginOp).toHaveBeenCalledTimes(1);
  });

  // 【補足】7 個のマーケットプレイスを refresh するとき、同時実行数は最大 3 に制限されること。
  // モック内で実行中の数（activeRefreshes）を数え、その最大値を記録して検証する。
  // ネットワークや git プロセスを一度に大量に起動しないための並行数制御。
  it('refreshes at most three marketplaces concurrently', async () => {
    seedMarketplaces(
      Object.fromEntries(
        Array.from({ length: 7 }, (_, index) => [
          `mp-${index}`,
          { autoUpdate: true },
        ]),
      ),
    );
    seedState({});
    let activeRefreshes = 0;
    let maxActiveRefreshes = 0;
    refreshMarketplace.mockImplementation(async () => {
      activeRefreshes++;
      maxActiveRefreshes = Math.max(maxActiveRefreshes, activeRefreshes);
      await new Promise((resolve) => setTimeout(resolve, 100));
      activeRefreshes--;
      return { name: 'mp', plugins: [] };
    });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(refreshMarketplace).toHaveBeenCalledTimes(7);
    expect(maxActiveRefreshes).toBe(3);
  });

  // 【補足】refresh が失敗（オフラインなど）したマーケットプレイスのプラグインは、古いカタログで判断せず更新しない。
  it('does not update plugins from a marketplace whose refresh failed', async () => {
    seedState({ 'p@mp': [userEntry] });
    refreshMarketplace.mockRejectedValue(new Error('offline'));

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(getPluginById).not.toHaveBeenCalled();
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】同じプラグインが user と project の両スコープに入っていれば、それぞれ更新する
  // （project スコープは projectPath も渡す）。
  it('updates every non-managed installation scope', async () => {
    seedState({
      'p@mp': [
        userEntry,
        {
          scope: 'project',
          projectPath: '/workspace/project-a',
          installPath: '/cache/p/project',
          version: '1.0.0',
        },
      ],
    });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledTimes(2);
    expect(updatePluginOp).toHaveBeenCalledWith('p@mp', 'user', {
      projectPath: undefined,
    });
    expect(updatePluginOp).toHaveBeenCalledWith('p@mp', 'project', {
      projectPath: '/workspace/project-a',
    });
  });

  // 【補足】企業管理（managed スコープ）のプラグインは管理者が配布・更新するため、自動更新の対象外。
  it('skips enterprise-managed entries', async () => {
    seedState({
      'ent@qoder-enterprise-acme': [
        {
          scope: 'managed',
          installPath: '/cache/ent/1.0.0',
          version: '1.0.0',
          orgId: 'acme',
        },
      ],
    });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】ただし同じプラグインに managed と user の記録が両方ある場合、user 側は更新対象になる。
  it('still updates a user entry that shadows a managed one', async () => {
    seedState({
      'p@mp': [
        { scope: 'managed', installPath: '/cache/p/managed', version: '0.9.0' },
        userEntry,
      ],
    });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).toHaveBeenCalledWith(
      'p@mp',
      'user',
      expect.anything(),
    );
  });

  // 【補足】マーケットプレイス名が 'local'（ローカルディレクトリから直接入れたプラグイン）は更新元がないので対象外。
  it('skips local-only plugins', async () => {
    seedState({ 'p@local': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();
  });

  // 【補足】台帳は start 時ではなく実行時に読み直す（キャッシュを使わない loadInstalledPluginsFresh）。
  // 遅延中に別プロセスがアンインストールしたプラグインを、自動更新で復活させないため。
  it('reads state fresh so a concurrent uninstall is honoured', async () => {
    seedState({ 'p@mp': [userEntry] });

    startAutoUpdateScheduler({ enabled: true });

    // Another process uninstalls it while the jitter delay is pending.
    // ジッターによる遅延の待機中に、別プロセスがそのプラグインをアンインストールする。
    seedState({});

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(updatePluginOp).not.toHaveBeenCalled();
  });
});
