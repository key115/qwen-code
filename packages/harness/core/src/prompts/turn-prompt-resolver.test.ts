/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { systemPromptToText } from './system-prompt.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  _resetPromptPolicyForTesting,
  type PromptPolicySnapshot,
} from '../config-service/features/promptPolicy.js';
import { getConfigValue } from '../config-service/index.js';
import type { SystemPromptAssembler } from './system-prompt-assembler.js';
import type {
  PromptAssemblyContext,
  PromptSurface,
  SdkMemoryPromptState,
} from './types.js';
import { createTurnPromptResolver } from './turn-prompt-resolver.js';
import { SIMPLE_SYSTEM_PROMPT_ENV } from './bundle-resolver.js';

// 【補足】このファイルの役割: turn-prompt-resolver.ts の createTurnPromptResolver() の単体テスト。
// createTurnPromptResolver() は 1 ターンの開始時に呼ばれ、その時点の環境変数・リモートポリシーを
// 「スナップショット」として固定した解決関数 resolve(modelKey) を返す。
// resolve() はモデルごとにバンドル（full/lean）・振る舞い（communication / セクションゲート）を決め、
// SystemPromptAssembler.build() でシステムプロンプトを組み立てる。
// ここでは組み立ての中身ではなく「どのコンテキストが assembler に渡るか」という配線（wiring）を検証するため、
// assembler は偽物で、build() に渡された引数（mock.calls）を調べる。

// 【補足】vi.hoisted() は vi.mock() より前に評価される変数を作る仕組み。vi.mock() のファクトリは
// ファイル先頭へ巻き上げ（hoist）られるので、通常の const を参照すると未初期化エラーになる。
// - getSystemContext: Git 状態などのシステム情報収集（呼ばれないことを確認するため）
// - createPromptRenderInputs / createMemoryPromptInput: 描画入力の生成（呼び出し回数や戻り値を制御）
// - getConfigValue: リモートポリシーの取得
const mocks = vi.hoisted(() => ({
  getSystemContext: vi.fn(async () => ({})),
  getConfigValue: vi.fn(),
  createMemoryPromptInput: vi.fn(),
  createPromptRenderInputs: vi.fn(() => ({
    usingTools: {
      cacheVariant: 'test',
      compute: () => null,
    },
    hostCapabilities: Object.freeze([]),
  })),
}));

vi.mock('../context/system-context.js', () => ({
  getSystemContext: mocks.getSystemContext,
}));
vi.mock('./render-inputs.js', () => ({
  createPromptRenderInputs: mocks.createPromptRenderInputs,
  createMemoryPromptInput: mocks.createMemoryPromptInput,
}));
vi.mock('../config-service/index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: vi.fn(),
}));

// 【補足】各テストが設定する「現在のリモートポリシー」。getConfigValue() のモックがこれを返す。
let remotePolicy: PromptPolicySnapshot;

// 【補足】build() が固定値を返すだけの偽 assembler。渡されたコンテキストの検証に使う。
function fakeAssembler(): SystemPromptAssembler {
  return {
    build: vi.fn(async () => ['ASSEMBLED']),
  } as unknown as SystemPromptAssembler;
}

// 【補足】必要な項目だけ指定して createTurnPromptResolver() を呼ぶヘルパー（1 回呼ぶ = 1 ターン開始）。
async function createResolver(options: {
  assembler: SystemPromptAssembler;
  overrideSystemPrompt?: string;
  customSystemPrompt?: string;
  promptSurface?: PromptSurface;
  sdkMemoryState?: SdkMemoryPromptState;
}) {
  return createTurnPromptResolver({
    agentLoopContext: {} as AgentLoopContext,
    sessionId: 'session',
    cwd: '/workspace',
    promptSurface: options.promptSurface ?? 'headless',
    assembler: options.assembler,
    overrideSystemPrompt: options.overrideSystemPrompt,
    customSystemPrompt: options.customSystemPrompt,
    sdkMemoryState: options.sdkMemoryState,
  });
}

// 【補足】各テスト前に環境変数・リモートポリシー・ポリシーキャッシュ・モックの呼び出し記録をリセットし、
// テスト同士が干渉しないようにする。
beforeEach(() => {
  vi.stubEnv('QWEN_ACT_DONT_REDERIVE', undefined);
  remotePolicy = Object.freeze({
    bundleByModel: Object.freeze({}),
    sectionGates: Object.freeze({}),
  });
  vi.mocked(getConfigValue).mockImplementation(() => remotePolicy);
  _resetPromptPolicyForTesting();
  mocks.getSystemContext.mockClear();
  mocks.createPromptRenderInputs.mockClear();
  mocks.createMemoryPromptInput.mockReset();
});

afterEach(() => {
  vi.mocked(getConfigValue).mockReset();
  _resetPromptPolicyForTesting();
  vi.unstubAllEnvs();
});

describe('createTurnPromptResolver prompt policy wiring', () => {
  // 【補足】どの source でも、システムプロンプトに Git の状態を収集・追加しないこと
  // （getSystemContext() 自体を呼ばない）。Git 状態は毎回変わるため、入れるとキャッシュが効かなくなる【推測】。
  it.each(['default', 'custom', 'override'])(
    'does not collect or append Git in the %s system prompt',
    async (source) => {
      mocks.getSystemContext.mockResolvedValue({
        gitStatus: 'unused Git snapshot',
      });
      const resolve = await createResolver({
        assembler: fakeAssembler(),
        customSystemPrompt: source === 'custom' ? 'CUSTOM' : undefined,
        overrideSystemPrompt: source === 'override' ? 'OVERRIDE' : undefined,
      });
      const result = await resolve('test-model');
      expect(systemPromptToText(result.blocks)).not.toContain('gitStatus');
      expect(systemPromptToText(result.blocks)).not.toContain(
        'unused Git snapshot',
      );
      expect(mocks.getSystemContext).not.toHaveBeenCalled();
    },
  );

  // 【補足】全体フラグ behaviorFlags.turnUpdates が true でも、モデル別設定で turnUpdates: false と
  // 拒否（veto）されたモデル（configured）では turn_updates を使わず outcome_first になること。
  // モデル別設定に拒否が無いモデル（fallback）では全体フラグどおり turn_updates になる。
  // `mock.calls.at(-1)![0]` は「最後の呼び出しの第 1 引数」＝ assembler に渡されたコンテキスト。
  it.each(['local_tui', 'headless', 'sdk', 'remote_worker'] as const)(
    'honors the effective model turn-update veto on %s',
    async (promptSurface) => {
      remotePolicy = {
        bundleByModel: {},
        sectionGates: {},
        behaviorByModel: {
          configured: {
            mitigations: true,
            modernDefaults: true,
            turnUpdates: false,
          },
          fallback: { modernDefaults: true },
        },
        behaviorFlags: { turnUpdates: true },
      };
      vi.stubEnv('QWEN_TURN_UPDATES', undefined);
      const assembler = fakeAssembler();
      const resolve = await createResolver({ assembler, promptSurface });
      await resolve('configured');
      const context = vi.mocked(assembler.build).mock.calls.at(-1)![0];
      expect(context.communication).toEqual({
        variant: 'outcome_first',
        finalMessageRequired: true,
      });
      expect(context.enabledSectionGates).not.toContain(
        'communication.turn_updates',
      );
      expect(context.enabledSectionGates).toContain('behavior.autonomy');
      expect(context.enabledSectionGates).toContain('behavior.delivering_work');

      await resolve('fallback');
      expect(
        vi.mocked(assembler.build).mock.calls.at(-1)![0].communication?.variant,
      ).toBe('turn_updates');
    },
  );

  // 【補足】手順と確認点:
  // 1. 環境変数（TURN_UPDATES=false, DELIVERING_WORK=false, ACT_DONT_REDERIVE=true）を設定してターン開始。
  // 2. ターン開始「後」に環境変数を変えても、このターンには反映されない（開始時にスナップショット済み）。
  // 3. 設定済みモデル（configured）: outcome_first、autonomy 有効、delivering_work は環境変数で無効、act_dont_rederive は有効。
  // 4. 同じターンで未設定のモデルに切り替えると standard・autonomy 無効になるが、環境変数由来の act_dont_rederive は残る。
  // 5. 次のターンでは新しい環境変数（TURN_UPDATES=true, ACT_DONT_REDERIVE=false）が反映される。
  // ターン途中で設定が変わると同じターン内でプロンプトが揺れるため、ターン単位で固定している。
  it.each(['local_tui', 'headless', 'sdk', 'remote_worker'] as const)(
    'resolves behavior for the effective model and captures overrides per turn on %s',
    async (promptSurface) => {
      remotePolicy = {
        bundleByModel: {},
        sectionGates: {},
        behaviorByModel: {
          configured: { mitigations: true, modernDefaults: true },
        },
      };
      vi.stubEnv('QWEN_TURN_UPDATES', 'false');
      vi.stubEnv('QWEN_DELIVERING_WORK', 'false');
      vi.stubEnv('QWEN_ACT_DONT_REDERIVE', 'true');
      const assembler = fakeAssembler();
      const resolve = await createResolver({ assembler, promptSurface });
      vi.stubEnv('QWEN_TURN_UPDATES', 'true');
      vi.stubEnv('QWEN_ACT_DONT_REDERIVE', 'false');
      await resolve('configured');
      let context = vi.mocked(assembler.build).mock.calls.at(-1)![0];
      expect(context.communication).toEqual({
        variant: 'outcome_first',
        finalMessageRequired: true,
      });
      expect(context.enabledSectionGates).toContain('behavior.autonomy');
      expect(context.enabledSectionGates).not.toContain(
        'behavior.delivering_work',
      );
      expect(context.enabledSectionGates).toContain(
        'behavior.act_dont_rederive',
      );
      await resolve('alibaba/qwen3.8-max');
      context = vi.mocked(assembler.build).mock.calls.at(-1)![0];
      expect(context.communication?.variant).toBe('standard');
      expect(context.enabledSectionGates).not.toContain('behavior.autonomy');
      expect(context.enabledSectionGates).toContain(
        'behavior.act_dont_rederive',
      );
      const nextTurn = await createResolver({ assembler, promptSurface });
      await nextTurn('configured');
      expect(
        vi.mocked(assembler.build).mock.calls.at(-1)![0].enabledSectionGates,
      ).not.toContain('behavior.act_dont_rederive');
      expect(
        vi.mocked(assembler.build).mock.calls.at(-1)![0].communication?.variant,
      ).toBe('turn_updates');
    },
  );

  // 【補足】既定は full。リモートポリシーでモデルに lean が指定されると、新しいターンから lean になる。
  // _resetPromptPolicyForTesting() でポリシーのキャッシュを捨て、新しいポリシーを読ませている。
  it('uses Full by default and Lean when the effective model is enabled remotely', async () => {
    const assembler = fakeAssembler();
    let resolve = await createResolver({ assembler });
    await expect(resolve('custom')).resolves.toMatchObject({
      source: 'default',
      bundle: 'full',
    });

    remotePolicy = Object.freeze({
      bundleByModel: Object.freeze({ custom: 'lean' }),
      sectionGates: Object.freeze({}),
    });
    _resetPromptPolicyForTesting();
    resolve = await createResolver({ assembler });
    await expect(resolve('custom')).resolves.toMatchObject({
      source: 'default',
      bundle: 'lean',
    });
  });

  // 【補足】ローカル環境変数で full を指定すると、リモートの lean 指定より優先される。
  it('lets the local Full override win over remote Lean', async () => {
    vi.stubEnv(SIMPLE_SYSTEM_PROMPT_ENV, 'false');
    remotePolicy = Object.freeze({
      bundleByModel: Object.freeze({ custom: 'lean' }),
      sectionGates: Object.freeze({}),
    });
    const resolve = await createResolver({ assembler: fakeAssembler() });

    await expect(resolve('custom')).resolves.toMatchObject({
      source: 'default',
      bundle: 'full',
    });
  });

  // 【補足】カスタムプロンプトではバンドルの仕組みを使わず、assembler も呼ばない。
  it('bypasses bundles for custom prompts', async () => {
    remotePolicy = Object.freeze({
      bundleByModel: Object.freeze({ custom: 'lean' }),
      sectionGates: Object.freeze({}),
    });

    const customAssembler = fakeAssembler();
    const customResolve = await createResolver({
      assembler: customAssembler,
      customSystemPrompt: 'CUSTOM',
    });
    await expect(customResolve('custom')).resolves.toMatchObject({
      source: 'custom',
    });
    expect(customAssembler.build).not.toHaveBeenCalled();
  });

  // 【補足】固定本文（custom）でも、CLI が生成した SDK メモリ指示はモデルのバンドルに応じた版
  // （full 用 / lean 用）を選んで付ける。lean の場合 memoryPromptVersion は 'skill' になる。
  it('selects the CLI-generated SDK memory variant for a fixed prompt source', async () => {
    remotePolicy = Object.freeze({
      bundleByModel: Object.freeze({ leanModel: 'lean' }),
      sectionGates: Object.freeze({}),
    });
    const resolve = await createResolver({
      assembler: fakeAssembler(),
      customSystemPrompt: 'CUSTOM',
      promptSurface: 'sdk',
      sdkMemoryState: {
        owner: 'sdk',
        promptsByBundle: Object.freeze({
          full: 'FULL SDK MEMORY',
          lean: 'LEAN SDK MEMORY',
        }),
        shapeKey: 1,
      },
    });

    await expect(resolve('fullModel')).resolves.toMatchObject({
      blocks: expect.arrayContaining([
        { type: 'text', text: expect.stringContaining('FULL SDK MEMORY') },
      ]),
    });
    const lean = await resolve('leanModel');
    expect(lean.memoryPromptVersion).toBe('skill');
    expect(systemPromptToText(lean.blocks)).toContain('LEAN SDK MEMORY');
    expect(systemPromptToText(lean.blocks)).not.toContain('FULL SDK MEMORY');
  });

  // 【補足】SDK の override（完全置換）には CLI 生成のメモリ指示を付けない（利用者の本文を尊重）。
  it('does not append CLI-generated memory instructions to an SDK override', async () => {
    const resolve = await createResolver({
      assembler: fakeAssembler(),
      overrideSystemPrompt: 'SDK OVERRIDE',
      promptSurface: 'sdk',
      sdkMemoryState: {
        owner: 'sdk',
        promptsByBundle: Object.freeze({
          full: 'FULL SDK MEMORY',
          lean: 'LEAN SDK MEMORY',
        }),
        shapeKey: 1,
      },
    });

    const result = await resolve('leanModel');
    expect(systemPromptToText(result.blocks)).toContain('SDK OVERRIDE');
    expect(systemPromptToText(result.blocks)).not.toContain('SDK MEMORY');
  });

  // 【補足】リモートポリシーで有効化したセクションゲートが、assembler へ渡すコンテキストまで届くこと。
  it('forwards enabled section gates into the final assembly context', async () => {
    remotePolicy = Object.freeze({
      bundleByModel: Object.freeze({}),
      sectionGates: Object.freeze({
        'behavior.delivering_work': 'enable',
      }),
    });
    const assembler = fakeAssembler();
    const resolve = await createResolver({ assembler });
    await resolve('custom');

    const context = vi.mocked(assembler.build).mock.calls[0]?.[0] as
      | PromptAssemblyContext
      | undefined;
    expect(context?.enabledSectionGates).toEqual(['behavior.delivering_work']);
  });
});

// 【補足】同じターンの resolve() を再度呼ぶ（例: 同ターン内でもう一度モデルを呼ぶ）と、
// メモリ入力は作り直して最新の内容（memory:updated）を使う一方、それ以外の描画入力
// （createPromptRenderInputs）はターン開始時に 1 回作ったものを再利用すること。
// メモリはターン中のツール実行で更新されうるため、毎回取り直す必要がある【推測】。
it('refreshes memory input on re-resolution while retaining turn bundle policy', async () => {
  const assembler = fakeAssembler();
  mocks.createMemoryPromptInput.mockReturnValue({
    owner: 'native',
    cacheVariant: 'memory:initial',
    computeForBundle: () => 'short',
  });
  const resolve = await createResolver({ assembler });
  await resolve('model');
  expect(
    vi.mocked(assembler.build).mock.calls.at(-1)![0].renderInputs.memory
      ?.cacheVariant,
  ).toBe('memory:initial');
  mocks.createMemoryPromptInput.mockReturnValue({
    owner: 'native',
    cacheVariant: 'memory:updated',
    computeForBundle: () => 'full',
  });
  await resolve('model');
  expect(
    vi.mocked(assembler.build).mock.calls.at(-1)![0].renderInputs.memory
      ?.cacheVariant,
  ).toBe('memory:updated');
  expect(mocks.getSystemContext).not.toHaveBeenCalled();
  expect(mocks.createPromptRenderInputs).toHaveBeenCalledTimes(1);
});
