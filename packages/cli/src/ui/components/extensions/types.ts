/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログ（`/extensions`）で共有する型と定数の定義集。
// - タブ ID（EXTENSIONS_TABS）、Installed タブの行モデル（InstalledItem / InstalledMcpInfo）、
//   旧ステップ型 UI の画面遷移定数（MANAGEMENT_STEPS）と各ステップの props 型を持つ。
// - 主な利用元: ExtensionsManagerDialog.tsx、TabBar.tsx、tabs/InstalledTab.tsx、
//   steps/ActionSelectionStep.tsx、および index.ts からの再エクスポート。
// - 実行時の値は `as const` 定数のみで、それ以外は型（コンパイル後に消える）である。
// `import type` は型だけを取り込む ESM 構文で、出力 JS には import 文が残らない（Java の import と違い実行時依存を作らない）。
import type {
  Extension,
  Config,
  ExtensionScope,
} from '@qwen-code/qwen-code-core';

/**
 * Top-level tabs of the extensions manager dialog, aligned with the Claude Code
 * `/plugin` command. The Errors tab is intentionally deferred per the spec.
 *
 * 日本語
 * 拡張機能管理ダイアログの最上位タブ。Claude Code の `/plugin` コマンドに合わせた構成。
 * Errors タブは仕様に従い、意図的に後回し（未実装）にしている。
 * 【補足】`as const` により各値がリテラル型（'discover' など）として固定され、読み取り専用になる。
 * Java の enum の代わりに「定数オブジェクト + そこから導出したユニオン型」を使う TS の定番パターン。
 */
export const EXTENSIONS_TABS = {
  DISCOVER: 'discover',
  INSTALLED: 'installed',
  SOURCES: 'sources',
} as const;

// 【補足】EXTENSIONS_TABS の値の集合 'discover' | 'installed' | 'sources' を型として取り出したもの。
// typeof で定数の型を得て、[keyof ...] で全プロパティ値の型をユニオンとして参照している。
export type ExtensionsTab =
  (typeof EXTENSIONS_TABS)[keyof typeof EXTENSIONS_TABS];

// 【補足】タブバー（TabBar.tsx）に渡す 1 タブ分の定義。label は英語の既定名で、表示時に翻訳される。

export interface ExtensionsTabDef {
  id: ExtensionsTab;
  label: string;
}

/**
 * Scope groups used to organize the Installed tab.
 *
 * 日本語
 * Installed タブで行をまとめるためのスコープ別グループ。
 * 【補足】表示順は tabs/InstalledTab.tsx の GROUP_ORDER で決まる（お気に入り → user → project → 無効）。
 */
export type InstalledGroup = 'favorites' | 'user' | 'project' | 'disabled';

/** Minimal display info for an MCP server shown in the Installed tab. （Installed タブに表示する MCP サーバーの最小限の表示情報） */
// 【補足】scope の 'extension' は拡張機能に同梱された MCP サーバーを表す。
// status は接続状態（connected / disconnected など）の文字列、toolCount は公開ツール数。
export interface InstalledMcpInfo {
  name: string;
  status: string;
  scope: 'user' | 'project' | 'extension';
  isDisabled: boolean;
  transport: string;
  toolCount: number;
  /** The server failed to connect because it needs (re-)authentication. （サーバーが（再）認証を必要としているために接続に失敗したことを示す） */
  requiresAuth: boolean;
}

/** A single row in the Installed tab — either a plugin/extension or an MCP. （Installed タブの 1 行。プラグイン/拡張機能か MCP サーバーのどちらか） */
// 【補足】`kind` を判別子（discriminant）とする判別可能ユニオン（discriminated union）。
// `if (item.kind === 'plugin')` と分岐すると、そのブロック内では item.extension に型安全にアクセスできる
// （Java なら共通インターフェース + instanceof で分ける場面に相当）。
// key は一覧描画時の一意キー、isActive は有効/無効、isFavorite はお気に入り（f キーで切替）状態。
export type InstalledItem =
  | {
      kind: 'plugin';
      key: string;
      name: string;
      extension: Extension;
      isActive: boolean;
      isFavorite: boolean;
      scope: ExtensionScope;
      group: InstalledGroup;
    }
  | {
      kind: 'mcp';
      key: string;
      name: string;
      mcp: InstalledMcpInfo;
      isActive: boolean;
      isFavorite: boolean;
      group: InstalledGroup;
      /** Set when the MCP server is bundled with an extension; the row is
       * rendered indented under that extension.
       * 日本語: MCP サーバーが拡張機能に同梱されている場合に設定される。
       * その行は該当拡張機能の下にインデントして描画される。 */
      parentExtension?: string;
    };

/**
 * Management steps for the extensions manager dialog.
 *
 * 日本語
 * 拡張機能管理ダイアログの管理ステップ（画面遷移の状態 ID）。
 * 【補足】旧来のステップ式 UI（steps/ 配下）で使う値。index.ts から外部へ再エクスポートされている。
 */
export const MANAGEMENT_STEPS = {
  EXTENSION_LIST: 'extension-list',
  ACTION_SELECTION: 'action-selection',
  EXTENSION_DETAIL: 'extension-detail',
  UNINSTALL_CONFIRMATION: 'uninstall-confirmation',
  DISABLE_SCOPE_SELECT: 'disable-scope-select',
  ENABLE_SCOPE_SELECT: 'enable-scope-select',
  UPDATE_PROGRESS: 'update-progress',
} as const;

/**
 * Props for step navigation.
 *
 * 日本語
 * ステップ間の画面遷移に使う props。
 * 【補足】onNavigateToStep は MANAGEMENT_STEPS の値を受け取り指定ステップへ進み、onNavigateBack は 1 つ前へ戻る。
 * 以下の各ステップ props は `extends` でこれを継承する（TS の interface 継承は Java と同様の構文）。
 */
export interface StepNavigationProps {
  onNavigateToStep: (step: string) => void;
  onNavigateBack: () => void;
}

/**
 * Props for the extension list step.
 *
 * 日本語
 * 拡張機能一覧ステップの props。
 * 【補足】extensionsUpdateState は拡張機能名 → 更新状態の Map、onExtensionSelect は選択行のインデックスを受け取る。
 */
export interface ExtensionListStepProps extends StepNavigationProps {
  extensions: Extension[];
  extensionsUpdateState: Map<string, string>;
  onExtensionSelect: (extensionIndex: number) => void;
}

/**
 * Props for the extension detail step.
 *
 * 日本語
 * 拡張機能詳細ステップの props。
 */
export interface ExtensionDetailStepProps extends StepNavigationProps {
  selectedExtension: Extension | null;
}

/**
 * Props for the action selection step.
 *
 * 日本語
 * 操作選択ステップの props。
 * 【補足】hasUpdateAvailable が true のときだけ「更新」操作を候補に出す想定。
 */
export interface ActionSelectionStepProps extends StepNavigationProps {
  selectedExtension: Extension | null;
  hasUpdateAvailable: boolean;
  onActionSelect: (action: ExtensionAction) => void;
}

/**
 * Props for the uninstall confirmation step.
 *
 * 日本語
 * アンインストール確認ステップの props。
 * 【補足】onConfirm は非同期（Promise を返す）で、アンインストール処理完了まで待てるようにしている。
 */
export interface UninstallConfirmStepProps extends StepNavigationProps {
  selectedExtension: Extension | null;
  onConfirm: (extension: Extension) => Promise<void>;
}

/**
 * Props for the scope selection step.
 *
 * 日本語
 * スコープ選択ステップの props。
 * 【補足】mode で「無効化」か「有効化」かを切り替え、選んだスコープ（user / workspace）を onScopeSelect で返す。
 */
export interface ScopeSelectStepProps extends StepNavigationProps {
  selectedExtension: Extension | null;
  mode: 'disable' | 'enable';
  onScopeSelect: (scope: 'user' | 'workspace') => void;
}

/**
 * Available actions for an extension.
 *
 * 日本語
 * 拡張機能に対して選択できる操作。
 */
export type ExtensionAction =
  | 'view'
  | 'update'
  | 'disable'
  | 'enable'
  | 'uninstall'
  | 'back';

/**
 * Props for the ExtensionsManagerDialog component.
 *
 * 日本語
 * ExtensionsManagerDialog コンポーネントの props。
 * 【補足】`initialTab?` の `?` は省略可能プロパティ（未指定なら undefined）。省略時は Installed タブで開く。
 */
export interface ExtensionsManagerDialogProps {
  onClose: () => void;
  config: Config | null;
  initialTab?: ExtensionsTab;
}
