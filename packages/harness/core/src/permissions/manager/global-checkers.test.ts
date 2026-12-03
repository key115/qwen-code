/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createGlobalCheckerDeps,
  createGlobalCheckerMap,
} from './global-checkers.js';
import { rulesForToolName } from './decision/index.js';

// 【補足】このファイルの役割: global-checkers.ts の createGlobalCheckerMap() が
// scene（'main' = 通常のツール判定 / 'probe' = 確認ダイアログを出さない内部判定）ごとに
// 正しいチェッカー表を作るかを検証する単体テスト。対象は主に Read ツールのチェッカー。
// - 注入した内部パス（plansDir）が main / probe の両方で許可されること
// - probe でも「ask（確認が必要）」を勝手に deny に変えないこと
// - プラグインによる Read の上書きは main だけに効き、probe には効かないこと
// 本番では permission-manager.ts の PermissionManager がこの 2 種類の表を作って使う。

// 【補足】チェッカーに渡す ToolCheckContext の最小限のダミーを作るヘルパー。
// mode: 権限モード（'yolo' は確認なしで全部許可するモード）。
// ask: ユーザー設定の ask ルール（ここに 'Read' を入れると「Read は必ず確認する」明示ルールになる）。
// cwd を '/repo' にしているので、'/repo' の外のパスは「ワークスペース外」扱いになる。
function context(mode: 'default' | 'yolo' = 'default', ask: string[] = []) {
  const rules = { allow: {}, deny: {}, ask: { userSettings: ask } };
  return {
    mode,
    rules,
    rulesForTool: rulesForToolName(rules, 'Read'),
    cwd: '/repo',
    additionalDirectories: [],
    toolUseId: 'probe-test',
  };
}

describe('scene-aware global checker maps', () => {
  // 【補足】内部パスの解決を差し替え、プラン保存先を '/injected/plans' に固定する。
  // 実際の ~/.qwen 配下などに依存せずに「内部パスは許可される」挙動を確認するため。
  const deps = createGlobalCheckerDeps({
    resolve: () => ({ plansDir: '/injected/plans' }),
  });

  // 【補足】注入した内部パス配下のファイル読み取りは main・probe どちらの表でも allow になることを検証。
  // main と probe で内部パスの扱いがずれると、プランファイルの読み取りだけ確認を求められる等の不整合が起きる。
  it('shares injected paths across main and probe', async () => {
    for (const scene of ['main', 'probe'] as const) {
      const read = createGlobalCheckerMap(scene, deps).get('Read')!;
      expect(
        (await read.check({ file_path: '/injected/plans/draft.md' }, context()))
          .kind,
      ).toBe('allow');
    }
  });

  it('preserves ordinary and explicit ask handling in probe', async () => {
    const read = createGlobalCheckerMap('probe', deps).get('Read')!;
    const input = { file_path: '/outside/file.txt' };
    // A plain outside-workspace ask stays an ask: pre-read callers must be able
    // to let the real write/dialog handle it instead of denying up front.
    // ワークスペース外への通常の ask は ask のまま返す。書き込み前に事前読み取りする呼び出し側が、
    // 最初から deny せずに、本来の書き込み処理や確認ダイアログに判断を委ねられるようにするため。
    // 【補足】同じ入力でも yolo モードなら allow になる（モードによる自動許可が効いている）ことも確認する。
    expect((await read.check(input, context())).kind).toBe('ask');
    expect((await read.check(input, context('yolo'))).kind).toBe('allow');
    // An explicit ask rule keeps asking; the caller decides how to settle it.
    // 明示的な ask ルールがあれば yolo でも確認を求め続ける。どう決着させるかは呼び出し側が決める。
    expect((await read.check(input, context('yolo', ['Read']))).kind).toBe(
      'ask',
    );
  });

  // 【補足】プラグインが Read チェッカーを「常に deny」で上書きした場合、
  // main の表では上書きが効いて deny、probe の表では標準の非対話 Read チェッカーのままで allow になることを検証。
  // probe はプラグインの影響を受けない設計（global-checkers.ts の scene === 'probe' 分岐）を固定するテスト。
  it('retains the existing main-only plugin Read override', async () => {
    const plugins = new Map([
      ['Read', { check: () => ({ kind: 'deny' as const }) }],
    ]);
    const input = { file_path: '/injected/plans/draft.md' };
    expect(
      (
        await createGlobalCheckerMap('main', deps, plugins)
          .get('Read')!
          .check(input, context())
      ).kind,
    ).toBe('deny');
    expect(
      (
        await createGlobalCheckerMap('probe', deps, plugins)
          .get('Read')!
          .check(input, context())
      ).kind,
    ).toBe('allow');
  });
});
