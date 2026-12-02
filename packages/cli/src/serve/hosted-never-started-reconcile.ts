/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション再オープン（リロード）時に、'dispatch_started' のまま取り残された
// シェル系の child_run レコード（バックグラウンドシェル等）を調べ、「一度も開始しなかった」ことが
// ワークスペースブローカーへの問い合わせで確実に証明できたものだけを start_failed（not_started_proven）で確定させる。
// 証明できないもの（曖昧な状態・問い合わせ失敗・ランタイム ID 不明）は一切変更せず、理由を stderr に出すだけ。
// 主な呼び出し元: hosted-harness-session/session-open.ts（セッションオープン時の reconcileNeverStartedChildRuns()）。
import {
  parseChildShellRun,
  type ChildRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import type { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
  type ManagedSessionKey,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import type { HostedChildRunSession } from './hosted-child-run-session.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';

// Issue #13801 (finding A3 of the #13532 acceptance): a `child_run`
// record whose dispatch was claimed can stay `dispatch_started` forever
// — no in-turn arm survives the daemon that claimed it. The physical
// proof of "never started" is definitive: the `:process` ledger row is
// admitted at execute-admission, strictly before the dispatch begins, so
// its durable absence (HTTP 404, and only that) means no dispatch ever
// happened and no process or cgroup unit could exist. Anything else
// (row present, unknown outcome, Broker unreachable) is ambiguous and
// the record must stay as-is. Reload-only; ambiguity is never widened
// into a proven answer.
//
// 日本語
// Issue #13801（#13532 の受け入れ検証における指摘 A3）: 配送が確保（claim）された `child_run` レコードは、
// 永遠に `dispatch_started` のままになり得る — 確保したデーモンより長生きするターン内の処理は無いため。
// 「開始しなかった」ことの物理的な証明は決定的である: `:process` の台帳行は実行の受付時、配送開始より
// 厳密に前に作られるので、それが永続的に存在しないこと（HTTP 404、そしてそれのみ）は、配送が一度も行われず、
// プロセスも cgroup ユニットも存在し得なかったことを意味する。それ以外（行がある、結果不明、ブローカーに
// 到達できない）はすべて曖昧であり、レコードはそのままにしておかなければならない。リロード時のみ実行し、
// 曖昧さを証明済みの答えに広げることは決してしない。

// 【補足】照合結果。scanned は候補数、settled は確定させた shellId、skipped は証明できず残した shellId。
export interface NeverStartedReconcileResult {
  readonly scanned: number;
  readonly settled: readonly string[];
  readonly skipped: readonly string[];
}

// 【補足】判別可能なユニオン型（discriminated union）。proven の真偽で形が変わり、
// false のときだけ cause（証明できなかった理由）を持つ。
type NeverStartedProbeResult =
  | { readonly proven: true }
  | { readonly proven: false; readonly cause: string };

// 【補足】ルート（tool.intent の引数）から得たランタイムセッション ID、または取得失敗の理由。
type RouteResolution =
  | { readonly runtimeSessionId: string }
  | { readonly failure: 'no_identity' | 'route_foreign' };

// The stderr diagnostic carries these fields and nothing more: the
// rejection's message embeds the request URL with its session ids (and a
// mis-typed logger could leak the bearer token), so it is never interpolated.
// Only status/code, stable tokens for known contract errors, or an
// Error/DOMException name describe a rejection.
//
// 日本語
// stderr の診断にはこれらのフィールドだけを載せ、それ以上は載せない: 拒否のメッセージにはリクエスト URL と
// そのセッション ID が埋め込まれており（型を誤ったロガーが bearer トークンを漏らす可能性もある）、
// 決して文字列に埋め込まない。拒否を説明するのは status/code、既知の契約エラーに対する安定したトークン、
// または Error/DOMException の名前だけである。
function rejectionDetail(cause: unknown): string {
  const bag =
    cause !== null && typeof cause === 'object'
      ? (cause as Record<string, unknown>)
      : {};
  const parts: string[] = [];
  if (typeof bag['status'] === 'number') parts.push(`status ${bag['status']}`);
  if (typeof bag['code'] === 'string') parts.push(`code ${bag['code']}`);
  if (parts.length > 0) return parts.join(', ');
  // A fetch timeout's DOMException has Error.prototype, so this arm reports
  // its name; its numeric `code` cannot pass the route-code check above.
  // 【補足】（上の 2 行の訳）fetch タイムアウトの DOMException は Error.prototype を持つので、この分岐が名前を報告する。
  // その数値の `code` は上のルートコードの確認（文字列のみ）を通らない。
  if (cause instanceof Error) {
    if (cause.message === 'Runtime execution identity changed.')
      return 'identity_changed';
    if (cause.message === 'Runtime execution outcome is unknown.')
      return 'outcome_unknown';
    return `error ${cause.name}`;
  }
  return 'no status';
}

// 【補足】ブローカーにバックグラウンドプロセスの状態を問い合わせ、「開始しなかった」証明を試みる。
// 応答が undefined（404: 台帳行が無い）のときだけ証明成功。行がある・例外が出た場合は理由付きで証明失敗。
export async function probeNeverStarted(
  broker: Pick<HostedWorkspaceBroker, 'backgroundProcessStatus'>,
  executionCallId: string,
): Promise<NeverStartedProbeResult> {
  try {
    const answer = await broker.backgroundProcessStatus(executionCallId);
    return answer === undefined
      ? { proven: true }
      : { proven: false, cause: `ambiguous_state (${answer.state})` };
  } catch (cause) {
    return {
      proven: false,
      cause: `probe_rejected (${rejectionDetail(cause)})`,
    };
  }
}

// 【補足】イベントのペイロードが永続参照（ManagedSessionDurableRef）の形をしているかを緩く確認する。
function asDurableRef(value: unknown): ManagedSessionDurableRef | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const ref = value as Record<string, unknown>;
  return typeof ref['resourceId'] === 'string' &&
    typeof ref['kind'] === 'string' &&
    typeof ref['schemaVersion'] === 'number' &&
    typeof ref['byteLength'] === 'number' &&
    typeof ref['digest'] === 'string'
    ? (value as ManagedSessionDurableRef)
    : undefined;
}

// 【補足】tool.intent の引数（'managed-tool-input' リソース）を読み、その実行がどのランタイムセッションの下で
// 確保されたかを取り出す。別のハーネスセッションのものなら route_foreign、ID が無ければ no_identity。
async function runtimeSessionIdOfRoute(
  resources: { read(ref: ManagedSessionDurableRef): Promise<Buffer> },
  routeRef: ManagedSessionDurableRef,
  harnessSessionId: string,
): Promise<RouteResolution> {
  if (routeRef.kind !== 'managed-tool-input') return { failure: 'no_identity' };
  const route = JSON.parse(
    (await resources.read(routeRef)).toString('utf8'),
  ) as { harnessSessionId?: unknown; runtimeSessionId?: unknown };
  if (route.harnessSessionId !== harnessSessionId)
    return {
      failure:
        route.harnessSessionId === undefined ? 'no_identity' : 'route_foreign',
    };
  if (typeof route.runtimeSessionId !== 'string')
    return { failure: 'no_identity' };
  return {
    runtimeSessionId: assertManagedSessionStableId(
      route.runtimeSessionId,
      'recovered Runtime owner',
    ),
  };
}

// 【補足】取り残された child_run を照合する本体。処理の流れ:
// 1. child_run ドメインからシェル種別で、停止要求が無く、dispatch_started のままのレコードを候補にする
// 2. ジャーナルの tool.intent イベントから executionCallId → 引数リソース参照 の対応表を作る
// 3. 各候補のランタイムセッション ID を引数リソースから解決し、ID ごとにグループ化する
// 4. グループごとにブローカーを作り、probeNeverStarted() で証明できたものだけ settleFailed(started: false) する
// 5. 残したもの・確定したものの一覧を stderr に出力し、結果を返す
export async function reconcileNeverStartedChildRuns(input: {
  readonly authority: LocalManagedSessionAuthority;
  readonly resources: {
    read(ref: ManagedSessionDurableRef): Promise<Buffer>;
  };
  readonly childRuns: HostedChildRunSession;
  readonly brokerOptions: HostedWorkspaceBrokerOptions;
}): Promise<NeverStartedReconcileResult> {
  const sessionKey: ManagedSessionKey =
    input.authority.sessionHeader.sessionKey;
  const candidates: ChildRun[] = [];
  for (const entry of input.authority.extensionRecordsInDomain('child_run')) {
    const body = entry.record;
    if (
      body === null ||
      typeof body !== 'object' ||
      (body as Record<string, unknown>)['kind'] !== 'shell'
    )
      continue;
    const record = parseChildShellRun(body);
    if (record.stopRequested) continue;
    if (record.run.execution !== 'dispatch_started') continue;
    candidates.push(record);
  }
  if (candidates.length === 0) {
    return { scanned: 0, settled: [], skipped: [] };
  }
  // Every tool.intent pins the runtime-session identity its execution was
  // claimed under, so a stranded record can rebuild its own Broker probe
  // without trusting an in-memory horror.
  // 【補足】（上の 3 行の訳）すべての tool.intent は、その実行が確保されたときのランタイムセッション ID を固定しているので、
  // 取り残されたレコードはメモリ上の状態を信用せずに自分のブローカー問い合わせを再構築できる。
  const intents = new Map<string, ManagedSessionDurableRef>();
  for (const event of input.authority.eventsInSequenceRange(
    1,
    input.authority.committedSequence,
  )) {
    if (event.kind !== 'tool.intent') continue;
    const executionCallId = event.payload['executionCallId'];
    if (typeof executionCallId !== 'string') continue;
    const argsRef = asDurableRef(event.payload['argsRef']);
    if (argsRef !== undefined) {
      intents.set(executionCallId, argsRef);
    }
  }
  const settled: string[] = [];
  const skipped: string[] = [];
  const skipCauses = new Map<string, string>();
  const skip = (record: ChildRun, cause: string): void => {
    skipped.push(record.shellId);
    skipCauses.set(record.shellId, cause);
  };
  const groups = new Map<string, ChildRun[]>();
  for (const record of candidates) {
    const executionCallId = record.run.executionCallId ?? record.shellId;
    let resolution: RouteResolution;
    try {
      const routeRef = intents.get(executionCallId);
      resolution =
        routeRef === undefined
          ? { failure: 'no_identity' }
          : await runtimeSessionIdOfRoute(
              input.resources,
              routeRef,
              sessionKey.sessionId,
            );
    } catch {
      resolution = { failure: 'no_identity' };
    }
    // 【補足】`'failure' in resolution` は in 演算子による型の絞り込み（ユニオン型のどちらかを判別する）。
    if ('failure' in resolution) {
      skip(record, resolution.failure);
      continue;
    }
    const group = groups.get(resolution.runtimeSessionId);
    if (group === undefined) {
      groups.set(resolution.runtimeSessionId, [record]);
    } else {
      group.push(record);
    }
  }
  for (const [runtimeSessionId, group] of groups) {
    const broker = new HostedWorkspaceBroker(
      input.brokerOptions,
      sessionKey,
      runtimeSessionId,
    );
    // Session liveness never moves this proof either way: the Broker's
    // durable execution lookup (`requireOwnedExecution`) runs by id before
    // any Session-lifecycle requirement, so a missing `:process` row
    // answers 404 even after the original runtime was RELEASED (turn
    // cancellation settles the turn and releases the Session without
    // settling these records), where a mandatory re-acquire would wedge
    // forever on `runtime_session_not_acquirable` instead. No acquire:
    // the proof never needs one.
    // 【補足】（上の 8 行の訳）セッションの生存状態はこの証明をどちらにも動かさない: ブローカーの永続的な実行の検索
    // （`requireOwnedExecution`）は、セッションのライフサイクル要件より前に ID で行われるので、`:process` 行が無ければ、
    // 元のランタイムが RELEASED された後でも 404 を返す（ターンのキャンセルはこれらのレコードを確定させずにターンを確定させ
    // セッションを解放する）。そこで再取得（re-acquire）を必須にすると `runtime_session_not_acquirable` で永遠に詰まってしまう。
    // 取得はしない: 証明には不要だからである。
    for (const record of group) {
      const executionCallId = record.run.executionCallId ?? record.shellId;
      const proof = await probeNeverStarted(broker, executionCallId);
      if (!proof.proven) {
        skip(record, proof.cause);
        continue;
      }
      await input.childRuns.settleFailed(record.shellId, {
        stopReason: 'start_failed',
        started: false,
      });
      settled.push(record.shellId);
    }
  }
  if (skipped.length > 0) {
    writeStderrLineSafe(
      `qwen serve: session ${sessionKey.sessionId}: ${skipped.length} ` +
        `stranded child run(s) stayed unsettled on reload (not proven ` +
        `never-started): ${skipped
          .map((shellId) => `${shellId} (${skipCauses.get(shellId)})`)
          .join(', ')}.`,
    );
  }
  if (settled.length > 0) {
    writeStderrLineSafe(
      `qwen serve: settled ${settled.length} stranded child run(s) as ` +
        `never-started on reload: ${settled.join(', ')}.`,
    );
  }
  return { scanned: candidates.length, settled, skipped };
}
