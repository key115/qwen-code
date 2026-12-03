/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** 仅供独立插件测试使用的 fixture；生产代码没有全局 Registry。 */
// （上の中国語コメントの訳）独立したプラグインのテスト専用のフィクスチャ。本番コードにはグローバルな Registry は存在しない。
// 【補足】このファイルの役割: 組み込みプラグイン（builtin plugin: 本体に同梱されるツール/スキル/フックの束）を、
// テスト用にモジュールレベルの変数（実質シングルトン）で登録・初期化・破棄できるようにする。
// 本番では BuiltinPluginRegistry はセッションごとに Config などが保持するが、単体テストでは
// 「プラグインを登録 → 初期化 → ツール/スキル/フックを取り出す → 破棄」を手軽に行いたいためこの形になっている。
// 主な利用元: src/builtin-plugins/index.test.ts、src/builtin-plugins/tool.test.ts、src/hooks/hookRegistry.test.ts。
// 【補足】テスト間で状態が残らないよう、afterEach などで disposeBuiltinPlugins() を呼ぶ前提。
import type {
  BuiltinPlugin,
  BuiltinPluginContext,
} from '../builtin-plugins/types.js';
import { BuiltinPluginRegistry } from '../builtin-plugins/registry.js';
import { collectToolCheckers } from '../builtin-plugins/index.js';
export { collectToolCheckers };

// 【補足】モジュール内の状態:
//   plugins  … registerBuiltinPlugins() で登録されたプラグイン一覧（まだ初期化前）
//   registry … initializeBuiltinPlugins() で生成される実体。未初期化なら undefined
//   checkers … 登録プラグインが提供するツール権限チェッカーの集約結果（初期化を待たずに得られる）
let plugins: readonly BuiltinPlugin[] = [];
let registry: BuiltinPluginRegistry | undefined;
let checkers = collectToolCheckers([]);
// 【補足】テストで使うプラグインを登録する。registry はまだ作らない（initializeBuiltinPlugins で作る）。
export function registerBuiltinPlugins(value: readonly BuiltinPlugin[]) {
  checkers = collectToolCheckers(value);
  plugins = value;
}
export function getConfiguredBuiltinPluginToolCheckers() {
  return checkers;
}
export function getBuiltinPluginRegistry() {
  if (!registry) throw new Error('Builtin plugins are not initialized');
  return registry;
}
// 【補足】以下の getter は registry が未作成または未準備（isReady() が false）のとき空配列/false を返す。
// `registry?.isReady() ?? false` は「registry が undefined なら false」を表す TypeScript の
// オプショナルチェーン（?.）と Null 合体演算子（??）の組み合わせ。
export function areBuiltinPluginsReady() {
  return registry?.isReady() ?? false;
}
export function getBuiltinPluginTools() {
  return registry?.isReady() ? registry.getTools() : [];
}
export function getBuiltinPluginSkills() {
  return registry?.isReady() ? registry.getSkillDefinitions() : [];
}
export function getBuiltinPluginHooks() {
  return registry?.isReady() ? registry.getHooks() : [];
}

// 【補足】テストが必ず渡すべき 4 項目（mode など）だけ必須にし、残りの BuiltinPluginContext は任意にした型。
// `A & Partial<B>` は「A の項目は必須、B の項目はすべて省略可」を合成する交差型（intersection type）。
type TestContext = Pick<
  BuiltinPluginContext,
  'mode' | 'isSettingSourceAllowed' | 'notifyChanged' | 'whenReady'
> &
  Partial<BuiltinPluginContext>;
// 【補足】登録済みプラグインから registry を作って初期化する。
//   1. プラグインが 1 つも登録されていなければ何もしない。
//   2. registry が未作成なら（??= は「undefined のときだけ代入」）作る。省略された
//      getLaunchSetting / runtime は「何もしない・常に undefined を返す」既定実装で埋める。
//   3. registry.initialize() を await し、ツールやフックが取り出せる状態にする。
export async function initializeBuiltinPlugins(
  context: TestContext,
): Promise<void> {
  if (!plugins.length) return;
  registry ??= new BuiltinPluginRegistry(plugins, {
    ...context,
    getLaunchSetting: context.getLaunchSetting ?? (() => undefined),
    runtime: context.runtime ?? {
      prepare: async () => {},
      getSetting: async () => undefined,
    },
  });
  await registry.initialize();
}
// 【補足】registry を破棄する。dispose() が例外を投げても finally で必ず undefined に戻し、
// 次のテストに古い registry が残らないようにする。
export async function disposeBuiltinPlugins(): Promise<void> {
  try {
    await registry?.dispose();
  } finally {
    registry = undefined;
  }
}
