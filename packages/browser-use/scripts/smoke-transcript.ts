/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen` CLI を `--output-format json` で実行したときのイベント配列（トランスクリプト）
// を解析する純粋関数群。scripts/smoke-qwen-saucedemo.ts がエージェントの最終報告や、
// node-repl MCP ツール（mcp__node-repl__js）の成功呼び出しを取り出して合否判定に使う。
// テストは scripts/smoke-transcript.test.ts。
// イベントは外部プロセスの JSON なので型は unknown とし、isRecord() で 1 段ずつ安全に絞り込む。

// 【補足】メインエージェント（サブエージェントではない = parent_tool_use_id が null/undefined）の
// assistant メッセージから text ブロックだけを集め、改行で連結して返す。
// `== null` は null と undefined の両方に一致する（=== との違いに注意）。
export function collectAssistantReport(events: unknown[]): string {
  return events
    .filter(
      (event) =>
        isRecord(event) &&
        event.type === 'assistant' &&
        event.parent_tool_use_id == null,
    )
    .flatMap((event) => {
      if (
        !isRecord(event) ||
        !isRecord(event.message) ||
        !Array.isArray(event.message.content)
      )
        return [];
      return event.message.content.filter(isRecord);
    })
    .filter((block) => block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

// 【補足】`value is Record<...>` は型ガード（type guard）。true を返した分岐では value の型が
// Record<string, unknown> に絞り込まれ、プロパティアクセスがコンパイルを通るようになる。
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface NodeReplCall {
  code: string;
  output: string;
}

// MCP tools are deferred, so the model usually reaches them through the
// tool_call bridge; each use is reported as the tool it invokes and that
// tool's arguments.
//
// 日本語
// MCP ツールは遅延（deferred）読み込みなので、モデルは通常 tool_call ブリッジ経由でそれらを
// 呼び出す。各呼び出しは「実際に呼ばれるツール名」と「そのツールの引数」として報告する。
// 【補足】`function*` はジェネレーター関数（Java の Iterator を手軽に書ける構文）。yield ごとに
// 1 件ずつ tool_use を返す。tool_call ブリッジ経由なら input.name / input.arguments を展開する。
function* toolUses(
  events: unknown[],
): Generator<{ id: unknown; name: unknown; input: unknown }> {
  for (const event of events) {
    if (!isRecord(event) || event.type !== 'assistant') continue;
    if (!isRecord(event.message) || !Array.isArray(event.message.content))
      continue;
    for (const block of event.message.content) {
      if (!isRecord(block) || block.type !== 'tool_use') continue;
      const input = block.input;
      yield block.name === 'tool_call' && isRecord(input)
        ? { id: block.id, name: input.name, input: input.arguments }
        : { id: block.id, name: block.name, input };
    }
  }
}

// 【補足】node-repl の js ツール呼び出しのうち成功したものを、(実行コード, 出力) の組で返す。
//   1. assistant 側の tool_use から id → code の対応表を作る
//   2. user 側の tool_result のうち is_error が false のものを id で突き合わせる
export function collectSuccessfulNodeReplCalls(
  events: unknown[],
): NodeReplCall[] {
  const codeById = new Map<string, string>();
  for (const { id, name, input } of toolUses(events)) {
    if (
      typeof id === 'string' &&
      name === 'mcp__node-repl__js' &&
      isRecord(input) &&
      typeof input.code === 'string'
    ) {
      codeById.set(id, input.code);
    }
  }
  const successful: NodeReplCall[] = [];
  for (const event of events) {
    if (!isRecord(event) || event.type !== 'user') continue;
    if (!isRecord(event.message) || !Array.isArray(event.message.content))
      continue;
    for (const block of event.message.content) {
      if (
        !isRecord(block) ||
        block.type !== 'tool_result' ||
        block.is_error !== false ||
        typeof block.tool_use_id !== 'string' ||
        typeof block.content !== 'string'
      ) {
        continue;
      }
      const code = codeById.get(block.tool_use_id);
      if (code !== undefined) successful.push({ code, output: block.content });
    }
  }
  return successful;
}

// The preloaded SDK loads its own dependencies. A run that registered a module
// directory would pass even if that stopped working, so it does not count.
//
// 日本語
// 事前読み込みされた SDK は自身の依存を自分で読み込む。モジュールディレクトリを登録した実行は、
// その仕組みが壊れていても合格してしまうため、成功として数えない。
// 【補足】エージェントが node_repl_add_node_module_dir を呼んだかどうかを判定する。
export function moduleDirectoryRegistrationRequested(
  events: unknown[],
): boolean {
  for (const { name } of toolUses(events)) {
    if (
      typeof name === 'string' &&
      name.endsWith('node_repl_add_node_module_dir')
    ) {
      return true;
    }
  }
  return false;
}
