/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: context-usage-snapshot.ts の createContextUsageSnapshot() の単体テスト。
// この関数は LLM へ送る直前のリクエストを「システムプロンプト / 組み込みツール / MCP ツール /
// メモリ / スキル / 会話メッセージ」に分解してトークン数を推定し、テレメトリ用の
// ContextUsageV1 を作る（呼び出し元は loggingContentGenerator.ts）。
// ここでは主に次を検証する:
//   - 各カテゴリへの振り分けが正確で、同じ内容を二重計上しないこと
//   - スキル本文（Skill ツールの出力）を、条件を満たす場合だけ「スキル」側へ付け替えること
//   - 自動メモリのカタログ / スナップショットを「メモリ」側に正しく計上すること
//   - 見積もれない入力（CallableTool、不正なウィンドウサイズ）では undefined を返すこと
// Config は本物を使わず、必要なメソッドだけを持つオブジェクトをキャストした簡易スタブで代用する。
import { describe, expect, it, vi } from 'vitest';
import type {
  CallableTool,
  Content,
  FunctionDeclaration,
  GenerateContentParameters,
} from '@google/genai';
import type { Config } from '../../config/config.js';
import { computeThresholds } from '../../services/chatCompressionService.js';
import {
  estimateContentTokens,
  estimateContextTextTokens,
} from '../../services/tokenEstimation.js';
import type { SkillConfig } from '../../skills/types.js';
import { DiscoveredMCPTool } from '../../tools/mcp-tool.js';
import { buildSkillLlmContent } from '../../tools/skill-utils.js';
import { ToolNames } from '../../tools/tool-names.js';
import { serializeContextUsage } from '../../telemetry/context-usage.js';
import { convertToFunctionResponse } from '../coreToolScheduler.js';
import { appendAdditionalContext } from '../toolHookTriggers.js';
import {
  appendAutoMemorySnapshot,
  EMPTY_AUTO_MEMORY_CATALOG,
  getAutoMemorySnapshot,
} from '../../memory/request-context.js';
import { createContextUsageSnapshot } from './context-usage-snapshot.js';
import {
  content,
  fnResponse,
  userText,
} from '../../test-utils/model-fixtures.js';

// 【補足】テスト用の最小限の Config スタブを作る。createContextUsageSnapshot が参照する
// getUserMemory / getAutoMemoryPrompt / getAutoMemoryContext / getAutoCompactThreshold /
// getToolRegistry / getSkillManager だけを実装し、`as unknown as Config` で型を合わせる
// （TypeScript の二段キャスト。構造が合わない型への強制変換で、Java のダウンキャストより緩い）。
// Skill ツールのスタブは常にレジストリに登録される。loadedSkillContents を渡したときだけ
// getLoadedSkillContents() を生やすのは、本体がそのメソッドの有無で処理を切り替える
// （有れば実出力を使い、無ければスキルキャッシュから再構築する）ため。
// listSkills はモックで、本体が非同期のスキル一覧取得を呼ばないことの確認に使う。
function createConfig(options?: {
  userMemory?: string;
  autoMemory?: string;
  autoMemoryContext?: string;
  cachedSkills?: SkillConfig[] | null;
  loadedSkillNames?: ReadonlySet<string>;
  loadedSkillContents?: ReadonlySet<string>;
  tools?: Map<string, unknown>;
  listSkills?: ReturnType<typeof vi.fn>;
  autoCompactThreshold?: number;
}): Config {
  const listSkills = options?.listSkills ?? vi.fn();
  const skillTool = {
    getLoadedSkillNames: () => options?.loadedSkillNames ?? new Set<string>(),
    ...(options?.loadedSkillContents === undefined
      ? {}
      : {
          getLoadedSkillContents: () => options.loadedSkillContents,
        }),
  };
  const tools = new Map(options?.tools ?? []);
  tools.set(ToolNames.SKILL, skillTool);

  return {
    getUserMemory: () => options?.userMemory ?? '',
    getAutoMemoryPrompt: () => options?.autoMemory ?? '',
    getAutoMemoryContext: () => options?.autoMemoryContext ?? '',
    getAutoCompactThreshold: () => options?.autoCompactThreshold,
    getToolRegistry: () => ({
      getTool: (name: string) => tools.get(name),
    }),
    getSkillManager: () => ({
      getCachedSkills: () => options?.cachedSkills ?? null,
      listSkills,
    }),
  } as unknown as Config;
}

function skillConfig(): SkillConfig {
  return {
    name: 'example-skill',
    description: 'Example',
    level: 'project',
    filePath: '/skills/example-skill/SKILL.md',
    body: '# Example body',
  };
}

/** The loaded output of `skillConfig()` (same path and body). （`skillConfig()` を読み込んだときの出力。パスと本文は同じ） */
const LOADED_OUTPUT = buildSkillLlmContent(
  '/skills/example-skill',
  '# Example body',
);

/** A user turn of Skill function responses carrying `outputs`. （`outputs` を持つ Skill の関数応答（functionResponse）からなる user ターン） */
const skillTurn = (...outputs: unknown[]): Content =>
  content(
    'user',
    ...outputs.map((output) => fnResponse(ToolNames.SKILL, { output })),
  );

// 【補足】contents（と任意の config）から GenerateContentParameters を組み立てるヘルパー。
// `...(config ? { config } : {})` は config があるときだけプロパティを足すスプレッド構文の定番パターン。
const requestOf = (
  contents: Content[],
  config?: GenerateContentParameters['config'],
): GenerateContentParameters => ({
  model: 'test-model',
  contents,
  ...(config ? { config } : {}),
});

/** Snapshots `contents` in a 200k window and checks the Skill tokens are
 * exactly `skillsTokens` while messages estimate as `messages`.
 *
 * 日本語
 * `contents` を 200k トークンのウィンドウでスナップショット化し、スキルのトークン数が
 * ちょうど `skillsTokens` で、メッセージのトークン数が `messages` の推定値と等しいことを確認する。
 * 【補足】「スキル本文を付け替えた後の会話」を期待値 `messages` として明示的に渡す形にしている。 */
function expectSplit(
  contents: Content[],
  config: Config,
  skillsTokens: number,
  messages: Content[],
) {
  const snapshot = createContextUsageSnapshot(
    requestOf(contents),
    config,
    200_000,
  );
  expect(snapshot?.breakdown.skills_tokens).toBe(skillsTokens);
  expect(snapshot?.breakdown.messages_tokens).toBe(
    estimateContentTokens(messages),
  );
}

describe('createContextUsageSnapshot', () => {
  // 【補足】全カテゴリをまとめて検証する代表テスト。
  // - systemInstruction からユーザーメモリ・自動メモリの部分を取り除いた残りが system_prompt_tokens
  // - read_file は組み込み、Skill 宣言はスキル、レジストリ上で DiscoveredMCPTool の宣言は MCP に振り分け
  // - 会話中の Skill 出力のうち本文と一致する 1 つ目だけをスキル側へ付け替え（output は '' になる）、
  //   2 つ目の 'Skill already loaded' はメッセージ側に残る
  // - compaction_reserve_tokens は ウィンドウ − 自動圧縮しきい値
  // さらに、非同期の listSkills を呼ばないこと、シリアライズ結果にスキルのパスや名前
  // （個人情報になり得る値）が漏れないことも確認している。
  it('attributes exact memory, tools, and the first loaded Skill body', () => {
    const skill = skillConfig();
    const mcpTool = new DiscoveredMCPTool(
      {} as CallableTool,
      'server',
      'search',
      'Search',
      { type: 'object', properties: {} },
    );
    const builtinDeclaration: FunctionDeclaration = {
      name: 'read_file',
      description: 'Read a file',
      parametersJsonSchema: { type: 'object' },
    };
    const skillDeclaration: FunctionDeclaration = {
      name: ToolNames.SKILL,
      description: 'Load a skill',
      parametersJsonSchema: { type: 'object' },
    };
    const mcpDeclaration = mcpTool.schema;
    const contents: Content[] = [
      userText('hello'),
      skillTurn(LOADED_OUTPUT, 'Skill already loaded'),
    ];
    const listSkills = vi.fn();
    const config = createConfig({
      userMemory: ' Project memory ',
      autoMemory: 'Auto memory\n',
      cachedSkills: [skill],
      loadedSkillNames: new Set([skill.name]),
      tools: new Map([[mcpTool.name, mcpTool]]),
      listSkills,
      autoCompactThreshold: 0.5,
    });
    const request = requestOf(contents, {
      systemInstruction:
        'Base prompt\n\n---\n\nProject memory\n\n---\n\nAuto memory',
      tools: [
        {
          functionDeclarations: [
            builtinDeclaration,
            skillDeclaration,
            mcpDeclaration,
          ],
        },
      ],
    });

    const snapshot = createContextUsageSnapshot(request, config, 100_000);

    expect(snapshot).toEqual({
      version: 1,
      window_size_tokens: 100_000,
      breakdown: {
        system_prompt_tokens: estimateContextTextTokens(
          'Base prompt\n\n---\n\n\n\n---\n\n',
        ),
        builtin_tools_tokens: estimateContextTextTokens(
          JSON.stringify(builtinDeclaration),
        ),
        mcp_tools_tokens: estimateContextTextTokens(
          JSON.stringify(mcpDeclaration),
        ),
        memory_files_tokens:
          estimateContextTextTokens('Project memory') +
          estimateContextTextTokens('Auto memory'),
        skills_tokens:
          estimateContextTextTokens(JSON.stringify(skillDeclaration)) +
          estimateContextTextTokens(LOADED_OUTPUT),
        messages_tokens: estimateContentTokens([
          contents[0]!,
          content(
            'user',
            fnResponse(ToolNames.SKILL, { output: '' }),
            contents[1]!.parts![1]!,
          ),
        ]),
      },
      compaction_reserve_tokens: 100_000 - computeThresholds(100_000, 0.5).auto,
      estimated: true,
    });
    expect(listSkills).not.toHaveBeenCalled();
    expect(serializeContextUsage(snapshot)).not.toContain('/skills/');
    expect(serializeContextUsage(snapshot)).not.toContain('example-skill');
  });

  // 【補足】ツールが CallableTool（宣言を得るのに非同期呼び出しが必要な形式）の場合、
  // 同期処理の中で await できないので見積もりを諦めて undefined を返し、tool() 自体も呼ばないこと。
  it('omits the snapshot rather than resolving a CallableTool asynchronously', () => {
    const tool = vi.fn().mockResolvedValue({
      functionDeclarations: [{ name: 'callable_decl' }],
    });
    const request = requestOf([], {
      tools: [{ tool } as unknown as CallableTool],
    });

    expect(
      createContextUsageSnapshot(request, createConfig(), 100_000),
    ).toBeUndefined();
    expect(tool).not.toHaveBeenCalled();
  });

  // 【補足】同じスキル本文が 2 回出てきても、スキル側に計上するのは 1 回分だけ（二重計上防止）で、
  // 2 つ目はメッセージ側に残ることを確認する。
  it('keeps unmatched and duplicate Skill outputs in messages', () => {
    const skill = skillConfig();
    const contents = [skillTurn(LOADED_OUTPUT, LOADED_OUTPUT)];
    expectSplit(
      contents,
      createConfig({
        cachedSkills: [skill],
        loadedSkillNames: new Set([skill.name]),
      }),
      estimateContextTextTokens(LOADED_OUTPUT),
      [
        content(
          'user',
          fnResponse(ToolNames.SKILL, { output: '' }),
          contents[0]!.parts![1]!,
        ),
      ],
    );
  });

  // 【補足】スキルファイルが読み込み後に編集されキャッシュの本文が変わっても、
  // getLoadedSkillContents() が返す「実際に送った出力」で照合するので正しく付け替えられること。
  it('attributes the immutable loaded output after the Skill cache changes', () => {
    const loadedSkill = skillConfig();
    const editedSkill = { ...loadedSkill, body: '# Edited body' };
    expectSplit(
      [skillTurn(LOADED_OUTPUT)],
      createConfig({
        cachedSkills: [editedSkill],
        loadedSkillNames: new Set([loadedSkill.name]),
        loadedSkillContents: new Set([LOADED_OUTPUT]),
      }),
      estimateContextTextTokens(LOADED_OUTPUT),
      [skillTurn('')],
    );
  });

  // 【補足】フック（toolHookTriggers.ts の appendAdditionalContext）が Skill 出力の末尾に追加の文脈を
  // 足した場合、先頭の本文部分だけをスキル側に計上し、追記された部分はメッセージ側に残すこと。
  // 実際のツール応答変換（coreToolScheduler.ts の convertToFunctionResponse）を通して本物の形を作っている。
  it('attributes a retained Skill body while leaving an appended hook suffix in messages', () => {
    const responseParts = convertToFunctionResponse(
      ToolNames.SKILL,
      'skill-call',
      appendAdditionalContext([{ text: LOADED_OUTPUT }], 'hook context'),
    );
    const output = responseParts[0]?.functionResponse?.response?.['output'];
    expect(typeof output).toBe('string');
    const hookSuffix = (output as string).slice(LOADED_OUTPUT.length);

    expectSplit(
      [skillTurn(output)],
      createConfig({ loadedSkillContents: new Set([LOADED_OUTPUT]) }),
      estimateContextTextTokens(LOADED_OUTPUT),
      [skillTurn(hookSuffix)],
    );
  });

  // 【補足】出力が大きすぎて切り詰められた（truncated）場合や、ファイルに退避された（persisted）場合は
  // 本文と一致しないので、スキルとしては 0 トークン・全量をメッセージ側として扱うこと。
  // it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s に 1 列目が入る。
  it.each([
    ['truncated', 'Tool output was too large and has been truncated\npreview'],
    ['persisted', '<persisted-output>\npreview\n</persisted-output>'],
  ])('keeps a %s Skill output in messages', (_, transformedOutput) => {
    const contents = [skillTurn(transformedOutput)];
    expectSplit(
      contents,
      createConfig({ loadedSkillContents: new Set([LOADED_OUTPUT]) }),
      0,
      contents,
    );
  });

  // 【補足】スキルキャッシュが未構築（null）なら非同期の listSkills で取得しに行かず、スキル 0 として扱うこと。
  // また設定上ユーザーメモリがあっても、実際の systemInstruction に含まれていなければメモリ 0 とすること
  // （「設定」ではなく「実際に送るリクエスト」に基づいて数える）。
  it('uses only committed Skill cache data and exact in-request memory', () => {
    const listSkills = vi.fn();
    const request = requestOf([skillTurn('not indexed on a cold cache')], {
      systemInstruction: 'Base prompt',
    });
    const config = createConfig({
      userMemory: 'configured but absent',
      cachedSkills: null,
      loadedSkillNames: new Set(['example-skill']),
      listSkills,
    });

    const snapshot = createContextUsageSnapshot(request, config, 200_000);

    expect(snapshot?.breakdown.system_prompt_tokens).toBe(
      estimateContextTextTokens('Base prompt'),
    );
    expect(snapshot?.breakdown.memory_files_tokens).toBe(0);
    expect(snapshot?.breakdown.skills_tokens).toBe(0);
    expect(snapshot?.breakdown.messages_tokens).toBe(
      estimateContentTokens(request.contents as Content[]),
    );
    expect(listSkills).not.toHaveBeenCalled();
  });

  // 【補足】ウィンドウサイズが 0 や NaN のような不正値なら undefined を返すこと。
  it('omits an invalid context window', () => {
    const request = requestOf([]);
    expect(
      createContextUsageSnapshot(request, createConfig(), 0),
    ).toBeUndefined();
    expect(
      createContextUsageSnapshot(request, createConfig(), Number.NaN),
    ).toBeUndefined();
  });
});

// 【補足】自動メモリ（auto memory）関連のトークンを「メモリ」側に正しく振り分けるかを検証するグループ。
// 自動メモリは memory/request-context.ts の仕組みで、会話中にスナップショット Part
// （partMetadata で印付け）や、最後のユーザーメッセージ末尾のカタログとして注入される。
describe('memory attribution', () => {
  // 【補足】スナップショット Part が複数あっても各 1 回ずつメモリに計上し、ユーザーが偶然同じテキストを
  // 入力した通常メッセージはメモリ扱いしないこと。また入力 contents を破壊的に変更しないこと
  // （structuredClone で取った元のコピーと比較）。
  it('counts every retained snapshot once without classifying identical user text as memory', () => {
    const first = getAutoMemorySnapshot([], 'catalog A')!;
    const contents: Content[] = [userText(first.text!)];
    appendAutoMemorySnapshot(contents, first);
    contents.push(
      { role: 'model', parts: [{ text: 'answer' }] },
      userText('next'),
    );
    const second = getAutoMemorySnapshot(contents, 'catalog B')!;
    appendAutoMemorySnapshot(contents, second);
    const original = structuredClone(contents);
    const snapshot = createContextUsageSnapshot(
      requestOf(contents),
      createConfig({ autoMemoryContext: 'catalog B' }),
      100000,
    )!;
    expect(snapshot.breakdown.memory_files_tokens).toBe(
      estimateContextTextTokens(first.text!) +
        estimateContextTextTokens(second.text!),
    );
    expect(snapshot.breakdown.messages_tokens).toBe(
      estimateContentTokens([
        userText(first.text!),
        contents[1],
        userText('next'),
      ]),
    );
    expect(contents).toEqual(original);
  });
  // 【補足】空カタログを表す番兵値（EMPTY_AUTO_MEMORY_CATALOG）と同じテキストは
  // カタログとみなさず、ユーザーのメッセージとして数えること。
  it('attributes text matching the empty catalog sentinel to the user', () => {
    const contents = [userText(EMPTY_AUTO_MEMORY_CATALOG)];
    const snapshot = createContextUsageSnapshot(
      requestOf(contents, { systemInstruction: 'policy' }),
      createConfig({
        autoMemory: 'policy',
        autoMemoryContext: EMPTY_AUTO_MEMORY_CATALOG,
      }),
      100000,
    )!;
    expect(snapshot.breakdown.memory_files_tokens).toBe(
      estimateContextTextTokens('policy'),
    );
    expect(snapshot.breakdown.messages_tokens).toBe(
      estimateContentTokens(contents),
    );
  });

  // 【補足】最後のユーザーメッセージ末尾に注入されたカタログだけをメモリとして数え、それより前に
  // ユーザーが送った同一テキストはメッセージとして残すこと。末尾にカタログが無い場合（withoutTail）は
  // カタログ分を数えないことも確認する。
  it('counts only the injected final catalog as memory, preserving prior identical user text', () => {
    const catalog = 'current catalog';
    const config = createConfig({
      autoMemory: 'policy',
      autoMemoryContext: catalog,
    });
    const conversation: Content[] = [
      userText(catalog),
      { role: 'model', parts: [{ text: 'answer' }] },
      userText('question'),
    ];
    const contents = [
      ...conversation.slice(0, -1),
      {
        ...conversation.at(-1),
        parts: [{ text: 'question' }, { text: catalog }],
      },
    ];
    const request = requestOf(contents, { systemInstruction: 'policy' });
    const snapshot = createContextUsageSnapshot(request, config, 100000)!;
    expect(snapshot.breakdown.memory_files_tokens).toBe(
      estimateContextTextTokens('policy') + estimateContextTextTokens(catalog),
    );
    expect(snapshot.breakdown.messages_tokens).toBe(
      estimateContentTokens(conversation),
    );
    expect(contents.at(-1)?.parts).toHaveLength(2);

    const withoutTail = createContextUsageSnapshot(
      requestOf(conversation, { systemInstruction: 'policy' }),
      config,
      100000,
    )!;
    expect(withoutTail.breakdown.memory_files_tokens).toBe(
      estimateContextTextTokens('policy'),
    );
    expect(withoutTail.breakdown.messages_tokens).toBe(
      estimateContentTokens(conversation),
    );
  });
});
