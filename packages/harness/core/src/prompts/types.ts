/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptSectionGateKey } from '../config-service/features/promptPolicy.js';
import type { ResolvedCommunication } from './behavior-policy.js';
import type { CodeModeSetting } from '../codemode/settings.js';

// 【補足】このファイルの役割: system prompt 組み立て（prompts/ 配下）で共通に使う型と定数の定義。
// 中心となる型:
// - PromptSectionDescriptor: 1 節の定義（id・version・出力ブロック・順序・出力条件・render 関数）
// - PromptAssemblyContext  : 1 ターン分の組み立て条件（bundle・surface・入力値・有効ゲート等）
// - PromptRenderInputs     : 各節が参照する入力値（../prompts/render-inputs.ts が生成）
// - PromptBuildResult      : 組み立て結果（system ブロック列 + どの source から作ったか）
// 利用元: ./system-prompt-assembler.ts、./turn-prompt-resolver.ts、./sections/*.ts など。

/** cache_control 的 scope 取值 （cache_control の scope に指定できる値） */
// 【補足】【推測】プロバイダーへ送る prompt cache 指定（cache_control）の共有範囲。'org' は組織単位、
// 'global' は全体共有を表すと思われる。
export type CacheScope = 'org' | 'global';

/**
 * 单一事实来源：每个枚举只声明一次，联合类型由数组派生。
 * Section 描述符与 validatePromptSectionDescriptors 共用这些常量，
 * 新增一个 surface / bundle 只需改这一处。
 *
 * 日本語
 * 単一の情報源（single source of truth）: 各列挙値は 1 度だけ宣言し、ユニオン型は配列から導出する。
 * section descriptor と validatePromptSectionDescriptors はこれらの定数を共有するので、
 * surface / bundle を 1 つ追加するときはここを変えるだけでよい。
 *
 * 【補足】`['full', 'lean'] as const` で readonly タプル型にし、`(typeof X)[number]` で
 * 要素型 'full' | 'lean' を取り出す。Java の enum に近い役割を、実行時の配列と型の両方で持たせる TS の定番パターン。
 * bundle = system prompt の版。full は標準の完全版、lean は短縮版。
 */
export const ALL_PROMPT_BUNDLES = ['full', 'lean'] as const;
export type PromptBundle = (typeof ALL_PROMPT_BUNDLES)[number];

// 【補足】節を組み立てて作る（assembled）プロンプトの source。現状は 'default' のみ。
// override / custom / agent は固定文字列なので組み立て対象外（下の PromptSource 参照）。
export const ALL_ASSEMBLED_PROMPT_SOURCES = ['default'] as const;
export type AssembledPromptSource =
  (typeof ALL_ASSEMBLED_PROMPT_SOURCES)[number];

// 【補足】ホスト（CLI 本体や SDK など、エージェントを動かす側）が提供する機能。
// 節の requiredCapabilities と照合し、機能が無いホストでは該当節を出さない。
export const ALL_PROMPT_HOST_CAPABILITIES = [
  'compression',
  'memory',
  'workflows',
] as const;
export type PromptHostCapability =
  (typeof ALL_PROMPT_HOST_CAPABILITIES)[number];

/**
 * 与 entry surface 是不同的轴，尽管 4 个成员同名：这里把 'tui' 记作 'local_tui'，
 * 且没有 'acp'——ACP 在 acpClient 里已归并成 'sdk'。改动任一侧时不要假设两者
 * 可以互换。
 *
 * 日本語
 * 4 つのメンバー名が似ていても、entry surface（起動経路の種別）とは別の軸。こちらでは 'tui' を
 * 'local_tui' と表し、'acp' は無い（ACP は acpClient の中ですでに 'sdk' に統合されている）。
 * どちらかを変更するときに、両者を相互に置き換え可能だと仮定しないこと。
 *
 * 【補足】surface = プロンプトを使う実行環境: local_tui（対話型ターミナル UI）、headless（非対話実行）、
 * sdk（SDK / ACP 経由）、remote_worker（リモート実行）。
 */
export const ALL_PROMPT_SURFACES = [
  'local_tui',
  'headless',
  'sdk',
  'remote_worker',
] as const;
export type PromptSurface = (typeof ALL_PROMPT_SURFACES)[number];

// 【補足】system prompt の出どころ:
// - default : 節を組み立てる標準プロンプト
// - override: システムプロンプトを丸ごと差し替える指定
// - custom  : ユーザー指定のカスタムプロンプト
// - agent   : メインスレッドのエージェント定義が持つプロンプト
// 優先順位の決定は ./effective-prompt.ts の resolveEffectivePromptSource()。
export type PromptSource =
  | 'default'
  | 'override'
  | 'custom'
  | 'agent';

// 【補足】system prompt は 2 ブロックに分けて送る。stable = ほぼ変わらない部分（prompt cache が効きやすい）、
// dynamic = 設定やセッション状態で変わりやすい部分。
export type SystemPromptBlockKind = 'stable' | 'dynamic';

export interface SystemPromptTextBlock {
  readonly type: 'text';
  readonly text: string;
}

/** System prompt content accepted by a model request. （モデルへのリクエストに渡せる system prompt の内容。テキストブロックの配列。） */
export type SystemPrompt = readonly SystemPromptTextBlock[];

// 【補足】SystemPromptAssembler.build() の戻り値。[stable, dynamic] の 2 要素タプル（名前付き要素）。
export type AssembledSystemPrompt = readonly [stable: string, dynamic: string];

/** CLI-owned prompts report skill; full/lean remain valid for legacy and SDK metadata. （CLI が管理するメモリプロンプトは 'skill' を報告する。full/lean は旧形式や SDK のメタデータ用として引き続き有効。） */
export type MemoryPromptVersion = 'full' | 'lean' | 'skill' | 'custom' | 'none';

// 【補足】プロンプト組み立ての結果。`{共通部分} & (A | B)` という交差型＋ユニオン型で、
// source が 'default' のときは bundle 必須、それ以外のときは bundle を持てない（never）ことを型で表現している。
// Java なら sealed なサブクラス 2 つで表すような構造。
export type PromptBuildResult = {
  readonly memoryPromptVersion?: MemoryPromptVersion;
} & (
  | {
      readonly blocks: SystemPrompt;
      readonly source: 'default';
      readonly bundle: PromptBundle;
    }
  | {
      readonly blocks: SystemPrompt;
      readonly source: Exclude<PromptSource, 'default'>;
      readonly bundle?: never;
    }
);

// 【補足】SDK 利用時のメモリプロンプトの持ち主（owner）を表す判別ユニオン型（discriminated union）:
// - native: CLI 内蔵メモリを使う / none: メモリ無効
// - sdk + prompt: SDK が本文を直接渡す（shapeKey はキャッシュキー用の識別値）
// - sdk + promptsByBundle: bundle ごとの本文を CLI が生成済み
export type SdkMemoryPromptState =
  | { readonly owner: 'native' }
  | { readonly owner: 'none' }
  | {
      readonly owner: 'sdk';
      readonly prompt: string;
      readonly version?: MemoryPromptVersion;
      readonly shapeKey: number;
    }
  | {
      /** SDK controls the roots, but the CLI owns the generated prompt body. （メモリの保存ルートは SDK が制御するが、生成されるプロンプト本文は CLI が持つ。） */
      readonly owner: 'sdk';
      readonly promptsByBundle: Readonly<Record<PromptBundle, string>>;
      readonly shapeKey: number;
    };

// 【補足】節への入力の基本形: cacheVariant（キャッシュキーの可変部）と compute（本文生成）の組。
// compute は同期でも非同期（Promise）でもよい。
export interface PromptSectionInput {
  readonly cacheVariant: string;
  compute(): string | null | Promise<string | null>;
}

// 【補足】bundle（full / lean）によって本文が変わる入力。
export interface PromptBundleSectionInput {
  readonly cacheVariant: string;
  computeForBundle(
    bundle: PromptBundle,
  ): string | null | Promise<string | null>;
}

export interface SessionGuidanceInput extends PromptBundleSectionInput {
  computeForBundle(
    bundle: PromptBundle,
    skillApplicabilityGuidance?: boolean,
  ): string | null | Promise<string | null>;
}

export interface PromptRenderInputs {
  readonly language?: PromptSectionInput;
  readonly outputStyle?: PromptSectionInput & {
    readonly keepCodingInstructions: boolean;
  };
  readonly usingTools: PromptSectionInput;
  readonly codeMode?: CodeModeSetting;
  readonly hostCapabilities: readonly PromptHostCapability[];
  /** 由输入的所有者决定 full / lean 下渲染什么。 （full / lean それぞれで何を描画するかは、入力の持ち主が決める。） */
  readonly memory?: PromptBundleSectionInput & {
    readonly owner: 'native' | 'sdk';
    versionForBundle?(bundle: PromptBundle): MemoryPromptVersion;
  };
  readonly sessionGuidance?: SessionGuidanceInput;
}

// 【補足】1 ターン分の組み立て条件。./turn-prompt-resolver.ts の buildAssemblyContext() が
// 実際に使うモデルを考慮して作り、各節の render() / cacheVariant() と isEligible() に渡される。
export interface PromptAssemblyContext {
  readonly source: AssembledPromptSource;
  readonly bundle: PromptBundle;
  readonly surface: PromptSurface;
  readonly renderInputs: PromptRenderInputs;
  readonly enabledSectionGates: readonly PromptSectionGateKey[];
  readonly communication?: ResolvedCommunication;
  /** Present only when the section is enabled. Omit text for the built-in body. （節が有効なときだけ存在する。text を省略すると組み込みの本文を使う。） */
  readonly frontendGuidance?: { readonly text?: string };
  /** 按本轮实际模型解析的 Skill 适用性判断指导，缺省关闭。 （このターンで実際に使うモデルに応じて決まる「スキル適用判断」の指示。既定は無効。） */
  readonly skillApplicabilityGuidance?: boolean;
}

// 【補足】system prompt の 1 節の定義。id と version からキャッシュキーを作るので、本文の文言を
// 変えたら version を上げて古いキャッシュと区別する運用になっている【推測】。
export interface PromptSectionDescriptor {
  readonly id: string;
  readonly version: number;
  /** 请求中的 system block。该字段与 block 内的排列顺序相互独立。 （リクエスト内のどの system ブロックに入るか。ブロック内の並び順とは独立した項目。） */
  readonly systemBlock: SystemPromptBlockKind;
  /** section 在所属 system block 内的排列顺序。 （所属する system ブロック内での並び順。小さいほど前。） */
  readonly order: number;
  /**
   * 只声明「限制」：省略 = 对所有 bundle / surface 生效。
   * 避免每个 descriptor 重复列举全集（新增 surface 时漏改会静默丢 section）。
   *
   * 日本語
   * 「制限」だけを宣言する: 省略 = すべての bundle / surface で有効。
   * 各 descriptor が全集合を列挙するのを避けるため（surface を追加したときに書き漏れると、
   * 黙って節が消えてしまう）。
   * 【補足】requiredCapabilities はホスト機能の必須条件、remoteGate はリモート設定の有効化ゲート。
   */
  readonly eligibleBundles?: readonly PromptBundle[];
  readonly eligibleSurfaces?: readonly PromptSurface[];
  readonly requiredCapabilities?: readonly PromptHostCapability[];
  readonly remoteGate?: PromptSectionGateKey;
  /** 强制 section：不允许被 remoteGate 关闭（由校验器强制）。 （必須の節: remoteGate で無効化できない。検証関数が強制する。） */
  readonly mandatory?: boolean;
  /**
   * cache key 的可变后缀。缓存键固定为 `${id}@${version}`，
   * 返回非空值时追加 `:${variant}`——无需手写、也不会与 id/version 失同步。
   *
   * 日本語
   * キャッシュキーの可変サフィックス。キャッシュキーの基本形は `${id}@${version}` で、
   * 空でない値を返すと `:${variant}` が付け足される。手書き不要で、id/version とずれることもない。
   * 【補足】本文が入力値によって変わる節は、その入力をすべてここに反映させる必要がある。
   * 反映し忘れると、入力が変わっても古い本文がキャッシュから返り続ける。
   */
  cacheVariant?(context: PromptAssemblyContext): string;
  render(
    context: PromptAssemblyContext,
  ): string | null | Promise<string | null>;
}

/** 计算一个 section 的完整缓存键。 （節の完全なキャッシュキーを計算する。例: 'core.harness.lean@1:on'） */
export function promptSectionCacheKey(
  descriptor: PromptSectionDescriptor,
  context: PromptAssemblyContext,
): string {
  const base = `${descriptor.id}@${descriptor.version}`;
  const variant = descriptor.cacheVariant?.(context);
  return variant ? `${base}:${variant}` : base;
}

/**
 * Agent 定义的最小接口，供 buildEffectiveSystemPrompt 使用。
 * 调用方注入具体的 AgentDefinition 实现。
 *
 * 日本語
 * buildEffectiveSystemPrompt が使う、エージェント定義の最小インターフェース。
 * 具体的な AgentDefinition の実装は呼び出し側が注入する。
 * 【補足】TypeScript のインターフェースは構造的型付け（structural typing）なので、
 * getSystemPrompt() を持つオブジェクトなら implements 宣言なしでこの型として渡せる（Java との違い）。
 */
export interface AgentDefinitionLike {
  getSystemPrompt(): string;
}

/** 计算函数类型：同步或异步，返回字符串或 null（表示该 section 不存在） （計算関数の型: 同期でも非同期でもよく、文字列か null（その節が存在しないことを示す）を返す） */
export type SectionComputeFn = () => string | null | Promise<string | null>;

/**
 * 一个待解析的 system prompt section：第一次 compute() 后缓存到 session 结束
 * （或显式失效）。易变内容不走 section——它们作为 attachment 进入对话历史。
 *
 * 日本語
 * 解決待ちの system prompt の節 1 つ。初回の compute() 後、セッション終了（または明示的な無効化）まで
 * キャッシュされる。変わりやすい内容は節にせず、attachment として会話履歴に入れる。
 * 【補足】name はキャッシュキー（./section-registry.ts の resolveSystemPromptSections が使う）。
 */
export interface SystemPromptSection {
  name: string;
  compute: SectionComputeFn;
}
