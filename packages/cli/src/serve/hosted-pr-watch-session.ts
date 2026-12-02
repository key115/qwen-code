/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 監視対象の GitHub プルリクエスト（PR）で起きた状態遷移（CI 結果・レビューなど）を、
// その PR に紐付けられた（bound）セッションへ「入力＋wake」（source: 'pr_event'）として投入する経路（funnel）。
// 入力 ID（`prw-<64 桁 16 進>:input`）で冪等化し、同じイベントの再配信では二重に入力を作らずリプレイ扱いにする。
// 本文の封筒（envelope）は core の managed-pr-watch-operations.ts の形式でエンコードし、リソースとして先に公開する。
// 主な呼び出し元: hosted-harness-session/interaction-routes.ts（submit_pr_event_input 操作の処理で
// parsePrWatchSubmitInput() による検証と submitPrEventInput() の呼び出し）。
import { createHash } from 'node:crypto';
import type {
  ManagedSessionCommand,
  ManagedSessionInputRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionEvent,
  ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  PR_EVENT_INPUT_SOURCE,
  PR_WATCH_RESOURCE_KINDS,
  encodePrWatchInputEnvelope,
  isPrWatchTransition,
  prWatchInputText,
  type PrWatchInputEnvelope,
  type PrWatchTransition,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-pr-watch-operations.js';

// Slice 1 of PR watch + bound-session proactive delivery: the hosted funnel that
// injects a watched-PR transition into the bound Session as an input + wake
// (source `pr_event`). Unlike the channel funnel it commits no route record and
// plans no delivery — private-only. The target Session is fixed by the control
// plane's binding before this funnel runs; it need not be a channel Session. See
// docs/design/2026-11-17-managed-github-pr-watch-bound-session.md.
//
// 日本語
// PR 監視 + 紐付けセッションへの能動的配信のスライス 1: 監視中の PR の遷移を、紐付けられたセッションへ
// 入力 + wake（発生元 `pr_event`）として注入する hosted の経路。チャネルの経路と異なり、ルートレコードを
// コミットせず配信も計画しない — 非公開（private）専用。対象セッションはこの経路が動く前にコントロールプレーンの
// 紐付けによって決まっており、チャネルセッションである必要はない。
// docs/design/2026-11-17-managed-github-pr-watch-bound-session.md を参照。

/** The narrow Session slice the PR-watch funnel commits through. （PR 監視の経路がコミットに使う、セッションの最小限の一部） */
export interface HostedPrWatchStore {
  readonly authority: {
    readonly committedSequence: number;
    eventsInSequenceRange(
      from: number,
      to: number,
    ): readonly ManagedSessionEvent[];
    submitInput(
      command: ManagedSessionCommand,
      input: ManagedSessionInputRequest,
    ): Promise<unknown>;
  };
  readonly resources: {
    publish(kind: string, bytes: Buffer): Promise<ManagedSessionDurableRef>;
  };
}

// 【補足】PR イベント投入のパラメータ。transition は遷移の種類、headSha は PR の先頭コミット、
// evidence は遷移の根拠（文字列）、text は利用者向けの本文。
export interface PrWatchSubmitParams {
  readonly inputId: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly transition: PrWatchTransition;
  readonly headSha: string;
  readonly evidence: string;
  readonly text: string;
  /** Durable per-PR occurrence number; already folded into the derived inputId. （永続的な PR ごとの発生番号。導出済みの inputId に既に織り込まれている） */
  readonly episode: number;
}

// 【補足】投入結果。replayed=true は既にコミット済みの入力に対する再配信だったことを示す。
export interface PrWatchSubmitResult {
  readonly inputId: string;
  readonly turnId: string;
  readonly replayed: boolean;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The committed `input.accepted` for an id, if this input already landed. （その ID の `input.accepted` が既にコミットされていれば、それを返す（この入力が既に届いていたか）） */
function acceptedPrWatchInput(
  store: HostedPrWatchStore,
  inputId: string,
): ManagedSessionEvent | undefined {
  return store.authority
    .eventsInSequenceRange(1, store.authority.committedSequence)
    .find(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['inputId'] === inputId &&
        event.payload['source'] === PR_EVENT_INPUT_SOURCE,
    );
}

/**
 * Inject one watched-PR transition into the bound Session. Idempotent by the
 * derived input id: a redelivery replays the committed admission, never a second
 * input. The envelope is pinned (published) before the input+wake commit.
 *
 * 日本語
 * 監視中の PR の遷移 1 件を、紐付けられたセッションへ注入する。導出された入力 ID によって冪等:
 * 再配信はコミット済みの受付をリプレイするだけで、2 つ目の入力は決して作らない。封筒は入力+wake の
 * コミットより前に固定（公開）される。
 */
export async function submitPrEventInput(
  store: HostedPrWatchStore,
  key: ManagedSessionKey,
  params: PrWatchSubmitParams,
): Promise<PrWatchSubmitResult> {
  return serial(store, () => inject(store, key, params));
}

/**
 * One write lane per bound Session. The replay guard reads the journal and the
 * commit follows two awaits later, so a concurrent duplicate delivery of one
 * input id would otherwise pass the guard twice, orphan a second envelope pair
 * and report `replayed: false` for an admission that already happened. The
 * sibling channel funnel serializes the same read-then-commit shape.
 *
 * 日本語
 * 紐付けられたセッションごとに 1 本の書き込みレーン。リプレイ防止の確認はジャーナルを読み、コミットはその 2 つ後の
 * await で行われるので、そうしないと同じ入力 ID の重複配信が同時に来たとき両方が確認を通過し、2 組目の封筒を
 * 孤立させ、既に受け付けた入力に対して `replayed: false` を報告してしまう。兄弟であるチャネルの経路も、
 * 同じ「読んでからコミット」の形を直列化している。
 * 【補足】WeakMap のキーにストアを使うので、ストア（セッション）が不要になればレーンも GC で回収される。
 */
const lanes = new WeakMap<HostedPrWatchStore, Promise<unknown>>();

// 【補足】ストアごとの Promise チェーンの末尾に work を繋げて直列実行する。チェーンには成功・失敗を
// どちらも undefined に変換した Promise を入れ、1 件の失敗で後続が止まらないようにする。
function serial<T>(
  store: HostedPrWatchStore,
  work: () => Promise<T>,
): Promise<T> {
  const run = (lanes.get(store) ?? Promise.resolve()).then(work);
  lanes.set(
    store,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

// 【補足】実際の注入処理: 既に受付済みならリプレイとして返し、そうでなければ封筒を組み立てて
// 本文（PR_WATCH_RESOURCE_KINDS.input）と空の入場記録をリソースとして公開し、submitInput() で入力と wake を
// 1 つのコマンドとしてコミットする。commandId に inputId、contentDigest に封筒の SHA-256 を使う。
async function inject(
  store: HostedPrWatchStore,
  key: ManagedSessionKey,
  params: PrWatchSubmitParams,
): Promise<PrWatchSubmitResult> {
  if (acceptedPrWatchInput(store, params.inputId) !== undefined) {
    return {
      inputId: params.inputId,
      turnId: params.inputId,
      replayed: true,
    };
  }
  const envelope: PrWatchInputEnvelope = {
    owner: params.owner,
    repo: params.repo,
    prNumber: params.prNumber,
    transition: params.transition,
    headSha: params.headSha,
    evidence: params.evidence,
    text: prWatchInputText({
      owner: params.owner,
      repo: params.repo,
      prNumber: params.prNumber,
      transition: params.transition,
      headSha: params.headSha,
      evidence: params.evidence,
      text: params.text,
    }),
  };
  const bytes = encodePrWatchInputEnvelope(envelope);
  const input: ManagedSessionInputRequest = {
    inputId: params.inputId,
    turnId: params.inputId,
    source: PR_EVENT_INPUT_SOURCE,
    contentRef: await store.resources.publish(
      PR_WATCH_RESOURCE_KINDS.input,
      bytes,
    ),
    deadline: null,
    admissionRef: await store.resources.publish(
      'managed-admission',
      Buffer.from('{}', 'utf8'),
    ),
    wakeReason: 'input',
  };
  await store.authority.submitInput(
    {
      operation: 'submitPrEventInput',
      commandId: params.inputId,
      sessionKey: key,
      contentDigest: sha256(bytes),
    },
    input,
  );
  return {
    inputId: params.inputId,
    turnId: params.inputId,
    replayed: false,
  };
}

// 【補足】入力 ID の形式: `prw-` + 16 進 64 桁 + `:input`（コントロールプレーン側で導出される）。
const PR_WATCH_INPUT_ID = /^prw-[0-9a-f]{64}:input$/u;

/** The closed shape of a `submit_pr_event_input` operation body. （`submit_pr_event_input` 操作の本文の閉じた形（既知のフィールドだけ）を検証する。不正なら undefined） */
export function parsePrWatchSubmitInput(
  body: Record<string, unknown> | null | undefined,
): PrWatchSubmitParams | undefined {
  if (body === undefined || body === null) return undefined;
  const inputId = body['inputId'];
  const owner = body['owner'];
  const repo = body['repo'];
  const prNumber = body['prNumber'];
  const transition = body['transition'];
  const headSha = body['headSha'];
  const evidence = body['evidence'];
  const text = body['text'];
  const episode = body['episode'];
  if (
    typeof inputId !== 'string' ||
    !PR_WATCH_INPUT_ID.test(inputId) ||
    typeof owner !== 'string' ||
    owner.length === 0 ||
    typeof repo !== 'string' ||
    repo.length === 0 ||
    !Number.isSafeInteger(prNumber) ||
    (prNumber as number) < 1 ||
    !isPrWatchTransition(transition) ||
    typeof headSha !== 'string' ||
    headSha.length === 0 ||
    typeof evidence !== 'string' ||
    typeof text !== 'string' ||
    text.length === 0 ||
    !Number.isSafeInteger(episode) ||
    (episode as number) < 1
  ) {
    return undefined;
  }
  return {
    inputId,
    owner,
    repo,
    prNumber: prNumber as number,
    transition,
    headSha,
    evidence,
    text,
    episode: episode as number,
  };
}
