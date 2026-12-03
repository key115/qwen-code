/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isPromptSectionGateKey } from '../config-service/features/promptPolicy.js';
import { maybeWriteSystemMd } from './utils.js';
import { PROMPT_SECTION_ID } from './section-ids.js';
import {
  clearSystemPromptSectionCache,
  resolveSystemPromptSections,
  systemPromptSection,
} from './section-registry.js';
import {
  ALL_PROMPT_SECTION_DESCRIPTORS,
  definePromptSectionDescriptors,
} from './sections/index.js';
import {
  ALL_PROMPT_BUNDLES,
  ALL_PROMPT_HOST_CAPABILITIES,
  ALL_PROMPT_SURFACES,
  promptSectionCacheKey,
} from './types.js';
import type {
  AssembledSystemPrompt,
  MemoryPromptVersion,
  PromptAssemblyContext,
  PromptSectionDescriptor,
  SystemPromptSection,
} from './types.js';

// 【補足】このファイルの役割: 標準（source='default'）の system prompt を、./sections/ の節定義
// （descriptor）から組み立てる SystemPromptAssembler クラスを提供する。
// - インスタンスはセッションごとに 1 つ作られる（packages/harness/cli/src/thread-manager/thread-session/
//   threadSession.ts や packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts で new される）。
// - build() はターンごとに ./build-system-prompt.ts 経由で呼ばれ、[stable, dynamic] の 2 ブロックを返す。
// - 各節の本文は ./section-registry.ts のセッション単位キャッシュに保存され、入力が変わらない限り再利用される。
// - モジュール読み込み時に全 descriptor の妥当性を 1 回だけ検証する（validatePromptSectionDescriptors）。

export interface SystemPromptAssemblerOptions {
  readonly sessionId: string;
}

const VALID_BUNDLES: ReadonlySet<string> = new Set(ALL_PROMPT_BUNDLES);
const VALID_SURFACES: ReadonlySet<string> = new Set(ALL_PROMPT_SURFACES);
const VALID_CAPABILITIES: ReadonlySet<string> = new Set(
  ALL_PROMPT_HOST_CAPABILITIES,
);

/**
 * 限制列表（省略 = 无限制）必须非空且取值合法：空数组等于「永不启用」，
 * 几乎总是笔误。
 *
 * 日本語
 * 制限リスト（省略 = 制限なし）は空でなく、値も正しくなければならない。空配列は
 * 「決して有効にならない」と同じ意味になり、ほぼ確実に書き間違いだから。
 */
function assertValidRestriction(
  versionedId: string,
  axis: string,
  values: readonly string[] | undefined,
  allowed: ReadonlySet<string>,
): void {
  if (values === undefined) return;
  if (values.length === 0 || values.some((value) => !allowed.has(value))) {
    throw new Error(`Prompt section has invalid ${axis}: ${versionedId}`);
  }
}

// 【補足】全 descriptor の定義ミスを検出して例外を投げる。チェック内容:
// 1. id が空でなく '@' を含まない（'@' はキャッシュキーの区切りに使うため）
// 2. version が正の整数
// 3. `${id}@${version}` が重複しない
// 4. order が 0 以上の整数
// 5. eligibleBundles / eligibleSurfaces / requiredCapabilities が空配列でなく既知の値のみ
// 6. remoteGate が既知のゲートキー
// 7. mandatory な節に remoteGate が付いていない
// 起動時（モジュール読み込み時）に失敗させることで、設定ミスを本番の会話中に気付く事態を防ぐ。
export function validatePromptSectionDescriptors(
  descriptors: readonly PromptSectionDescriptor[],
): void {
  const ids = new Set<string>();
  for (const descriptor of descriptors) {
    const versionedId = `${descriptor.id}@${descriptor.version}`;
    if (!descriptor.id || descriptor.id.includes('@')) {
      throw new Error(`Invalid prompt section id: ${descriptor.id}`);
    }
    if (!Number.isInteger(descriptor.version) || descriptor.version <= 0) {
      throw new Error(`Invalid prompt section version: ${versionedId}`);
    }
    if (ids.has(versionedId)) {
      throw new Error(`Duplicate prompt section descriptor: ${versionedId}`);
    }
    ids.add(versionedId);
    if (!Number.isInteger(descriptor.order) || descriptor.order < 0) {
      throw new Error(`Invalid prompt section order: ${versionedId}`);
    }
    assertValidRestriction(
      versionedId,
      'bundles',
      descriptor.eligibleBundles,
      VALID_BUNDLES,
    );
    assertValidRestriction(
      versionedId,
      'surfaces',
      descriptor.eligibleSurfaces,
      VALID_SURFACES,
    );
    assertValidRestriction(
      versionedId,
      'capabilities',
      descriptor.requiredCapabilities,
      VALID_CAPABILITIES,
    );
    if (
      descriptor.remoteGate !== undefined &&
      !isPromptSectionGateKey(descriptor.remoteGate)
    ) {
      throw new Error(`Unknown prompt section gate: ${descriptor.remoteGate}`);
    }
    if (descriptor.mandatory && descriptor.remoteGate !== undefined) {
      throw new Error(
        `Mandatory prompt section cannot be gated: ${versionedId}`,
      );
    }
  }
}

// descriptor 的约束（id / version / order / 各 eligible* 取值）都是编译期常量，
// 模块加载时校验一次即可；放在 build() 里会让每个 turn 重跑一遍全量扫描。
// descriptor の制約（id / version / order / 各 eligible* の値）はすべてコンパイル時に決まる定数なので、
// モジュール読み込み時に 1 回検証すれば十分。build() 内に置くと毎ターン全件を走査し直すことになる。
validatePromptSectionDescriptors(ALL_PROMPT_SECTION_DESCRIPTORS);

// 【補足】この descriptor を今回の context で出力すべきかを判定する。すべて満たすときだけ true:
// - eligibleBundles 指定があれば、現在の bundle が含まれる
// - eligibleSurfaces 指定があれば、現在の surface が含まれる
// - requiredCapabilities の機能がすべてホストにある
// - remoteGate 指定があれば、そのゲートがリモート設定で有効になっている
function isEligible(
  descriptor: PromptSectionDescriptor,
  context: PromptAssemblyContext,
): boolean {
  if (
    descriptor.eligibleBundles &&
    !descriptor.eligibleBundles.includes(context.bundle)
  ) {
    return false;
  }
  if (
    descriptor.eligibleSurfaces &&
    !descriptor.eligibleSurfaces.includes(context.surface)
  ) {
    return false;
  }
  if (
    descriptor.requiredCapabilities?.some(
      (capability) =>
        !context.renderInputs.hostCapabilities.includes(capability),
    )
  ) {
    return false;
  }
  return (
    descriptor.remoteGate === undefined ||
    context.enabledSectionGates.includes(descriptor.remoteGate)
  );
}

interface SelectedPromptSection {
  readonly descriptor: PromptSectionDescriptor;
  readonly section: SystemPromptSection;
}

function selectPromptSections(
  descriptors: readonly PromptSectionDescriptor[],
  context: PromptAssemblyContext,
): SelectedPromptSection[] {
  // Array#sort is stable (ES2019+), so equal `order` keeps declaration order.
  // Array#sort は安定ソート（ES2019 以降）なので、order が同じ節は宣言順が保たれる。
  // 【補足】出力対象に絞り込み → order 昇順に並べ → 各 descriptor を「キャッシュキー + 遅延 render」の
  // SystemPromptSection に変換する。render() はキャッシュミス時にだけ実行される。
  return descriptors
    .filter((descriptor) => isEligible(descriptor, context))
    .sort((a, b) => a.order - b.order)
    .map((descriptor) => ({
      descriptor,
      section: systemPromptSection(
        promptSectionCacheKey(descriptor, context),
        () => descriptor.render(context),
      ),
    }));
}

export class SystemPromptAssembler {
  private readonly sessionId: string;

  constructor(options: SystemPromptAssemblerOptions) {
    this.sessionId = options.sessionId;
  }

  // 【補足】1 ターン分の system prompt を組み立てる。手順:
  // 1. context に応じた descriptor 一覧を得る（communication 変体の選択を含む）
  // 2. 出力対象を絞り込んで order 順に並べる
  // 3. 各節の本文をキャッシュから取得 or 計算する（並行実行）
  // 4. 空の節を捨て、systemBlock に応じて stable / dynamic に振り分けて "\n\n" で連結
  // 5. デバッグ用に環境変数指定があれば system.md としてファイルに書き出す（./utils.ts）
  // 6. memory.auto 節が出力されたならそのバージョンを、なければ 'none' をコールバックで通知する
  //    （呼び出し側はこれを PromptBuildResult.memoryPromptVersion などに記録する）
  async build(
    context: PromptAssemblyContext,
    onMemoryResolved?: (version: MemoryPromptVersion) => void,
  ): Promise<AssembledSystemPrompt> {
    const descriptors = definePromptSectionDescriptors(context);
    const selected = selectPromptSections(descriptors, context);
    // resolveSystemPromptSections 归一化后才写缓存，这里只需丢掉空 section。
    // resolveSystemPromptSections は正規化してからキャッシュに書くので、ここでは空の節を捨てるだけでよい。
    const resolved = await resolveSystemPromptSections(
      selected.map(({ section }) => section),
      this.sessionId,
    );
    let memoryPromptVersion: MemoryPromptVersion = 'none';
    const stable: string[] = [];
    const dynamic: string[] = [];
    for (const [index, section] of resolved.entries()) {
      if (section === null) continue;
      if (selected[index]?.descriptor.id === PROMPT_SECTION_ID.memoryAuto) {
        memoryPromptVersion =
          context.renderInputs.memory?.versionForBundle?.(context.bundle) ??
          'custom';
      }
      const target =
        selected[index]?.descriptor.systemBlock === 'stable'
          ? stable
          : dynamic;
      target.push(section);
    }
    const blocks: AssembledSystemPrompt = [
      stable.join('\n\n'),
      dynamic.join('\n\n'),
    ];
    maybeWriteSystemMd(() => blocks.filter(Boolean).join('\n\n'));
    onMemoryResolved?.(memoryPromptVersion);
    return blocks;
  }

  /**
   * 失效已缓存的 section。传入 sectionId 只失效该 section
   * （例如 memory 变化时无需重算读文件系统的 workflow / git 状态 section）。
   *
   * 日本語
   * キャッシュ済みの節を無効化する。sectionId を渡すとその節だけを無効化する
   * （例: メモリが変わったときに、ファイルシステムを読む workflow / git 状態の節まで再計算する必要はない）。
   * 【補足】引数なしは /clear・/compact 時などの全消去。sectionId には ./section-ids.ts の定数を使う。
   */
  clearCache(sectionId?: string): void {
    clearSystemPromptSectionCache(this.sessionId, sectionId);
  }
}
