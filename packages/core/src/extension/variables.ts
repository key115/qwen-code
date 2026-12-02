/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { type VariableSchema, VARIABLE_SCHEMA } from './variableSchema.js';
import path from 'node:path';
import { QWEN_DIR } from '../config/storage.js';
import type { HookDefinition } from '../hooks/types.js';
import type { HookEventName } from '../hooks/types.js';
import * as fs from 'node:fs';
import { glob } from 'glob';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: 拡張機能（extension）のファイル名定数と、設定・ファイル内容の「変数置換」処理を提供する。
// - hydrateString / recursivelyHydrateStrings: qwen-extension.json 内の `${extensionPath}` 等を実際の値に展開する
//   （extensionManager.ts の設定読み込み、lsp/LspConfigLoader.ts から呼ばれる）。
// - substituteHookVariables: フック定義の command 内の `${CLAUDE_PLUGIN_ROOT}` を拡張機能のパスに置き換える。
// - replacePluginRootInMarkdown / performVariableReplacement: Claude Code 互換プラグインをインストールする際、
//   ステージング（仮置き）コピー内の Markdown / シェルスクリプトを Qwen Code 向けに書き換える
//   （extensionManager.ts のインストール処理から呼ばれる）。

const debugLogger = createDebugLogger('Extension:variables');

// Re-export types for substituteHookVariables
// substituteHookVariables 用に型を再エクスポートする。
export type { HookDefinition };

// 【補足】拡張機能まわりのファイル/ディレクトリ名の定数。
// 拡張機能は `.qwen/extensions/<名前>/` に置かれ、その中に qwen-extension.json（マニフェスト）、
// .qwen-extension-install.json（インストール元などのメタデータ）、.env（ユーザー設定値）がある。
export const EXTENSIONS_DIRECTORY_NAME = path.join(QWEN_DIR, 'extensions');
export const EXTENSIONS_CONFIG_FILENAME = 'qwen-extension.json';
export const INSTALL_METADATA_FILENAME = '.qwen-extension-install.json';
export const EXTENSION_SETTINGS_FILENAME = '.env';

// 【補足】JSON 値を表す再帰的な型定義。Java なら Jackson の JsonNode のような役割を、型だけで表現している。
export type JsonObject = { [key: string]: JsonValue };
export type JsonArray = JsonValue[];
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonObject
  | JsonArray;

// 【補足】マップ型（mapped type）。VARIABLE_SCHEMA のキー（extensionPath, workspacePath, '/' など）を
// そのままプロパティ名にし、各プロパティを省略可能（`?`）な string とした型を自動生成している。
export type VariableContext = {
  [key in keyof typeof VARIABLE_SCHEMA]?: string;
};

// 【補足】schema で required とされた変数が context に無ければ例外を投げる。
// 【補足】現状の VARIABLE_SCHEMA（variableSchema.ts）には required を持つ定義が無いため、実質的に何もしない。
export function validateVariables(
  variables: VariableContext,
  schema: VariableSchema,
) {
  for (const key in schema) {
    const definition = schema[key];
    if (definition.required && !variables[key as keyof VariableContext]) {
      throw new Error(`Missing required variable: ${key}`);
    }
  }
}

// 【補足】文字列中の `${key}` を context[key] で置き換える。値が無い（null/undefined）変数は
// 元の `${key}` のまま残す（【推測】未知の変数を消してしまわないため）。正規表現の `.*?` は最短一致。
export function hydrateString(str: string, context: VariableContext): string {
  validateVariables(context, VARIABLE_SCHEMA);
  const regex = /\${(.*?)}/g;
  return str.replace(regex, (match, key) =>
    context[key as keyof VariableContext] == null
      ? match
      : (context[key as keyof VariableContext] as string),
  );
}

// 【補足】JSON 値を再帰的にたどり、すべての文字列に hydrateString を適用した新しい値を返す（元の値は変更しない）。
// hasOwnProperty チェックは、プロトタイプ由来のプロパティを拾わないための定石。
export function recursivelyHydrateStrings(
  obj: JsonValue,
  values: VariableContext,
): JsonValue {
  if (typeof obj === 'string') {
    return hydrateString(obj, values);
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => recursivelyHydrateStrings(item, values));
  }
  if (typeof obj === 'object' && obj !== null) {
    const newObj: JsonObject = {};
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        newObj[key] = recursivelyHydrateStrings(obj[key], values);
      }
    }
    return newObj;
  }
  return obj;
}

/**
 * Substitute variables in hook configurations, particularly ${CLAUDE_PLUGIN_ROOT}
 * @param hooks - The hooks configuration object
 * @param basePath - The path to substitute for ${CLAUDE_PLUGIN_ROOT}
 * @returns A deep cloned hooks object with variables substituted
 *
 * 日本語
 * フック設定内の変数、特に ${CLAUDE_PLUGIN_ROOT} を置換する。
 * @param hooks の訳: フック設定オブジェクト
 * @param basePath の訳: ${CLAUDE_PLUGIN_ROOT} の代わりに埋め込むパス
 * @returns の訳: 変数を置換済みの、ディープコピーされたフックオブジェクト
 * 【補足】対象は type === 'command' のフックの command 文字列だけ。
 * 呼び出し元: extensionManager.ts（拡張機能読み込み時）、claude-converter.ts（Claude プラグイン変換時）。
 */
export function substituteHookVariables(
  hooks: { [K in HookEventName]?: HookDefinition[] } | undefined,
  basePath: string,
): { [K in HookEventName]?: HookDefinition[] } | undefined {
  if (!hooks) return hooks;

  // Deep clone the hooks to avoid modifying the original
  // 元のオブジェクトを変更しないよう、フックをディープコピーする。
  // 【補足】JSON.stringify → JSON.parse は手軽なディープコピー手法（関数や undefined は失われるが、ここは JSON データなので問題ない）。
  const clonedHooks = JSON.parse(JSON.stringify(hooks));

  // Replace ${CLAUDE_PLUGIN_ROOT} with the actual extension path in all command hooks
  // すべての command フックで ${CLAUDE_PLUGIN_ROOT} を実際の拡張機能パスに置き換える。
  for (const eventName in clonedHooks) {
    const eventHooks = clonedHooks[eventName as HookEventName];
    if (eventHooks && Array.isArray(eventHooks)) {
      for (const hookDef of eventHooks) {
        if (hookDef.hooks && Array.isArray(hookDef.hooks)) {
          for (const hook of hookDef.hooks) {
            if (hook.type === 'command' && hook.command) {
              hook.command = hook.command.replace(
                /\$\{CLAUDE_PLUGIN_ROOT\}/g,
                basePath,
              );
            }
          }
        }
      }
    }
  }

  return clonedHooks;
}

/**
 * Substitutes the `${CLAUDE_PLUGIN_ROOT}` token in `content`.
 * The function replacer keeps `$` sequences in `pluginRoot` literal.
 *
 * 日本語
 * `content` 内の `${CLAUDE_PLUGIN_ROOT}` トークンを置換する。
 * 置換に関数を使うことで、`pluginRoot` に含まれる `$` の並び（`$1` や `$&` 等）が特殊パターンとして
 * 解釈されず、文字どおりに埋め込まれる。
 */
const replacePluginRootToken = (content: string, pluginRoot: string): string =>
  content.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, () => pluginRoot);

/**
 * Resolve `${CLAUDE_PLUGIN_ROOT}` in every markdown file of the extension.
 * This runs for every Claude/Qoder-origin install, whether or not the plugin
 * ships hooks, because skill/command/agent markdown references plugin scripts
 * by that token.
 * @param extensionPath - The path to the extension directory to edit
 * @param pluginRoot - The installed path to substitute for ${CLAUDE_PLUGIN_ROOT}
 *
 * 日本語
 * 拡張機能内のすべての Markdown ファイルで `${CLAUDE_PLUGIN_ROOT}` を解決する。
 * スキル/コマンド/エージェントの Markdown はこのトークンでプラグインのスクリプトを参照するため、
 * Claude/Qoder 由来のインストールでは、プラグインがフックを含むかどうかに関係なく毎回実行される。
 * @param extensionPath の訳: 編集対象の拡張機能ディレクトリのパス
 * @param pluginRoot の訳: ${CLAUDE_PLUGIN_ROOT} の代わりに埋め込む、インストール先のパス
 * 【補足】個々のファイルの失敗は警告ログだけ出して続行する（1 ファイルの失敗でインストール全体を止めない）。
 * 呼び出し元: extensionManager.ts のインストール処理（ステージングパスに対して実行）。
 */
export function replacePluginRootInMarkdown(
  extensionPath: string,
  pluginRoot = extensionPath,
): void {
  try {
    const mdFiles = glob.sync('**/*.md', { cwd: extensionPath, nodir: true });

    for (const file of mdFiles) {
      const filePath = path.join(extensionPath, file);

      try {
        const content = fs.readFileSync(filePath, 'utf8');
        const updatedContent = replacePluginRootToken(content, pluginRoot);

        if (updatedContent !== content) {
          fs.writeFileSync(filePath, updatedContent, 'utf8');
          debugLogger.debug(
            `Replaced \${CLAUDE_PLUGIN_ROOT} in file: ${filePath}`,
          );
        }
      } catch (error) {
        debugLogger.warn(
          `Failed to process file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to scan markdown files in extension directory ${extensionPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Perform variable replacement in all markdown and shell script files of the extension.
 * This runs at install time on the staged copy, so the substituted plugin root is the
 * final installed path and extension loads need no further rewriting.
 * @param extensionPath - The path to the extension directory to edit
 * @param pluginRoot - The installed path to substitute for ${CLAUDE_PLUGIN_ROOT}
 *
 * 日本語
 * 拡張機能内のすべての Markdown とシェルスクリプトで変数置換を行う。
 * インストール時にステージング（仮置き）コピーに対して実行されるので、埋め込まれるプラグインルートは
 * 最終的なインストール先パスになり、拡張機能の読み込み時に再度書き換える必要がない。
 * @param extensionPath の訳: 編集対象の拡張機能ディレクトリのパス
 * @param pluginRoot の訳: ${CLAUDE_PLUGIN_ROOT} の代わりに埋め込む、インストール先のパス
 * 【補足】Claude Code 向けに書かれたプラグインを Qwen Code で動かすための互換変換。変換内容:
 *   - Markdown: `${CLAUDE_PLUGIN_ROOT}` の置換、```! ... ``` ブロック → `!{...}`（シェル実行構文）、
 *     `.claude` ディレクトリ参照 → `.qwen`。
 *   - シェルスクリプト: トランスクリプト（会話履歴 JSON）の形式差を吸収する置換、`.claude` → `.qwen`。
 * 【補足】関数自体は同期（void を返す）だが、extensionManager.ts では `await` 付きで呼ばれている（害はない）。
 */
export function performVariableReplacement(
  extensionPath: string,
  pluginRoot = extensionPath,
): void {
  // Process markdown files
  // Markdown ファイルを処理する。
  const mdGlobPattern = '**/*.md';
  const mdGlobOptions = {
    cwd: extensionPath,
    nodir: true,
  };

  try {
    const mdFiles = glob.sync(mdGlobPattern, mdGlobOptions);

    for (const file of mdFiles) {
      const filePath = path.join(extensionPath, file);

      try {
        const content = fs.readFileSync(filePath, 'utf8');

        // Replace ${CLAUDE_PLUGIN_ROOT} with the actual extension path
        // ${CLAUDE_PLUGIN_ROOT} を実際の拡張機能パスに置き換える。
        const updatedContent = replacePluginRootToken(content, pluginRoot);

        // Replace Markdown shell syntax ```! ... ``` with system-recognized !{...} syntax
        // This regex finds code blocks with ! language identifier and captures their content
        //
        // 日本語
        // Markdown のシェル構文 ```! ... ``` を、システムが認識する !{...} 構文に置き換える。
        // この正規表現は言語識別子が ! のコードブロックを見つけ、その中身をキャプチャする。
        const syntaxUpdatedContent = updatedContent.replace(
          /```!(?:\s*\n)?([\s\S]*?)\n*```/g,
          '!{$1}',
        );

        // Replace references to ".claude" directory with ".qwen" in markdown files
        // Only match path references (e.g., ~/.claude/, $HOME/.claude, ./.claude/)
        // Avoid matching URLs, comments, or string literals containing .claude
        //
        // 日本語
        // Markdown ファイル内の ".claude" ディレクトリへの参照を ".qwen" に置き換える。
        // パス参照（例: ~/.claude/, $HOME/.claude, ./.claude/）だけにマッチさせ、
        // .claude を含む URL・コメント・文字列リテラルにはマッチさせないようにする。
        // 【補足】`.claude` の直後が `/` か行末（`$`）の場合のみ置換。ただし `g` フラグのみで `m` フラグが無いため、
        // `$` は「文字列全体の末尾」を意味する点に注意。
        const updatedMdContent = syntaxUpdatedContent.replace(
          /(\$\{?HOME\}?\/|~\/)?\.claude(\/|$)/g,
          '$1.qwen$2',
        );

        // Only write if content was actually changed
        // 内容が実際に変わった場合だけ書き込む。
        if (updatedMdContent !== content) {
          fs.writeFileSync(filePath, updatedMdContent, 'utf8');
          debugLogger.debug(
            `Updated variables, syntax, and .claude paths in file: ${filePath}`,
          );
        }
      } catch (error) {
        debugLogger.warn(
          `Failed to process file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to scan markdown files in extension directory ${extensionPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Process shell script files
  // シェルスクリプトファイルを処理する。
  const scriptGlobPattern = '**/*.sh';
  const scriptGlobOptions = {
    cwd: extensionPath,
    nodir: true,
  };

  try {
    const scriptFiles = glob.sync(scriptGlobPattern, scriptGlobOptions);

    for (const file of scriptFiles) {
      const filePath = path.join(extensionPath, file);

      try {
        const content = fs.readFileSync(filePath, 'utf8');

        // Replace references to "role":"assistant" with "type":"assistant" in shell scripts
        // シェルスクリプト内の "role":"assistant" への参照を "type":"assistant" に置き換える。
        // 【補足】Claude Code と Qwen Code ではトランスクリプト（会話記録 JSONL）のフィールド名が異なるため。
        const updatedScriptContent = content.replace(
          /"role":"assistant"/g,
          '"type":"assistant"',
        );

        // Replace transcript parsing logic to adapt to actual transcript structure
        // Change from .message.content | map(select(.type == "text")) to .message.parts | map(select(has("text")))
        //
        // 日本語
        // 実際のトランスクリプト構造に合わせて、解析ロジック（jq 式）を置き換える。
        // .message.content | map(select(.type == "text")) を .message.parts | map(select(has("text"))) に変更する。
        const adaptedScriptContent = updatedScriptContent.replace(
          /\.message\.content\s*\|\s*map\(select\(\.type\s*==\s*"text"\)\)/g,
          '.message.parts | map(select(has("text")))',
        );

        // Replace references to ".claude" directory with ".qwen" in shell scripts
        // Only match path references (e.g., ~/.claude/, $HOME/.claude, ./.claude/)
        // Avoid matching URLs, comments, or string literals containing .claude
        //
        // 日本語
        // シェルスクリプト内の ".claude" ディレクトリへの参照を ".qwen" に置き換える。
        // パス参照（例: ~/.claude/, $HOME/.claude, ./.claude/）だけにマッチさせ、
        // .claude を含む URL・コメント・文字列リテラルにはマッチさせないようにする。
        const finalScriptContent = adaptedScriptContent.replace(
          /(\$\{?HOME\}?\/|~\/)?\.claude(\/|$)/g,
          '$1.qwen$2',
        );

        // Only write if content was actually changed
        // 内容が実際に変わった場合だけ書き込む。
        if (finalScriptContent !== content) {
          fs.writeFileSync(filePath, finalScriptContent, 'utf8');
          debugLogger.debug(
            `Updated transcript format and replaced .claude with .qwen in shell script: ${filePath}`,
          );
        }
      } catch (error) {
        debugLogger.warn(
          `Failed to process shell script file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    debugLogger.warn(
      `Failed to scan shell script files in extension directory ${extensionPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
