/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型 Harness（qwen serve の管理ランタイム実行プロセス）が
// コントロールプレーン（control plane）へロングポーリング（long-poll）して仕事を受け取るループを実装する。
// - 「claim（請求）」: 解放されたセッションの予約。load ペイロードがあれば自分自身の
//   POST /session/:id/load ルートへ転送し、セッションをこのプロセスに読み込む。
// - 「request」: 保持中のセッション宛ての HTTP 要求。自分自身のリスナーへ中継し、応答を
//   コントロールプレーンの :reply エンドポイントへ返送する（逆方向プロキシのような仕組み）。
// - ポーリングが一定時間止まった（stall）ら、保持セッションの writer リース更新を止めて失効させる。
// 呼び出し元: packages/cli/src/serve/server.ts（startHostedHarnessWorkPoll の起動）、
//             packages/cli/src/serve/hosted-harness-profile.ts（URL 検証のみ）。
import { setTimeout as delay } from 'node:timers/promises';
import { writeStderrLineSafe } from '../utils/stdioHelpers.js';
import {
  HOSTED_HARNESS_BOOT_ID_HEADER,
  HOSTED_HARNESS_PROTOCOL_HEADER,
  HOSTED_HARNESS_PROTOCOL_VERSION,
  HOSTED_HARNESS_WORK_URL_ENV,
  type HostedHarnessContract,
} from './hosted-harness-contract.js';
import { isLoopbackBind } from './loopback-binds.js';

const POLL_PATH = '/internal/managed-harness-work/v1/poll';
const REPLY_PATH = '/internal/managed-harness-work/v1/requests/';
// The control plane holds a poll at most this long.
// コントロールプレーンがポーリング要求を保留する最大時間。
const WAIT_MILLIS = 20_000;
// Well inside the control plane's 30-second push fallback, so polling
// resumes in time once the control plane is reachable again.
//
// 日本語
// コントロールプレーンの 30 秒のプッシュ・フォールバックより十分短い値にしておき、
// コントロールプレーンに再び到達できるようになったら間に合うようにポーリングを再開する（リトライ間隔の上限）。
const RETRY_CAP_MS = 5_000;
// More than twice the long-poll wait: past it, requests for the Sessions this
// process holds can no longer arrive, so their writer leases must lapse.
//
// 日本語
// ロングポーリング待機時間の 2 倍超。これを過ぎると、このプロセスが保持するセッション宛ての要求は
// もう届かないので、それらの writer リース（書き込み権の貸与）を失効させなければならない。
const STALL_MS = 45_000;
// The local request supplies its own credential and framing.
// ローカル要求は自前の認証情報とフレーミング（Content-Length 等）を付けるため、転送元のこれらのヘッダーは捨てる。
const LOCAL_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'transfer-encoding',
]);
// What the control plane's client reads from a reply. fetch has already
// decoded the body, so its content encoding is not forwarded.
//
// 日本語
// コントロールプレーン側のクライアントが応答から読むヘッダー。fetch が本文を既にデコード済みなので、
// Content-Encoding は転送しない。
const REPLY_HEADERS = [
  'content-type',
  HOSTED_HARNESS_BOOT_ID_HEADER.toLowerCase(),
];

// 【補足】ポーリング応答の claim。placementEpoch は配置の世代番号で、同じセッションでも
// 再配置ごとに増える。`${sessionId}:${placementEpoch}` がこのファイルでの claim の一意キーになる。
interface WorkClaim {
  readonly sessionId: string;
  readonly placementEpoch: number;
  /** Null for a Session never created: its create arrives as a request. （一度も作成されていないセッションでは null。その作成はリクエストとして届く） */
  readonly load: Record<string, unknown> | null;
}

interface WorkRequest {
  readonly requestId: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Base64 request body, or null when the exchange has none. （Base64 の要求本文。本文がなければ null） */
  readonly body: string | null;
}

// 【補足】ポーリング 1 回の結果を表す判別可能なユニオン型（discriminated union）。
// 成功 / 403 拒否（refused）/ その他の失敗（failed）のどれかで、呼び出し側は `'refused' in outcome`
// のように in 演算子で分岐して型を絞り込む（Java ならシールドクラス＋instanceof に相当）。
type PollOutcome =
  | {
      readonly claims: readonly WorkClaim[];
      readonly requests: readonly WorkRequest[];
    }
  | { readonly refused: string }
  | { readonly failed: string };

/** The poll carries the Harness token, so plain HTTP is allowed only on loopback. （ポーリングは Harness トークンを運ぶため、平文 HTTP はループバックでのみ許可する） */
// 【補足】環境変数（HOSTED_HARNESS_WORK_URL_ENV）の値をオリジン（スキーム＋ホスト＋ポート）だけの URL として検証する。
// 認証情報・パス・クエリ・フラグメントを含む URL は拒否する（トークン漏洩や誤ったパス結合を防ぐ）。
export function resolveHostedHarnessWorkUrl(raw: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(raw);
  } catch {
    // Reported below.
    // （下の検査でまとめて報告する）
  }
  if (
    !url ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(
      `${HOSTED_HARNESS_WORK_URL_ENV} must be an HTTP(S) origin.`,
    );
  if (url.protocol === 'http:' && !isLoopbackBind(url.hostname))
    throw new Error(
      `${HOSTED_HARNESS_WORK_URL_ENV} must use HTTPS outside the loopback interface.`,
    );
  return url;
}

// 【補足】`value is WorkClaim` はユーザー定義型ガード。true を返すと呼び出し側で value が WorkClaim 型に絞り込まれる。
// 外部（コントロールプレーン）からの JSON を信用せず、実行時に形を検査するために使う。
function isClaim(value: unknown): value is WorkClaim {
  const claim = value as Partial<WorkClaim> | null;
  return (
    typeof claim?.sessionId === 'string' &&
    Number.isSafeInteger(claim.placementEpoch) &&
    (claim.load === null ||
      (typeof claim.load === 'object' && !Array.isArray(claim.load)))
  );
}

// 【補足】path は "/" で始まり "//" で始まらないことを要求する。"//host/..." はプロトコル相対 URL として
// 別ホストへの転送になり得るため（SSRF 対策）。
function isRequest(value: unknown): value is WorkRequest {
  const request = value as Partial<WorkRequest> | null;
  return (
    typeof request?.requestId === 'string' &&
    typeof request.tenantId === 'string' &&
    typeof request.sessionId === 'string' &&
    typeof request.method === 'string' &&
    typeof request.path === 'string' &&
    request.path.startsWith('/') &&
    !request.path.startsWith('//') &&
    typeof request.headers === 'object' &&
    request.headers !== null &&
    !Array.isArray(request.headers) &&
    Object.values(request.headers).every((v) => typeof v === 'string') &&
    (request.body === null || typeof request.body === 'string')
  );
}

// 【補足】fetch の失敗は TypeError('fetch failed') の cause に本当の原因が入るため、cause を優先してメッセージ化する。
function reason(cause: unknown): string {
  const inner = cause instanceof Error ? (cause.cause ?? cause) : cause;
  return inner instanceof Error ? inner.message : String(inner);
}

/**
 * Claims released Sessions over the control plane's work poll and runs each
 * claim's load through this Harness's own load route, as if the control plane
 * had posted it. Requests for the Sessions it holds arrive in the same poll;
 * each runs through this Harness's own listener and its answer is posted back.
 * Returns a function that stops polling.
 *
 * 日本語
 * コントロールプレーンのワークポーリング経由で解放済みセッションを請求（claim）し、各 claim の load を
 * コントロールプレーンが送ってきたかのように、この Harness 自身の load ルートで実行する。保持している
 * セッション宛ての要求も同じポーリングで届き、それぞれこの Harness 自身のリスナーで実行して、その応答を
 * 返送する。ポーリングを停止する関数を返す。
 *
 * 【補足】オプション: stallMs / pauseMs / retryCapMs / refusedMs は主にテストで短縮するための上書き値。
 */
export function startHostedHarnessWorkPoll(options: {
  readonly workUrl: URL;
  /** This Harness's own listener origin. （この Harness 自身のリスナーのオリジン） */
  readonly selfUrl: () => string;
  readonly token: string;
  readonly contract: HostedHarnessContract & { readonly instanceId: string };
  /** Cold-open slots a claim's load could take now; 0 while draining. （claim の load が今使えるコールドオープン枠数。ドレイン中は 0） */
  readonly freeSlots: () => number;
  /** Whether a Session is resident here or opening. （セッションがここに常駐中またはオープン中か） */
  readonly owns: (sessionId: string) => boolean;
  /** Stops a resident Session's writer renewal, so its lease lapses. （常駐セッションの writer 更新を止め、リースを失効させる） */
  readonly stopWriterRenewal: (sessionId: string) => void;
  readonly stallMs?: number;
  readonly pauseMs?: number;
  readonly retryCapMs?: number;
  readonly refusedMs?: number;
}): () => Promise<void> {
  const { contract, token } = options;
  const pauseMs = options.pauseMs ?? 1_000;
  const retryCapMs = options.retryCapMs ?? RETRY_CAP_MS;
  const refusedMs = options.refusedMs ?? 60_000;
  const stallMs = options.stallMs ?? STALL_MS;
  const pollUrl = new URL(POLL_PATH, options.workUrl);
  // 【補足】停止関数が abort() し、待機中の pause・fetch をまとめて中断するための AbortController。
  const stopping = new AbortController();
  // A reply that carries claims lists each live reservation of this process,
  // and one is re-offered until its load acquires the writer or it lapses. A
  // claim is therefore new only when the last such reply did not carry it; a
  // load that failed is left to lapse rather than retried. An empty reply may
  // be a deadline that passed while a reservation was being committed, so it
  // proves nothing about the reservations still live.
  //
  // 日本語
  // claim を含む応答には、このプロセス向けの有効な予約がすべて列挙され、各予約はその load が writer を
  // 獲得するか失効するまで再提示される。したがって claim が「新しい」のは、直前のそのような応答に
  // 含まれていなかった場合だけ。失敗した load は再試行せず失効に任せる。空の応答は予約の確定中に
  // 期限が過ぎただけかもしれないので、まだ有効な予約について何の証拠にもならない。
  // 【補足】offered = 直前に提示された claim キー集合、loading = load 実行中の claim キー集合。
  let offered = new Set<string>();
  const loading = new Set<string>();
  // Sessions this process loaded from a claim or received a request for, so
  // the control plane reaches them only through this poll.
  //
  // 日本語
  // このプロセスが claim から読み込んだ、または要求を受け取ったセッション。コントロールプレーンは
  // これらにこのポーリング経由でしか到達できない。
  const held = new Set<string>();
  // Whether the last reply with claims carried a placement-only one, whose
  // create can arrive only through a poll.
  //
  // 日本語
  // claim を含む直前の応答に、配置のみ（load が null）の claim があったか。その作成要求はポーリング経由でしか届かない。
  let awaitingCreate = false;
  let failure: string | undefined;
  let lastPoll = Date.now();
  let stalled = false;

  // 【補足】停止シグナルで中断可能な待機。中断時の AbortError は握りつぶし、即座に resolve させる。
  const pause = (ms: number): Promise<void> =>
    delay(ms, undefined, { signal: stopping.signal }).catch(() => undefined);

  // 【補足】失敗状態の変化（失敗→回復、別の失敗）時だけ stderr に出し、同じエラーのログ連打を防ぐ。
  const note = (next: string | undefined): void => {
    if (next === failure) return;
    writeStderrLineSafe(
      next === undefined
        ? 'qwen serve: Harness work poll recovered'
        : `qwen serve: Harness work poll failed: ${next}`,
    );
    failure = next;
  };

  // 【補足】claim の load ペイロードを自分自身の /session/:id/load に POST する。
  // 成功したら held に加え、以後そのセッション宛て要求の受け手になる。失敗はログのみ（再試行しない）。
  const load = async (
    claim: WorkClaim,
    payload: Record<string, unknown>,
    key: string,
  ): Promise<void> => {
    loading.add(key);
    try {
      const response = await fetch(
        `${options.selfUrl()}/session/${encodeURIComponent(claim.sessionId)}/load`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            [HOSTED_HARNESS_PROTOCOL_HEADER]: String(
              HOSTED_HARNESS_PROTOCOL_VERSION,
            ),
            [HOSTED_HARNESS_BOOT_ID_HEADER]: contract.bootId,
          },
          body: JSON.stringify(payload),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        code?: unknown;
      };
      if (response.ok) held.add(claim.sessionId);
      else
        writeStderrLineSafe(
          `qwen serve: claimed Session ${claim.sessionId} at placement ${claim.placementEpoch} did not load: ${response.status} ${String(body.code ?? '')}`,
        );
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: claimed Session ${claim.sessionId} at placement ${claim.placementEpoch} did not load: ${reason(cause)}`,
      );
    } finally {
      loading.delete(key);
    }
  };

  // 【補足】コントロールプレーンから届いた要求を自分自身のリスナーへ中継し、応答を返送する。
  // 1. ローカル用ヘッダーを除いて転送ヘッダーを作り、Harness トークンで認証し直す。
  // 2. Base64 本文をデコードして fetch し、ステータス・必要ヘッダー・本文（Base64）を reply にまとめる。
  // 3. REPLY_PATH/<requestId>:reply に POST。204 以外はログに残す。
  const execute = async (request: WorkRequest): Promise<void> => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers))
      if (!LOCAL_HEADERS.has(name.toLowerCase())) headers.set(name, value);
    headers.set('authorization', `Bearer ${token}`);
    let reply: Record<string, unknown>;
    try {
      const response = await fetch(`${options.selfUrl()}${request.path}`, {
        method: request.method,
        headers,
        ...(request.body === null
          ? {}
          : { body: Buffer.from(request.body, 'base64') }),
        signal: stopping.signal,
      });
      const body = Buffer.from(await response.arrayBuffer());
      reply = {
        tenantId: request.tenantId,
        instanceId: contract.instanceId,
        bootId: contract.bootId,
        status: response.status,
        headers: Object.fromEntries(
          REPLY_HEADERS.flatMap((name) => {
            const value = response.headers.get(name);
            return value === null ? [] : [[name, value]];
          }),
        ),
        body: body.length === 0 ? null : body.toString('base64'),
      };
    } catch (cause) {
      // Without a reply the caller times out with an unknown outcome, which
      // is the answer for a call that may have run.
      //
      // 日本語
      // 応答を返さなければ呼び出し元は「結果不明」でタイムアウトする。実行されたかもしれない呼び出しには
      // それが正しい答えである。
      // 【推測】失敗と断定して返すと、呼び出し元が再実行して二重実行を招きうるため。
      writeStderrLineSafe(
        `qwen serve: request ${request.requestId} for Session ${request.sessionId} got no local answer: ${reason(cause)}`,
      );
      return;
    }
    try {
      const response = await fetch(
        new URL(
          `${REPLY_PATH}${encodeURIComponent(request.requestId)}:reply`,
          options.workUrl,
        ),
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(reply),
          signal: stopping.signal,
        },
      );
      await response.arrayBuffer().catch(() => undefined);
      if (response.status !== 204)
        writeStderrLineSafe(
          `qwen serve: reply to request ${request.requestId} was not accepted: ${response.status}`,
        );
    } catch (cause) {
      writeStderrLineSafe(
        `qwen serve: reply to request ${request.requestId} failed: ${reason(cause)}`,
      );
    }
  };

  // The control plane answers a channel client's capability negotiation from
  // this document, so it can build a claim for this Harness before any
  // request could reach it. Polls go without it until it is read.
  //
  // 日本語
  // コントロールプレーンはチャネルクライアントの機能（capability）交渉にこの文書で応答するので、
  // どの要求もこの Harness に届く前に claim を組み立てられる。読み込めるまでは、ポーリングはこれを付けずに送る。
  // 【補足】一度取得できたらキャッシュし、以後は再取得しない。
  let capabilities: unknown;
  const ownCapabilities = async (): Promise<unknown> => {
    if (capabilities !== undefined) return capabilities;
    try {
      const response = await fetch(`${options.selfUrl()}/capabilities`, {
        headers: { authorization: `Bearer ${token}` },
        signal: stopping.signal,
      });
      if (response.ok) capabilities = await response.json();
    } catch {
      // The next poll tries again.
      // （次のポーリングで再試行する）
    }
    return capabilities;
  };

  // 【補足】ロングポーリング 1 回。空き枠数と契約情報（instanceId/bootId/機能ダイジェスト等）を送り、
  // claim と request の一覧を受け取る。タイムアウトは保留時間 + 10 秒。AbortSignal.any で停止とタイムアウトを合成する。
  // 例外は投げず、必ず PollOutcome（成功 / refused / failed）で返す。
  const poll = async (freeSlots: number): Promise<PollOutcome> => {
    try {
      const document = await ownCapabilities();
      const response = await fetch(pollUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          instanceId: contract.instanceId,
          bootId: contract.bootId,
          capabilityDigest: contract.capabilityDigest,
          features: contract.features,
          freeSlots,
          waitMillis: WAIT_MILLIS,
          ...(document === undefined ? {} : { capabilities: document }),
        }),
        signal: AbortSignal.any([
          stopping.signal,
          AbortSignal.timeout(WAIT_MILLIS + 10_000),
        ]),
      });
      const body = (await response.json().catch(() => ({}))) as {
        claims?: unknown;
        requests?: unknown;
        code?: unknown;
      };
      const status = `${response.status} ${String(body.code ?? '')}`.trim();
      if (response.status === 403) return { refused: status };
      if (!response.ok) return { failed: status };
      const requests = body.requests ?? [];
      if (
        !Array.isArray(body.claims) ||
        !body.claims.every(isClaim) ||
        !Array.isArray(requests) ||
        !requests.every(isRequest)
      )
        return { failed: 'invalid reply' };
      return { claims: body.claims, requests };
    } catch (cause) {
      return { failed: reason(cause) };
    }
  };

  // 【補足】メインループ。停止されるまで次を繰り返す:
  // 1. 空き枠が無く、保持セッションも作成待ちも無ければ、ポーリングせず待つ。
  // 2. poll() し、403 なら refusedMs 待機、その他失敗なら指数バックオフ（上限 retryCapMs）で待機。
  // 3. 成功したら stall 計測をリセットし、要求は execute() へ（await しない＝並行実行）。
  // 4. load 付き claim のうち新しいものだけ load() を起動する。
  // 5. 新しい claim が無いのに load 付き claim が再提示され続ける場合は空回りしないよう pause する。
  const run = async (): Promise<void> => {
    let retryMs = pauseMs;
    while (!stopping.signal.aborted) {
      const freeSlots = options.freeSlots();
      // A claim's load takes a cold-open slot, so without one even a
      // re-offered claim could not run; a held Session still needs its
      // requests.
      //
      // 日本語
      // claim の load はコールドオープン枠を 1 つ使うので、枠が無ければ再提示された claim すら実行できない。
      // ただし保持中のセッションには引き続き要求を届ける必要がある。
      if (freeSlots <= 0) {
        for (const id of held) if (!options.owns(id)) held.delete(id);
        if (held.size === 0 && !awaitingCreate) {
          await pause(pauseMs);
          continue;
        }
      }
      const outcome = await poll(freeSlots);
      if (stopping.signal.aborted) return;
      if ('refused' in outcome) {
        // The Harness and the control plane disagree on the contract.
        // （Harness とコントロールプレーンの契約が食い違っている）
        note(outcome.refused);
        await pause(refusedMs);
        continue;
      }
      if ('failed' in outcome) {
        note(outcome.failed);
        await pause(retryMs);
        retryMs = Math.min(retryMs * 2, retryCapMs);
        continue;
      }
      note(undefined);
      lastPoll = Date.now();
      stalled = false;
      retryMs = pauseMs;
      for (const request of outcome.requests) {
        held.add(request.sessionId);
        void execute(request);
      }
      const keys = new Set<string>();
      let fresh = 0;
      for (const claim of outcome.claims) {
        const key = `${claim.sessionId}:${claim.placementEpoch}`;
        keys.add(key);
        if (claim.load === null) continue;
        if (freeSlots <= 0 || offered.has(key) || loading.has(key)) continue;
        fresh += 1;
        void load(claim, claim.load, key);
      }
      if (outcome.claims.length === 0) continue;
      awaitingCreate = outcome.claims.some((claim) => claim.load === null);
      // Re-offers seen without a slot stay unloaded, so they stay new.
      // 枠が無い状態で見た再提示は未ロードのままなので、「新しい」扱いのまま残す（offered を更新しない）。
      if (freeSlots > 0) offered = keys;
      // A pending reservation with a load is answered at once on every poll,
      // so pace the polls instead of spinning on it until its load acquires
      // the writer. A placement-only one does not end a poll by itself.
      //
      // 日本語
      // load 付きの保留予約は毎回のポーリングに即座に返されるので、その load が writer を獲得するまで
      // 空回りしないようポーリング間隔を空ける。配置のみの予約はそれ自体ではポーリングを終わらせない。
      if (fresh === 0 && outcome.claims.some((claim) => claim.load !== null))
        await pause(pauseMs);
    }
  };

  // A 403 backoff counts toward the stall too: a Harness whose polls the
  // control plane refuses receives no requests either.
  //
  // 日本語
  // 403 によるバックオフも停滞（stall）に数える。ポーリングを拒否されている Harness には要求も届かないため。
  // 【補足】最後の成功ポーリングから stallMs 経過したら（次に成功するまでの間で）一度だけ、保持中セッションの
  // writer 更新を止める。判定は min(stallMs, 5 秒) ごとの setInterval で行う。
  // unref() でこのタイマーがプロセス終了を妨げないようにしている。
  const stall = setInterval(
    () => {
      if (stalled || Date.now() - lastPoll < stallMs) return;
      stalled = true;
      const stopped = [...held].filter((id) => options.owns(id));
      held.clear();
      for (const id of stopped) options.stopWriterRenewal(id);
      if (stopped.length > 0)
        writeStderrLineSafe(
          `qwen serve: Harness work poll stalled; stopped writer renewal of ${stopped.length} held Session(s)`,
        );
    },
    Math.min(stallMs, 5_000),
  );
  stall.unref();

  const running = run();
  // 【補足】停止関数: タイマー解除 → 中断 → ループ終了を待つ。実行中の execute/load は待たない。
  return async () => {
    clearInterval(stall);
    stopping.abort();
    await running;
  };
}
