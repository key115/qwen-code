/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DiscoveredMCPResource } from '../tools/mcp-client.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('RESOURCE_REGISTRY');

// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバーが `resources/list` で公開した
// リソース（ファイルやドキュメントなど URI で識別される読み取り可能データ）をメモリ上に保持するレジストリ。
// Config（packages/core/src/config/config.ts）が 1 インスタンスを生成し、getResourceRegistry() で公開する。
// 登録は packages/core/src/tools/mcp-client.ts の discoverResources() など MCP のリソース探索処理から、
// 削除・クリアは packages/core/src/tools/mcp-client-manager.ts や packages/core/src/tools/tool-registry.ts の
// サーバー切断/再探索時に行われる。

/**
 * Registry of resources discovered from MCP servers (`resources/list`).
 *
 * Mirrors `PromptRegistry` but keys entries by the `(serverName, uri)`
 * pair rather than by a bare name. A resource's identity is its URI
 * within a given server, and the read path (`ToolRegistry.readMcpResource`
 * → `McpClientManager.readResource`) is addressed by `(serverName, uri)`,
 * so two servers advertising the same URI must not collide. This differs
 * from `PromptRegistry`'s rename-on-collision strategy, which exists only
 * because prompts surface as uniquely-named slash commands.
 *
 * 日本語
 * MCP サーバーから（`resources/list` で）発見されたリソースのレジストリ。
 *
 * `PromptRegistry` と同様の構造だが、エントリは単なる名前ではなく `(serverName, uri)` の組をキーにする。
 * リソースの同一性は「あるサーバー内での URI」であり、読み取り経路（`ToolRegistry.readMcpResource`
 * → `McpClientManager.readResource`）も `(serverName, uri)` で指定されるため、同じ URI を公開する
 * 2 つのサーバーが衝突してはならない。これは `PromptRegistry` の「衝突時に名前を変える」戦略とは異なる。
 * あちらの戦略は、プロンプトが一意な名前のスラッシュコマンドとして表に出るためにだけ存在する。
 */
export class ResourceRegistry {
  private resources: Map<string, DiscoveredMCPResource> = new Map();

  private key(serverName: string, uri: string): string {
    // Join with an explicit NUL separator. A valid URI cannot contain a
    // raw NUL (RFC 3986), and server names (settings.json object keys)
    // effectively never do, so the composite key is collision-proof. A
    // printable separator such as a space would be unsafe: server names
    // are user-defined and may contain spaces, which could let
    // `"a b" + uri` collide with `"a" + "b uri"`.
    //
    // 日本語
    // 明示的な NUL 区切り文字で連結する。有効な URI は生の NUL を含み得ず（RFC 3986）、
    // サーバー名（settings.json のオブジェクトキー）も事実上含まないので、この複合キーは衝突しない。
    // スペースのような印字可能な区切り文字は危険: サーバー名はユーザー定義でスペースを含み得るため、
    // `"a b" + uri` が `"a" + "b uri"` と衝突しかねない。
    // 【補足】Java なら record のような複合キーを使う場面だが、JS の Map はオブジェクトキーを参照で比較するため、
    // 値で比較できる文字列キーに畳み込んでいる。
    return `${serverName}\u0000${uri}`;
  }

  /**
   * Registers (or replaces) a resource definition. Re-discovery of the
   * same `(serverName, uri)` overwrites the prior entry so a server that
   * mutates a resource's metadata propagates correctly.
   *
   * 日本語
   * リソース定義を登録（または置き換え）する。同じ `(serverName, uri)` を再発見した場合は既存エントリを
   * 上書きするので、サーバー側でリソースのメタデータが変わってもそれが正しく反映される。
   */
  registerResource(resource: DiscoveredMCPResource): void {
    const key = this.key(resource.serverName, resource.uri);
    if (this.resources.has(key)) {
      debugLogger.debug(
        `Resource "${resource.uri}" from "${resource.serverName}" already registered. Overwriting.`,
      );
    }
    this.resources.set(key, resource);
  }

  /**
   * Returns all registered resources, sorted by server then URI.
   *
   * 日本語
   * 登録済みの全リソースを、サーバー名 → URI の順でソートして返す。
   * 【補足】`a || b` は「前者が 0（同じサーバー）なら後者で比較」という二段ソートの定番イディオム。
   */
  getAllResources(): DiscoveredMCPResource[] {
    return Array.from(this.resources.values()).sort(
      (a, b) =>
        a.serverName.localeCompare(b.serverName) || a.uri.localeCompare(b.uri),
    );
  }

  /**
   * Returns the resources registered from a specific MCP server.
   *
   * 日本語
   * 指定した MCP サーバーから登録されたリソースを（URI 順で）返す。
   */
  getResourcesByServer(serverName: string): DiscoveredMCPResource[] {
    const serverResources: DiscoveredMCPResource[] = [];
    for (const resource of this.resources.values()) {
      if (resource.serverName === serverName) {
        serverResources.push(resource);
      }
    }
    return serverResources.sort((a, b) => a.uri.localeCompare(b.uri));
  }

  /**
   * Look up a single resource by its `(serverName, uri)` identity.
   *
   * 日本語
   * `(serverName, uri)` の組で 1 件のリソースを検索する。見つからなければ undefined。
   */
  getResource(
    serverName: string,
    uri: string,
  ): DiscoveredMCPResource | undefined {
    return this.resources.get(this.key(serverName, uri));
  }

  /**
   * Clears all resources from the registry.
   *
   * 日本語
   * レジストリから全リソースを消去する。
   */
  clear(): void {
    this.resources.clear();
  }

  /**
   * Removes all resources from a specific server.
   *
   * 日本語
   * 特定サーバー由来のリソースをすべて削除する（サーバー切断・再探索時に使う）。
   * 【補足】Map の反復中に delete しても JS 仕様上安全（Java の ConcurrentModificationException は起きない）。
   */
  removeResourcesByServer(serverName: string): void {
    for (const [key, resource] of this.resources.entries()) {
      if (resource.serverName === serverName) {
        this.resources.delete(key);
      }
    }
  }
}
