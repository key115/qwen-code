/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginDependencies.ts（プラグイン間の依存関係ユーティリティ）のテスト。
// プラグインの manifest.dependencies には他プラグインを "name" または "name@marketplace" で書ける。
// "name" だけ（bare 名）の場合は、依存元プラグインと同じマーケットプレイスのものとして解決される。
// 検証対象: 依存の充足判定、依存順（トポロジカルソート）と循環検出、満たされない依存による
// 連鎖的な降格（demote）、逆依存（自分に依存しているプラグイン）の検索。
// 純粋なロジックのテストなので、インストール判定（isPluginInstalled）だけをモックし、既定で true にしている。
import { describe, it, expect, vi } from 'vitest';
import {
  checkDependencies,
  resolveDependencyOrder,
  verifyAndDemoteDependencies,
  findDependents,
  findEnabledDependents,
} from './pluginDependencies.js';
import type { LoadedPlugin } from '../types.js';
import { isPluginInstalled } from './installedPluginsManager.js';

vi.mock('./installedPluginsManager.js', () => ({
  isPluginInstalled: vi.fn().mockReturnValue(true),
}));

// 【補足】import したモック関数を vi.fn() の型として扱い、テストごとに戻り値を変えられるようにする。
const mockedIsInstalled = isPluginInstalled as ReturnType<typeof vi.fn>;

// 【補足】テスト用の LoadedPlugin を作るヘルパー。source はマーケットプレイス名として扱われ、
// プラグイン ID は "name@source" になる。dependencies を渡したときだけ manifest に追加する。
function makePlugin(
  name: string,
  source: string,
  dependencies?: string[],
): LoadedPlugin {
  return {
    name,
    source,
    path: `/fake/path/${name}`,
    enabled: true,
    manifest: {
      name,
      version: '1.0.0',
      ...(dependencies ? { dependencies } : {}),
    },
  } as unknown as LoadedPlugin;
}

describe('pluginDependencies', () => {
  // 【補足】checkDependencies(plugin, 有効なプラグイン ID の集合): 依存がすべて有効かを判定する。
  describe('checkDependencies', () => {
    it('returns satisfied when plugin has no dependencies', () => {
      const plugin = makePlugin('my-plugin', 'marketplace-a');
      const result = checkDependencies(plugin, new Set());
      expect(result.satisfied).toBe(true);
      expect(result.unsatisfied).toHaveLength(0);
    });

    it('returns satisfied when all dependencies are enabled', () => {
      const plugin = makePlugin('my-plugin', 'marketplace-a', [
        'dep-a',
        'dep-b@marketplace-a',
      ]);
      const enabled = new Set([
        'dep-a@marketplace-a',
        'dep-b@marketplace-a',
        'dep-a',
        'dep-b',
      ]);
      const result = checkDependencies(plugin, enabled);
      expect(result.satisfied).toBe(true);
      expect(result.resolved).toContain('dep-a@marketplace-a');
      expect(result.resolved).toContain('dep-b@marketplace-a');
    });

    // 【補足】依存が有効集合になく、インストールもされていなければ reason: 'not-installed' で不充足。
    // テスト内で isPluginInstalled を false にし、最後に true へ戻して他テストへの影響を防いでいる。
    it('returns unsatisfied for missing dependencies', () => {
      mockedIsInstalled.mockReturnValue(false);
      const plugin = makePlugin('my-plugin', 'marketplace-a', ['missing-dep']);
      const enabled = new Set(['other-plugin@marketplace-a']);
      const result = checkDependencies(plugin, enabled);
      expect(result.satisfied).toBe(false);
      expect(result.unsatisfied).toHaveLength(1);
      expect(result.unsatisfied[0].ref).toBe('missing-dep');
      expect(result.unsatisfied[0].reason).toBe('not-installed');
      mockedIsInstalled.mockReturnValue(true);
    });

    it('resolves bare dependency names against plugin source marketplace', () => {
      const plugin = makePlugin('my-plugin', 'my-market', ['bare-dep']);
      // bare-dep should resolve to bare-dep@my-market
      // bare-dep は bare-dep@my-market（依存元と同じマーケットプレイス）に解決されるはず。
      const enabled = new Set(['bare-dep@my-market', 'bare-dep']);
      const result = checkDependencies(plugin, enabled);
      expect(result.satisfied).toBe(true);
      expect(result.resolved).toContain('bare-dep@my-market');
    });
  });

  // 【補足】resolveDependencyOrder(): 有効化するときに依存先から順に処理できるよう、依存順の並びを返す。
  // 戻り値は { order } か { cycle } のユニオン型で、`'order' in result` で種類を判別する（型ガード）。
  describe('resolveDependencyOrder', () => {
    // 【補足】a → b → c の依存チェーンなら、c, b, a の順（依存先が先）に並ぶ。
    it('returns topological order for a dependency chain', () => {
      const plugins = [
        makePlugin('a', 'mp', ['b']),
        makePlugin('b', 'mp', ['c']),
        makePlugin('c', 'mp'),
      ];
      const result = resolveDependencyOrder('a@mp', plugins);
      expect('order' in result).toBe(true);
      if ('order' in result) {
        // c should come before b, b before a
        // c は b より前、b は a より前に来るべき。
        const idxC = result.order.indexOf('c@mp');
        const idxB = result.order.indexOf('b@mp');
        const idxA = result.order.indexOf('a@mp');
        expect(idxC).toBeLessThan(idxB);
        expect(idxB).toBeLessThan(idxA);
      }
    });

    // 【補足】a ⇄ b の循環依存は順序が決められないので cycle として報告される（無限ループ防止）。
    it('detects cycles', () => {
      const plugins = [
        makePlugin('a', 'mp', ['b']),
        makePlugin('b', 'mp', ['a']),
      ];
      const result = resolveDependencyOrder('a@mp', plugins);
      expect('cycle' in result).toBe(true);
    });
  });

  // 【補足】verifyAndDemoteDependencies(): 読み込んだ全プラグインを見て、依存が満たされないものを
  // 「降格（demoted＝実質無効扱い）」にし、エラー一覧を返す。プラグイン読み込み時に呼ばれる。
  describe('verifyAndDemoteDependencies', () => {
    // 【補足】provider が無効 → それに依存する consumer が降格 → さらに consumer に依存する downstream も降格、
    // という連鎖（カスケード）を検証。reason は依存先が存在するが無効なので 'not-enabled'。
    it('demotes plugins with disabled dependencies and cascades to dependents', () => {
      const provider = makePlugin('provider', 'mp');
      provider.enabled = false;
      const consumer = makePlugin('consumer', 'mp', ['provider']);
      const downstream = makePlugin('downstream', 'mp', ['consumer']);

      const result = verifyAndDemoteDependencies([
        provider,
        consumer,
        downstream,
      ]);

      expect(result.demoted).toEqual(
        new Set(['consumer@mp', 'downstream@mp']),
      );
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'dependency-unsatisfied',
            plugin: 'consumer',
            dependency: 'provider@mp',
            reason: 'not-enabled',
          }),
          expect.objectContaining({
            type: 'dependency-unsatisfied',
            plugin: 'downstream',
            dependency: 'consumer@mp',
            reason: 'not-enabled',
          }),
        ]),
      );
    });

    // 【補足】依存先がそもそも読み込まれていなければ reason は 'not-found'。
    it('reports not-found when a dependency is not loaded at all', () => {
      const consumer = makePlugin('consumer', 'mp', ['missing']);

      const result = verifyAndDemoteDependencies([consumer]);

      expect(result.demoted).toEqual(new Set(['consumer@mp']));
      expect(result.errors[0]).toMatchObject({
        type: 'dependency-unsatisfied',
        plugin: 'consumer',
        dependency: 'missing@mp',
        reason: 'not-found',
      });
    });

    // 【補足】bare 名の依存 'provider' は同じマーケットプレイス（mp-a）のものに限る。別マーケットプレイス（mp-b）の
    // 同名プラグインでは満たされない。名前が同じだけの無関係なプラグインを誤って依存先とみなさないため。
    it('does not satisfy marketplace bare dependencies by same-name plugins from other marketplaces', () => {
      const consumer = makePlugin('consumer', 'mp-a', ['provider']);
      const provider = makePlugin('provider', 'mp-b');

      const result = verifyAndDemoteDependencies([consumer, provider]);

      expect(result.demoted).toEqual(new Set(['consumer@mp-a']));
      expect(result.errors[0]).toMatchObject({
        plugin: 'consumer',
        dependency: 'provider@mp-a',
        reason: 'not-found',
      });
    });
  });

  // 【補足】findDependents() / findEnabledDependents(): 指定プラグインに依存しているプラグインを探す（逆依存）。
  // 無効化・アンインストール時に「これを消すと壊れるプラグイン」を利用者に警告するために使う。
  describe('findDependents', () => {
    it('finds plugins that depend on a given plugin', () => {
      const plugins = [
        makePlugin('consumer', 'mp', ['provider']),
        makePlugin('provider', 'mp'),
        makePlugin('unrelated', 'mp'),
      ];
      const dependents = findDependents('provider@mp', plugins);
      expect(dependents).toContain('consumer@mp');
      expect(dependents).not.toContain('unrelated@mp');
    });

    it('returns empty when no plugins depend on the target', () => {
      const plugins = [
        makePlugin('standalone', 'mp'),
        makePlugin('other', 'mp'),
      ];
      const dependents = findDependents('standalone@mp', plugins);
      expect(dependents).toHaveLength(0);
    });

    // 【補足】別マーケットプレイスのプラグインが bare 名 'provider' を書いていても、provider@mp への依存とはみなさない。
    it('does not match bare dependency names across marketplaces', () => {
      const plugins = [
        makePlugin('consumer', 'other-mp', ['provider']),
        makePlugin('provider', 'mp'),
      ];
      const dependents = findDependents('provider@mp', plugins);
      expect(dependents).toHaveLength(0);
    });

    // 【補足】findEnabledDependents は、有効なプラグインからの依存だけを返す（無効な consumer は除外）。
    it('can restrict reverse dependency checks to enabled plugins', () => {
      const disabledConsumer = makePlugin('consumer', 'mp', ['provider']);
      disabledConsumer.enabled = false;
      const plugins = [
        disabledConsumer,
        makePlugin('enabled-consumer', 'mp', ['provider']),
        makePlugin('provider', 'mp'),
      ];

      const dependents = findEnabledDependents('provider@mp', plugins);

      expect(dependents).toEqual(['enabled-consumer@mp']);
    });
  });
});
