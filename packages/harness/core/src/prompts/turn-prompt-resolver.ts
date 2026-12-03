/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Per-turn system prompt resolver shared by every host surface.
 *
 * A turn's prompt depends on the *effective model*, which is only known once the
 * request is about to be sent, while everything else (source, render inputs,
 * policy snapshot) is stable for the turn. So hosts prepare once via
 * `createTurnPromptResolver()` and then call the returned resolver with the
 * model. SessionQueryRunner and the local TUI orchestrator both use this,
 * so the model-aware bundle policy cannot drift between the two entry points.
 *
 * 日本語
 * @fileoverview すべてのホスト（surface）で共有する、ターン単位の system prompt リゾルバー。
 *
 * ターンのプロンプトは「実際に使うモデル（effective model）」に依存するが、それはリクエストを送る直前まで
 * 確定しない。一方それ以外（source、描画入力、ポリシーのスナップショット）はターン中は変わらない。
 * そこでホストは `createTurnPromptResolver()` で一度だけ準備し、返ってきた resolver をモデル名付きで呼ぶ。
 * SessionQueryRunner とローカル TUI のオーケストレーターの両方がこれを使うので、
 * モデルに応じた bundle 選択ポリシーが 2 つの入口でずれることがない。
 *
 * 【補足】呼び出し元:
 * - packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts
 * - packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts
 * 全体の流れ: createTurnPromptResolver(options)（ターン開始時）→ resolver(effectiveModel)（送信直前、
 * モデルのフォールバック等で複数回呼ばれうる）→ ./build-system-prompt.ts の buildSystemPromptResultForTurn()
 * → （source='default' なら）SystemPromptAssembler.build()。
 */

import process from 'node:process';
import type { Model } from '../provider/model/model.js';
import {
  isQwenServerModel,
  type QoderListedModel,
} from '../qoder/models/qoder-model-fields.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import {
  getPromptPolicySnapshot,
  type PromptPolicySnapshot,
} from '../config-service/features/promptPolicy.js';
import {
  resolveLocalPromptMode,
  resolvePromptPolicy,
  SIMPLE_SYSTEM_PROMPT_ENV,
  type LocalPromptMode,
} from './bundle-resolver.js';
import { buildSystemPromptResultForTurn } from './build-system-prompt.js';
import {
  readPromptBehaviorOverrides,
  type PromptBehaviorOverrides,
} from './behavior-policy.js';
import {
  resolveEffectivePromptSource,
  type ResolvedPromptSource,
} from './effective-prompt.js';
import {
  createMemoryPromptInput,
  createPromptRenderInputs,
} from './render-inputs.js';
import type { SystemPromptAssembler } from './system-prompt-assembler.js';
import type {
  AgentDefinitionLike,
  PromptAssemblyContext,
  PromptBuildResult,
  PromptRenderInputs,
  PromptSurface,
  SdkMemoryPromptState,
} from './types.js';

export interface TurnPromptResolverOptions {
  /** Host context used to read tools / skills / language for render inputs. （描画入力用にツール / スキル / 言語設定を読み取るためのホストのコンテキスト。） */
  readonly agentLoopContext: AgentLoopContext;
  readonly sessionId: string;
  readonly cwd: string;
  readonly promptSurface: PromptSurface;
  readonly assembler: SystemPromptAssembler | undefined;
  // 【補足】override = system prompt を丸ごと置き換える文字列、custom = ユーザー指定のカスタム本文。
  // どれを使うかは ./effective-prompt.ts の resolveEffectivePromptSource() が決める。
  readonly overrideSystemPrompt?: string;
  readonly customSystemPrompt?: string;
  /** Runtime `--append-system-prompt` equivalent for this turn. （このターン用の、実行時に指定された `--append-system-prompt` 相当の追記文。） */
  readonly appendSystemPrompt?: string;
  /**
   * Startup-level CLI append. SDK runtime append replaces it; other surfaces
   * merge it ahead of their runtime append.
   *
   * 日本語
   * 起動時に CLI で指定された追記文。SDK の実行時追記があればこちらは置き換えられる。
   * 他の surface では、実行時追記の前にこれを結合する。
   */
  readonly cliAppendSystemPrompt?: string;
  readonly mainThreadAgentDefinition?: AgentDefinitionLike;
  readonly sdkMemoryState?: SdkMemoryPromptState;
  /** Invoked after every build so hosts can cache the rendered prompt. （組み立てのたびに呼ばれる。ホストが描画済みプロンプトを保持できるようにするため。） */
  readonly onResult?: (result: PromptBuildResult) => void;
}

// 【補足】createTurnPromptResolver() が返す関数の型。実際に使うモデル名（と、取得済みならモデル情報）を
// 受け取り、そのモデル向けの system prompt を非同期に組み立てて返す。
export type TurnPromptResolver = (
  effectiveModel: string,
  selectedModel?: Model,
) => Promise<PromptBuildResult>;

// 【補足】固定プロンプト（override / custom / agent）使用時に、SDK の bundle 別メモリプロンプト
// （promptsByBundle）を「このモデルで選ばれる bundle の 1 本」に確定させる。
// 固定プロンプトでは節を組み立てないので、bundle 別の選択をここで先に済ませておく必要がある。
// policy が無い（= 組み立て型 source の場合など）か、該当形式でなければ state をそのまま返す。
function resolveFixedSdkMemoryState(
  state: SdkMemoryPromptState,
  effectiveModel: string,
  policy:
    | {
        readonly policy: PromptPolicySnapshot;
        readonly localMode: LocalPromptMode;
      }
    | undefined,
): SdkMemoryPromptState {
  if (!policy || state.owner !== 'sdk' || !('promptsByBundle' in state)) {
    return state;
  }
  const bundle = resolvePromptPolicy({ effectiveModel, ...policy }).bundle;
  return Object.freeze({
    owner: 'sdk',
    prompt: state.promptsByBundle[bundle],
    version: 'skill',
    shapeKey: state.shapeKey,
  });
}

/**
 * Prepares the turn-stable half of the prompt and returns a resolver that
 * finishes the model-dependent half.
 *
 * 日本語
 * プロンプトのうちターン中は変わらない半分を準備し、モデルに依存する残り半分を仕上げる resolver を返す。
 *
 * 【補足】準備段階（この関数本体）:
 * 1. override / agent / custom / default のどれを使うか決める（resolvedSource）
 * 2. default なら描画入力・リモートポリシー・挙動上書き設定を取得（prepareAssembledSource）
 * 3. 固定プロンプト + SDK の bundle 別メモリなら、bundle 選択用のポリシーだけ取得しておく
 * resolver 実行時（モデル確定後）:
 * 4. モデル別設定で frontendGuidance が有効なら、そのモデルがシステムカタログ由来かを確認して有効化
 * 5. メモリ入力だけは最新の設定から作り直し、モデルに応じた PromptAssemblyContext を作る
 * 6. buildSystemPromptResultForTurn() で組み立て、onResult に通知して返す
 */
export async function createTurnPromptResolver(
  options: TurnPromptResolverOptions,
): Promise<TurnPromptResolver> {
  const {
    agentLoopContext,
    promptSurface,
    assembler,
    appendSystemPrompt,
    cliAppendSystemPrompt,
    onResult,
  } = options;
  const sdkMemoryState: SdkMemoryPromptState = options.sdkMemoryState ?? {
    owner: 'native',
  };
  // The three raw prompt inputs only matter here: `resolvedSource` carries the
  // selected source's fixed body from this point on.
  // 生のプロンプト入力 3 つが意味を持つのはここだけ。以降は `resolvedSource` が、選ばれた source の
  // 固定本文を保持して受け渡す。
  const resolvedSource = resolveEffectivePromptSource({
    overrideSystemPrompt: options.overrideSystemPrompt,
    mainThreadAgentDefinition: options.mainThreadAgentDefinition,
    customSystemPrompt: options.customSystemPrompt,
  });

  // Only assembled sources render sections; override / agent prompts are fixed.
  // Everything the assembled path needs hangs off one discriminant, so the
  // resolver below cannot construct a half-populated context.
  //
  // 日本語
  // 節を描画するのは組み立て型の source だけで、override / agent のプロンプトは固定。
  // 組み立て型に必要なものはすべて 1 つの判別値（assembled が undefined かどうか）にぶら下げてあるので、
  // 下の resolver が中途半端に埋まった context を作ってしまうことはない。
  const assembled = prepareAssembledSource(
    resolvedSource.source,
    agentLoopContext,
    promptSurface,
    sdkMemoryState,
  );
  const fixedSdkMemoryPolicy =
    assembled === undefined &&
    sdkMemoryState.owner === 'sdk' &&
    'promptsByBundle' in sdkMemoryState
      ? Object.freeze({
          policy: getPromptPolicySnapshot(),
          localMode: resolveLocalPromptMode(
            process.env[SIMPLE_SYSTEM_PROMPT_ENV],
          ),
        })
      : undefined;

  // 【補足】ここから下が返却する resolver 本体（クロージャ）。上で準備した値を捕捉して使う。
  return async (effectiveModel, selectedModel) => {
    // 【補足】frontendGuidance を有効にする条件（すべて満たす場合）:
    // - 組み立て型 source である
    // - 挙動上書き設定、またはモデル別プロファイルで frontendGuidance=true
    // - 出力スタイルがコーディング指示を外していない
    // - 対象モデルが Qwen サーバーのシステムカタログ由来（ユーザー独自登録のモデルではない）
    // モデル情報が渡されていなければ ModelProviderManager から取得する（非同期）。
    let frontendGuidance: PromptAssemblyContext['frontendGuidance'];
    const profile = assembled?.policy.behaviorByModel?.[effectiveModel];
    if (
      assembled &&
      (assembled.behaviorOverrides.frontendGuidance ??
        profile?.frontendGuidance) === true &&
      assembled.renderInputs.outputStyle?.keepCodingInstructions !== false
    ) {
      const { config } = agentLoopContext;
      const model =
        selectedModel ??
        (config.hasModelProviderManager()
          ? await config.getModelProviderManager().getModel(effectiveModel)
          : undefined);
      if (model?.key === effectiveModel && isSystemCatalogModel(model)) {
        frontendGuidance = { text: profile?.frontendGuidanceText };
      }
    }
    const sdkMemoryStateForTurn = resolveFixedSdkMemoryState(
      sdkMemoryState,
      effectiveModel,
      fixedSdkMemoryPolicy,
    );
    const result = await buildSystemPromptResultForTurn(assembler, {
      resolvedSource,
      promptSurface,
      appendSystemPrompt,
      cliAppendSystemPrompt,
      ...(assembled
        ? {
            assemblyContext: buildAssemblyContext(
              {
                ...assembled,
                // Bundle policy stays pinned for the turn; refresh memory input
                // from the current session configuration.
                // bundle ポリシーはターン中固定のまま。メモリ入力だけは現在のセッション設定から作り直す。
                renderInputs: {
                  ...assembled.renderInputs,
                  memory: createMemoryPromptInput(
                    agentLoopContext,
                    assembled.source,
                    promptSurface,
                    sdkMemoryState,
                  ),
                },
              },
              promptSurface,
              effectiveModel,
              frontendGuidance,
            ),
          }
        : {}),
      sdkMemoryState: sdkMemoryStateForTurn,
    });
    onResult?.(result);
    return result;
  };
}

/**
 * Turn-stable half of an assembled prompt. `undefined` for fixed sources
 * (override / custom / agent), which render no sections at all.
 *
 * 日本語
 * 組み立て型プロンプトのうちターン中は変わらない半分。固定 source（override / custom / agent）では
 * 節を一切描画しないので `undefined` になる。
 * 【補足】policy はリモート配信のプロンプトポリシー（モデル別の bundle や有効ゲート）、localMode は
 * 環境変数 SIMPLE_SYSTEM_PROMPT_ENV によるローカルの簡易モード指定、behaviorOverrides はローカルの挙動上書き設定。
 */
type AssembledPromptPrep = {
  readonly source: 'default';
  readonly renderInputs: PromptRenderInputs;
  readonly policy: PromptPolicySnapshot;
  readonly localMode: LocalPromptMode;
  readonly behaviorOverrides: PromptBehaviorOverrides;
};

function isSystemCatalogModel(model: QoderListedModel): boolean {
  return isQwenServerModel(model) && model.catalogSource === 'system';
}

// 【補足】source が 'default' のときだけ、描画入力・ポリシー等をまとめて準備する。それ以外は undefined。
function prepareAssembledSource(
  source: ResolvedPromptSource['source'],
  agentLoopContext: AgentLoopContext,
  promptSurface: PromptSurface,
  sdkMemoryState: SdkMemoryPromptState,
): AssembledPromptPrep | undefined {
  if (source !== 'default') return undefined;
  const renderInputs = createPromptRenderInputs(
    agentLoopContext,
    source,
    promptSurface,
    sdkMemoryState,
  );
  const policy = getPromptPolicySnapshot();
  const behaviorOverrides = readPromptBehaviorOverrides();
  return {
    source,
    renderInputs,
    policy,
    behaviorOverrides,
    localMode: resolveLocalPromptMode(process.env[SIMPLE_SYSTEM_PROMPT_ENV]),
  };
}

// 【補足】実際に使うモデル名を踏まえて resolvePromptPolicy()（./bundle-resolver.ts）で bundle・有効ゲート・
// communication 方針を決め、SystemPromptAssembler.build() に渡す PromptAssemblyContext を作る。
function buildAssemblyContext(
  prep: AssembledPromptPrep,
  surface: PromptSurface,
  effectiveModel: string,
  frontendGuidance: PromptAssemblyContext['frontendGuidance'],
): PromptAssemblyContext {
  const resolvedPolicy = resolvePromptPolicy({
    effectiveModel,
    localMode: prep.localMode,
    policy: prep.policy,
    behaviorOverrides: prep.behaviorOverrides,
  });
  return Object.freeze({
    source: 'default',
    bundle: resolvedPolicy.bundle,
    frontendGuidance,
    skillApplicabilityGuidance:
      prep.policy.behaviorByModel?.[effectiveModel]?.skillApplicabilityGuidance ===
      true,
    surface,
    renderInputs: prep.renderInputs,
    enabledSectionGates: resolvedPolicy.enabledSectionGates,
    communication: resolvedPolicy.communication,
  });
}
