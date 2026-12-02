/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveredMCPPrompt } from '../tools/mcp-client.js';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: MCP サーバーから発見（discover）されたプロンプトを名前で保持するレジストリ。
// packages/core/src/config/config.ts で 1 つ生成され（new PromptRegistry()）、
// packages/core/src/tools/mcp-client.ts のプロンプト発見処理が registerPrompt() で登録する。
// サーバーの切断・再接続時は tool-registry.ts / mcp-client-manager.ts が removePromptsByServer() で該当分を消す。
// CLI 側では ./mcp-prompts.ts 経由で一覧を取り、スラッシュコマンドとして公開される。

const debugLogger = createDebugLogger('PROMPT_REGISTRY');

export class PromptRegistry {
  // 【補足】キーはプロンプト名（衝突時は「サーバー名_プロンプト名」にリネームした名前）。
  private prompts: Map<string, DiscoveredMCPPrompt> = new Map();

  /**
   * Registers a prompt definition.
   *
   * 日本語
   * プロンプト定義を登録する。
   * 【補足】同名のプロンプトが既に登録済みなら、上書きせず `${serverName}_${name}` にリネームして登録する
   * （複数の MCP サーバーが同じ名前のプロンプトを提供しても両方使えるようにするため）。
   * `{ ...prompt, name: newName }` は元オブジェクトをコピーして name だけ差し替えたもの（元は変更しない）。
   * @param prompt - The prompt object containing schema and execution logic.（スキーマと実行ロジックを持つプロンプトオブジェクト）
   */
  registerPrompt(prompt: DiscoveredMCPPrompt): void {
    if (this.prompts.has(prompt.name)) {
      const newName = `${prompt.serverName}_${prompt.name}`;
      debugLogger.warn(
        `Prompt with name "${prompt.name}" is already registered. Renaming to "${newName}".`,
      );
      this.prompts.set(newName, { ...prompt, name: newName });
    } else {
      this.prompts.set(prompt.name, prompt);
    }
  }

  /**
   * Returns an array of all registered and discovered prompt instances.
   *
   * 日本語
   * 登録・発見済みの全プロンプトを配列で返す。
   * 【補足】名前順（localeCompare）にソートして返すため、表示順が登録順に依存しない。
   */
  getAllPrompts(): DiscoveredMCPPrompt[] {
    return Array.from(this.prompts.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  /**
   * Get the definition of a specific prompt.
   *
   * 日本語
   * 指定した名前のプロンプト定義を取得する（見つからなければ undefined）。
   */
  getPrompt(name: string): DiscoveredMCPPrompt | undefined {
    return this.prompts.get(name);
  }

  /**
   * Returns an array of prompts registered from a specific MCP server.
   *
   * 日本語
   * 特定の MCP サーバーから登録されたプロンプトを名前順の配列で返す。
   */
  getPromptsByServer(serverName: string): DiscoveredMCPPrompt[] {
    const serverPrompts: DiscoveredMCPPrompt[] = [];
    for (const prompt of this.prompts.values()) {
      if (prompt.serverName === serverName) {
        serverPrompts.push(prompt);
      }
    }
    return serverPrompts.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Clears all the prompts from the registry.
   *
   * 日本語
   * レジストリからすべてのプロンプトを削除する。
   */
  clear(): void {
    this.prompts.clear();
  }

  /**
   * Removes all prompts from a specific server.
   *
   * 日本語
   * 特定のサーバーのプロンプトをすべて削除する。
   * 【補足】JavaScript の Map は反復中の delete が安全（Java の ConcurrentModificationException のような例外は出ない）。
   */
  removePromptsByServer(serverName: string): void {
    for (const [name, prompt] of this.prompts.entries()) {
      if (prompt.serverName === serverName) {
        this.prompts.delete(name);
      }
    }
  }
}
