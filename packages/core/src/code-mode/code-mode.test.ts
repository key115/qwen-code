/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「コードモード（Code Mode）」全体の結合寄りテスト。
// コードモードでは、モデルは個々のツールを直接呼ぶ代わりに exec ツールへ JavaScript を渡し、
// その中で tools.xxx(args) としてツールを呼ぶ。テスト対象は大きく 3 つ:
//   1. 'CodeModeOnly exposure' — packages/core/src/tools/code-mode.ts の公開区分（direct-only / code-mode-callable /
//      hidden / exec）と、ToolRegistry が組み立てる exec の説明文（description）・関数宣言
//   2. 'code mode protocol' — ./protocol.ts の親子プロセス間フレーム（長さ付きメッセージ）のサイズ上限
//   3. 'isolated code mode host' — ./host-client.ts の executeCodeMode() が実際に子プロセス（./host.ts、QuickJS）を
//      起動してゲストコードを実行する経路（タイムアウト、メモリ制限、タイマー、画像出力、キャンセル伝播など）
// 3 は本物の子プロセスを起動するため、モックではなく実挙動を確認するテストになっている。

import { describe, expect, it, vi } from 'vitest';
import type { Tool } from '@google/genai';
import { AnthropicContentConverter } from '../core/anthropicContentGenerator/converter.js';
import { convertLlmToolsToOpenAI } from '../core/openaiContentGenerator/converter.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import {
  buildExecDescription,
  getToolExposure,
  isCodeModeToolCallAllowed,
  planCodeModeBindings,
  type CodeModeBindingPlan,
} from '../tools/code-mode.js';
import { executeCodeMode } from './host-client.js';
import {
  CODE_MODE_MAX_CONTROL_FRAME_BYTES,
  CODE_MODE_MAX_FRAME_BYTES,
  encodeFrame,
  FrameDecoder,
  type HostMessage,
  type ParentMessage,
} from './protocol.js';
import type { ToolCallRuntimeContext } from './tool-call-runtime.js';

// 【補足】テスト用ヘルパー: 指定した名前のツールを（name と jsName を同じにして）束縛した
// 最小の CodeModeBindingPlan を作る。...jsNames は可変長引数（Java の String... に相当）。
function plan(...jsNames: string[]): CodeModeBindingPlan {
  return {
    bindings: jsNames.map((jsName) => ({
      name: jsName,
      jsName,
      description: `${jsName} description`,
      parametersJsonSchema: { type: 'object' },
      deferred: false,
    })),
    collisions: [],
  };
}

// 【補足】ゲストの tools.xxx() 呼び出しを受けて実ツールを実行する dispatch 関数を、
// ToolCallRuntimeContext に包む。`ToolCallRuntimeContext['dispatch']` はインデックスアクセス型で、
// 型の特定プロパティの型だけを取り出す TypeScript の書き方。
function runtime(
  dispatch: ToolCallRuntimeContext['dispatch'],
): ToolCallRuntimeContext {
  return { parentCallId: 'parent', dispatch };
}

/** Runs `source` against `bindingPlan`, sending nested calls to `dispatch`. （`source` を `bindingPlan` の束縛で実行し、入れ子のツール呼び出しを `dispatch` に送る。） */
// 【補足】`Parameters<typeof executeCodeMode>[4]` は executeCodeMode の 5 番目の引数（timeoutMs や
// maxOutputChars を含むオプション）の型を、関数の型から取り出すユーティリティ型の使い方。
function runWith(
  source: string,
  bindingPlan: CodeModeBindingPlan,
  dispatch: ToolCallRuntimeContext['dispatch'],
  options?: Parameters<typeof executeCodeMode>[4],
) {
  return executeCodeMode(
    source,
    bindingPlan,
    runtime(dispatch),
    new AbortController().signal,
    options,
  );
}

/** Runs `source` with no bound tools; a nested dispatch would throw. （ツールを束縛せずに `source` を実行する。入れ子の dispatch が呼ばれたら例外になる。） */
function run(source: string, options?: Parameters<typeof executeCodeMode>[4]) {
  return runWith(
    source,
    plan(),
    async () => {
      throw new Error('unused');
    },
    options,
  );
}

// 【補足】成功したツール結果（CodeModeToolResult 相当）を作る。`'success' as const` は
// string ではなくリテラル型 'success' として扱わせるための指定。
function success(callId: string, name: string, output: string) {
  return { callId, name, status: 'success' as const, output };
}

/** A registry (CodeModeOnly unless `config` says otherwise) of MockTools. （MockTool を登録した ToolRegistry。`config` で指定しない限り CodeModeOnly 設定。） */
function registryWith(
  names: string[],
  config?: Parameters<typeof makeFakeConfig>[0],
  params?: Record<string, unknown>,
) {
  const registry = new ToolRegistry(
    makeFakeConfig(config ?? { codeModeOnly: true }),
  );
  for (const name of names) {
    registry.registerTool(new MockTool({ name, params }));
  }
  return registry;
}

// 【補足】CodeModeOnly モードで「どのツールをモデルに直接見せ、どれを exec 内の tools.xxx() からだけ
// 呼べるようにするか」の振り分けを検証する。directTools は会話制御・ユーザー対話系で直接呼び出し専用、
// migratedTools は exec 経由に移した管理・コンテキスト系ツール。どちらかのリストと
// packages/core/src/tools/code-mode.ts の DIRECT_ONLY_TOOLS がずれると、ここで検出される。
describe('CodeModeOnly exposure', () => {
  const directTools = [
    'tool_search',
    'ask_user_question',
    'agent',
    'enter_plan_mode',
    'exit_plan_mode',
    'structured_output',
    'create_sub_session',
    'autofix_pr',
    'enter_worktree',
    'exit_worktree',
    'send_message',
    'speak_to_user',
    'wait_threads',
  ];
  const migratedTools = [
    'get_goal',
    'list_agents',
    'task_create',
    'task_update',
    'task_list',
    'task_stop',
    'team_create',
    'team_delete',
    'team_plan_approval',
    'request_shutdown',
    'list_threads',
    'read_thread',
    'send_message_to_thread',
    'create_thread',
    'skill',
    'update_goal',
    'capture_screen_context',
    'todo_write',
    'report_findings',
    'cron_create',
    'cron_list',
    'cron_delete',
    'loop_wakeup',
    'monitor',
    'workflow',
  ];

  // 【補足】it.each は配列の各要素で同じテストを繰り返す（JUnit の @ParameterizedTest に相当）。%s に要素が入る。
  // direct-only ツールは、モデルからの直接呼び出し（'model'）は許可、exec 内（'code_mode'）からは拒否。
  it.each(directTools)('keeps %s directly callable only', (name) => {
    expect(getToolExposure(name)).toBe('direct-only');
    expect(isCodeModeToolCallAllowed(name, 'model')).toBe(true);
    expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(false);
  });

  // 【補足】移行済みツールは逆に exec 内からのみ許可。第 3 引数 allowedNames（サブエージェント等で
  // 使えるツールを絞り込む集合）が空なら拒否、名前を含めば許可されることも確認する。
  it.each(migratedTools)(
    'exposes %s through exec with scoped permissions',
    (name) => {
      expect(getToolExposure(name)).toBe('code-mode-callable');
      expect(isCodeModeToolCallAllowed(name, 'model')).toBe(false);
      expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(true);
      expect(isCodeModeToolCallAllowed(name, 'code_mode', new Set())).toBe(
        false,
      );
      expect(
        isCodeModeToolCallAllowed(name, 'code_mode', new Set([name])),
      ).toBe(true);
    },
  );

  // 【補足】tool_call はどちらからも呼べない hidden。exec 自体は exec 内から呼べない（入れ子実行の禁止）。
  it('keeps tool_call hidden and exec non-nestable', () => {
    for (const name of ['tool_call']) {
      expect(getToolExposure(name)).toBe('hidden');
      expect(isCodeModeToolCallAllowed(name, 'model')).toBe(false);
      expect(isCodeModeToolCallAllowed(name, 'code_mode')).toBe(false);
    }
    expect(getToolExposure('exec')).toBe('exec');
    expect(isCodeModeToolCallAllowed('exec', 'code_mode')).toBe(false);
  });

  // 【補足】ToolRegistry.getFunctionDeclarations()（モデルへ送るツール宣言）に残るのは direct-only と exec だけで、
  // 移行済みツールは exec の説明文に `tools.<name>(args: ...)` のシグネチャとして載ることを確認する。
  // 説明文の定型句（text() で出力する、戻り値は自動出力されない、等）はモデルの使い方を左右するため文言も検証している。
  it('moves management and context tools out of top-level declarations', () => {
    const registry = registryWith([...directTools, ...migratedTools, 'exec']);
    const declarations = registry.getFunctionDeclarations();
    expect(declarations.map((declaration) => declaration.name).sort()).toEqual(
      [...directTools, 'exec'].sort(),
    );
    const description = declarations.find(
      (declaration) => declaration.name === 'exec',
    )?.description;
    for (const name of migratedTools)
      expect(description).toContain(`tools.${name}(args:`);
    expect(description).toContain(
      'are not automatically added to the exec response',
    );
    expect(description).toContain('Use text(value) to return text');
    expect(description).toContain(
      'bare return values and successful script completion produce no output',
    );
    expect(description).toContain('terminal update_goal');
  });

  // 【補足】Config.createToolRegistry() が exec ツールを登録するのは codeModeOnly 設定時だけであることを確認する。
  // skipDiscovery: true で MCP などの外部ツール探索を省き、組み込みツールだけで判定する。
  it('registers exec only when CodeModeOnly is enabled', async () => {
    const direct = makeFakeConfig();
    const directRegistry = await direct.createToolRegistry(undefined, {
      skipDiscovery: true,
    });
    const codeMode = makeFakeConfig({ codeModeOnly: true });
    const codeModeRegistry = await codeMode.createToolRegistry(undefined, {
      skipDiscovery: true,
    });

    expect(directRegistry.getAllToolNames()).not.toContain('exec');
    expect(codeModeRegistry.getAllToolNames()).toContain('exec');
    expect(codeModeRegistry.getAllToolNames()).toContain('tool_search');
  });

  // 【補足】従来の Direct モードではコードモードの振り分けが一切効かず、全ツールがそのまま（名前順で）宣言されること。
  it('keeps Direct declarations unchanged', () => {
    const registry = new ToolRegistry(makeFakeConfig());
    for (const name of ['read_file', 'tool_search', 'agent']) {
      registry.registerTool(new MockTool({ name }));
    }

    expect(registry.getFunctionDeclarations().map((item) => item.name)).toEqual(
      ['agent', 'read_file', 'tool_search'],
    );
  });

  // 【補足】宣言からは read_file が消えるが、レジストリには登録されたまま（exec から呼ぶため）であること。
  // direct-only の tool_search は exec の説明文に載らない（exec 内から呼べないので）。
  it('exposes exec and direct controls while retaining ordinary and hidden tools', () => {
    const registry = registryWith([
      'read_file',
      'tool_search',
      'ask_user_question',
      'agent',
      'exec',
    ]);

    const declarations = registry.getFunctionDeclarations();
    expect(declarations.map((item) => item.name)).toEqual([
      'agent',
      'ask_user_question',
      'exec',
      'tool_search',
    ]);
    const exec = declarations.find((item) => item.name === 'exec');
    expect(exec?.description).toContain('tools.read_file');
    expect(exec?.description).not.toContain('tools.tool_search');
    expect(registry.getAllToolNames()).toEqual(
      expect.arrayContaining(['read_file', 'tool_search']),
    );
  });

  // 【補足】サブエージェント用にツールを絞り込んだ宣言（getFunctionDeclarationsFiltered）では、
  // exec の説明文に載るツールも許可リスト（read_file のみ）に絞られることを確認する。権限の取りこぼし防止。
  it('narrows nested tools for filtered subagent declarations', () => {
    const registry = registryWith(['read_file', 'write_file', 'agent', 'exec']);

    const declarations = registry.getFunctionDeclarationsFiltered([
      'read_file',
    ]);
    expect(declarations.map((item) => item.name)).toEqual(['exec']);
    expect(declarations[0]?.description).toContain('tools.read_file');
    expect(declarations[0]?.description).not.toContain('tools.write_file');
  });

  // 【補足】Gemini 形式の宣言を OpenAI 形式・Anthropic 形式に変換するコンバーター
  // （packages/core/src/core/openaiContentGenerator/converter.ts、anthropicContentGenerator/converter.ts）を通しても、
  // exec の名前と説明文（入れ子ツールのシグネチャ）が失われないことを確認する。プロバイダー差異による回帰の防止。
  it('keeps exec structured across Gemini, OpenAI, and Anthropic tool conversion', async () => {
    const registry = registryWith(['read_file', 'agent', 'exec'], undefined, {
      type: 'object',
    });
    const declarations = registry.getFunctionDeclarations();
    const tools = [{ functionDeclarations: declarations }] as Tool[];

    expect(declarations.map((item) => item.name)).toEqual(['agent', 'exec']);
    const openai = await convertLlmToolsToOpenAI(tools);
    expect(openai.map((item) => item.function.name)).toEqual(['agent', 'exec']);
    const anthropic = await new AnthropicContentConverter(
      'test-model',
    ).convertLlmToolsToAnthropic(tools);
    expect(anthropic.map((item) => item.name)).toEqual(['agent', 'exec']);
    expect(openai[1]?.function.description).toContain('tools.read_file');
    expect(anthropic[1]?.description).toContain('tools.read_file');
  });

  // 【補足】planCodeModeBindings() の 2 つの性質を検証する:
  //   1. 入力順に依存しない（逆順でも同じ結果）= 名前順ソートによる決定的な出力
  //   2. 'z-tool' と 'z_tool' はどちらも jsName 'z_tool' になるため衝突し、ソート順で先の 'z-tool' が残る（first-wins）
  // さらに buildExecDescription() が JSON Schema から TypeScript 風のシグネチャ（count → number 等）を生成し、
  // 画像ヘルパーやタイマーの説明を含むことを確認する。
  it('builds stable declarations and resolves normalized-name collisions first-wins', () => {
    const tools = [
      new MockTool({
        name: 'z-tool',
        params: {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
        },
      }),
      new MockTool({ name: 'z_tool' }),
      new MockTool({
        name: 'a-tool',
        shouldDefer: true,
        params: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      }),
    ];
    const first = planCodeModeBindings(tools, (name) => name === 'a-tool');
    const second = planCodeModeBindings(
      [...tools].reverse(),
      (name) => name === 'a-tool',
    );

    expect(first).toEqual(second);
    expect(first.bindings.map((item) => item.name)).toEqual([
      'a-tool',
      'z-tool',
    ]);
    expect(first.collisions).toEqual([
      { jsName: 'z_tool', kept: 'z-tool', omitted: 'z_tool' },
    ]);
    for (const fragment of [
      'tools.z_tool(args: { "count": number })',
      'tools.a_tool(args: { "query": string })',
      'ImageContent',
      'generatedImage',
      'text(result.value.output)',
      'setTimeout(callback: () => void, delayMs?: number)',
      'Pending timeouts do not keep exec alive by themselves',
      'clearTimeout(timeoutId?: number)',
    ]) {
      expect(buildExecDescription(first)).toContain(fragment);
    }
    expect(buildExecDescription(first)).not.toContain('text(result.value)');
  });

  // 【補足】遅延（deferred）ツール（通常は tool_search で後から読み込む MCP ツール等）でも、
  // ツール検索が使えない構成では引数スキーマを省略せずに説明文へ載せ、"deferred":true の印を付けることを確認する。
  // 省略された必須でないプロパティは `"depth"?: number` のようにオプショナル表記になる。
  it('keeps deferred tool schemas when search is unavailable', () => {
    const deferredPlan = planCodeModeBindings(
      [
        new MockTool({
          name: 'mcp__server__fetch',
          shouldDefer: true,
          params: {
            type: 'object',
            properties: {
              url: { type: 'string' },
              depth: { type: 'integer' },
            },
            required: ['url'],
          },
        }),
      ],
      () => true,
    );
    const description = buildExecDescription(deferredPlan);

    expect(deferredPlan.bindings[0]?.deferred).toBe(true);
    expect(description).toContain(
      'tools.mcp__server__fetch(args: { "depth"?: number; "url": string })',
    );
    expect(description).not.toContain('mcp__server__fetch(args: Record');
    expect(description).toContain('"deferred":true');
  });

  // 【補足】tool_search が登録されている通常構成では、まだ公開されていない遅延ツールの名前や説明
  // （PRIVATE_DEFERRED_DESCRIPTION）を exec の説明文に漏らさない一方、束縛計画には含めて呼び出し自体は可能にする。
  // 遅延ツールを追加しても宣言が変わらない（toEqual(before)）ことは、プロンプトキャッシュを壊さないために重要【推測】。
  // 絞り込み宣言で遅延ツールを明示的に許可した場合は、そのシグネチャだけが載る。
  it('omits deferred metadata while retaining callable bindings and stable declarations', () => {
    const config = makeFakeConfig({ codeModeOnly: true });
    const registry = new ToolRegistry(config);
    for (const name of ['exec', 'tool_search', 'read_file']) {
      registry.registerTool(new MockTool({ name }));
    }
    registry.registerTool(
      new MockTool({
        name: 'remote_lookup',
        shouldDefer: true,
        description: 'PRIVATE_DEFERRED_DESCRIPTION',
        params: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      }),
    );
    const before = registry.getFunctionDeclarations();
    const description = before.find((d) => d.name === 'exec')!.description!;
    expect(description).toContain('tools.read_file(args:');
    expect(description).toContain('tool_search');
    expect(description).not.toContain('remote_lookup');
    expect(description).not.toContain('PRIVATE_DEFERRED_DESCRIPTION');
    expect(
      registry.getCodeModeBindingPlan().bindings.map((b) => b.name),
    ).toContain('remote_lookup');

    registry.registerTool(
      new MockTool({ name: 'another_deferred', shouldDefer: true }),
    );
    expect(registry.getFunctionDeclarations()).toEqual(before);
    const scoped = registry.getFunctionDeclarationsFiltered(['remote_lookup']);
    expect(scoped.map((d) => d.name)).toEqual(['exec']);
    expect(scoped[0].description).toContain('tools.remote_lookup(args:');
    expect(scoped[0].description).not.toContain('tools.read_file(args:');
  });

  // 【補足】getVisibleTools()（ツール検索で既に公開済みのツール集合）を vi.spyOn で差し替え、
  // 公開済みの遅延ツールはシグネチャが載り、未公開の 'hidden-tool' / 'hidden_tool'（jsName が衝突する組）は
  // 衝突情報も含めて名前が説明文に出ないことを確認する。
  it('keeps visible deferred signatures and omits hidden collision names', () => {
    const config = makeFakeConfig({ codeModeOnly: true });
    vi.spyOn(config, 'getVisibleTools').mockReturnValue(
      new Set(['visible_tool']),
    );
    const registry = new ToolRegistry(config);
    for (const name of ['exec', 'tool_search'])
      registry.registerTool(new MockTool({ name }));
    for (const name of ['visible_tool', 'hidden-tool', 'hidden_tool']) {
      registry.registerTool(new MockTool({ name, shouldDefer: true }));
    }
    const description = registry
      .getFunctionDeclarations()
      .find((d) => d.name === 'exec')!.description!;
    expect(description).toContain('tools.visible_tool(args:');
    expect(description).not.toContain('hidden-tool');
    expect(description).not.toContain('hidden_tool');
  });

  // 【補足】JSON Schema の minimum / maximum がシグネチャに `/* min 1, max 600000 */` として残ることを確認する。
  // モデルが範囲外の値（例: シェルのタイムアウト）を渡さないようにするための情報。
  it('keeps numeric schema limits visible in nested tool declarations', () => {
    const boundedPlan = planCodeModeBindings(
      [
        new MockTool({
          name: 'run_shell_command',
          params: {
            type: 'object',
            properties: {
              timeout: { type: 'integer', minimum: 1, maximum: 600000 },
            },
          },
        }),
      ],
      () => false,
    );

    expect(buildExecDescription(boundedPlan)).toContain(
      '"timeout"?: number /* min 1, max 600000 */',
    );
  });
});

// 【補足】親（host-client.ts）と子（host.ts）は stdin/stdout 上でフレーム化したメッセージをやり取りする（protocol.ts）。
// 画像などのメディアを含む complete / tool_result は大きなフレーム上限（CODE_MODE_MAX_FRAME_BYTES）を使えるが、
// それ以外の制御メッセージは小さい上限（CODE_MODE_MAX_CONTROL_FRAME_BYTES）に制限されることを検証する。
describe('code mode protocol', () => {
  // 【補足】上限ちょうどのデータを持つメディア付きメッセージはエンコード→デコードで往復でき、
  // 同じサイズのデータを tool_call の引数やテキスト出力に入れると 'frame exceeds the size limit' で拒否される。
  it('allows large completion media without widening control messages', () => {
    const data = 'A'.repeat(CODE_MODE_MAX_CONTROL_FRAME_BYTES);
    const complete: HostMessage = {
      type: 'complete',
      output: '',
      content: [{ type: 'image', mimeType: 'image/png', data }],
    };
    const toolResult: ParentMessage = {
      type: 'tool_result',
      id: 'large-media-result',
      ok: true,
      result: {
        callId: 'image-gen',
        name: 'image_gen',
        status: 'success',
        output: 'generated',
        content: [{ type: 'image', mimeType: 'image/png', data }],
      },
    };

    const frame = encodeFrame(complete);
    expect(new FrameDecoder<HostMessage>().push(frame)).toEqual([complete]);
    const toolResultFrame = encodeFrame(toolResult);
    expect(new FrameDecoder<ParentMessage>().push(toolResultFrame)).toEqual([
      toolResult,
    ]);
    expect(() =>
      encodeFrame({
        type: 'tool_call',
        id: 'large-control',
        name: 'probe',
        args: { data },
      }),
    ).toThrow('frame exceeds the size limit');
    expect(() =>
      encodeFrame({
        type: 'tool_result',
        id: 'large-text-result',
        ok: true,
        result: {
          callId: 'large-text',
          name: 'probe',
          status: 'success',
          output: data,
        },
      }),
    ).toThrow('frame exceeds the size limit');
  });
});

// 【補足】ここから下は executeCodeMode() が実際に子プロセスを起動し、QuickJS 上でゲストコード（文字列の JS）を
// 実行するテスト。ゲスト内の tools.xxx() 呼び出しは子→親の tool_call メッセージになり、テスト側の dispatch が応答する。
describe('isolated code mode host', () => {
  // 【補足】Promise.allSettled で片方のツールが失敗しても、もう片方の実行中ツールを中断（abort）せず、
  // その結果を保持することを確認する。siblingGate は外から resolve できる Promise で、
  // 「兄弟ツールが実行中」の状態を意図的に作り出すための仕掛け。vi.waitFor は条件が満たされるまで再試行して待つ。
  it('keeps a pending sibling result when allSettled handles a rejection', async () => {
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    const siblingStarted = vi.fn();
    const siblingAborted = vi.fn();
    const execution = executeCodeMode(
      `const results = await Promise.allSettled([
        tools.fail({}),
        tools.read({}),
      ]);
      for (const result of results) {
        text(result.status === 'fulfilled' ? result.value.output : String(result.reason));
      }
      return results.map(result => result.status);`,
      plan('fail', 'read'),
      runtime(async (name, _args, signal) => {
        if (name === 'fail') throw new Error('read failed');
        signal.addEventListener('abort', siblingAborted, { once: true });
        siblingStarted();
        await siblingGate;
        signal.removeEventListener('abort', siblingAborted);
        return { callId: 'read', name, status: 'success', output: 'retained' };
      }),
      new AbortController().signal,
    );
    try {
      await vi.waitFor(() => expect(siblingStarted).toHaveBeenCalledOnce(), {
        timeout: 10_000,
      });
      expect(siblingAborted).not.toHaveBeenCalled();
    } finally {
      releaseSibling();
    }
    const result = await execution;
    expect(result.value).toEqual(['rejected', 'fulfilled']);
    expect(result.output).toContain('read failed');
    expect(result.output).toContain('retained');
    expect(siblingAborted).not.toHaveBeenCalled();
  });

  // 【補足】基本動作: 並列ツール呼び出し、text() による出力の蓄積（改行区切り）、return 値の受け渡し、
  // ゲストから見える ALL_TOOLS（束縛ツールのメタ情報。スキーマは含まない）の中身を確認する。
  it('runs async tool calls, Promise.all, helpers, and return values', async () => {
    const dispatch = vi.fn(async (name, args) =>
      success(String(args['value']), name, String(args['value'])),
    );

    const result = await runWith(
      `const [a, b] = await Promise.all([
        tools.echo({ value: 1 }),
        tools.echo({ value: 2 }),
      ]);
      text(a.output);
      text('tail');
      return { second: b.output, tools: ALL_TOOLS };`,
      plan('echo'),
      dispatch,
    );

    expect(result.output).toBe('1\ntail');
    expect(result.value).toEqual({
      second: '2',
      tools: [
        {
          name: 'echo',
          jsName: 'echo',
          description: 'echo description',
          deferred: false,
        },
      ],
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  // 【補足】timeoutMs はゲストの CPU 時間予算であり、ツールの応答待ち（ここでは 6 秒）は消費しないことを確認する。
  // 壁時計時間で数えると、遅いツールを呼ぶだけで exec がタイムアウトしてしまうため。
  it('does not charge nested tool wait time against the guest CPU budget', async () => {
    const result = await executeCodeMode(
      'return (await tools.wait({})).output',
      plan('wait'),
      runtime(async (name) => {
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        return {
          callId: 'wait',
          name,
          status: 'success',
          output: 'finished',
        };
      }),
      new AbortController().signal,
      { timeoutMs: 50 },
    );

    expect(result.value).toBe('finished');
  });

  // 【補足】逆に、ツール待ちが終わってゲストが無限ループに入れば、予算の計測が再開されて中断されること。
  it('resumes the guest CPU budget after a nested tool settles', async () => {
    await expect(
      runWith(
        'await tools.wait({}); while (true) {}',
        plan('wait'),
        async (name) => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return success('wait', name, 'finished');
        },
        { timeoutMs: 50 },
      ),
    ).rejects.toThrow(/interrupted|timed out/);
  });

  it('names the full wall budget when the host never frames a response', async () => {
    // A guest parked in an idle await burns no CPU, so the host-side
    // interrupt handler never fires and no response frame ever arrives; the
    // parent's wall backstop is the only timeout left. It must name the
    // budget that actually applied — the guest budget plus the host startup
    // grace — not the guest budget alone.
    //
    // 日本語
    // 何もしない await で止まっているゲストは CPU を消費しないため、ホスト側の割り込みハンドラーは発火せず、
    // 応答フレームも届かない。残るタイムアウトは親側の壁時計時間による最終防衛線（backstop）だけになる。
    // そのエラーは実際に適用された予算、つまりゲスト予算＋ホスト起動猶予を示すべきで、
    // ゲスト予算だけを示してはならない。
    // 【補足】偽タイマー（fake timers）で時間を 31 秒進め、期待値 30001ms = ゲスト予算 1ms + 起動猶予 30000ms
    // （host-client.ts の CODE_MODE_HOST_STARTUP_GRACE_MS）となることを確認する。
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const pending = run('await new Promise(() => {})', { timeoutMs: 1 });
      // Keep the rejection handled while fake time advances; it is asserted
      // after the wall timer fires.
      // 偽の時間を進めている間も拒否（rejection）を処理済みにしておく。検証は壁時計タイマーの発火後に行う。
      // 【補足】これがないと、expect で待つ前に「未処理の Promise 拒否（unhandled rejection）」として報告されてしまう。
      void pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(pending).rejects.toThrow(
        'JavaScript execution timed out after 30001ms (guest budget 1ms; the code-mode host may not have finished starting).',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】ゲストは正規化名（mcp_server_read_resource）で呼ぶが、dispatch には元の登録名
  // （'mcp.server/read-resource'）・引数・AbortSignal が渡ることを確認する。
  it('calls a deferred MCP-style tool through its normalized JavaScript name', async () => {
    const dispatch = vi.fn(async (name: string) =>
      success('mcp-call', name, 'mcp output'),
    );
    const mcpPlan: CodeModeBindingPlan = {
      bindings: [
        {
          name: 'mcp.server/read-resource',
          jsName: 'mcp_server_read_resource',
          description: 'Read an MCP resource',
          parametersJsonSchema: { type: 'object' },
          deferred: true,
        },
      ],
      collisions: [],
    };

    const result = await runWith(
      'return (await tools.mcp_server_read_resource({ uri: "test://item" })).output',
      mcpPlan,
      dispatch,
    );

    expect(result.value).toBe('mcp output');
    expect(dispatch).toHaveBeenCalledWith(
      'mcp.server/read-resource',
      { uri: 'test://item' },
      expect.any(AbortSignal),
    );
  });

  // 【補足】構文エラー、同期の throw、Promise チェーン内（ジョブキュー）の throw がいずれも executeCodeMode の拒否として返ること。
  it('reports invalid JavaScript and thrown errors', async () => {
    await expect(run('if (')).rejects.toThrow();
    await expect(run('throw new Error("guest failure")')).rejects.toThrow(
      'guest failure',
    );
    await expect(
      runWith(
        'await tools.echo({}).then(() => { throw new Error("job failure"); })',
        plan('echo'),
        async (name) => success('echo', name, 'ok'),
      ),
    ).rejects.toThrow('job failure');
  });

  // 【補足】CPU を使い続ける無限ループが予算超過で中断されること、text() の出力が maxOutputChars で切り詰められること。
  it('interrupts CPU loops and bounds helper output', async () => {
    await expect(run('while (true) {}', { timeoutMs: 50 })).rejects.toThrow(
      /interrupted|timed out/,
    );

    const result = await run('text("abcdefgh")', { maxOutputChars: 3 });
    expect(result.output).toBe('abc');
  });

  // 【補足】サイズ上限の検証: フレーム上限を超える画像を返したツールの content はゲストに渡らない（undefined）、
  // 2,000,000 文字のエラーメッセージは 100000 文字（CODE_MODE_MAX_OUTPUT_CHARS）に切られる、
  // 大きな return 値は '[Code mode value truncated]' 付きで maxOutputChars 以内に収まる。
  it('bounds return values and oversized nested tool content', async () => {
    const result = await runWith(
      `const nested = await tools.large({});
      text(typeof nested.content);
      try { await tools.fail({}); } catch (error) { text(error.message.length); }
      return 'v'.repeat(1000);`,
      plan('large', 'fail'),
      async (name) => {
        if (name === 'fail') throw new Error('e'.repeat(2_000_000));
        return {
          ...success('large', name, 'ok'),
          content: [
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'A'.repeat(CODE_MODE_MAX_FRAME_BYTES + 1),
            },
          ],
        };
      },
      { maxOutputChars: 100 },
    );

    expect(result.output).toBe('undefined\n100000');
    expect(result.value).toMatch(/^\[Code mode value truncated\]/);
    expect((result.value as string).length).toBeLessThanOrEqual(100);
  });

  // 【補足】image() で出力した画像は result.content に別枠で入り、テキスト出力の上限（100 文字）に巻き込まれて
  // 切り捨てられないことを確認する。
  it('preserves media independently of the text output budget', async () => {
    const data = 'QUJD'.repeat(2_000);
    const result = await run(
      `text('before');
      image('data:image/png;base64,${data}');
      text('after');`,
      { maxOutputChars: 100 },
    );

    expect(result.output).toBe('before\nafter');
    expect(result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data },
    ]);
  });

  // 【補足】image() は data URL 文字列だけでなく、MCP の ImageContent 形式のオブジェクトも受け付ける。
  it('accepts Qwen MCP ImageContent in image()', async () => {
    const result = await run(
      `image({
        type: 'image',
        mimeType: 'image/png',
        data: 'QUJD',
      });`,
    );

    expect(result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data: 'QUJD' },
    ]);
  });

  // 【補足】generatedImage() は image_gen ツールの結果オブジェクトをそのまま受け取り、
  // output（保存先メッセージ）をテキスト出力に、画像を content に振り分ける。
  it('accepts the Qwen image_gen result in generatedImage()', async () => {
    const result = await run(
      `generatedImage({
        callId: 'image-gen',
        name: 'image_gen',
        status: 'success',
        output: 'Generated image saved to /workspace/generated.png.',
        content: [{
          type: 'image',
          mimeType: 'image/png',
          data: 'QUJD',
        }],
      });`,
    );

    expect(result).toEqual({
      output: 'Generated image saved to /workspace/generated.png.',
      content: [{ type: 'image', mimeType: 'image/png', data: 'QUJD' }],
    });
  });

  // 【補足】約 1.4MB の画像（制御フレーム上限 1MiB 超）でも、tool_result と complete のメディア用大きい上限により
  // 欠けずに最終結果まで届くことを確認する。
  it('preserves generated images larger than the control frame limit', async () => {
    const data = 'QUJD'.repeat(350_000);
    const result = await runWith(
      `const generated = await tools.image_gen({ prompt: 'large poster' });
      generatedImage(generated);`,
      plan('image_gen'),
      async (name) => ({
        ...success(
          'large-image-gen',
          name,
          'Generated image saved to /workspace/large.png.',
        ),
        content: [{ type: 'image', mimeType: 'image/png', data }],
      }),
    );

    expect(result.output).toBe(
      'Generated image saved to /workspace/large.png.',
    );
    expect(result.content).toEqual([
      { type: 'image', mimeType: 'image/png', data },
    ]);
  });

  // 【補足】image() に画像以外の MIME タイプ、generatedImage() に image_gen 以外のツール結果を渡すとエラーになる。
  it('rejects malformed Qwen media helper inputs', async () => {
    await expect(
      run(
        `image({
          type: 'image',
          mimeType: 'audio/wav',
          data: 'QUJD',
        });`,
      ),
    ).rejects.toThrow('Qwen MCP ImageContent');
    await expect(
      run(
        `generatedImage({
          callId: 'other',
          name: 'other_tool',
          status: 'success',
          output: 'not an image generator',
          content: [{
            type: 'image',
            mimeType: 'image/png',
            data: 'QUJD',
          }],
        });`,
      ),
    ).rejects.toThrow('tools.image_gen()');
  });

  // 【補足】文字列で渡す場合は base64 の画像 data URL のみ許可。外部 URL（取得させない）、音声、
  // 中身が不正な base64 は拒否される。
  it('rejects image output that is not a base64 data URL', async () => {
    for (const value of [
      'https://example.com/image.png',
      'data:audio/wav;base64,QUJD',
      'data:image/png;base64,==',
    ]) {
      await expect(run(`image(${JSON.stringify(value)})`)).rejects.toThrow(
        'base64 data URL',
      );
    }
  });

  // 【補足】サンドボックスの防御を検証する:
  //   1. 128MiB の確保はメモリ上限（host.ts の 64MiB）で 'out of memory'
  //   2. tools.exec は束縛されておらず再帰実行できない
  //   3. Object.prototype.hasOwnProperty を書き換えても、プロトタイプ由来の constructor をツールとして呼べない
  //   4. 一方で '__proto__' という名前のツールを正当に束縛した場合は呼べる（プロトタイプ汚染対策の副作用がないこと）
  it('enforces the memory limit and rejects unavailable or recursive tools', async () => {
    await expect(
      run('return new ArrayBuffer(128 * 1024 * 1024).byteLength', {
        timeoutMs: 1000,
      }),
    ).rejects.toThrow('out of memory');
    await expect(run('await tools.exec({ source: "" })')).rejects.toThrow(
      'Unknown or unavailable code mode tool: exec',
    );
    await expect(
      run(
        'Object.prototype.hasOwnProperty = () => true; await tools.constructor({})',
      ),
    ).rejects.toThrow('Unknown or unavailable code mode tool: constructor');

    const protoDispatch = vi.fn(async (name: string) =>
      success('proto', name, 'proto ok'),
    );
    const proto = await runWith(
      'return (await tools.__proto__({})).output',
      plan('__proto__'),
      protoDispatch,
    );
    expect(proto.value).toBe('proto ok');
  });

  // 【補足】exit() はその場でゲストの実行を終え、後続の文を実行しない（それまでの出力は残る）。
  it('supports immediate exit without running later statements', async () => {
    const result = await run('text("before"); exit(); text("after")');
    expect(result.output).toBe('before');
  });

  // 【補足】ホストが注入する setTimeout / clearTimeout（1 回限りのタイマー）が動作し、clearTimeout で取り消せること。
  it('supports cancellable one-shot timers', async () => {
    const result = await run(
      `const cancelled = setTimeout(() => text('cancelled'), 0);
      clearTimeout(cancelled);
      await new Promise((resolve) => setTimeout(resolve, 25));
      text('timer done');
      return [typeof setTimeout, typeof clearTimeout];`,
    );

    expect(result.output).toBe('timer done');
    expect(result.value).toEqual(['function', 'function']);
  });

  // 【補足】await していない保留中タイマー（60 秒後）があっても、プログラム本体が終われば exec は完了する
  // （Node.js のイベントループと違い、タイマーだけでは実行を延命しない）。
  it('does not keep exec alive for an unawaited timer', async () => {
    const result = await run(
      `setTimeout(() => text('late'), 60_000);
      text('done');`,
      // Wall-clock budget: generous enough that CI contention cannot
      // interrupt this trivial program during setup.
      // 壁時計時間の予算。CI の負荷で準備中にこの単純なプログラムが中断されない程度に余裕を持たせる。
      { timeoutMs: 5_000 },
    );

    expect(result.output).toBe('done');
  });

  // 【補足】タイマー待ち（100ms）も CPU 予算（50ms）を消費しないこと。
  it('does not charge timer wait time against the guest CPU budget', async () => {
    const result = await run(
      `await new Promise((resolve) => setTimeout(resolve, 100));
      text('done');`,
      { timeoutMs: 50 },
    );

    expect(result.output).toBe('done');
  });

  // 【補足】タイマーのコールバック内の例外が握りつぶされず、exec の失敗として返ること。
  it('surfaces errors thrown by timer callbacks', async () => {
    await expect(
      run(
        `await new Promise(() => {
          setTimeout(() => { throw new Error('timer failure'); }, 0);
        });`,
      ),
    ).rejects.toThrow('timer failure');
  });

  // 【補足】同時に存在できるタイマーは 1024 個まで（資源枯渇の防止）。
  it('bounds the number of live timers', async () => {
    await expect(
      run(
        `for (let i = 0; i < 1025; i++) {
          setTimeout(() => {}, 60_000);
        }`,
      ),
    ).rejects.toThrow('at most 1024 live timers');
  });

  // 【補足】サンドボックスの境界: process / require / fetch / console / WebAssembly / SharedArrayBuffer が
  // ゲストから見えず、動的 import でも node:fs を読み込めないこと。ゲストはツール経由でしか外部に触れられない。
  it('does not expose Node, network, console, or WebAssembly', async () => {
    const result = await run(
      `return [
        typeof process, typeof require, typeof fetch, typeof console,
        typeof WebAssembly, typeof SharedArrayBuffer,
      ];`,
    );
    expect(result.value).toEqual(Array(6).fill('undefined'));

    await expect(run('await import("node:fs")')).rejects.toThrow();
  });

  // 【補足】exec 呼び出しごとにグローバル状態がリセットされ、前回の globalThis への代入が残らないこと。
  it('uses a fresh global context for every call', async () => {
    await run('globalThis.persisted = 42');
    const result = await run('return typeof persisted');
    expect(result.value).toBe('undefined');
  });

  // 【補足】await せずに投げっぱなしのツール呼び出しは、プログラム終了時に AbortSignal で中断される
  // （裏でツールが走り続けないようにするため）。
  it('cancels unawaited nested calls when the program settles', async () => {
    let aborted = false;
    const result = await runWith(
      'tools.wait({}); return "done";',
      plan('wait'),
      (_name, _args, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              aborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    expect(result.value).toBe('done');
    expect(aborted).toBe(true);
  });

  // 【補足】親の AbortController を中断すると、実行中の入れ子ツールにも中断が伝わり、
  // executeCodeMode が中断理由（reason）のエラーで拒否されること（ユーザーの Ctrl+C 等に相当）。
  it('propagates parent cancellation', async () => {
    const controller = new AbortController();
    const execution = executeCodeMode(
      'await tools.wait({})',
      plan('wait'),
      runtime(
        (_name, _args, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      ),
      controller.signal,
    );
    setTimeout(() => controller.abort(new Error('cancelled by test')), 100);
    await expect(execution).rejects.toThrow('cancelled by test');
  });
});
