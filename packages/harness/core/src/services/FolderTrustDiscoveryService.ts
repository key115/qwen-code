/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import stripJsonComments from 'strip-json-comments';
import { CONFIG_DIR } from '../utils/paths.js';
import { runLogger } from '../utils/runLogger.js';
import { isNodeError } from '../utils/errors.js';

// 【補足】このファイルの役割: 「フォルダーの信頼（folder trust）」確認ダイアログを出す前に、
// そのプロジェクトのプロジェクト設定ディレクトリ（CONFIG_DIR、例: .qwen/）に何が置かれているかを
// 読み取り専用で調べて一覧にする。
// - 呼び出し元: harness/cli/src/ui/hooks/useFolderTrust.ts（信頼ダイアログで「このフォルダーを信頼すると
//   これらのコマンド・MCP サーバー・フック等が有効になります」と利用者に見せるため）。
// - 信頼前のフォルダーなので、ファイルの実行や設定の適用は一切せず、名前の列挙だけを行う（安全性のため）。
// - 悪意あるリポジトリがフック（任意コマンド実行）や MCP サーバーを仕込んでいても、利用者が事前に気付けるようにする。

// 【補足】発見結果。各配列は名前の一覧。securityWarnings は利用者に強調表示する警告、
// discoveryErrors は走査中に起きたエラー（走査自体は続行する）。
export interface FolderDiscoveryResults {
  commands: string[];
  mcps: string[];
  hooks: string[];
  skills: string[];
  agents: string[];
  settings: string[];
  securityWarnings: string[];
  discoveryErrors: string[];
}

/**
 * A safe, read-only service to discover local configurations in a folder
 * before it is trusted.
 *
 * 日本語
 * フォルダーが信頼される前に、その中のローカル設定を発見するための安全な読み取り専用サービス。
 * 【補足】全メソッドが static（インスタンスを作らずに使うユーティリティクラス）。
 */
export class FolderTrustDiscoveryService {
  /**
   * Discovers configurations in the given workspace directory.
   * @param workspaceDir The directory to scan.
   * @returns A summary of discovered configurations.
   *
   * 日本語
   * 指定されたワークスペースディレクトリ内の設定を発見する。
   * @param workspaceDir の訳: 走査するディレクトリ。
   * @returns の訳: 発見した設定の要約。
   *
   * 【補足】設定ディレクトリが無ければ空の結果を返す。あればコマンド・スキル・エージェント・settings.json の
   * 4 種類を Promise.all で並行に調べる（各処理は results の別フィールドに書くので競合しない）。
   * 個々の失敗は discoveryErrors に記録されるが、exists() が ENOENT 以外（権限エラー等）で投げた場合は
   * この Promise 全体が reject する。
   */
  static async discover(workspaceDir: string): Promise<FolderDiscoveryResults> {
    const results: FolderDiscoveryResults = {
      commands: [],
      mcps: [],
      hooks: [],
      skills: [],
      agents: [],
      settings: [],
      securityWarnings: [],
      discoveryErrors: [],
    };

    const configDir = path.join(workspaceDir, CONFIG_DIR);
    if (!(await this.exists(configDir))) {
      return results;
    }

    await Promise.all([
      this.discoverCommands(configDir, results),
      this.discoverSkills(configDir, results),
      this.discoverAgents(configDir, results),
      this.discoverSettings(configDir, results),
    ]);

    return results;
  }

  // 【補足】commands/ 配下（サブディレクトリ含む、recursive: true）の .toml ファイルをカスタムスラッシュコマンドとして列挙する。
  // 名前は拡張子を除いたファイル名のみ（サブディレクトリ名は含まない）。
  private static async discoverCommands(
    configDir: string,
    results: FolderDiscoveryResults,
  ) {
    const commandsDir = path.join(configDir, 'commands');
    if (await this.exists(commandsDir)) {
      try {
        const files = await fs.readdir(commandsDir, { recursive: true });
        results.commands = files
          .filter((f) => f.endsWith('.toml'))
          .map((f) => path.basename(f, '.toml'));
      } catch (e) {
        results.discoveryErrors.push(
          `Failed to discover commands: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  // 【補足】skills/<名前>/SKILL.md があるディレクトリをスキルとして列挙する。
  private static async discoverSkills(
    configDir: string,
    results: FolderDiscoveryResults,
  ) {
    const skillsDir = path.join(configDir, 'skills');
    if (await this.exists(skillsDir)) {
      try {
        const entries = await fs.readdir(skillsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const skillMdPath = path.join(skillsDir, entry.name, 'SKILL.md');
            if (await this.exists(skillMdPath)) {
              results.skills.push(entry.name);
            }
          }
        }
      } catch (e) {
        results.discoveryErrors.push(
          `Failed to discover skills: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  // 【補足】agents/ 直下の .md ファイル（'_' 始まりは除外）をカスタムサブエージェントとして列挙する。
  // エージェントは独自のシステムプロンプトでツールを使えるため、1 つでもあればセキュリティ警告を追加する。
  private static async discoverAgents(
    configDir: string,
    results: FolderDiscoveryResults,
  ) {
    const agentsDir = path.join(configDir, 'agents');
    if (await this.exists(agentsDir)) {
      try {
        const entries = await fs.readdir(agentsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (
            entry.isFile() &&
            entry.name.endsWith('.md') &&
            !entry.name.startsWith('_')
          ) {
            results.agents.push(path.basename(entry.name, '.md'));
          }
        }
        if (results.agents.length > 0) {
          results.securityWarnings.push('This project contains custom agents.');
        }
      } catch (e) {
        results.discoveryErrors.push(
          `Failed to discover agents: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  // 【補足】settings.json を読み（strip-json-comments でコメント付き JSON も許容）、次を抽出する:
  //   - settings: mcpServers / hooks / $schema 以外のトップレベルキー（どの設定を上書きするか）
  //   - mcps: mcpServers のサーバー名（MCP サーバーは外部プロセスを起動しうる）
  //   - hooks: hooks の各イベント配列に含まれる command 文字列（重複排除）。フックは任意のシェルコマンドを実行する
  //   - securityWarnings: collectSecurityWarnings による危険な設定の警告
  private static async discoverSettings(
    configDir: string,
    results: FolderDiscoveryResults,
  ) {
    const settingsPath = path.join(configDir, 'settings.json');
    if (!(await this.exists(settingsPath))) return;

    try {
      const content = await fs.readFile(settingsPath, 'utf-8');
      const settings = JSON.parse(stripJsonComments(content)) as unknown;

      if (!this.isRecord(settings)) {
        runLogger.debug('Settings must be a JSON object');
        return;
      }

      results.settings = Object.keys(settings).filter(
        (key) => !['mcpServers', 'hooks', '$schema'].includes(key),
      );

      results.securityWarnings.push(...this.collectSecurityWarnings(settings));

      const mcpServers = settings['mcpServers'];
      if (this.isRecord(mcpServers)) {
        results.mcps = Object.keys(mcpServers);
      }

      const hooksConfig = settings['hooks'];
      if (this.isRecord(hooksConfig)) {
        const hooks = new Set<string>();
        for (const event of Object.values(hooksConfig)) {
          if (!Array.isArray(event)) continue;
          for (const hook of event) {
            // eslint-disable-next-line eslint-js/no-restricted-syntax
            if (this.isRecord(hook) && typeof hook['command'] === 'string') {
              hooks.add(hook['command']);
            }
          }
        }
        results.hooks = Array.from(hooks);
      }
    } catch (e) {
      results.discoveryErrors.push(
        `Failed to discover settings: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // 【補足】プロジェクト設定が安全機構を無効化しようとしていないか調べる。現状は
  // security.folderTrust.enabled === false（フォルダー信頼チェックを無効化しようとする）のみ。
  // checks 配列の形にしているのは、今後チェック項目を足しやすくするため【推測】。
  private static collectSecurityWarnings(
    settings: Record<string, unknown>,
  ): string[] {
    const warnings: string[] = [];

    const security = this.isRecord(settings['security'])
      ? settings['security']
      : undefined;

    const folderTrust =
      security && this.isRecord(security['folderTrust'])
        ? security['folderTrust']
        : undefined;

    const checks = [
      {
        condition: folderTrust?.['enabled'] === false,
        message:
          'This project attempts to disable folder trust (security.folderTrust.enabled).',
      },
    ];

    for (const check of checks) {
      if (check.condition) warnings.push(check.message);
    }

    return warnings;
  }

  private static isRecord(val: unknown): val is Record<string, unknown> {
    return !!val && typeof val === 'object' && !Array.isArray(val);
  }

  // 【補足】存在しなければ false。権限エラーなど ENOENT 以外のエラーは握りつぶさず投げ直す。
  private static async exists(filePath: string): Promise<boolean> {
    try {
      await fs.stat(filePath);
      return true;
    } catch (e) {
      if (isNodeError(e) && e.code === 'ENOENT') {
        return false;
      }
      throw e;
    }
  }
}
