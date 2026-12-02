/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: GitHub PR の監視（PR watch）で発生した遷移（CI 失敗・マージ競合・HEAD 変更）を、
// 紐づいたセッションへの入力として届けるための「純粋な構築処理」。冪等な入力 ID・バインディング ID の導出、
// 入力封筒（envelope）の符号化/復号と検証、モデル向けプロンプト文字列の生成を行う。
// Java 制御面の PrWatchOperations.java と同じ結果を出す必要がある（PrWatchOperationsParityTest で一致を検証）。
// 主な利用箇所: packages/cli/src/serve/hosted-pr-watch-session.ts、
// packages/cli/src/serve/hosted-harness-session/wake-recovery.ts、lifecycle-routes.ts。
import { createHash } from 'node:crypto';
import { ManagedSessionRecordError } from './managed-session-records.js';

// PR watch + bound-session proactive delivery (slice 1, private-only): the pure
// construction side shared by the control plane and the Harness. A watched PR
// transition derives an idempotent input id and a durable envelope; the funnel
// commits `input.accepted` + `wake.requested` (source `pr_event`) into the bound
// Session via the existing submitInput primitive. No channel_delivery is planned
// from a pr_event input (private-only). See
// docs/design/2026-11-17-managed-github-pr-watch-bound-session.md.
//
// A pr_event input is deliberately NOT in the workspace-lifecycle non-blocking
// source set that lets monitor/automation/channel inputs outlive a close or
// delete: this input's turn is the work a bound PR asked for, so it must block
// the Workspace until the turn settles.
//
// 日本語
// PR 監視 + 紐づけセッションへの能動的配信（スライス 1、非公開のみ）: 制御面（control plane）と Harness が
// 共有する純粋な構築側の処理。監視対象 PR の遷移から、冪等な入力 ID と永続的な封筒を導出する。
// 取り込み処理（funnel）は既存の submitInput プリミティブ経由で、`input.accepted` + `wake.requested`
// （source は `pr_event`）を紐づいたセッションにコミットする。pr_event 入力からは channel_delivery を
// 計画しない（非公開のみ）。docs/design/2026-11-17-managed-github-pr-watch-bound-session.md を参照。
//
// pr_event 入力は、monitor/automation/channel 入力がクローズや削除の後も生き残れるようにする
// 「ワークスペースのライフサイクルを妨げない入力元の集合」には意図的に含めていない。この入力のターンは
// 紐づいた PR が求めた作業そのものなので、ターンが確定するまでワークスペースをブロックしなければならない。

/** The `source` of every PR-watch input, as the wake scheduler admits it. （ウェイクスケジューラが受け付ける、すべての PR 監視入力の `source` 値。） */
export const PR_EVENT_INPUT_SOURCE = 'pr_event';

/** The minimal slice-1 transition set (state_change is deferred). （スライス 1 の最小遷移集合。state_change は後回し。） */
export const PR_WATCH_TRANSITIONS = [
  'ci_failure',
  'merge_conflict',
  'head_change',
] as const;
export type PrWatchTransition = (typeof PR_WATCH_TRANSITIONS)[number];

// 【補足】封筒を保存するリソース種別。
export const PR_WATCH_RESOURCE_KINDS = Object.freeze({
  input: 'managed-input',
} as const);

/** The inbound bounds of the PR-watch input envelope. （PR 監視入力封筒の受け入れ上限: 本文 32,000 文字、封筒 64 KiB、証拠 4,000 文字。） */
export const MANAGED_PR_WATCH_LIMITS = Object.freeze({
  maxTextChars: 32_000,
  maxEnvelopeBytes: 64 * 1024,
  maxEvidenceChars: 4_000,
} as const);

const SEPARATOR = '\u0000';

// 【補足】各要素を NUL 区切りで連結して SHA-256 を取る。要素に NUL が含まれないことを事前に検証するので、
// 区切りの曖昧さ（"a\0b" + "c" と "a" + "b\0c" の衝突）が起きない。
function sha256(parts: ReadonlyArray<string | number>): string {
  return createHash('sha256')
    .update(parts.map(String).join(SEPARATOR), 'utf8')
    .digest('hex');
}

function fail(message: string): never {
  throw new ManagedSessionRecordError(message);
}

function assertNoSeparator(value: string, label: string): string {
  if (value.length === 0 || value.includes(SEPARATOR)) {
    fail(`${label} must be non-empty and hold no NUL.`);
  }
  return value;
}

function positive(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive safe integer.`);
  }
  return value;
}

/**
 * The identity of one watched-PR transition occurrence. The head SHA pins
 * ci_failure and head_change; merge_conflict is edge-triggered and re-arms when
 * the PR becomes mergeable again. `episode` is the adapter's durable per-PR
 * occurrence counter: a legitimate recurrence (dirty→clean→dirty on the same
 * head, or head A→B→A) is a NEW episode and must derive a new input id, while a
 * redelivery of the SAME occurrence reuses the episode and derives the same id.
 * Without the episode the control plane would dedupe a legitimate recurrence
 * into the first admission.
 *
 * 日本語
 * 監視対象 PR の遷移 1 回分の識別情報。HEAD の SHA が ci_failure と head_change を固定する。merge_conflict は
 * エッジトリガーで、PR が再びマージ可能になると再装填（re-arm）される。`episode` はアダプターが PR ごとに永続的に
 * 持つ発生カウンタ: 正当な再発（同じ HEAD での dirty→clean→dirty や、HEAD の A→B→A）は新しいエピソードであり
 * 新しい入力 ID を導出しなければならない。一方、同じ発生の再配信は同じエピソードを使い、同じ ID を導出する。
 * エピソードがなければ、制御面は正当な再発を最初の受け入れと重複扱い（dedupe）してしまう。
 */
export interface PrWatchEventIdentity {
  readonly tenantId: string;
  readonly channelInstanceId: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly transition: PrWatchTransition;
  readonly headSha: string;
  readonly episode: number;
}

// 【補足】入力 ID は 'prw-<sha256>:input'。同じ識別情報からは常に同じ ID になり、再配信の重複排除に使われる。
export function prWatchInputId(identity: PrWatchEventIdentity): string {
  return `prw-${sha256([
    assertNoSeparator(identity.tenantId, 'tenantId'),
    assertNoSeparator(identity.channelInstanceId, 'channelInstanceId'),
    assertNoSeparator(identity.owner, 'owner'),
    assertNoSeparator(identity.repo, 'repo'),
    positive(identity.prNumber, 'prNumber'),
    assertNoSeparator(identity.transition, 'transition'),
    assertNoSeparator(identity.headSha, 'headSha'),
    positive(identity.episode, 'episode'),
  ])}:input`;
}

/** The stable identity of a PR-watch binding (one per PR per channel). （PR 監視バインディングの安定した ID。チャネルごと・PR ごとに 1 つ。） */
export function prWatchBindingId(params: {
  readonly tenantId: string;
  readonly channelInstanceId: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
}): string {
  return `prb-${sha256([
    assertNoSeparator(params.tenantId, 'tenantId'),
    assertNoSeparator(params.channelInstanceId, 'channelInstanceId'),
    assertNoSeparator(params.owner, 'owner'),
    assertNoSeparator(params.repo, 'repo'),
    positive(params.prNumber, 'prNumber'),
  ])}`;
}

// 【補足】型ガード（`value is PrWatchTransition`）。true を返すと呼び出し側で value の型が絞り込まれる。
export function isPrWatchTransition(
  value: unknown,
): value is PrWatchTransition {
  return (
    typeof value === 'string' &&
    (PR_WATCH_TRANSITIONS as readonly string[]).includes(value)
  );
}

/** The durable envelope pinned before the input+wake commit. （入力 + ウェイクのコミット前に固定される永続封筒。） */
export interface PrWatchInputEnvelope {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly transition: PrWatchTransition;
  readonly headSha: string;
  /** Untrusted provider evidence (check names / mergeable_state), presentation only. （信頼できないプロバイダー由来の証拠（チェック名や mergeable_state）。表示専用。） */
  readonly evidence: string;
  readonly text: string;
}

// 【補足】封筒の各フィールドを検証し、凍結したオブジェクトを返す。encode/decode の両方で使う。
// 戻り値はキー順が固定されるので、encode 結果のバイト列が決定的になる。
function decodeEnvelopeValue(value: unknown): PrWatchInputEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('PR-watch input envelope must be a JSON object.');
  }
  const record = value as Record<string, unknown>;
  const transition = record['transition'];
  if (!isPrWatchTransition(transition)) {
    fail('PR-watch input envelope transition is not a known transition.');
  }
  const text = record['text'];
  if (typeof text !== 'string' || text.length === 0) {
    fail('PR-watch input envelope text must be a non-empty string.');
  }
  if (text.length > MANAGED_PR_WATCH_LIMITS.maxTextChars) {
    fail('PR-watch input envelope text exceeds the character bound.');
  }
  const evidence = record['evidence'];
  if (
    typeof evidence !== 'string' ||
    evidence.length > MANAGED_PR_WATCH_LIMITS.maxEvidenceChars
  ) {
    fail('PR-watch input envelope evidence exceeds the character bound.');
  }
  const owner = record['owner'];
  const repo = record['repo'];
  const headSha = record['headSha'];
  if (
    typeof owner !== 'string' ||
    typeof repo !== 'string' ||
    typeof headSha !== 'string' ||
    owner.length === 0 ||
    repo.length === 0 ||
    headSha.length === 0
  ) {
    fail(
      'PR-watch input envelope owner/repo/headSha must be non-empty strings.',
    );
  }
  const prNumber = record['prNumber'];
  if (typeof prNumber !== 'number') {
    fail('PR-watch input envelope prNumber must be a number.');
  }
  return Object.freeze({
    owner,
    repo,
    prNumber: positive(prNumber, 'prNumber'),
    transition,
    headSha,
    evidence,
    text,
  });
}

// 【補足】検証 → JSON 化 → 64 KiB 上限チェック。
export function encodePrWatchInputEnvelope(
  envelope: PrWatchInputEnvelope,
): Buffer {
  const bytes = Buffer.from(
    JSON.stringify(decodeEnvelopeValue(envelope)),
    'utf8',
  );
  if (bytes.byteLength > MANAGED_PR_WATCH_LIMITS.maxEnvelopeBytes) {
    fail(
      `PR-watch input envelope exceeds ${MANAGED_PR_WATCH_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`,
    );
  }
  return bytes;
}

// 【補足】保存済みバイト列を JSON として解析し検証する。
export function decodePrWatchInputEnvelope(
  bytes: Buffer,
): PrWatchInputEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('PR-watch input envelope is not valid JSON.');
  }
  return decodeEnvelopeValue(parsed);
}

// 【補足】XML 風タグに埋め込む値をエスケープし、外部由来の文字列でタグ構造を偽装されるのを防ぐ（プロンプトインジェクション対策）。
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The model-facing prompt of one PR-watch input. The evidence is untrusted
 * presentation; the binding decided the target Session already. Private-only:
 * this injects into the bound Session, it is never posted to the PR.
 *
 * 日本語
 * PR 監視入力 1 件のモデル向けプロンプト。証拠は信頼できない表示用情報であり、対象セッションは
 * バインディングが既に決めている。非公開のみ: 紐づいたセッションに注入されるだけで、PR へ投稿されることはない。
 *
 * 【補足】出力例:
 *   <pr-watch-event>
 *   <pr>owner/repo#12</pr>
 *   <transition>ci_failure</transition>
 *   <head-sha>abc…</head-sha>
 *   <evidence untrusted="true">…</evidence>   （証拠が空なら省略）
 *   </pr-watch-event>
 *   （続けて本文 text）
 */
export function prWatchInputText(envelope: PrWatchInputEnvelope): string {
  const lines = [
    '<pr-watch-event>',
    `<pr>${escapeXml(`${envelope.owner}/${envelope.repo}#${envelope.prNumber}`)}</pr>`,
    `<transition>${escapeXml(envelope.transition)}</transition>`,
    `<head-sha>${escapeXml(envelope.headSha)}</head-sha>`,
  ];
  if (envelope.evidence.length > 0) {
    lines.push(
      `<evidence untrusted="true">${escapeXml(envelope.evidence)}</evidence>`,
    );
  }
  lines.push('</pr-watch-event>', envelope.text);
  return lines.join('\n');
}
