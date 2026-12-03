/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  SystemPromptAssembler,
  validatePromptSectionDescriptors,
} from './system-prompt-assembler.js';
import { buildSystemPromptResultForTurn } from './build-system-prompt.js';
import type {
  PromptAssemblyContext,
  PromptSectionDescriptor,
} from './types.js';

// 【補足】このファイルの役割: system-prompt-assembler.ts の SystemPromptAssembler の単体テスト。
// SystemPromptAssembler は、登録されたセクション記述子（PromptSectionDescriptor: id・順序・対象バンドル・
// 対象 surface・ゲート・render 関数を持つ）から、コンテキストに合うものを選んで描画し、
// stable（キャッシュしやすい固定部）と dynamic（変わりうる部分）の 2 ブロックにまとめる。
// セッション単位で描画結果をキャッシュするため、ここでは文面の選択に加えて
// 「キャッシュが正しく区別・再利用されるか」「出力が決定的（毎回同じバイト列）か」も検証する。
// 呼び出し元: build-system-prompt.ts の buildSystemPromptResultForTurn()。

// 【補足】テスト用の組み立てコンテキストを作るヘルパー。
// options で surface（実行形態）、hostCapabilities（ホストが提供する機能: compression/memory/workflows）、
// gates（有効にするセクションゲート）、memory / sessionGuidance / language / outputStyle の描画入力を差し替える。
// `PromptAssemblyContext['surface']` はインデックスアクセス型で、型の特定プロパティの型を取り出す書き方。
// Object.freeze で凍結し、組み立て処理がコンテキストを書き換えないことも暗に保証している。
function createContext(
  bundle: 'full' | 'lean',
  options: {
    surface?: PromptAssemblyContext['surface'];
    capabilities?: PromptAssemblyContext['renderInputs']['hostCapabilities'];
    gates?: PromptAssemblyContext['enabledSectionGates'];
    memory?: PromptAssemblyContext['renderInputs']['memory'];
    sessionGuidance?: PromptAssemblyContext['renderInputs']['sessionGuidance'];
    language?: PromptAssemblyContext['renderInputs']['language'];
    outputStyle?: PromptAssemblyContext['renderInputs']['outputStyle'];
  } = {},
): PromptAssemblyContext {
  return Object.freeze({
    source: 'default',
    bundle,
    surface: options.surface ?? 'headless',
    enabledSectionGates: Object.freeze([...(options.gates ?? [])]),
    renderInputs: Object.freeze({
      usingTools: Object.freeze({
        cacheVariant: 'none',
        compute: () => null,
      }),
      hostCapabilities: Object.freeze([
        ...(options.capabilities ?? ['compression']),
      ]),
      sessionGuidance:
        options.sessionGuidance ??
        Object.freeze({
          cacheVariant: 'none',
          computeForBundle: () => null,
        }),
      ...(options.memory ? { memory: options.memory } : {}),
      ...(options.language ? { language: options.language } : {}),
      ...(options.outputStyle ? { outputStyle: options.outputStyle } : {}),
    }),
  });
}

describe('SystemPromptAssembler', () => {
  // 【補足】full では communication セクションの文面がちょうど 1 種類だけ選ばれる
  // （full の '# Text output' があり、lean 用のコードスタイル文 'Write code that reads like' は無い）。
  it('selects exactly one Full communication variant', async () => {
    const prompt = (
      await new SystemPromptAssembler({ sessionId: 'full' }).build(
        createContext('full'),
      )
    ).join('\n\n');
    expect(prompt).toContain('# Text output');
    expect(prompt).not.toContain('Write code that reads like');
  });

  // 【補足】以下 4 件は autonomy（自律動作）セクション: ゲートで明示的に有効化すれば
  // どの surface・バンドルでも描画され、有効化しなければ（lean 既定では）描画されないこと。
  it.each(['local_tui', 'sdk'] as const)(
    'allows explicitly enabled Lean autonomy on the %s surface',
    async (surface) => {
      const prompt = (
        await new SystemPromptAssembler({
          sessionId: `autonomy-${surface}`,
        }).build(
          createContext('lean', {
            surface,
            gates: ['behavior.autonomy'],
          }),
        )
      ).join('\n\n');
      expect(prompt).toContain('You are operating autonomously');
    },
  );

  it('allows explicitly enabled autonomy for Full', async () => {
    const prompt = (
      await new SystemPromptAssembler({ sessionId: 'autonomy-full' }).build(
        createContext('full', {
          surface: 'headless',
          gates: ['behavior.autonomy'],
        }),
      )
    ).join('\n\n');

    expect(prompt).toContain('You are operating autonomously');
  });

  it.each(['headless', 'remote_worker'] as const)(
    'renders autonomy for Lean on the %s surface',
    async (surface) => {
      const prompt = (
        await new SystemPromptAssembler({
          sessionId: `autonomy-${surface}`,
        }).build(
          createContext('lean', {
            surface,
            gates: ['behavior.autonomy'],
          }),
        )
      ).join('\n\n');
      expect(prompt).toContain('You are operating autonomously');
    },
  );

  it('keeps Lean autonomy disabled by default', async () => {
    const prompt = (
      await new SystemPromptAssembler({ sessionId: 'autonomy-disabled' }).build(
        createContext('lean', { surface: 'headless' }),
      )
    ).join('\n\n');

    expect(prompt).not.toContain('You are operating autonomously');
  });

  // 【補足】lean は full 用のコアセクション（'# Communicating with the user'、'# Doing tasks' など）を含まず、
  // 代わりに lean 用の '# Harness' やコードスタイル文を含む。
  it('renders Lean without Full core sections', async () => {
    const prompt = (
      await new SystemPromptAssembler({ sessionId: 'lean' }).build(
        createContext('lean'),
      )
    ).join('\n\n');
    expect(prompt).toContain('# Harness');
    expect(prompt).not.toContain('# Communicating with the user');
    expect(prompt).not.toContain('Lead with the outcome.');
    expect(prompt).toContain('Write code that reads like');
    expect(prompt).not.toContain('# Doing tasks');
  });

  // 【補足】必須セクション（名乗りとセキュリティテストに関する注意）が full / lean とも「ちょうど 1 回」出ること
  // （split で 2 分割 = 出現 1 回）。重複や欠落は指示の矛盾・漏れにつながる。
  // あわせて、廃止された文言（語数制限など）が残っていないことも確認する。
  it('renders the mandatory default section exactly once for Full and Lean', async () => {
    for (const bundle of ['full', 'lean'] as const) {
      const prompt = (
        await new SystemPromptAssembler({
          sessionId: `mandatory-${bundle}`,
        }).build(createContext(bundle))
      ).join('\n\n');
      for (const marker of [
        'You are Qwen Code.',
        'IMPORTANT: Assist with authorized security testing',
      ]) {
        expect(prompt.split(marker)).toHaveLength(2);
      }
      expect(prompt).not.toContain('25 words');
      expect(prompt).not.toContain('100 words');
      expect(prompt).not.toContain('summarizeToolResults');
      expect(prompt).not.toContain('# Evidence and completion');
    }
  });

  // 【補足】「検証したことと推測したことを区別して報告せよ」の文面は full でゲート有効時のみ。
  // lean ではゲートに関係なくこの文面は出ず、lean 独自の 'Report outcomes faithfully:' を使う。
  it('gates verified-vs-assumed guidance for default Full', async () => {
    const assembler = new SystemPromptAssembler({
      sessionId: 'verified-vs-assumed',
    });
    const disabledPrompt = (await assembler.build(createContext('full'))).join(
      '\n\n',
    );
    const enabledPrompt = (
      await assembler.build(
        createContext('full', {
          gates: ['behavior.verified_vs_assumed'],
        }),
      )
    ).join('\n\n');
    const leanPrompt = (
      await new SystemPromptAssembler({ sessionId: 'verified-lean' }).build(
        createContext('lean', {
          gates: ['behavior.verified_vs_assumed'],
        }),
      )
    ).join('\n\n');

    const guidance =
      'When reporting results, be accurate about what you verified vs. what you assumed.';
    expect(disabledPrompt).not.toContain(guidance);
    expect(enabledPrompt).toContain(guidance);
    expect(leanPrompt).not.toContain(guidance);
    expect(leanPrompt).toContain('Report outcomes faithfully:');
  });

  it.each(['full', 'lean'] as const)(
    'renders act-dont-rederive for %s only when its resolved gate is enabled',
    async (bundle) => {
      const disabledPrompt = (
        await new SystemPromptAssembler({
          sessionId: `act-dont-rederive-disabled-${bundle}`,
        }).build(createContext(bundle))
      ).join('\n\n');
      const enabledPrompt = (
        await new SystemPromptAssembler({
          sessionId: `act-dont-rederive-enabled-${bundle}`,
        }).build(
          createContext(bundle, {
            gates: ['behavior.act_dont_rederive'],
          }),
        )
      ).join('\n\n');

      expect(disabledPrompt).not.toContain(
        'When you have enough information to act, act.',
      );
      expect(enabledPrompt).toContain(
        'When you have enough information to act, act.',
      );
    },
  );

  // 【補足】CLI（headless）でも SDK でも同じブランド名で名乗ること（別製品名が混入しない）。
  it('renders the same brand identity on every main surface', async () => {
    const build = async (surface: PromptAssemblyContext['surface']) => {
      const sections = await new SystemPromptAssembler({
        sessionId: `identity-${surface}`,
      }).build(createContext('full', { surface }));
      return sections.join('\n\n');
    };

    const cliPrompt = await build('headless');
    const sdkPrompt = await build('sdk');
    expect(cliPrompt).toContain('You are Qwen Code.');
    expect(sdkPrompt).toContain('You are Qwen Code.');
    expect(sdkPrompt).not.toContain('You are a Qoder agent.');
  });

  // 【補足】turn_updates ゲートが有効なら、communication セクションを「途中経過をこまめに伝える」版に置き換える
  // （通常版の見出しは出ない）。
  it.each(['full', 'lean'] as const)(
    'lets turn updates replace the %s communication variant',
    async (bundle) => {
      const prompt = (
        await new SystemPromptAssembler({
          sessionId: `turn-updates-${bundle}`,
        }).build(
          createContext(bundle, {
            gates: ['communication.turn_updates'],
          }),
        )
      ).join('\n\n');

      expect(prompt).toContain('Before you start, say in a line');
      expect(prompt).toContain(
        'Close with a short recap that stands on its own',
      );
      expect(prompt).not.toContain('# Text output');
      expect(prompt).not.toContain('# Communicating with the user');
    },
  );

  it('renders delivering work for either bundle when its feature gate is enabled', async () => {
    const disabledPrompt = (
      await new SystemPromptAssembler({
        sessionId: 'delivering-disabled',
      }).build(createContext('lean'))
    ).join('\n\n');
    const leanPrompt = (
      await new SystemPromptAssembler({
        sessionId: 'delivering-enabled',
      }).build(
        createContext('lean', {
          gates: ['behavior.delivering_work'],
        }),
      )
    ).join('\n\n');
    const fullPrompt = (
      await new SystemPromptAssembler({ sessionId: 'delivering-full' }).build(
        createContext('full', {
          gates: ['behavior.delivering_work'],
        }),
      )
    ).join('\n\n');

    expect(disabledPrompt).not.toContain('# Delivering work');
    expect(leanPrompt).toContain('# Delivering work');
    expect(fullPrompt).toContain('# Delivering work');
  });

  // 【補足】overcorrection（過剰な自己修正の抑制）と tool_argument_json（ツール引数の JSON 形式の注意）は
  // リモートポリシーのゲートで有効化されたときだけ描画される。
  it('renders remote-controlled behavior sections only when their gates are enabled', async () => {
    const disabledPrompt = (
      await new SystemPromptAssembler({
        sessionId: 'model-behavior-disabled',
      }).build(createContext('lean'))
    ).join('\n\n');
    const enabledPrompt = (
      await new SystemPromptAssembler({
        sessionId: 'model-behavior-enabled',
      }).build(
        createContext('lean', {
          gates: ['behavior.overcorrection', 'behavior.tool_argument_json'],
        }),
      )
    ).join('\n\n');

    expect(disabledPrompt).not.toContain(
      'Avoid unnecessary or excessive self-correction.',
    );
    expect(disabledPrompt).not.toContain(
      'Object and array parameter values must be a single JSON value',
    );
    expect(enabledPrompt).toContain(
      'Avoid unnecessary or excessive self-correction.',
    );
    expect(enabledPrompt).toContain('# Corrections');
    expect(enabledPrompt).toContain(
      'Object and array parameter values must be a single JSON value',
    );
  });

  // 【補足】メモリ（ユーザーの長期記憶）セクションは、ホストが 'memory' 機能を持つときに描画される。
  // 描画関数 computeForBundle にはバンドルが渡され、lean では簡潔版を選ぶ。
  // 呼び出し記録（mock.calls）から、full → lean の順にそれぞれのバンドルで 1 回ずつ呼ばれたことを確認する。
  it('uses the compact native memory renderer only for Lean', async () => {
    const computeForBundle = vi.fn((bundle: 'full' | 'lean') =>
      bundle === 'lean'
        ? '# Memory\ncompact'
        : '# auto memory\n## Types of memory',
    );
    const memory = Object.freeze({
      owner: 'native' as const,
      cacheVariant: 'native',
      computeForBundle,
    });

    const fullPrompt = (
      await new SystemPromptAssembler({ sessionId: 'memory-full' }).build(
        createContext('full', {
          capabilities: ['compression', 'memory'],
          memory,
        }),
      )
    ).join('\n\n');
    const leanPrompt = (
      await new SystemPromptAssembler({ sessionId: 'memory-lean' }).build(
        createContext('lean', {
          capabilities: ['compression', 'memory'],
          memory,
        }),
      )
    ).join('\n\n');

    expect(fullPrompt).toContain('# auto memory');
    expect(fullPrompt).toContain('## Types of memory');
    expect(leanPrompt).toContain('# Memory\ncompact');
    expect(leanPrompt).not.toContain('## Types of memory');
    expect(computeForBundle.mock.calls.map(([bundle]) => bundle)).toEqual([
      'full',
      'lean',
    ]);
  });

  // 【補足】SDK 利用者が持つメモリ（owner: 'sdk'）は lean でも加工せずそのまま入れる。
  it('keeps SDK-owned memory verbatim in Lean', async () => {
    const sdkMemory = vi.fn(() => '# SDK Memory');
    const prompt = (
      await new SystemPromptAssembler({ sessionId: 'memory-sdk-lean' }).build(
        createContext('lean', {
          surface: 'sdk',
          capabilities: ['compression', 'memory'],
          memory: Object.freeze({
            owner: 'sdk',
            cacheVariant: 'sdk:1',
            computeForBundle: sdkMemory,
          }),
        }),
      )
    ).join('\n\n');

    expect(prompt).toContain('# SDK Memory');
    expect(sdkMemory).toHaveBeenCalledOnce();
  });

  // 【補足】同じ assembler で full と lean を続けて組み立てても、セッション案内のキャッシュが
  // バンドルごとに分かれており、full 用の文面が lean に混入しないこと。
  it('renders and caches session guidance separately for Full and Lean', async () => {
    const computeForBundle = vi.fn((bundle: 'full' | 'lean') =>
      bundle === 'full'
        ? '# Session-specific guidance\n- full-only Agent guidance'
        : '# Session-specific guidance\n- lean guidance',
    );
    const sessionGuidance = Object.freeze({
      cacheVariant: 'agent=1;fork_subagent=0',
      computeForBundle,
    });
    const assembler = new SystemPromptAssembler({
      sessionId: 'bundle-session-guidance',
    });

    const fullPrompt = (
      await assembler.build(createContext('full', { sessionGuidance }))
    ).join('\n\n');
    const leanPrompt = (
      await assembler.build(createContext('lean', { sessionGuidance }))
    ).join('\n\n');

    expect(fullPrompt).toContain('full-only Agent guidance');
    expect(leanPrompt).toContain('lean guidance');
    expect(leanPrompt).not.toContain('full-only Agent guidance');
    expect(computeForBundle.mock.calls.map(([bundle]) => bundle)).toEqual([
      'full',
      'lean',
    ]);
  });

  // 【補足】運用系セクションの並び順を固定で検証する（expectedOrder の順に出現位置が昇順になること）。
  // また stable ブロック（sections[0]）には固定的なセクション、dynamic ブロック（sections[1]）には
  // セッション案内以降の可変セクションが入ること。順序が変わるとプロンプトキャッシュが効かなくなり、
  // 参照実装との互換性も崩れる。workflows 機能があっても保存済みワークフロー一覧は入れない。
  it('orders operational sections consistently', async () => {
    const section = (text: string) =>
      Object.freeze({ cacheVariant: text, compute: () => text });
    const sections = await new SystemPromptAssembler({
      sessionId: 'native-operational-order',
    }).build(
      createContext('lean', {
        surface: 'headless',
        capabilities: ['compression', 'memory', 'workflows'],
        gates: [
          'behavior.tool_argument_json',
          'behavior.act_dont_rederive',
          'behavior.delivering_work',
          'behavior.overcorrection',
          'behavior.autonomy',
        ],
        sessionGuidance: Object.freeze({
          cacheVariant: 'session',
          computeForBundle: () => '# Session-specific guidance',
        }),
        memory: Object.freeze({
          owner: 'native',
          cacheVariant: 'memory',
          computeForBundle: () => '# Memory',
        }),
        language: section('# Language'),
        outputStyle: Object.freeze({
          ...section('# Output style'),
          keepCodingInstructions: true,
        }),
      }),
    );
    const prompt = sections.filter(Boolean).join('\n\n');

    const expectedOrder = [
      'Object and array parameter values must be a single JSON value',
      '# Session-specific guidance',
      '# Memory',
      '# Language',
      '# Output style',
      '# Context management',
      'When you have enough information to act, act.',
      '# Delivering work',
      '# Corrections',
      'You are operating autonomously',
    ];
    const indexes = expectedOrder.map((marker) => prompt.indexOf(marker));

    expect(indexes.every((index) => index >= 0)).toBe(true);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(sections[0]).toContain(
      'Object and array parameter values must be a single JSON value',
    );
    expect(sections[0]).not.toContain('# Session-specific guidance');
    expect(sections[1]).toContain('# Session-specific guidance');
    expect(prompt).not.toContain('# Available saved workflows');
  });

  // 【補足】同じ入力で 100 回（並行に）組み立てても、結果が 1 種類だけ＝バイト単位で同一であること。
  // 1 バイトでも揺れると LLM プロバイダー側のプロンプトキャッシュが外れ、コストと遅延が増える。
  it('is byte deterministic across 100 builds with stable inputs', async () => {
    const assembler = new SystemPromptAssembler({ sessionId: 'deterministic' });
    const context = createContext('full');
    const prompts = await Promise.all(
      Array.from({ length: 100 }, async () =>
        (await assembler.build(context)).join('\n\n'),
      ),
    );
    expect(new Set(prompts).size).toBe(1);
  });

  // 【補足】validatePromptSectionDescriptors() は描画前に記述子を検証する。
  // id に使えない文字（'@' はキャッシュキーの区切りに使うため【推測】）があれば例外にし、render は呼ばない。
  it('rejects invalid descriptors before rendering', () => {
    const render = vi.fn(() => 'invalid');
    const invalid = {
      id: 'bad@section',
      version: 1,
      systemBlock: 'stable',
      order: 1,
      eligibleBundles: ['full'],
      eligibleSurfaces: ['headless'],
      render,
    } satisfies PromptSectionDescriptor;
    expect(() => validatePromptSectionDescriptors([invalid])).toThrow(
      'Invalid prompt section id',
    );
    expect(render).not.toHaveBeenCalled();
  });

  // 【補足】対象バンドルが空配列（どこにも出ないセクション）は設定ミスとして拒否する。
  it('rejects an empty eligibility restriction', () => {
    expect(() =>
      validatePromptSectionDescriptors([
        {
          id: 'empty.bundles',
          version: 1,
          systemBlock: 'stable',
          order: 1,
          eligibleBundles: [],
          render: () => 'x',
        } satisfies PromptSectionDescriptor,
      ]),
    ).toThrow('invalid bundles');
  });

  // 【補足】cacheVariant が同じなら 2 回目はキャッシュを使い、compute（描画入力の計算）を再実行しないこと。
  // 計算にはファイル読み込み等のコストがかかる場合があるため。
  it('does not execute cached section inputs twice', async () => {
    const language = vi.fn(() => '# Language\nRespond in Chinese.');
    const context = createContext('full');
    const withSpy = {
      ...context,
      renderInputs: {
        ...context.renderInputs,
        language: { cacheVariant: 'stable', compute: language },
      },
    } satisfies PromptAssemblyContext;
    const assembler = new SystemPromptAssembler({ sessionId: 'cache' });
    await assembler.build(withSpy);
    await assembler.build(withSpy);
    expect(language).toHaveBeenCalledTimes(1);
  });
});

// 【補足】組み立て結果に含まれる memoryPromptVersion（どの種類のメモリ指示を使ったか）のメタデータを検証する。
// テレメトリや後続処理でメモリ指示の種類を識別するために使われる【推測】。
// - 初回描画でもキャッシュヒット時でも同じバージョンを返し、computeForBundle は 1 回しか呼ばれない
// - 本文が空（null・空文字・空白）なら 'none'
// - ホストが memory 機能を持たずセクションが対象外なら 'none'
describe('effective memory prompt metadata', () => {
  it.each(['full', 'lean', 'skill', 'custom'] as const)(
    'preserves %s metadata on initial render and cache hits',
    async (version) => {
      const computeForBundle = vi.fn(() => 'MEMORY');
      const context = createContext(version === 'lean' ? 'lean' : 'full', {
        capabilities: ['memory'],
        memory: {
          owner: version === 'custom' ? 'sdk' : 'native',
          cacheVariant: version,
          versionForBundle: () => version,
          computeForBundle,
        },
      });
      const assembler = new SystemPromptAssembler({
        sessionId: `memory-version-${version}`,
      });
      for (let i = 0; i < 2; i++) {
        const result = await buildSystemPromptResultForTurn(assembler, {
          resolvedSource: { source: 'default' },
          assemblyContext: context,
        });
        expect(result.memoryPromptVersion).toBe(version);
      }
      expect(computeForBundle).toHaveBeenCalledTimes(1);
    },
  );
  it.each([null, '', '   '])(
    'reports none for an empty memory section: %j',
    async (body) => {
      const context = createContext('full', {
        capabilities: ['memory'],
        memory: {
          owner: 'native',
          cacheVariant: String(body),
          versionForBundle: () => 'skill',
          computeForBundle: () => body,
        },
      });
      const result = await buildSystemPromptResultForTurn(
        new SystemPromptAssembler({ sessionId: `empty-memory-${body}` }),
        { resolvedSource: { source: 'default' }, assemblyContext: context },
      );
      expect(result.memoryPromptVersion).toBe('none');
    },
  );
  it('does not report a version when the memory section is ineligible', async () => {
    const result = await buildSystemPromptResultForTurn(
      new SystemPromptAssembler({ sessionId: 'ineligible-memory' }),
      {
        resolvedSource: { source: 'default' },
        assemblyContext: createContext('full', {
          capabilities: [],
          memory: {
            owner: 'native',
            cacheVariant: 'skill',
            versionForBundle: () => 'skill',
            computeForBundle: () => 'MEMORY',
          },
        }),
      },
    );
    expect(result.memoryPromptVersion).toBe('none');
  });
});
