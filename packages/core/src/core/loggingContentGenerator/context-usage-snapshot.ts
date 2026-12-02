/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  ContentListUnion,
  ContentUnion,
  FunctionDeclaration,
  GenerateContentParameters,
  Part,
  PartUnion,
} from '@google/genai';
import * as path from 'node:path';
import type { Config } from '../../config/config.js';
import { getCustomSystemPrompt } from '../prompts.js';
import { computeThresholds } from '../../services/chatCompressionService.js';
import {
  estimateContentTokens,
  estimateContextTextTokens,
} from '../../services/tokenEstimation.js';
import { buildSkillLlmContent } from '../../tools/skill-utils.js';
import { DiscoveredMCPTool } from '../../tools/mcp-tool.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  EMPTY_AUTO_MEMORY_CATALOG,
  withoutAutoMemorySnapshots,
} from '../../memory/request-context.js';
import { ToolNames } from '../../tools/tool-names.js';
import {
  isValidContextUsage,
  type ContextUsageV1,
} from '../../telemetry/context-usage.js';

// 【補足】このファイルの役割: LLM へ送る直前のリクエスト（GenerateContentParameters）を
// 分解し、コンテキストウィンドウ（モデルが一度に扱えるトークン数）の内訳を「推定」する
// createContextUsageSnapshot() を提供する。内訳は次のカテゴリ:
//   システムプロンプト / 組み込みツール定義 / MCP ツール定義 / メモリ（QWEN.md 等・自動メモリ）/
//   スキル（Skill ツール定義 + 読み込み済みスキル本文）/ 会話メッセージ
// 結果は telemetry/context-usage.ts の ContextUsageV1 形式（テレメトリやコンテキスト使用量の
// 表示用）。呼び出し元は loggingContentGenerator.ts（リクエスト送信時のログ記録）。
// トークン数は実際のトークナイザではなく services/tokenEstimation.ts の概算なので
// `estimated: true` が付く。

// 【補足】以下 toPart / toContent / toContents は、@google/genai の「ゆるい」ユニオン型
// （文字列 / Part / Part[] / Content など様々な形を許す）を、扱いやすい Content[] に
// 正規化するヘルパー。Java のようなオーバーロードの代わりに、実行時の型判定で分岐する。
function toPart(part: PartUnion): Part {
  return typeof part === 'string' ? { text: part } : part;
}

// 【補足】`'parts' in content` は「プロパティ parts を持つか」で Content か Part かを
// 見分ける型ガード（in 演算子による型の絞り込み）。null の Part は除去する。
function toContent(content: ContentUnion): Content {
  if (Array.isArray(content)) {
    return { role: 'user', parts: content.map(toPart) };
  }
  if (typeof content === 'string') {
    return { role: 'user', parts: [{ text: content }] };
  }
  if ('parts' in content) {
    return {
      ...content,
      parts: content.parts?.filter((part) => part != null).map(toPart) ?? [],
    };
  }
  return { role: 'user', parts: [toPart(content as Part)] };
}

function toContents(contents: ContentListUnion): Content[] {
  return Array.isArray(contents)
    ? contents.map((content) => toContent(content))
    : [toContent(contents)];
}

// 【補足】リクエストに含まれるツール定義（functionDeclarations）を平坦な配列にして返す。
// 'tool' プロパティを持つ要素（関数宣言ではない、SDK の CallableTool 形式など【推測】）が
// 1 つでもあると正確に見積もれないため undefined を返し、スナップショット作成自体を諦める。
function requestFunctionDeclarations(
  request: GenerateContentParameters,
): FunctionDeclaration[] | undefined {
  const declarations: FunctionDeclaration[] = [];
  for (const tool of request.config?.tools ?? []) {
    if (typeof tool === 'object' && tool !== null && 'tool' in tool) {
      return undefined;
    }
    if (
      typeof tool === 'object' &&
      tool !== null &&
      'functionDeclarations' in tool &&
      Array.isArray(tool.functionDeclarations)
    ) {
      declarations.push(...tool.functionDeclarations);
    }
  }
  return declarations;
}

// 【補足】ツール定義のトークン数を 3 カテゴリに振り分ける。各定義を JSON 文字列化して概算し、
// - 名前が Skill ツール → skillTool
// - ツールレジストリ上で DiscoveredMCPTool（MCP サーバー由来）のインスタンス → mcpTools
// - それ以外 → builtinTools（組み込みツール）
function estimateToolCategories(
  request: GenerateContentParameters,
  config: Config,
):
  | {
      builtinTools: number;
      mcpTools: number;
      skillTool: number;
    }
  | undefined {
  let builtinTools = 0;
  let mcpTools = 0;
  let skillTool = 0;
  const registry = config.getToolRegistry();

  const declarations = requestFunctionDeclarations(request);
  if (!declarations) return undefined;
  for (const declaration of declarations) {
    const tokens = estimateContextTextTokens(JSON.stringify(declaration));
    if (declaration.name === ToolNames.SKILL) {
      skillTool += tokens;
    } else if (
      declaration.name &&
      registry.getTool(declaration.name) instanceof DiscoveredMCPTool
    ) {
      mcpTools += tokens;
    } else {
      builtinTools += tokens;
    }
  }

  return { builtinTools, mcpTools, skillTool };
}

// 【補足】システムプロンプトに埋め込まれたメモリ部分（ユーザーメモリ = QWEN.md 等の内容、
// 自動メモリ用プロンプト）を文字列一致で探して取り除き、そのトークン数を別集計する。
// 戻り値の systemInstruction は「メモリを除いた残り」で、これが system_prompt_tokens になる。
// 二重計上を防ぐための処理。
function extractMemoryTokens(
  systemInstruction: string,
  config: Config,
): { systemInstruction: string; memoryTokens: number } {
  let remaining = systemInstruction;
  let memoryTokens = 0;

  for (const configured of [
    config.getUserMemory(),
    config.getAutoMemoryPrompt(),
  ]) {
    const segment = configured.trim();
    if (!segment) continue;
    const index = remaining.indexOf(segment);
    if (index < 0) continue;
    remaining =
      remaining.slice(0, index) + remaining.slice(index + segment.length);
    memoryTokens += estimateContextTextTokens(segment);
  }

  return { systemInstruction: remaining, memoryTokens };
}

// 【補足】読み込み済みスキル本文の索引。
// - tokensByOutput: スキル本文（Skill ツールの出力文字列）→ 推定トークン数
// - outputByHeader: 本文の 1 行目（ヘッダー）→ 本文。同じヘッダーで本文が異なるものが
//   複数あれば曖昧なので undefined にする（誤マッチ防止）。
type LoadedSkillBodies = {
  tokensByOutput: Map<string, number>;
  outputByHeader: Map<string, string | undefined>;
};

function indexLoadedSkillBodies(outputs: Iterable<string>): LoadedSkillBodies {
  const tokensByOutput = new Map<string, number>();
  const outputByHeader = new Map<string, string | undefined>();
  for (const output of outputs) {
    if (tokensByOutput.has(output)) continue;
    tokensByOutput.set(output, estimateContextTextTokens(output));
    const lineEnd = output.indexOf('\n');
    const header = lineEnd < 0 ? output : output.slice(0, lineEnd);
    if (!outputByHeader.has(header)) {
      outputByHeader.set(header, output);
    } else if (outputByHeader.get(header) !== output) {
      outputByHeader.set(header, undefined);
    }
  }
  return { tokensByOutput, outputByHeader };
}

// 【補足】このセッションで読み込まれたスキル本文を集める。Skill ツールの実装は
// ダックタイピング（メソッドの存在を `in` と typeof で確認）で扱う。Skill ツールが無いか
// getLoadedSkillNames() を持たなければ空の索引を返す。持つ場合の優先順位は:
//   1. getLoadedSkillContents() があれば、それが返す実際の出力文字列を使う
//   2. なければ getLoadedSkillNames() とスキルマネージャのキャッシュから、
//      buildSkillLlmContent() で出力文字列を再構築する
// どちらも使えなければ空の索引を返す。
function loadedSkillBodies(config: Config): LoadedSkillBodies {
  const skillTool = config.getToolRegistry().getTool(ToolNames.SKILL);
  if (
    !skillTool ||
    !('getLoadedSkillNames' in skillTool) ||
    typeof skillTool.getLoadedSkillNames !== 'function'
  ) {
    return indexLoadedSkillBodies([]);
  }

  if (
    'getLoadedSkillContents' in skillTool &&
    typeof skillTool.getLoadedSkillContents === 'function'
  ) {
    return indexLoadedSkillBodies(
      skillTool.getLoadedSkillContents() as ReadonlySet<string>,
    );
  }

  const cachedSkills = config.getSkillManager()?.getCachedSkills();
  if (!cachedSkills) return indexLoadedSkillBodies([]);

  const loadedNames = skillTool.getLoadedSkillNames() as ReadonlySet<string>;
  const outputs: string[] = [];
  for (const skill of cachedSkills) {
    if (!loadedNames.has(skill.name)) continue;
    outputs.push(
      buildSkillLlmContent(path.dirname(skill.filePath), skill.body),
    );
  }
  return indexLoadedSkillBodies(outputs);
}

// 【補足】会話履歴中の Skill ツール応答（functionResponse.response.output）のうち、スキル本文に
// 当たる部分を「スキル」カテゴリへ付け替える。手順:
//   1. 出力が本文と完全一致すればその本文として扱う
//   2. 一致しなければヘッダー（1 行目）で候補を引き、出力が「候補本文 + 改行」で始まるなら
//      その候補として扱う（本文の後ろに追記がある場合）
//   3. マッチしたら本文のトークンを skillBodyTokens に加算し、output から本文部分を削った
//      コピーを作る（残りは messages_tokens として数えられる）
// 同じ本文を 2 回数えないよう、マッチした本文は索引から削除する。
// 変更が無い Content / 配列は元の参照をそのまま返し、無駄なコピーを避ける。
function attributeLoadedSkillBodies(
  contents: Content[],
  indexedBodies: LoadedSkillBodies,
): { contents: Content[]; skillBodyTokens: number } {
  if (indexedBodies.tokensByOutput.size === 0) {
    return { contents, skillBodyTokens: 0 };
  }

  let skillBodyTokens = 0;
  let contentsChanged = false;
  const attributedContents = contents.map((content) => {
    let partsChanged = false;
    const parts = content.parts?.map((part) => {
      const response = part.functionResponse;
      const output = response?.response?.['output'];
      if (response?.name !== ToolNames.SKILL || typeof output !== 'string') {
        return part;
      }
      let matchedOutput = output;
      let tokens = indexedBodies.tokensByOutput.get(output);
      if (tokens === undefined) {
        const lineEnd = output.indexOf('\n');
        const header = lineEnd < 0 ? output : output.slice(0, lineEnd);
        const candidate = indexedBodies.outputByHeader.get(header);
        if (candidate && output.startsWith(`${candidate}\n`)) {
          matchedOutput = candidate;
          tokens = indexedBodies.tokensByOutput.get(candidate);
        }
      }
      if (tokens === undefined) return part;

      indexedBodies.tokensByOutput.delete(matchedOutput);
      skillBodyTokens += tokens;
      partsChanged = true;
      return {
        ...part,
        functionResponse: {
          ...response,
          response: {
            ...response.response,
            output: output.slice(matchedOutput.length),
          },
        },
      };
    });
    if (!partsChanged) return content;
    contentsChanged = true;
    return { ...content, parts };
  });

  return {
    contents: contentsChanged ? attributedContents : contents,
    skillBodyTokens,
  };
}

// 【補足】コンテキスト使用量スナップショットを作る公開関数。
// 引数: request = 送信直前のリクエスト、config = 実行時設定（ツールレジストリ・メモリ等の参照用）、
//       contextWindowSize = モデルのコンテキストウィンドウのトークン数。
// 戻り値: ContextUsageV1。入力が不正、ツール定義を見積もれない、結果が検証を通らない
//         のいずれかなら undefined（ログ記録側はスナップショットなしで続行する）。
// 処理の流れ:
//   1. システムプロンプトからメモリ部分を分離
//   2. ツール定義をカテゴリ別に見積もり
//   3. 末尾のユーザーメッセージに付いた自動メモリのカタログ、および自動メモリの
//      スナップショット Part（partMetadata で印付け）をメモリ側へ計上し、会話から除外
//   4. Skill ツール応答中のスキル本文をスキル側へ付け替え
//   5. 自動圧縮（auto compaction）しきい値から、圧縮用に確保される予約トークン数を算出
export function createContextUsageSnapshot(
  request: GenerateContentParameters,
  config: Config,
  contextWindowSize: number,
): ContextUsageV1 | undefined {
  if (!Number.isSafeInteger(contextWindowSize) || contextWindowSize <= 0) {
    return undefined;
  }

  const systemText = getCustomSystemPrompt(request.config?.systemInstruction);
  const memory = extractMemoryTokens(systemText, config);
  const tools = estimateToolCategories(request, config);
  if (!tools) return undefined;
  const contents = toContents(request.contents);
  const catalog = config.getAutoMemoryContext?.() ?? '';
  const last = contents.at(-1);
  // 【補足】自動メモリのカタログは最後のユーザーメッセージの末尾 Part として付加される。
  // 空カタログ（EMPTY_AUTO_MEMORY_CATALOG）でなく、末尾 Part の text と完全一致する場合のみ
  // 「カタログあり」とみなす。`contents.at(-1)` は配列の末尾要素（負のインデックス指定）。
  const hasCatalog =
    catalog.length > 0 &&
    catalog !== EMPTY_AUTO_MEMORY_CATALOG &&
    last?.role === 'user' &&
    last.parts?.at(-1)?.text === catalog;
  const snapshotTokens = contents.reduce(
    (total, content) =>
      total +
      (content.parts ?? []).reduce(
        (tokens, part) =>
          tokens +
          (part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true
            ? estimateContextTextTokens(part.text ?? '')
            : 0),
        0,
      ),
    0,
  );
  const conversation = withoutAutoMemorySnapshots(
    hasCatalog
      ? [...contents.slice(0, -1), { ...last, parts: last.parts!.slice(0, -1) }]
      : contents,
  );
  const attributedSkills = attributeLoadedSkillBodies(
    conversation,
    loadedSkillBodies(config),
  );
  // 【補足】compaction_reserve_tokens = ウィンドウサイズ − 自動圧縮が発動するトークン数。
  // つまり「会話がここを超えたら圧縮される」までの余白として確保される量。
  const thresholds = computeThresholds(
    contextWindowSize,
    config.getAutoCompactThreshold(),
  );
  const snapshot: ContextUsageV1 = {
    version: 1,
    window_size_tokens: contextWindowSize,
    breakdown: {
      system_prompt_tokens: estimateContextTextTokens(memory.systemInstruction),
      builtin_tools_tokens: tools.builtinTools,
      mcp_tools_tokens: tools.mcpTools,
      memory_files_tokens:
        memory.memoryTokens +
        snapshotTokens +
        (hasCatalog ? estimateContextTextTokens(catalog) : 0),
      skills_tokens: tools.skillTool + attributedSkills.skillBodyTokens,
      messages_tokens: estimateContentTokens(attributedSkills.contents),
    },
    compaction_reserve_tokens: contextWindowSize - thresholds.auto,
    estimated: true,
  };

  return isValidContextUsage(snapshot) ? snapshot : undefined;
}
