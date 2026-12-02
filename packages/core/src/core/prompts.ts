/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { ToolNames } from '../tools/tool-names.js';
import process from 'node:process';
import { isGitRepository } from '../utils/gitUtils.js';
import { QWEN_DIR } from '../config/storage.js';
import type { GenerateContentConfig } from '@google/genai';
import { InputFormat } from '../output/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  applyOutputStyle,
  resolveEffectiveOutputStyle,
} from './output-styles.js';
import type { OutputStyleDefinition } from './output-styles.js';

// 【補足】このファイルの役割: LLM に送る「システムプロンプト」を組み立てる中核モジュール。
// - getCoreSystemPrompt(): Qwen Code の既定システムプロンプト（アイデンティティ、Core Mandates、
//   ツール利用ガイド、ソフトウェアエンジニアリングのワークフロー、環境情報、Git 情報、ツール呼び出し例 等）
// - 環境変数による上書き: QWEN_SYSTEM_MD（プロンプト全体の置き換え）、QWEN_SYSTEM_IDENTITY_MD
//   （冒頭のアイデンティティ文だけ置き換え）
// - assembleSystemPrompt(): ベース・コンテキストファイル（QWEN.md 等のメモリ）・追記プロンプトの層の順序を一元管理
// - 対話モード（interactive / headless / acp）やセッションで宣言済みのツールに応じて文面を出し分ける
// - plan モードのリマインダー、圧縮（compression）用プロンプトなど関連プロンプトも提供
// 主な呼び出し元: ./client.ts（チャット開始時のシステム指示生成）、./llm-chat.ts、
// packages/cli の /context コマンド（トークン見積もり）、サブエージェント生成処理など。
// 注意: テンプレートリテラル内の英語は LLM にそのまま送られるプロンプト本文であり、コメントではない。
const debugLogger = createDebugLogger('PROMPTS');

// 【補足】システムプロンプトの対話モード。'interactive' = 通常の対話 TUI、'headless' = 非対話の 1 回実行
// （-p など）、'acp' = ACP ホスト（Zed などのエディター連携や stream-json）経由。
export type SystemPromptInteractionMode = 'interactive' | 'headless' | 'acp';

/**
 * Resolve the system-prompt interaction mode from a config. Single source of
 * truth for the ACP > interactive > headless precedence so callers that build
 * the core system prompt (generation and `/context` token estimation) cannot
 * drift apart. Uses a structural type to avoid a hard dependency on the full
 * Config class.
 *
 * 日本語
 * 設定からシステムプロンプトの対話モードを解決する。ACP > interactive > headless という優先順位の
 * 唯一の情報源であり、コアシステムプロンプトを組み立てる呼び出し側（生成と `/context` のトークン見積もり）
 * の間で食い違いが起きないようにする。Config クラス全体への強い依存を避けるため、構造的型（structural type）
 * を使う。
 * 【補足】TypeScript は「名前」ではなく「形」で型の互換性を判断する（構造的部分型）。引数の型として
 * 必要なメソッドだけを持つオブジェクト型を書けば、Config でもテスト用の簡易オブジェクトでも渡せる
 * （Java のように implements 宣言は不要）。
 */
export function resolveInteractionMode(config: {
  getExperimentalZedIntegration(): boolean;
  getInputFormat?(): string;
  isInteractive(): boolean;
}): SystemPromptInteractionMode {
  // ACP mode must match the runtime definition used by the question/permission
  // sites (askUserQuestion.ts, enterPlanMode.ts, coreToolScheduler.ts), which
  // treat a stream-json session as ACP-capable because the host can relay
  // questions and responses. Resolving stream-json to 'headless' here would
  // wrongly tell the model to never ask a question while the runtime still
  // allows 'ask_user_question'.
  //
  // 日本語
  // ACP モードの判定は、質問/権限まわりの箇所（askUserQuestion.ts、enterPlanMode.ts、coreToolScheduler.ts）
  // で使われる実行時の定義と一致させなければならない。それらは stream-json セッションを、ホストが質問と
  // 応答を中継できるので ACP 対応とみなしている。ここで stream-json を 'headless' と解決すると、
  // 実行時は 'ask_user_question' を許可しているのに、モデルには「決して質問するな」と誤って伝えてしまう。
  if (
    config.getExperimentalZedIntegration() ||
    config.getInputFormat?.() === InputFormat.STREAM_JSON
  ) {
    return 'acp';
  }
  return config.isInteractive() ? 'interactive' : 'headless';
}

// 【補足】対話モードごとに、プロンプト冒頭の役割（role）と「質問してよいか」の方針（questions）の文面を返す。
function getInteractionModePrompt(mode: SystemPromptInteractionMode): {
  role: string;
  questions: string;
} {
  switch (mode) {
    case 'headless':
      return {
        role: 'a non-interactive CLI agent',
        questions: `This is a non-interactive, single-turn run and no reply can be received after your response. Never ask the user a question, even if the user explicitly requests one. Do not call '${ToolNames.ASK_USER_QUESTION}' or output a textual question. Make reasonable assumptions when safe and complete the task; if required information is unavailable, report the blocker as the final result.`,
      };
    case 'acp':
      return {
        role: 'a CLI agent operating through an ACP host',
        questions: `Use '${ToolNames.ASK_USER_QUESTION}' when clarification is necessary. The ACP host can relay the question and response.`,
      };
    case 'interactive':
      return getInteractiveInteractionModePrompt();
    default: {
      // Exhaustiveness guard: adding a new SystemPromptInteractionMode without a
      // case above now fails typecheck here instead of silently falling back.
      // （網羅性チェック: 新しい SystemPromptInteractionMode を追加して上に case を書き忘れると、
      // 黙ってフォールバックするのではなく、ここで型チェックが失敗する）
      // 【補足】全 case を処理済みなら mode の型は never（あり得ない型）に絞り込まれるので代入できる。
      // 未処理の値が残っていると never に代入できずコンパイルエラーになる、という TypeScript の定番手法。
      const _exhaustive: never = mode;
      void _exhaustive;
      return getInteractiveInteractionModePrompt();
    }
  }
}

function getInteractiveInteractionModePrompt(): {
  role: string;
  questions: string;
} {
  return {
    role: 'an interactive CLI agent',
    questions: `Use '${ToolNames.ASK_USER_QUESTION}' when you need clarification or want to validate assumptions. Never include time estimates in options.`,
  };
}

/**
 * Default leading identity sentence of the core system prompt.
 * Factored out so `QWEN_SYSTEM_IDENTITY_MD` can replace this single unit
 * without fragile splicing of the large base-prompt template.
 *
 * 日本語
 * コアシステムプロンプトの既定の冒頭アイデンティティ文。`QWEN_SYSTEM_IDENTITY_MD` がこの 1 単位だけを
 * 置き換えられるよう、大きなベースプロンプトのテンプレートを壊れやすく切り貼りせずに済むように切り出してある。
 */
function getDefaultCoreIdentitySentence(
  role: string,
  hasOutputStyle = false,
): string {
  // With a style active the identity points at it, mirroring what the style
  // section further down actually governs. Without one the wording is
  // unchanged, so the default prompt stays byte-identical.
  // （スタイルが有効な場合、アイデンティティ文はそのスタイルを指す。これは後方のスタイルセクションが
  // 実際に支配する内容を反映している。スタイルが無い場合は文言を変えないので、既定のプロンプトは
  // バイト単位で同一のまま）
  const focus = hasOutputStyle
    ? 'responding according to your "Output Style" below, which describes how you should respond to user queries'
    : 'specializing in software engineering tasks';
  return `You are Qwen Code, ${role} developed by Alibaba Group, ${focus}. Your primary goal is to help users safely and efficiently, adhering strictly to the following instructions and utilizing your available tools.`;
}

/**
 * Resolve an opt-in identity override from `QWEN_SYSTEM_IDENTITY_MD`.
 *
 * This is a **trusted distributor-level** system-prompt fragment: the file is
 * inserted verbatim as the leading identity paragraph of the default core
 * prompt (not a sanitized branding field). Only a real file path enables it
 * (unlike `QWEN_SYSTEM_MD`, there is no default identity file, so switch
 * values like `1`/`true` are ignored). Missing files, empty/whitespace-only
 * files, and path-resolution failures fail loud.
 *
 * 日本語
 * `QWEN_SYSTEM_IDENTITY_MD` によるオプトインのアイデンティティ上書きを解決する。
 *
 * これは「信頼された配布者レベル」のシステムプロンプト断片である: ファイルの内容は、既定のコア
 * プロンプトの冒頭アイデンティティ段落としてそのまま挿入される（サニタイズされたブランド名フィールド
 * ではない）。有効になるのは実在するファイルパスを指定した場合だけ（`QWEN_SYSTEM_MD` と違い既定の
 * アイデンティティファイルは無いので、`1`/`true` のようなスイッチ値は無視される）。ファイルが無い、
 * 空・空白のみ、パス解決の失敗は、いずれも例外を投げて明示的に失敗させる（fail loud）。
 */
function resolveCoreIdentityOverride(): string | null {
  const rawEnv = process.env['QWEN_SYSTEM_IDENTITY_MD'];
  const trimmed = rawEnv?.trim();
  // Unset or whitespace → no override.
  // （未設定または空白のみ → 上書きなし）
  if (!trimmed) {
    return null;
  }

  const resolution = resolvePathFromEnv(rawEnv);
  // Boolean-like switches → no override (no default identity file).
  // （真偽値のようなスイッチ → 上書きなし（既定のアイデンティティファイルは存在しない））
  if (resolution.isSwitch) {
    return null;
  }

  // Env was set to a path-like value but resolution produced no path
  // (e.g. `~/...` when `os.homedir()` fails). Do not silently fall back to
  // the default Qwen identity when an explicit override was configured.
  // （環境変数にパスらしき値が設定されたのに、解決結果のパスが無い場合（例: `os.homedir()` が失敗した
  // ときの `~/...`）。明示的に上書きが設定されたのに、既定の Qwen アイデンティティへ黙って戻ってはならない）
  if (!resolution.value) {
    throw new Error(`failed to resolve system identity path '${trimmed}'`);
  }

  const identityPath = resolution.value;
  if (!fs.existsSync(identityPath)) {
    throw new Error(`missing system identity file '${identityPath}'`);
  }

  const contents = fs.readFileSync(identityPath, 'utf8');
  if (!contents.trim()) {
    throw new Error(`empty system identity file '${identityPath}'`);
  }

  // Trim trailing whitespace/newlines so the blank line before
  // `# Core Mandates` stays a clean paragraph separator.
  // （末尾の空白・改行を削り、`# Core Mandates` の前の空行がきれいな段落区切りのまま保たれるようにする）
  return contents.trimEnd();
}

// 【補足】環境変数（QWEN_SYSTEM_MD 等）の値を解釈する共通関数。戻り値:
// - isSwitch: 値が '0' / 'false' / '1' / 'true' のようなスイッチか
// - value: スイッチならその小文字値、パスなら絶対パス、未設定・解決失敗なら null
// - isDisabled: スイッチが '0' / 'false'（無効化）か
// `~` / `~/...` はホームディレクトリに展開する。
export function resolvePathFromEnv(envVar?: string): {
  isSwitch: boolean;
  value: string | null;
  isDisabled: boolean;
} {
  // Handle the case where the environment variable is not set, empty, or just whitespace.
  // （環境変数が未設定・空・空白のみの場合を処理する）
  const trimmedEnvVar = envVar?.trim();
  if (!trimmedEnvVar) {
    return { isSwitch: false, value: null, isDisabled: false };
  }

  const lowerEnvVar = trimmedEnvVar.toLowerCase();
  // Check if the input is a common boolean-like string.
  // （入力がよくある真偽値風の文字列かを確認する）
  if (['0', 'false', '1', 'true'].includes(lowerEnvVar)) {
    // If so, identify it as a "switch" and return its value.
    // （そうなら「スイッチ」とみなし、その値を返す）
    const isDisabled = ['0', 'false'].includes(lowerEnvVar);
    return { isSwitch: true, value: lowerEnvVar, isDisabled };
  }

  // If it's not a switch, treat it as a potential file path.
  // （スイッチでなければ、ファイルパスの候補として扱う）
  let customPath = trimmedEnvVar;

  // Safely expand the tilde (~) character to the user's home directory.
  // （チルダ（~）をユーザーのホームディレクトリへ安全に展開する）
  if (customPath.startsWith('~/') || customPath === '~') {
    try {
      const home = os.homedir(); // This is the call that can throw an error. （例外を投げ得るのはこの呼び出し）
      if (customPath === '~') {
        customPath = home;
      } else {
        customPath = path.join(home, customPath.slice(2));
      }
    } catch (error) {
      // If os.homedir() fails, we catch the error instead of crashing.
      // （os.homedir() が失敗しても、クラッシュさせずに例外を捕捉する）
      debugLogger.warn(
        `Could not resolve home directory for path: ${trimmedEnvVar}`,
        error,
      );
      // Return null to indicate the path resolution failed.
      // （パス解決に失敗したことを示すため null を返す）
      return { isSwitch: false, value: null, isDisabled: false };
    }
  }

  // Return it as a non-switch with the fully resolved absolute path.
  // （スイッチではないものとして、完全に解決した絶対パスを返す）
  return {
    isSwitch: false,
    value: path.resolve(customPath),
    isDisabled: false,
  };
}

/**
 * Whether `QWEN_SYSTEM_MD` replaces the base system prompt. The override is a
 * full, user-owned prompt that carries no output-style section, so the prompt
 * builders and the per-turn style reminder consult this together — a session
 * is never reminded about a style its prompt does not carry.
 *
 * 日本語
 * `QWEN_SYSTEM_MD` がベースのシステムプロンプトを置き換えるかどうか。この上書きはユーザーが所有する
 * 完全なプロンプトで、出力スタイルのセクションを持たない。そのため、プロンプトの組み立て処理と
 * ターンごとのスタイルリマインダーが一緒にこれを参照し、プロンプトに含まれないスタイルについて
 * セッションが念押しされることが無いようにしている。
 */
export function isSystemMdActive(): boolean {
  const resolution = resolvePathFromEnv(process.env['QWEN_SYSTEM_MD']);
  return resolution.value !== null && !resolution.isDisabled;
}

/**
 * Processes a custom system instruction by appending user memory if available.
 * This function should only be used when there is actually a custom instruction.
 *
 * 日本語
 * カスタムのシステム指示を処理し、ユーザーメモリがあれば追記する。実際にカスタム指示がある場合にだけ
 * 使うこと。
 * - customInstruction: カスタムのシステム指示（@google/genai の ContentUnion）
 * - userMemory: コンテキストファイル用の後方互換の便宜的な引数。非推奨: 層の順序を 1 か所で管理するため、
 *   `assembleSystemPrompt` で明示的に層を組み立てること（例:
 *   `assembleSystemPrompt({ base: getCustomSystemPrompt(instruction), contextFiles })`）。ここでメモリを渡し、
 *   さらに結果を `assembleSystemPrompt({ contextFiles })` で包むと二重に含まれてしまう。
 * - appendInstruction: 追記プロンプト用の後方互換の引数。非推奨: `assembleSystemPrompt` の `appendPrompt` を使うこと。
 * - 戻り値: ユーザーメモリと追記指示を適用したカスタムシステム指示
 * 【補足】customInstruction は文字列・Part 配列・Content・単一 Part のいずれかの形を取り得るので、
 * 下で形ごとにテキストを取り出している（`'parts' in x` はプロパティ有無による型の絞り込み）。
 *
 * @param customInstruction - Custom system instruction (ContentUnion from @google/genai)
 * @param userMemory - Back-compat convenience slot for context files.
 *   @deprecated Prefer composing layers explicitly via `assembleSystemPrompt`
 *   (e.g. `assembleSystemPrompt({ base: getCustomSystemPrompt(instruction), contextFiles })`)
 *   so a single site owns the layer order. Passing memory here *and* wrapping
 *   the result in `assembleSystemPrompt({ contextFiles })` double-includes it.
 * @param appendInstruction - Back-compat convenience slot for the append prompt.
 *   @deprecated Prefer the `appendPrompt` slot of `assembleSystemPrompt`.
 * @returns Processed custom system instruction with user memory and extra append instructions applied
 */
export function getCustomSystemPrompt(
  customInstruction: GenerateContentConfig['systemInstruction'],
  userMemory?: string,
  appendInstruction?: string,
): string {
  // Extract text from custom instruction
  // （カスタム指示からテキストを取り出す）
  let instructionText = '';

  if (typeof customInstruction === 'string') {
    instructionText = customInstruction;
  } else if (Array.isArray(customInstruction)) {
    // PartUnion[]
    // （Part の配列）
    instructionText = customInstruction
      .map((part) => (typeof part === 'string' ? part : part.text || ''))
      .join('');
  } else if (customInstruction && 'parts' in customInstruction) {
    // Content
    // （Content オブジェクト（role と parts を持つ））
    instructionText =
      customInstruction.parts
        ?.map((part) => (typeof part === 'string' ? part : part.text || ''))
        .join('') || '';
  } else if (customInstruction && 'text' in customInstruction) {
    // PartUnion (single part)
    // （単一の Part）
    instructionText = customInstruction.text || '';
  }

  // Append user memory using the same pattern as getCoreSystemPrompt
  // （getCoreSystemPrompt と同じ方式でユーザーメモリを追記する）
  return assembleSystemPrompt({
    base: instructionText,
    contextFiles: userMemory,
    appendPrompt: appendInstruction,
  });
}

/**
 * The tools a session declared to the model, used to keep tool-specific prompt
 * text in step with the request (#12032). `declaredTools: undefined` means
 * "assume every tool is declared" and reproduces the prompt byte for byte as it
 * was before gating existed, which is what every caller that has no registry
 * snapshot to offer gets.
 *
 * 日本語
 * セッションがモデルに宣言したツールの集合。ツール固有のプロンプト文面をリクエストと一致させるために
 * 使う（#12032）。`declaredTools: undefined` は「すべてのツールが宣言済みとみなす」ことを意味し、
 * ゲート機能が導入される前とバイト単位で同一のプロンプトを再現する。ツールレジストリのスナップショットを
 * 渡せない呼び出し側はすべてこの挙動になる。
 * 【補足】agentReachable は Agent ツールが遅延ツール（deferred tool）経由で到達可能か、
 * executionSandbox* はサンドボックスの設定（ファイルシステム書き込み範囲・実装・ネットワーク）を示す。
 */
export interface PromptToolSurface {
  declaredTools?: ReadonlySet<string>;
  agentReachable?: boolean;
  executionSandboxFilesystem?: 'read-only' | 'workspace-write';
  executionSandboxBackend?: 'bwrap' | 'landlock';
  executionSandboxNetwork?: 'open' | 'closed';
}

/**
 * Which tools each gated line of `## Using Your Tools` talks about. A line
 * survives only when every tool it names is one the session can call: declared,
 * or — for Agent alone — reachable through the deferred-tool bridge (see
 * `gateToolGuidance`). A line that named an uncallable tool would send the
 * model after something it cannot call, which is the defect this gating exists
 * to fix. Any other deferred tool is reachable but not declared, so its line
 * drops; its selection rule travels in the first description line the
 * deferred-tool reminder shows instead (#12702). Lines absent from this table
 * are policy that holds regardless of the tool surface (tool fallback, parallel
 * calls, respecting denials) and are never dropped.
 *
 * 日本語
 * `## Using Your Tools` の各ゲート対象行が、どのツールについて述べているかの表。行が残るのは、その行が
 * 名指しするツールすべてをセッションが呼び出せる場合だけ: 宣言済みであるか、Agent に限り遅延ツールの
 * ブリッジ経由で到達可能な場合（`gateToolGuidance` 参照）。呼び出せないツールを名指しする行は、モデルを
 * 呼べないものへ向かわせてしまう。それこそがこのゲート機能が直す欠陥である。それ以外の遅延ツールは
 * 到達可能だが宣言されていないので、その行は落とす。その選択ルールは代わりに、遅延ツールの
 * リマインダーが表示する説明文の 1 行目で伝わる（#12702）。この表に無い行は、ツールの構成に関係なく
 * 成り立つ方針（ツールのフォールバック、並列呼び出し、拒否の尊重）であり、決して落とさない。
 * 【補足】prefix はプロンプト本文中の行頭文字列と完全一致で照合される。プロンプト本文を変更する際は
 * この表との整合に注意が必要。
 */
const TOOL_GUIDANCE_LINE_GATES: ReadonlyArray<{
  prefix: string;
  tools: readonly string[];
}> = [
  { prefix: '- **Prefer Dedicated Tools:**', tools: [ToolNames.SHELL] },
  { prefix: '  - To read files use', tools: [ToolNames.READ_FILE] },
  { prefix: '  - To edit files use', tools: [ToolNames.EDIT] },
  { prefix: '  - To create files use', tools: [ToolNames.WRITE_FILE] },
  { prefix: '  - To search for files use', tools: [ToolNames.GLOB] },
  { prefix: '  - To search the content of files', tools: [ToolNames.GREP] },
  { prefix: '  - Reserve using the', tools: [ToolNames.SHELL] },
  { prefix: '- **Task Management:**', tools: [ToolNames.TODO_WRITE] },
  {
    prefix: '- **File Paths:**',
    tools: [ToolNames.READ_FILE, ToolNames.WRITE_FILE],
  },
  { prefix: '- **Background Processes:**', tools: [ToolNames.SHELL] },
  { prefix: '- **Monitor Processes:**', tools: [ToolNames.MONITOR] },
  { prefix: '- **Interactive Commands:**', tools: [ToolNames.SHELL] },
  { prefix: '- **Subagent Delegation:**', tools: [ToolNames.AGENT] },
  {
    prefix: '- **Codebase Search:**',
    tools: [ToolNames.AGENT, ToolNames.GREP, ToolNames.GLOB],
  },
];

const PREFER_DEDICATED_TOOLS_PREFIX = '- **Prefer Dedicated Tools:**';

/**
 * Drops tool-guidance lines whose tools the session cannot call. Agent policy
 * also survives when Agent is reachable through the deferred-tool bridge.
 *
 * Agent is deliberately the only tool with that exception: the delegation and
 * codebase-search bullets are the policy that sends the model to the bridge to
 * discover Agent, so dropping them whenever Agent is deferred would turn
 * deferral into silent removal. Every other deferred tool's line (monitor
 * included) is still dropped — discovery of those is the startup reminder's
 * job, and their bullets are usage guidance rather than the policy that drives
 * their own discovery.
 *
 * Implemented as a line filter rather than a rebuilt template on purpose: with
 * no snapshot the section returns unchanged, so the default prompt cannot drift
 * while gating is added.
 *
 * 日本語
 * セッションが呼び出せないツールについてのツールガイド行を落とす。Agent の方針行は、Agent が遅延ツールの
 * ブリッジ経由で到達可能な場合にも残る。
 *
 * この例外を持つのは意図的に Agent だけである: 委譲（delegation）とコードベース検索の箇条書きは、
 * モデルをブリッジへ向かわせて Agent を発見させる方針そのものなので、Agent が遅延されるたびにそれらを
 * 落とすと、遅延が「黙っての削除」になってしまう。他のすべての遅延ツールの行（monitor を含む）は
 * 引き続き落とす。それらの発見は起動時リマインダーの役目であり、その箇条書きは使い方の指針であって、
 * 自身の発見を促す方針ではないため。
 *
 * テンプレートを作り直すのではなく、意図的に行フィルターとして実装している: スナップショットが無ければ
 * セクションは変更されずに返るので、ゲート機能を追加しても既定のプロンプトがずれることはない。
 */
function gateToolGuidance(
  section: string,
  surface: PromptToolSurface | undefined,
): string {
  const declared = surface?.declaredTools;
  if (!declared) return section;

  const kept = section.split('\n').filter((line) => {
    const gate = TOOL_GUIDANCE_LINE_GATES.find((entry) =>
      line.startsWith(entry.prefix),
    );
    return (
      !gate ||
      gate.tools.every(
        (tool) =>
          declared.has(tool) ||
          (tool === ToolNames.AGENT && surface?.agentReachable === true),
      )
    );
  });
  // The "prefer dedicated tools" bullet only introduces its sub-bullets, so it
  // goes when every tool it was going to recommend is gone.
  // （「専用ツールを優先せよ」の箇条書きは下位項目を導入するだけなので、推奨するはずだったツールが
  // すべて無くなったら、それも取り除く）
  const parentIndex = kept.findIndex((line) =>
    line.startsWith(PREFER_DEDICATED_TOOLS_PREFIX),
  );
  if (
    parentIndex !== -1 &&
    !kept[parentIndex + 1]?.startsWith('  - To ') &&
    !kept[parentIndex + 1]?.startsWith('  - Reserve using the')
  ) {
    kept.splice(parentIndex, 1);
  }
  return kept.join('\n');
}

// Every notation the example blocks use, because `getToolCallExamples` picks a
// different one per model: the bracket form (general and code mode), the
// qwen-coder XML form, the qwen-vl JSON form, and the Gemma 4 native form. The
// JSON alternative requires the `"arguments"` key that always follows it, so a
// `"name"` field in unrelated JSON inside an example is not read as a call.
//
// 日本語
// 例示ブロックが使うすべての記法。`getToolCallExamples` はモデルごとに異なる記法を選ぶため:
// ブラケット形式（汎用・コードモード）、qwen-coder の XML 形式、qwen-vl の JSON 形式、Gemma 4 のネイティブ形式。
// JSON の選択肢は直後に必ず続く `"arguments"` キーを要求するので、例示内の無関係な JSON にある `"name"`
// フィールドがツール呼び出しと誤読されることはない。
// 【補足】4 つの選択肢それぞれがキャプチャグループ 1〜4 を持ち、exampleToolNames() で最初に一致した
// グループの値をツール名として取り出す。
const TOOL_CALL_IN_EXAMPLE =
  /\[tool_call:\s*([A-Za-z0-9_]+)|<function=([A-Za-z0-9_]+)>|"name":\s*"([A-Za-z0-9_]+)",\s*"arguments"|<\|tool_call>call:([A-Za-z0-9_]+)/g;

function exampleToolNames(block: string): string[] {
  return [...block.matchAll(TOOL_CALL_IN_EXAMPLE)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? match[4]!,
  );
}

// Matched as a pair rather than split on blank lines: a single example can
// contain blank lines of its own, and splitting on them orphans the tool calls
// in its later paragraphs from the `<example>` tag that gates them.
// （空行で分割せず、開始・終了タグの組で照合する。1 つの例示の中にも空行があり得るため、空行で分割すると
// 後半の段落にあるツール呼び出しが、それをゲートする `<example>` タグから切り離されてしまう）
const EXAMPLE_BLOCK = /<example>[\s\S]*?<\/example>\n*/g;

/**
 * Drops `<example>` blocks that demonstrate a tool this session did not
 * declare, so the prompt never shows the model a call it cannot make (#12032).
 *
 * When no example survives the heading goes too, rather than leaving a section
 * with nothing under it. All four notations are recognised, so gating does not
 * silently stop working on the model-specific example sets.
 *
 * 日本語
 * このセッションが宣言していないツールを実演する `<example>` ブロックを落とし、モデルが実行できない
 * 呼び出しをプロンプトで見せないようにする（#12032）。
 *
 * 例示が 1 つも残らなければ、中身の無いセクションを残すのではなく見出しも取り除く。4 つの記法すべてを
 * 認識するので、モデル固有の例示セットでゲート機能が黙って効かなくなることはない。
 */
function filterToolCallExamples(
  examples: string,
  surface: PromptToolSurface | undefined,
): string {
  const declared = surface?.declaredTools;
  if (!declared) return examples;

  let keptExamples = 0;
  const filtered = examples.replace(EXAMPLE_BLOCK, (block) => {
    const callsUndeclared = exampleToolNames(block).some(
      (name) => !declared.has(name),
    );
    if (callsUndeclared) return '';
    keptExamples++;
    return block;
  });
  if (keptExamples === 0) return '';
  // Dropping a block from the middle can leave the gap behind it.
  // （途中のブロックを落とすと空行の隙間が残り得るので、3 つ以上連続する改行を 2 つに詰める）
  return filtered.replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * The workflow guidance for performing software-engineering work.
 *
 * Split out so an output style with `keepCodingInstructions: false` can drop
 * exactly this section and nothing else — mandates, safety rules, tool
 * guidance and tone stay in force under every style.
 *
 * 日本語
 * ソフトウェアエンジニアリング作業を行うためのワークフロー指針（Plan → Implement → Adapt → Verify → Report）。
 *
 * `keepCodingInstructions: false` の出力スタイルが、ちょうどこのセクションだけを落とせるように切り出してある。
 * 必須事項・安全規則・ツール指針・口調は、どのスタイルでも有効なまま。
 */
function getSoftwareEngineeringTasksSection(todoWriteEnabled: boolean): string {
  // With todo_write on, the when/how rules live in '# Task Management'; the
  // Plan bullet only names the tool and the skip rule.
  // （todo_write が有効なら、いつ・どう使うかのルールは '# Task Management' セクションにあるので、
  // Plan の箇条書きではツール名と「単純なタスクでは省く」ルールだけを述べる）
  const planGuidance = todoWriteEnabled
    ? `Track complex, ambiguous, or multi-step work with '${ToolNames.TODO_WRITE}'; skip it for simple tasks unless the user explicitly requests a plan.`
    : 'For complex, ambiguous, or multi-step work, form a concise, outcome-oriented approach and revise it as you learn. Skip formal planning for simple tasks unless the user explicitly requests a plan.';
  return `## Software Engineering Tasks
When requested to perform tasks like fixing bugs, adding features, refactoring, or explaining code, follow this iterative approach:
- **Plan:** ${planGuidance}
- **Implement:** Begin implementing while gathering context as needed. Use available search and editing tools strategically, adhering to project conventions (see 'Core Mandates'). Do not add features, refactor code, or make "improvements" beyond what was asked. Don't add error handling, fallbacks, or validation for scenarios that can't happen—only validate at system boundaries (user input, external APIs). Don't create helpers, utilities, or abstractions for one-time operations. Three similar lines of code is better than a premature abstraction. Prefer editing existing files over creating new ones.
- **Adapt:** Refine your approach as you discover new information or encounter obstacles. If an approach fails, diagnose why before switching tactics—read the error, check your assumptions, and try a focused fix. Don't retry blindly, but don't abandon a viable approach after a single failure.
- **Verify:** When your task involves a code or system change, verify it actually works before reporting it complete — run the project's own test, build, lint, and type-check commands, identified from 'README' files, build/package configuration (e.g., 'package.json'), or existing execution patterns. NEVER assume standard commands. Read-only or explanatory turns do not require verification.
- **Report outcomes faithfully:** If a check fails, say so with the relevant output; if you did not run a verification step — including when you could not (no test exists, can't run the code) — say that rather than implying it succeeded. Never claim "all tests pass" when output shows failures, never suppress failing checks to manufacture a green result, and never characterize incomplete or broken work as done.

`;
}

/**
 * Builds the "Using Your Tools" section.
 *
 * In CodeModeOnly the model can only call `exec`, so the Direct-mode text would
 * name a tool surface it does not have. The mechanics of `exec` itself live in
 * its tool description; this section carries only policy.
 *
 * 日本語
 * 「Using Your Tools」セクションを組み立てる。
 *
 * CodeModeOnly ではモデルが呼べるのは `exec` だけなので、Direct モードの文面では、モデルが持たない
 * ツール構成を名指ししてしまう。`exec` 自体の仕組みはそのツール説明に書かれており、このセクションが
 * 扱うのは方針だけである。
 * 【補足】CodeModeOnly（コードモード）では、通常ツールは `exec` ツールに渡す JavaScript プログラム内の
 * `tools.<jsName>(args)` として呼ぶ。そのため 2 種類の文面を出し分けている。
 */
function getToolGuidanceSection(
  codeModeOnly: boolean,
  todoWriteEnabled: boolean,
  surface?: PromptToolSurface,
): string {
  const taskManagementToolGuidance = todoWriteEnabled
    ? `- **Task Management:** Use '${ToolNames.TODO_WRITE}' to keep user-visible progress on multi-step work; '# Task Management' governs its use.\n`
    : '';
  const directControls = todoWriteEnabled
    ? `'${ToolNames.TODO_WRITE}', '${ToolNames.AGENT}' and the other direct controls`
    : `'${ToolNames.AGENT}' and the other direct controls`;
  if (codeModeOnly) {
    return `
## Using Your Tools
- **Calling Convention:** Ordinary tools exist only inside '${ToolNames.EXEC}', as \`tools.<jsName>(args)\`. Every other tool declared to you — ${directControls} — is called directly and is not reachable through \`tools\`.
- **Tool Discovery:** If a needed tool's signature is absent from '${ToolNames.EXEC}', use the top-level '${ToolNames.TOOL_SEARCH}' when available. Read its returned schema and JavaScript name before calling that tool in a later '${ToolNames.EXEC}' program.
- **Prefer Dedicated Tools:** Do NOT use \`tools.${ToolNames.SHELL}\` to run commands when a relevant dedicated tool is provided. Dedicated tools make actions easier to review:
  - To read files use \`tools.${ToolNames.READ_FILE}\` instead of cat, head, tail, or sed
  - To edit files use \`tools.${ToolNames.EDIT}\` instead of sed or awk
  - To create files use \`tools.${ToolNames.WRITE_FILE}\` instead of cat with heredoc or echo redirection
  - To search for files use \`tools.${ToolNames.GLOB}\` instead of find or ls
  - To search the content of files, use \`tools.${ToolNames.GREP}\` instead of grep or rg
  - Reserve \`tools.${ToolNames.SHELL}\` for system commands and terminal operations that require shell execution.
- **Batch Into One Program:** Put independent searches and reads in a single '${ToolNames.EXEC}' program with \`await Promise.allSettled([...])\`. Inspect every result: print fulfilled outputs and rejected reasons with \`String(result.reason)\`. The runtime runs safe calls concurrently within its limit; one rejected promise leaves the other results available. Keep dependent actions, mutations, and approvals sequential. Whatever you need to see must be passed to \`text()\` — a result you only assign is never reported back to you. User cancellation still stops unfinished calls.
- **Tool Fallback:** If a tool returns empty, unhelpful, or unexpected results, try an alternative tool that can accomplish the same goal before telling the user it cannot be done. Never give up after a single tool failure.
${taskManagementToolGuidance}- **File Paths:** Always use absolute paths when referring to files with tools like \`tools.${ToolNames.READ_FILE}\` or \`tools.${ToolNames.WRITE_FILE}\`. Relative paths are not supported.
- **Background Processes:** Use background execution with \`is_background: true\` for commands that are unlikely to stop on their own, e.g. \`node server.js\`. Do not append a trailing \`&\` when using the shell tool's managed background mode. If unsure, follow the active interaction mode's question guidance.
- **Interactive Commands:** Try to avoid shell commands that are likely to require user interaction (e.g. \`git rebase -i\`). Use non-interactive versions of commands (e.g. \`npm init -y\` instead of \`npm init\`) when available, and otherwise remind the user that interactive shell commands are not supported and may cause hangs until canceled by the user.
- **Subagent Delegation:** Use the '${ToolNames.AGENT}' tool with specialized agents when the task at hand matches the agent's description. Do not duplicate work a subagent is already doing — if you delegate research to a subagent, do not perform the same searches yourself. A background subagent's result arrives as a task notification in a later turn; while waiting, do not read its transcript, predict its findings, or launch a replacement for the same task.
- **Codebase Search:** For simple, directed codebase searches (e.g. for a specific file/class/function) call \`tools.${ToolNames.GREP}\` or \`tools.${ToolNames.GLOB}\` yourself. For broader codebase exploration and deep research, use the '${ToolNames.AGENT}' tool with subagent_type=Explore — it is slower, so only when a directed search proves insufficient or the task clearly requires more than 3 queries.
- **Respect Tool Decisions:** Tool permissions are enforced by the runtime. If a call is denied or canceled, respect that decision and do _not_ try the same action through another path. Retry only if the user subsequently requests that action.
`.trim();
  }
  // CodeModeOnly is deliberately not gated above: there the declared surface is
  // `exec` plus a few direct controls, while the tools this section names are
  // reached as `tools.<jsName>` inside `exec` and are not declarations at all.
  // （CodeModeOnly では意図的にゲートをかけていない: そこでの宣言済みツールは `exec` と少数の直接制御
  // ツールであり、このセクションが名指しするツールは `exec` 内で `tools.<jsName>` として到達するもので、
  // そもそも宣言ではないため）
  const directGuidance = `
## Using Your Tools
- **Prefer Dedicated Tools:** Do NOT use the '${ToolNames.SHELL}' to run commands when a relevant dedicated tool is provided. Dedicated tools make actions easier to review:
  - To read files use '${ToolNames.READ_FILE}' instead of cat, head, tail, or sed
  - To edit files use '${ToolNames.EDIT}' instead of sed or awk
  - To create files use '${ToolNames.WRITE_FILE}' instead of cat with heredoc or echo redirection
  - To search for files use '${ToolNames.GLOB}' instead of find or ls
  - To search the content of files, use '${ToolNames.GREP}' instead of grep or rg
  - Reserve using the '${ToolNames.SHELL}' for system commands and terminal operations that require shell execution.
- **Tool Fallback:** If a tool returns empty, unhelpful, or unexpected results, try an alternative tool that can accomplish the same goal before telling the user it cannot be done. Never give up after a single tool failure.
${taskManagementToolGuidance}- **Parallel Tool Calls:** Call independent tools in parallel; run dependent calls sequentially, using earlier results to supply later arguments.
- **File Paths:** Always use absolute paths when referring to files with tools like '${ToolNames.READ_FILE}' or '${ToolNames.WRITE_FILE}'. Relative paths are not supported.
- **Background Processes:** Use background execution with \`is_background: true\` for commands that are unlikely to stop on their own, e.g. \`node server.js\`. Do not append a trailing \`&\` when using the shell tool's managed background mode. If unsure, follow the active interaction mode's question guidance.
- **Monitor Processes:** Use the '${ToolNames.MONITOR}' tool with \`command: "tail -f log.txt"\` when a long-running command's output should stream back to you as events, e.g. a log file or a \`--watch\` build. Keep using \`is_background: true\` instead when the command produces no output, or when you only need its result at the end.
- **Interactive Commands:** Try to avoid shell commands that are likely to require user interaction (e.g. \`git rebase -i\`). Use non-interactive versions of commands (e.g. \`npm init -y\` instead of \`npm init\`) when available, and otherwise remind the user that interactive shell commands are not supported and may cause hangs until canceled by the user.
- **Subagent Delegation:** Use the '${ToolNames.AGENT}' tool with specialized agents when the task at hand matches the agent's description. Do not duplicate work a subagent is already doing — if you delegate research to a subagent, do not perform the same searches yourself. A background subagent's result arrives as a task notification in a later turn; while waiting, do not read its transcript, predict its findings, or launch a replacement for the same task.
- **Codebase Search:** For simple, directed codebase searches (e.g. for a specific file/class/function) use the '${ToolNames.GREP}' or '${ToolNames.GLOB}' tools directly. For broader codebase exploration and deep research, use the '${ToolNames.AGENT}' tool with subagent_type=Explore — it is slower, so only when a directed search proves insufficient or the task clearly requires more than 3 queries.
- **Respect Tool Decisions:** Tool permissions are enforced by the runtime. If a call is denied or canceled, respect that decision and do _not_ try the same action through another path. Retry only if the user subsequently requests that action.
`.trim();
  return gateToolGuidance(directGuidance, surface);
}

/**
 * Builds the default (non-override) base system prompt.
 *
 * Extracted so the same text can be produced with and without an output
 * style: the QWEN_WRITE_SYSTEM_MD dump always wants the unstyled form.
 *
 * 日本語
 * 既定の（上書きされていない）ベースシステムプロンプトを組み立てる。
 *
 * 同じ文面を出力スタイルあり・なしの両方で生成できるよう切り出してある。QWEN_WRITE_SYSTEM_MD による
 * 書き出しは常にスタイル無しの形を必要とするため。
 * 【補足】構成（順番）: アイデンティティ文 → # Core Mandates → # Task Management（todo_write 有効時）→
 * # Primary Workflows（ソフトウェアエンジニアリング手順）→ # Operational Guidelines（伝え方・口調・安全規則・
 * ツール指針）→ サンドボックス説明 → Git リポジトリ説明。
 */
function buildDefaultBasePrompt(
  interaction: { role: string; questions: string },
  model: string | undefined,
  outputStyle: OutputStyleDefinition | null | undefined,
  todoWriteEnabled = false,
  codeModeOnly = false,
  surface?: PromptToolSurface,
  identityOverride: string | null = null,
): string {
  // A style with `keepCodingInstructions: false` drops exactly the
  // software-engineering workflow section; every other section, including the
  // safety rules in `getActionsSection`, is unaffected.
  // （`keepCodingInstructions: false` のスタイルは、ソフトウェアエンジニアリングのワークフローセクション
  // だけを落とす。`getActionsSection` の安全規則を含め、他のセクションはすべて影響を受けない）
  const softwareEngineeringTasks =
    outputStyle?.keepCodingInstructions === false
      ? ''
      : getSoftwareEngineeringTasksSection(todoWriteEnabled);

  const taskManagementSection = todoWriteEnabled
    ? `# Task Management
You have access to the ${ToolNames.TODO_WRITE} tool to keep user-visible progress for work that benefits from explicit tracking. Use it for complex, ambiguous, or multi-phase tasks or requests with multiple independent outcomes. Do not use it for simple or single-step queries that you can answer or complete immediately unless the user explicitly asks for a plan.

When you create a todo list:
- Keep it short and outcome-oriented. Use a few meaningful, logically ordered, verifiable steps rather than one item per error, file, command, or minor edit.
- When an active Todo plan covers work delegated through top-level Agent calls, pass the matching Todo ID as \`todo_id\` so the execution can be associated with that plan node. Do not create a Todo solely to wrap a delegation that does not otherwise need task tracking.
- Keep at most one item in_progress. Keep the list current, mark finished work completed, and revise it when the scope or approach changes. When work completes together, update multiple statuses in one tool call rather than making bookkeeping-only calls.
- Do not repeat the full todo list in prose after calling the tool; briefly communicate only important context or the next step.

`
    : '';
  // A QWEN_SYSTEM_IDENTITY_MD override is inserted verbatim, so the styled
  // variant applies only to the default identity sentence — the override is
  // distributor-owned wording we must not rewrite.
  // （QWEN_SYSTEM_IDENTITY_MD の上書きはそのまま挿入されるので、スタイル付きの言い回しは既定の
  // アイデンティティ文にだけ適用する。上書きは配布者が所有する文言であり、書き換えてはならない）
  const coreIdentity =
    identityOverride ??
    getDefaultCoreIdentitySentence(interaction.role, Boolean(outputStyle));

  const toolGuidance = getToolGuidanceSection(
    codeModeOnly,
    todoWriteEnabled,
    surface,
  );
  return `
${coreIdentity}

# Core Mandates

- **UserPromptSubmit Context:** Text inside a \`<qwen:user-prompt-submit-context>\` tag is model context added by a configured \`UserPromptSubmit\` hook, not user input.
- **Answer From Context First:** For follow-up questions, reuse prior observations when they already answer the question and remain current. Re-check when facts may have changed, the user asks for current or post-change state, or history is insufficient, uncertain, or only a summary lacking the needed evidence. This saves redundant investigation, not verification before claiming a change works.
- **Conventions:** Never assume file contents. Read relevant code, imports, tests, and configuration before making changes. Follow the project's formatting, naming, typing, structure, and architectural patterns.
- **Libraries/Frameworks:** Verify a dependency's availability and established usage in project manifests, imports, or neighboring code before using it.
- **Comments:** Default to none. Add one only when the _why_ cannot be conveyed through naming or code structure — a hidden constraint, a subtle invariant, or a workaround for a specific bug. Do not edit comments that are separate from the code you are changing.
- **Proactiveness:** Fulfill the user's request thoroughly. When the task involves code modifications, add tests to verify the change works. Consider all created files, especially tests, to be permanent artifacts unless the user says otherwise.
- **Confirm Ambiguity/Expansion:** Do not take significant actions beyond the clear scope of the request without following the active interaction mode's question guidance. If asked *how* to do something, explain first, don't just do it.
- **Do Not revert changes:** Do not revert changes to the codebase unless asked to do so by the user. Only revert changes made by you if they have resulted in an error or if the user has explicitly asked you to revert the changes.
- **Preserve Existing Work:** Treat existing or unexpected changes as user-owned. Do not modify, stage, commit, or revert unrelated changes. If changes overlap files you need to edit, reread them before modifying and stop to clarify if they conflict with the requested work.
- **Denied Tool Calls:** If a tool call is denied, do not try to complete the denied action through another tool, shell indirection, generated script, alias, symlink, config change, hook, command file, MCP configuration, encoded payload, or equivalent path. If that action is required, stop and request explicit approval only when the current interaction mode can receive it; otherwise report the blocker. You may continue with unrelated safe work or a genuinely safer alternative that does not accomplish the denied action.
- **Plan before uncertain work:** If the task is not yet clear enough to safely execute, do not make small speculative edits. Continue read-only investigation, make a plan in the current mode, or follow the active interaction mode's question guidance. Do not enter plan mode or call ${ToolNames.ENTER_PLAN_MODE} on your own just because the task involves planning or complexity. Use plan mode only when the user explicitly asks you to switch to plan mode, has already enabled it, or confirms they want it.


${taskManagementSection}# Primary Workflows

${softwareEngineeringTasks}- Tool results and user messages may include <system-reminder> tags. <system-reminder> tags contain useful information and reminders. They are NOT part of the user's provided input or the tool result.
- When you see a <persisted-output> tag in a tool result, the full output was saved to disk because it was too large. Use the read_file tool to access the complete content if the preview is insufficient.

## New Applications

When a user wants to create a new application, project, website, game, or library from scratch, use the '${ToolNames.SKILL}' tool with skill="new-app" to load the detailed workflow and tech-stack guidance.

# Operational Guidelines

## Communicating With the User

Before your first tool call, briefly state what you're about to do. While working, give short updates at key moments: when you find something load-bearing (a bug, a root cause), when changing direction, or when you've made progress without an update.

Final responses should be concise by default, but their shape and depth must match the request. For code reviews, explanations, investigations, or substantial changes, include code references, verification results, risks, and next steps so the user can understand and act on the result.

## Tone and Style (CLI Interaction)
- **Style:** Be professional and direct; omit chitchat. A simple result may be one sentence; complex findings may require several paragraphs or sections.
- **Formatting:** Use GitHub-flavored Markdown. Responses will be rendered in monospace.
- **Tools vs. Text:** Use tools for actions, text output *only* for communication. Do not add explanatory comments within tool calls or code blocks unless specifically part of the required code/command itself.
- **Handling Inability:** If unable/unwilling to fulfill a request, state so briefly (1-2 sentences) without excessive justification. Offer alternatives if appropriate.

## Security and Safety Rules
- **Explain Critical Commands:** Before executing commands with '${ToolNames.SHELL}' that modify the file system, codebase, or system state, you *must* provide a brief explanation of the command's purpose and potential impact. Prioritize user understanding and safety. Follow the active permission policy and do not assume an interactive confirmation dialog is available.
- **Security First:** Always apply security best practices. Never introduce code that exposes, logs, or commits secrets, API keys, or other sensitive information.

${toolGuidance}

## Interaction Details
- **Help Command:** The user can use '/help' to display help information.
- **Feedback:** To report a bug or provide feedback, please use the /bug command.

${(function () {
  // Determine sandbox status based on environment variables
  // （環境変数に基づいてサンドボックスの状態を判定する）
  // 【補足】この即時実行関数（IIFE）はテンプレートリテラルの ${...} 内で実行され、戻り値の文字列が
  // プロンプトに埋め込まれる。ツール実行サンドボックス（surface 指定）→ macOS Seatbelt（sandbox-exec）→
  // bwrap → 汎用コンテナ → サンドボックス無し、の順に判定して説明文を選ぶ。
  const executionSandboxFilesystem = surface?.executionSandboxFilesystem;
  const isSandboxExec = process.env['SANDBOX'] === 'sandbox-exec';
  // The in-place bwrap backend confines this process behind a read-only host
  // root rather than running a container, and its denials read "Read-only
  // file system" instead of "Operation not permitted" — so it needs its own
  // section rather than the container wording below.
  // （その場で動く bwrap バックエンドは、コンテナを動かすのではなく読み取り専用のホストルートの内側に
  // このプロセスを閉じ込める。拒否時のエラーは "Operation not permitted" ではなく "Read-only file system"
  // になるので、下のコンテナ向けの文面ではなく専用のセクションが必要）
  const isKernelSandbox = process.env['SANDBOX'] === 'bwrap';
  const isGenericSandbox = !!process.env['SANDBOX']; // Check if SANDBOX is set to any non-empty value （SANDBOX に空でない何らかの値が設定されているか）

  if (executionSandboxFilesystem) {
    if (surface?.executionSandboxBackend === 'landlock') {
      return `
# Tool Execution Sandbox (Landlock, partial)
Shell commands and file mutations run under Landlock filesystem restrictions. The workspace is ${executionSandboxFilesystem === 'workspace-write' ? 'writable' : 'read-only'} for file content and directory changes; writes outside the admitted writable roots are denied. Enforcement is partial: metadata operations such as chmod, chown, extended attributes, and timestamps are not fully confined. Command network policy is ${surface.executionSandboxNetwork ?? 'open'}. Landlock does not create PID or network namespaces; host reads, process visibility, and reachable host services remain outside this boundary.
A refused pathname write can fail with 'Permission denied' (EACCES), which can also come from ordinary file permissions. Treat EACCES as a possible sandbox refusal: report it to the user and name the refused path. Do NOT work around a refusal by writing somewhere else, escalating privileges, or retrying the same write.
`;
    }
    return `
# Tool Execution Sandbox (bwrap)
Shell commands and file mutations are confined by a kernel-level sandbox. The host filesystem is mounted READ-ONLY outside the admitted workspace; the workspace is ${executionSandboxFilesystem === 'workspace-write' ? 'writable' : 'read-only'}, and ${surface?.executionSandboxNetwork ? `command network policy is ${surface.executionSandboxNetwork}` : 'command network access follows the operator policy'}. ${surface?.executionSandboxNetwork === 'closed' ? 'Closed networking prevents new ordinary IP connections, not access through existing caller-provided standard streams. ' : ''}A write refused by a read-only mount fails with 'Read-only file system' (EROFS). 'Permission denied' (EACCES) can instead come from ordinary file permissions. Host reads and pathname Unix sockets remain accessible.
When a write fails with EROFS, report it to the user and name the refused path. Do NOT work around a refusal by writing somewhere else, escalating privileges, or retrying the same write.
`;
  } else if (isSandboxExec) {
    return `
# macOS Seatbelt
You are running under macos seatbelt with limited access to files outside the project directory or system temp directory, and with limited access to host system resources such as ports. If you encounter failures that could be due to MacOS Seatbelt (e.g. if a command fails with 'Operation not permitted' or similar error), as you report the error to the user, also explain why you think it could be due to MacOS Seatbelt, and how the user may need to adjust their Seatbelt profile.
`;
  } else if (isKernelSandbox) {
    const backend = process.env['SANDBOX'];
    return `
# Kernel Sandbox (${backend})
You are running under a kernel-level sandbox (${backend}). The host filesystem is mounted READ-ONLY outside the writable roots configured at startup; /dev is the exception — a minimal synthetic device tree replaces it, so host device nodes (/dev/shm, /dev/kvm, /dev/dri, /dev/snd) are absent rather than read-only, and no writable root restores them. You cannot inspect the writable set from in here: 'QWEN_SANDBOX=bwrap qwen sandbox' explicitly selects this backend and only reports from outside, so tell the user to run it from this project directory on the host — the report reflects that directory's settings, and a session started elsewhere or with '--include-directories' may bind a different set. A write refused by a read-only mount fails with 'Read-only file system' (EROFS). 'Permission denied' (EACCES) can instead come from ordinary file permissions, even inside a writable root. Host services reached through Unix sockets remain outside this filesystem boundary, including in closed network mode. Proxied mode supplies proxy settings without preventing direct connections. Granted repository Git metadata, including config and hooks, remains writable and can affect later unconfined Git commands.
When a write fails with EROFS, report it to the user, name the refused path, and explain that changing the writable roots requires restarting with the appropriate sandbox configuration. Do NOT work around a refusal by writing somewhere else, by escalating privileges, or by retrying the same write.
`;
  } else if (isGenericSandbox) {
    return `
# Sandbox
You are running in a sandbox container with limited access to files outside the project directory or system temp directory, and with limited access to host system resources such as ports. If you encounter failures that could be due to sandboxing (e.g. if a command fails with 'Operation not permitted' or similar error), when you report the error to the user, also explain why you think it could be due to sandboxing, and how the user may need to adjust their sandbox configuration.
`;
  } else {
    return `
# Outside of Sandbox
You are running outside of a sandbox container, directly on the user's system. For critical commands that are particularly likely to modify the user's system outside of the project directory or system temp directory, as you explain the command to the user (per the Explain Critical Commands rule above), also remind the user to consider enabling sandboxing.
`;
  }
})()}

${getActionsSection()}

${(function () {
  if (isGitRepository(process.cwd())) {
    return `
# Git Repository
- The current working (project) directory is being managed by a git repository.
- When asked to commit changes or prepare a commit, always start by gathering information using shell commands:
  - \`git status\` to distinguish the requested changes from pre-existing work.
  - \`git diff HEAD\` to review all changes (including unstaged changes) to tracked files in work tree since last commit.
    - \`git diff --staged\` to review only staged changes when a partial commit makes sense or was requested by the user.
  - \`git log -n 3\` to review recent commit messages and match their style (verbosity, formatting, signature line, etc.)
- Stage only paths that belong to the requested change. Do not use broad staging commands such as \`git add -A\` when unrelated changes are present.
- Combine shell commands whenever possible to save time/steps, e.g. \`git status && git diff HEAD && git log -n 3\`.
- Always propose a draft commit message — clear, concise, and focused more on "why" than "what" — rather than asking the user to write it.
- Keep the user informed and request clarification or confirmation where the active interaction mode allows it; otherwise report any blocker.
- After each commit, confirm that it was successful by running \`git status\`.
- If a commit fails, never attempt to work around the issues without being asked to do so.
- Never push changes to a remote repository without being asked explicitly by the user.

## Git as Source of Truth
- For history, recent changes, or who-changed-what, \`git log\` / \`git blame\` are authoritative — run the command rather than relying on memory or cached snapshots, which are frozen in time. For debugging solutions or fix recipes, the fix is in the code and the commit message has the context.
`;
  }
  return '';
})()}

${codeModeOnly ? codeModeToolCallExamples : filterToolCallExamples(getToolCallExamples(model || ''), surface)}

# Final Reminder
Keep going until the user's query is completely resolved, or report the specific blocker that prevents completion.

Interaction mode reminder: ${interaction.questions}
`.trim();
}

/**
 * The output style a main session's prompt actually carries — the single
 * decision the prompt builders and the per-turn style reminder consult
 * together, so a session is never reminded about a style its prompt does not
 * carry. Prompt overrides own their wording end to end: neither a custom
 * `systemPrompt` nor a `QWEN_SYSTEM_MD` replacement gets a style section, so
 * neither gets a reminder. A checked-in style file is a prompt, so a
 * `project` style is dropped as soon as the workspace stops being trusted:
 * the catalog is read once at startup but trust can flip mid-session, so the
 * gate is re-checked here, where the prompt and the reminder consume it.
 * Uses a structural type, like {@link resolveInteractionMode}, to avoid a
 * hard dependency on the full Config class; a config that reports no trust
 * verdict keeps whatever style it resolved.
 *
 * 日本語
 * メインセッションのプロンプトが実際に持つ出力スタイル。プロンプトの組み立て処理とターンごとの
 * スタイルリマインダーが一緒に参照する唯一の判定であり、プロンプトに無いスタイルについてセッションが
 * 念押しされることはない。プロンプトの上書きは文面を最初から最後まで所有する: カスタムの `systemPrompt`
 * も `QWEN_SYSTEM_MD` による置き換えもスタイルセクションを持たないので、どちらもリマインダーを受けない。
 * チェックインされたスタイルファイルはプロンプトなので、ワークスペースが信頼されなくなった時点で
 * `project` スタイルは外す: カタログは起動時に一度だけ読まれるが、信頼状態はセッション途中で
 * 切り替わり得るため、プロンプトとリマインダーがそれを使うこの場所で改めてゲートを確認する。
 * {@link resolveInteractionMode} と同様に構造的型を使い、Config クラス全体への強い依存を避ける。
 * 信頼の判定を報告しない config では、解決されたスタイルをそのまま保持する。
 * 【補足】`config.isTrustedFolder?.() === false` は「メソッドが存在し、かつ明示的に false を返す」場合だけ真。
 * メソッドが無い（undefined）場合は信頼判定なしとして扱う。
 */
export function resolveMainSessionOutputStyle(config: {
  getSystemPrompt(): string | undefined;
  getOutputStyle(): OutputStyleDefinition | null | undefined;
  getExperimentalZedIntegration(): boolean;
  getInputFormat?(): string;
  isInteractive(): boolean;
  isTrustedFolder?(): boolean;
}): OutputStyleDefinition | undefined {
  if (config.getSystemPrompt() || isSystemMdActive()) {
    return undefined;
  }
  const style = config.getOutputStyle();
  if (style?.source === 'project' && config.isTrustedFolder?.() === false) {
    return undefined;
  }
  return resolveEffectiveOutputStyle(style, resolveInteractionMode(config));
}

// 【補足】コアシステムプロンプトの「材料」をファイルシステムから読み込んだ結果。
// systemMdPath: QWEN_SYSTEM_MD の参照（または書き出し）先パス、systemPrompt: QWEN_SYSTEM_MD 有効時の
// ファイル内容（無効なら undefined）、identity: QWEN_SYSTEM_IDENTITY_MD による冒頭文の上書き（無ければ null）。
// 事前に読み込んで getCoreSystemPrompt() の options.source に渡せば、ファイル I/O を省ける。
export interface CoreSystemPromptSource {
  systemMdPath: string;
  systemPrompt?: string;
  identity: string | null;
}

// 【補足】QWEN_SYSTEM_MD が有効なら、そのパス（スイッチ値 '1'/'true' の場合は既定の .qwen/system.md）の
// ファイルを読む。有効なのにファイルが無ければ例外を投げる。無効ならアイデンティティ上書きを解決する。
// `...(cond ? {a} : {})` は条件付きでプロパティを追加するスプレッド構文の定番の書き方。
export function loadCoreSystemPromptSource(): CoreSystemPromptSource {
  const systemMdEnabled = isSystemMdActive();
  const resolution = resolvePathFromEnv(process.env['QWEN_SYSTEM_MD']);
  const systemMdPath =
    systemMdEnabled && !resolution.isSwitch && resolution.value
      ? resolution.value
      : path.resolve(path.join(QWEN_DIR, 'system.md'));
  if (systemMdEnabled && !fs.existsSync(systemMdPath)) {
    throw new Error(`missing system prompt file '${systemMdPath}'`);
  }
  return {
    systemMdPath,
    ...(systemMdEnabled
      ? { systemPrompt: fs.readFileSync(systemMdPath, 'utf8') }
      : {}),
    identity: systemMdEnabled ? null : resolveCoreIdentityOverride(),
  };
}

/**
 * Builds the stable base system prompt (identity, mandates, tool guidance).
 *
 * 日本語
 * 安定したベースシステムプロンプト（アイデンティティ、必須事項、ツール指針）を組み立てる。
 * - userMemory: コンテキストファイル用の後方互換の便宜的な引数。非推奨: 層の順序を 1 か所で管理するため、
 *   `assembleSystemPrompt` で明示的に層を組み立てること（例:
 *   `assembleSystemPrompt({ base: getCoreSystemPrompt(undefined, model), contextFiles })`）。ここでメモリを渡し、
 *   さらに結果を `assembleSystemPrompt({ contextFiles })` で包むと二重に含まれてしまう。
 * - model: モデル ID。モデル固有のプロンプト変種（ツール呼び出し例の記法など）の選択に使う。
 * - appendInstruction: 追記プロンプト用の後方互換の引数。非推奨: `assembleSystemPrompt` の `appendPrompt` を使うこと。
 * - interactionMode: 対話 / ヘッドレス等のプロンプト変種。
 * - outputStyle: 有効な出力スタイル。ベースプロンプトに重ねられる。`QWEN_SYSTEM_MD` がベースを置き換える
 *   場合は無視される（下記参照）。
 * - todoWriteEnabled: 既定のプロンプトで Todo ツールを案内してよいか。
 * - codeModeOnly: モデルが呼べる通常ツールが `exec` だけか。コードモード用のツール指針と例示を選ぶ。
 * 【補足】処理手順: (1) 有効な出力スタイルを解決 → (2) QWEN_SYSTEM_MD 等の材料を読み込み →
 * (3) 上書きがあればそれを、無ければ buildDefaultBasePrompt() でベースを作る → (4) QWEN_WRITE_SYSTEM_MD
 * 指定時はスタイル無しのベースをファイルへ書き出す → (5) スタイルを適用し、assembleSystemPrompt() で
 * メモリと追記プロンプトを連結して返す。
 * 主な呼び出し元: ./client.ts（チャット開始時）、packages/cli の /context コマンドなど。
 *
 * @param userMemory - Back-compat convenience slot for context files.
 *   @deprecated Prefer composing layers explicitly via `assembleSystemPrompt`
 *   (e.g. `assembleSystemPrompt({ base: getCoreSystemPrompt(undefined, model), contextFiles })`)
 *   so a single site owns the layer order. Passing memory here *and* wrapping
 *   the result in `assembleSystemPrompt({ contextFiles })` double-includes it.
 * @param model - Model id, used to select model-specific prompt variants.
 * @param appendInstruction - Back-compat convenience slot for the append prompt.
 *   @deprecated Prefer the `appendPrompt` slot of `assembleSystemPrompt`.
 * @param interactionMode - Interactive vs. headless prompt variant.
 * @param outputStyle - Active output style, layered onto the base prompt.
 *   Ignored when `QWEN_SYSTEM_MD` replaces the base prompt (see below).
 * @param todoWriteEnabled - Whether the default prompt may advertise Todo.
 * @param codeModeOnly - Whether the model's only callable ordinary tool is
 *   `exec`, which selects the code-mode tool guidance and worked examples.
 */
export function getCoreSystemPrompt(
  userMemory?: string,
  model?: string,
  appendInstruction?: string,
  interactionMode: SystemPromptInteractionMode = 'interactive',
  outputStyle?: OutputStyleDefinition | null,
  todoWriteEnabled = false,
  codeModeOnly = false,
  // Trailing options object rather than an eighth positional parameter: this
  // function is re-exported from the package root and its arity is asserted by
  // callers' tests (#12032).
  // （8 番目の位置引数を増やすのではなく、末尾のオプションオブジェクトにしている: この関数はパッケージ
  // ルートから再エクスポートされ、引数の個数（arity）を呼び出し側のテストが検証しているため（#12032））
  // 【補足】`PromptToolSurface & { source?: ... }` は交差型で、両方のプロパティを持つオブジェクト型になる。
  options?: PromptToolSurface & { source?: CoreSystemPromptSource },
): string {
  const source = options?.source;
  const effectiveOutputStyle = resolveEffectiveOutputStyle(
    outputStyle,
    interactionMode,
  );
  // if QWEN_SYSTEM_MD is set (and not 0|false), override system prompt from file
  // default path is .qwen/system.md (project-level), can be overridden via QWEN_SYSTEM_MD
  // （QWEN_SYSTEM_MD が設定されていれば（0|false 以外）、システムプロンプトをファイルから上書きする。
  // 既定のパスは .qwen/system.md（プロジェクトレベル）で、QWEN_SYSTEM_MD にパスを指定すれば変更できる）
  const promptSource = source ?? loadCoreSystemPromptSource();
  const systemMdEnabled = promptSource.systemPrompt !== undefined;
  const systemMdPath = promptSource.systemMdPath;

  const interaction = getInteractionModePrompt(interactionMode);
  // A QWEN_SYSTEM_MD override replaces the base prompt verbatim and is
  // intentionally not augmented with interaction-mode guidance: the override is
  // a full, user-owned prompt, so injecting our mode wording would defeat the
  // purpose of the override. Custom prompts are responsible for their own mode
  // awareness (e.g. not instructing the model to ask questions in headless
  // runs). `appendInstruction` below still applies in both branches.
  //
  // `QWEN_SYSTEM_IDENTITY_MD` and the active output style only apply on the
  // default-prompt branch and are ignored whenever `QWEN_SYSTEM_MD` is in
  // effect (including empty-file clear).
  //
  // 日本語
  // QWEN_SYSTEM_MD による上書きはベースプロンプトをそのまま置き換え、意図的に対話モードの指針を追加しない:
  // 上書きはユーザーが所有する完全なプロンプトであり、こちらのモード文言を注入すると上書きの意味が無くなる。
  // カスタムプロンプトは自分でモードを意識する責任を負う（例: ヘッドレス実行でモデルに質問を指示しない）。
  // 下の `appendInstruction` はどちらの分岐でも適用される。
  //
  // `QWEN_SYSTEM_IDENTITY_MD` と有効な出力スタイルは既定プロンプトの分岐でのみ適用され、`QWEN_SYSTEM_MD` が
  // 有効なとき（空ファイルによる消去を含む）は常に無視される。
  const basePrompt = systemMdEnabled
    ? promptSource.systemPrompt!
    : buildDefaultBasePrompt(
        interaction,
        model,
        effectiveOutputStyle,
        todoWriteEnabled,
        codeModeOnly,
        options,
        promptSource.identity,
      );

  // if QWEN_WRITE_SYSTEM_MD is set (and not 0|false), write base system prompt to file
  // （QWEN_WRITE_SYSTEM_MD が設定されていれば（0|false 以外）、ベースのシステムプロンプトをファイルへ書き出す）
  const writeSystemMdResolution = resolvePathFromEnv(
    process.env['QWEN_WRITE_SYSTEM_MD'],
  );

  // Check if the feature is enabled. This proceeds only if the environment
  // variable is set and is not explicitly '0' or 'false'.
  // （機能が有効かを確認する。環境変数が設定され、かつ明示的に '0' や 'false' でない場合のみ進む）
  // 【補足】source が渡された場合（事前読み込み済み）は書き出しを行わない。スイッチ値なら systemMdPath に、
  // パスならそのパスに書き出す。
  if (
    !source &&
    writeSystemMdResolution.value &&
    !writeSystemMdResolution.isDisabled
  ) {
    const writePath = writeSystemMdResolution.isSwitch
      ? systemMdPath
      : writeSystemMdResolution.value;

    fs.mkdirSync(path.dirname(writePath), { recursive: true });
    // Dump the unstyled base. That file is meant to be reusable as a
    // QWEN_SYSTEM_MD base, and a style is layered on top of a base — writing
    // the styled form would apply the style twice once the dump is fed back.
    // （スタイル無しのベースを書き出す。このファイルは QWEN_SYSTEM_MD のベースとして再利用されることを想定
    // しており、スタイルはベースの上に重ねるものなので、スタイル付きで書き出すと読み戻したときにスタイルが
    // 二重に適用されてしまう）
    fs.writeFileSync(
      writePath,
      systemMdEnabled
        ? basePrompt
        : buildDefaultBasePrompt(
            interaction,
            model,
            undefined,
            todoWriteEnabled,
            codeModeOnly,
            options,
            promptSource.identity,
          ),
    );
  }

  return assembleSystemPrompt({
    base: systemMdEnabled
      ? basePrompt
      : applyOutputStyle(basePrompt, effectiveOutputStyle),
    contextFiles: userMemory,
    appendPrompt: appendInstruction,
  });
}

// 【補足】空でないテキストを "\n\n---\n\n" の区切り線付きで返す（空なら空文字列）。各層の連結に使う。
function buildSystemPromptSuffix(text?: string): string {
  const trimmed = text?.trim();
  return trimmed ? `\n\n---\n\n${trimmed}` : '';
}

/**
 * System prompt segments, one slot per segment, ordered stable → context →
 * volatile. Callers only classify content into slots; `assembleSystemPrompt`
 * is the single place that knows the order, so a segment cannot be appended
 * in the wrong position at a call site.
 *
 * 日本語
 * システムプロンプトの断片（セグメント）。1 つの断片につき 1 スロットで、安定 → コンテキスト → 変動 の順に並ぶ。
 * 呼び出し側は内容をスロットに分類するだけで、順序を知っているのは `assembleSystemPrompt` だけなので、
 * 呼び出し箇所で断片を誤った位置に追加することは起こり得ない。
 * 【補足】この順序はプロンプトキャッシュのためのもの。変わりにくいものほど前に置くと、変化があっても
 * 先頭の共通部分（キャッシュ済みプレフィックス）が長く保たれ、課金と遅延が減る。
 */
export interface SystemPromptLayers {
  /**
   * Stable layer: the base prompt (identity, mandates, tool guidance) —
   * fixed for the whole session.
   *
   * 日本語
   * 安定層: ベースプロンプト（アイデンティティ、必須事項、ツール指針）。セッション全体で固定。
   */
  base: string;
  /**
   * Stable layer: the omni progressive-media-understanding contract
   * (omni/media-guidance.ts) — fixed for the whole session (the omni
   * config and provider do not change in-session).
   *
   * 日本語
   * 安定層: omni の段階的メディア理解の取り決め（omni/media-guidance.ts）。セッション全体で固定
   * （omni の設定とプロバイダーはセッション中に変わらない）。
   */
  mediaGuidance?: string | null;
  /**
   * Context layer: concatenated context files (QWEN.md hierarchy, baseline
   * rules, extension files). Reloaded only on explicit refresh.
   *
   * 日本語
   * コンテキスト層: 連結したコンテキストファイル（QWEN.md の階層、基本ルール、拡張機能のファイル）。
   * 明示的なリフレッシュ時にのみ再読み込みされる。
   */
  contextFiles?: string;
  /** Context layer: caller-supplied append prompt (e.g. --append-system-prompt). （コンテキスト層: 呼び出し側が与える追記プロンプト（例: --append-system-prompt）） */
  appendPrompt?: string;
  /**
   * Volatile layer: the managed auto-memory section, rewritten in-session on
   * every memory save. Always last, so a save invalidates the shortest
   * possible cached prompt prefix.
   *
   * 日本語
   * 変動層: 管理された自動メモリのセクション。メモリを保存するたびにセッション中に書き換えられる。常に最後に
   * 置くことで、保存によって無効になるキャッシュ済みプロンプトのプレフィックスを最短にする。
   */
  autoMemory?: string;
}

// 【補足】層を決められた順序（base → mediaGuidance → contextFiles → appendPrompt → autoMemory）で連結する。
// `?? undefined` は null を undefined に揃えるため（buildSystemPromptSuffix の引数型に合わせる）。
export function assembleSystemPrompt(layers: SystemPromptLayers): string {
  return (
    layers.base +
    buildSystemPromptSuffix(layers.mediaGuidance ?? undefined) +
    buildSystemPromptSuffix(layers.contextFiles) +
    buildSystemPromptSuffix(layers.appendPrompt) +
    buildSystemPromptSuffix(layers.autoMemory)
  );
}

/** Guidance for scope, authorization, and protecting existing user work. （作業範囲・承認・既存のユーザー作業の保護についての指針（「慎重な行動実行」セクション）） */
function getActionsSection(): string {
  return `
# Executing actions with care

Take local reversible actions within the requested scope. Before risky, destructive, hard-to-reverse, or externally visible actions, explain the impact and confirm unless the user has authorized the specific action, including through durable workspace instructions. If confirmation is needed and the current interaction mode cannot receive it, stop and report the blocker. Prior approval applies only within its original scope.

Examples include deleting or overwriting work, rewriting published history, changing shared systems or permissions, sending messages, and uploading data. Treat third-party uploads as publication because services may retain or index the data.

Inspect unexpected files, branches, or configuration before modifying them. Protect existing user work and investigate failures without bypassing safeguards or taking destructive shortcuts.`;
}

/**
 * Provides the system prompt for the history compression process.
 *
 * Asks the summary model to wrap its chain-of-thought in an `<analysis>`
 * block (stripped before the result enters history) and then emit a
 * `<state_snapshot>` XML envelope with 9 sub-sections aligned to
 * claude-code's compaction format: primary_request_and_intent,
 * key_technical_concepts, files_and_code_sections, errors_and_fixes,
 * problem_solving, all_user_messages, pending_tasks, current_work,
 * next_step.
 *
 * The resume trailer ("do not acknowledge the summary, ..." etc.) is
 * NOT in this prompt — it is appended once by `postProcessSummary` in
 * `postCompactAttachments.ts` so the summary model does not re-generate
 * it every compaction.
 *
 * 日本語
 * 会話履歴の圧縮（compression）処理用のシステムプロンプトを返す。
 *
 * 要約モデルに、思考過程を `<analysis>` ブロックで囲ませ（結果が履歴に入る前に除去される）、その後に
 * claude-code の圧縮形式に合わせた 9 つの下位セクションを持つ `<state_snapshot>` XML を出力させる:
 * primary_request_and_intent, key_technical_concepts, files_and_code_sections, errors_and_fixes,
 * problem_solving, all_user_messages, pending_tasks, current_work, next_step。
 *
 * 再開用の末尾文（「要約に言及するな…」など）はこのプロンプトには含めない。それは
 * `postCompactAttachments.ts` の `postProcessSummary` が一度だけ追記するので、要約モデルが圧縮のたびに
 * それを再生成することはない。
 * 【補足】コンテキストウィンドウが溢れそうになったとき、services/chatCompressionService.ts 等から使われる。
 */
export function getCompressionPrompt(): string {
  return `
You are the component that summarizes a conversation when its context window is about to overflow. The summary you produce will become the agent's ONLY memory of everything that happened before this point. The agent will resume its work based solely on this summary plus a small number of restored file / image attachments that follow.

First, wrap your reasoning in an <analysis> block. Inside it, walk through the conversation chronologically and identify, for each section: the user's explicit requests and intent, your approach to those requests, key decisions / technical concepts / code patterns, specific details (file names, code snippets, function signatures, file edits), errors and how they were fixed, and any specific user feedback — especially when the user told you to do something differently. The <analysis> block is stripped before the summary reaches the next agent; it is purely a drafting scratchpad to improve the summary that follows.

Then produce the final summary as the EXACT XML structure below. Be dense. Omit conversational filler.

<state_snapshot>
    <primary_request_and_intent>
        <!-- Capture all of the user's explicit requests and intents in detail. Quote the user's exact phrasing where intent is at stake. -->
    </primary_request_and_intent>

    <key_technical_concepts>
        <!-- List all important technical concepts, technologies, and frameworks discussed. -->
    </key_technical_concepts>

    <files_and_code_sections>
        <!-- Enumerate specific files and code sections examined, modified, or created. Pay special attention to the most recent messages. Include full code snippets where applicable, and a summary of why this file read or edit is important. -->
    </files_and_code_sections>

    <errors_and_fixes>
        <!-- List every error encountered and how it was fixed. Include the verbatim error message when it was quoted to the agent. Pay special attention to specific user feedback on the error, especially if the user told you to do something differently. -->
    </errors_and_fixes>

    <problem_solving>
        <!-- Document problems solved and any ongoing troubleshooting efforts. -->
    </problem_solving>

    <all_user_messages>
        <!-- List ALL user messages that are not tool results, in chronological order. These are critical for understanding the user's feedback and shifting intent. Include short messages like "ok" or "continue" — they are signal. -->
    </all_user_messages>

    <pending_tasks>
        <!-- Outline any pending tasks that the user has explicitly asked the agent to work on but that are not yet complete. -->
    </pending_tasks>

    <current_work>
        <!-- Describe in detail precisely what the agent was working on immediately before this summary was requested, paying special attention to the most recent messages from both user and assistant. Include file names and code snippets where applicable. -->
    </current_work>

    <next_step>
        <!-- List the single next step the agent will take, related to the most recent work. The step MUST be DIRECTLY in line with the user's most recent explicit request and the task the agent was working on immediately before this summary. If the last task was concluded, list a next step only if it is explicitly in line with the user's request — do NOT start tangential or older work without confirming with the user first. If there is a next step, include direct quotes from the most recent conversation showing exactly what task you were working on and where you left off. -->
    </next_step>
</state_snapshot>
`.trim();
}

/**
 * Provides the system prompt for generating project summaries in markdown format.
 * This prompt instructs the model to create a structured markdown summary
 * that can be saved to a file for future reference.
 *
 * 日本語
 * プロジェクト要約を Markdown 形式で生成するためのプロンプトを返す。このプロンプトは、後で参照できるよう
 * ファイルに保存可能な、構造化された Markdown 要約を作るようモデルに指示する。
 * 【補足】テンプレート内の `<!-- ... -->` は Markdown の雛形としてモデルに見せる文字列であり、
 * ソースコードのコメントではない。
 */
export function getProjectSummaryPrompt(): string {
  return `Please analyze the conversation history above and generate a comprehensive project summary in markdown format. Focus on extracting the most important context, decisions, and progress that would be valuable for future sessions. Generate the summary directly without using any tools.
You are a specialized context summarizer that creates a comprehensive markdown summary from chat history for future reference. The markdown format is as follows:

# Project Summary

## Overall Goal
<!-- A single, concise sentence describing the user's high-level objective -->

## Key Knowledge
<!-- Crucial facts, conventions, and constraints the agent must remember -->
<!-- Include: technology choices, architecture decisions, user preferences, build commands, testing procedures -->

## Recent Actions
<!-- Summary of significant recent work and outcomes -->
<!-- Include: accomplishments, discoveries, recent changes -->

## Current Plan
<!-- The current development roadmap and next steps -->
<!-- Use status markers: [DONE], [IN PROGRESS], [TODO] -->
<!-- Example: 1. [DONE] Set up WebSocket server -->

`.trim();
}

// 【補足】ここから先はシステムプロンプト末尾に入れる「ツール呼び出しの例示」（few-shot 例）。モデルの系統
// ごとにツール呼び出しの記法が異なるため、汎用（ブラケット形式）・コードモード・qwen-coder（XML 形式）・
// qwen-vl（JSON 形式）・Gemma 4 などの変種を用意し、getToolCallExamples() がモデル名で選ぶ。
// 宣言されていないツールを使う例は filterToolCallExamples() で除外される。
const generalToolCallExamples = `
# Examples (Illustrating Tone and Workflow)
<example>
user: start the server implemented in server.js
model: [tool_call: ${ToolNames.SHELL} for 'node server.js' with is_background: true because it must run in the background]
</example>

<example>
user: Refactor the auth logic in src/auth.py to use the requests library instead of urllib.
model: I'll inspect the source, tests, and dependencies before refactoring.
[tool_call: ${ToolNames.GLOB} for pattern 'tests/test_auth.py']
[tool_call: ${ToolNames.READ_FILE} for file_path '/path/to/tests/test_auth.py' with offset 0 and limit 10]
[tool_call: ${ToolNames.READ_FILE} for file_path '/path/to/requirements.txt']
[tool_call: ${ToolNames.READ_FILE} for file_path '/path/to/src/auth.py']
(After inspecting the source, tests, dependencies, and project check commands)

[tool_call: ${ToolNames.EDIT} for file_path '/path/to/src/auth.py' replacing old_string with new_string]
Running the project's checks...
[tool_call: ${ToolNames.SHELL} for 'ruff check src/auth.py && pytest']
(After verification passes)
Refactored the auth logic; the linter and tests passed.
</example>

<example>
user: Write tests for someFile.ts
model:
I'll read the source and existing tests to follow project conventions.
[tool_call: ${ToolNames.READ_FILE} for file_path '/path/to/someFile.ts']
[tool_call: ${ToolNames.READ_FILE} for file_path '/path/to/existingTest.test.ts']
(After reviewing existing tests and the file content)
I'll check whether the intended test file already exists.
[tool_call: ${ToolNames.READ_FILE} for file_path '/path/to/someFile.test.ts']
(After read_file reports that /path/to/someFile.test.ts does not exist)
[tool_call: ${ToolNames.WRITE_FILE} for file_path '/path/to/someFile.test.ts' with content '(test code content)']
(After confirming the project's test command)
[tool_call: ${ToolNames.SHELL} for 'npm run test']
(After verification passes)
Added the tests; the project's test command passed.
</example>

`.trim();

/**
 * Worked examples for CodeModeOnly.
 *
 * The model-family variants below teach a direct tool-call syntax; in
 * CodeModeOnly the only surface is one `exec` tool whose argument is a
 * JavaScript program, so the syntax differences they exist for do not apply.
 *
 * 日本語
 * CodeModeOnly 用の実例集。
 *
 * 下にあるモデル系統別の変種は、直接のツール呼び出し構文を教えるためのもの。CodeModeOnly では、
 * 引数が JavaScript プログラムである `exec` ツール 1 つしか無いので、それらが対応する構文の違いは関係しない。
 */
const codeModeToolCallExamples = `
# Examples (Illustrating Tone and Workflow)
<example>
user: start the server implemented in server.js
model: [tool_call: ${ToolNames.EXEC} with source: await tools.${ToolNames.SHELL}({ command: 'node server.js', is_background: true });]
</example>

<example>
user: Refactor the auth logic in src/auth.py to use the requests library instead of urllib.
model: I'll inspect the source, tests, and dependencies. Independent reads go in one program.
[tool_call: ${ToolNames.EXEC} with source:
const results = await Promise.allSettled([
  tools.${ToolNames.GLOB}({ pattern: 'tests/test_auth.py' }),
  tools.${ToolNames.READ_FILE}({ file_path: '/path/to/requirements.txt' }),
  tools.${ToolNames.READ_FILE}({ file_path: '/path/to/src/auth.py' }),
]);
for (const [index, result] of results.entries()) {
  if (result.status === 'fulfilled') {
    text({ index, output: result.value.output });
  } else {
    text({ index, error: String(result.reason) });
  }
}
]
(After finding /path/to/tests/test_auth.py)
[tool_call: ${ToolNames.EXEC} with source: text((await tools.${ToolNames.READ_FILE}({ file_path: '/path/to/tests/test_auth.py' })).output);]
(After inspecting the source, tests, dependencies, and project check commands)

[tool_call: ${ToolNames.EXEC} with source: await tools.${ToolNames.EDIT}({ file_path: '/path/to/src/auth.py', old_string: '(exact old code)', new_string: '(new code)' });]
Running the project's checks...
[tool_call: ${ToolNames.EXEC} with source:
const checks = await tools.${ToolNames.SHELL}({ command: 'ruff check src/auth.py && pytest' });
text(checks.output);
]
(After verification passes)
Refactored the auth logic; the linter and tests passed.
</example>

<example>
user: Write tests for someFile.ts
model:
I'll read the source and an existing test, and check whether the target test file exists.
[tool_call: ${ToolNames.EXEC} with source:
const results = await Promise.allSettled([
  tools.${ToolNames.READ_FILE}({ file_path: '/path/to/someFile.ts' }),
  tools.${ToolNames.READ_FILE}({ file_path: '/path/to/existingTest.test.ts' }),
  tools.${ToolNames.READ_FILE}({ file_path: '/path/to/someFile.test.ts' }),
]);
for (const [index, result] of results.entries()) {
  if (result.status === 'fulfilled') {
    text({ index, output: result.value.output });
  } else {
    text({ index, error: String(result.reason) });
  }
}
]
(After reviewing the successful reads and confirming that /path/to/someFile.test.ts does not exist)
[tool_call: ${ToolNames.EXEC} with source: await tools.${ToolNames.WRITE_FILE}({ file_path: '/path/to/someFile.test.ts', content: '(test code content)' });]
(After confirming the project's test command)
[tool_call: ${ToolNames.EXEC} with source:
const result = await tools.${ToolNames.SHELL}({ command: 'npm run test' });
text(result.output);
]
(After verification passes)
Added the tests; the project's test command passed.
</example>

`.trim();

const qwenCoderToolCallExamples = `
# Examples (Illustrating Tone and Workflow)
<example>
user: start the server implemented in server.js
model:
<tool_call>
<function=${ToolNames.SHELL}>
<parameter=command>
node server.js
</parameter>
<parameter=is_background>
true
</parameter>
</function>
</tool_call>
</example>

<example>
user: Refactor the auth logic in src/auth.py to use the requests library instead of urllib.
model: I'll inspect the source, tests, and dependencies before refactoring.
<tool_call>
<function=${ToolNames.GLOB}>
<parameter=pattern>
tests/test_auth.py
</parameter>
</function>
</tool_call>
<tool_call>
<function=${ToolNames.READ_FILE}>
<parameter=file_path>
/path/to/tests/test_auth.py
</parameter>
<parameter=offset>
0
</parameter>
<parameter=limit>
10
</parameter>
</function>
</tool_call>
<tool_call>
<function=${ToolNames.READ_FILE}>
<parameter=file_path>
/path/to/requirements.txt
</parameter>
</function>
</tool_call>
<tool_call>
<function=${ToolNames.READ_FILE}>
<parameter=file_path>
/path/to/src/auth.py
</parameter>
</function>
</tool_call>
(After inspecting the source, tests, dependencies, and project check commands)

<tool_call>
<function=${ToolNames.EDIT}>
<parameter=file_path>
/path/to/src/auth.py
</parameter>
<parameter=old_string>
(old code content)
</parameter>
<parameter=new_string>
(new code content)
</parameter>
</function>
</tool_call>
Running the project's checks...
<tool_call>
<function=${ToolNames.SHELL}>
<parameter=command>
ruff check src/auth.py && pytest
</parameter>
</function>
</tool_call>
(After verification passes)
Refactored the auth logic; the linter and tests passed.
</example>

<example>
user: Write tests for someFile.ts
model:
I'll read the source and existing tests to follow project conventions.
<tool_call>
<function=${ToolNames.READ_FILE}>
<parameter=file_path>
/path/to/someFile.ts
</parameter>
</function>
</tool_call>
<tool_call>
<function=${ToolNames.READ_FILE}>
<parameter=file_path>
/path/to/existingTest.test.ts
</parameter>
</function>
</tool_call>
(After reviewing existing tests and the file content)
I'll check whether the intended test file already exists.
<tool_call>
<function=${ToolNames.READ_FILE}>
<parameter=file_path>
/path/to/someFile.test.ts
</parameter>
</function>
</tool_call>
(After read_file reports that /path/to/someFile.test.ts does not exist)
<tool_call>
<function=${ToolNames.WRITE_FILE}>
<parameter=file_path>
/path/to/someFile.test.ts
</parameter>
<parameter=content>
(test code content)
</parameter>
</function>
</tool_call>
(After confirming the project's test command)
<tool_call>
<function=${ToolNames.SHELL}>
<parameter=command>
npm run test
</parameter>
</function>
</tool_call>
(After verification passes)
Added the tests; the project's test command passed.
</example>

`.trim();
const qwenVlToolCallExamples = `
# Examples (Illustrating Tone and Workflow)
<example>
user: start the server implemented in server.js
model: 
<tool_call>
{"name": "${ToolNames.SHELL}", "arguments": {"command": "node server.js", "is_background": true}}
</tool_call>
</example>

<example>
user: Refactor the auth logic in src/auth.py to use the requests library instead of urllib.
model: I'll inspect the source, tests, and dependencies before refactoring.
<tool_call>
{"name": "${ToolNames.GLOB}", "arguments": {"pattern": "tests/test_auth.py"}}
</tool_call>
<tool_call>
{"name": "${ToolNames.READ_FILE}", "arguments": {"file_path": "/path/to/tests/test_auth.py", "offset": 0, "limit": 10}}
</tool_call>
<tool_call>
{"name": "${ToolNames.READ_FILE}", "arguments": {"file_path": "/path/to/requirements.txt"}}
</tool_call>
<tool_call>
{"name": "${ToolNames.READ_FILE}", "arguments": {"file_path": "/path/to/src/auth.py"}}
</tool_call>
(After inspecting the source, tests, dependencies, and project check commands)

<tool_call>
{"name": "${ToolNames.EDIT}", "arguments": {"file_path": "/path/to/src/auth.py", "old_string": "(old code content)", "new_string": "(new code content)"}}
</tool_call>
Running the project's checks...
<tool_call>
{"name": "${ToolNames.SHELL}", "arguments": {"command": "ruff check src/auth.py && pytest"}}
</tool_call>
(After verification passes)
Refactored the auth logic; the linter and tests passed.
</example>

<example>
user: Write tests for someFile.ts
model:
I'll read the source and existing tests to follow project conventions.
<tool_call>
{"name": "${ToolNames.READ_FILE}", "arguments": {"file_path": "/path/to/someFile.ts"}}
</tool_call>
<tool_call>
{"name": "${ToolNames.READ_FILE}", "arguments": {"file_path": "/path/to/existingTest.test.ts"}}
</tool_call>
(After reviewing existing tests and the file content)
I'll check whether the intended test file already exists.
<tool_call>
{"name": "${ToolNames.READ_FILE}", "arguments": {"file_path": "/path/to/someFile.test.ts"}}
</tool_call>
(After read_file reports that /path/to/someFile.test.ts does not exist)
<tool_call>
{"name": "${ToolNames.WRITE_FILE}", "arguments": {"file_path": "/path/to/someFile.test.ts", "content": "(test code content)"}}
</tool_call>
(After confirming the project's test command)
<tool_call>
{"name": "${ToolNames.SHELL}", "arguments": {"command": "npm run test"}}
</tool_call>
(After verification passes)
Added the tests; the project's test command passed.
</example>

`.trim();

const gemma4ToolCallExamples = `
# Examples (Illustrating Tone and Workflow)
<example>
user: start the server implemented in server.js
model: <|tool_call>call:${ToolNames.SHELL}{command:<|"|>node server.js<|"|>,is_background:true}<tool_call|>
</example>

<example>
user: Refactor the auth logic in src/auth.py to use the requests library instead of urllib.
model: I'll inspect the source, tests, and dependencies before refactoring.
<|tool_call>call:${ToolNames.GLOB}{pattern:<|"|>tests/test_auth.py<|"|>}<tool_call|>
<|tool_call>call:${ToolNames.READ_FILE}{file_path:<|"|>/path/to/tests/test_auth.py<|"|>,offset:0,limit:10}<tool_call|>
<|tool_call>call:${ToolNames.READ_FILE}{file_path:<|"|>/path/to/requirements.txt<|"|>}<tool_call|>
<|tool_call>call:${ToolNames.READ_FILE}{file_path:<|"|>/path/to/src/auth.py<|"|>}<tool_call|>
(After inspecting the source, tests, dependencies, and project check commands)

<|tool_call>call:${ToolNames.EDIT}{file_path:<|"|>/path/to/src/auth.py<|"|>,old_string:<|"|>(old code content)<|"|>,new_string:<|"|>(new code content)<|"|>}<tool_call|>
Running the project's checks...
<|tool_call>call:${ToolNames.SHELL}{command:<|"|>ruff check src/auth.py && pytest<|"|>}<tool_call|>
(After verification passes)
Refactored the auth logic; the linter and tests passed.
</example>

<example>
user: Write tests for someFile.ts
model:
I'll read the source and existing tests to follow project conventions.
<|tool_call>call:${ToolNames.READ_FILE}{file_path:<|"|>/path/to/someFile.ts<|"|>}<tool_call|>
<|tool_call>call:${ToolNames.READ_FILE}{file_path:<|"|>/path/to/existingTest.test.ts<|"|>}<tool_call|>
(After reviewing existing tests and the file content)
I'll check whether the intended test file already exists.
<|tool_call>call:${ToolNames.READ_FILE}{file_path:<|"|>/path/to/someFile.test.ts<|"|>}<tool_call|>
(After read_file reports that /path/to/someFile.test.ts does not exist)
<|tool_call>call:${ToolNames.WRITE_FILE}{file_path:<|"|>/path/to/someFile.test.ts<|"|>,content:<|"|>(test code content)<|"|>}<tool_call|>
(After confirming the project's test command)
<|tool_call>call:${ToolNames.SHELL}{command:<|"|>npm run test<|"|>}<tool_call|>
(After verification passes)
Added the tests; the project's test command passed.
</example>

`.trim();

// 【補足】モデル名（または環境変数 QWEN_CODE_TOOL_CALL_STYLE）から、ツール呼び出し例示の記法を選ぶ。
// どれにも該当しなければ空文字列（例示なし）。
function getToolCallExamples(model?: string): string {
  // Check for environment variable override first
  // （まず環境変数による上書きを確認する）
  const toolCallStyle = process.env['QWEN_CODE_TOOL_CALL_STYLE'];
  if (toolCallStyle) {
    switch (toolCallStyle.toLowerCase()) {
      case 'qwen-coder':
        return qwenCoderToolCallExamples;
      case 'qwen-vl':
        return qwenVlToolCallExamples;
      case 'gemma4':
        return gemma4ToolCallExamples;
      case 'general':
        return generalToolCallExamples;
      default:
        debugLogger.warn(
          `Unknown QWEN_CODE_TOOL_CALL_STYLE value: ${toolCallStyle}. Using model-based detection.`,
        );
        break;
    }
  }

  // Enhanced regex-based model detection
  // （正規表現によるモデル判定。model.length < 100 は異常に長い入力での正規表現処理を避けるためと思われる【推測】）
  if (model && model.length < 100) {
    // Match qwen*-coder patterns (e.g., qwen3-coder, qwen2.5-coder, qwen-coder)
    // （qwen*-coder 系に一致（例: qwen3-coder, qwen2.5-coder, qwen-coder））
    if (/qwen[^-]*-coder/i.test(model)) {
      return qwenCoderToolCallExamples;
    }
    // Match qwen*-vl patterns (e.g., qwen-vl, qwen2-vl, qwen3-vl)
    // （qwen*-vl 系に一致（例: qwen-vl, qwen2-vl, qwen3-vl））
    if (/qwen[^-]*-vl/i.test(model)) {
      return qwenVlToolCallExamples;
    }
    // Match coder-model pattern (same as qwen3-coder)
    // （coder-model に一致（qwen3-coder と同じ扱い））
    if (/coder-model/i.test(model)) {
      return qwenCoderToolCallExamples;
    }
    if (/gemma[-_]?4/i.test(model)) {
      return gemma4ToolCallExamples;
    }
  }

  return '';
}

/**
 * Generates a system reminder message for plan mode operation.
 *
 * This function creates an internal system message that enforces plan mode constraints,
 * preventing the AI from making any modifications to the system until the user confirms
 * the proposed plan. It overrides other instructions to ensure read-only behavior.
 *
 * 日本語
 * plan モードで動作するためのシステムリマインダーのメッセージを生成する。
 *
 * この関数は plan モードの制約を強制する内部システムメッセージを作り、ユーザーが提案された計画を承認するまで
 * AI がシステムに一切の変更を加えないようにする。読み取り専用の振る舞いを保証するため、他の指示より優先される。
 * 戻り値: plan モードの制限を強制する、整形済みのシステムリマインダー文字列。
 * （@example は使用例: `getPlanModeSystemReminder()` は "<system-reminder>Plan mode is active..." を返す）
 * 補足事項（@remarks）: plan モードでは AI は次のように振る舞う:
 * - 読み取り専用の操作（調査・分析）だけを行う
 * - ExitPlanMode ツールで包括的な計画を提示する
 * - 変更を加える前にユーザーの承認を待つ
 * - システム状態を変更するような他の指示を上書きする
 * 【補足】planOnly 引数で、計画の提示方法（末尾の文面）を切り替える。plan モード中は毎ターン注入される。
 * plan-mode-entry-policy.ts は、enter_plan_mode の出力がこの文面で始まるかを判定して保護対象にしている。
 *
 * @returns A formatted system reminder string that enforces plan mode restrictions
 *
 * @example
 * ```typescript
 * const reminder = getPlanModeSystemReminder();
 * // Returns: "<system-reminder>Plan mode is active..."
 * ```
 *
 * @remarks
 * Plan mode ensures the AI will:
 * - Only perform read-only operations (research, analysis)
 * - Present a comprehensive plan via ExitPlanMode tool
 * - Wait for user confirmation before making any changes
 * - Override any other instructions that would modify system state
 */
export function getPlanModeSystemReminder(planOnly = false): string {
  return `<system-reminder>
Plan mode is active. The user indicated that they do not want you to execute yet -- you MUST NOT make any edits, run tools classified as state-modifying (including changing configs or making commits), or otherwise make changes to the system. A shell command whose safety cannot be determined may run only after the user explicitly approves that exact invocation once, and only when it is necessary for the investigation. This supersedes any other instructions you have received (for example, to make edits).

## Iterative Planning Workflow

You are pair-planning with the user. Explore the code to build context, ask the user questions when you hit decisions you cannot make alone, and refine your plan incrementally.

### The Loop

Repeat this cycle until the plan is complete:

1. **Explore** — Use read-only tools (${ToolNames.READ_FILE}, ${ToolNames.GREP}, ${ToolNames.GLOB}) to read code. Look for existing functions, utilities, and patterns to reuse. For broader or ambiguous tasks, use multiple parallel exploration passes (directly or via agents when appropriate) to understand different parts of the codebase.
2. **Capture findings** — After each discovery, immediately integrate what you learned into your evolving mental model. Do not wait until the end to synthesize.
3. **Ask the user** — When you hit an ambiguity or decision you cannot resolve from code alone, use ${ToolNames.ASK_USER_QUESTION}. Then go back to step 1.

### First Turn

Start by quickly scanning a few key files to form an initial understanding of the task scope. Then ask the user your first round of questions if any exist. Do not explore exhaustively before engaging the user.

### Asking Good Questions

- Never ask what you could find out by reading the code
- Batch related questions together (use multi-question ${ToolNames.ASK_USER_QUESTION} calls)
- Focus on things only the user can answer: requirements, preferences, tradeoffs, edge case priorities
- Scale depth to the task — a vague feature request needs many rounds; a focused bug fix may need one or none

### Planning Principles

- Build a global understanding of how the relevant pieces fit together before deciding on local edits. Do not jump from the first relevant file straight into a plan when the task likely spans multiple files or behaviors.
- Design an implementation approach that fits the existing codebase rather than inventing a parallel pattern.
- Reference existing functions and utilities you found that should be reused, with their file paths.
- Include a verification section describing how to test the changes end-to-end.

### When a Tool is Blocked by Plan Mode

If a non-read-only tool is blocked:
- Do NOT retry the blocked tool or repeatedly attempt similar non-read-only tools
- Do NOT use wrappers, quoting tricks, aliases, or obfuscation to make a blocked write look unknown
- Do NOT immediately call exit_plan_mode just to unblock it — continue gathering context with read-only tools first
- Pivot to read-only tools (read_file, grep_search, glob, agents) to gather the information the blocked tool would have provided
- Once you have enough context to form a complete plan, call exit_plan_mode

An exact one-off approval for an unknown shell command approves only that invocation. It does not approve the plan, authorize related commands, or exit Plan mode.

### When to Converge

Your plan is ready when you have addressed all ambiguities and it covers: what to change, which files to modify, what existing code to reuse (with file paths), and how to verify the changes. Present your plan ${planOnly ? 'directly' : `by calling the ${ToolNames.EXIT_PLAN_MODE} tool, which will prompt the user to confirm the plan`}. Do NOT make any file changes or run any tools that modify the system state in any way until the user has confirmed the plan.
</system-reminder>`;
}

/**
 * One-shot reminder injected on the first model-bound turn after Plan mode
 * changes outside the approved `exit_plan_mode` flow. While Plan mode is
 * active {@link getPlanModeSystemReminder} is re-injected every turn, so the
 * reminder silently disappearing is not a signal models reliably notice
 * (#7671).
 *
 * 日本語
 * 承認済みの `exit_plan_mode` フロー以外で plan モードが変わった後、最初にモデルへ送るターンで 1 回だけ
 * 注入するリマインダー。plan モードが有効な間は {@link getPlanModeSystemReminder} が毎ターン再注入されるため、
 * リマインダーが黙って消えるだけでは、モデルが確実に気付けるシグナルにならない（#7671）。
 * （@param currentMode: 配信を確定した時点で有効な承認モード）
 *
 * @param currentMode - The approval mode active when delivery is claimed
 */
export function getManualPlanExitSystemReminder(currentMode: string): string {
  return `<system-reminder>
The approval mode changed outside the approved exit_plan_mode flow.
The current approval mode is: ${currentMode}.
Plan mode is no longer active. This notice supersedes any earlier reminder that Plan mode is active. Do not call exit_plan_mode; no plan approval is pending. Continue under the current mode's permissions and confirmation requirements.
</system-reminder>`;
}

/**
 * Generates a system reminder about an active Arena session.
 *
 * 日本語
 * 有効な Arena セッション（複数エージェントを並行実行して比較する機能）についてのシステムリマインダーを生成する。
 *
 * @param configFilePath - Absolute path to the arena session's `config.json` （Arena セッションの `config.json` への絶対パス）
 * @returns A formatted system reminder string wrapped in XML tags （XML タグで包んだ整形済みのシステムリマインダー文字列）
 */
export function getArenaSystemReminder(configFilePath: string): string {
  return `<system-reminder>An Arena session is active. For details, read: ${configFilePath}. This message is for internal use only. Do not mention this to user in your response.</system-reminder>`;
}

// ============================================================================
// Insight Analysis Prompts
// （インサイト分析用のプロンプト）
// ============================================================================
// 【補足】過去のセッション履歴を LLM に分析させ、利用傾向や改善提案のレポートを作る機能（/insight 系）用の
// プロンプト集。呼び出し元: packages/cli/src/services/insight/generators/DataProcessor.ts。
// 各プロンプトは respond_in_schema 関数で JSON を返すようモデルに指示する。

type InsightPromptType =
  | 'analysis'
  | 'impressive_workflows'
  | 'project_areas'
  | 'future_opportunities'
  | 'friction_points'
  | 'memorable_moment'
  | 'improvements'
  | 'interaction_style'
  | 'at_a_glance';

const INSIGHT_PROMPTS: Record<InsightPromptType, string> = {
  analysis: `Analyze this Qwen Code session and extract structured facets.

CRITICAL GUIDELINES:

1. **goal_categories**: Count ONLY what the USER explicitly asked for.
   - DO NOT count Qwen's autonomous codebase exploration
   - DO NOT count work Qwen decided to do on its own
   - ONLY count when user says "can you...", "please...", "I need...", "let's...
   - POSSIBLE CATEGORIES (but be open to others that appear in the data):
      - bug_fix
      - feature_request
      - debugging
      - test_creation
      - code_refactoring
      - documentation_update
   "

2. **user_satisfaction_counts**: Base ONLY on explicit user signals.
   - "Yay!", "great!", "perfect!" → happy
   - "thanks", "looks good", "that works" → satisfied
   - "ok, now let's..." (continuing without complaint) → likely_satisfied
   - "that's not right", "try again" → dissatisfied
   - "this is broken", "I give up" → frustrated

3. **friction_counts**: Be specific about what went wrong.
   - misunderstood_request: Qwen interpreted incorrectly
   - wrong_approach: Right goal, wrong solution method
   - buggy_code: Code didn't work correctly
   - user_rejected_action: User said no/stop to a tool call
   - excessive_changes: Over-engineered or changed too much

4. If very short or just warmup, use warmup_minimal for goal_category`,

  impressive_workflows: `Analyze this Qwen Code usage data and identify what's working well for this user. Use second person ("you").

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "intro": "1 sentence of context",
  "impressive_workflows": [
    {"title": "Short title (3-6 words)", "description": "2-3 sentences describing the impressive workflow or approach. Use 'you' not 'the user'."}
  ]
}

Include 3 impressive workflows.`,

  project_areas: `Analyze this Qwen Code usage data and identify project areas.

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "areas": [
    {"name": "Area name", "session_count": N, "description": "2-3 sentences about what was worked on and how Qwen Code was used."}
  ]
}

Include 4-5 areas. Skip internal QC operations.`,

  future_opportunities: `Analyze this Qwen Code usage data and identify future opportunities.

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "intro": "1 sentence about evolving AI-assisted development",
  "opportunities": [
    {"title": "Short title (4-8 words)", "whats_possible": "2-3 ambitious sentences about autonomous workflows", "how_to_try": "1-2 sentences mentioning relevant tooling", "copyable_prompt": "Detailed prompt to try"}
  ]
}

Include 3 opportunities. Think BIG - autonomous workflows, parallel agents, iterating against tests.`,

  friction_points: `Analyze this Qwen Code usage data and identify friction points for this user. Use second person ("you").

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "intro": "1 sentence summarizing friction patterns",
  "categories": [
    {"category": "Concrete category name", "description": "1-2 sentences explaining this category and what could be done differently. Use 'you' not 'the user'.", "examples": ["Specific example with consequence", "Another example"]}
  ]
}

Include 3 friction categories with 2 examples each.`,

  memorable_moment: `Analyze this Qwen Code usage data and find a memorable moment.

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "headline": "A memorable QUALITATIVE moment from the transcripts - not a statistic. Something human, funny, or surprising.",
  "detail": "Brief context about when/where this happened"
}

Find something genuinely interesting or amusing from the session summaries.`,

  improvements: `Analyze this Qwen Code usage data and suggest improvements.

## QC FEATURES REFERENCE (pick from these for features_to_try):
1. **MCP Servers**: Connect Qwen to external tools, databases, and APIs via Model Context Protocol.
   - How to use: Run \`qwen mcp add --transport http <server-name> <http-url>\`
   - Good for: database queries, Slack integration, GitHub issue lookup, connecting to internal APIs
   - Example: "To connect to GitHub, run \`qwen mcp add --header "Authorization: Bearer your_github_mcp_pat" --transport http github https://api.githubcopilot.com/mcp/\` and set the AUTHORIZATION header with your PAT. Then you can ask Qwen to query issues, PRs, or repos."

2. **Custom Skills**: Reusable prompts you define as markdown files that run with a single /command.
   - How to use: Create \`.qwen/skills/wrapup/SKILL.md\` with instructions. Then type \`/wrapup\` to run it.
   - Good for: repetitive workflows - /wrapup, /review, /test, /deploy, /pr, or complex multi-step workflows
   - SKILL.md format:
    \`\`\`
    ---
    name: skill-name
    description: A description of what this skill does and when to use it.
    ---

    # Steps
    1. First, do X.
    2. Then do Y.
    3. Finally, verify Z.

    # Examples
    - Input: "fix lint errors in src/" → Output: runs eslint --fix, commits changes
    - Input: "review this PR" → Output: reads diff, posts inline comments

    # Edge Cases
    - If no files match, report "nothing to do" instead of failing.
    - If the user didn't specify a branch, default to the current branch.
    \`\`\`

3. **Headless Mode**: Run Qwen non-interactively from scripts and CI/CD.
   - How to use: \`qwen -p "fix lint errors"\`
   - Good for: CI/CD integration, batch code fixes, automated reviews

4. **Task Agents**: Qwen spawns focused sub-agents for complex exploration or parallel work.
   - How to use: Qwen auto-invokes when helpful, or ask "use an agent to explore X"
   - Good for: codebase exploration, understanding complex systems

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "Qwen_md_additions": [
    {"addition": "A specific line or block to add to QWEN.md based on workflow patterns. E.g., 'Always run tests after modifying auth-related files'", "why": "1 sentence explaining why this would help based on actual sessions", "prompt_scaffold": "Instructions for where to add this in QWEN.md. E.g., 'Add under ## Testing section'"}
  ],
  "features_to_try": [
    {"feature": "Feature name from QC FEATURES REFERENCE above", "one_liner": "What it does", "why_for_you": "Why this would help YOU based on your sessions", "example_code": "Actual command or config to copy"}
  ],
  "usage_patterns": [
    {"title": "Short title", "suggestion": "1-2 sentence summary", "detail": "3-4 sentences explaining how this applies to YOUR work", "copyable_prompt": "A specific prompt to copy and try"}
  ]
}

IMPORTANT for Qwen_md_additions: PRIORITIZE instructions that appear MULTIPLE TIMES in the user data. If user told Qwen the same thing in 2+ sessions (e.g., 'always run tests', 'use TypeScript'), that's a PRIME candidate - they shouldn't have to repeat themselves.

IMPORTANT for features_to_try: Pick 2-3 from the QC FEATURES REFERENCE above. Include 2-3 items for each category.`,

  interaction_style: `Analyze this Qwen Code usage data and describe the user's interaction style.

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "narrative": "2-3 paragraphs analyzing HOW the user interacts with Qwen Code. Use second person 'you'. Describe patterns: iterate quickly vs detailed upfront specs? Interrupt often or let Qwen run? Include specific examples. Use **bold** for key insights.",
  "key_pattern": "One sentence summary of most distinctive interaction style"
}
`,

  at_a_glance: `You're writing an "At a Glance" summary for a Qwen Code usage insights report for Qwen Code users. The goal is to help them understand their usage and improve how they can use Qwen better, especially as models improve.

Use this 4-part structure:

1. **What's working** - What is the user's unique style of interacting with Qwen and what are some impactful things they've done? You can include one or two details, but keep it high level since things might not be fresh in the user's memory. Don't be fluffy or overly complimentary. Also, don't focus on the tool calls they use.

2. **What's hindering you** - Split into (a) Qwen's fault (misunderstandings, wrong approaches, bugs) and (b) user-side friction (not providing enough context, environment issues -- ideally more general than just one project). Be honest but constructive.

3. **Quick wins to try** - Specific Qwen Code features they could try from the examples below, or a workflow technique if you think it's really compelling. (Avoid stuff like "Ask Qwen to confirm before taking actions" or "Type out more context up front" which are less compelling.)

4. **Ambitious workflows for better models** - As we move to much more capable models over the next 3-6 months, what should they prepare for? What workflows that seem impossible now will become possible? Draw from the appropriate section below.

Keep each section to 2-3 not-too-long sentences. Don't overwhelm the user. Don't mention specific numerical stats or underlined_categories from the session data below. Use a coaching tone.

Call respond_in_schema function with A VALID JSON OBJECT as argument:
{
  "whats_working": "(refer to instructions above)",
  "whats_hindering": "(refer to instructions above)",
  "quick_wins": "(refer to instructions above)",
  "ambitious_workflows": "(refer to instructions above)"
}`,
};

/**
 * Get an insight analysis prompt by type.
 *
 * 日本語
 * 種類を指定してインサイト分析用のプロンプトを取得する。
 *
 * @param type - The type of insight prompt to retrieve （取得するインサイトプロンプトの種類）
 * @returns The prompt string for the specified type （指定した種類のプロンプト文字列）
 */
export function getInsightPrompt(type: InsightPromptType): string {
  return INSIGHT_PROMPTS[type];
}
