/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが出したツール呼び出しブロックから「どの MCP サーバーのどのツールか」
// という元の識別情報（McpInfo）を取り出して保存する。
// MCP ツール名は正規化（非 ASCII 名はハッシュ化。mcp-names.ts 参照）されているため、MCP サーバーとの接続が
// 切れた後では名前から元のサーバー名・ツール名を復元できない。そこで実行前に識別情報を控えておく。
// 呼び出し元: packages/harness/core/src/event-bus/llm/inference-round.ts, result-assembly.ts。
import type { Config } from '../../config/config.js';
import type { McpInfo } from './mcp-tool.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import { MCP_CALL_TOOL_NAME } from '../../tools/mcp-lazy/constants.js';
import { getOriginalToolName } from '../../utils/tool-name-utils.js';

// 【補足】処理の流れ:
//   1. 既に capturedIdentities（ツール呼び出し ID → McpInfo のキャッシュ）にあればそのコピーを返す
//   2. 遅延発見（lazy discovery）経由の呼び出し（MCP_CALL_TOOL_NAME）なら、input.toolName から MCP クライアントマネージャーで引く
//   3. それ以外はツールレジストリから該当ツールを引き、mcpInfo を持っていれば（=MCP ツールなら）それを使う
//   4. 名前がすべて ASCII なら後から復元できるので保存せず undefined を返す。非 ASCII を含むときだけキャッシュして返す
// `{ ...captured }` はスプレッド構文によるシャローコピーで、呼び出し側が書き換えてもキャッシュが壊れないようにしている。
/** 执行前保存 MCP 原始身份；模型工具块只携带标准调用数据。 （実行前に MCP の元の識別情報を保存する。モデルのツールブロックは標準的な呼び出しデータしか持たないため） */
export function captureMcpToolIdentity(
  block: ModelToolUseBlock,
  config: Config | undefined,
  capturedIdentities?: Map<string, McpInfo>,
): McpInfo | undefined {
  const captured = capturedIdentities?.get(block.id);
  if (captured) return { ...captured };
  if (!config) return undefined;
  const name = getOriginalToolName(block.name);
  const lazyToolName = block.input['toolName'];
  let identity: McpInfo | undefined;
  if (name === MCP_CALL_TOOL_NAME && typeof lazyToolName === 'string') {
    const entry = config
      .getMcpClientManager?.()
      ?.getLazyDiscoveredMcpToolByQualifiedName(lazyToolName);
    if (entry)
      identity = { serverName: entry.serverName, toolName: entry.toolName };
  } else {
    const tool = config.getToolRegistry?.()?.getTool(name);
    // 【補足】`'mcpInfo' in tool` はプロパティの存在チェックで、TypeScript ではこれが型の絞り込み（型ガード）としても働く。
    // 下の typeof チェックの連続も、unknown な値を安全に { serverName: string; toolName: string } として扱うための型ガード。
    if (tool && 'mcpInfo' in tool) {
      const info = tool.mcpInfo;
      if (
        info !== null &&
        typeof info === 'object' &&
        'serverName' in info &&
        typeof info.serverName === 'string' &&
        'toolName' in info &&
        typeof info.toolName === 'string'
      ) {
        identity = { serverName: info.serverName, toolName: info.toolName };
      }
    }
  }
  // ASCII 名称可直接回放；非 ASCII 名称在断连后无法由哈希还原。
  //
  // 日本語
  // ASCII の名前はそのまま再生（replay）できる。非 ASCII の名前は、切断後にハッシュから元に戻せない。
  if (!identity || !/[^\p{ASCII}]/u.test(identity.serverName + identity.toolName))
    return undefined;
  capturedIdentities?.set(block.id, { ...identity });
  return { ...identity };
}
