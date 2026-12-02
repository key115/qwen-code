/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shape of an output-style config.
 *
 * CLI-specific notes:
 *   - `keepCodingInstructions` controls whether the `# Doing tasks`
 *     section is included in the system prompt. When `false`, the
 *     assembler skips that section (matching CC behaviour). The
 *     mandatory prefix and all other safety sections are always applied.
 *   - `source` covers the four surfaces the CLI supports today:
 *     built-in, user settings dir, project settings dir, and plugins.
 *     Plugins contribute styles via
 *     `<plugin.path>/output-styles/*.md`; they are loaded at plugin
 *     build time. Plugin styles are namespaced as `pluginName:styleName`.
 *   - `forceForPlugin` allows a plugin to auto-activate its output
 *     style when the plugin is enabled, overriding the user's setting.
 */
// 出力スタイル設定の構造。
// CLI 固有の注意点。
// - `keepCodingInstructions` はシステムプロ
// ンプトに `# Doing tasks` の節を含めるかを決める。
// `false` の場合は CC と同じく、
// 組み立て時にこの節を省く。必須の冒頭部分と他の安全に関する節は常に適用する。
// - `source` が表すのは、CLI が現在対応している 4 つの読み込み元
// （組み込み、ユーザー設定ディレクトリ、プロジェクト設定ディレクトリ、プラグイン）。
// プラグインは
// `<plugin.path>/output-styles/*.md` でスタイルを提供する。
// ビルド時に読み込み、`pluginName:styleName` と名付ける。
// - `forceForPlugin` を指定したプラグインは、
// 有効化時にユーザーの設定より自分の出力スタイルを優先して適用できる。
export type OutputStyleSource =
  | 'built-in'
  | 'userSettings'
  | 'projectSettings'
  | 'plugin';

export interface OutputStyleConfig {
  /** Style name (becomes the value of the `outputStyle` setting). */
  // スタイル名。`outputStyle` の設定値になる。
  name: string;
  /** Short, user-facing description shown in the `/settings` dialog. */
  // `/settings` ダイアログで利用者に表示する短い説明。
  description: string;
  /** Markdown body appended to the system prompt via the assembler. */
  // システムプロンプトの組み立て時に末尾に加える Markdown 本文。
  prompt: string;
  /** Where this style was discovered. */
  // このスタイルを検出した場所。
  source: OutputStyleSource;
  /**
   * Whether this style may appear in user-facing catalogs and protocol
   * metadata. Defaults to `true`. Internal host integrations can still
   * resolve a hidden style by its exact name.
   */
  // 利用者向けの一覧とプロトコルのメタデータに表示してよいか。
  // 既定は `true`。非表示でも、ホスト内部では
  // 正確な名前を指定すれば解決できる。
  isUserVisible?: boolean;
  /**
   * Populated only when `source === 'plugin'`. Names the plugin
   * that shipped this style — surfaced in the `/output-style` picker
   * UX and useful for collision debugging.
   */
  // `source === 'plugin'` の場合だけ設定する。
  // このスタイルを提供したプラグインの名前で、`/output-style` の選択画面に
  // 表示し、名前の衝突を調べる際にも使える。
  pluginName?: string;
  /**
   * When `false`, the assembler skips the `# Doing tasks` section,
   * allowing non-coding output styles (e.g. translation, writing) to
   * operate without software-engineering guidance. Defaults to `true`
   * (include coding instructions).
   */
  // `false` にすると `# Doing tasks` の
  // 節を省くため、翻訳や文章作成などの出力スタイルには、
  // ソフトウェア開発向けの指示が加わらない。既定は `true` で、
  // コーディングの指示を含める。
  keepCodingInstructions?: boolean;
  /**
   * When `true`, this output style will be automatically applied when
   * the owning plugin is enabled, overriding the user's `outputStyle`
   * setting. Only applicable to plugin output styles (`source === 'plugin'`).
   * When multiple plugins have forced output styles, only one is chosen
   * (the first encountered) and a warning is logged.
   */
  // `true` なら、提供元のプラグインが有効なとき、ユーザーの
  // `outputStyle` 設定よりこのスタイルを優先して自動適用する。
  // プラグインの出力スタイル（`source === 'plugin'`）専用。
  // 複数のプラグインが出力スタイルを強制する場合は、
  // 最初に見つかった 1 つを採用し、警告を記録する。
  forceForPlugin?: boolean;
}

export interface OutputStyleLoadError {
  filePath: string;
  message: string;
}

export interface OutputStyleLoadOptions {
  recursive?: boolean;
  onError?: (error: OutputStyleLoadError) => void;
}
