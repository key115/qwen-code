/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolveCommandSettings } from '../../config/createCliSettingsService.js';
import { Command } from '@commander-js/extra-typings';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  runLogger,
  getErrorMessage,
  BRAND_CLI_NAME,
  BRAND_CLI_BIN,
  CONFIG_DIR,
  ENV_PROJECT_DIR,
} from '@qwen-code/core';

// 【補足】このファイルの役割: `qwen hooks migrate --from-claude` の実装。
// カレントディレクトリの .claude/settings.local.json（無ければ .claude/settings.json）から
// Claude Code のフック設定（hooks 節）を読み取り、この CLI のプロジェクト設定
// （CONFIG_DIR/settings.json の hooks.<イベント名>）へ書き込む。
// 呼び出し元: commands/hooks/index.ts（`hooks` コマンドに migrate サブコマンドとして登録）。
// 【注意: 実装との差異】コメント中の「Gemini 形式」は継承元プロジェクト（Gemini CLI）時代の
// 呼び名で、実際の移行先はこの CLI（BRAND_CLI_NAME）の設定形式である。
// フックとは、ツール実行前後などのイベントで任意のシェルコマンドを走らせる仕組み。

/**
 * Migrate a Claude Code hook configuration to Gemini format
 */
// Claude Code のフック 1 件の設定を Gemini 形式に移行する。
function migrateClaudeHook(claudeHook: unknown): unknown {
  if (!claudeHook || typeof claudeHook !== 'object') {
    return claudeHook;
  }

  // 【補足】移行するのは command / type / timeout だけで、それ以外の未知フィールドは捨てる。
  // command 中の $CLAUDE_PROJECT_DIR は、この CLI のプロジェクトディレクトリ環境変数名に置換する。
  // 置換に関数（`() => ...`）を使うのは、置換文字列中の `$` が `$&` 等の特殊パターンとして
  // 解釈されるのを避けるため。
  const hook = claudeHook as Record<string, unknown>;
  const migrated: Record<string, unknown> = {};

  // Map command field
  // command フィールドを対応付ける。
  if ('command' in hook) {
    migrated['command'] = (hook['command'] as string).replace(
      /\$CLAUDE_PROJECT_DIR/g,
      () => '$' + ENV_PROJECT_DIR,
    );
  }

  // Map type field
  // type フィールドを対応付ける。
  if ('type' in hook && hook['type'] === 'command') {
    migrated['type'] = 'command';
  }

  // Map timeout field (Claude uses seconds, Gemini uses seconds)
  // timeout フィールドを対応付ける。Claude と Gemini はどちらも秒単位。
  // eslint-disable-next-line eslint-js/no-restricted-syntax
  if ('timeout' in hook && typeof hook['timeout'] === 'number') {
    migrated['timeout'] = hook['timeout'];
  }

  return migrated;
}

/**
 * Migrate Claude Code hooks configuration to Gemini format
 */
// Claude Code のフック構成を Gemini 形式に移行する。
function migrateClaudeHooks(claudeConfig: unknown): Record<string, unknown> {
  if (!claudeConfig || typeof claudeConfig !== 'object') {
    return {};
  }

  // 【補足】入力の形: { hooks: { <イベント名>: [ { matcher?, sequential?, hooks: [ {type, command, timeout} ] } ] } }
  // 出力は hooks 節の中身（イベント名 → 定義配列）だけを返す。配列でないイベント値は無視する。
  const config = claudeConfig as Record<string, unknown>;
  const geminiHooks: Record<string, unknown> = {};

  // Check if there's a hooks section
  // hooks の節があるか確認する。
  const hooksSection = config['hooks'] as Record<string, unknown> | undefined;
  if (!hooksSection || typeof hooksSection !== 'object') {
    return {};
  }

  for (const [eventName, eventConfig] of Object.entries(hooksSection)) {
    // CC event names are natively supported — keep as-is
    // CC のイベント名にはそのまま対応しているため、変更せず使う。
    const geminiEventName = eventName;

    if (!Array.isArray(eventConfig)) {
      continue;
    }

    // Migrate each hook definition
    // 各フックの定義を移行する。
    const migratedDefinitions = eventConfig.map((def: unknown) => {
      if (!def || typeof def !== 'object') {
        return def;
      }

      const definition = def as Record<string, unknown>;
      const migratedDef: Record<string, unknown> = {};

      // Copy matcher (CC matchers are natively supported — keep as-is)
      // CC の matcher にはそのまま対応しているため、値を変えずにコピーする。
      if (
        'matcher' in definition &&
        // eslint-disable-next-line eslint-js/no-restricted-syntax
        typeof definition['matcher'] === 'string'
      ) {
        migratedDef['matcher'] = definition['matcher'];
      }

      // Copy sequential flag
      // sequential フラグをコピーする。
      if ('sequential' in definition) {
        migratedDef['sequential'] = definition['sequential'];
      }

      // Migrate hooks array
      // hooks 配列を移行する。
      if ('hooks' in definition && Array.isArray(definition['hooks'])) {
        migratedDef['hooks'] = definition['hooks'].map(migrateClaudeHook);
      }

      return migratedDef;
    });

    geminiHooks[geminiEventName] = migratedDefinitions;
  }

  return geminiHooks;
}

/**
 * Handle migration from Claude Code
 */
// Claude Code からの移行を処理する。
export async function handleMigrateFromClaude(): Promise<boolean> {
  const { SettingScope } = await import('../../config/settings.js');
  const stripJsonComments = (await import('strip-json-comments')).default;

  const workingDir = process.cwd();

  // Look for Claude settings in .claude directory
  // .claude ディレクトリで Claude の設定を探す。
  const claudeDir = path.join(workingDir, '.claude');
  const claudeSettingsPath = path.join(claudeDir, 'settings.json');
  const claudeLocalSettingsPath = path.join(claudeDir, 'settings.local.json');

  let claudeSettings: Record<string, unknown> | null = null;
  let sourceFile = '';

  // Try to read settings.local.json first, then settings.json
  // settings.local.json を先に試し、次に settings.json を読む。
  if (fs.existsSync(claudeLocalSettingsPath)) {
    sourceFile = claudeLocalSettingsPath;
    try {
      const content = fs.readFileSync(claudeLocalSettingsPath, 'utf-8');
      claudeSettings = JSON.parse(stripJsonComments(content)) as Record<
        string,
        unknown
      >;
    } catch (error) {
      runLogger.error(
        `Error reading ${claudeLocalSettingsPath}: ${getErrorMessage(error)}`,
      );
    }
  } else if (fs.existsSync(claudeSettingsPath)) {
    sourceFile = claudeSettingsPath;
    try {
      const content = fs.readFileSync(claudeSettingsPath, 'utf-8');
      claudeSettings = JSON.parse(stripJsonComments(content)) as Record<
        string,
        unknown
      >;
    } catch (error) {
      runLogger.error(
        `Error reading ${claudeSettingsPath}: ${getErrorMessage(error)}`,
      );
    }
  } else {
    runLogger.error(
      'No Claude Code settings found in .claude directory. Expected settings.json or settings.local.json',
    );
    return false;
  }

  if (!claudeSettings) {
    return false;
  }

  runLogger.log(`Found Claude Code settings in: ${sourceFile}`);

  // Migrate hooks
  // フックを移行する。
  const migratedHooks = migrateClaudeHooks(claudeSettings);

  if (Object.keys(migratedHooks).length === 0) {
    runLogger.log('No hooks found in Claude Code settings to migrate.');
    return true;
  }

  runLogger.log(
    `Migrating ${Object.keys(migratedHooks).length} hook event(s)...`,
  );

  // Load current settings
  // 現在の設定を読み込む。
  // 【補足】プロジェクトスコープの設定ファイルを編集し、イベントごとに hooks.<event> を
  // 丸ごと上書きする（既存の同名イベントの定義とはマージしない）。戻り値は保存成功かどうか。
  const settings = await resolveCommandSettings(workingDir);
  const saved = settings.mutateScope(SettingScope.Project, (editor) => {
    for (const [event, definitions] of Object.entries(migratedHooks)) {
      editor.set(['hooks', event], definitions);
    }
  });
  if (saved) {
    runLogger.log(
      `✓ Hooks successfully migrated to ${CONFIG_DIR}/settings.json`,
    );
    runLogger.log(
      `\nMigration complete! Please review the migrated hooks in ${CONFIG_DIR}/settings.json`,
    );
  } else {
    runLogger.error('Error saving migrated hooks: settings write failed');
  }
  return saved;
}

// 【補足】Commander の migrate サブコマンドを作る。--from-claude 指定時だけ移行を実行し、
// 成否を終了コード（成功 0 / 失敗 1）で返す。未指定なら使い方を表示して終了する。
export function createMigrateCommand(): Command {
  return new Command('migrate')
    .description(`Migrate hooks from Claude Code to ${BRAND_CLI_NAME}`)
    .option('--from-claude', 'Migrate from Claude Code hooks', false)
    .action(async (options) => {
      const { exitCli } = await import('../../utils/exitCli.js');
      if (options.fromClaude) {
        const saved = await handleMigrateFromClaude();
        await exitCli(saved ? 0 : 1);
        return;
      } else {
        runLogger.log(
          `Usage: ${BRAND_CLI_BIN} hooks migrate --from-claude\n\nMigrate hooks from Claude Code to ${BRAND_CLI_NAME} format.`,
        );
      }
      await exitCli();
    });
}
