/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, FunctionCall, Part } from '@google/genai';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getToolCallRepeatKey } from '../tools/tool-call-repeat-key.js';
import { carryIncompleteArgumentsMarker } from './incomplete-tool-call-args.js';

// 【補足】このファイルの役割: モデル（LLM プロバイダー）が返すツール呼び出し ID（functionCall.id）の
// 正規化・重複処理と、「同じ呼び出しの再送（replay）」の検出を担うユーティリティ。
// 背景: プロバイダーによっては ID が 1 応答内でしか一意でなかったり（`{name}_{index}` のように 0 から振り直す）、
// ID 自体を返さなかったりする。履歴内で ID が衝突すると tool_use / tool_result の対応が壊れるため、
// 衝突した ID には `__qwen_dup_N` を付け、ID が無ければ `call_qwen_N` を生成して一意にする。
// 元の ID（プロバイダー ID）は Symbol プロパティと partMetadata に残し、プロバイダーへの再送判定などに使う。
// 主な呼び出し元: llm-chat.ts（ストリーム受信時の normalizeModelToolCallIds / reserveModelToolCallId）、
// agents/runtime/agent-core.ts・packages/cli/src/nonInteractiveCli.ts・
// packages/cli/src/ui/hooks/use-llm-stream.ts・packages/cli/src/acp-integration/session/Session.ts（再送検出）。

// 【補足】衝突した ID に付ける接尾辞（例: `call_1__qwen_dup_2`）と、ID が無いときに生成する ID の接頭辞（例: `call_qwen_1`）。
const DUPLICATE_ID_SUFFIX = '__qwen_dup_';
const GENERATED_ID_PREFIX = 'call_qwen_';
// 【補足】Symbol をキーにしたプロパティは、JSON 化やスプレッド・Object.keys の対象外になる隠しプロパティとして使える。
// 正規化後の FunctionCall に「プロバイダーが付けた元の ID」をこっそり持たせるためのキー。
const PROVIDER_TOOL_CALL_ID = Symbol('providerToolCallId');
// 【補足】永続化される partMetadata 側で元の ID を保持するときのキー名（履歴の保存・再読み込み後も残る）。
export const PROVIDER_TOOL_CALL_ID_METADATA = 'providerToolCallId';
const debugLogger = createDebugLogger('TOOL_CALL_IDS');

// Fingerprints are cached against the stable carrier object — a history or
// stream FunctionCall part, or a ToolCallRequestInfo — so the args of a
// given call (e.g. write_file content) are hashed once, not once per dedup
// pass over it (breaker scan, admission loop, recording).
// フィンガープリント（指紋）は、呼び出しを保持する安定したオブジェクト — 履歴やストリームの
// FunctionCall パート、または ToolCallRequestInfo — をキーにキャッシュする。これにより、ある呼び出しの
// 引数（例: write_file の内容）は、重複排除の各パス（ブレーカーの走査、受け入れループ、記録）ごとではなく
// 一度だけハッシュされる。
const toolCallFingerprintCache = new WeakMap<object, string>();

// 【補足】FunctionCall に Symbol キーの隠しプロパティ（元のプロバイダー ID）を追加した型。
// `[PROVIDER_TOOL_CALL_ID]?: string` は計算されたプロパティ名（computed property）による型定義。
type FunctionCallWithProviderId = FunctionCall & {
  [PROVIDER_TOOL_CALL_ID]?: string;
};

function addId(ids: Set<string>, id: string | undefined): void {
  if (id) {
    ids.add(id);
  }
}

// 【補足】rawId が未使用ならそのまま、使用済みなら `rawId__qwen_dup_2`、`_3` … と空いている番号を探して返す。
function nextAvailableDuplicateId(rawId: string, usedIds: Set<string>): string {
  if (!usedIds.has(rawId)) {
    return rawId;
  }

  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${rawId}${DUPLICATE_ID_SUFFIX}${suffix}`;
    if (!usedIds.has(candidate)) {
      return candidate;
    }
  }
}

// 【補足】ID を返さないプロバイダー向けに、未使用の `call_qwen_1`、`call_qwen_2` … を生成する。
function nextGeneratedId(usedIds: Set<string>): string {
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${GENERATED_ID_PREFIX}${suffix}`;
    if (!usedIds.has(candidate)) {
      return candidate;
    }
  }
}

// 【補足】履歴中で使われているツール呼び出し ID（functionCall / functionResponse の ID と、
// partMetadata に残した元のプロバイダー ID）をすべて集める。結果は normalizeModelToolCallIds() の usedIds になる。
// 呼び出し元: llm-chat.ts。
export function collectToolCallIdsFromHistory(
  history: readonly Content[],
): Set<string> {
  const ids = new Set<string>();
  for (const content of history) {
    for (const part of content.parts ?? []) {
      addId(ids, part.functionCall?.id);
      addId(ids, part.functionResponse?.id);
      const providerId = part.partMetadata?.[PROVIDER_TOOL_CALL_ID_METADATA];
      // Keep the alias available for replay checks after compaction removes
      // the call that originally occupied its raw id.
      // 圧縮（compaction）によって、元の ID を使っていた呼び出しが履歴から消えた後も、
      // 再送チェックのためにこの別名（元のプロバイダー ID）を使用済みとして残しておく。
      if (part.functionCall && typeof providerId === 'string') {
        addId(ids, providerId);
      }
    }
  }
  return ids;
}

/**
 * Identity of a tool call for duplicate provider-id replay detection: the
 * canonical (name, args) key of getToolCallRepeatKey, so "replay" means
 * the exact call the provider already saw answered — not merely a reused
 * id. Providers whose ids are only unique within a single response (e.g.
 * `{name}_{index}` schemes that restart at 0) legitimately reuse ids for
 * different calls; those must not be treated as replays.
 *
 * 日本語
 * プロバイダー ID の重複による再送（replay）を検出するための、ツール呼び出しの同一性:
 * getToolCallRepeatKey が作る正規化された（名前, 引数）のキー。つまり「再送」とは、単に ID が
 * 使い回されたことではなく、プロバイダーがすでに応答を受け取ったのとまったく同じ呼び出しを意味する。
 * ID が 1 つの応答内でしか一意でないプロバイダー（例: 0 から振り直す `{name}_{index}` 方式）は、
 * 異なる呼び出しに正当に ID を使い回すので、それらを再送として扱ってはならない。
 */
export function getToolCallFingerprint(
  name: string | undefined,
  args: unknown,
): string {
  return getToolCallRepeatKey(name ?? '', args ?? {});
}

/**
 * WeakMap-cached variant of {@link getToolCallFingerprint}, keyed by the
 * stable object carrying the call (a `FunctionCall` part or a
 * `ToolCallRequestInfo`). Callers must pass the same `name`/`args` the
 * carrier holds; the cache assumes a carrier's call identity never changes.
 *
 * 日本語
 * {@link getToolCallFingerprint} の WeakMap キャッシュ版。呼び出しを保持する安定したオブジェクト
 * （`FunctionCall` パートや `ToolCallRequestInfo`）をキーにする。呼び出し側は、そのオブジェクトが持つのと
 * 同じ `name` / `args` を渡さなければならない。キャッシュは、保持オブジェクトの呼び出し内容が
 * 決して変わらないことを前提としている。
 */
export function getCachedToolCallFingerprint(
  carrier: object,
  name: string | undefined,
  args: unknown,
): string {
  let fingerprint = toolCallFingerprintCache.get(carrier);
  if (fingerprint === undefined) {
    fingerprint = getToolCallFingerprint(name, args);
    toolCallFingerprintCache.set(carrier, fingerprint);
  }
  return fingerprint;
}

// 【補足】FunctionCall 自身をキャッシュのキーにした getCachedToolCallFingerprint() の簡易版。
export function getFunctionCallFingerprint(functionCall: FunctionCall): string {
  return getCachedToolCallFingerprint(
    functionCall,
    functionCall.name,
    functionCall.args,
  );
}

/**
 * True when an incoming provider tool call replays an already-handled call:
 * the provider id was handled before AND the (name, args) fingerprint
 * matches the call that first executed under that id. An id collision with
 * a different fingerprint is a fresh call and must execute (under the
 * unique suffixed id assigned by {@link normalizeModelToolCallIds}).
 * `fingerprint` is the incoming call's fingerprint, computed once per call
 * object via {@link getCachedToolCallFingerprint}.
 *
 * 日本語
 * 受信したプロバイダーのツール呼び出しが、すでに処理済みの呼び出しの再送であれば true:
 * そのプロバイダー ID が以前に処理されており、かつ（名前, 引数）のフィンガープリントが、
 * その ID で最初に実行された呼び出しと一致する場合。ID は衝突するがフィンガープリントが異なるものは
 * 新しい呼び出しであり、（{@link normalizeModelToolCallIds} が割り当てた一意の接尾辞付き ID で）
 * 実行されなければならない。`fingerprint` は受信した呼び出しのフィンガープリントで、
 * {@link getCachedToolCallFingerprint} により呼び出しオブジェクトごとに一度だけ計算される。
 *
 * 【補足】目的: プロバイダーが前のターンのツール呼び出しを誤って再送してきた場合に、同じツールを
 * 二重実行しないこと。呼び出し元: agents/runtime/agent-core.ts、packages/cli/src/nonInteractiveCli.ts など。
 */
export function isReplayOfHandledToolCall(
  handledToolCallFingerprints: ReadonlyMap<string, string>,
  providerCallId: string,
  fingerprint: string,
): boolean {
  return handledToolCallFingerprints.get(providerCallId) === fingerprint;
}

/**
 * Records a call admitted for execution. First-occurrence semantics: a
 * provider id keeps naming the call that first executed under it, so a
 * later id-colliding call (executed under its suffixed id) does not
 * redefine what counts as a replay of the original.
 *
 * 日本語
 * 実行が認められた呼び出しを記録する。最初の出現が優先される: あるプロバイダー ID は、その ID で
 * 最初に実行された呼び出しを指し続けるので、後から ID が衝突した呼び出し（接尾辞付き ID で実行される）が
 * 「元の呼び出しの再送とみなすもの」を再定義することはない。
 */
export function recordHandledToolCall(
  handledToolCallFingerprints: Map<string, string>,
  providerCallId: string,
  fingerprint: string,
): void {
  if (!handledToolCallFingerprints.has(providerCallId)) {
    handledToolCallFingerprints.set(providerCallId, fingerprint);
  }
}

// 【補足】モデル応答のパーツ列に含まれる functionCall の ID を正規化した新しいパーツ列を返す（入力は変更しない）。
// 引数:
//   usedIds             : 履歴・これまでのチャンクで使用済みの ID（この関数が追記する）
//   rawIdsInCurrentTurn : 現在のターンで既に見た生の ID（同一ターン内の重複検出用。この関数が追記する）
//   reservedIds         : 準備中通知のために事前予約した「生 ID → 正規化 ID」の対応（reserveModelToolCallId 参照）
// 処理:
//   1. functionCall 以外のパーツはそのまま通す
//   2. 同じターン内で同じ生 ID が再登場したら、重複としてそのパーツを捨てる
//   3. 予約済みならその ID、無ければ衝突回避した ID（生 ID が無ければ生成 ID）を割り当てる
//   4. 元の生 ID を Symbol の隠しプロパティに残し、ID を変えた場合は partMetadata にも記録する
// 呼び出し元: llm-chat.ts、ask-user-question-restore.ts、incomplete-tool-call-args.ts。
export function normalizeModelToolCallIds(
  parts: readonly Part[],
  usedIds: Set<string>,
  rawIdsInCurrentTurn: Set<string>,
  reservedIds?: ReadonlyMap<string, string>,
): Part[] {
  const normalized: Part[] = [];

  for (const part of parts) {
    const functionCall = part.functionCall;
    if (!functionCall) {
      normalized.push(part);
      continue;
    }

    const rawId = functionCall.id;
    if (rawId) {
      if (rawIdsInCurrentTurn.has(rawId)) {
        debugLogger.debug(
          `Dropping same-turn duplicate functionCall id=${rawId} name=${functionCall.name}`,
        );
        continue;
      }
      rawIdsInCurrentTurn.add(rawId);
    }

    const id = rawId
      ? (reservedIds?.get(rawId) ?? nextAvailableDuplicateId(rawId, usedIds))
      : nextGeneratedId(usedIds);
    if (rawId && id !== rawId) {
      debugLogger.debug(
        `Suffixing cross-turn duplicate functionCall id=${rawId} normalizedId=${id} name=${functionCall.name}`,
      );
    }
    usedIds.add(id);

    const normalizedFunctionCall: FunctionCallWithProviderId = {
      ...functionCall,
      id,
    };
    // 【補足】Object.defineProperty で enumerable: false（列挙されない）のプロパティとして元 ID を持たせる。
    // スプレッドや JSON 化で外に漏れず、getProviderToolCallId() からだけ読める。
    if (rawId) {
      Object.defineProperty(normalizedFunctionCall, PROVIDER_TOOL_CALL_ID, {
        value: rawId,
        enumerable: false,
      });
    }
    // The spread above copies enumerable own properties only, so the
    // non-enumerable incomplete-arguments marker must be re-attached or the
    // scheduler's data-loss guard never sees it (QwenLM/qwen-code#12970).
    // 上のスプレッドは列挙可能な自身のプロパティしかコピーしないので、列挙されない
    // 「引数が不完全」マーカーを付け直す必要がある。そうしないと、スケジューラーのデータ消失防止ガードが
    // それに気付けない（QwenLM/qwen-code#12970）。
    carryIncompleteArgumentsMarker(functionCall, normalizedFunctionCall);

    normalized.push({
      ...part,
      functionCall: normalizedFunctionCall,
      ...(rawId && rawId !== id
        ? {
            partMetadata: {
              ...part.partMetadata,
              [PROVIDER_TOOL_CALL_ID_METADATA]: rawId,
            },
          }
        : {}),
    });
  }

  return normalized;
}

// 【補足】ツール呼び出しの完全な受信前（準備中通知の段階）に、生 ID に対応する正規化 ID を先に確保する。
// 同じ生 ID に対しては同じ正規化 ID を返し、後で normalizeModelToolCallIds() に reservedIds として渡すことで、
// 準備中通知と実際の呼び出しの ID を一致させる。呼び出し元: llm-chat.ts（tool-call-preparation.ts 参照）。
export function reserveModelToolCallId(
  rawId: string,
  usedIds: Set<string>,
  reservedIds: Map<string, string>,
): string {
  const existing = reservedIds.get(rawId);
  if (existing) return existing;

  const id = nextAvailableDuplicateId(rawId, usedIds);
  reservedIds.set(rawId, id);
  usedIds.add(id);
  return id;
}

// 【補足】normalizeModelToolCallIds() が隠しプロパティに残した、プロバイダーが付けた元の ID を返す
// （正規化前の FunctionCall や ID が無かった場合は undefined）。再送検出のキーとして使われる。
export function getProviderToolCallId(
  functionCall: FunctionCall,
): string | undefined {
  return (functionCall as FunctionCallWithProviderId)[PROVIDER_TOOL_CALL_ID];
}

// 【補足】ID が同じツール呼び出しの 2 件目以降を取り除く（ID の無いものはすべて残す）。
// `<T extends Pick<FunctionCall, 'id'>>` は「id プロパティを持つ任意の型」を受け付ける境界付きジェネリクス
// （Java の `<T extends Foo>` と同様）で、戻り値も同じ型 T の配列になる。
export function dedupeToolCallsById<T extends Pick<FunctionCall, 'id'>>(
  functionCalls: readonly T[],
): T[] {
  const seenIds = new Set<string>();
  const deduped: T[] = [];

  for (const functionCall of functionCalls) {
    const id = functionCall.id;
    if (id) {
      if (seenIds.has(id)) {
        debugLogger.debug(`Dropping duplicate functionCall id=${id}`);
        continue;
      }
      seenIds.add(id);
    }
    deduped.push(functionCall);
  }

  return deduped;
}
