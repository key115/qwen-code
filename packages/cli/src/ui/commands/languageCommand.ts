/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド `/language` の定義。2 種類の「言語」を扱う。
//   1. UI 言語（`/language ui <id>`）: CLI の画面表示（t() による翻訳）の言語。settings の general.language に保存し、
//      packages/cli/src/i18n/index.ts の setLanguageAsync() で即時切り替える。
//   2. LLM 出力言語（`/language output <language>`）: モデルの応答言語。settings の general.outputLanguage に保存し、
//      ~/.qwen/output-language.md というルールファイルを書き出してシステムプロンプト（userMemory）に取り込ませる
//      （packages/cli/src/i18n/languageUtils.ts）。
// 引数なしなら現在の設定を表示する。`/language zh` のような旧書式（直接 UI 言語を指定）も互換のため受け付ける。
// 登録先: packages/cli/src/services/BuiltinCommandLoader.ts
import type {
  SlashCommand,
  CommandContext,
  SlashCommandActionReturn,
  MessageActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { SettingScope } from '../../config/settings.js';
import {
  setLanguageAsync,
  getCurrentLanguage,
  type SupportedLanguage,
  t,
} from '../../i18n/index.js';
import {
  resolveSupportedLanguage,
  SUPPORTED_LANGUAGES,
  getSupportedLanguageIds,
} from '../../i18n/languages.js';
import {
  OUTPUT_LANGUAGE_AUTO,
  isAutoLanguage,
  resolveOutputLanguageOrPreserveAuto,
  writeOutputLanguageAndRegisterPath,
} from '../../i18n/languageUtils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('LANGUAGE_COMMAND');

/**
 * Gets the current LLM output language setting and its display value.
 * Returns an object with both the raw setting and the display language.
 *
 * 日本語
 * 現在の LLM 出力言語の設定値と、その表示用の値を取得する。
 * 生の設定値（setting）と表示用の言語（resolved）の両方を持つオブジェクトを返す。
 * 【補足】未設定なら 'auto'（ユーザー入力の言語に合わせる）として扱う。
 * `||` は空文字列も「未設定」とみなす（`??` だと空文字列は残る）点に注意。
 */
function getCurrentOutputLanguage(context?: CommandContext): {
  setting: string;
  resolved: string;
} {
  const settingValue =
    context?.services?.settings?.merged?.general?.outputLanguage ||
    OUTPUT_LANGUAGE_AUTO;
  const resolved = resolveOutputLanguageOrPreserveAuto(settingValue);
  return { setting: settingValue, resolved };
}

/**
 * Parses user input to find a matching supported UI language.
 * Accepts locale codes (e.g., "zh"), IDs (e.g., "zh-CN"), or full names (e.g., "Chinese").
 *
 * 日本語
 * ユーザー入力を解析し、対応している UI 言語のうち一致するものを探す。
 * ロケールコード（例: "zh"）、ID（例: "zh-CN"）、正式名（例: "Chinese"）のいずれも受け付ける。
 * 一致しなければ null を返す。
 */
function parseUiLanguageArg(input: string): SupportedLanguage | null {
  return resolveSupportedLanguage(input) ?? null;
}

/**
 * Formats a UI language code for display (e.g., "zh" -> "中文 (Chinese) [zh-CN]").
 *
 * 日本語
 * UI 言語コードを表示用に整形する（例: "zh" → "中文 (Chinese) [zh-CN]"）。
 * 【補足】ネイティブ名と英語名が同じ言語（例: English）は重複を避けて "English [en]" の形にする。
 */
function formatUiLanguageDisplay(lang: SupportedLanguage): string {
  const option = SUPPORTED_LANGUAGES.find((o) => o.code === lang);
  if (!option) return lang;
  return option.nativeName && option.nativeName !== option.fullName
    ? `${option.nativeName} (${option.fullName}) [${option.id}]`
    : `${option.fullName} [${option.id}]`;
}

/**
 * Parses `--project` / `--global` scope flags from a UI-language argument
 * string, returning the resolved scope and the argument with the flags removed.
 * Mirrors the scope handling in `modelCommand` so UI-language edits can target
 * workspace or user settings (e.g. from the web-shell settings panel's
 * Workspace/User tab) instead of always writing user scope.
 *
 * 日本語
 * UI 言語の引数文字列から `--project` / `--global` のスコープフラグを解析し、
 * 決定したスコープと、フラグを取り除いた残りの引数を返す。
 * `modelCommand` のスコープ処理と同じ方式で、UI 言語の変更を常に user スコープに書くのではなく、
 * workspace（プロジェクト）または user の設定に向けられるようにする
 * （例: web-shell 設定パネルの Workspace/User タブからの変更）。
 * 【補足】正規表現 `(?:^|\s)--project(?:\s|$)` は「単語としての --project」だけに一致させるためのもの
 * （`--projectX` のような別トークンには一致しない）。両方指定時の矛盾チェックは validateUiScopeFlags() が行う。
 */
function parseUiScopeFlags(input: string): {
  scope: SettingScope | undefined;
  remaining: string;
  hasProject: boolean;
  hasGlobal: boolean;
} {
  let remaining = input;
  const hasProject = /(?:^|\s)--project(?:\s|$)/.test(remaining);
  const hasGlobal = /(?:^|\s)--global(?:\s|$)/.test(remaining);
  let scope: SettingScope | undefined;
  if (hasProject) {
    scope = SettingScope.Workspace;
    remaining = remaining.replace(/(?:^|\s)--project(?:\s|$)/, ' ').trim();
  }
  if (hasGlobal) {
    scope = SettingScope.User;
    remaining = remaining.replace(/(?:^|\s)--global(?:\s|$)/, ' ').trim();
  }
  return { scope, remaining, hasProject, hasGlobal };
}

/**
 * Validates parsed `--project` / `--global` scope flags for a UI-language
 * change, returning an error message when the flags are inconsistent or the
 * target scope is not writable. Shared by the `/language ui` action and the
 * nested per-language subcommands so both accept the same scope flags.
 *
 * 日本語
 * UI 言語変更用に解析した `--project` / `--global` スコープフラグを検証する。
 * フラグが矛盾している場合や、対象スコープに書き込めない場合はエラーメッセージを返す（問題なければ undefined）。
 * `/language ui` のアクションと、言語ごとのネストしたサブコマンドの両方で共用し、
 * どちらも同じスコープフラグを受け付けるようにしている。
 * 【補足】`ReturnType<typeof parseUiScopeFlags>` は「関数の戻り値の型」を取り出す TypeScript のユーティリティ型。
 * 戻り値の型を別名で定義し直さずに済む。
 */
function validateUiScopeFlags(
  context: CommandContext,
  parsed: ReturnType<typeof parseUiScopeFlags>,
): MessageActionReturn | undefined {
  if (parsed.hasProject && parsed.hasGlobal) {
    return {
      type: 'message',
      messageType: 'error',
      content: t(
        'Cannot use both --project and --global. Choose one scope flag.',
      ),
    };
  }
  // Workspace settings are ignored on merge when untrusted, so a
  // --project save would silently not take effect — reject it up front.
  //
  // 日本語
  // 信頼されていないワークスペースでは、設定のマージ時に workspace 設定が無視される。
  // そのため --project で保存しても黙って反映されないので、最初の時点で拒否する。
  // 【補足】1 つ目の条件は実行ポリシー（非対話モード等）による書き込み禁止、
  // 2 つ目の条件はフォルダ信頼（/trust）の状態によるチェック。
  if (
    parsed.scope === SettingScope.Workspace &&
    context.executionPolicy?.allowWorkspaceSettingsWrite === false
  ) {
    return {
      type: 'message',
      messageType: 'error',
      content: t(
        'Project language settings are not available in this session.',
      ),
    };
  }
  if (
    parsed.scope === SettingScope.Workspace &&
    context.services.settings &&
    !context.services.settings.isTrusted
  ) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Workspace is untrusted; run /trust first or use --global.'),
    };
  }
  return undefined;
}

/**
 * Sets the UI language and persists it to the given scope (user settings by
 * default).
 *
 * 日本語
 * UI 言語を設定し、指定されたスコープ（既定は user 設定）に永続化する。
 * 【補足】処理順: 1) settings に保存（失敗したら即エラーを返し、言語は切り替えない）
 * 2) setLanguageAsync() で翻訳リソースを読み込んで切り替え 3) コマンド一覧を再読み込みして説明文を新言語にする。
 */
async function setUiLanguage(
  context: CommandContext,
  lang: SupportedLanguage,
  scope: SettingScope = SettingScope.User,
): Promise<MessageActionReturn> {
  const { services } = context;

  if (!services.config) {
    return {
      type: 'message',
      messageType: 'error',
      content: t('Configuration not available.'),
    };
  }

  if (services.settings?.setValue) {
    try {
      services.settings.setValue(scope, 'general.language', lang, undefined, {
        throwOnWriteFailure: true,
      });
    } catch (error) {
      debugLogger.warn('Failed to save language setting:', error);
      return {
        type: 'message',
        messageType: 'error',
        content: t('Failed to set "{{key}}": {{error}}', {
          key: 'general.language',
          error: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  }

  await setLanguageAsync(lang);

  // Reload commands so `t()` lookups in their metadata re-resolve under the new language.
  // コマンドを再読み込みし、メタデータ内の `t()` 参照が新しい言語で解決し直されるようにする。
  context.ui.reloadCommands();

  return {
    type: 'message',
    messageType: 'info',
    content: t('UI language changed to {{lang}}', {
      lang: formatUiLanguageDisplay(lang),
    }),
  };
}

/**
 * Handles the /language output command, updating both the setting and the rule file.
 * 'auto' is preserved in settings and written as a dynamic same-language rule.
 *
 * After persisting the change, hierarchical memory is reloaded so `output-language.md`
 * flows back into `userMemory`, and the live chat's system instruction is rebuilt
 * in place. The new language therefore takes effect on the next turn without
 * restarting the session and without losing conversation history.
 *
 * 日本語
 * `/language output` コマンドを処理し、設定とルールファイルの両方を更新する。
 * 'auto' は設定にそのまま保存され、「ユーザーと同じ言語で応答する」という動的なルールとして書き出される。
 *
 * 変更を永続化した後、階層メモリ（hierarchical memory）を再読み込みして `output-language.md` を
 * `userMemory` に取り込み直し、実行中のチャットのシステム指示（system instruction）をその場で再構築する。
 * これにより、セッションを再起動せず、会話履歴も失わずに、次のターンから新しい言語が有効になる。
 * 【補足】ルールファイル（~/.qwen/output-language.md）の書き出しに失敗した場合だけエラーを返す。
 * settings 保存やセッションへの反映の失敗は警告ログのみで、処理は成功扱いになる。
 */
async function setOutputLanguage(
  context: CommandContext,
  language: string,
): Promise<MessageActionReturn> {
  try {
    const isAuto = isAutoLanguage(language);
    const resolved = resolveOutputLanguageOrPreserveAuto(language);
    // Save 'auto' as-is to settings, or normalize other values
    // 'auto' は設定にそのまま保存し、それ以外の値は正規化してから保存する。
    const settingValue = isAuto ? OUTPUT_LANGUAGE_AUTO : resolved;

    // 【補足】ルールファイルを書き出し、そのパスをメモリ読み込み対象として config に登録する。
    writeOutputLanguageAndRegisterPath(settingValue, context.services.config);

    if (context.services.settings?.setValue) {
      try {
        context.services.settings.setValue(
          SettingScope.User,
          'general.outputLanguage',
          settingValue,
        );
      } catch (error) {
        debugLogger.warn('Failed to save output language setting:', error);
      }
    }

    // Apply the new rule to the running session: refresh hierarchical memory
    // so output-language.md is re-read into userMemory, then rebuild and
    // re-bind the system instruction on the live chat.
    //
    // 日本語
    // 新しいルールを実行中のセッションに適用する: 階層メモリを更新して output-language.md を
    // userMemory に読み込み直し、その後、実行中のチャットのシステム指示を再構築して付け直す。
    const config = context.services.config;
    if (config) {
      try {
        await config.refreshHierarchicalMemory();
        await config.getLlmClient().refreshSystemInstruction();
      } catch (error) {
        debugLogger.warn(
          'Failed to apply output language to running session:',
          error,
        );
      }
    }

    const displayLang = isAuto ? t('Auto (follow user input)') : resolved;

    return {
      type: 'message',
      messageType: 'info',
      content: t('LLM output language set to {{lang}}', { lang: displayLang }),
    };
  } catch (error) {
    return {
      type: 'message',
      messageType: 'error',
      content: t(
        'Failed to generate LLM output language rule file: {{error}}',
        {
          error: error instanceof Error ? error.message : String(error),
        },
      ),
    };
  }
}

export const languageCommand: SlashCommand = {
  name: 'language',
  get description() {
    return t('View or change the language setting');
  },
  argumentHint: 'ui|output <language>',
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,

  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    if (!context.services.config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Configuration not available.'),
      };
    }

    const trimmedArgs = args.trim();

    // Route to subcommands if specified
    // サブコマンドが指定されていれば、そちらに処理を振り分ける。
    // 【補足】通常はコマンドルーター（slashCommandProcessor）がサブコマンドへ直接降りるが、
    // 引数文字列として `ui ...` / `output ...` が渡ってきた経路（非対話モード等）でも動くよう、ここで手動ルーティングする【推測】。
    if (trimmedArgs) {
      // 【補足】`[firstArg, ...rest]` は配列の分割代入。先頭要素と残りの配列に分ける。
      const [firstArg, ...rest] = trimmedArgs.split(/\s+/);
      const subCommandName = firstArg.toLowerCase();
      const subArgs = rest.join(' ');

      if (subCommandName === 'ui' || subCommandName === 'output') {
        const subCommand = languageCommand.subCommands?.find(
          (s) => s.name === subCommandName,
        );
        if (subCommand?.action) {
          return subCommand.action(
            context,
            subArgs,
          ) as Promise<SlashCommandActionReturn>;
        }
      }

      // Backward compatibility: direct language code (e.g., /language zh)
      // 後方互換: 言語コードの直接指定（例: /language zh）も UI 言語の変更として受け付ける。
      const targetLang = parseUiLanguageArg(trimmedArgs);
      if (targetLang) {
        return setUiLanguage(context, targetLang);
      }

      // Unknown argument
      // 不明な引数
      return {
        type: 'message',
        messageType: 'error',
        content: [
          t('Invalid command. Available subcommands:'),
          `  - /language ui [${getSupportedLanguageIds()}] - ${t('Set UI language')}`,
          `  - /language output <language> - ${t('Set LLM output language')}`,
        ].join('\n'),
      };
    }

    // No arguments: show current status
    // 引数なし: 現在の状態を表示する。
    const currentUiLang = getCurrentLanguage();
    // 【補足】オブジェクトの分割代入で、プロパティ名を別の変数名に付け替えて受け取っている（`setting: outputSetting`）。
    const { setting: outputSetting, resolved: outputResolved } =
      getCurrentOutputLanguage(context);

    // Format output language display: show auto mode or the fixed language.
    // 出力言語の表示を整形する: 自動モードか、固定された言語かを表示する。
    const outputLangDisplay = isAutoLanguage(outputSetting)
      ? t('Auto (follow user input)')
      : outputResolved;

    return {
      type: 'message',
      messageType: 'info',
      content: [
        t('Current UI language: {{lang}}', {
          lang: formatUiLanguageDisplay(currentUiLang as SupportedLanguage),
        }),
        t('Current LLM output language: {{lang}}', { lang: outputLangDisplay }),
        '',
        t('Available subcommands:'),
        `  /language ui [${getSupportedLanguageIds()}] - ${t('Set UI language')}`,
        `  /language output <language> - ${t('Set LLM output language')}`,
      ].join('\n'),
    };
  },

  subCommands: [
    // /language ui subcommand
    // /language ui サブコマンド
    {
      name: 'ui',
      get description() {
        return t('Set UI language');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,

      action: async (
        context: CommandContext,
        args: string,
      ): Promise<MessageActionReturn> => {
        const parsed = parseUiScopeFlags(args.trim());
        const scopeError = validateUiScopeFlags(context, parsed);
        if (scopeError) {
          return scopeError;
        }
        const trimmedArgs = parsed.remaining;

        if (!trimmedArgs) {
          return {
            type: 'message',
            messageType: 'info',
            content: [
              t('Set UI language'),
              '',
              t('Usage: /language ui [{{options}}]', {
                options: getSupportedLanguageIds(),
              }),
              '',
              t('Available options:'),
              ...SUPPORTED_LANGUAGES.map(
                (o) => `  - ${o.id}: ${o.nativeName || o.fullName}`,
              ),
              '',
              t(
                'To request additional UI language packs, please open an issue on GitHub.',
              ),
            ].join('\n'),
          };
        }

        const targetLang = parseUiLanguageArg(trimmedArgs);
        if (!targetLang) {
          return {
            type: 'message',
            messageType: 'error',
            content: t('Invalid language. Available: {{options}}', {
              options: getSupportedLanguageIds(','),
            }),
          };
        }

        return setUiLanguage(context, targetLang, parsed.scope);
      },

      // Nested subcommands for each supported language (e.g., /language ui zh-CN)
      // 対応言語ごとのネストしたサブコマンド（例: /language ui zh-CN）。
      // 【補足】SUPPORTED_LANGUAGES から動的に生成するので、言語を追加すると補完候補にも自動で現れる。
      subCommands: SUPPORTED_LANGUAGES.map(
        (lang): SlashCommand => ({
          name: lang.id,
          get description() {
            return t('Set UI language to {{name}}', {
              name: lang.nativeName || lang.fullName,
            });
          },
          kind: CommandKind.BUILT_IN,
          supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
          action: async (context, args) => {
            // The web-shell settings panel switches language through
            // `/language ui <id> --global|--project`, and the command router
            // descends into this nested subcommand — so scope flags must be
            // accepted here exactly like in the `ui` action above.
            //
            // 日本語
            // web-shell の設定パネルは `/language ui <id> --global|--project` で言語を切り替え、
            // コマンドルーターはこのネストしたサブコマンドまで降りてくる。
            // そのため、上の `ui` アクションとまったく同じようにスコープフラグをここでも受け付ける必要がある。
            const parsed = parseUiScopeFlags(args.trim());
            const scopeError = validateUiScopeFlags(context, parsed);
            if (scopeError) {
              return scopeError;
            }
            if (parsed.remaining) {
              return {
                type: 'message',
                messageType: 'error',
                content: t(
                  'Language subcommands do not accept additional arguments.',
                ),
              };
            }
            return setUiLanguage(context, lang.code, parsed.scope);
          },
        }),
      ),
    },

    // /language output subcommand
    // /language output サブコマンド
    // 【補足】出力言語は任意の文字列（"中文"、"日本語"、"English" 等）を受け付け、正規化は languageUtils 側で行う。
    // UI 言語と違い、常に user スコープに保存される（--project/--global フラグは無い）。
    {
      name: 'output',
      get description() {
        return t('Set LLM output language');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,

      action: async (
        context: CommandContext,
        args: string,
      ): Promise<MessageActionReturn> => {
        const trimmedArgs = args.trim();

        if (!trimmedArgs) {
          return {
            type: 'message',
            messageType: 'info',
            content: [
              t('Set LLM output language'),
              '',
              t('Usage: /language output <language>'),
              `  ${t('Example: /language output 中文')}`,
              `  ${t('Example: /language output English')}`,
              `  ${t('Example: /language output 日本語')}`,
            ].join('\n'),
          };
        }

        return setOutputLanguage(context, trimmedArgs);
      },
    },
  ],
};
