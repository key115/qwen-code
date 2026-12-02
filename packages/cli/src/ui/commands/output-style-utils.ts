/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出力スタイル（output style）の一覧取得・名前解決・適用の共通処理。
// スラッシュコマンド（./output-style-command.ts）、Ink 版の選択ダイアログ用フック
// （packages/cli/src/ui/hooks/use-output-style-command.ts）、OpenTUI 版ダイアログ
// （packages/cli/src/ui/opentui/dialogs-modes.tsx）の 3 か所から共有される。
// スタイル定義ファイルの読み込み自体は packages/core/src/core/output-style-files.ts（loadOutputStyleCatalog）。
import type { Config, OutputStyleDefinition } from '@qwen-code/qwen-code-core';
import {
  BUILT_IN_OUTPUT_STYLES,
  createDebugLogger,
  findOutputStyle,
  isSystemMdActive,
  loadOutputStyleCatalog,
  resolveMainSessionOutputStyle,
} from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import { SettingScope } from '../../config/settings.js';
import { t } from '../../i18n/index.js';

const debugLogger = createDebugLogger('OUTPUT_STYLE_COMMAND');

/** Comma-separated list of the built-in style names, for the command description. （組み込みスタイル名のカンマ区切り一覧。コマンドの説明文に使う。） */
export const OUTPUT_STYLE_LIST = BUILT_IN_OUTPUT_STYLES.map(
  (style) => style.name,
).join(', ');

/** Comma-separated names of a catalog, for messages. （カタログ内のスタイル名のカンマ区切り。メッセージ表示用。） */
export function formatOutputStyleNames(
  styles: readonly OutputStyleDefinition[],
): string {
  return styles.map((style) => style.name).join(', ');
}

/**
 * The styles this session can select: built-ins plus the user's and (in a
 * trusted workspace) the project's style files, re-read on every call so a
 * file added mid-session is picked up without a restart.
 *
 * 日本語
 * このセッションで選択できるスタイル: 組み込みスタイルに加えて、ユーザーのスタイルファイルと、
 * （信頼済みワークスペースでは）プロジェクトのスタイルファイル。呼び出しのたびに読み直すので、
 * セッション途中で追加されたファイルも再起動なしで反映される。
 * 【補足】未信頼のワークスペースでは projectRoot を undefined にし、プロジェクト由来のスタイル
 * （= リポジトリに置かれた任意のプロンプト）を読み込まないようにしている（セキュリティ対策）。
 */
export async function loadSessionOutputStyles(
  config: Config,
): Promise<readonly OutputStyleDefinition[]> {
  return loadOutputStyleCatalog({
    projectRoot: config.isTrustedFolder() ? config.getProjectRoot() : undefined,
  });
}

/**
 * Maps a user-supplied name to a style, where the literal `default`
 * (case-insensitively) means "no style". Returns `null` for an unknown name,
 * which is distinct from the `undefined` that selects the default style.
 *
 * 日本語
 * ユーザーが指定した名前をスタイルに対応付ける。文字どおりの `default`（大文字小文字は区別しない）は
 * 「スタイルなし」を意味する。不明な名前には `null` を返し、デフォルトスタイルを選ぶ `undefined` とは区別する。
 * 【補足】`??` は左辺が null/undefined のときだけ右辺を使う演算子。findOutputStyle が見つけられなかった
 * （undefined）場合を null に変換している。
 */
export function resolveOutputStyleChoice(
  name: string,
  available: readonly OutputStyleDefinition[],
): OutputStyleDefinition | undefined | null {
  if (name.trim().toLowerCase() === 'default') {
    return undefined;
  }
  return findOutputStyle(available, name) ?? null;
}

/**
 * Applies an output style to the running session and persists it. `undefined`
 * selects the default style.
 *
 * Returns the feedback message to show in-chat.
 *
 * 日本語
 * 出力スタイルを実行中のセッションに適用し、永続化する。`undefined` はデフォルトスタイルを選ぶ。
 *
 * チャット内に表示するフィードバックメッセージを返す。
 * 【補足】処理の流れ:
 *   1. --bare / --safe-mode なら例外
 *   2. 保存先スコープの決定: workspace 設定が既に general.outputStyle を持っていれば workspace、無ければ user
 *      （workspace の値が user の値を覆い隠すので、user に書いても効かないため）
 *   3. settings に保存 → Config に反映 → システム指示を再構築
 *   4. スタイルが実際には効かない場合（システムプロンプト置換、未信頼ワークスペース、ヘッドレス実行）の注意を付加
 *   5. 保存先と、スタイルの出自（user / project）が食い違う場合の注意を付加
 * 失敗時は例外を投げる（呼び出し側でエラーメッセージに変換する）。
 */
export async function applyOutputStyleSelection(
  config: Config,
  settings: LoadedSettings,
  style: OutputStyleDefinition | undefined,
  options: { allowWorkspaceSettingsWrite?: boolean } = {},
): Promise<string> {
  if (config.getBareMode() || config.isSafeMode()) {
    throw new Error(
      t('Output styles are unavailable in --bare and --safe-mode.'),
    );
  }

  // 【補足】`Object.prototype.hasOwnProperty.call(obj, key)` は「値が undefined でもキーが存在するか」を
  // 安全に調べる定番の書き方（obj 自身が hasOwnProperty を上書きしていても正しく動く）。
  const workspaceOwnsOutputStyle =
    settings.isTrusted &&
    Object.prototype.hasOwnProperty.call(
      settings.workspace.settings.general ?? {},
      'outputStyle',
    );
  if (
    workspaceOwnsOutputStyle &&
    options.allowWorkspaceSettingsWrite === false
  ) {
    throw new Error(
      t('Project output style settings are not available in this session.'),
    );
  }
  const scope = workspaceOwnsOutputStyle
    ? SettingScope.Workspace
    : SettingScope.User;
  settings.setValue(
    scope,
    'general.outputStyle',
    style ? style.name : 'default',
    undefined,
    { throwOnWriteFailure: true },
  );

  config.setOutputStyle(style);
  try {
    // The style lives in the stable layer of an already-bound system
    // instruction, so it must be rebuilt for the change to reach the model.
    // スタイルは、すでに結び付けられたシステム指示の「安定層（stable layer）」に含まれているため、
    // 変更をモデルに届けるにはシステム指示を再構築しなければならない。
    await config.getLlmClient().refreshSystemInstruction();
  } catch (error) {
    debugLogger.warn(
      'Failed to apply output style to the running session:',
      error,
    );
  }
  if (!style) {
    return t('Output style cleared; responses use the default style.');
  }
  let message = t('Output style set to {{name}}.', { name: style.name });
  // 【補足】保存はしたが、このセッションで実際には有効になっていない場合に理由を説明する。
  // 理由の候補: システムプロンプトが --system-prompt / QWEN_SYSTEM_MD で置き換えられている、
  // プロジェクトのスタイルなのにワークスペースが未信頼、Learning スタイルはヘッドレス実行では適用されない。
  if (!resolveMainSessionOutputStyle(config)) {
    message +=
      config.getSystemPrompt() || isSystemMdActive()
        ? ` ${t(
            'It is saved but has no effect in this session because the system prompt is replaced (--system-prompt or QWEN_SYSTEM_MD).',
          )}`
        : style.source === 'project' && !config.isTrustedFolder()
          ? ` ${t(
              'It is saved but does not apply while this workspace is untrusted.',
            )}`
          : ` ${t('It is saved but Learning is skipped in headless runs.')}`;
  }
  // The scope is fixed by who owns the key — redirecting the write would be
  // shadowed by the workspace value — so a name the other readers of the file
  // being written cannot resolve is flagged rather than moved.
  //
  // 日本語
  // 保存先のスコープは「どこがそのキーを持っているか」で決まっている（別のスコープに書き込み先を変えても
  // workspace の値に覆い隠されてしまう）。そのため、書き込み先のファイルを読む他の利用者が解決できない名前は、
  // 書き込み先を移すのではなく注意として知らせる。
  if (scope === SettingScope.Workspace && style.source === 'user') {
    message += ` ${t(
      '{{name}} is a personal style, so it will not resolve for anyone else who reads the project settings file it was written to.',
      { name: style.name },
    )}`;
  } else if (scope === SettingScope.User && style.source === 'project') {
    message += ` ${t(
      '{{name}} is a project style, so it will not resolve in other projects that read your user settings.',
      { name: style.name },
    )}`;
  }
  return message;
}
