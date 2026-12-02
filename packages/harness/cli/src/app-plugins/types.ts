/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandUnknownOpts, Option } from '@commander-js/extra-typings';
import type {
  BuiltinPlugin,
} from '@qwen-code/core';
import type { SlashCommand } from '../ui/commands/types.js';

// 【補足】このファイルの役割: アプリプラグイン（AppPlugin）とその提供物の型定義。
// core の BuiltinPlugin（スキル・フック・エージェント・ツール等を提供する組み込みプラグイン）を
// 継承し、CLI 固有の拡張点（ルートオプション、スラッシュコマンド、端末コマンド、
// 次アクション提案プロンプト）を追加する。メソッド名の後ろの `?` は「実装しなくてよい」
// 任意メソッドを表す（Java の default メソッドとは違い、呼び出し側で `?.()` を使って存在確認する）。
// 利用箇所: app-plugins/registry.ts、app-plugins/commands.ts、framework/*AppFramework.ts。

/**
 * Trusted product plugin owned by AppFramework across application entry modes.
 * Application contributions extend the Core lifecycle on the same instance.
 */
// アプリのどの起動方法でも AppFramework が管理する、信頼済みの製品プラグイン。
// アプリ側の提供機能は、同じインスタンス上で Core のライフサイクルを拡張する。
export interface AppPlugin extends BuiltinPlugin {
  /** Static root options must be available before initialize, for argv parsing and help. */
  // 引数の解析とヘルプ表示に使うため、静的なルートオプションは初期化前に取得できる必要がある。
  getRootOptions?(): ReadonlyArray<Option | BuiltinRootOptionContribution>;
  /** TUI slash commands, read after initialization and on contribution refresh. */
  // TUI のスラッシュコマンド。初期化後と提供項目の更新時に読み込む。
  getSlashCommands?(): readonly SlashCommand[];
  /**
   * Static terminal declarations are available before initialize, for help.
   * A matching canonical name replaces the complete host command group;
   * the product supplies its aliases and children. Other name collisions fail.
   */
  // 静的な端末コマンドの宣言は、初期化前のヘルプ表示にも使える。
  // 正式名が一致するとホストのコマンドグループ全体を置き換え、
  // 別名と子コマンドは製品側が定義する。それ以外の名前の衝突は失敗とする。
  getTerminalCommands?(): ReadonlyArray<
    CommandUnknownOpts | AppTerminalCommandContribution
  >;
  /** Resolve dynamic terminal commands after Settings/.env, before argv dispatch. */
  // Settings と .env の読み込み後、引数を振り分ける前に、動的な端末コマンドを解決する。
  resolveTerminalCommands?(
    context: AppTerminalCommandResolutionContext,
  ): Promise<ReadonlyArray<CommandUnknownOpts | AppTerminalCommandContribution>>;
  /** Optional guidance appended to the TUI next-action suggestion prompt. */
  // TUI で次の操作を提案するプロンプトの末尾に加える任意の指示。
  getPromptSuggestionContributions?(): readonly AppPromptSuggestionContribution[];
}

export interface AppPluginConstructor {
  new (): AppPlugin;
}

/** Parsed inputs for a product-owned root action, before default Session setup. */
// 既定の Session を用意する前に製品側のルートアクションへ渡す、解析済みの入力。
export interface BuiltinRootOptionActionContext {
  readonly options: Readonly<Record<string, unknown>>;
  readonly positionalArgs: readonly string[];
  readonly signal: AbortSignal;
}

/** An ordinary root option, optionally owning this invocation's action. */
// 通常のルートオプション。必要に応じて、その呼び出しのアクションも担当できる。
export interface BuiltinRootOptionContribution {
  readonly option: Option;
  /**
   * 显式提供该动作参数时，在根命令完成解析后调用；匹配子命令时不调用。
   * 在选择列表、删除或插件动作之前检查，避免 action 不执行时漏检。
   * options 保留解析器的值并补齐环境默认值，不含由位置输入生成的提示词。
   * 通用参数整理后的配置交给 action，避免校验把派生值当作用户原始输入。
   * 参数非法时抛错；返回 false 时仅让出当前动作，其他动作仍须校验。
   * 返回 true、不返回值或省略 validate 时，当前动作参与选择。
   * 不初始化插件或创建会话，不修改运行状态。
   *
   * 日本語
   * このアクション用の引数が明示的に指定されたとき、ルートコマンドの解析完了後に呼ばれる。
   * サブコマンドに一致した場合は呼ばれない。
   * 一覧表示・削除・プラグインのアクションを選ぶ前に検査し、action が実行されない場合の検査漏れを防ぐ。
   * options はパーサーの値を保ち、環境由来の既定値を補ったもので、位置引数から生成したプロンプトは含まない。
   * 共通引数を整理した後の設定は action に渡し、派生値をユーザーの元の入力として検査しないようにする。
   * 引数が不正なら例外を投げる。false を返すと現在のアクションだけを辞退し、他のアクションは引き続き検査される。
   * true を返す・何も返さない・validate を省略した場合、現在のアクションは選択の候補になる。
   * プラグインの初期化やセッション作成は行わず、実行状態も変更しない。
   */
  readonly validate?: (
    options: Readonly<Record<string, unknown>>,
  ) => boolean | void;
  readonly action?: (
    context: BuiltinRootOptionActionContext,
  ) => Promise<AppTerminalCommandResult>;
}

/** Plugin-owned guidance for the model that generates TUI next actions. */
// TUI で次の操作を提案するモデル向けに、プラグインが提供する指示。
export interface AppPromptSuggestionContribution {
  /** Stable identity for diagnostics and future contribution controls. */
  // 診断と将来の提供項目の制御に使う、変化しない識別子。
  id: string;
  /** Complete prompt section; omitted by the plugin when it is not applicable. */
  // プロンプトに挿入する 1 節の全文。該当しない場合はプラグインが省略する。
  prompt: string;
}

/** Result returned to the CLI terminal adapter. */
// CLI の端末アダプターに返す結果。
// 【補足】ユニオン型（`A | B`）: 文字列だけ返せば stdout に出して終了コード 0、
// オブジェクトなら標準出力・標準エラー・ヘルプ表示・終了コードを個別に指定できる。
// app-plugins/commands.ts の runTerminalCommand() / writeTerminalResult() が解釈する。
export type AppTerminalCommandResult =
  | string
  | {
      output?: string;
      errorOutput?: string;
      showHelp?: boolean;
      exitCode: number;
    };

/** 产品提供的命令及其启动方式，静态声明和动态解析共用。 */
// 製品が提供するコマンドとその起動方法。静的な宣言と動的な解決の両方で共通に使う。
export interface AppTerminalCommandContribution {
  readonly command: CommandUnknownOpts;
  readonly hidden?: boolean;
  /** Use the ordinary host's local startup instead of a product-owned action. */
  // 製品側のアクションの代わりに、通常のホストのローカル起動処理を使う。
  readonly startup?: 'local';
}

// 【補足】resolveTerminalCommands() に渡す文脈。rawArgv は生のコマンドライン引数、
// reservedCommandNames は既に使用中のコマンド名・別名、explicitHeadless は
// 非対話（headless）モードが明示されたか、valueOptionFlags は値を取るオプションのフラグ一覧
// （rawArgv からサブコマンド名を探すとき、オプションの値を誤ってコマンド名と見なさないため）。
export interface AppTerminalCommandResolutionContext {
  readonly rawArgv: readonly string[];
  readonly reservedCommandNames: ReadonlySet<string>;
  readonly explicitHeadless: boolean;
  readonly valueOptionFlags: readonly string[];
}
