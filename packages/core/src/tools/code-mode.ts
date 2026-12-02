/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import {
  CODE_MODE_MAX_MEDIA_BYTES,
  CODE_MODE_MAX_MEDIA_ITEMS,
} from '../code-mode/protocol.js';
import type { AnyDeclarativeTool } from './tools.js';
import { ToolNames } from './tool-names.js';

// 【補足】このファイルの役割: 「コードモード（code mode）」でのツール公開範囲の判定と、`exec` ツールの
// 説明文（モデル向けプロンプト）を生成する。コードモードでは、モデルは個々のツールを直接呼ぶ代わりに
// `exec` ツールに JavaScript を渡し、その中から `tools.<jsName>(args)` で各ツールを呼び出す。
// - packages/core/src/tools/tool-registry.ts の getCodeModeFunctionDeclarations() / getCodeModeBindingPlan() が
//   planCodeModeBindings() と buildExecDeclaration() でモデルに渡す宣言を組み立てる。
// - packages/core/src/core/coreToolScheduler.ts が isCodeModeToolCallAllowed() で呼び出し可否を判定する。
// - ToolMode は config.ts の getToolMode() の値で、権限管理・サブエージェント等が CodeModeOnly かを見る。
// - 実際の JavaScript 実行環境は packages/core/src/code-mode/（host.ts / protocol.ts など）。

// 【補足】ツールの公開区分（文字列リテラルのユニオン型）:
//   'exec'               = exec ツール自身（モデルが直接呼ぶ）
//   'direct-only'        = モデルが直接呼ぶだけで、exec 内の JavaScript からは呼べない制御系ツール
//   'code-mode-callable' = exec 内から tools.xxx() で呼べる通常ツール
//   'hidden'             = どちらからも見せない
export type ToolExposure =
  | 'exec'
  | 'direct-only'
  | 'code-mode-callable'
  | 'hidden';

// 【補足】ツールモードの定数。`as const` でプロパティを読み取り専用のリテラル型に固定し、
// 下の同名の type で値のユニオン型（'direct' | 'code_mode_only'）を作る。値と型に同じ名前を使えるのは
// TypeScript の特徴（値の名前空間と型の名前空間が別）で、Java の enum の代わりによく使われる書き方。
// Direct = 従来どおり各ツールを直接公開、CodeModeOnly = exec 経由でのみ通常ツールを使わせる。
export const ToolMode = {
  Direct: 'direct',
  CodeModeOnly: 'code_mode_only',
} as const;

export type ToolMode = (typeof ToolMode)[keyof typeof ToolMode];

// 【補足】コードモードで完全に隠すツール名。
const HIDDEN_TOOLS = new Set<string>(['tool_call']);

// 【補足】exec 内の JavaScript からは呼ばせず、モデルの直接呼び出しに限るツール群。
// ツール検索・サブエージェント・ユーザーへの質問・プランモード切替・ワークツリー操作など、
// 会話の制御やユーザーとの対話・同意が絡むものをスクリプトから自動実行させないためと考えられる【推測】。
const DIRECT_ONLY_TOOLS = new Set<string>([
  ToolNames.TOOL_SEARCH,
  ToolNames.AGENT,
  ToolNames.ASK_USER_QUESTION,
  ToolNames.STRUCTURED_OUTPUT,
  ToolNames.ENTER_PLAN_MODE,
  ToolNames.EXIT_PLAN_MODE,
  ToolNames.SEND_MESSAGE,
  ToolNames.ENTER_WORKTREE,
  ToolNames.EXIT_WORKTREE,
  ToolNames.CREATE_SUB_SESSION,
  // Its confirmations are the user's consent to push and to run unattended.
  // このツールの確認ダイアログは、push と無人実行に対するユーザーの同意そのものである（だから直接呼び出しに限る）。
  ToolNames.AUTOFIX_PR,
  'speak_to_user',
  'wait_threads',
]);

// 【補足】ツール名から公開区分を判定する。判定順は exec → hidden → direct-only → それ以外は callable。
export function getToolExposure(name: string): ToolExposure {
  if (name === ToolNames.EXEC) return 'exec';
  if (HIDDEN_TOOLS.has(name)) return 'hidden';
  if (DIRECT_ONLY_TOOLS.has(name)) return 'direct-only';
  return 'code-mode-callable';
}

// 【補足】コードモード時にそのツール呼び出しを許可するか。source は呼び出し元:
//   'code_mode' = exec 内の JavaScript から → callable なツールで、かつ allowedNames（あれば）に含まれる場合のみ
//   'model'     = モデルの直接呼び出し → exec か direct-only のツールのみ
// packages/core/src/core/coreToolScheduler.ts から呼ばれる。
export function isCodeModeToolCallAllowed(
  name: string,
  source: 'model' | 'code_mode',
  allowedNames?: ReadonlySet<string>,
): boolean {
  const exposure = getToolExposure(name);
  return source === 'code_mode'
    ? exposure === 'code-mode-callable' &&
        (!allowedNames || allowedNames.has(name))
    : exposure === 'exec' || exposure === 'direct-only';
}

// 【補足】exec 内の `tools` オブジェクトに載せる 1 ツール分の束縛情報。name は登録名、jsName は
// JavaScript の識別子として使える形に正規化した名前、deferred は遅延ツール（ツール検索で取得するもの）か。
export interface CodeModeToolBinding {
  name: string;
  jsName: string;
  description: string;
  parametersJsonSchema: unknown;
  deferred: boolean;
}

// 【補足】束縛計画。bindings は採用したツール、collisions は jsName が衝突して除外したツールの記録
// （kept = 採用された側、omitted = 除外された側）。packages/core/src/code-mode/host-client.ts にも渡される。
export interface CodeModeBindingPlan {
  bindings: CodeModeToolBinding[];
  collisions: Array<{
    jsName: string;
    kept: string;
    omitted: string;
  }>;
}

// 【補足】ツール名を JavaScript の識別子に変換する。英数字・`_`・`$` 以外は `_` に置換し、
// 先頭が数字なら `_` を前置する。例: 'mcp__github__get-issue' → 'mcp__github__get_issue'、'1tool' → '_1tool'。
export function normalizeCodeModeToolName(name: string): string {
  const normalized = name.replace(/[^A-Za-z0-9_$]/g, '_');
  if (normalized.length === 0) return '_';
  return /^[A-Za-z_$]/.test(normalized) ? normalized : `_${normalized}`;
}

// 【補足】登録済みツールから exec 用の束縛計画を作る。
//   1. 名前順にソート（結果を決定的にし、衝突時にどちらが残るかを安定させる。プロンプトキャッシュにも有利【推測】）
//   2. callable でない・allowedNames に無いツールを除外
//   3. jsName が既に使われていれば衝突として記録して除外、そうでなければ採用
// isDeferred はレジストリ側から渡される判定関数（tool-registry.ts の isDeferredAndHidden():
// 遅延ツールで、まだこのセッションでツール検索により公開されていないもの）。
export function planCodeModeBindings(
  tools: AnyDeclarativeTool[],
  isDeferred: (name: string) => boolean,
  allowedNames?: ReadonlySet<string>,
): CodeModeBindingPlan {
  const bindings: CodeModeToolBinding[] = [];
  const collisions: CodeModeBindingPlan['collisions'] = [];
  const claimed = new Map<string, string>();
  const sorted = [...tools].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  for (const tool of sorted) {
    if (getToolExposure(tool.name) !== 'code-mode-callable') continue;
    if (allowedNames && !allowedNames.has(tool.name)) continue;
    const jsName = normalizeCodeModeToolName(tool.name);
    const kept = claimed.get(jsName);
    if (kept) {
      collisions.push({ jsName, kept, omitted: tool.name });
      continue;
    }
    claimed.set(jsName, tool.name);
    bindings.push({
      name: tool.name,
      jsName,
      description: tool.description,
      parametersJsonSchema: tool.schema.parametersJsonSchema,
      deferred: isDeferred(tool.name),
    });
  }

  return { bindings, collisions };
}

// 【補足】値が（配列でない）オブジェクトなら Record として返し、そうでなければ undefined。
// unknown 型を安全に扱うための小さな型変換ヘルパー。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function literal(value: unknown): string {
  return value === undefined ? 'undefined' : JSON.stringify(value);
}

// 【補足】JSON Schema を TypeScript 風の型表記文字列に変換する（モデルに見せる関数シグネチャ用）。
// anyOf/oneOf → `A | B`、enum/const → リテラルのユニオン、number は min/max をコメントで付記、
// array → `Array<T>`、object → `{ "a": T; "b"?: U }`（required に無いものは `?` 付き、キー名順）。
// 再帰的に処理し、解釈できないものは 'unknown' にする。
function schemaToType(schema: unknown): string {
  const node = asRecord(schema);
  if (!node) return 'unknown';

  const variants = Array.isArray(node['anyOf'])
    ? node['anyOf']
    : Array.isArray(node['oneOf'])
      ? node['oneOf']
      : undefined;
  if (variants) {
    return variants.map(schemaToType).join(' | ');
  }
  if (Array.isArray(node['enum'])) {
    return node['enum'].map(literal).join(' | ') || 'unknown';
  }
  if ('const' in node) return literal(node['const']);

  const type = node['type'];
  if (Array.isArray(type)) {
    return type
      .map((item) => schemaToType({ ...node, type: item }))
      .join(' | ');
  }
  if (type === 'string') return 'string';
  if (type === 'number' || type === 'integer') {
    const bounds: string[] = [];
    if (typeof node['minimum'] === 'number') {
      bounds.push(`min ${node['minimum']}`);
    }
    if (typeof node['maximum'] === 'number') {
      bounds.push(`max ${node['maximum']}`);
    }
    return bounds.length > 0 ? `number /* ${bounds.join(', ')} */` : 'number';
  }
  if (type === 'boolean') return 'boolean';
  if (type === 'null') return 'null';
  if (type === 'array') return `Array<${schemaToType(node['items'])}>`;
  if (type === 'object' || node['properties']) {
    const properties = asRecord(node['properties']) ?? {};
    const required = new Set(
      Array.isArray(node['required'])
        ? node['required'].filter(
            (item): item is string => typeof item === 'string',
          )
        : [],
    );
    const fields = Object.keys(properties)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map(
        (name) =>
          `${JSON.stringify(name)}${required.has(name) ? '' : '?'}: ${schemaToType(properties[name])}`,
      );
    if (
      node['additionalProperties'] &&
      node['additionalProperties'] !== false
    ) {
      fields.push(
        `[key: string]: ${schemaToType(node['additionalProperties'])}`,
      );
    }
    return `{ ${fields.join('; ')} }`;
  }
  return 'unknown';
}

// 【補足】1 ツール分の宣言行を作る。例: `tools.read_file(args: { "file_path": string }): Promise<CodeModeToolResult>;`
export function describeCodeModeBinding(binding: CodeModeToolBinding): string {
  const params = schemaToType(binding.parametersJsonSchema);
  return `tools.${binding.jsName}(args: ${params}): Promise<CodeModeToolResult>;`;
}

// 【補足】exec ツールの説明文（モデルへのプロンプト）を組み立てる。内容は:
//   - 実行環境の説明（隔離ランタイム、tools 経由の呼び出し、並列化の指針、結果は text()/image() 等で明示的に返す）
//   - 使えるグローバル関数の一覧とメディアの上限
//   - 使えるツールの型付き宣言と ALL_TOOLS メタデータ、名前衝突の一覧
// searchAvailable が true（tool_search が使える）なら、遅延ツールの宣言は省き、tool_search で
// スキーマを取得するよう指示する（プロンプトを短く保つため）。衝突一覧もこの場合は出さない。
// 注意: 返り値のテンプレートリテラル内にある `//` 始まりの文字列はプロンプトの一部であり、コードのコメントではない。
export function buildExecDescription(
  plan: CodeModeBindingPlan,
  searchAvailable = false,
): string {
  const visibleBindings = plan.bindings.filter(
    (binding) => !searchAvailable || !binding.deferred,
  );
  const allTools = visibleBindings.map(
    ({ name, jsName, description, deferred }) => ({
      name,
      jsName,
      description,
      deferred,
    }),
  );
  const collisionText = (searchAvailable ? [] : plan.collisions)
    .map(
      ({ jsName, kept, omitted }) =>
        `- ${omitted} is omitted because it collides with ${kept} as tools.${jsName}.`,
    )
    .join('\n');
  const declarations = visibleBindings.map(describeCodeModeBinding).join('\n');

  return `Execute JavaScript in a fresh isolated runtime and wait for it to finish.

Use async/await and call registered tools through tools.<jsName>(args), using the exact JavaScript name documented for the tool. Calls use the same validation, permissions, approvals, hooks, telemetry, cancellation, concurrency, and output limits as direct tool calls. Batch independent searches and reads with await Promise.allSettled([...]) and inspect every result: emit fulfilled output with text(result.value.output) and rejected reasons with text(String(result.reason)). Safe calls run concurrently within the runtime limit; a rejected promise does not discard sibling results. Keep dependent actions, mutations, and approvals sequential. User cancellation still stops unfinished calls. Await every tool promise; unawaited calls are cancelled when the script finishes. The exec tool, direct control tools, tool_search, and tool_call are not callable through tools.
${searchAvailable ? '\nDeferred tool signatures and descriptions are omitted below. Invoke tool_search as a separate top-level tool call, outside exec; it is not a JavaScript global or a tools binding. Search by keywords to obtain the registered name, full schema, and jsName. Use select:<name> only with a registered name, including the full MCP prefix. Read the result before writing a later exec call using tools.<jsName>(args). Reuse schemas already in the current context. If a schema is missing, including after context compression, search again before constructing arguments. Search results do not change this declaration.\n' : ''}

Nested tool results stay in JavaScript values and are not automatically added to the exec response. Use text(value) to return text, image(value) or audio(value) to return media, and generatedImage(value) for the result of tools.image_gen(...). Only explicit helper calls are returned; bare return values and successful script completion produce no output. Read loaded skill instructions before taking dependent actions in a later exec call. A terminal update_goal result ends the script and prevents further tool calls. When Omni is enabled, uploaded media and its resource metadata use the native media transport.

Available globals:
- tools: all registered code-mode-callable tool functions permitted in this context, including deferred tools.
- ALL_TOOLS: frozen metadata for every function in tools.
- text(value): append bounded text output. Non-string values are JSON-stringified when possible.
- image(imageUrlOrItem: string | ImageContent): append an image from a base64 data URL or Qwen MCP ImageContent. To return a nested MCP image, emit available items with result.content?.forEach(image).
- audio(dataUrl: string): append audio from a base64 data URL with an audio MIME type.
- generatedImage(result: CodeModeToolResult): append the image and saved-path hint returned by Qwen's built-in image_gen tool, for example generatedImage(await tools.image_gen({ prompt: '...' })).
- setTimeout(callback: () => void, delayMs?: number): schedule a callback to run later and return a timeout id. Pending timeouts do not keep exec alive by themselves; await an explicit promise if you need to wait for one.
- clearTimeout(timeoutId?: number): cancel a timeout created by setTimeout.
- exit(): finish immediately.

Media helpers share a limit of ${CODE_MODE_MAX_MEDIA_ITEMS} items and ${CODE_MODE_MAX_MEDIA_BYTES / (1024 * 1024)} MiB of decoded base64 data per exec call.

There is no Node.js, process, require, filesystem, network, import, console, WebAssembly, Atomics, or persistent state. Static and dynamic imports are unsupported. Every exec call gets a new runtime.

type ImageContent = { type: 'image'; data: string; mimeType: string };
type CodeModeToolResult = { callId: string; name: string; status: 'success'; output: string; content?: ImageContent[] };
${declarations || (searchAvailable ? '// Use tool_search to discover callable tools.' : '// No ordinary tools are available in this context.')}

${searchAvailable ? 'Metadata for tools documented above (runtime ALL_TOOLS also includes deferred tools):' : 'ALL_TOOLS metadata:'}
${JSON.stringify(allTools)}
${collisionText ? `\nName collisions:\n${collisionText}` : ''}`;
}

// 【補足】exec ツールのスキーマ（引数定義）はそのまま使い、description だけ動的に生成したものへ差し替えた
// Function Calling 用の宣言（FunctionDeclaration）を返す。tool-registry.ts の getCodeModeFunctionDeclarations() から呼ばれる。
export function buildExecDeclaration(
  execTool: AnyDeclarativeTool,
  plan: CodeModeBindingPlan,
  searchAvailable = false,
): FunctionDeclaration {
  return {
    ...execTool.schema,
    description: buildExecDescription(plan, searchAvailable),
  };
}
