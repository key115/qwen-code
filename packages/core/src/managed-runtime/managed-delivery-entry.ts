/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDurableRef,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';
import {
  MANAGED_TOOL_RESULT_KINDS,
  parseToolResultEnvelope,
  type ToolResultEnvelope,
} from './managed-tool-result.js';

// Phase 3b of #17453 (docs/design/2026-11-19-managed-runtime-owned-observation):
// the ordered delivery stream a worker-owned background capture produces.
// Each entry carries the complete resources it introduces, so an entry and
// the bytes it references are always staged together and deleted together.
// A consumer (the resident Harness applier, or the Broker's staging ledger)
// acknowledges the highest contiguous sequence it made durable; the worker
// drops an entry only after that acknowledgement.
//
// 日本語
// #17453 のフェーズ 3b（docs/design/2026-11-19-managed-runtime-owned-observation）:
// ワーカーが所有するバックグラウンドキャプチャ（background capture）が生成する、順序付きの
// 配信ストリーム（delivery stream）。各エントリは自分が新たに導入するリソースを完全な形で
// 同梱するため、エントリとそれが参照するバイト列は必ず一緒にステージングされ、一緒に削除される。
// 消費者（常駐 Harness の適用処理、または Broker のステージング台帳）は、永続化できた
// 連続シーケンスの最大値を確認応答（acknowledge）し、ワーカーはその確認応答を受けて
// 初めてエントリを破棄する。
//
// 【補足】このファイルの役割: 上記配信エントリの型定義と、外部（HTTP リクエストボディ等）から
// 受け取った unknown 値を厳密に検証して型付きエントリに変換するパーサー parseManagedDeliveryEntry()。
// 主な利用箇所:
// - packages/cli/src/serve/managed-background-delivery.ts（エントリの生成・送信、サイズ上限定数の利用）
// - packages/cli/src/serve/hosted-shell-publisher.ts / hosted-workspace-broker.ts（受信側のパース）

// 【補足】エントリに同梱されるリソース 1 件。ref が永続参照（種類・長さ・ダイジェスト等）、
// bytesBase64 がその中身を base64 で表したもの（JSON で運ぶためバイナリを文字列化している）。
export interface ManagedDeliveryResource {
  readonly ref: ManagedSessionDurableRef;
  readonly bytesBase64: string;
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列。
// output = 出力（マニフェスト改訂）、observation = Monitor の観測、terminal = 実行終了。
type ManagedDeliveryEntryKind = 'output' | 'observation' | 'terminal';

// 【補足】全エントリ共通のフィールド。
// - deliverySeq: ストリーム内の配信順序番号（1 以上）。確認応答はこの値で行う。
// - executionCallId: どのツール実行（バックグラウンド実行）に属するか。
// - bindingGeneration: ワーカーとセッションの結び付き（binding）の世代番号。10 進文字列で保持
//   （最大 19 桁なので number では安全に表せない可能性があるため文字列）【推測】。
// - resources: このエントリが新たに導入するリソース群。
interface ManagedDeliveryEntryBase {
  readonly deliverySeq: number;
  readonly executionCallId: string;
  readonly bindingGeneration: string;
  readonly kind: ManagedDeliveryEntryKind;
  readonly resources: readonly ManagedDeliveryResource[];
}

/** A manifest revision with the segment bytes, pages and manifest it adds. （マニフェストの 1 改訂分。その改訂で追加されるセグメントのバイト列・ページ・マニフェスト本体を伴う） */
export interface ManagedDeliveryOutputEntry extends ManagedDeliveryEntryBase {
  readonly kind: 'output';
  readonly manifestRef: ManagedSessionDurableRef;
  readonly manifestRevision: number;
}

/** One Monitor observation, its sequence fixed when the observation is made. （Monitor の観測 1 件。sequence は観測した時点で確定する） */
// 【補足】lines は観測された出力行（1 行以上）。notification はその観測をモデルへの入力
// （ターン）として通知する場合の情報で、通知しない観測では null。
// `{ ... } | null` のようにインライン型とのユニオンで「無い場合」を表現する。
export interface ManagedDeliveryObservationEntry
  extends ManagedDeliveryEntryBase {
  readonly kind: 'observation';
  readonly sequence: number;
  readonly lines: readonly string[];
  readonly notification: {
    readonly inputId: string;
    readonly turnId: string;
    readonly contentRef: ManagedSessionDurableRef;
    readonly admissionRef: ManagedSessionDurableRef;
  } | null;
}

// 【補足】Monitor 実行が止まった理由: プロセス終了 / 最大イベント数到達 / 無通信タイムアウト。
export type ManagedMonitorStopReason = 'exited' | 'max_events' | 'idle_timeout';

/** The exit proof and the final manifest revision of a background run. （バックグラウンド実行の終了証明と最終マニフェスト改訂） */
// 【補足】evidence はプロセスの終了コード / シグナル（パース時に少なくとも一方が非 null であることを要求）。
// 終了の証拠が無い場合は evidence 自体が null。stopRequested は停止が要求されていたかどうか。
// manifestRef は出力キャプチャのマニフェストが無い場合 null。
export interface ManagedDeliveryTerminalEntry extends ManagedDeliveryEntryBase {
  readonly kind: 'terminal';
  readonly envelope: ToolResultEnvelope;
  readonly evidence: {
    readonly exitCode: number | null;
    readonly exitSignal: string | null;
  } | null;
  readonly stopRequested: boolean;
  readonly executionStatus: 'success' | 'error' | 'cancelled';
  /** Present for monitor_run: the policy reason a proven end settles at. （monitor_run の場合のみ存在: 終了が確定したときに採用されるポリシー上の停止理由） */
  readonly monitorStopReason?: ManagedMonitorStopReason;
  readonly manifestRef: ManagedSessionDurableRef | null;
}

// 【補足】判別可能なユニオン型（discriminated union）。kind フィールドの値で TypeScript が
// 型を絞り込めるため、Java の sealed interface + instanceof に相当する使い方ができる。
export type ManagedDeliveryEntry =
  | ManagedDeliveryOutputEntry
  | ManagedDeliveryObservationEntry
  | ManagedDeliveryTerminalEntry;

/** The largest single delivery request, sized above one 128 KiB flush batch. （1 回の配信リクエストの最大サイズ。128 KiB のフラッシュバッチ 1 つ分より大きく取ってある） */
export const MANAGED_DELIVERY_REQUEST_LIMIT_BYTES = 512 * 1024;

// A delivery entry carries its resources base64-encoded inside a request
// bounded by MANAGED_DELIVERY_REQUEST_LIMIT_BYTES (512 KiB), and an entry
// larger than that can never be pushed at all. Every segment publishes its
// own revision, which re-publishes the stream's open page of up to 256
// segment descriptors (~25 KB), so the largest entry — a segment and a page
// per stream plus one manifest of at most 64 KiB — stays under 510 KB once
// encoded. The 64-page bound then holds 16,384 segments per stream, so idle
// partial flushes spend ordinals instead of exhausting pages.
//
// 日本語
// 配信エントリはリソースを base64 化して、MANAGED_DELIVERY_REQUEST_LIMIT_BYTES（512 KiB）で
// 上限が決まるリクエストに入れて運ぶ。それより大きいエントリは決して送信できない。
// セグメントは 1 つごとに自身の改訂（revision）を publish し、その際にストリームの開いている
// ページ（最大 256 個のセグメント記述子、約 25 KB）も再 publish する。そのため最大のエントリ
// — ストリームごとのセグメント 1 つとページ 1 つ、および最大 64 KiB のマニフェスト 1 つ — は
// エンコード後でも 510 KB 未満に収まる。さらにページ数上限 64 によりストリームあたり 16,384
// セグメントを保持でき、アイドル時の部分フラッシュはページを使い果たすのではなく
// 序数（ordinal）を消費するだけで済む。
//
// 【補足】BACKGROUND_SEGMENT_BYTES はセグメント 1 つの最大バイト数、
// BACKGROUND_SEGMENTS_PER_PAGE は 1 ページに載るセグメント記述子の数。
// packages/cli/src/serve/managed-background-delivery.ts でキャプチャ設定として使われる。
export const BACKGROUND_SEGMENT_BYTES = 128 * 1024;
export const BACKGROUND_SEGMENTS_PER_PAGE = 256;

// 【補足】型ガード（戻り値型 `value is ...`）。true を返した分岐では value が
// Record<string, unknown>（配列でないプレーンなオブジェクト）として扱える。
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】object[key] が空でない文字列で、長さが max 以下であることを要求する。
function requireString(
  object: Record<string, unknown>,
  key: string,
  max = 512,
): string {
  const value = object[key];
  if (typeof value !== 'string' || !value || value.length > max) {
    throw new Error(`Delivery entry ${key} is invalid.`);
  }
  return value;
}

function requirePositiveInteger(
  object: Record<string, unknown>,
  key: string,
): number {
  const value = object[key];
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`Delivery entry ${key} must be a positive integer.`);
  }
  return value as number;
}

// 【補足】リソース 1 件の検証。base64 をデコード→再エンコードして元の文字列と一致するかを
// 確認する（Buffer.from は不正文字を黙って無視するため、正規形かどうかをこの方法で判定）。
// デコード後のバイト長が ref.byteLength と一致することも確認する。
// `{ ...(value['ref'] as object) }` はスプレッド構文による浅いコピー。
function parseResource(value: unknown): ManagedDeliveryResource {
  if (!isRecord(value)) throw new Error('Delivery resource is invalid.');
  const ref = assertManagedSessionDurableRef(
    { ...(value['ref'] as object) },
    'delivery resource',
  );
  const bytesBase64 = value['bytesBase64'];
  if (typeof bytesBase64 !== 'string') {
    throw new Error('Delivery resource bytes are invalid.');
  }
  const bytes = Buffer.from(bytesBase64, 'base64');
  if (bytes.toString('base64') !== bytesBase64) {
    throw new Error('Delivery resource bytes are not canonical base64.');
  }
  if (bytes.byteLength !== ref.byteLength) {
    throw new Error('Delivery resource byte length conflicts.');
  }
  return { ref, bytesBase64 };
}

function parseResources(value: unknown): ManagedDeliveryResource[] {
  if (!Array.isArray(value)) {
    throw new Error('Delivery entry resources must be an array.');
  }
  return value.map(parseResource);
}

// 【補足】共通フィールドの検証。bindingGeneration は先頭 0 なしの 1〜19 桁の 10 進数文字列に限る。
function parseBase(object: Record<string, unknown>): ManagedDeliveryEntryBase {
  const kind = object['kind'];
  if (kind !== 'output' && kind !== 'observation' && kind !== 'terminal') {
    throw new Error('Delivery entry kind is invalid.');
  }
  const bindingGeneration = requireString(object, 'bindingGeneration', 20);
  if (!/^[1-9][0-9]{0,18}$/.test(bindingGeneration)) {
    throw new Error('Delivery entry binding generation is invalid.');
  }
  return {
    deliverySeq: requirePositiveInteger(object, 'deliverySeq'),
    executionCallId: requireString(object, 'executionCallId'),
    bindingGeneration,
    kind,
    resources: parseResources(object['resources']),
  };
}

// 【補足】信頼できない入力（ネットワーク越しに受け取った JSON）を検証し、kind ごとの
// 型付きエントリへ変換する公開パーサー。kind に応じて分岐:
// - output: manifestRef がツール結果マニフェストの種類であること、manifestRevision が正の整数
// - observation: sequence が正の整数、lines が空でない文字列の配列、notification は任意
// - terminal: envelope（ツール結果）、executionStatus、stopRequested、evidence、monitorStopReason、manifestRef
// 不正な値は例外で拒否する。呼び出し元: packages/cli/src/serve/hosted-shell-publisher.ts、
// packages/cli/src/serve/hosted-workspace-broker.ts（`entries.map(parseManagedDeliveryEntry)`）。
export function parseManagedDeliveryEntry(
  value: unknown,
): ManagedDeliveryEntry {
  if (!isRecord(value)) throw new Error('Delivery entry must be an object.');
  const base = parseBase(value);
  if (base.kind === 'output') {
    const manifestRef = assertManagedSessionDurableRef(
      { ...(value['manifestRef'] as object) },
      'delivery manifest',
    );
    if (manifestRef.kind !== MANAGED_TOOL_RESULT_KINDS.manifest) {
      throw new Error('Delivery output manifest kind is invalid.');
    }
    return {
      ...base,
      kind: 'output',
      manifestRef,
      manifestRevision: requirePositiveInteger(value, 'manifestRevision'),
    };
  }
  if (base.kind === 'observation') {
    const sequence = requirePositiveInteger(value, 'sequence');
    if (!Array.isArray(value['lines']) || value['lines'].length === 0) {
      throw new Error('Delivery observation lines are invalid.');
    }
    const lines = value['lines'].map((line) => {
      if (typeof line !== 'string' || !line) {
        throw new Error('Delivery observation line is invalid.');
      }
      return line;
    });
    let notification: ManagedDeliveryObservationEntry['notification'] = null;
    if (value['notification'] !== null && value['notification'] !== undefined) {
      const input = value['notification'];
      if (!isRecord(input)) {
        throw new Error('Delivery observation notification is invalid.');
      }
      notification = {
        inputId: requireString(input, 'inputId'),
        turnId: requireString(input, 'turnId'),
        contentRef: assertManagedSessionDurableRef(
          { ...(input['contentRef'] as object) },
          'notification content',
        ),
        admissionRef: assertManagedSessionDurableRef(
          { ...(input['admissionRef'] as object) },
          'notification admission',
        ),
      };
    }
    return { ...base, kind: 'observation', sequence, lines, notification };
  }
  // 【補足】ここに来るのは kind === 'terminal' の場合のみ。
  const envelope = parseToolResultEnvelope(value['envelope']);
  const executionStatus = value['executionStatus'];
  if (
    executionStatus !== 'success' &&
    executionStatus !== 'error' &&
    executionStatus !== 'cancelled'
  ) {
    throw new Error('Delivery terminal execution status is invalid.');
  }
  if (typeof value['stopRequested'] !== 'boolean') {
    throw new Error('Delivery terminal stop marker is invalid.');
  }
  let evidence: ManagedDeliveryTerminalEntry['evidence'] = null;
  if (value['evidence'] !== null && value['evidence'] !== undefined) {
    const raw = value['evidence'];
    if (!isRecord(raw)) throw new Error('Delivery terminal evidence invalid.');
    const exitCode = raw['exitCode'];
    const exitSignal = raw['exitSignal'];
    if (
      (exitCode !== null && !Number.isInteger(exitCode)) ||
      (exitSignal !== null && typeof exitSignal !== 'string') ||
      (exitCode === null && exitSignal === null)
    ) {
      throw new Error('Delivery terminal evidence is invalid.');
    }
    evidence = {
      exitCode: exitCode as number | null,
      exitSignal: exitSignal as string | null,
    };
  }
  let monitorStopReason: ManagedMonitorStopReason | undefined;
  if (value['monitorStopReason'] !== undefined) {
    const reason = value['monitorStopReason'];
    if (
      reason !== 'exited' &&
      reason !== 'max_events' &&
      reason !== 'idle_timeout'
    ) {
      throw new Error('Delivery terminal monitor stop reason is invalid.');
    }
    monitorStopReason = reason;
  }
  const manifestRef =
    value['manifestRef'] === null || value['manifestRef'] === undefined
      ? null
      : assertManagedSessionDurableRef(
          { ...(value['manifestRef'] as object) },
          'delivery terminal manifest',
        );
  return {
    ...base,
    kind: 'terminal',
    envelope,
    evidence,
    stopRequested: value['stopRequested'],
    executionStatus,
    // 【補足】条件付きスプレッド: monitorStopReason があるときだけプロパティを追加し、
    // 無いときはキー自体を含めない（undefined 値のキーを作らない）。
    ...(monitorStopReason ? { monitorStopReason } : {}),
    manifestRef,
  };
}
