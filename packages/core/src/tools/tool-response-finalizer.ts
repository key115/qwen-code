/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  measureToolOutput,
  getToolOutputProvenance,
  updateToolOutputBudget,
  type ToolOutputBudgetSource,
} from './tool-output-size.js';
import { logToolResultSize } from '../telemetry/loggers.js';
import { ToolResultSizeEvent } from '../telemetry/types.js';
import type { Part } from '@google/genai';
import type { Config } from '../config/config.js';
import type { ToolArtifact } from './tools.js';
import { getPlanModeLifecyclePrefix } from '../core/plan-mode-entry-policy.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
  type ToolResultBoundaryStage,
} from './tool-result-boundary-diagnostics.js';
import {
  normalizeToolResultCallId,
  PERSISTED_OUTPUT_ARTIFACT_PREFIX,
  PERSISTED_OUTPUT_ARTIFACTS_PREFIX,
  persistAndTruncateToolResult,
} from './truncation.js';
import {
  getToolOutputRecovery,
  setToolOutputRecovery,
  type ToolOutputRecovery,
} from './tool-output-recovery.js';
import { canonicalToolName, ToolNames } from './tool-names.js';

// 【補足】このファイルの役割: 1 ターン分（1 バッチ）のツール応答をモデルへ返す直前に、
// 合計テキスト量が予算（文字数）を超えていれば各結果を公平に切り詰め、切り詰めた結果の全文を
// ファイルへ退避（persist）して、その保存先パスを先頭に付けたプレビューに置き換える「最終処理」。
// - finalizeToolResponses: core/coreToolScheduler.ts、core/agent-loop.ts、core/llm-chat.ts、
//   agents/runtime/agent-core.ts、followup/speculation.ts から呼ばれる。
// - enforceFunctionResponseBudget / minimumFunctionResponseContent / isBudgetShrinkablePart:
//   core/llm-chat.ts の送信直前ガード（コンテキストウィンドウ超過を防ぐ）で使われる。
// - toolResponseTextLength: coreToolScheduler.ts でテキスト長の差分計算に使われる。
// 切り詰めの記録は tool-output-size.ts の provenance に、回復情報は tool-output-recovery.ts に書き込む。
// 境界診断（tool-result-boundary-diagnostics.ts）にも入力／出力を観測させる。

const debugLogger = createDebugLogger('TOOL_RESPONSE_FINALIZER');
const TOOL_OUTPUT_TRUNCATED_NOTICE = 'Tool output truncated.';

// 【補足】予算処理の対象となる 1 つのツール呼び出しの応答。persistedOutputFiles は全文を退避した
// ファイルのパス（未定義 = まだ退避していない、[] = 退避を試みたが保存先なし／失敗）。
export interface ToolResponseBudgetEntry {
  callId: string;
  toolName: string;
  responseParts: Part[];
  persistedOutputFiles?: string[];
  artifacts?: ToolArtifact[];
}

// 【補足】すでに finalizer の境界観測を済ませた responseParts 配列を覚えておく集合。
// 同じ配列が別の経路で再び finalizeToolResponses に渡されたとき、二重に観測しないために使う。
// WeakSet なので、配列が不要になれば GC で自動的に消える（Java の WeakHashMap のキー集合に近い）。
const associatedFinalizerResponses = new WeakSet<Part[]>();

// 【補足】entries のうち観測済みとして登録されていたものの添字を返し、同時に登録を解除する（1 回限り）。
function consumeAssociatedFinalizerEntries(
  entries: ToolResponseBudgetEntry[],
): Set<number> {
  const associated = new Set<number>();
  for (let index = 0; index < entries.length; index++) {
    const responseParts = entries[index].responseParts;
    if (associatedFinalizerResponses.has(responseParts)) {
      associated.add(index);
      associatedFinalizerResponses.delete(responseParts);
    }
  }
  return associated;
}

function associateFinalizerEntries(
  entries: ToolResponseBudgetEntry[],
  indexes: ReadonlySet<number>,
): void {
  for (const index of indexes) {
    associatedFinalizerResponses.add(entries[index].responseParts);
  }
}

// 【補足】各エントリーの応答を境界診断に記録する（stage は入力側／出力側）。
// entryIndexes が指定されていれば、その添字のエントリーだけを観測する。
function observeFinalizerEntries(
  config: Config,
  stage: Extract<
    ToolResultBoundaryStage,
    'finalizer_input' | 'finalizer_output'
  >,
  entries: ToolResponseBudgetEntry[],
  mutatedEntryIndexes: ReadonlySet<number>,
  promptIds?: ReadonlyMap<string, string>,
  entryIndexes?: ReadonlySet<number>,
): void {
  for (let index = 0; index < entries.length; index++) {
    if (entryIndexes && !entryIndexes.has(index)) continue;
    const entry = entries[index];
    try {
      observeToolResultBoundary({
        stage,
        sessionId: config.getSessionId?.(),
        promptId: promptIds?.get(entry.callId),
        toolCallId: entry.callId,
        toolName: entry.toolName,
        mutated: mutatedEntryIndexes.has(index),
        artifacts: [
          toolResultBoundaryArtifact(
            entry.persistedOutputFiles,
            entry.artifacts,
          ),
        ],
        values: () => toolResultPartDiagnosticValues(entry.responseParts),
      });
    } catch {
      // Diagnostics must not affect response finalization.
      // 診断処理が応答の最終処理に影響してはならない。
    }
  }
}

// 【補足】切り詰め対象となる 1 つのテキスト箇所（スロット）。どのエントリーの何番目の Part の
// どのフィールド（Part.text / functionResponse.response.output / .error）かを指す。
// protectedPrefix は plan モードのライフサイクル用の接頭辞で、切り詰めから保護される部分。
type TextSlot = {
  entryIndex: number;
  partIndex: number;
  field: 'text' | 'output' | 'error';
  text: string;
  protectedPrefix?: string;
  recovery?: ToolOutputRecovery;
};

// 【補足】Part の回復情報に、エントリー側の退避ファイル一覧（あれば優先）を合わせたものを返す。
function recoveryOf(
  entry: ToolResponseBudgetEntry,
  part: Part,
): ToolOutputRecovery {
  const recovery = getToolOutputRecovery(part);
  return {
    ...recovery,
    persistedOutputFiles:
      entry.persistedOutputFiles ?? recovery?.persistedOutputFiles,
  };
}

// 【補足】プレビュー先頭に置くヘッダー。退避ファイルが 1 件ならそのパス、複数なら箇条書き、
// 無ければ単に「Tool output truncated.」。
function recoveryHeader(files: string[] | undefined): string {
  return files?.length
    ? files.length === 1
      ? `${PERSISTED_OUTPUT_ARTIFACT_PREFIX}: ${files[0]}`
      : `${PERSISTED_OUTPUT_ARTIFACTS_PREFIX}:\n${files.map((file) => `- ${file}`).join('\n')}`
    : TOOL_OUTPUT_TRUNCATED_NOTICE;
}

// 【補足】回復に必要な最低限の文字数（ヘッダー + 回復テキスト + 区切り + 本文 1 文字分）。
// これを下回る割り当てでは中身のない通知しか送れないため、呼び出し側は切り詰めを見送る。
function minimumRecoveryBudget(slot: TextSlot): number {
  const text = slot.recovery?.text;
  return (
    recoveryHeader(slot.recovery?.persistedOutputFiles).length +
    (text ? text.length + 2 : 0) +
    3
  );
}

// 【補足】予算による切り詰めを免除するツールか。search_memory と tool_search の出力は
// 完全な形で返す必要があるため免除する（tool_search は maxOutputChars も Infinity）。
function isBudgetExemptOutputName(name: string | undefined): boolean {
  const canonical = canonicalToolName(name ?? '');
  return (
    canonical === ToolNames.SEARCH_MEMORY || canonical === ToolNames.TOOL_SEARCH
  );
}

/**
 * Whether `enforceFunctionResponseBudget` shortens text in this part. Derived
 * from `collectTextSlots` itself, so a caller that charges a batch of results
 * against a token headroom holds out exactly the text the budget will not
 * shorten — exempt output, empty output, output the plan-mode lifecycle prefix
 * covers entirely, and nested media (which is not text) are counted as input
 * instead. A hand-written mirror of those rules drifts from them silently.
 *
 * The synthetic entry is the send boundary's own: `enforceFunctionResponseBudget`
 * collects with `includeTopLevelText = false` and one entry named
 * `tool-response-batch`, so the entry-level exemption never applies and the
 * skip is decided by each part's own tool name.
 *
 * 日本語
 * `enforceFunctionResponseBudget` がこの Part のテキストを短くするかどうか。`collectTextSlots`
 * 自体から導出しているので、結果のバッチをトークンの余裕分に対して計上する呼び出し側は、
 * 予算が短くしないテキストをちょうど差し引ける — 免除された出力、空の出力、plan モードの
 * ライフサイクル接頭辞で全体が覆われる出力、入れ子のメディア（テキストではない）は、代わりに
 * 入力として数えられる。これらの規則を手書きで写したものは、黙って規則からずれていく。
 *
 * この合成エントリーは送信境界（send boundary）自身のもの: `enforceFunctionResponseBudget` は
 * `includeTopLevelText = false` と `tool-response-batch` という名前の 1 つのエントリーで収集するので、
 * エントリー単位の免除は決して適用されず、スキップは各 Part 自身のツール名で決まる。
 * 【注意: 実装との差異】core/llm-chat.ts の送信境界では、Part ごとに 1 エントリー
 * （いずれも toolName = 'tool-response-batch'）を作って渡しており、「1 つのエントリー」ではない。
 * ただしエントリー単位の免除が適用されないという結論は同じ。
 */
export function isBudgetShrinkablePart(part: Part): boolean {
  return (
    collectTextSlots(
      [{ callId: '', toolName: '', responseParts: [part] }],
      false,
    ).length > 0
  );
}

// 【補足】entries から切り詰め対象のテキストスロットを集める。
// - includeTopLevelText: Part.text（トップレベルのテキスト）も対象にするか。
// - excludeBudgetExemptOutput: search_memory / tool_search の output を除外し、plan モードの
//   接頭辞を保護するか（false はテキスト長を測るだけの用途: toolResponseTextLength）。
// 副作用: エントリーに persistedOutputFiles があれば、各 Part に回復情報を設定し直す。
function collectTextSlots(
  entries: ToolResponseBudgetEntry[],
  includeTopLevelText = true,
  excludeBudgetExemptOutput = true,
): TextSlot[] {
  const slots: TextSlot[] = [];
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const entry = entries[entryIndex];
    const entryName = canonicalToolName(entry.toolName);
    if (
      entryName === ToolNames.SEARCH_MEMORY ||
      entryName === ToolNames.TOOL_SEARCH
    )
      continue;
    const parts = entry.responseParts;
    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      const part = parts[partIndex];
      if (entry.persistedOutputFiles !== undefined) {
        setToolOutputRecovery(part, recoveryOf(entry, part));
      }
      if (includeTopLevelText && typeof part.text === 'string') {
        const recovery = recoveryOf(entry, part);
        slots.push({
          entryIndex,
          partIndex,
          field: 'text',
          text: part.text,
          recovery,
        });
      }
      const response = part.functionResponse?.response;
      const output = response?.['output'];
      const error = response?.['error'];
      const responseName = canonicalToolName(
        part.functionResponse?.name ?? entry.toolName,
      );
      const budgetExemptOutput =
        excludeBudgetExemptOutput && isBudgetExemptOutputName(responseName);
      if (typeof output === 'string' && !budgetExemptOutput) {
        const protectedPrefix = excludeBudgetExemptOutput
          ? getPlanModeLifecyclePrefix(
              part.functionResponse?.name ?? entry.toolName,
              output,
            )
          : undefined;
        const budgetedOutput = protectedPrefix
          ? output.slice(protectedPrefix.length)
          : output;
        if (budgetedOutput.length > 0) {
          const recovery = recoveryOf(entry, part);
          slots.push({
            entryIndex,
            partIndex,
            field: 'output',
            text: budgetedOutput,
            ...(protectedPrefix ? { protectedPrefix } : {}),
            recovery,
          });
        }
      }
      if (typeof error === 'string') {
        const recovery = recoveryOf(entry, part);
        slots.push({
          entryIndex,
          partIndex,
          field: 'error',
          text: error,
          recovery,
        });
      }
    }
  }
  return slots;
}

// 【補足】予算を各スロットへ「公平に」配分する（max-min fairness / 水位方式）。
// 1. 残り予算を未確定スロット数で均等割りした share を求める。
// 2. 長さが share 以下のスロットは全文を割り当てて確定し、残り予算から引く。
// 3. 確定するものが無くなったら、残りのスロットに share を配り、端数を先頭から 1 ずつ足す。
// 例: 長さ [100, 1000, 5000]、予算 3000 → share=1000 で 100 と 1000 を確定 → 残り 1900 を
// 最後のスロットへ → [100, 1000, 1900]。
function allocateTextBudget(lengths: number[], budget: number): number[] {
  const allocations = new Array<number>(lengths.length).fill(0);
  let remaining = Math.max(0, Math.floor(budget));
  let active = lengths.map((_, index) => index);

  while (active.length > 0) {
    const share = Math.floor(remaining / active.length);
    const fixed = active.filter((index) => lengths[index] <= share);
    if (fixed.length === 0) {
      for (const index of active) {
        allocations[index] = share;
      }
      let remainder = remaining - share * active.length;
      for (const index of active) {
        if (remainder === 0) break;
        allocations[index]++;
        remainder--;
      }
      break;
    }

    const fixedSet = new Set(fixed);
    for (const index of fixed) {
      allocations[index] = lengths[index];
      remaining -= lengths[index];
    }
    active = active.filter((index) => !fixedSet.has(index));
  }

  return allocations;
}

// 【補足】先頭から length 文字を切り出す。末尾がサロゲートペア（絵文字などの 2 単位文字）の
// 前半（0xD800〜0xDBFF）で終わる場合は 1 文字手前で切り、壊れた文字を作らない。
// JavaScript の文字列は UTF-16 単位で数えるため、Java の String と同様にこの配慮が必要。
function sliceStartWithoutBrokenSurrogate(
  text: string,
  length: number,
): string {
  let end = Math.min(Math.max(0, length), text.length);
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

// 【補足】末尾から length 文字を切り出す。開始位置がサロゲートペアの後半（0xDC00〜0xDFFF）なら
// 1 つ後ろから始める。
function sliceEndWithoutBrokenSurrogate(text: string, length: number): string {
  let start = Math.max(0, text.length - Math.max(0, length));
  if (start < text.length) {
    const first = text.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start++;
  }
  return text.slice(start);
}

// 【補足】text を maxChars 文字以内に収めたプレビューを作る。形式:
//   <ヘッダー（退避先パス等）>\n\n<回復テキスト>\n\n<本文の先頭 1/5>\n...\n<本文の末尾 4/5>
// 本文からはヘッダーや回復テキスト、退避ファイルパスなど、このモジュールが付けたデータを先に取り除く。
// 予算が足りなければ、ヘッダーを短い通知に落とす／本文を省く、と段階的に縮める。
function fitText(
  text: string,
  maxChars: number,
  persistedOutputFiles: string[] | undefined,
  recovery?: ToolOutputRecovery,
): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';

  const preserved = recovery?.text ?? '';
  const preservedSize = preserved ? preserved.length + 2 : 0;
  const pointer = recoveryHeader(persistedOutputFiles);
  // A pointer too long to deliver in full is dropped rather than sent as a
  // partial path, so the preview is budgeted against the notice that is sent.
  // 全体を届けるには長すぎるポインター（保存先パス）は、途中までのパスとして送るのではなく
  // 落とす。そのためプレビューの予算は、実際に送る通知を基準に計算する。
  const header =
    pointer.length + preservedSize + 3 <= maxChars
      ? pointer
      : TOOL_OUTPUT_TRUNCATED_NOTICE;
  if (header.length > maxChars) {
    return sliceStartWithoutBrokenSurrogate(
      TOOL_OUTPUT_TRUNCATED_NOTICE,
      maxChars,
    );
  }

  const separator = '\n\n';
  const marker = '\n...\n';
  let body = text;
  // Remove only producer-owned data, never recognize handles in tool text.
  // 生成側が所有するデータだけを取り除き、ツールのテキスト中にあるハンドル（パス等）を
  // 推測で認識することは決してしない。
  for (const owned of [
    pointer,
    preserved,
    ...(recovery?.persistedOutputFiles ?? []),
  ]) {
    if (owned) body = body.split(owned).join('');
  }
  const preservedBlock = preserved ? `${separator}${preserved}` : '';
  const previewBudget =
    maxChars - header.length - preservedBlock.length - separator.length;
  if (previewBudget <= 0) {
    return header;
  }
  if (body.length <= previewBudget) {
    return `${header}${preservedBlock}${separator}${body}`;
  }
  if (previewBudget <= marker.length) {
    return `${header}${preservedBlock}${separator}${sliceStartWithoutBrokenSurrogate(
      body,
      previewBudget,
    )}`;
  }

  const contentBudget = previewBudget - marker.length;
  const headBudget = Math.floor(contentBudget / 5);
  const tailBudget = contentBudget - headBudget;
  return `${header}${preservedBlock}${separator}${sliceStartWithoutBrokenSurrogate(
    body,
    headBudget,
  )}${marker}${sliceEndWithoutBrokenSurrogate(body, tailBudget)}`;
}

// 【補足】割り当てを超えるスロットだけを fitText の結果で置き換えた、新しい entries を返す。
// entries と Part はコピーしてから書き換えるので、元の配列・オブジェクトは変更しない
// （ただし同一参照の Part は「変更なし」の判定に使われる）。置き換えた Part には回復情報を付け直す。
function replaceTextSlots(
  entries: ToolResponseBudgetEntry[],
  slots: TextSlot[],
  allocations: number[],
): ToolResponseBudgetEntry[] {
  const result = entries.map((entry) => ({
    ...entry,
    responseParts: [...entry.responseParts],
  }));

  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index];
    if (slot.text.length <= allocations[index]) continue;
    const entry = result[slot.entryIndex];
    const part = entry.responseParts[slot.partIndex];
    const files =
      entry.persistedOutputFiles ?? slot.recovery?.persistedOutputFiles;
    const recovery = { ...slot.recovery, persistedOutputFiles: files };
    // The header path is the entry's persisted artifact — data this module
    // wrote, never a string recovered from model-visible text.
    // ヘッダーのパスはエントリーの退避済みアーティファクト — このモジュールが書いたデータであり、
    // モデルに見えるテキストから取り出した文字列では決してない。
    const replacement = fitText(
      slot.text,
      allocations[index],
      files,
      slot.recovery,
    );

    const updated = { ...part };
    if (slot.field === 'text') {
      updated.text = replacement;
    } else {
      const functionResponse = part.functionResponse;
      if (!functionResponse) continue;
      updated.functionResponse = {
        ...functionResponse,
        response: {
          ...functionResponse.response,
          [slot.field]: slot.protectedPrefix
            ? `${slot.protectedPrefix}${replacement}`
            : replacement,
        },
      };
    }
    setToolOutputRecovery(updated, recovery);
    entry.responseParts[slot.partIndex] = updated;
  }

  return result;
}

// 【補足】Part 群に含まれるテキスト（text / output / error）の合計文字数。免除ツールも含めて数える。
export function toolResponseTextLength(parts: Part[]): number {
  return collectTextSlots(
    [{ callId: '', toolName: '', responseParts: parts }],
    true,
    false,
  ).reduce((total, slot) => total + slot.text.length, 0);
}

// 【補足】Part 群を「回復に必要な最小限の内容」まで縮めた版と、その際に予算として数えた文字数を返す。
// 回復情報（退避ファイルや回復テキスト）を持つスロットだけは最低限の文字数を残し、
// それ以外のスロットは割り当て 0（fitText により空文字列）にする。
// core/llm-chat.ts で、コンテキストの余裕が極端に少ないときの下限見積もりに使われる。
export function minimumFunctionResponseContent(parts: Part[]): {
  parts: Part[];
  budgetedChars: number;
} {
  const entries = [{ callId: '', toolName: '', responseParts: parts }];
  const slots = collectTextSlots(entries, false);
  const allocations = slots.map((slot) =>
    slot.recovery?.text || slot.recovery?.persistedOutputFiles?.length
      ? Math.min(slot.text.length, minimumRecoveryBudget(slot))
      : 0,
  );
  return {
    parts: replaceTextSlots(entries, slots, allocations)[0].responseParts,
    budgetedChars: allocations.reduce((sum, value) => sum + value, 0),
  };
}

// 【補足】ファイル退避を行わずに（同期的に）、テキスト合計を budget 以内へ切り詰める。
// - allowZeroBudget: 予算 0 を「全部削る」と解釈するか（false なら何もしない）。
// - stampProvenance: 切り詰めた Part の provenance に 'send_guard' として記録するか。
// 回復情報を持つスロットに最低限の文字数すら割り当てられない場合は、切り詰めずにそのまま返す。
export function enforceFunctionResponseBudget(
  entries: ToolResponseBudgetEntry[],
  budget: number,
  allowZeroBudget = false,
  stampProvenance = true,
): ToolResponseBudgetEntry[] {
  if (
    !Number.isFinite(budget) ||
    budget < 0 ||
    (budget === 0 && !allowZeroBudget)
  )
    return entries;
  const slots = collectTextSlots(entries, false);
  const total = slots.reduce((sum, slot) => sum + slot.text.length, 0);
  if (total <= budget) return entries;

  const allocations = allocateTextBudget(
    slots.map((slot) => slot.text.length),
    budget,
  );
  if (
    slots.some(
      (slot, index) =>
        slot.text.length > allocations[index] &&
        (slot.recovery?.text || slot.recovery?.persistedOutputFiles?.length) &&
        allocations[index] < minimumRecoveryBudget(slot),
    )
  )
    return entries;
  const reduced = replaceTextSlots(entries, slots, allocations);
  for (let index = 0; index < reduced.length; index++)
    for (
      let partIndex = 0;
      partIndex < reduced[index].responseParts.length;
      partIndex++
    ) {
      const part = reduced[index].responseParts[partIndex];
      // Attribute this fallback to the model send policy, including when a
      // Hosted Skill applies it before saving its model-facing result.
      // このフォールバックはモデル送信ポリシーによるものとして記録する。Hosted Skill が
      // モデル向けの結果を保存する前にこれを適用する場合も同様。
      if (stampProvenance && part !== entries[index].responseParts[partIndex])
        updateToolOutputBudget([part], budget, 'send_guard');
    }
  return reduced;
}

// 【補足】ツール応答バッチの最終処理（非同期: ファイル退避を伴うため）。
// 引数:
// - promptIds: callId → promptId（テレメトリ・診断用）
// - observeBoundary / associateBoundary: 境界診断を記録するか／記録済みとして覚えておくか
// - budgetOverride: 予算の上書き（省略時は config.getToolOutputBatchBudget()）
// - includeTopLevelText: Part.text も切り詰め対象にするか
// - budgetSource: provenance に記録する予算の出どころ（既定 'batch'）
// - logResultSize: サイズ縮小をテレメトリに記録するか
// - isFinished: 途中で処理が不要になった（ターンが終わった等）かを返すコールバック
// 処理の流れ:
// 1. 予算が無効・無限、または合計が予算以下なら、観測だけして元の entries を返す。
// 2. allocateTextBudget で配分し、回復に必要な最小量を割れるスロットがあれば何もしない
//    （そこまで余裕が無い状態は圧縮（compaction）に任せる）。
// 3. 切り詰めが必要なエントリーごとに、全文を persistAndTruncateToolResult でファイルへ退避する。
//    退避ファイル名に使う callId は正規化し、衝突すれば `-1`, `-2` … の接尾辞を付ける。
// 4. replaceTextSlots でプレビューに置き換え、provenance とテレメトリを更新して返す。
export async function finalizeToolResponses(
  config: Config,
  entries: ToolResponseBudgetEntry[],
  promptIds?: ReadonlyMap<string, string>,
  observeBoundary = true,
  associateBoundary = false,
  budgetOverride?: number,
  includeTopLevelText = true,
  budgetSource: ToolOutputBudgetSource = 'batch',
  logResultSize = true,
  isFinished?: () => boolean,
): Promise<ToolResponseBudgetEntry[]> {
  if (isFinished?.()) return entries;
  const shouldAssociateBoundary = observeBoundary && associateBoundary;
  const associatedEntryIndexes = observeBoundary
    ? consumeAssociatedFinalizerEntries(entries)
    : new Set<number>();
  const observationIndexes = (mutatedEntryIndexes: ReadonlySet<number>) =>
    new Set(
      entries.flatMap((_, index) =>
        mutatedEntryIndexes.has(index) || !associatedEntryIndexes.has(index)
          ? [index]
          : [],
      ),
    );
  const observeUnchangedEntries = () => {
    if (!observeBoundary) return;
    const unchanged = new Set<number>();
    const indexes = observationIndexes(unchanged);
    observeFinalizerEntries(
      config,
      'finalizer_input',
      entries,
      unchanged,
      promptIds,
      indexes,
    );
    observeFinalizerEntries(
      config,
      'finalizer_output',
      entries,
      unchanged,
      promptIds,
      indexes,
    );
  };
  const budget =
    budgetOverride ??
    config.getToolOutputBatchBudget?.() ??
    Number.POSITIVE_INFINITY;
  if (
    !Number.isFinite(budget) ||
    budget < 0 ||
    (budget === 0 && budgetOverride === undefined)
  ) {
    observeUnchangedEntries();
    if (shouldAssociateBoundary)
      associateFinalizerEntries(entries, new Set(entries.keys()));
    return entries;
  }

  const slots = collectTextSlots(entries, includeTopLevelText);
  const total = slots.reduce((sum, slot) => sum + slot.text.length, 0);
  if (total <= budget) {
    observeUnchangedEntries();
    if (shouldAssociateBoundary)
      associateFinalizerEntries(entries, new Set(entries.keys()));
    return entries;
  }

  const allocations = allocateTextBudget(
    slots.map((slot) => slot.text.length),
    budget,
  );
  if (
    slots.some(
      (slot, index) =>
        slot.text.length > allocations[index] &&
        // `fitText` spends the allocation on the notice and its separator
        // first, so anything below notice + '\n\n' + one character would
        // persist an artifact and then send a contentless notice.
        // `fitText` は割り当てをまず通知とその区切りに使うので、通知 + '\n\n' + 1 文字を
        // 下回ると、アーティファクトを退避したうえで中身のない通知を送ることになってしまう。
        (budgetOverride !== undefined ||
          slot.recovery?.text ||
          slot.recovery?.persistedOutputFiles?.length) &&
        allocations[index] < minimumRecoveryBudget(slot),
    )
  ) {
    // Compaction owns headroom too small for a meaningful tool result.
    // 意味のあるツール結果を収められないほど小さな余裕分は、圧縮（compaction）の担当とする。
    observeUnchangedEntries();
    if (shouldAssociateBoundary)
      associateFinalizerEntries(entries, new Set(entries.keys()));
    return entries;
  }
  const entriesToPersist = new Set<number>();
  for (let index = 0; index < slots.length; index++) {
    if (slots[index].text.length > allocations[index]) {
      entriesToPersist.add(slots[index].entryIndex);
    }
  }

  const indexes = observationIndexes(entriesToPersist);
  if (observeBoundary)
    observeFinalizerEntries(
      config,
      'finalizer_input',
      entries,
      entriesToPersist,
      promptIds,
      indexes,
    );

  const withPersistence = [...entries];
  const normalizedCallIds = entries.map((entry) =>
    normalizeToolResultCallId(entry.callId),
  );
  const normalizedCallIdCounts = new Map<string, number>();
  for (const callId of normalizedCallIds) {
    if (!callId) continue;
    normalizedCallIdCounts.set(
      callId,
      (normalizedCallIdCounts.get(callId) ?? 0) + 1,
    );
  }
  const reservedCallIds = new Set(
    normalizedCallIds.filter((callId): callId is string => !!callId),
  );
  const usedCallIds = new Set<string>();
  for (const entryIndex of entriesToPersist) {
    const entry = withPersistence[entryIndex];
    // 【補足】すでに退避済み（エントリーまたは Part の回復情報に退避ファイルがある）なら、
    // 再度ファイルに書かずにそのパスを使い回す。
    const previousFiles =
      entry.persistedOutputFiles ??
      entry.responseParts
        .map(getToolOutputRecovery)
        .find((recovery) => recovery?.persistedOutputFiles !== undefined)
        ?.persistedOutputFiles;
    if (previousFiles !== undefined) {
      withPersistence[entryIndex] = {
        ...entry,
        persistedOutputFiles: previousFiles,
      };
      continue;
    }
    const content = slots
      .filter((slot) => slot.entryIndex === entryIndex)
      .map((slot) => slot.text)
      .join('\n\n');
    try {
      const normalizedCallId = normalizedCallIds[entryIndex];
      let persistenceCallId = entry.callId;
      if (normalizedCallId) {
        if (
          normalizedCallIdCounts.get(normalizedCallId) === 1 &&
          !usedCallIds.has(normalizedCallId)
        ) {
          persistenceCallId = normalizedCallId;
        } else {
          let suffix = 1;
          let candidate = `${normalizedCallId}-${suffix}`;
          while (reservedCallIds.has(candidate) || usedCallIds.has(candidate)) {
            suffix++;
            candidate = `${normalizedCallId}-${suffix}`;
          }
          persistenceCallId = candidate;
        }
        usedCallIds.add(persistenceCallId);
      }
      const persisted = await persistAndTruncateToolResult(
        persistenceCallId,
        entry.toolName,
        content,
        config,
        promptIds?.get(entry.callId),
      );
      withPersistence[entryIndex] = {
        ...entry,
        persistedOutputFiles: persisted.outputFile
          ? [persisted.outputFile]
          : [],
      };
    } catch {
      withPersistence[entryIndex] = {
        ...entry,
        persistedOutputFiles: [],
      };
    }
    if (isFinished?.()) return entries;
  }

  const finalized = replaceTextSlots(withPersistence, slots, allocations);
  for (let index = 0; index < finalized.length; index++) {
    if (!entriesToPersist.has(index)) continue;
    const entry = finalized[index];
    for (
      let partIndex = 0;
      partIndex < entry.responseParts.length;
      partIndex++
    ) {
      const part = entry.responseParts[partIndex];
      if (part !== entries[index].responseParts[partIndex])
        updateToolOutputBudget([part], budget, budgetSource);
    }
    if (!logResultSize) continue;
    try {
      // Measurement is part of the observation: an estimator throw must not
      // fail the finalizer it only observes.
      // 計測は観測の一部: 推定関数が例外を投げても、観測しているだけの finalizer を
      // 失敗させてはならない。
      const before = measureToolOutput(entries[index].responseParts, config);
      const after = measureToolOutput(entry.responseParts, config);
      const provenance = entry.responseParts
        .map(getToolOutputProvenance)
        .find(Boolean);
      logToolResultSize(
        config,
        new ToolResultSizeEvent(
          provenance?.toolName ?? entry.toolName,
          provenance?.toolType ??
            (entry.toolName.startsWith('mcp__') ? 'mcp' : 'native'),
          'batch',
          before.chars,
          after.chars,
          before.estimatedTokens,
          after.estimatedTokens,
          true,
          budget,
          budgetSource,
          entry.callId,
          promptIds?.get(entry.callId),
        ),
      );
    } catch {
      /* Telemetry is observational. （テレメトリは観測目的にすぎない。） */
    }
  }
  if (observeBoundary)
    observeFinalizerEntries(
      config,
      'finalizer_output',
      finalized,
      entriesToPersist,
      promptIds,
      indexes,
    );
  if (shouldAssociateBoundary) {
    associateFinalizerEntries(finalized, new Set(finalized.keys()));
  }
  const finalizedTotal = collectTextSlots(
    finalized,
    includeTopLevelText,
  ).reduce((sum, slot) => sum + slot.text.length, 0);
  debugLogger.info(
    `Tool response budget (${budget} chars): reduced ${entriesToPersist.size} result(s) from ${total} to ${finalizedTotal} chars.`,
  );
  return finalized;
}
