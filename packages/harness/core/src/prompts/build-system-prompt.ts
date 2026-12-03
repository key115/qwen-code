/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 ターン分のシステムプロンプト（LLM に渡す最初の指示文）を組み立てる。
// プロンプトの出所（source）によって 2 通りに分かれる:
// 1. 'default': SystemPromptAssembler がセクション群（stable=キャッシュしやすい固定部 /
//    dynamic=毎回変わりうる部分）を生成し、dynamic 側に追記プロンプトを足す。
// 2. 'override' / 'custom' / 'agent'（固定本文）: 必須プレフィックス（mandatory-prefix.ts）＋固定本文を
//    stable 側に、追記プロンプトや SDK のメモリプロンプトを dynamic 側に置く。
// 呼び出し元: prompts/turn-prompt-resolver.ts（通常のターン）、hooks/hookRunner.ts（フック用）。
import type { ResolvedPromptSource } from './effective-prompt.js';
import {
  MANDATORY_PREFIX_SEPARATOR,
  renderReplacementMandatoryPrefix,
} from './mandatory-prefix.js';
import {
  areSystemPromptBlocksEnabled,
  systemPromptFromText,
} from './system-prompt.js';
import type { SystemPromptAssembler } from './system-prompt-assembler.js';
import type {
  MemoryPromptVersion,
  PromptAssemblyContext,
  PromptBuildResult,
  PromptSurface,
  SdkMemoryPromptState,
  SystemPrompt,
} from './types.js';

export interface BuildSystemPromptForTurnOptions {
  /**
   * 由调用方用 resolveEffectivePromptSource() 解析好传进来。这里不再接收
   * override / custom / agent 三个原始输入——否则同一套优先级会有两份实现，
   * 而且同时传两者时原始字段会被静默忽略。
   *
   * 日本語
   * 呼び出し側が resolveEffectivePromptSource() で解決済みの値を渡す。ここでは
   * override / custom / agent の 3 つの生の入力をもう受け取らない。受け取ると同じ優先順位の
   * 実装が 2 つ存在することになり、さらに両方渡されたときに生のフィールドが黙って無視されてしまうため。
   */
  readonly resolvedSource: ResolvedPromptSource;
  // 【補足】promptSurface: どの実行面（CLI / SDK / remote_worker など）からのターンか。
  // cliAppendSystemPrompt: 起動時（CLI 引数）に指定された追記プロンプト。
  // appendSystemPrompt: 実行時（SDK の initialize など）に指定された追記プロンプト。
  // assemblyContext: 'default' のときにセクション組み立てに必要な文脈。
  // sdkMemoryState: SDK 側が管理するメモリプロンプトの状態。
  readonly promptSurface?: PromptSurface;
  readonly cliAppendSystemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly assemblyContext?: PromptAssemblyContext;
  readonly sdkMemoryState?: SdkMemoryPromptState;
}

// 【補足】undefined や空文字を除いた要素を区切り文字（MANDATORY_PREFIX_SEPARATOR）で連結する。
// `(part): part is string => ...` は型ガードで、filter 後の型を string[] に絞り込む。
function joinNonEmpty(parts: ReadonlyArray<string | undefined>): string {
  return parts
    .filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    )
    .join(MANDATORY_PREFIX_SEPARATOR);
}

// 【補足】stable（固定部）と dynamic（可変部）を別々のテキストブロックにする。
// 分けておくと、プロンプトキャッシュ（cache-control.ts）で固定部だけをキャッシュ対象にできる。
// 環境変数 `<接頭辞>SYSTEM_PROMPT_BLOCKS` で無効化された場合は 1 つのテキストに結合する。
function buildSystemPromptBlocks(
  stable: string,
  dynamic: string,
): SystemPrompt {
  const parts = [stable, dynamic].filter((part) => part.length > 0);
  if (!areSystemPromptBlocksEnabled()) {
    return systemPromptFromText(parts.join(MANDATORY_PREFIX_SEPARATOR));
  }
  return parts.map((text) => ({ type: 'text', text }));
}

// 【補足】1 ターン分のシステムプロンプトと、そのメタデータ（source・bundle・メモリプロンプトの版）を返す。
export async function buildSystemPromptResultForTurn(
  assembler: SystemPromptAssembler | undefined,
  options: BuildSystemPromptForTurnOptions,
): Promise<PromptBuildResult> {
  const resolved = options.resolvedSource;
  // SDK initialize historically treats its append as an override of the CLI
  // append source. Other surfaces merge the startup and runtime sources.
  // 日本語
  // SDK の initialize は歴史的に、自身の追記プロンプトを CLI の追記の「上書き」として扱う。
  // それ以外の実行面では、起動時と実行時の追記を両方連結する。
  const mergedAppend =
    options.promptSurface === 'sdk'
      ? joinNonEmpty([
          options.appendSystemPrompt !== undefined
            ? options.appendSystemPrompt
            : options.cliAppendSystemPrompt,
        ])
      : joinNonEmpty([
          options.cliAppendSystemPrompt,
          options.appendSystemPrompt,
        ]);

  if (resolved.source === 'default') {
    if (!assembler || !options.assemblyContext) {
      throw new Error(
        `Prompt assembler and assembly context are required for source=${resolved.source}`,
      );
    }
    // 【補足】assembler.build() の第 2 引数はコールバックで、メモリプロンプトを組み込んだ場合に
    // その版（version）を通知してくる。結果に含めて呼び出し側へ返す。
    let memoryPromptVersion: MemoryPromptVersion | undefined;
    const [stableSections, dynamicSections] = await assembler.build(
      options.assemblyContext,
      (version) => {
        memoryPromptVersion = version;
      },
    );
    const memoryMetadata =
      memoryPromptVersion === undefined ? {} : { memoryPromptVersion };
    const dynamic = joinNonEmpty([dynamicSections, mergedAppend]);
    const blocks = buildSystemPromptBlocks(stableSections, dynamic);
    return {
      blocks,
      source: 'default',
      bundle: options.assemblyContext.bundle,
      ...memoryMetadata,
    };
  }

  // Fixed-body sources (override / custom / agent) render no sections, so they
  // never carry an assembly context — `promptSurface` is the only surface here.
  // 日本語
  // 固定本文の source（override / custom / agent）はセクションを描画しないので、assemblyContext を
  // 持たない。ここで実行面を表すのは `promptSurface` だけ。
  const prefix = renderReplacementMandatoryPrefix();
  // SDK overrides omit the main-session memory prompt.
  // SDK の override ではメインセッションのメモリプロンプトを含めない。
  // 【補足】SDK がメモリを所有している場合のみ、'prompt' を持つ形（カスタム文面）ならそれを、
  // そうでなければバンドル別プロンプトの full 版を使う。`'prompt' in obj` はプロパティ有無で
  // ユニオン型を絞り込む TypeScript の書き方。
  const sdkMemoryPrompt =
    resolved.source !== 'override' &&
    options.promptSurface === 'sdk' &&
    options.sdkMemoryState?.owner === 'sdk'
      ? 'prompt' in options.sdkMemoryState
        ? options.sdkMemoryState.prompt
        : options.sdkMemoryState.promptsByBundle.full
      : undefined;
  // The generic override remains absolute. Remote Worker and SDK are protocol
  // compatibility exceptions: develop precomposed their integration append
  // with the override before passing it to QueryEngine.
  // 日本語
  // 汎用の override は絶対（追記も付けない）。Remote Worker と SDK はプロトコル互換のための例外で、
  // 従来（develop ブランチ）は QueryEngine に渡す前に、連携用の追記を override と結合していた。
  // 【補足】remote_worker は実行時の追記だけ、sdk は上で計算した mergedAppend を使う。
  const overrideAppend =
    resolved.source === 'override' &&
    (options.promptSurface === 'remote_worker' ||
      options.promptSurface === 'sdk')
      ? options.promptSurface === 'remote_worker'
        ? joinNonEmpty([options.appendSystemPrompt])
        : mergedAppend
      : undefined;
  const blocks = buildSystemPromptBlocks(
    joinNonEmpty([prefix, resolved.fixedBody]),
    joinNonEmpty([
      resolved.source === 'override' ? overrideAppend : mergedAppend,
      sdkMemoryPrompt,
    ]),
  );
  // 【補足】メモリプロンプトを実際に含めた場合だけ、その版を記録する
  // （カスタム文面なら指定版または 'custom'、バンドル別プロンプトなら 'skill'）。
  const sdkState = options.sdkMemoryState;
  const memoryPromptVersion: MemoryPromptVersion | undefined =
    sdkMemoryPrompt?.trim() && sdkState?.owner === 'sdk'
      ? 'prompt' in sdkState
        ? (sdkState.version ?? 'custom')
        : 'skill'
      : undefined;
  return {
    blocks,
    source: resolved.source,
    ...(memoryPromptVersion === undefined ? {} : { memoryPromptVersion }),
  };
}

// 【補足】メタデータが不要な呼び出し元（hooks/hookRunner.ts など）向けに、ブロックだけを返す薄いラッパー。
export async function buildSystemPromptForTurn(
  assembler: SystemPromptAssembler | undefined,
  options: BuildSystemPromptForTurnOptions,
): Promise<SystemPrompt> {
  return (await buildSystemPromptResultForTurn(assembler, options)).blocks;
}
