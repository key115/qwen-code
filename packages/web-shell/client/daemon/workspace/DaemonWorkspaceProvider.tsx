/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 つの daemon（qwen serve）への接続単位「ワークスペース」の状態を
// React コンテキストで配下に提供するプロバイダー。
// - DaemonClient（@qwen-code/sdk/daemon）の生成と破棄、接続可否監視（../availability.ts）
// - 接続時の capabilities（daemon が提供する機能一覧・作業ディレクトリ等）の取得・再取得
// - ホワイトラベル用ブランド情報（GET /brand）の取得と 1 回だけの再試行
// - ワークスペース単位の操作群（./actions.ts の createDaemonWorkspaceActions）の提供
// main.tsx / index.tsx でアプリのルート付近にマウントされ、配下の useDaemonWorkspace() /
// workspace/hooks/*.ts（useDaemonMcp, useDaemonAuth 等）から参照される。
// セッション単位の状態は別の DaemonSessionProvider（../session/）が担当する。
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ComposerWorkspaceProvider } from '../../hooks/useComposerWorkspace.js';
import type { DaemonBrand, DaemonCapabilities } from '@qwen-code/sdk/daemon';
import { DaemonClient, DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  DaemonAvailability,
  createDaemonClient,
  registerDaemonAvailability,
} from '../availability.js';
import { DaemonAvailabilityContext } from '../availability-context.js';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store.js';
import { createDaemonWorkspaceActions } from './actions.js';
import { setBoundedMapEntry } from '../../utils/bounded-map.js';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context.js';
import type {
  DaemonWorkspaceContextValue,
  DaemonWorkspaceProviderProps,
  DaemonWorkspaceActions,
  DaemonWorkspaceStatus,
} from './types.js';

// 【補足】コンテキスト本体は utils/workspace-context.ts の WorkspaceRuntimeContext を共有している。
// components/messages/ToolFilePreviewButton.tsx などは daemon モジュールを import せずに
// useOptionalWorkspaceRuntime() で同じコンテキストを読める（依存の分離が目的【推測】）。
const DaemonWorkspaceContext = WorkspaceRuntimeContext;

// Module-copy marker for diagnosing "must be used within" failures. When the
// page ends up with two copies of this module (a Vite dev module-graph hiccup,
// a host bundling both web-shell entries), each copy has its own
// DaemonWorkspaceContext, so a consumer resolved to one copy reads no provider
// even though a provider from the other copy is mounted. The registry records
// which module copies rendered a provider — and whether they produced a
// context value — so the strict hook's error can say which case it hit. The
// id carries the module URL so the message points at the offending chunk; the
// esbuild iife build for export documents lowers import.meta to {}, hence the
// guarded fallback. Diagnostic only — the context itself is never shared.
//
// 日本語
// 「must be used within」エラーを診断するためのモジュールコピー識別子。ページ内にこのモジュールの
// コピーが 2 つできると（Vite 開発時のモジュールグラフの不具合や、ホストが web-shell の 2 つの
// エントリを両方バンドルした場合）、各コピーが独自の DaemonWorkspaceContext を持つ。そのため
// 一方のコピーに解決された利用側は、もう一方のコピーのプロバイダーがマウントされていても
// プロバイダーが無いと判断してしまう。レジストリは、どのモジュールコピーがプロバイダーを描画したか
// （とコンテキスト値を生成したかどうか）を記録し、厳格版フックのエラーがどのケースに該当したかを
// 示せるようにする。ID にはモジュール URL を含め、メッセージが問題のチャンクを指すようにしている。
// エクスポート文書向けの esbuild iife ビルドは import.meta を {} に変換するので、ガード付きの
// フォールバックを用意している。診断専用であり、コンテキスト自体が共有されることはない。
const moduleUrl =
  typeof import.meta.url === 'string' && import.meta.url
    ? import.meta.url
    : 'web-shell/DaemonWorkspaceProvider';
const moduleInstanceId = `${moduleUrl}#${Math.random().toString(36).slice(2, 8)}`;

type ProviderCopyState =
  // Rendered, but never produced a context value (e.g. autoConnect={false}).
  // 描画されたが、コンテキスト値を一度も生成していない（例: autoConnect={false}）。
  | 'rendered'
  // Produced a context value at least once. Terminal state for the copy: a
  // discarded or unmounted render keeps it, and the guard's wording hedges.
  // 少なくとも 1 回コンテキスト値を生成した。このコピーの終端状態であり、破棄された描画や
  // アンマウントされた後もこの状態のまま。そのためエラー文言は断定を避けた表現にしている。
  | 'provided';

const PROVIDER_REGISTRY_KEY = '__qwenWebShellDaemonWorkspaceProviderCopies';
// Hot re-evaluation mints a fresh id per save; cap so a long dev session
// cannot grow the breadcrumb (or the error message) without bound.
// ホットリロードによる再評価は保存のたびに新しい ID を発行するので、長い開発セッションで
// 記録（やエラーメッセージ）が際限なく伸びないよう上限を設ける。
const MAX_TRACKED_PROVIDER_COPIES = 8;

// 【補足】レジストリは globalThis に置く。モジュールのコピーが複数あってもグローバルは 1 つなので、
// コピー間で記録を共有できる。`??=` は「左辺が null/undefined のときだけ代入して、その値を返す」演算子。
function providerCopyRegistry(): Map<string, ProviderCopyState> {
  const scope = globalThis as typeof globalThis & {
    [PROVIDER_REGISTRY_KEY]?: Map<string, ProviderCopyState>;
  };
  return (scope[PROVIDER_REGISTRY_KEY] ??= new Map());
}

function recordProviderCopy(id: string, provided: boolean): void {
  const registry = providerCopyRegistry();
  const next: ProviderCopyState =
    provided || registry.get(id) === 'provided' ? 'provided' : 'rendered';
  // Re-recording moves the entry to the newest position, so the cap evicts
  // stale copies (e.g. from hot re-evaluations whose provider is gone),
  // never a live one — a live provider re-records on every render.
  // 再記録するとエントリが最新位置へ移動するので、上限による追い出しは古いコピー
  // （例: プロバイダーがもう存在しないホットリロード前のもの）にだけ起き、生きているものは
  // 追い出されない — 生きているプロバイダーは描画のたびに再記録するため。
  setBoundedMapEntry(registry, id, next, MAX_TRACKED_PROVIDER_COPIES);
}

/**
 * Delay before the one bounded retry after a retryable brand-fetch failure.
 * Exported so the provider's own tests can drive it on fake timers instead
 * of sleeping through it.
 *
 * 日本語
 * 再試行可能なブランド取得失敗の後、1 回だけ行う再試行までの待ち時間。プロバイダー自身の
 * テストが実際に待たずに偽タイマー（fake timers）で進められるようエクスポートしている。
 */
export const BRAND_RETRY_DELAY_MS = 2_000;

export type {
  DaemonWorkspaceActions,
  DaemonWorkspaceContextValue,
  DaemonWorkspaceProviderProps,
} from './types.js';

// 【補足】プロバイダー本体（関数コンポーネント）。props:
// - baseUrl / token: daemon の URL と認証トークン
// - workspaceCwd: 作業ディレクトリ（capabilities で daemon が返した値が優先される）
// - autoConnect: false ならクライアントを作らず接続しない
// - sessionAdapter: 埋め込みホストが独自のクライアント生成を差し込むためのアダプター。
//   指定時は availability 監視を行わない
// - transport: DaemonClient に渡す差し替え可能な通信層（既定は REST + SSE）
export function DaemonWorkspaceProvider({
  baseUrl,
  token,
  workspaceCwd,
  autoConnect = true,
  sessionAdapter,
  transport,
  children,
}: DaemonWorkspaceProviderProps) {
  // Render-phase so the breadcrumb exists before any child can throw, and
  // recorded even when no client is built (autoConnect={false}).
  // 描画フェーズで記録するので、子が例外を投げる前に記録が存在し、クライアントを作らない場合
  // （autoConnect={false}）でも記録される。
  recordProviderCopy(moduleInstanceId, false);
  // 【補足】sessionAdapter はオブジェクトの参照が毎回変わり得るので、useMemo の依存には
  // 「有無（hasSessionAdapter）」だけを入れ、実体は ref から読む。
  // availability（接続可否の監視）とクライアントは、URL・トークン・通信層が変わったときだけ作り直す。
  const hasSessionAdapter = sessionAdapter !== undefined;
  const sessionAdapterRef = useRef(sessionAdapter);
  sessionAdapterRef.current = sessionAdapter;
  const availability = useMemo(
    () =>
      autoConnect && !hasSessionAdapter
        ? new DaemonAvailability(baseUrl, token, transport?.restFetch)
        : undefined,
    [baseUrl, token, transport, autoConnect, hasSessionAdapter],
  );
  const client = useMemo(() => {
    if (!autoConnect) return undefined;
    const options = { baseUrl, token, transport };
    if (hasSessionAdapter && sessionAdapterRef.current) {
      return sessionAdapterRef.current.createClient(options, DaemonClient);
    }
    return availability ? createDaemonClient(options, availability) : undefined;
  }, [autoConnect, baseUrl, token, transport, availability, hasSessionAdapter]);
  // 【補足】pendingDisposeRef: 破棄を予約中のクライアント（StrictMode 対策、下の effect 参照）。
  // capabilities*Ref: capabilities 取得の Promise キャッシュと、古い応答を捨てるための世代番号。
  // resolvedCwdRef: actions から参照する、現時点で確定している作業ディレクトリ。
  const pendingDisposeRef = useRef(new Set<DaemonClient>());
  const clientRef = useRef<DaemonClient | undefined>(client);
  clientRef.current = client;
  const capabilitiesClientRef = useRef<DaemonClient | undefined>(undefined);
  const capabilitiesPromiseRef = useRef<
    Promise<DaemonCapabilities> | undefined
  >(undefined);
  const capabilitiesGenerationRef = useRef(0);
  const resolvedCwdRef = useRef<string | undefined>(workspaceCwd);

  const [capabilities, setCapabilities] = useState<
    DaemonCapabilities | undefined
  >(undefined);
  const [brand, setBrand] = useState<DaemonBrand | undefined>(undefined);
  const [brandSettled, setBrandSettled] = useState(false);
  const [status, setStatus] = useState<DaemonWorkspaceStatus>(
    autoConnect ? 'connecting' : 'idle',
  );
  const statusRef = useRef(status);
  statusRef.current = status;
  const [error, setError] = useState<Error | undefined>(undefined);

  // Reset the brand in the RENDER that observes a new client, not in the
  // passive effect: children's effects run before this provider's, so an
  // effect-first reset publishes one committed frame carrying the previous
  // client's white-label on the new connection. `fetchBrand`'s own reset
  // still covers the refresh path, where the client does not change.
  // ブランドのリセットは受動的な effect ではなく、新しいクライアントを観測した「描画」の中で行う。
  // 子の effect はこのプロバイダーの effect より先に走るので、effect でリセットすると、新しい接続に
  // 前のクライアントのホワイトラベルが乗ったフレームが 1 つ確定（commit）されてしまう。
  // クライアントが変わらない再取得の経路は、`fetchBrand` 自身のリセットがカバーする。
  // 【補足】描画中に setState するのは React が公式に認める「前回の props からの状態調整」パターン。
  const [brandClient, setBrandClient] = useState<DaemonClient | undefined>(
    client,
  );
  if (brandClient !== client) {
    setBrandClient(client);
    setBrand(undefined);
    setBrandSettled(false);
  }
  // 【補足】capabilities を取得する（初回の Promise をキャッシュして共有する）。
  // クライアントが変わったらキャッシュを捨てて世代を進める。失敗した Promise はキャッシュから外し、
  // 次回呼び出しで再取得できるようにする。
  const getCapabilities = useCallback(() => {
    if (!client) {
      return Promise.reject(new Error('Daemon workspace client unavailable'));
    }
    if (capabilitiesClientRef.current !== client) {
      capabilitiesClientRef.current = client;
      capabilitiesPromiseRef.current = undefined;
      capabilitiesGenerationRef.current++;
    }
    if (!capabilitiesPromiseRef.current) {
      const promise = client.capabilities().catch((error: unknown) => {
        if (capabilitiesPromiseRef.current === promise) {
          capabilitiesPromiseRef.current = undefined;
        }
        throw error;
      });
      capabilitiesPromiseRef.current = promise;
    }
    return capabilitiesPromiseRef.current;
  }, [client]);

  // Force a fresh capabilities fetch and update state. `getCapabilities`
  // memoizes its first in-flight promise and only feeds `setCapabilities`
  // from the mount effect, so callers that mutate capabilities at runtime
  // (e.g. registering a workspace) would otherwise see no change until a
  // full reload. This bypasses the cache, replaces the cached promise so
  // later `getCapabilities` callers see the new value too, and pushes the
  // result into state.
  //
  // 日本語
  // capabilities を強制的に取り直して state を更新する。`getCapabilities` は最初の実行中 Promise を
  // メモ化し、`setCapabilities` へはマウント時の effect からしか値を流さないので、実行時に
  // capabilities を変える呼び出し側（例: ワークスペースの登録）は、全体を再読み込みするまで変化を
  // 見られない。これはキャッシュを迂回し、キャッシュ済みの Promise を置き換えて後続の
  // `getCapabilities` 呼び出しにも新しい値が見えるようにし、結果を state に反映する。
  // 【補足】世代番号（generation）で「後から始まった更新」を優先する。追い越された呼び出しは、
  // 自分の HTTP 応答ではなく後続（successor）の Promise の結果を返す。
  const refreshCapabilities = useCallback(() => {
    if (!client) {
      return Promise.reject(new Error('Daemon workspace client unavailable'));
    }
    if (capabilitiesClientRef.current !== client) {
      capabilitiesClientRef.current = client;
      capabilitiesGenerationRef.current++;
    }
    const generation = ++capabilitiesGenerationRef.current;
    // Superseded callers must observe the accepted successor, not the stale
    // payload they happened to receive from their own HTTP request.
    // 追い越された呼び出し側は、自分の HTTP リクエストでたまたま受け取った古い内容ではなく、
    // 採用された後続の結果を見なければならない。
    const followAcceptedSuccessor = (): Promise<DaemonCapabilities> => {
      const successor = capabilitiesPromiseRef.current;
      if (
        capabilitiesClientRef.current === client &&
        successor &&
        capabilitiesGenerationRef.current !== generation
      ) {
        return successor;
      }
      return Promise.reject(
        new Error('Capabilities refresh was superseded by a client change'),
      );
    };
    const acceptedPromise = client.capabilities().then(
      (caps) => {
        if (
          capabilitiesClientRef.current !== client ||
          capabilitiesGenerationRef.current !== generation
        ) {
          return followAcceptedSuccessor();
        }
        setCapabilities(caps);
        setStatus('connected');
        setError(undefined);
        return caps;
      },
      (error: unknown) => {
        if (
          capabilitiesClientRef.current !== client ||
          capabilitiesGenerationRef.current !== generation
        ) {
          return followAcceptedSuccessor();
        }
        setError(error instanceof Error ? error : new Error(String(error)));
        setStatus('error');
        throw error;
      },
    );
    capabilitiesPromiseRef.current = acceptedPromise;
    return acceptedPromise;
  }, [client]);

  // 【補足】クライアントが変わるたびに接続処理を開始する effect。
  // 1. 状態を 'connecting' に戻す。2. capabilities を取得し、まだ最新の要求であれば
  // 'connected'、失敗なら 'error' にする。3. クリーンアップでクライアントを（遅延して）破棄する。
  useEffect(() => {
    if (!client) return undefined;
    setStatus('connecting');
    setError(undefined);
    setCapabilities(undefined);

    // Cancel any pending deferred disposal from a previous cleanup (handles
    // React StrictMode double-invocation: the first cleanup schedules a
    // disposal microtask, but the synchronous second mount cancels it).
    // 以前のクリーンアップで予約された遅延破棄があれば取り消す（React StrictMode の二重実行対策:
    // 1 回目のクリーンアップが破棄用マイクロタスクを予約するが、同期的な 2 回目のマウントが
    // それを取り消す）。
    const pending = pendingDisposeRef.current;
    pending.delete(client);

    let disposed = false;
    const initialPromise = getCapabilities();
    const initialGeneration = capabilitiesGenerationRef.current;
    void initialPromise
      .then((caps) => {
        // A user-triggered refresh may supersede the mount request before it
        // resolves; only the still-current promise may initialize state.
        // ユーザー操作による再取得が、マウント時の要求の完了前にそれを追い越すことがある。
        // state を初期化してよいのは、まだ最新である Promise だけ。
        if (
          !disposed &&
          capabilitiesClientRef.current === client &&
          capabilitiesPromiseRef.current === initialPromise
        ) {
          setCapabilities(caps);
          setStatus('connected');
        }
      })
      .catch((err: unknown) => {
        // Rejection clears the promise cache before this handler runs.
        // reject された時点で、このハンドラが走る前に Promise キャッシュはクリア済み。
        // （そのため Promise の同一性ではなく世代番号で最新かどうかを判定する）
        if (
          !disposed &&
          capabilitiesClientRef.current === client &&
          capabilitiesGenerationRef.current === initialGeneration
        ) {
          setError(err instanceof Error ? err : new Error(String(err)));
          setStatus('error');
        }
      });

    return () => {
      disposed = true;
      // Defer disposal by one microtask. In StrictMode the synchronous
      // re-mount cancels disposal before the microtask fires, preserving
      // the memoized client. On real unmount or client replacement no
      // cancellation occurs and disposal proceeds.
      // 破棄をマイクロタスク 1 つ分遅らせる。StrictMode では同期的な再マウントがマイクロタスクの
      // 実行前に破棄を取り消すので、メモ化済みのクライアントが保たれる。本当のアンマウントや
      // クライアントの差し替えでは取り消しが起きず、破棄が実行される。
      pending.add(client);
      queueMicrotask(() => {
        if (pending.delete(client)) {
          client.dispose();
          availability?.dispose();
        }
      });
    };
  }, [client, getCapabilities, availability]);

  // Brand is fetched beside capabilities but deliberately stays out of the
  // connection status machine. An older daemon without `GET /brand`, a logo the
  // daemon rejected, or a daemon still starting must leave the client's built-in
  // brand in place rather than put the shell into an error state. The deferred
  // call covers one more case: `@qwen-code/sdk` is a peer dependency, so a host
  // on an older SDK has no `brand()` method, and calling it directly would throw
  // a synchronous TypeError out of this effect — white-screening the shell over
  // a cosmetic feature. Deferring turns that throw into a rejection the catch
  // below swallows like any other.
  //
  // `brandSettled` is per-client: it flips true once this client's fetch
  // reaches a definitive outcome, and resets to false when the client changes.
  // Consumers must not fire on the in-flight undefined (that would reset
  // cached branding mid-load), but they must learn about the
  // settled-with-no-brand outcome: it is the only way to clear branding
  // cached from an earlier daemon.
  //
  // The fetch runs once per client, but NOT once per page: `refreshBrand`
  // re-issues it for the recovery path (a retryable failure would otherwise
  // leave the brand unsettled for the page's lifetime). The generation
  // counter replaces the single-effect disposed flag so both entry points
  // share one staleness rule — a superseded client's late answer, or a
  // superseded fetch's, can neither write a brand nor settle the current one.
  //
  // 日本語
  // ブランドは capabilities と並べて取得するが、意図的に接続状態の状態機械からは外している。
  // `GET /brand` を持たない古い daemon、daemon が拒否したロゴ、起動途中の daemon のいずれでも、
  // シェルをエラー状態にするのではなく、クライアント組み込みのブランドをそのまま残すべきだからだ。
  // 呼び出しを遅延（Promise.resolve().then(...)）しているのはもう 1 つのケースのため:
  // `@qwen-code/sdk` は peer 依存なので、古い SDK を使うホストには `brand()` メソッドが無く、
  // 直接呼ぶとこの effect から同期的な TypeError が投げられ、見た目だけの機能のためにシェルが
  // 真っ白になってしまう。遅延させることで、その例外を他と同じく下の catch が握りつぶす reject に変える。
  //
  // `brandSettled` はクライアント単位。このクライアントの取得が確定的な結果に達したら true になり、
  // クライアントが変わると false に戻る。利用側は取得中の undefined に反応してはならない（読み込み途中で
  // キャッシュ済みのブランディングをリセットしてしまう）が、「確定した結果、ブランドなし」は知る必要がある。
  // それが以前の daemon からキャッシュされたブランディングを消す唯一の手段だからだ。
  //
  // 取得はクライアントごとに 1 回だが、ページごとに 1 回ではない。`refreshBrand` は回復経路のために
  // 取得を再発行する（そうしないと再試行可能な失敗でブランドがページの寿命中ずっと未確定のままになる）。
  // 単一 effect 用の disposed フラグの代わりに世代カウンターを使い、両方の入口で同じ「古さ」判定を
  // 共有する — 追い越されたクライアントや追い越された取得の遅い応答は、ブランドを書き込むことも
  // 現在のものを確定させることもできない。
  const brandGenerationRef = useRef(0);
  const brandInFlightRef = useRef(false);
  const brandRetryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const fetchBrand = useCallback(
    (brandClient: DaemonClient, isRetry = false) => {
      const generation = ++brandGenerationRef.current;
      brandInFlightRef.current = true;
      setBrand(undefined);
      setBrandSettled(false);
      void Promise.resolve()
        .then(() => brandClient.brand())
        .then((resolved) => {
          if (brandGenerationRef.current === generation) {
            setBrand(resolved);
            setBrandSettled(true);
          }
        })
        .catch((error: unknown) => {
          // Silent by design; see the comment above. Settle only on the one
          // definitive "no brand here" answer: a 404 means this daemon has no
          // route and never will. Everything else — a 503 while the deferred
          // runtime is still starting, a 429 from the rate limiter, a
          // transport failure, an old SDK with no `brand()` — is unknown, not
          // absent: settling would report an authoritative empty brand and
          // clear cached chrome over a retryable blip.
          // 設計上、エラーは表に出さない（上のコメント参照）。確定させるのは唯一の確定的な
          // 「ここにブランドは無い」という答え、つまり 404 のときだけ。404 はこの daemon にルートが
          // 無く、今後もできないことを意味する。それ以外 — 遅延起動のランタイムがまだ起動中の 503、
          // レート制限の 429、通信失敗、`brand()` の無い古い SDK — は「無い」ではなく「不明」であり、
          // 確定させると権威ある空のブランドを報告して、再試行可能な一時的障害でキャッシュ済みの
          // 外観を消してしまう。
          if (brandGenerationRef.current !== generation) return;
          if (error instanceof DaemonHttpError && error.status === 404) {
            setBrandSettled(true);
            return;
          }
          // One bounded retry, so a retryable blip cannot leave in-app chrome
          // and cached tab chrome disagreeing for the page's lifetime. A
          // repeat failure stays unsettled (unknown, still not absent) and is
          // attributed on the console — the daemon's stderr cannot cover a
          // request that never arrived.
          // 上限 1 回の再試行。再試行可能な一時的障害で、アプリ内の外観とキャッシュ済みのタブの外観が
          // ページの寿命中ずっと食い違ったままになるのを防ぐ。再び失敗したら未確定（不明であり、
          // やはり「無い」ではない）のままにし、コンソールに原因を記録する — 届かなかった
          // リクエストは daemon の stderr では把握できないため。
          if (isRetry) {
            console.warn(
              '[web-shell] brand could not be fetched after a retry; using the built-in brand until the connection recovers',
            );
            return;
          }
          brandRetryTimerRef.current = setTimeout(() => {
            brandRetryTimerRef.current = undefined;
            const current = clientRef.current;
            if (
              current !== undefined &&
              brandGenerationRef.current === generation
            ) {
              fetchBrand(current, true);
            }
          }, BRAND_RETRY_DELAY_MS);
        })
        .finally(() => {
          if (brandGenerationRef.current === generation) {
            brandInFlightRef.current = false;
          }
        });
    },
    [],
  );
  // Invalidates any in-flight fetch or pending retry without touching state —
  // stable so the effect cleanup can call it without capturing a ref's
  // `.current`.
  // 実行中の取得や予約中の再試行を、state に触れずに無効化する — 参照が安定しているので、
  // effect のクリーンアップが ref の `.current` を捕捉せずに呼び出せる。
  const invalidateBrandFetch = useCallback(() => {
    brandGenerationRef.current++;
    brandInFlightRef.current = false;
    if (brandRetryTimerRef.current !== undefined) {
      clearTimeout(brandRetryTimerRef.current);
      brandRetryTimerRef.current = undefined;
    }
  }, []);
  useEffect(() => {
    if (!client) return undefined;
    fetchBrand(client);
    return () => invalidateBrandFetch();
  }, [client, fetchBrand, invalidateBrandFetch]);
  // Retry entry point for the recovery path. Gated to the genuinely-missing
  // state: re-running on an already-resolved brand would blank the shell's
  // chrome mid-session for no reason, re-running on a settled-with-no-brand
  // one would turn a definitive answer back into "loading", and re-running
  // while a fetch is in flight would just supersede it.
  // 回復経路のための再試行の入口。本当に欠けている状態に限定する。すでに解決済みのブランドで
  // 再実行するとセッション途中で理由もなくシェルの外観が消え、「確定・ブランドなし」で再実行すると
  // 確定した答えが「読み込み中」に戻り、取得中に再実行しても単にそれを追い越すだけだからだ。
  const refreshBrand = useCallback(() => {
    if (clientRef.current === undefined) return;
    if (brand !== undefined || brandSettled || brandInFlightRef.current) {
      return;
    }
    fetchBrand(clientRef.current);
  }, [brand, brandSettled, fetchBrand]);

  const refreshBrandRef = useRef(refreshBrand);
  refreshBrandRef.current = refreshBrand;
  // 【補足】接続可否（availability）の変化を購読する effect。
  // - 利用不可になったらセッション一覧ストア（session-catalog）のポーリングを一時停止する。
  // - 利用不可→利用可に「回復」したときは、プローブが読み取った capabilities を採用して
  //   'connected' に戻し、ブランドの再取得も試みる。
  // - タブが前面に戻った（visibilitychange）とき、利用不可/要認証なら即座に再チェックする。
  useEffect(() => {
    if (!client || !availability) return;
    const unregister = registerDaemonAvailability(baseUrl, token, availability);
    let wasAvailable = availability.getSnapshot() === 'available';
    const update = () => {
      const ready = availability.getSnapshot() === 'available';
      const recovered = ready && !wasAvailable;
      wasAvailable = ready;
      getSessionCatalogStore(client).setPaused(!ready);
      if (!ready) return;
      const caps = availability.recoveredCapabilities;
      // A diagnostic probe on a healthy connection republishes `available`
      // with whatever payload it read; adopting it would let that older
      // snapshot overwrite a newer refreshCapabilities result. Only a probe
      // that repairs the connection may replace the cached capabilities.
      // 正常な接続での診断用プローブも、読み取った内容とともに `available` を再通知する。
      // それを採用すると、その古いスナップショットが refreshCapabilities の新しい結果を
      // 上書きしかねない。キャッシュ済み capabilities を置き換えてよいのは、接続を回復させた
      // プローブだけ。
      if (caps && (recovered || statusRef.current !== 'connected')) {
        capabilitiesClientRef.current = client;
        capabilitiesGenerationRef.current++;
        capabilitiesPromiseRef.current = Promise.resolve(caps);
        setCapabilities(caps);
        setStatus('connected');
        setError(undefined);
        if (recovered) refreshBrandRef.current();
      }
    };
    const unsubscribe = availability.subscribe(update);
    update();
    const foreground = () => {
      const snapshot = availability.getSnapshot();
      if (
        document.visibilityState === 'visible' &&
        (snapshot === 'unavailable' || snapshot === 'auth-required')
      ) {
        void availability.check(true);
      }
    };
    document.addEventListener('visibilitychange', foreground);
    return () => {
      unsubscribe();
      queueMicrotask(unregister);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [client, baseUrl, token, availability]);

  resolvedCwdRef.current = capabilities?.workspaceCwd ?? workspaceCwd;

  // 【補足】ワークスペース操作群（./actions.ts）。クライアントと作業ディレクトリは getter 関数で
  // 渡し、呼び出し時点の最新値を ref から読ませる。これで actions オブジェクトの参照は
  // baseUrl/token が変わらない限り安定し、利用側の不要な再実行を防ぐ。
  const workspaceActions = useMemo<DaemonWorkspaceActions>(
    () =>
      createDaemonWorkspaceActions({
        getClient: () => clientRef.current,
        getWorkspaceCwd: () => resolvedCwdRef.current,
        baseUrl,
        token,
      }),
    [baseUrl, token],
  );

  // 【補足】配下へ渡すコンテキスト値。クライアントが無ければ undefined（＝プロバイダー無し扱い）。
  const contextValue = useMemo<DaemonWorkspaceContextValue | undefined>(() => {
    if (!client) return undefined;
    recordProviderCopy(moduleInstanceId, true);
    return {
      client,
      token,
      baseUrl,
      workspaceCwd: capabilities?.workspaceCwd ?? workspaceCwd,
      status,
      error,
      capabilities,
      brand,
      brandSettled,
      getCapabilities,
      refreshCapabilities,
      refreshBrand,
      actions: workspaceActions,
    };
  }, [
    client,
    token,
    baseUrl,
    workspaceCwd,
    status,
    error,
    capabilities,
    brand,
    brandSettled,
    getCapabilities,
    refreshCapabilities,
    refreshBrand,
    workspaceActions,
  ]);

  // 【補足】3 つのコンテキストを入れ子で提供する: 接続可否、ワークスペース本体、
  // 入力欄（コンポーザー）向けのワークスペース情報（hooks/useComposerWorkspace.ts）。
  return (
    <DaemonAvailabilityContext.Provider
      value={client ? availability : undefined}
    >
      <DaemonWorkspaceContext.Provider value={contextValue}>
        <ComposerWorkspaceProvider value={contextValue}>
          {children}
        </ComposerWorkspaceProvider>
      </DaemonWorkspaceContext.Provider>
    </DaemonAvailabilityContext.Provider>
  );
}

// 【補足】厳格版のフック。プロバイダーの外で呼ぶと例外を投げる。その際、モジュールコピーの
// レジストリを調べて「重複コピー」「サブツリー外/アンマウント済み/クライアント無し」
// 「一度も描画されていない」のどれに該当するかをエラーメッセージに含める。
export function useDaemonWorkspace(): DaemonWorkspaceContextValue {
  const context = useContext(DaemonWorkspaceContext);
  if (!context) {
    const registry = providerCopyRegistry();
    const ownState = registry.get(moduleInstanceId);
    const foreignIds = [...registry.keys()].filter(
      (id) => id !== moduleInstanceId,
    );
    const detail =
      foreignIds.length > 0
        ? `a DaemonWorkspaceProvider rendered from module copy ` +
          `${foreignIds.join(', ')}, but this hook resolved module copy ` +
          `${moduleInstanceId} — the page holds duplicate copies of the ` +
          `DaemonWorkspaceProvider module`
        : ownState === 'provided'
          ? 'a DaemonWorkspaceProvider from this module copy has rendered, ' +
            'so this consumer is outside its live subtree, that provider ' +
            'has unmounted, or it currently has no active client ' +
            '(autoConnect is false)'
          : ownState === 'rendered'
            ? 'a DaemonWorkspaceProvider from this module copy has rendered ' +
              'without an active client (e.g. autoConnect is false), or ' +
              'has since unmounted, so it provides no workspace context'
            : 'no DaemonWorkspaceProvider has rendered in this page';
    throw new Error(
      `useDaemonWorkspace must be used within DaemonWorkspaceProvider ` +
        `(${detail})`,
    );
  }
  return context;
}

// 【補足】ワークスペース操作群だけを取り出す便宜フック。workspace/hooks/*.ts から多用される。
export function useDaemonWorkspaceActions(): DaemonWorkspaceActions {
  const context = useDaemonWorkspace();
  return context.actions;
}

/**
 * Returns the workspace context if available, or undefined if no ancestor
 * `DaemonWorkspaceProvider` exists. Useful for optional integration.
 *
 * 日本語
 * ワークスペースのコンテキストがあればそれを返し、祖先に `DaemonWorkspaceProvider` が
 * 無ければ undefined を返す。任意（optional）の連携に便利。
 */
export function useOptionalDaemonWorkspace():
  | DaemonWorkspaceContextValue
  | undefined {
  return useContext(DaemonWorkspaceContext);
}
