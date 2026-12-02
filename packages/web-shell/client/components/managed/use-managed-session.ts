import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
  ManagedAgentRequestOptions,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import {
  isAuthFailure,
  isNonRetryableClientError,
} from './managed-request-error';
import { mergeManagedEvents } from './managed-session-messages';

// 【補足】このファイルの役割: 1 つのマネージドセッションについて、概要（summary）と
// イベント列（events = 会話・ツール実行などの履歴）を取得し、SSE（Server-Sent Events）で
// 新着イベントを購読し続ける中核フック useManagedSession を提供する。
// 主な呼び出し元: ManagedSessionsPage.tsx、ManagedChildSessionView.tsx（子エージェント表示）、
// use-managed-chat-controller.ts（チャット送信制御）。イベント列は managed-session-messages.ts の
// mergeManagedEvents で統合され、表示用メッセージへの変換は呼び出し元側で行われる。
// 全体構造（useEffect 内で 2 つの非同期ループを並行実行する）:
// 1. ブートストラップ: 概要とトランスクリプト（過去ログ）を同時に読み、成功するまでリトライ。
// 2. ストリームループ: lastEventId から SSE を購読し、切断されたらバックオフ付きで再接続。
//    stream_gap（取りこぼし通知）を受けたらスナップショットを読み直して再同期する。
// 3. 概要ポーリング: 一定間隔で概要を読み直し、状態（実行中/完了など）を最新に保つ。
// エラー表示は「leg（取得経路）」ごとに管理する: session（概要）/ transcript（過去ログ）/
// stream（SSE）。各 leg の失敗は自分の leg の成功でしか消えない、という規則が設計の中心。

// 【補足】イベントの data から itemId（サーバー側で確定したアイテムの ID）を取り出す。
// data は unknown 型なので、オブジェクトかを確認してから Record として読む。
function itemId(event: ManagedAgentSessionEvent): string | undefined {
  if (!event.data || typeof event.data !== 'object') return undefined;
  const id = (event.data as Record<string, unknown>)['itemId'];
  return typeof id === 'string' ? id : undefined;
}

// 【補足】アイテム（確定済みメッセージ/ツール結果）の「中身」を構成するイベント種別か。
// アイテム単位の履歴ページでは、これらの生イベントは確定アイテムの投影で置き換えられる。
function itemContent(event: ManagedAgentSessionEvent): boolean {
  return [
    'accepted',
    'assistant_delta',
    'assistant_thought',
    'tool_requested',
    'tool_started',
    'tool_completed',
    'tool_result_updated',
  ].includes(event.type);
}

// 【補足】ページ内のアイテム投影イベントについて「itemId → そのページが網羅するイベント ID の上限」
// を記録する。後でストリームから届いた同じアイテムの古いイベントを二重表示しないために使う。
function rememberItemCoverage(
  coverage: Map<string, number>,
  page: ManagedAgentSessionTranscript,
): void {
  for (const event of page.events) {
    const id = event.assembledFromItem ? itemId(event) : undefined;
    if (id !== undefined)
      coverage.set(id, Math.max(coverage.get(id) ?? 0, page.lastEventId));
  }
}

// 【補足】ページに含まれるアイテム投影で置き換えられた生イベントを、手元のイベント列から除く。
// ページ範囲より新しいイベントや、アイテムの中身でないイベントは残す。
function withoutReplacedItemEvents(
  events: ManagedAgentSessionEvent[],
  page: ManagedAgentSessionTranscript,
): ManagedAgentSessionEvent[] {
  const replaced = new Set(
    page.events.filter((event) => event.assembledFromItem).map(itemId),
  );
  replaced.delete(undefined);
  return events.filter(
    (event) =>
      event.id > page.lastEventId ||
      !itemContent(event) ||
      !replaced.has(itemId(event)),
  );
}

// 【補足】エラー情報の発生源（leg）。文字列リテラルのユニオン型で、Java の enum に近い。
type SignalLeg = 'session' | 'transcript' | 'stream';

// 【補足】leg ごとに記録されるエラー 1 件。final=true は「終端的な判定」（確定した 4xx 等で、
// 表示上は停止理由 stoppedReason になる）、false は一時的な失敗。seq は記録順の連番で、
// 最新の失敗を選ぶために使う。stall はストリームが進まない警告であることを示す。
interface SignalEntry {
  readonly message: string;
  readonly final: boolean;
  readonly seq: number;
  readonly leg: SignalLeg;
  readonly stall?: boolean;
}

// 【補足】スナップショット（概要 + 過去ログの同時読み取り）のうち、どちらの leg で失敗したかを
// 運ぶエラー。元エラーの HTTP status を引き継ぐので isTerminalAnswer で判定できる。
// constructor 引数の `readonly leg` はパラメータプロパティ（宣言と代入を兼ねる TS の構文）。
class SnapshotLegError extends Error {
  readonly status: number | undefined;

  constructor(
    readonly leg: 'session' | 'transcript',
    readonly cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    const forwarded = cause as { status?: unknown };
    this.status =
      typeof forwarded.status === 'number' ? forwarded.status : undefined;
  }
}

// A terminal answer is a definite, non-auth 4xx: auth failures re-derive
// credentials on the very next attempt, so they are never terminal.
// （訳: 終端的な応答とは、認証以外の確定的な 4xx のこと。認証失敗は次の試行で資格情報を
// 導出し直すので、決して終端扱いにしない。）
function isTerminalAnswer(error: unknown): boolean {
  return !isAuthFailure(error) && isNonRetryableClientError(error);
}

// The "stream is not advancing" warning: the one stream record an
// error-free answer may not expire. A connection that stays open but never
// delivers is exactly the condition it describes, so only an advancing
// stream (retire) clears it.
// （訳: 「ストリームが進んでいない」警告。エラーの無い応答でも消せない唯一のストリーム記録。
// 接続が開いたまま何も届かないことこそがこの警告の表す状態なので、ストリームが実際に
// 進んだとき（retire）だけ解除される。）
class StreamStallError extends Error {}

// 【補足】リトライ間隔の基本値（3 秒）と上限（30 秒）。「rung（はしごの段）」はバックオフの
// 段階を指す比喩で、失敗が続くほど上の段（長い待ち時間）に上がる。
const BASE_RETRY_DELAY_MS = 3_000;
const MAX_RETRY_DELAY_MS = 30_000;
// Bounded re-arms of a terminally-ended bootstrap: without a bound an
// alternating definite-4xx/success backend remounts the effect every
// rung-zero cadence forever, re-spending the transcript read and zeroing
// the backoff ladders each time. Past the bound a re-arm waits for the
// slowest rung instead of never coming: a backend that heals must still
// be picked up without a manual reload.
//
// 日本語
// 終端的に終了したブートストラップの再起動（re-arm）回数に上限を設ける。上限が無いと、
// 確定 4xx と成功を交互に返すバックエンドに対し、最下段の間隔ごとに effect を永遠に再実行し、
// そのたびに過去ログを読み直し、バックオフの段も 0 に戻してしまう。上限を超えた後の再起動は
// 「二度と来ない」のではなく最も遅い段の間隔を待つ。回復したバックエンドは手動リロード無しでも
// 拾われなければならないから。
const MAX_SESSION_REARMS = 3;

// Rung zero must stay exactly BASE_RETRY_DELAY_MS: ManagedSessionsPage pins
// the gap-recovery cadence with a 2999/3000ms boundary in another file, and
// any first-failure jitter would break it.
//
// 日本語
// 最下段（failures=0）は正確に BASE_RETRY_DELAY_MS でなければならない。ManagedSessionsPage が
// 別ファイルで 2999/3000ms の境界によってギャップ回復の間隔を固定しており、初回失敗に
// ジッター（ランダムな揺らぎ）が入るとそれが壊れるため。
// 【補足】戻り値は 3 秒 + [0, 上限 - 3 秒) の乱数。上限は 3 秒 × 2^failures（最大 30 秒）。
// 乱数を混ぜるのは、多数のクライアントが同時に再接続する「サンダリングハード」を避けるため。
export function failureRetryDelayMs(failures: number): number {
  const cap = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** failures);
  return (
    BASE_RETRY_DELAY_MS +
    Math.floor(Math.random() * (cap - BASE_RETRY_DELAY_MS))
  );
}

// 【補足】ms ミリ秒待つ。signal が中断されたら即座に resolve（reject はしない）。
function pause(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
  });
}

// AbortSignal.any needs Chrome 116 / Safari 17.4, above the package floor
// (Chrome 111 / Safari 16.4); mirrors composeAbortSignals in
// packages/sdk-typescript/src/daemon/acpTransportUtils.ts.
//
// 日本語
// AbortSignal.any は Chrome 116 / Safari 17.4 以降が必要で、このパッケージの最低対応
// （Chrome 111 / Safari 16.4）を上回る。packages/sdk-typescript/src/daemon/acpTransportUtils.ts の
// composeAbortSignals と同じ実装。
// 【補足】複数の AbortSignal のどれかが中断されたら中断される合成シグナルを作る。
// ネイティブの AbortSignal.any があればそれを使い、無ければ手動でリスナーを張って再現する
// （ポリフィル）。合成側が中断されたら全リスナーを外してメモリリークを防ぐ。
function composeSignals(signals: AbortSignal[]): AbortSignal {
  const anyFn = (
    AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
  ).any;
  if (typeof anyFn === 'function') return anyFn.call(AbortSignal, signals);
  const ctrl = new AbortController();
  const cleanups: Array<() => void> = [];
  const detachAll = () => {
    while (cleanups.length > 0) {
      try {
        cleanups.pop()?.();
      } catch {
        /* swallow （訳: 例外は握りつぶす） */
      }
    }
  };
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      detachAll();
      return ctrl.signal;
    }
    const onAbort = () => {
      ctrl.abort(s.reason);
      detachAll();
    };
    s.addEventListener('abort', onAbort, { once: true });
    cleanups.push(() => s.removeEventListener('abort', onAbort));
  }
  ctrl.signal.addEventListener('abort', detachAll, { once: true });
  return ctrl.signal;
}

// 【補足】フックの React state。olderCursor はさらに古い履歴ページを取得するためのカーソル
// （無ければ先頭まで読み終えている）。
interface ManagedSessionState {
  sessionId?: string;
  summary?: ManagedAgentSessionSummary;
  events: ManagedAgentSessionEvent[];
  olderCursor?: string;
  loading: boolean;
  // One signal per answer authority. A failure writes into its own leg's
  // slot; a later success clears it — as a rule only that leg's own: a
  // summary read cannot certify the event log. The one cross-leg
  // exception is a genuinely new stream frame, whose live delivery
  // refutes the transcript leg's record too.
  //
  // 日本語
  // 応答の権威（取得経路）ごとに 1 つのシグナル。失敗は自分の leg の枠に書き込まれ、後の成功で
  // 消える — 原則として消せるのはその leg 自身の成功だけ（概要の読み取りではイベントログの
  // 健全性は証明できない）。唯一の例外は本当に新しいストリームフレームで、それがライブで届いた
  // こと自体が transcript leg の記録も反証する。
  signals?: Partial<Record<SignalLeg, SignalEntry>>;
}

// 【補足】戻り値: summary / events / olderCursor / loading に加え、stoppedReason・stoppedLeg
// （終端的な停止理由とその leg）、error（最新の一時的エラー）、loadingOlder / loadOlder
// （古い履歴の追加読み込み）、reload（全体の再読込）、refreshSummary（概要のみ再取得）、
// applyTitle（改名成功時のタイトル即時反映）。
export function useManagedSession(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
) {
  // 【補足】revision を増やすとメインの useEffect が再実行され、全ループが張り直される
  // （reload() と、終端停止からの自動再起動 re-arm で使う）。
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<ManagedSessionState>({
    events: [],
    loading: false,
  });
  const [loadingOlder, setLoadingOlder] = useState(false);
  const itemPagesRef = useRef(false);
  const itemCoverageRef = useRef(new Map<string, number>());
  const lifetime = useRef<AbortController | undefined>(undefined);
  const summaryRef = useRef<ManagedAgentSessionSummary | undefined>(undefined);
  const selectedSession = useRef(sessionId);
  selectedSession.current = sessionId;
  // 【補足】改名で確定したタイトルと世代番号（generation）。改名前に発行された概要の読み取りが
  // 改名後に届くと古いタイトルに戻ってしまうため、読み取り開始時の世代を控えておき、
  // 世代がずれていれば確定タイトルを優先する（readSummary / retainSummary 参照）。
  const confirmedTitle = useRef<
    | {
        sessionId: string;
        title: string;
        generation: number;
      }
    | undefined
  >(undefined);
  const readSummary = useCallback(
    async (id: string, options: ManagedAgentRequestOptions) => {
      const generation = confirmedTitle.current?.generation ?? 0;
      const summary = await provider.getSession(id, options);
      options.signal?.throwIfAborted();
      return { summary, generation };
    },
    [provider],
  );
  const applyTitle = useCallback((id: string, title: string) => {
    if (selectedSession.current !== id) return;
    // Retain the confirmation even while a manual reload has no summary.
    // （訳: 手動リロード中で概要がまだ無い間も、確定タイトルは保持しておく。）
    confirmedTitle.current = {
      sessionId: id,
      title,
      generation: (confirmedTitle.current?.generation ?? 0) + 1,
    };
    const current = summaryRef.current;
    if (current?.sessionId !== id) return;
    const summary = { ...current, title };
    summaryRef.current = summary;
    setState((state) => ({ ...state, summary }));
  }, []);
  // 【補足】新しく読んだ概要を取り込む際、手元の値の方が新しい項目は手元の値を残す
  // （古い読み取りによる巻き戻り防止）。各項目は独自の revision を持つので個別に比較する:
  // 1. workspace.contextRevision / 2. 確定タイトル（generation）/ 3. modelSelection.revision /
  // 4. approvalRevision（承認モード）/ 5. worktree.revision。
  // worktree が手元で新しく、かつ ready でない場合は、送信・改名などの機能を無効化した
  // capabilities にする（ワークツリー準備中に操作させないため）。
  const retainSummary = useCallback(
    (read: { summary: ManagedAgentSessionSummary; generation: number }) => {
      const incoming = read.summary;
      const previous = summaryRef.current;
      const confirmation = confirmedTitle.current;
      const workspace = previous?.workspace;
      let next =
        previous?.sessionId === incoming.sessionId &&
        workspace &&
        incoming.workspace?.workspaceId === workspace.workspaceId &&
        (workspace.contextRevision ?? 0) >
          (incoming.workspace.contextRevision ?? 0)
          ? { ...incoming, workspace }
          : incoming;
      if (
        read.generation !== (confirmation?.generation ?? 0) &&
        confirmation?.sessionId === incoming.sessionId
      ) {
        next = {
          ...next,
          title:
            previous?.sessionId === incoming.sessionId
              ? previous.title
              : confirmation.title,
        };
      }
      if (
        previous?.sessionId === incoming.sessionId &&
        (previous.modelSelection?.revision ?? 0) >
          (incoming.modelSelection?.revision ?? 0)
      ) {
        next = {
          ...next,
          modelSelection: previous.modelSelection,
          modelContext: previous.modelContext,
        };
      }
      if (
        previous?.sessionId === incoming.sessionId &&
        (previous.approvalRevision ?? 0) > (incoming.approvalRevision ?? 0)
      ) {
        next = {
          ...next,
          approvalMode: previous.approvalMode,
          approvalRevision: previous.approvalRevision,
          initialApprovalMode: previous.initialApprovalMode,
          planMode: previous.planMode,
        };
      }
      if (
        previous?.sessionId === incoming.sessionId &&
        (previous.worktree?.revision ?? 0) > (incoming.worktree?.revision ?? 0)
      ) {
        next = {
          ...next,
          worktree: previous.worktree,
          workspace: next.workspace
            ? { ...next.workspace, state: previous.workspace?.state }
            : previous.workspace,
          ...(previous.worktree?.state === 'ready'
            ? {}
            : {
                planModeSupported: false,
                capabilities: {
                  ...next.capabilities,
                  canSend: false,
                  canRename: false,
                  workspaceTurns: false,
                  childAgents: false,
                  modelChange: false,
                  contextCompression: false,
                  approvalModeChange: false,
                  inputAttachments: false,
                },
              }),
        };
      }
      summaryRef.current = next;
      return next;
    },
    [],
  );
  // 【補足】概要だけを読み直して state に反映する（他フックから呼ばれる。例:
  // use-managed-model-change.ts、use-managed-recovery.ts に refreshSummary として渡される）。
  // 呼び出し側の signal とセッション寿命の signal を合成し、どちらの中断でも止まる。
  const refreshSummary = useCallback(
    async (signal?: AbortSignal) => {
      const abort = lifetime.current;
      if (!sessionId || !abort || abort.signal.aborted) return undefined;
      const read = await readSummary(sessionId, {
        clientId,
        signal: signal ? composeSignals([signal, abort.signal]) : abort.signal,
      });
      if (abort.signal.aborted || signal?.aborted) return undefined;
      const summary = retainSummary(read);
      setState((current) => ({ ...current, summary }));
      return summary;
    },
    [readSummary, clientId, sessionId, retainSummary],
  );
  // 【補足】cursorRef: 次に古いページを取得するカーソル（loadOlder が使う実際の値）。
  const cursorRef = useRef<string | undefined>(undefined);
  // Whether any loop ended terminally on a session-leg answer; a later
  // session-leg success re-arms the whole effect instead of leaving a
  // silent dead loop next to a live summary.
  // （訳: いずれかのループが session leg の応答で終端的に終了したか。後で session leg が成功したら、
  // 概要だけ生きていてループが黙って死んでいる状態にせず、effect 全体を再起動する。）
  const endedRef = useRef(false);
  // Re-arm budget, per session and reset once a bootstrap actually
  // completes (see MAX_SESSION_REARMS).
  // （訳: 再起動の予算。セッションごとに持ち、ブートストラップが実際に完了したらリセットする
  // （MAX_SESSION_REARMS 参照）。）
  const rearmRef = useRef(0);
  const rearmAtRef = useRef(0);
  const rearmSessionRef = useRef<string | undefined>(undefined);
  const seqRef = useRef(0);
  // Synchronous mirror of the stream leg's standing terminal verdict: the
  // proof-of-life timer reads it at fire time, which a state updater (run
  // at React's flush) could miss when the attempt fails right after the
  // expiry.
  // （訳: stream leg の終端判定の同期的なコピー。生存確認（proof-of-life）タイマーが発火時に
  // 読むが、state の更新関数は React のフラッシュ時に実行されるため、期限切れ直後に試行が
  // 失敗すると取りこぼしうる。だから ref で同期的に持つ。）
  const streamVerdictMessageRef = useRef<string | undefined>(undefined);
  // Paging state: whether any older page was ever loaded, the highest id any
  // page returned (the paged region's top edge), and whether the user paged
  // all the way to the beginning.
  // （訳: ページング状態。古いページを一度でも読んだか、ページが返した最大 ID（ページ読み込み
  // 領域の上端）、ユーザーが先頭までページを遡り切ったか。）
  const pagedRef = useRef(false);
  const pagedHeadRef = useRef<number | undefined>(undefined);
  const exhaustedRef = useRef(false);

  // 【補足】メインの effect。セッション切替・reload()・re-arm のたびに実行され、
  // 1) すべての ref と state を初期化し、2) 下で定義するヘルパー群を使って
  // ブートストラップ + ストリームループと概要ポーリングループの 2 本を並行に起動する。
  // クリーンアップ（return () => abort.abort()）で両ループと実行中の通信を一括停止する。
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    summaryRef.current = undefined;
    cursorRef.current = undefined;
    itemPagesRef.current = false;
    itemCoverageRef.current.clear();
    pagedRef.current = false;
    pagedHeadRef.current = undefined;
    exhaustedRef.current = false;
    endedRef.current = false;
    if (rearmSessionRef.current !== sessionId) {
      rearmSessionRef.current = sessionId;
      rearmRef.current = 0;
    }
    seqRef.current = 0;
    streamVerdictMessageRef.current = undefined;
    setLoadingOlder(false);
    setState({ sessionId, events: [], loading: Boolean(sessionId) });
    if (!sessionId) return () => abort.abort();
    const opts = { clientId, signal: abort.signal };
    const update = (change: Partial<ManagedSessionState>) => {
      if (abort.signal.aborted) return;
      setState((current) => ({ ...current, ...change }));
    };
    // 【補足】leg にエラーを記録する。以下の「単調性ガード」で、強い記録を弱い記録で上書きしない:
    // 終端判定 > 停滞警告（stall）> 一時的失敗。
    const record = (leg: SignalLeg, error: unknown, final: boolean) => {
      if (abort.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      if (leg === 'stream' && final) streamVerdictMessageRef.current = message;
      setState((current) => {
        const previous = current.signals?.[leg];
        // A standing terminal verdict leaves only through retire(): a
        // weaker later failure on the same leg must not downgrade it.
        // （訳: 既存の終端判定は retire() でしか消えない。同じ leg の後からの弱い失敗で格下げしない。）
        if (previous?.final && !final) return current;
        // A repeat of the same terminal answer is not fresh evidence:
        // re-stamping it with a fresh seq would let this leg suppress a
        // newer record another leg just booked.
        // （訳: 同じ終端応答の繰り返しは新しい証拠ではない。新しい seq を振り直すと、別の leg が
        // 直前に記録した新しい記録をこの leg が押しのけてしまう。）
        if (previous?.final && final && previous.message === message)
          return current;
        // A stall warning leaves only through a terminal verdict or an
        // advancing stream (retire): a weaker transient would strip the
        // stall flag, and the next clean pass would expire it without the
        // stream ever advancing. The stall's own re-assertion is such a
        // weaker write — the standing record already carries the flag.
        // （訳: 停滞警告は終端判定か、ストリームの前進（retire）でしか消えない。弱い一時的失敗で
        // 上書きすると stall フラグが外れ、ストリームが一度も進まないまま次の正常な周回で
        // 期限切れにされてしまう。停滞警告自身の再記録もこの「弱い書き込み」に当たるが、
        // 既存の記録が既にフラグを持っているので問題ない。）
        if (previous?.stall && !final) return current;
        return {
          ...current,
          // Every recorded failure is also the end of any in-flight read;
          // the success paths clear the flag on theirs.
          // （訳: 記録された失敗は実行中の読み取りの終了でもある。成功経路はそれぞれで loading を消す。）
          loading: false,
          signals: {
            ...(current.signals ?? {}),
            [leg]: {
              leg,
              message,
              final,
              seq: ++seqRef.current,
              stall: error instanceof StreamStallError,
            },
          },
        };
      });
    };
    // 【補足】fail = 一時的失敗として記録、stop = 終端判定として記録。
    const fail = (leg: SignalLeg, error: unknown) => record(leg, error, false);
    const stop = (leg: SignalLeg, error: unknown) => record(leg, error, true);
    // A terminal (definite 4xx) answer: record it transiently, and as a
    // final verdict when it is one — never terminal because a different
    // endpoint also failed.
    // （訳: 終端的な応答（確定 4xx）の扱い。まず一時的失敗として記録し、本当に終端なら
    // 終端判定としても記録する。別のエンドポイントも失敗したから終端、という判断はしない。）
    // 【補足】戻り値 true は「終端だった」ことを示し、呼び出し側はループを止めるか判断する。
    const failed = (error: unknown, leg: SignalLeg): boolean => {
      fail(leg, error);
      if (!isTerminalAnswer(error)) return false;
      stop(leg, error);
      return true;
    };
    // A successful read retires its own leg's records; a session-leg
    // success also restarts loops that ended terminally.
    // （訳: 成功した読み取りは自分の leg の記録をすべて消す。session leg の成功は、終端的に
    // 終了したループの再起動も行う。）
    const retire = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (leg === 'stream') streamVerdictMessageRef.current = undefined;
      // Past the re-arm bound the ended loops run again only on the
      // slowest rung — the poll keeps the summary live and reload() is the
      // immediate way back — so in between the standing verdict must
      // survive the poll's successes: deleting it would paint a
      // healthy-looking empty session with no alert.
      // （訳: 再起動の上限を超えた後は、終了したループは最も遅い段の間隔でしか再実行されない
      // （その間もポーリングが概要を最新に保ち、reload() で即座に戻れる）。その間は、既存の
      // 終端判定がポーリングの成功で消えてはならない。消すと、警告の無い健全そうな空セッションが
      // 表示されてしまう。）
      const budgetSpent =
        leg === 'session' &&
        endedRef.current &&
        rearmRef.current >= MAX_SESSION_REARMS &&
        Date.now() - rearmAtRef.current < MAX_RETRY_DELAY_MS;
      if (!budgetSpent) {
        setState((current) => {
          if (!current.signals?.[leg]) return current;
          const signals = { ...current.signals };
          delete signals[leg];
          return { ...current, signals };
        });
      }
      if (leg === 'session' && endedRef.current && !budgetSpent) {
        endedRef.current = false;
        rearmRef.current += 1;
        rearmAtRef.current = Date.now();
        setRevision((value) => value + 1);
      }
    };
    // A terminal record expires only on its own leg's success evidence;
    // transient records on that leg are left alone.
    // （訳: 終端記録は自分の leg の成功の証拠でのみ期限切れにする。その leg の一時的記録は触らない。）
    const expireFinal = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (leg === 'stream') streamVerdictMessageRef.current = undefined;
      setState((current) => {
        if (!current.signals?.[leg]?.final) return current;
        const signals = { ...current.signals };
        delete signals[leg];
        return { ...current, signals };
      });
    };
    // An error-free answer is the leg's own success evidence and expires
    // whatever the leg had standing, terminal or transient — except the
    // stall warning, which describes exactly that condition and so leaves
    // only through an advancing stream (retire).
    // （訳: エラーの無い応答はその leg 自身の成功の証拠であり、終端・一時的を問わず既存の記録を
    // 期限切れにする。ただし停滞警告は除く。停滞警告はまさにその状態（応答はあるが進まない）を
    // 表すので、ストリームの前進（retire）でしか消えない。）
    const expireAnswered = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      if (leg === 'stream') streamVerdictMessageRef.current = undefined;
      setState((current) => {
        const entry = current.signals?.[leg];
        if (!entry || entry.stall) return current;
        const signals = { ...current.signals };
        delete signals[leg];
        return { ...current, signals };
      });
    };
    // 【補足】一時的失敗の記録だけを消す（終端判定・停滞警告は残す）。SSE 接続確立時に使う。
    const expireTransient = (leg: SignalLeg) => {
      if (abort.signal.aborted) return;
      setState((current) => {
        const entry = current.signals?.[leg];
        if (!entry || entry.final || entry.stall) return current;
        const signals = { ...current.signals };
        delete signals[leg];
        return { ...current, signals };
      });
    };
    // 【補足】スナップショット: 概要と最新 100 件の過去ログを同時に読み、state に反映する。
    // 戻り値は過去ログの lastEventId（SSE の購読再開位置）。
    // preserveLoadedPages=false（初回ブートストラップ）: イベント列を丸ごと置き換える。
    // preserveLoadedPages=true（stream_gap 後の再同期）: ユーザーが既に読み込んだ古いページや、
    // スナップショットより新しいライブイベントをできるだけ残しつつ統合する。
    const snapshot = async (preserveLoadedPages: boolean) => {
      // Settle both legs first, then classify the session leg's own answer
      // before the transcript leg's: whether the bootstrap terminates for a
      // gone session is decided by the answer, not by response ordering.
      // （訳: まず両 leg の結果を確定させ、session leg の応答を transcript leg より先に分類する。
      // 消えたセッションでブートストラップを終了するかは、応答の到着順ではなく応答内容で決める。）
      // 【補足】Promise.allSettled は全 Promise の成否を待って結果配列を返す（1 つが失敗しても
      // 他を待つ。Promise.all は最初の失敗で即 reject する点が違う）。
      const [sessionRead, transcriptRead] = await Promise.allSettled([
        readSummary(sessionId, opts),
        provider.getTranscript(sessionId, { ...opts, limit: 100 }),
      ]);
      if (sessionRead.status === 'rejected') {
        // A fulfilled transcript read is that leg's own success evidence:
        // retire its stale verdict before the throw discards the read.
        // When both reads reject and the session leg is transient the
        // bootstrap retries, so the transcript leg's own answer is
        // recorded before the throw discards it — a definite transcript
        // answer would otherwise wait for a resync in which the session
        // read happens to succeed. A terminal session answer owns the
        // display, so that case books nothing here.
        //
        // 日本語
        // 成功した transcript の読み取りはその leg 自身の成功の証拠なので、例外で結果を捨てる前に
        // 古い判定を消しておく。両方失敗し、かつ session leg の失敗が一時的なものならブートストラップは
        // 再試行されるので、transcript leg 自身の応答を捨てる前に記録しておく — さもないと確定的な
        // transcript の応答が、たまたま session の読み取りが成功する再同期まで表示されずに待たされる。
        // session の応答が終端的なら表示はそちらが担うので、ここでは何も記録しない。
        if (transcriptRead.status === 'fulfilled') retire('transcript');
        else if (!isTerminalAnswer(sessionRead.reason))
          failed(transcriptRead.reason, 'transcript');
        throw new SnapshotLegError('session', sessionRead.reason);
      }
      if (transcriptRead.status === 'rejected') {
        // Symmetric with the branch above: a fulfilled session read is that
        // leg's own success evidence, so retire its stale verdict before
        // the throw discards the read.
        // （訳: 上の分岐と対称。成功した session の読み取りはその leg 自身の成功の証拠なので、
        // 例外で結果を捨てる前に古い判定を消す。）
        retire('session');
        throw new SnapshotLegError('transcript', transcriptRead.reason);
      }
      const summary = retainSummary(sessionRead.value);
      const transcript = transcriptRead.value;
      if (abort.signal.aborted) return transcript.lastEventId;
      // 【補足】history==='items' は、サーバーが生イベントではなく確定アイテム単位で履歴を返す
      // モード。このモードでは手元のアイテム投影イベントを捨てて、スナップショットで置き換える。
      itemPagesRef.current = transcript.history === 'items';
      itemCoverageRef.current.clear();
      if (itemPagesRef.current)
        rememberItemCoverage(itemCoverageRef.current, transcript);
      if (preserveLoadedPages && transcript.history === 'items') {
        cursorRef.current = transcript.olderCursor;
        pagedRef.current = false;
        exhaustedRef.current = false;
        pagedHeadRef.current = undefined;
        setState((current) => ({
          ...current,
          summary,
          events: mergeManagedEvents(
            current.events.filter(
              (event) =>
                event.id > transcript.lastEventId &&
                event.assembledFromItem !== true,
            ),
            transcript.events,
            true,
          ),
          olderCursor: transcript.olderCursor,
          loading: false,
        }));
        retire('session');
        retire('transcript');
        return transcript.lastEventId;
      }
      if (preserveLoadedPages) {
        // The stream never replays events at or below the snapshot head,
        // so the snapshot is the sole authority for that range (assumed
        // contiguous from its first event): a live event missing from it
        // was superseded server-side (e.g. deltas assembled into an item)
        // and must not survive the merge as a duplicate. An empty snapshot
        // asserts nothing about content, so keep everything, cursor
        // included.
        //
        // 日本語
        // ストリームはスナップショットの先頭（head）以下のイベントを再送しないので、その範囲は
        // スナップショットだけが正（最初のイベントから連続していると仮定）。そこに無いライブイベントは
        // サーバー側で置き換えられた（例: デルタがアイテムにまとめられた）もので、統合後に重複として
        // 残してはならない。空のスナップショットは内容について何も主張しないので、カーソルも含め
        // すべて残す。
        const firstId = transcript.events.reduce<number | undefined>(
          (min, event) =>
            min === undefined || event.id < min ? event.id : min,
          undefined,
        );
        const empty = firstId === undefined;
        // A non-empty snapshot without an older cursor already carries the
        // full history: nothing is left to page, and a stale paging cursor
        // would re-fetch raw events the snapshot has since assembled into
        // items, duplicating them.
        // （訳: 古いカーソルの無い空でないスナップショットは、既に全履歴を含んでいる。もう遡る
        // ページは無く、古いページングカーソルを使うと、スナップショットがアイテムにまとめた生イベントを
        // 再取得して重複させてしまう。）
        const fullHistory = !empty && transcript.olderCursor === undefined;
        // The paged region abuts the window exactly when its top edge is
        // adjacent to it; only then may it stay — a retained region across
        // a hole would render two unrelated delta runs as one bubble.
        // （訳: ページ読み込み領域の上端がスナップショット窓に隣接しているときだけ、その領域は
        // 窓と地続きであり、残してよい。穴（欠落）を挟んで残すと、無関係な 2 つのデルタ列が
        // 1 つの吹き出しとして描画されてしまう。）
        const contiguous =
          firstId !== undefined &&
          pagedHeadRef.current !== undefined &&
          pagedHeadRef.current >= firstId - 1;
        // The cursor must fetch below the oldest retained event; one
        // decision feeds both the fetch gate (cursorRef) and the affordance
        // (state.olderCursor). On a hole the window's own cursor is adopted
        // so the user can page the hole back.
        // （訳: カーソルは残している最古のイベントより下を取得するものでなければならない。1 つの判断を
        // 取得の可否（cursorRef）と UI の「さらに読む」表示（state.olderCursor）の両方に使う。
        // 穴がある場合はスナップショット窓自身のカーソルを採用し、ユーザーが穴を遡って埋められるようにする。）
        // 【補足】分岐の整理: 全履歴あり → カーソル不要 / 空 → 現状維持 / 未ページング → 窓のカーソル /
        // 穴あり → 窓のカーソルで読み直し / 地続きで未読了 → 手元のカーソル優先 / 読了済み → 手元のまま。
        let nextCursor: string | undefined;
        if (fullHistory) {
          nextCursor = undefined;
          // The full history is already shown; a later raw-page gap can
          // re-open paging, so exhaustion does not survive.
          // （訳: 全履歴は表示済み。後の生ページのギャップでページングが再開されうるので、
          // 「読了」状態は持ち越さない。）
          exhaustedRef.current = false;
        } else if (empty) nextCursor = cursorRef.current;
        else if (!pagedRef.current) nextCursor = transcript.olderCursor;
        else if (!contiguous) {
          // The hole is content exhaustion never covered: adopt the
          // window's cursor and let exhaustion re-derive from re-paging.
          // （訳: その穴は「読了」が一度もカバーしていない内容。窓のカーソルを採用し、
          // 読了状態は再ページングから改めて導出させる。）
          nextCursor = transcript.olderCursor;
          exhaustedRef.current = false;
        } else if (!exhaustedRef.current)
          nextCursor = cursorRef.current ?? transcript.olderCursor;
        else nextCursor = cursorRef.current;
        cursorRef.current = nextCursor;
        setState((current) => {
          const kept = empty
            ? current.events
            : current.events.filter((event) => {
                if (event.id > transcript.lastEventId) return true;
                if (event.id >= firstId) return false;
                // Older than the window: only events the user paged in
                // survive, only while the paged region abuts the window,
                // and item projections never do — the raw originals are
                // what the server stands behind after a retraction.
                // （訳: 窓より古いイベントは、ユーザーがページ読み込みしたもので、ページ領域が窓と
                // 地続きの間だけ残す。アイテム投影は残さない — 取り消し後にサーバーが保証するのは
                // 元の生イベントの方だから。）
                return (
                  pagedRef.current &&
                  contiguous &&
                  event.id <= (pagedHeadRef.current ?? -1) &&
                  event.assembledFromItem !== true
                );
              });
          return {
            ...current,
            summary,
            events: mergeManagedEvents(kept, transcript.events),
            olderCursor: nextCursor,
            loading: false,
          };
        });
        retire('session');
        retire('transcript');
      } else {
        cursorRef.current = transcript.olderCursor;
        update({
          summary,
          events: transcript.events,
          olderCursor: transcript.olderCursor,
          loading: false,
        });
        retire('session');
        retire('transcript');
      }
      return transcript.lastEventId;
    };
    // 【補足】ループ 1: ブートストラップ → ストリーム購読。即時実行の async 関数（IIFE）を
    // `void` で起動し、完了を待たずに effect を抜ける。
    void (async () => {
      let lastEventId: number | undefined;
      let failures = 0;
      // 【補足】フェーズ A: スナップショットが成功するまでバックオフ付きで繰り返す。
      // session leg が終端的に失敗した場合（削除済みセッション等）は endedRef を立てて終了する。
      while (!abort.signal.aborted && lastEventId === undefined) {
        try {
          lastEventId = await snapshot(false);
          failures = 0;
        } catch (error) {
          // The transcript leg being definitively gone says nothing about
          // the session: record it stickily but keep retrying so the
          // stream starts as soon as the read recovers.
          // （訳: transcript leg が確定的に失敗しても、セッション自体については何も言えない。
          // 消えない記録として残しつつ再試行を続け、読み取りが回復したらすぐストリームを始める。）
          if (error instanceof SnapshotLegError && error.leg === 'transcript') {
            failed(error, 'transcript');
          } else if (failed(error, 'session')) {
            // This shared ref outlives the run: guard it even though the
            // record() writes above are abort-guarded internally.
            // （訳: この共有 ref は今回の実行より長生きする。上の record() の書き込みは内部で
            // 中断チェック済みだが、こちらも中断を確認してから書く。）
            if (abort.signal.aborted) return;
            endedRef.current = true;
            return;
          }
          await pause(abort.signal, failureRetryDelayMs(failures++));
        }
      }
      if (lastEventId === undefined || abort.signal.aborted) return;
      // A completed bootstrap certifies the session: the re-arm budget
      // starts over.
      // （訳: ブートストラップの完了はセッションの健全性を証明するので、再起動の予算を最初に戻す。）
      rearmRef.current = 0;
      // The durable snapshot read has its own health: the stream can keep
      // delivering while it fails, so it climbs its own ladder instead of
      // being charged to (and zeroed by) the stream's counter.
      // （訳: 永続スナップショットの読み取りは独自の健全性を持つ。それが失敗している間もストリームは
      // 配信を続けうるので、ストリームのカウンターに加算（そしてリセット）されるのではなく、
      // 独自のバックオフの段を上る。）
      let snapshotFailures = 0;
      let gapStalls = 0;
      // 【補足】フェーズ B: SSE 購読ループ。1 周 = 1 回の接続。接続が終わったら
      // (a) stream_gap なら再同期、(b) 正常終了なら概要を読み直し、(c) 例外ならバックオフ、
      // のいずれかを経て delayMs 待ってから再接続する。
      while (!abort.signal.aborted) {
        let gap = false;
        let delayMs = 0;
        let delivered = false;
        let alive = false;
        let proofOfLifePassed = false;
        // Captured when the proof-of-life timer below fires: the expiry it
        // accompanies stands only if the attempt goes on to answer
        // error-free, so a throw restores the verdict.
        // （訳: 下の生存確認タイマー発火時に捕捉する。それに伴う期限切れは、試行がその後エラー無く
        // 応答した場合にのみ有効なので、例外になったら判定を復元する。）
        let expiredVerdictMessage: string | undefined;
        const connectedAt = Date.now();
        // The same duration that certifies a connection for the backoff
        // ladder below (a throw before it stretches the rung) also
        // certifies the stream leg itself — provided the attempt actually
        // answered. An open-but-silent connection is no answer, so the
        // expiry is gated on a delivered frame (a replay counts: delivered
        // is set before the replay guard) or a heartbeat (onAlive below).
        // A failed attempt is no answer either: the catch below restores a
        // verdict this removed — unless a heartbeat or a late frame
        // certified the connection, no matter how it later ends.
        //
        // 日本語
        // 下のバックオフの段で接続を健全と認める時間（それより前に例外になると段が伸びる）は、
        // stream leg 自体の健全性も証明する — ただし試行が実際に応答した場合に限る。開いているが
        // 無言の接続は応答ではないので、期限切れはフレームの配信（再送も含む: delivered は再送ガード
        // より前に立てる）か、ハートビート（下の onAlive）を条件とする。失敗した試行も応答ではないので、
        // ここで消した判定は下の catch で復元される — ただしハートビートや遅れて届いたフレームが接続を
        // 証明していれば、その後どう終わっても復元しない。
        // 【補足】要するに「接続してから 3 秒（BASE_RETRY_DELAY_MS）経ち、何かしら応答があれば
        // ストリームのエラー表示を消す」ための生存確認（proof-of-life）タイマー。
        const proofOfLife = setTimeout(() => {
          proofOfLifePassed = true;
          // An attempt that answered nothing expires nothing, so it must
          // arm nothing: captured here, the catch below would re-stamp a
          // verdict that was never removed, and the fresh seq would
          // suppress another leg's newer record.
          // （訳: 何も応答しなかった試行は何も期限切れにしないので、何も仕掛けてはならない。
          // ここで捕捉すると、下の catch が消されてもいない判定を押し直し、新しい seq が
          // 別の leg の新しい記録を押しのけてしまう。）
          if (!delivered && !alive) return;
          // Capture from the mirror synchronously: the state update runs
          // at React's flush, which an attempt failing right after the
          // expiry would beat to the catch. A heartbeat-certified attempt
          // keeps nothing armed: what it expires must never come back from
          // that connection's later failure.
          // （訳: 同期的なコピー（ref）から捕捉する。state 更新は React のフラッシュ時に走るため、
          // 期限切れ直後に失敗した試行の catch の方が先に来うる。ハートビートで証明された試行は
          // 何も仕掛けない: それが消したものは、その接続の後の失敗で復活してはならない。）
          if (!alive) expiredVerdictMessage = streamVerdictMessageRef.current;
          expireAnswered('stream');
        }, BASE_RETRY_DELAY_MS);
        // 【補足】subscribeEvents は SSE を非同期イテレーター（AsyncIterable）として返し、
        // `for await ... of` で 1 イベントずつ受け取る（Java の Iterator を非同期にしたもの）。
        // lastEventId 以降のイベントから再開する。
        try {
          for await (const event of provider.subscribeEvents(sessionId, {
            ...opts,
            lastEventId,
            onEstablished: () => {
              // Establishment certifies the connection, not the data path:
              // it may release a transient failure, never a terminal
              // verdict or a stall.
              // （訳: 接続確立が証明するのは接続であってデータ経路ではない。一時的失敗は解除して
              // よいが、終端判定や停滞警告は解除しない。）
              expireTransient('stream');
            },
            // A heartbeat is the attempt answering when an idle Session
            // delivers no frame: it certifies the stream the same way, so
            // it lands the expiry the proof-of-life point was holding.
            // （訳: アイドル中のセッションがフレームを送らないとき、ハートビートが試行の応答になる。
            // 同じようにストリームを証明するので、生存確認ポイントが保留していた期限切れを確定させる。）
            onAlive: () => {
              // A heartbeat certifies the connection, not the data path:
              // it must not reset the reconnect ladder, and an expiry it
              // lands is never restored by this connection's later drop.
              // （訳: ハートビートが証明するのは接続であってデータ経路ではない。再接続のバックオフ段は
              // リセットしてはならず、ハートビートで確定した期限切れは、この接続が後で切れても復元しない。）
              alive = true;
              expiredVerdictMessage = undefined;
              if (proofOfLifePassed) expireAnswered('stream');
            },
          })) {
            if (abort.signal.aborted) return;
            delivered = true;
            // A frame landing past the proof-of-life point is the attempt
            // answering: land the expiry the point was holding — the
            // replay guard below must not swallow it (a replay counts).
            // Like a heartbeat, an expiry landed here is never restored
            // by this connection's later drop.
            // （訳: 生存確認ポイントを過ぎて届いたフレームは試行の応答である。ポイントが保留していた
            // 期限切れを確定させる — 下の再送ガードに飲み込ませてはならない（再送も数える）。
            // ハートビートと同様、ここで確定した期限切れはこの接続が後で切れても復元しない。）
            if (proofOfLifePassed) {
              expiredVerdictMessage = undefined;
              expireAnswered('stream');
            }
            // 【補足】stream_gap はサーバーが「取りこぼしがあるので再同期せよ」と通知するイベント。
            // 接続を抜けてスナップショットを読み直す。lastEventId 以下は再送（既読）なので無視する。
            if (event.type === 'stream_gap') {
              gap = true;
              break;
            }
            if (event.id <= lastEventId) continue;
            lastEventId = event.id;
            gapStalls = 0;
            // A genuinely new frame is the stream certifying itself: it
            // retires the stream leg's records, and the live delivery
            // refutes whatever the transcript leg had standing. Replays and
            // gap frames do not count — only data the loop had not seen
            // before does.
            // （訳: 本当に新しいフレームはストリームが自らを証明するもの。stream leg の記録を消し、
            // ライブで届いたこと自体が transcript leg の記録も反証する。再送やギャップフレームは
            // 数えない — ループがまだ見ていないデータだけが該当する。）
            expiredVerdictMessage = undefined;
            retire('stream');
            retire('transcript');
            // 【補足】アイテム単位の履歴が既にこのイベントを含む（投影済み）なら追加しない（二重表示防止）。
            const projectedThrough =
              itemCoverageRef.current.get(itemId(event) ?? '') ?? -1;
            if (
              !itemPagesRef.current ||
              !itemContent(event) ||
              event.id > projectedThrough
            ) {
              setState((current) => ({
                ...current,
                events: mergeManagedEvents(
                  current.events,
                  [event],
                  itemPagesRef.current,
                ),
              }));
            }
            // 【補足】コンテキスト変更や、ターンの終了（完了/キャンセル/失敗/ランタイム解放）を示す
            // イベントでは、概要（状態・送信可否など）が変わるので概要を読み直す。
            if (
              event.type === 'context_changed' ||
              (provider.recovery &&
                [
                  'completed',
                  'cancelled',
                  'failed',
                  'runtime_released',
                ].includes(event.type))
            ) {
              void refreshSummary().catch((error: unknown) =>
                failed(error, 'session'),
              );
            }
          }
          if (gap) {
            try {
              const head = await snapshot(true);
              snapshotFailures = 0;
              if (head > lastEventId) {
                lastEventId = head;
                gapStalls = 0;
                retire('stream');
              } else {
                // A resync that cannot advance the cursor replays its
                // trigger identically: slow to the normal cadence, and
                // after a few stalls surface an error instead of spinning.
                // The stream answered and the durable read fulfilled, so a
                // terminal stream verdict cannot survive it — expire it
                // first, or the monotonicity guard would block the stall
                // warning below too. The stall record lives in the stream
                // leg's own slot, so re-asserting on every stall keeps the
                // banner up for the whole stall, and a resync that advances
                // the cursor retires it.
                //
                // 日本語
                // カーソルを進められない再同期は、そのきっかけを同じように繰り返すだけなので、通常の
                // 間隔に落とし、数回停滞したら空回りせずエラーを表示する。ストリームは応答し、永続読み取りも
                // 成功したので、ストリームの終端判定は残れない — 先に期限切れにしないと、単調性ガードが
                // 下の停滞警告まで阻んでしまう。停滞記録は stream leg 自身の枠に置かれるので、停滞のたびに
                // 再記録すれば停滞中ずっとバナーが出続け、カーソルを進められた再同期がそれを消す。
                expireFinal('stream');
                gapStalls += 1;
                delayMs = BASE_RETRY_DELAY_MS;
                if (gapStalls >= 3)
                  failed(
                    new StreamStallError(
                      'Managed Agent event stream is not advancing; retrying',
                    ),
                    'stream',
                  );
              }
            } catch (error) {
              // A definite-4xx snapshot is recorded but must not kill a
              // live stream: the gap simply re-detects and the read climbs
              // its own ladder.
              // （訳: 確定 4xx のスナップショットは記録するが、生きているストリームを止めてはならない。
              // ギャップは再検出されるだけで、読み取りは独自のバックオフ段を上る。）
              failed(
                error,
                error instanceof SnapshotLegError ? error.leg : 'session',
              );
              delayMs = failureRetryDelayMs(snapshotFailures++);
            }
          } else if (!abort.signal.aborted) {
            // An error-free completion is the stream leg's own success
            // evidence even when it carried nothing new: a standing
            // verdict or a transient failure on the leg cannot survive it.
            // （訳: エラー無く完了した接続は、新しいものを運ばなかったとしても stream leg 自身の成功の
            // 証拠であり、その leg の既存の判定や一時的失敗は残れない。）
            // 【補足】サーバーが SSE を正常に閉じた（例: ターン終了）ケース。概要を読み直してから
            // 基本間隔で再接続する。
            expireAnswered('stream');
            // Same policy as the gap branch: a definite answer from a
            // routine summary read is recorded, never a kill for a stream
            // that is otherwise healthy; its success retires session-leg
            // verdicts.
            // （訳: ギャップ分岐と同じ方針。定期的な概要の読み取りでの確定応答は記録するが、それ以外は
            // 健全なストリームを止める理由にはしない。成功すれば session leg の判定を消す。）
            try {
              update({
                summary: retainSummary(await readSummary(sessionId, opts)),
              });
              retire('session');
            } catch (error) {
              failed(error, 'session');
            }
            delayMs = BASE_RETRY_DELAY_MS;
          }
          failures = 0;
        } catch (error) {
          // A failed attempt is not the success the proof-of-life timer
          // credited: restore a terminal verdict it removed while the
          // attempt was still failing, so the weaker write below meets the
          // monotonicity guard and cannot permanently replace it.
          // （訳: 失敗した試行は、生存確認タイマーが認めた成功ではない。試行がまだ失敗している間に
          // タイマーが消した終端判定を復元し、下の弱い書き込みが単調性ガードに当たって、
          // 終端判定を恒久的に置き換えられないようにする。）
          if (expiredVerdictMessage !== undefined) {
            stop('stream', expiredVerdictMessage);
            expiredVerdictMessage = undefined;
          }
          // The event log's own answer is a stream-leg verdict and is
          // recorded rather than killing the loop outright: reconnects keep
          // coming on the ladder, and an advancing resync retires it.
          // （訳: イベントログ自身の応答は stream leg の判定であり、ループを即座に止めずに記録する。
          // 再接続はバックオフの段に従って続き、前進する再同期がそれを消す。）
          failed(error, 'stream');
          // Any delivered frame, or a connection that simply lived long
          // enough, proves the path healthy; only back-to-back failures
          // with nothing delivered should stretch the ladder.
          // （訳: 何かフレームが届いたか、接続が十分長く生きていれば経路は健全と言える。
          // 何も届かない連続失敗のときだけバックオフの段を伸ばす。）
          if (delivered || Date.now() - connectedAt >= BASE_RETRY_DELAY_MS)
            failures = 0;
          delayMs = failureRetryDelayMs(failures++);
        } finally {
          clearTimeout(proofOfLife);
        }
        await pause(abort.signal, delayMs);
      }
    })();
    // 【補足】ループ 2: 概要ポーリング。失敗が無ければ 3 秒ごと、失敗が続けば最大 30 秒まで
    // 間隔を延ばしながら概要を読み直す。ストリームとは独立に動くので、SSE が不調でも
    // セッションの状態表示は更新され続ける。
    void (async () => {
      let failures = 0;
      while (!abort.signal.aborted) {
        await pause(abort.signal, failureRetryDelayMs(failures));
        if (abort.signal.aborted) return;
        try {
          update({
            summary: retainSummary(await readSummary(sessionId, opts)),
          });
          retire('session');
          failures = 0;
        } catch (error) {
          // A definite answer is recorded (sticky through fail/stop) but
          // keeps this loop alive on its ladder: the summary that froze a
          // genuinely dead session stays retired only while no read ever
          // succeeds again, and a daemon restart or proxy blip heals.
          // （訳: 確定応答は記録する（fail/stop を通じて残り続ける）が、このループはバックオフの段に
          // 従って生かし続ける。本当に死んだセッションを凍結した概要は、以後どの読み取りも成功しない
          // 間だけ退役したままで、デーモンの再起動やプロキシの一時的不調なら回復する。）
          failed(error, 'session');
          failures++;
        }
      }
    })();
    return () => abort.abort();
  }, [
    provider,
    clientId,
    sessionId,
    revision,
    retainSummary,
    readSummary,
    refreshSummary,
  ]);

  // 【補足】「さらに古い履歴を読む」操作。cursorRef のカーソルで 1 ページ（100 件）取得し、
  // イベント列の先頭側に統合する。取得中に再同期でカーソルが動いた場合は、新しいカーソルで
  // 1 回だけ取り直す（allowRetry）。失敗は transcript leg の一時的エラーとして記録する。
  const loadOlder = useCallback(async () => {
    const abort = lifetime.current;
    const before = cursorRef.current;
    if (!abort || abort.signal.aborted || !sessionId || !before || loadingOlder)
      return;
    setLoadingOlder(true);
    const fetchPage = async (
      cursor: string,
      allowRetry: boolean,
    ): Promise<void> => {
      try {
        const page = await provider.getTranscript(sessionId, {
          clientId,
          before: cursor,
          limit: 100,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        // A gap resync moved the cursor while this fetch was in flight. If
        // it cleared the cursor (full-history snapshot), the page carries
        // raw events the snapshot has since assembled into items — merging
        // it would duplicate them, so discard it. If it merely slid forward
        // (a windowed gap), retry once on the new cursor instead of
        // swallowing the click.
        //
        // 日本語
        // この取得の実行中にギャップ再同期がカーソルを動かした。カーソルが消された（全履歴の
        // スナップショット）なら、このページはスナップショットが既にアイテムにまとめた生イベントを
        // 含むので、統合すると重複する — 捨てる。単に前へずれただけ（窓付きのギャップ）なら、
        // クリックを黙って捨てずに新しいカーソルで 1 回だけ取り直す。
        if (cursorRef.current !== cursor) {
          const moved = cursorRef.current;
          if (moved !== undefined && allowRetry) return fetchPage(moved, false);
          return;
        }
        cursorRef.current = page.olderCursor;
        if (page.history === 'items')
          rememberItemCoverage(itemCoverageRef.current, page);
        pagedRef.current = true;
        exhaustedRef.current = page.olderCursor === undefined;
        if (page.events.length > 0)
          pagedHeadRef.current = Math.max(
            pagedHeadRef.current ?? 0,
            ...page.events.map((event) => event.id),
          );
        // The fresh page wins over local copies on a shared id: the server
        // may have corrected (e.g. retracted) the text since.
        // （訳: 同じ ID については、取得したばかりのページが手元のコピーに勝つ。サーバーがその後
        // テキストを訂正（例: 取り消し）している可能性があるため。）
        // 【補足】ページ取得に成功したら transcript leg のエラー記録も消す（IIFE で残りを組み立てている）。
        setState((current) => ({
          ...current,
          events: mergeManagedEvents(
            page.history === 'items'
              ? withoutReplacedItemEvents(current.events, page)
              : current.events,
            page.events,
            page.history === 'items',
          ),
          olderCursor: page.olderCursor,
          ...(current.signals?.transcript
            ? {
                signals: (() => {
                  const rest = { ...current.signals };
                  delete rest.transcript;
                  return rest;
                })(),
              }
            : {}),
        }));
      } catch (error) {
        if (abort.signal.aborted) return;
        if (cursorRef.current !== cursor) {
          // The cursor moved mid-flight (a gap resync): retry once on the
          // new cursor rather than swallowing the click silently.
          // （訳: 実行中にカーソルが動いた（ギャップ再同期）。クリックを黙って捨てず、
          // 新しいカーソルで 1 回だけ取り直す。）
          const moved = cursorRef.current;
          if (moved !== undefined && allowRetry) return fetchPage(moved, false);
          return;
        }
        // A failed click is a transcript-leg read failing; record it on
        // that leg with the monotonicity guard the effect's record()
        // applies (this callback lives outside the effect closure, so it
        // mirrors the guarded write rather than calling it). A click stays
        // transient even on a definite 4xx: it is one-off evidence with no
        // ladder asking again to confirm terminality — a genuinely gone
        // session is certified by the poll loop, while a failover 404 on a
        // live session must not stick as a terminal verdict. The guard
        // still keeps anything weaker from downgrading a standing one, and
        // the next page or resync success retires it.
        //
        // 日本語
        // クリックの失敗は transcript leg の読み取り失敗なので、その leg に記録する。effect 内の
        // record() と同じ単調性ガードを適用する（このコールバックは effect のクロージャの外にあるので、
        // record() を呼ぶのではなくガード付きの書き込みを再現している）。クリックは確定 4xx でも
        // 一時的扱いのままにする: 終端性を確かめるために再度問い合わせるバックオフのループが無い
        // 一回限りの証拠だから — 本当に消えたセッションはポーリングループが証明し、生きているセッションへの
        // フェイルオーバー時の 404 を終端判定として残してはならない。ガードは引き続き既存の判定を
        // 弱い記録で格下げさせず、次のページ取得や再同期の成功がそれを消す。
        const message = error instanceof Error ? error.message : String(error);
        setState((current) => {
          if (current.signals?.transcript?.final) return current;
          return {
            ...current,
            signals: {
              ...(current.signals ?? {}),
              transcript: {
                leg: 'transcript',
                message,
                final: false,
                seq: ++seqRef.current,
              },
            },
          };
        });
      }
    };
    try {
      await fetchPage(before, true);
    } finally {
      if (!abort.signal.aborted) setLoadingOlder(false);
    }
  }, [provider, clientId, sessionId, loadingOlder]);
  const reload = useCallback(() => setRevision((current) => current + 1), []);
  // 【補足】state が別セッションのもの（切替直後でまだ effect が走っていない描画）なら空表示にする。
  const visible =
    state.sessionId === sessionId
      ? state
      : { events: [], loading: Boolean(sessionId) };
  const entries = Object.values(visible.signals ?? {});
  // The displayed sticky is the standing verdict of the most specific
  // authority that currently has one: a blip on a less specific leg never
  // displaces it — it leaves only when its own leg heals (or a more
  // specific authority also goes terminal).
  // （訳: 表示する「停止理由」は、現在終端判定を持つ中で最も具体的な権威（stream > transcript >
  // session の順）のもの。具体性の低い leg の一時的な不調がそれを押しのけることはなく、
  // 自分の leg が回復したとき（またはより具体的な権威も終端になったとき）にだけ消える。）
  const standing = (['stream', 'transcript', 'session'] as const)
    .map((leg) => entries.find((entry) => entry.final && entry.leg === leg))
    .find((entry) => entry !== undefined);
  // Between live records the newest booking wins the field: the latest
  // failure is the freshest evidence of what is broken, and a healed leg's
  // record is deleted outright rather than merely outranked.
  // （訳: 生きている記録同士では、最も新しく記録されたものが表示枠を取る。最新の失敗こそ何が
  // 壊れているかの最も新しい証拠であり、回復した leg の記録は順位を下げるのではなく削除される。）
  // 【補足】最新の記録が終端判定なら error は出さない（stoppedReason 側で表示されるため）。
  const newest = entries.sort((a, b) => b.seq - a.seq)[0];
  return {
    ...visible,
    stoppedReason: standing?.message,
    stoppedLeg: standing?.leg,
    error: newest?.final ? undefined : newest?.message,
    loadingOlder,
    loadOlder,
    reload,
    refreshSummary,
    applyTitle,
  };
}
