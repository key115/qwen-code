/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** 应用扩展直接由 AppFramework 持有的 Registry 提供，不维护模块级插件列表。 */
// アプリ側の拡張機能は AppFramework が保持する Registry から直接提供し、
// モジュール単位のプラグイン一覧（グローバル変数）は持たない。
//
// 【補足】このファイルの役割: core の BuiltinPluginRegistry（組み込みプラグインのライフサイクル管理:
// 初期化・準備完了・破棄）を CLI 向けに拡張し、AppPlugin 固有の提供物
// （スラッシュコマンド、端末コマンド、ルートオプション、次アクション提案用プロンプト）を集約する。
// インスタンスは framework/*AppFramework.ts（tui/headless/acp/sdk/command/remoteWorker）で
// `new AppPluginRegistry(this.createAppPlugins(), ...)` として生成される。
import {
  BuiltinPluginRegistry,
  type BuiltinPluginContributions,
} from '@qwen-code/core';
import type { AppPlugin } from './types.js';
import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

// 【補足】`private readonly appPlugins` のようにコンストラクタ引数に修飾子を付けると、
// 同名のフィールド宣言と代入を自動で行う（TypeScript のパラメータプロパティ）。
// ConstructorParameters<typeof X>[1] は「X のコンストラクタの第 2 引数の型」を取り出す型演算。
export class AppPluginRegistry extends BuiltinPluginRegistry {
  constructor(
    private readonly appPlugins: readonly AppPlugin[],
    context: ConstructorParameters<typeof BuiltinPluginRegistry>[1],
  ) {
    super(appPlugins, context);
  }
  getAppPlugin(id: string): AppPlugin | undefined {
    return this.appPlugins.find((plugin) => plugin.id === id);
  }
  /** Slash contributions are read after initialization, including on refresh. */
  // スラッシュコマンドの提供項目は、更新時も含めて初期化後に読み出す。
  getAppPluginSlashCommands(): SlashCommand[] {
    // 【補足】準備完了前は空配列を返す。DYNAMIC コマンドには提供元プラグイン ID
    // （pluginName）を付け、競合時に出所を表示できるようにする。
    return this.isReady()
      ? this.appPlugins.flatMap((plugin) =>
          (plugin.getSlashCommands?.() ?? []).map((command) =>
            command.kind === CommandKind.DYNAMIC
              ? { ...command, pluginName: plugin.id }
              : command,
          ),
        )
      : [];
  }

  /** Terminal metadata can be discovered without initializing plugins. */
  // 端末コマンドのメタデータは、プラグインを初期化せずに取得できる。
  getAppPluginTerminalCommands() {
    return this.appPlugins.flatMap(
      (plugin) => plugin.getTerminalCommands?.() ?? [],
    );
  }

  /** Root option metadata can be discovered without initializing plugins. */
  // ルートオプションのメタデータは、プラグインを初期化せずに取得できる。
  getAppPluginRootOptions() {
    return this.appPlugins.flatMap((plugin) => plugin.getRootOptions?.() ?? []);
  }

  /** Prompt contributions are dynamic and are read again for each suggestion. */
  // プロンプトの提供項目は動的なため、提案を作るたびに読み直す。
  getAppPluginPromptSuggestionContributions() {
    return this.isReady()
      ? this.appPlugins.flatMap(
          (plugin) => plugin.getPromptSuggestionContributions?.() ?? [],
        )
      : [];
  }
}

/** Core 的 Config 只暴露基础能力；CLI 层识别同一个 Registry 的扩展。 */
// Core の Config は基本的な機能だけを公開する。CLI 層は同じ Registry が持つ拡張部分を識別する。
// 【補足】core 側からは BuiltinPluginContributions 型としてしか見えないため、
// instanceof で AppPluginRegistry かどうかを判定し、そうでなければ undefined を返す
// （Java のダウンキャスト前の instanceof チェックに相当）。
export function getAppPlugins(
  contributions?: BuiltinPluginContributions,
): AppPluginRegistry | undefined {
  return contributions instanceof AppPluginRegistry ? contributions : undefined;
}
