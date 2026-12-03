// 【補足】このファイルの役割: Web Shell の「セッション一覧キャッシュ」の中核。デーモンクライアント
// （DaemonClient）ごとに 1 つの SessionCatalogStore を持ち（getSessionCatalogStore）、次を担う:
// 1. 一覧ページの取得結果をクエリ（ワークスペース + 一覧条件）ごとにキャッシュし、購読者へ通知
// 2. リクエストの優先度付きキュー（interactive > initial > poll）と同時実行数制限
// 3. 無効化（invalidate）→ 再取得、定期ポーリング、エラー時の再試行、購読者ゼロ後の一定時間保持
// 4. ライブ状態（workspace-session-live-state.ts がポーリング）の反映: 実行中フラグ等を一覧行に合成
// 5. 楽観的更新（patchSession）、確定前の仮タイトル、ピン留めの即時反映
// React からは session-catalog-hooks.ts のフック経由で使われる（useSyncExternalStore の外部ストア）。
// 設計の鍵は「revision（版番号）」: 無効化のたびに desiredRevision を上げ、取得結果は開始時の
// revision と比べて古ければ捨てる。これで取得中に起きた変更を古い応答が上書きしないようにしている。
import {
  DaemonUnavailableError,
  isDaemonUnavailableError,
} from '../daemon/availability.js';
import type {
  DaemonClient,
  DaemonSessionLiveState,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';

// 【補足】一覧 API の呼び方の種類。'legacy' は現在のワークスペースのクライアント API
// （client.listSessionsPage 相当）、'qualified' はワークスペース cwd を明示する API
// （client.workspaceByCwd(cwd) 経由）【推測】。キャッシュキーにも含まれる。
export type SessionCatalogRouteKind = 'legacy' | 'qualified';

// 【補足】キャッシュの単位となるクエリ。同じ内容なら getSessionCatalogQueryKey が同じキーを返す。
export interface SessionCatalogQuery {
  routeKind: SessionCatalogRouteKind;
  workspaceCwd: string;
  options: DaemonSessionListPageOptions;
}

// 【補足】購読者に渡すスナップショット（イミュータブル。変化のたびに新しいオブジェクトになる）。
// - page: 取得済みの一覧ページ（未取得なら undefined）
// - loading: 取得中か
// - stale: 内容が最新とは限らない（無効化済み・取得失敗後・未取得）
// - error: 直近の取得エラー
// - updatedAt: 最後にページを受け取った時刻
export interface SessionCatalogSnapshot {
  page?: DaemonSessionListPage;
  loading: boolean;
  stale: boolean;
  error?: Error;
  updatedAt?: number;
}

export interface SessionCatalogSubscriptionOptions {
  autoLoad?: boolean;
  maxAgeMs?: number;
  pollIntervalMs?: number;
}

// 【補足】リクエストの優先度。interactive（ユーザー操作起因）> initial（初回・回復）> poll（定期）。
type RequestPriority = 'interactive' | 'initial' | 'poll';

interface Subscriber {
  listener: () => void;
  autoLoad: boolean;
  pollIntervalMs?: number;
}

// 【補足】refresh()/loadOnce() で「revision 以上の版のページが届くまで待つ」呼び出し元。
// Promise の resolve/reject を保持しておき、条件を満たすページ（または失敗）で解決する。
interface Waiter {
  revision: number;
  liveStateCoordinated: boolean;
  resolve: (page: DaemonSessionListPage) => void;
  reject: (error: Error) => void;
}

// 【補足】リクエストキューの 1 件。priority（数値が小さいほど優先）→ sequence（先着順）で並ぶ。
// background は「同時実行数を絞る背景リクエスト」か。staged があるジョブは、取得結果をキャッシュへ
// 反映せず呼び出し元（stageWorkspaceRefresh）に返すだけの「準備のみ」取得。
interface QueueJob {
  entry: CatalogEntry;
  priority: number;
  background: boolean;
  sequence: number;
  staged?: {
    revision: number;
    resolve: (page: DaemonSessionListPage) => void;
    reject: (error: Error) => void;
  };
}

// 【補足】キャッシュの 1 エントリ（クエリ 1 つ分）の内部状態。
// - desiredRevision: 欲しい版。無効化のたびに +1
// - acceptedRevision: 反映済みページの版。desired と比べて古ければ再取得が必要
// - runningRevision / runningPromise / runningStaged: 実行中リクエストの版・Promise・準備のみか
// - queuedJob: キュー待ちのジョブ（1 エントリにつき最大 1 つ）
// - trailingPriority / trailingBackground: 実行中に追加要求が来たとき、完了後に続けて行う再取得
// - waiters: 特定の版を待っている呼び出し元
// - retryAt: エラー後、この時刻までは背景リクエストを控える
// - invalidated: 無効化されたが未再取得
// - pollTimer / nextPollAt: 定期ポーリングのタイマー
// - cleanupTimer: 購読者ゼロになってから一定時間後にエントリを破棄するタイマー
interface CatalogEntry {
  key: string;
  query: SessionCatalogQuery;
  snapshot: SessionCatalogSnapshot;
  subscribers: Set<Subscriber>;
  desiredRevision: number;
  acceptedRevision: number;
  runningRevision?: number;
  runningPromise?: Promise<void>;
  runningStaged?: boolean;
  queuedJob?: QueueJob;
  trailingPriority?: number;
  trailingBackground?: boolean;
  waiters: Waiter[];
  retryAt?: number;
  invalidated: boolean;
  pollTimer?: ReturnType<typeof setTimeout>;
  nextPollAt?: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

interface StagedCatalogPage {
  key: string;
  revision: number;
  page: DaemonSessionListPage;
}

// 【補足】stageWorkspaceRefresh() が返す「ワークスペース全エントリ分の準備済みページ」。
// commitWorkspaceRefresh() に渡すと、版が古くなっていなければまとめて反映される。
// complete は対象の全エントリについて準備できたか。
export interface StagedWorkspaceSessionCatalog {
  workspaceCwd: string;
  pages: StagedCatalogPage[];
  complete: boolean;
}

const PRIORITY: Record<RequestPriority, number> = {
  interactive: 0,
  initial: 1,
  poll: 2,
};

// 【補足】主要な時間定数:
// - ERROR_RETRY_MS: 取得失敗後、背景の再取得を控える時間（30 秒）
// - RETENTION_MS: 購読者がいなくなってもキャッシュを保持する時間（30 秒。画面を行き来しても再取得不要に）
// - TRAILING_REFRESH_MS: 作成・送信直後などに、少し遅らせて追加の再取得を行うまでの時間（2 秒）
export const SESSION_CATALOG_ERROR_RETRY_MS = 30_000;
export const SESSION_CATALOG_RETENTION_MS = 30_000;
export const SESSION_CATALOG_TRAILING_REFRESH_MS = 2_000;

const EMPTY_SNAPSHOT: SessionCatalogSnapshot = {
  loading: false,
  stale: true,
};

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

// 【補足】クエリを一意な文字列キーに変換する。プロパティを固定順の配列にしてから JSON 化するのは、
// オブジェクトのキー順や「省略」と「既定値」の差でキーが変わらないようにするため
// （例: sortBy 省略と 'updatedAt' 指定は同じキーになる）。
export function getSessionCatalogQueryKey(query: SessionCatalogQuery): string {
  const options = query.options;
  return JSON.stringify([
    query.routeKind,
    query.workspaceCwd,
    options?.sortBy ?? 'updatedAt',
    options?.pageSize ?? null,
    options?.cursor ?? null,
    options?.archiveState ?? null,
    options?.view ?? null,
    options?.group ?? null,
    options?.parentSessionId ?? null,
    options?.sourceType ?? null,
    options?.sourceId ?? null,
    options?.liveOnly ?? null,
  ]);
}

function hasAutoLoadSubscriber(entry: CatalogEntry): boolean {
  return Array.from(entry.subscribers).some(
    (subscriber) => subscriber.autoLoad,
  );
}

// Mirrors the server's getSummaryActivityTime: activity is updatedAt with a
// createdAt lower bound fallback, and an unparsable stamp sorts last.
// （サーバーの getSummaryActivityTime と同じ規則。活動時刻は updatedAt で、無ければ下限として createdAt を使い、
// 解析できない時刻は最後に並ぶ（0 扱い））
function getSessionActivityTime(session: DaemonSessionSummary): number {
  const time = Date.parse(session.updatedAt ?? session.createdAt ?? '');
  return Number.isFinite(time) ? time : 0;
}

// 【補足】並べ替え用の比較関数（Java の Comparator.compare と同じく負/0/正を返す）。
// organized ビューではピン留めを先頭に、次に活動時刻の新しい順、最後にセッション ID で順序を安定させる。
function compareSessionsByActivity(
  organized: boolean,
  a: DaemonSessionSummary,
  b: DaemonSessionSummary,
): number {
  if (organized) {
    const byPinned = Number(b.isPinned === true) - Number(a.isPinned === true);
    if (byPinned !== 0) return byPinned;
  }
  const byTime = getSessionActivityTime(b) - getSessionActivityTime(a);
  if (byTime !== 0) return byTime;
  return a.sessionId.localeCompare(b.sessionId);
}

// Only cursor-less, non-archived pages own an activity reorder: an archived
// page never accepts a live activity stamp, and a cursored page's rows are
// fenced by the cursor boundary, so a fresher row belongs to an earlier page.
// （活動時刻による並べ替えを担うのは、カーソル無し（＝1 ページ目）かつ非アーカイブのページだけ。
// アーカイブのページはライブな活動時刻を受け付けず、カーソル付きページの行はカーソル境界で区切られて
// いるので、より新しくなった行は前のページに属するはずだからである）
function ownsActivityReorder(entry: CatalogEntry): boolean {
  return (
    entry.query.options.archiveState !== 'archived' &&
    entry.query.options.cursor === undefined
  );
}

// 【補足】2 つのライブ状態スナップショットの内容比較。同じなら通知や再描画を省ける。
// backgroundTurn はオブジェクトなので JSON 文字列で比較している。
function liveSessionSnapshotsEqual(
  previous: ReadonlyMap<string, DaemonSessionLiveState>,
  next: ReadonlyMap<string, DaemonSessionLiveState>,
): boolean {
  if (previous.size !== next.size) return false;
  for (const [sessionId, session] of next) {
    const prior = previous.get(sessionId);
    if (
      !prior ||
      prior.clientCount !== session.clientCount ||
      prior.hasActivePrompt !== session.hasActivePrompt ||
      prior.activeWorkState !== session.activeWorkState ||
      prior.hasRunningBackgroundTasks !== session.hasRunningBackgroundTasks ||
      JSON.stringify(prior.backgroundTurn) !==
        JSON.stringify(session.backgroundTurn) ||
      prior.isWaitingForPermission !== session.isWaitingForPermission ||
      prior.isWaitingForUserQuestion !== session.isWaitingForUserQuestion ||
      prior.hasTurnError !== session.hasTurnError ||
      prior.updatedAt !== session.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

// 【補足】購読者が指定したポーリング間隔のうち最小値（＝最も頻繁な要求）を採用する。誰も指定しなければ undefined。
function getPollInterval(entry: CatalogEntry): number | undefined {
  let interval: number | undefined;
  for (const subscriber of entry.subscribers) {
    const candidate = subscriber.pollIntervalMs;
    if (candidate === undefined || candidate <= 0) continue;
    interval =
      interval === undefined ? candidate : Math.min(interval, candidate);
  }
  return interval;
}

// 【補足】セッション一覧キャッシュ本体のクラス。主なフィールド:
// - entries: クエリキー → キャッシュエントリ
// - queue / activeRequests / activeBackgroundRequests: リクエストキューと同時実行数の管理
// - liveState*: ライブ状態ポーリングの参照カウント・更新要求・起床ハンドラー・活動記録・連続失敗数
// - liveSession*: ワークスペースごとのライブ状態スナップショットと、その版番号・リスナー
// - paused: デーモン利用不可などで全取得を一時停止中か
export class SessionCatalogStore {
  private readonly entries = new Map<string, CatalogEntry>();
  /**
   * Prompt-derived titles for sessions whose rename has not landed yet.
   * Applied to every published page so periodic and in-flight catalog reads
   * cannot surface the session-id fallback first.
   *
   * 日本語
   * 名前変更がまだ確定していないセッションの、プロンプトから作った仮タイトル（ワークスペース → セッション ID → 名前）。
   * 公開するすべてのページに適用するので、定期取得や取得中の一覧読み込みが先にセッション ID による
   * 代替表示を出してしまうことがない。
   */
  private readonly pendingSessionTitles = new Map<
    string,
    Map<string, string>
  >();
  private readonly queue: QueueJob[] = [];
  private readonly trailingRefreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly liveStateWorkspaceUsers = new Map<string, number>();
  private readonly liveStateWorkspaceRefreshRequests = new Map<
    string,
    'interactive' | 'invalidated'
  >();
  private readonly liveStateWakeHandlers = new Set<
    (workspaceCwd: string, bypassRetry?: boolean) => void
  >();
  private liveStateActivitySequence = 0;
  private readonly liveStatePendingActivity = new Map<
    string,
    Map<string, number>
  >();
  private readonly liveStateFailureStreaks = new Map<string, number>();
  private liveSessionRevision = 0;
  private readonly liveSessionRevisions = new Map<string, number>();
  private readonly liveSessionRequestTimes = new Map<string, number>();
  private readonly liveSessionsByWorkspace = new Map<
    string,
    ReadonlyMap<string, DaemonSessionLiveState>
  >();
  private readonly liveSessionListeners = new Map<string, Set<() => void>>();
  private readonly liveSessionObservationListeners = new Map<
    string,
    Set<() => void>
  >();
  private activeRequests = 0;
  private activeBackgroundRequests = 0;
  private queueSequence = 0;
  private visibilityListening = false;
  private paused = false;

  // 【補足】`private readonly client` はコンストラクター引数をそのままフィールドにする TS の省略記法
  // （パラメータープロパティ）。Java でいう this.client = client; を自動で行う。
  constructor(private readonly client: DaemonClient) {}

  // 【補足】全取得の一時停止/再開。停止時は遅延再取得タイマーとポーリングタイマーを止める。
  // 再開時は購読者のいるエントリごとに、ライブ状態ありならライブ状態の即時更新を、
  // 無ければ（自動読込/ポーリング対象なら）一覧の再取得を要求してキューを流す。
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      for (const timer of this.trailingRefreshTimers.values())
        clearTimeout(timer);
      this.trailingRefreshTimers.clear();
    }
    for (const entry of this.entries.values()) {
      this.clearPollTimer(entry);
      if (paused || entry.subscribers.size === 0) continue;
      entry.retryAt = undefined;
      if (this.isWorkspaceLiveStateEnabled(entry.query.workspaceCwd)) {
        this.requestLiveStateRefresh(entry.query.workspaceCwd, 'interactive');
      } else if (
        hasAutoLoadSubscriber(entry) ||
        getPollInterval(entry) !== undefined
      ) {
        // Recovery must not reuse a read started before the outage.
        // （回復時に、障害前に開始した読み込みの結果を使い回してはならない。版を上げて古い結果を無効にする）
        if (entry.runningRevision !== undefined) entry.desiredRevision += 1;
        this.requestBackground(entry, 'initial');
      }
    }
    if (!paused) this.drainQueue();
  }

  getSnapshot(query: SessionCatalogQuery): SessionCatalogSnapshot {
    return this.getOrCreateEntry(query).snapshot;
  }

  /**
   * Reads a display name the catalog already holds for a session, scheduling
   * nothing. A history session's name exists only here — neither the load
   * response nor the metadata events carry it — so the header seeds the title
   * from this cache instead of waiting for a round-trip.
   *
   * 日本語
   * キャッシュ済みの一覧が既に持っているセッションの表示名を読む（何もスケジュールしない）。
   * 履歴セッションの名前はここにしか無い（load の応答にもメタデータイベントにも含まれない）ので、
   * ヘッダーは往復通信を待たずにこのキャッシュからタイトルの初期値を得る。
   * 【補足】同じワークスペースの複数エントリに名前があれば、updatedAt が最も新しいものを採用する。
   */
  peekSessionDisplayName(
    sessionId: string,
    workspaceCwd: string | undefined,
  ): string | undefined {
    if (!workspaceCwd) return undefined;
    let displayName: string | undefined;
    let updatedAt = -Infinity;
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      const name = entry.snapshot.page?.sessions.find(
        // A page can hold sessions from another workspace (the daemon merges
        // live runtime state), so match the row's workspace too, not just the
        // entry's.
        // （ページには別ワークスペースのセッションが入りうる（デーモンがライブなランタイム状態を合成するため）
        // ので、エントリのワークスペースだけでなく行のワークスペースも照合する）
        (session) =>
          session.sessionId === sessionId &&
          (!session.workspaceCwd || session.workspaceCwd === workspaceCwd),
      )?.displayName;
      const candidateUpdatedAt = entry.snapshot.updatedAt ?? 0;
      if (name?.trim() && candidateUpdatedAt >= updatedAt) {
        displayName = name;
        updatedAt = candidateUpdatedAt;
      }
    }
    return displayName;
  }

  getEmptySnapshot(): SessionCatalogSnapshot {
    return EMPTY_SNAPSHOT;
  }

  // 【補足】「このワークスペースのライブ状態をポーリングしている」ことを参照カウントで登録する。
  // workspace-session-live-state.ts のポーリングループが開始時に呼び、戻り値の関数で解放する。
  // 登録中は一覧の定期ポーリングを止め、ライブ状態ループに更新を任せる（isWorkspaceLiveStateEnabled）。
  // 最後の参照が解放されたら、ライブ状態関連の情報を消し、一覧側のポーリング・再取得に戻す。
  retainWorkspaceLiveState(workspaceCwd: string): () => void {
    this.liveStateWorkspaceUsers.set(
      workspaceCwd,
      (this.liveStateWorkspaceUsers.get(workspaceCwd) ?? 0) + 1,
    );
    return () => {
      const remaining =
        (this.liveStateWorkspaceUsers.get(workspaceCwd) ?? 1) - 1;
      if (remaining > 0)
        this.liveStateWorkspaceUsers.set(workspaceCwd, remaining);
      else {
        this.liveStateWorkspaceUsers.delete(workspaceCwd);
        // React releases the old view before retaining its same-commit
        // replacement. Let that handoff keep the authoritative snapshot.
        // （React は同じコミット内で、新しいビューが参照登録する前に古いビューを解放する。その引き継ぎで
        // 確定済みのスナップショットが失われないようにする）
        // 【補足】queueMicrotask で後片付けを現在の同期処理の直後まで遅らせ、その間に再登録されていれば何もしない。
        queueMicrotask(() => {
          if (this.liveStateWorkspaceUsers.has(workspaceCwd)) return;
          this.liveStateWorkspaceRefreshRequests.delete(workspaceCwd);
          this.liveStatePendingActivity.delete(workspaceCwd);
          this.liveStateFailureStreaks.delete(workspaceCwd);
          this.clearLiveSessions(workspaceCwd);
          for (const entry of this.entries.values()) {
            if (entry.query.workspaceCwd !== workspaceCwd) continue;
            this.resetPollSchedule(entry);
            if (entry.waiters.length > 0) {
              entry.desiredRevision += 1;
              if (entry.queuedJob?.staged) this.removeQueuedJob(entry);
              this.ensureScheduled(entry, PRIORITY.interactive, false);
            } else if (
              entry.subscribers.size > 0 &&
              (entry.invalidated ||
                (hasAutoLoadSubscriber(entry) &&
                  (entry.snapshot.page === undefined || entry.snapshot.stale)))
            ) {
              this.requestBackground(entry, 'initial');
            }
          }
        });
      }
    };
  }

  isWorkspaceLiveStateEnabled(workspaceCwd: string): boolean {
    return this.liveStateWorkspaceUsers.has(workspaceCwd);
  }

  // 【補足】溜まっている更新要求の種類を取り出して消す（無ければ undefined）。
  consumeWorkspaceLiveStateRefreshRequest(
    workspaceCwd: string,
  ): 'interactive' | 'invalidated' | undefined {
    const kind = this.liveStateWorkspaceRefreshRequests.get(workspaceCwd);
    if (kind !== undefined) {
      this.liveStateWorkspaceRefreshRequests.delete(workspaceCwd);
    }
    return kind;
  }

  // 【補足】ライブ状態ループを「今すぐポーリングして」と起こすハンドラーを登録する。
  // bypassRetry=true なら失敗後の待機時間も無視させる。戻り値は登録解除関数。
  onLiveStateWake(
    handler: (workspaceCwd: string, bypassRetry?: boolean) => void,
  ): () => void {
    this.liveStateWakeHandlers.add(handler);
    return () => {
      this.liveStateWakeHandlers.delete(handler);
    };
  }

  requestWorkspaceLiveStateRefresh(workspaceCwd: string): void {
    if (!this.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
    this.requestLiveStateRefresh(workspaceCwd, 'interactive');
  }

  // 【補足】セッションの活動（ターン完了など）を連番付きで記録し、ライブ状態ループを起こす。
  // 次のライブ状態応答でその行の updatedAt が反映されれば resolveSessionActivity で解消される。
  // 呼び出し元: session-catalog-hooks.ts の useSessionCatalogController().turnCompleted。
  recordSessionActivity(workspaceCwd: string, sessionId: string): void {
    if (!this.isWorkspaceLiveStateEnabled(workspaceCwd)) return;
    let pending = this.liveStatePendingActivity.get(workspaceCwd);
    if (!pending) {
      pending = new Map();
      this.liveStatePendingActivity.set(workspaceCwd, pending);
    }
    pending.set(sessionId, ++this.liveStateActivitySequence);
    for (const handler of this.liveStateWakeHandlers) handler(workspaceCwd);
  }

  // 【補足】未解消の活動記録のコピーを返す（ライブ状態リクエスト送信前に取る）。
  snapshotSessionActivity(
    workspaceCwd: string,
  ): ReadonlyMap<string, number> | undefined {
    const pending = this.liveStatePendingActivity.get(workspaceCwd);
    if (!pending || pending.size === 0) return undefined;
    return new Map(pending);
  }

  resolveSessionActivity(
    workspaceCwd: string,
    sessionId: string,
    sequence: number,
  ): void {
    const pending = this.liveStatePendingActivity.get(workspaceCwd);
    // A completion recorded while the settling request was in flight bumps
    // the sequence; that newer pending entry must survive this settle.
    // （確定用リクエストの送信中に記録された完了は連番を進める。そのより新しい保留エントリは、
    // 今回の確定で消してはならない）
    if (pending?.get(sessionId) !== sequence) return;
    pending.delete(sessionId);
    if (pending.size === 0) this.liveStatePendingActivity.delete(workspaceCwd);
  }

  // 【補足】ライブ状態ループへの更新要求を記録する。'interactive' は 'invalidated' より強く、
  // 既に interactive が溜まっていれば弱い要求で上書きしない。interactive のときだけ即座にループを起こす
  // （invalidated は次の定期 tick でクールダウン付きで処理される）。
  private requestLiveStateRefresh(
    workspaceCwd: string,
    kind: 'interactive' | 'invalidated',
    bypassRetry = false,
  ): void {
    if (
      kind !== 'interactive' &&
      this.liveStateWorkspaceRefreshRequests.get(workspaceCwd) === 'interactive'
    ) {
      return;
    }
    this.liveStateWorkspaceRefreshRequests.set(workspaceCwd, kind);
    if (kind === 'interactive') {
      for (const handler of this.liveStateWakeHandlers) {
        handler(workspaceCwd, bypassRetry);
      }
    }
  }

  // 【補足】クエリの変化通知を購読する（useSyncExternalStore の subscribe から呼ばれる）。手順:
  // 1. エントリを取得/作成し、保留中の破棄タイマーがあれば取り消す
  // 2. 購読者を登録。保持中のページが maxAgeMs より古ければ「期限切れ」とみなす
  // 3. ライブ状態が有効なワークスペースなら、ページ未取得/古い/期限切れのときライブ状態ループに即時更新を要求
  // 4. 無効なら、無効化済みや自動読込が必要な場合に一覧の背景取得を要求
  // 戻り値（購読解除関数）では、最後の購読者が抜けたらポーリング停止・背景ジョブ取り消し・破棄予約を行う。
  subscribe(
    query: SessionCatalogQuery,
    listener: () => void,
    options: SessionCatalogSubscriptionOptions = {},
  ): () => void {
    const entry = this.getOrCreateEntry(query);
    if (entry.cleanupTimer !== undefined) {
      clearTimeout(entry.cleanupTimer);
      entry.cleanupTimer = undefined;
    }
    const subscriber: Subscriber = {
      listener,
      autoLoad: options.autoLoad === true,
      ...(options.pollIntervalMs !== undefined
        ? { pollIntervalMs: options.pollIntervalMs }
        : {}),
    };
    entry.subscribers.add(subscriber);
    const liveStateEnabled = this.isWorkspaceLiveStateEnabled(
      query.workspaceCwd,
    );
    const retainedPageExpired =
      subscriber.autoLoad &&
      options.maxAgeMs !== undefined &&
      entry.snapshot.page !== undefined &&
      (entry.snapshot.updatedAt === undefined ||
        Date.now() - entry.snapshot.updatedAt >= options.maxAgeMs);
    if (
      liveStateEnabled &&
      (entry.snapshot.page === undefined ||
        entry.snapshot.stale ||
        retainedPageExpired)
    ) {
      this.requestLiveStateRefresh(query.workspaceCwd, 'interactive');
    }
    this.updateVisibilityListener();
    this.resetPollSchedule(entry);

    if (
      !liveStateEnabled &&
      (entry.invalidated ||
        (subscriber.autoLoad &&
          (entry.snapshot.page === undefined || entry.snapshot.stale)) ||
        retainedPageExpired)
    ) {
      this.requestBackground(entry, 'initial');
    }

    return () => {
      entry.subscribers.delete(subscriber);
      if (entry.subscribers.size === 0) {
        this.clearPollTimer(entry);
        if (entry.queuedJob?.background && entry.waiters.length === 0) {
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
        this.scheduleCleanup(entry);
      } else {
        this.resetPollSchedule(entry);
      }
      this.updateVisibilityListener();
    };
  }

  // 【補足】必ず新しく取得したページを返す（キャッシュがあっても再取得を待つ）。
  async refresh(
    query: SessionCatalogQuery,
    options: { interactive?: boolean } = {},
  ): Promise<DaemonSessionListPage> {
    return this.requestFresh(
      this.getOrCreateEntry(query),
      options.interactive === true,
    );
  }

  // 【補足】1 回だけページを取得して返す（購読はしない）。
  // - fresh でなく、新鮮なキャッシュがあればそれを即返す
  // - 一時停止中なら DaemonUnavailableError を投げる
  // - fresh でなく、同じエントリの取得が実行中/キュー待ちなら、それに相乗りして待つ（重複リクエストを避ける）
  // - それ以外は新規に取得
  // 終了後、購読者がいなければエントリの破棄を予約する。
  async loadOnce(
    query: SessionCatalogQuery,
    options: { fresh?: boolean } = {},
  ): Promise<DaemonSessionListPage> {
    const entry = this.getOrCreateEntry(query);
    if (
      options.fresh !== true &&
      entry.snapshot.page &&
      !entry.snapshot.stale
    ) {
      return entry.snapshot.page;
    }
    if (this.paused) throw new DaemonUnavailableError();
    let request: Promise<DaemonSessionListPage>;
    const reusableRunningRequest =
      entry.runningRevision !== undefined &&
      entry.snapshot.loading &&
      !entry.runningStaged;
    const reusableQueuedRequest = entry.queuedJob && !entry.queuedJob.staged;
    if (
      options.fresh !== true &&
      (reusableRunningRequest || reusableQueuedRequest)
    ) {
      request = this.createWaiter(entry, entry.desiredRevision, false);
      if (entry.queuedJob || entry.runningRevision !== entry.desiredRevision) {
        this.ensureScheduled(entry, PRIORITY.interactive, false);
      }
    } else {
      request = this.requestFresh(entry);
    }
    try {
      return await request;
    } finally {
      if (entry.subscribers.size === 0) this.scheduleCleanup(entry);
    }
  }

  // 【補足】ワークスペースの全エントリを無効化する（セッション作成・削除・名前変更などの後に呼ばれる）。
  // 各エントリの desiredRevision を上げて stale にし、再取得をスケジュールする。
  // - ライブ状態が有効: 再取得はライブ状態ループの照合に任せ、ここでは背景ジョブを取り消すだけ
  //   （ただし照合では解決できない待機者がいれば本物のジョブを入れる）
  // - 無効: 待機者や購読者がいれば再取得をキューに入れる。background かつタブ非表示なら、
  //   今は取得せず次回表示時のポーリングに回す（nextPollAt を現在時刻にする）
  invalidateWorkspace(
    workspaceCwd: string,
    options: { background?: boolean; interactive?: boolean } = {},
  ): void {
    const background = options.background === true;
    const hidden = this.isHidden();
    const liveStateEnabled = this.isWorkspaceLiveStateEnabled(workspaceCwd);
    if (liveStateEnabled) {
      this.requestLiveStateRefresh(
        workspaceCwd,
        options.interactive === true ? 'interactive' : 'invalidated',
        options.interactive === true,
      );
    }
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      entry.desiredRevision += 1;
      entry.invalidated = true;
      entry.retryAt = undefined;
      this.setSnapshot(entry, { ...entry.snapshot, stale: true });
      if (background && hidden) entry.nextPollAt = Date.now();
      if (liveStateEnabled) {
        if (entry.queuedJob?.background) {
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
        // Non-coordinated waiters (e.g. a pre-live `loadOnce` still in
        // flight) can never be resolved by the live-state reconcile path,
        // and their presence blocks `stageWorkspaceRefresh` for the whole
        // workspace — schedule a real job so they settle.
        // （ライブ状態と連携しない待機者（例: ライブ状態有効化前に始まり、まだ実行中の `loadOnce`）は、
        // ライブ状態の照合経路では決して解決されず、しかもその存在がワークスペース全体の
        // `stageWorkspaceRefresh` を妨げる。そこで本物のジョブをスケジュールして解決させる）
        if (entry.waiters.some((waiter) => !waiter.liveStateCoordinated)) {
          this.ensureScheduled(entry, PRIORITY.interactive, false);
        }
        continue;
      }
      if (entry.waiters.length > 0) {
        this.ensureScheduled(entry, PRIORITY.interactive, false);
      } else if (entry.subscribers.size > 0 && (!background || !hidden)) {
        this.ensureScheduled(
          entry,
          background ? PRIORITY.initial : PRIORITY.interactive,
          background,
        );
      }
    }
  }

  // 【補足】キャッシュ済みの全ページで、該当セッション行の一部フィールドを書き換える（楽観的更新）。
  // 型 Partial<Omit<T, 'a' | 'b'>> は「T から a, b を除き、残りを全部省略可能にした型」。
  // 識別子（sessionId/workspaceCwd）は書き換えさせないための型制約。
  patchSession(
    workspaceCwd: string,
    sessionId: string,
    patch: Partial<Omit<DaemonSessionSummary, 'sessionId' | 'workspaceCwd'>>,
  ): void {
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd || !entry.snapshot.page) {
        continue;
      }
      let changed = false;
      const sessions = entry.snapshot.page.sessions.map((session) => {
        if (
          session.workspaceCwd !== workspaceCwd ||
          session.sessionId !== sessionId
        ) {
          return session;
        }
        changed = true;
        return { ...session, ...patch };
      });
      if (!changed) continue;
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: { ...entry.snapshot.page, sessions },
      });
    }
  }

  /**
   * Record a prompt-derived title for a session whose rename is still in
   * flight. Every subsequent page (poll, in-flight load, live merge) gets the
   * title until the daemon reports a real custom title, so no read can publish
   * the session-id fallback first.
   *
   * 日本語
   * 名前変更がまだ処理中のセッションについて、プロンプトから作った仮タイトルを記録する。以後のすべての
   * ページ（ポーリング、取得中の読み込み、ライブ状態の合成）は、デーモンが本物のカスタムタイトルを報告するまで
   * このタイトルを得るので、どの読み込みも先にセッション ID の代替表示を公開することがない。
   * 【補足】setSnapshot に同じスナップショットを渡すと、仮タイトルを適用し直した版が公開される。
   */
  setPendingSessionTitle(
    workspaceCwd: string,
    sessionId: string,
    displayName: string,
  ): void {
    let pending = this.pendingSessionTitles.get(workspaceCwd);
    if (!pending) {
      pending = new Map();
      this.pendingSessionTitles.set(workspaceCwd, pending);
    }
    pending.set(sessionId, displayName);
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      this.setSnapshot(entry, entry.snapshot);
    }
  }

  /**
   * Drop a pending prompt title once a real rename lands (or the session is
   * closed), so a later catalog page cannot revive the provisional label.
   *
   * 日本語
   * 本物の名前変更が確定したら（またはセッションが閉じられたら）、保留中のプロンプト由来タイトルを捨てる。
   * 後から来る一覧ページが仮のラベルを復活させないようにするため。
   */
  clearPendingSessionTitle(workspaceCwd: string, sessionId: string): void {
    const pending = this.pendingSessionTitles.get(workspaceCwd);
    if (!pending?.delete(sessionId)) return;
    if (pending.size === 0) this.pendingSessionTitles.delete(workspaceCwd);
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd) continue;
      this.setSnapshot(entry, entry.snapshot);
    }
  }

  /**
   * Apply a pin toggle optimistically to every loaded page of the workspace,
   * so the store owns the optimistic state's lifetime (the R5-1 fix
   * direction). Pinned-view pages gain or lose the row; every other page
   * patches it in place. Because the toggle lands in the page data itself,
   * later local writes (`patchSession`, `applyLiveState`) churn around it
   * without dropping it, and only an authoritative refetch replaces it.
   * Rolling back is the same operation with the opposite target.
   *
   * 日本語
   * ピン留めの切り替えを、ワークスペースの読み込み済みの全ページに楽観的に適用する。こうすることで
   * 楽観的状態の寿命をストアが管理する（R5-1 の修正方針）。ピン留めビュー（group === 'pinned'）のページでは
   * 行を追加/削除し、それ以外のページではその場で行を書き換える。切り替えがページデータそのものに入るので、
   * 後のローカル書き込み（`patchSession`、`applyLiveState`）はそれを消さずに周りを更新し、確定した再取得だけが
   * それを置き換える。元に戻す（ロールバック）のは、逆の状態を指定した同じ操作である。
   */
  applySessionPinToggle(
    workspaceCwd: string,
    session: DaemonSessionSummary,
    toggle: { pinned: boolean; pinnedAt?: string },
  ): void {
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd || !entry.snapshot.page) {
        continue;
      }
      const page = entry.snapshot.page;
      const carriesRow = (candidate: DaemonSessionSummary): boolean =>
        candidate.workspaceCwd === workspaceCwd &&
        candidate.sessionId === session.sessionId;
      if (entry.query.options.group === 'pinned') {
        if (toggle.pinned) {
          const pinnedSession: DaemonSessionSummary = {
            ...session,
            workspaceCwd,
            isPinned: true,
            ...(toggle.pinnedAt !== undefined
              ? { pinnedAt: toggle.pinnedAt }
              : {}),
          };
          const exists = page.sessions.some(carriesRow);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            page: {
              ...page,
              sessions: exists
                ? page.sessions.map((candidate) =>
                    carriesRow(candidate) ? pinnedSession : candidate,
                  )
                : [...page.sessions, pinnedSession],
            },
          });
        } else if (page.sessions.some(carriesRow)) {
          this.setSnapshot(entry, {
            ...entry.snapshot,
            page: {
              ...page,
              sessions: page.sessions.filter(
                (candidate) => !carriesRow(candidate),
              ),
            },
          });
        }
        continue;
      }
      if (!page.sessions.some(carriesRow)) continue;
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: {
          ...page,
          sessions: page.sessions.map((candidate) => {
            if (!carriesRow(candidate)) return candidate;
            const next: DaemonSessionSummary = {
              ...candidate,
              isPinned: toggle.pinned,
            };
            if (toggle.pinned) {
              if (toggle.pinnedAt !== undefined) {
                next.pinnedAt = toggle.pinnedAt;
              }
            } else {
              delete next.pinnedAt;
            }
            return next;
          }),
        },
      });
    }
  }

  // 【補足】以下はライブ状態スナップショットの読み取り用アクセサ（session-catalog-hooks.ts が使う）。
  // revision は「このワークスペースのライブ状態が観測されるたびに変わる番号」で、
  // undefined は「ライブ状態の網羅が無い」ことを意味する。
  getLiveSession(
    workspaceCwd: string,
    sessionId: string,
  ): DaemonSessionLiveState | undefined {
    return this.liveSessionsByWorkspace.get(workspaceCwd)?.get(sessionId);
  }

  hasLiveSessions(workspaceCwd: string): boolean {
    return this.liveSessionsByWorkspace.has(workspaceCwd);
  }

  getLiveSessionRequestStartedAt(workspaceCwd: string): number | undefined {
    return this.liveSessionRequestTimes.get(workspaceCwd);
  }

  getLiveSessionRevision(workspaceCwd: string): number | undefined {
    return this.liveSessionRevisions.get(workspaceCwd);
  }

  /**
   * Drop the retained live-state snapshot after its channel has failed for
   * long enough that the snapshot can no longer be called current. Readers
   * then report the answer as unknown rather than serving a last-known value
   * indefinitely — a daemon that dies mid-turn must not leave a pane believing
   * the turn is still running for the life of the tab (#9487).
   *
   * 日本語
   * ライブ状態の情報源が十分長く失敗し続け、もはや最新とは呼べなくなったスナップショットを破棄する。
   * 以後、読み手は最後に分かっている値をいつまでも返すのではなく「不明」と報告する。ターンの途中で
   * デーモンが死んだときに、タブを開いている間ずっと「ターンはまだ実行中」とペインに信じ込ませてはならない（#9487）。
   */
  markWorkspaceLiveStateUnavailable(workspaceCwd: string): void {
    this.clearLiveSessions(workspaceCwd);
  }

  // 【補足】ライブ状態取得の連続失敗数を 1 増やして返す（成功時は recordLiveSessions でリセットされる）。
  recordLiveStateFailure(workspaceCwd: string): number {
    const streak = (this.liveStateFailureStreaks.get(workspaceCwd) ?? 0) + 1;
    this.liveStateFailureStreaks.set(workspaceCwd, streak);
    return streak;
  }

  // 【補足】ライブ状態の「内容が変わったとき」に呼ばれるリスナーの登録。
  // 下の subscribeLiveSessionObservations は「内容が同じでも新しい応答を観測したとき」にも呼ばれる点が違う
  // （確定判定には「新しい応答が来たこと」自体が重要なため）。
  subscribeLiveSessions(
    workspaceCwd: string,
    listener: () => void,
  ): () => void {
    const existing = this.liveSessionListeners.get(workspaceCwd);
    const listeners = existing ?? new Set<() => void>();
    if (!existing) this.liveSessionListeners.set(workspaceCwd, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.liveSessionListeners.delete(workspaceCwd);
      }
    };
  }

  subscribeLiveSessionObservations(
    workspaceCwd: string,
    listener: () => void,
  ): () => void {
    const existing = this.liveSessionObservationListeners.get(workspaceCwd);
    const listeners = existing ?? new Set<() => void>();
    if (!existing) {
      this.liveSessionObservationListeners.set(workspaceCwd, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.liveSessionObservationListeners.delete(workspaceCwd);
      }
    };
  }

  // 【補足】ライブ状態の応答をキャッシュ済みの一覧ページへ合成する（workspace-session-live-state.ts から呼ばれる）。
  // 手順:
  // 1. リクエスト開始時刻とライブ状態スナップショットを記録（リスナーへ通知）
  // 2. 該当ワークスペースの各ページの各行について、接続数・実行中・権限待ち・質問待ち・エラー等の
  //    揮発的な状態をライブ状態の値で上書き（ライブ状態に無い行は「非実行中」扱い）
  // 3. 1 ページ目かつ非アーカイブのページでは、ライブ状態の updatedAt が新しければ行の活動時刻を進め、
  //    必要に応じて並べ替える
  // 戻り値: 活動時刻の基準値（watermark）を吸収できたセッション ID の集合（活動記録の確定判定に使う）。
  applyLiveState(
    workspaceCwd: string,
    liveSessions: readonly DaemonSessionLiveState[],
    requestStartedAt?: number,
  ): ReadonlySet<string> {
    if (requestStartedAt === undefined)
      this.liveSessionRequestTimes.delete(workspaceCwd);
    else this.liveSessionRequestTimes.set(workspaceCwd, requestStartedAt);
    this.recordLiveSessions(workspaceCwd, liveSessions);
    const liveById = new Map(
      liveSessions.map((session) => [session.sessionId, session]),
    );
    // Session ids whose live activity watermark was usable on a loaded,
    // reorder-owning page (stamped or already at least as fresh). The settle
    // loop consumes this instead of re-deriving the index and acceptance
    // rules, so the two sites cannot drift apart.
    // （読み込み済みで並べ替えを担うページ上で、ライブな活動の基準値（watermark）が使えたセッション ID
    // （スタンプを反映した、または既に同等以上に新しかったもの）。確定ループはインデックスや受理規則を
    // 自分で導出し直さずにこれを使うので、2 か所の判定がずれることがない）
    const absorbed = new Set<string>();
    for (const entry of this.entries.values()) {
      if (entry.query.workspaceCwd !== workspaceCwd || !entry.snapshot.page) {
        continue;
      }
      const acceptsActivity = ownsActivityReorder(entry);
      let changed = false;
      let activityAdvanced = false;
      const sessions = entry.snapshot.page.sessions.map((session) => {
        // A page can hold sessions from another workspace (the daemon merges
        // live runtime state); a workspace-scoped live-state response cannot
        // list them, so applying it would zero their volatile state.
        // （ページには別ワークスペースのセッションが入りうる（デーモンがライブなランタイム状態を合成するため）。
        // ワークスペース単位のライブ状態応答はそれらを列挙できないので、適用すると揮発的な状態を
        // ゼロにしてしまう。だから別ワークスペースの行はそのまま返す）
        if (session.workspaceCwd && session.workspaceCwd !== workspaceCwd) {
          return session;
        }
        const live = liveById.get(session.sessionId);
        const clientCount = live?.clientCount ?? 0;
        const hasActivePrompt = live?.hasActivePrompt ?? false;
        const activeWorkState = live?.activeWorkState;
        const isWaitingForPermission = live?.isWaitingForPermission ?? false;
        const isWaitingForUserQuestion =
          live?.isWaitingForUserQuestion ?? false;
        const hasTurnError = live?.hasTurnError ?? session.hasTurnError;
        // The daemon watermark only ever advances recency; an equal or older
        // stamp (e.g. a staged page committed fresher data mid-flight) must
        // not regress the row.
        // （デーモンの基準値は新しさを進める方向にしか使わない。同じか古いスタンプ（例: 取得途中に
        // 準備済みページがより新しいデータをコミットした）で行を巻き戻してはならない）
        const liveUpdatedAt =
          acceptsActivity && session.isArchived !== true
            ? live?.updatedAt
            : undefined;
        const liveActivityTime =
          liveUpdatedAt !== undefined ? Date.parse(liveUpdatedAt) : Number.NaN;
        if (Number.isFinite(liveActivityTime)) absorbed.add(session.sessionId);
        const activityAdvances =
          liveUpdatedAt !== undefined &&
          Number.isFinite(liveActivityTime) &&
          liveActivityTime > getSessionActivityTime(session);
        const updatedAt = activityAdvances ? liveUpdatedAt : session.updatedAt;
        // A terminal observed in the current bridge that is newer than the
        // row's persisted activity supersedes the cut-off hint: the
        // continuation (or a fresh prompt) already settled, so the stale
        // ledger evidence must not wait for the rate-limited full catalog
        // reconcile to clear.
        // （現在のブリッジで観測された終了状態が、行に永続化された活動より新しければ、
        // 「途中で打ち切られた」というヒント（needsContinuation）より優先する。続き（または新しいプロンプト）が
        // 既に確定しているので、古い記録上の証拠が、頻度制限付きの一覧全体照合で消えるのを待つ必要はない）
        const needsContinuation = activityAdvances
          ? undefined
          : session.needsContinuation;
        // 【補足】どの値も変わらなければ元の行オブジェクトをそのまま返す（参照が同じ＝再描画不要）。
        if (
          session.clientCount === clientCount &&
          session.hasActivePrompt === hasActivePrompt &&
          session.activeWorkState === activeWorkState &&
          session.hasRunningBackgroundTasks ===
            live?.hasRunningBackgroundTasks &&
          JSON.stringify(session.backgroundTurn) ===
            JSON.stringify(live?.backgroundTurn) &&
          session.isWaitingForPermission === isWaitingForPermission &&
          session.isWaitingForUserQuestion === isWaitingForUserQuestion &&
          session.hasTurnError === hasTurnError &&
          session.needsContinuation === needsContinuation &&
          session.updatedAt === updatedAt
        ) {
          return session;
        }
        changed = true;
        if (session.updatedAt !== updatedAt) activityAdvanced = true;
        return {
          ...session,
          clientCount,
          hasActivePrompt,
          activeWorkState,
          backgroundTurn: live?.backgroundTurn,
          hasRunningBackgroundTasks: live?.hasRunningBackgroundTasks,
          isWaitingForPermission,
          isWaitingForUserQuestion,
          hasTurnError,
          needsContinuation,
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        };
      });
      if (!changed) continue;
      // 【補足】活動時刻が進んだ行があれば並べ替える（「最後のユーザープロンプト時刻」順のページは除く）。
      if (
        activityAdvanced &&
        entry.query.options.sortBy !== 'lastUserPromptAt'
      ) {
        sessions.sort((a, b) =>
          compareSessionsByActivity(
            entry.query.options.view === 'organized',
            a,
            b,
          ),
        );
      }
      this.setSnapshot(entry, {
        ...entry.snapshot,
        page: { ...entry.snapshot.page, sessions },
      });
    }
    return absorbed;
  }

  // The live-state response lists every live session regardless of catalog
  // paging; keep it so a per-session lookup never depends on the connected
  // session happening to sit inside a loaded page (#9487).
  // （ライブ状態の応答は、一覧のページングに関係なくすべてのライブセッションを列挙する。それを保持しておけば、
  // セッション単位の参照が、接続中のセッションがたまたま読み込み済みページ内にあるかどうかに左右されない（#9487））
  // 【補足】連続失敗数をリセットし、観測リスナーには毎回、内容リスナーには内容が変わったときだけ通知する。
  // リスナー集合を [...set] でコピーしてから回すのは、通知中に登録/解除されても反復が壊れないようにするため。
  private recordLiveSessions(
    workspaceCwd: string,
    liveSessions: readonly DaemonSessionLiveState[],
  ): void {
    this.liveStateFailureStreaks.delete(workspaceCwd);
    const next = new Map<string, DaemonSessionLiveState>();
    for (const session of liveSessions) {
      next.set(session.sessionId, session);
    }
    const previous = this.liveSessionsByWorkspace.get(workspaceCwd);
    const changed = !previous || !liveSessionSnapshotsEqual(previous, next);
    if (changed) this.liveSessionsByWorkspace.set(workspaceCwd, next);
    this.liveSessionRevisions.set(workspaceCwd, ++this.liveSessionRevision);
    const observationListeners =
      this.liveSessionObservationListeners.get(workspaceCwd);
    if (observationListeners) {
      for (const listener of [...observationListeners]) listener();
    }
    if (!changed) return;
    const listeners = this.liveSessionListeners.get(workspaceCwd);
    if (listeners) {
      for (const listener of [...listeners]) listener();
    }
  }

  private clearLiveSessions(workspaceCwd: string): void {
    if (!this.liveSessionsByWorkspace.delete(workspaceCwd)) return;
    this.liveSessionRevisions.delete(workspaceCwd);
    this.liveSessionRequestTimes.delete(workspaceCwd);
    const observationListeners =
      this.liveSessionObservationListeners.get(workspaceCwd);
    if (observationListeners) {
      for (const listener of [...observationListeners]) listener();
    }
    const listeners = this.liveSessionListeners.get(workspaceCwd);
    if (listeners) {
      for (const listener of [...listeners]) listener();
    }
  }

  // 【補足】ワークスペースの全エントリ分の一覧を取得するが、まだキャッシュへは反映しない（2 段階コミットの前半）。
  // workspace-session-live-state.ts の reconcile() から呼ばれる。手順:
  // 1. ライブ状態と連携しない待機者がいれば、整合が取れないので空・未完了で返す
  // 2. 購読者・取得中・待機者のあるエントリは、既存のポーリング/キュー/後続再取得を取り消し、版を上げて取得対象にする。
  //    それ以外のエントリは版を上げて stale にするだけ（次に使われたときに取り直す）
  // 3. 対象エントリを並行取得（実行中の取得があれば終わるのを待つ。待つ間に版が変われば superseded＝追い越された）
  // 4. 失敗したエントリだけにエラーを記録し（他の成功分は古いページのまま次回コミット）、最初の失敗を投げる
  // 5. 全部成功なら { pages, complete: true } を返す
  async stageWorkspaceRefresh(
    workspaceCwd: string,
  ): Promise<StagedWorkspaceSessionCatalog> {
    if (this.paused) throw new DaemonUnavailableError();
    const workspaceEntries = [...this.entries.values()].filter(
      (entry) => entry.query.workspaceCwd === workspaceCwd,
    );
    if (
      workspaceEntries.some((entry) =>
        entry.waiters.some((waiter) => !waiter.liveStateCoordinated),
      )
    ) {
      return { workspaceCwd, pages: [], complete: false };
    }
    const targets: Array<{ entry: CatalogEntry; revision: number }> = [];
    for (const entry of workspaceEntries) {
      if (
        entry.subscribers.size > 0 ||
        entry.snapshot.loading ||
        entry.waiters.length > 0
      ) {
        this.clearPollTimer(entry);
        this.removeQueuedJob(entry);
        entry.trailingPriority = undefined;
        entry.trailingBackground = undefined;
        entry.desiredRevision += 1;
        entry.invalidated = true;
        entry.retryAt = undefined;
        this.setSnapshot(entry, {
          ...entry.snapshot,
          loading: true,
          stale: true,
        });
        targets.push({ entry, revision: entry.desiredRevision });
        continue;
      }
      entry.desiredRevision += 1;
      entry.invalidated = true;
      entry.retryAt = undefined;
      this.setSnapshot(entry, { ...entry.snapshot, stale: true });
    }
    // 【補足】各結果は「page あり（成功）」「superseded（追い越された）」「error（失敗）」の 3 種のユニオン型。
    // 後で `'page' in result` のような in 演算子で種類を判別する（TS の型の絞り込み）。
    const results = await Promise.all(
      targets.map(
        async ({
          entry,
          revision,
        }): Promise<
          | {
              entry: CatalogEntry;
              revision: number;
              page: DaemonSessionListPage;
            }
          | { entry: CatalogEntry; revision: number; superseded: true }
          | { entry: CatalogEntry; revision: number; error: Error }
        > => {
          if (entry.runningPromise) await entry.runningPromise;
          if (entry.desiredRevision !== revision) {
            return { entry, revision, superseded: true };
          }
          try {
            return {
              entry,
              revision,
              page: await this.fetchStagedPage(entry, revision),
            };
          } catch (error) {
            return { entry, revision, error: normalizeError(error) };
          }
        },
      ),
    );
    const pages: StagedCatalogPage[] = [];
    let complete = true;
    let firstFailure: Error | undefined;
    for (const result of results) {
      if ('page' in result) {
        pages.push({
          key: result.entry.key,
          revision: result.revision,
          page: result.page,
        });
        continue;
      }
      complete = false;
      if ('superseded' in result) continue;
      firstFailure ??= result.error;
      if (result.entry.desiredRevision !== result.revision) continue;
      if (this.paused || isDaemonUnavailableError(result.error)) {
        this.setSnapshot(result.entry, {
          ...result.entry.snapshot,
          loading: false,
        });
        this.rejectWaiters(result.entry, result.revision, result.error);
        continue;
      }
      // Scope the failure to the entry whose own fetch rejected; entries
      // that already staged successfully keep their old page and commit on
      // the next reconcile.
      // （失敗の影響は、自身の取得が失敗したエントリだけに限定する。既に準備に成功したエントリは古いページを保ち、
      // 次の照合でコミットされる）
      this.setSnapshot(result.entry, {
        ...result.entry.snapshot,
        loading: false,
        stale: true,
        error: result.error,
      });
      this.rejectWaiters(result.entry, result.revision, result.error);
    }
    if (firstFailure) {
      for (const result of results) {
        if ('page' in result && result.entry.snapshot.loading) {
          this.setSnapshot(result.entry, {
            ...result.entry.snapshot,
            loading: false,
          });
        }
      }
      throw firstFailure;
    }
    return { workspaceCwd, pages, complete };
  }

  // 【補足】準備済みの一覧をまとめて反映する（2 段階コミットの後半）。全か無か（all-or-nothing）で、
  // 未完了、エントリ消滅、ワークスペース不一致、準備後に版が上がった（＝その間に無効化された）ものが
  // 1 つでもあれば何も反映せず false を返す。反映時は仮タイトルを適用し、全エントリを更新してから
  // まとめて購読者へ通知し、待機者を解決する（途中状態を見せないため、更新と通知を 2 つのループに分けている）。
  commitWorkspaceRefresh(staged: StagedWorkspaceSessionCatalog): boolean {
    if (!staged.complete) return false;
    const entries: Array<{
      entry: CatalogEntry;
      stagedPage: StagedCatalogPage;
    }> = [];
    for (const stagedPage of staged.pages) {
      const entry = this.entries.get(stagedPage.key);
      if (
        !entry ||
        entry.query.workspaceCwd !== staged.workspaceCwd ||
        entry.desiredRevision !== stagedPage.revision
      ) {
        return false;
      }
      entries.push({ entry, stagedPage });
    }
    for (const { entry, stagedPage } of entries) {
      entry.acceptedRevision = stagedPage.revision;
      entry.invalidated = false;
      entry.retryAt = undefined;
      entry.snapshot = {
        page: this.applyPendingSessionTitlesToPage(
          staged.workspaceCwd,
          stagedPage.page,
        ),
        loading: false,
        stale: false,
        updatedAt: Date.now(),
      };
    }
    for (const { entry, stagedPage } of entries) {
      for (const subscriber of entry.subscribers) subscriber.listener();
      this.resolveWaiters(entry, entry.snapshot.page ?? stagedPage.page);
    }
    return true;
  }

  // 【補足】少し遅らせて（既定 2 秒）ワークスペースを背景で無効化・再取得する。連続で呼ばれたら
  // タイマーを張り直す（デバウンス）。セッション作成直後などは、デーモン側の一覧反映が遅れることがあるため
  // 追いかけの再取得をしておく。
  scheduleWorkspaceRefresh(
    workspaceCwd: string,
    delayMs = SESSION_CATALOG_TRAILING_REFRESH_MS,
  ): void {
    if (this.paused) return;
    const current = this.trailingRefreshTimers.get(workspaceCwd);
    if (current !== undefined) clearTimeout(current);
    const timer = setTimeout(() => {
      this.trailingRefreshTimers.delete(workspaceCwd);
      this.invalidateWorkspace(workspaceCwd, { background: true });
    }, delayMs);
    this.trailingRefreshTimers.set(workspaceCwd, timer);
  }

  // 【補足】ストアの破棄。全タイマーを止め、待っている Promise をすべて reject し、内部状態を空にする。
  dispose(): void {
    const error = new Error('Session catalog store disposed');
    for (const entry of this.entries.values()) {
      this.clearPollTimer(entry);
      if (entry.cleanupTimer !== undefined) clearTimeout(entry.cleanupTimer);
      for (const waiter of entry.waiters) waiter.reject(error);
      entry.waiters = [];
    }
    for (const job of this.queue) job.staged?.reject(error);
    for (const timer of this.trailingRefreshTimers.values())
      clearTimeout(timer);
    this.trailingRefreshTimers.clear();
    this.liveStateWorkspaceUsers.clear();
    this.liveStateWorkspaceRefreshRequests.clear();
    this.liveStatePendingActivity.clear();
    this.liveStateFailureStreaks.clear();
    this.liveSessionRevisions.clear();
    this.liveSessionRequestTimes.clear();
    this.liveSessionsByWorkspace.clear();
    this.liveSessionListeners.clear();
    this.liveSessionObservationListeners.clear();
    this.entries.clear();
    this.queue.length = 0;
    this.removeVisibilityListener();
  }

  // 【補足】キーに対応するエントリを返し、無ければ作る。query/options はコピーして保持する（呼び出し側が
  // 後でオブジェクトを書き換えても影響を受けないように）。作成直後に破棄予約を入れ、購読されなければ消える。
  private getOrCreateEntry(query: SessionCatalogQuery): CatalogEntry {
    const key = getSessionCatalogQueryKey(query);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const entry: CatalogEntry = {
      key,
      query: {
        ...query,
        options: { ...query.options },
      },
      snapshot: EMPTY_SNAPSHOT,
      subscribers: new Set(),
      desiredRevision: 0,
      acceptedRevision: 0,
      invalidated: false,
      waiters: [],
    };
    this.entries.set(key, entry);
    this.scheduleCleanup(entry);
    return entry;
  }

  // 【補足】版を 1 つ上げ、その版以上のページが届くまで待つ Promise を返す。
  // ライブ状態が有効なワークスペースでは、ライブ状態ループの照合（commitWorkspaceRefresh）で解決させる
  // （liveStateCoordinated な待機者）。無効なら通常のキューに interactive 優先度でジョブを入れる。
  private requestFresh(
    entry: CatalogEntry,
    bypassRetry = false,
  ): Promise<DaemonSessionListPage> {
    if (this.paused) return Promise.reject(new DaemonUnavailableError());
    entry.desiredRevision += 1;
    const revision = entry.desiredRevision;
    this.setSnapshot(entry, { ...entry.snapshot, stale: true });
    const liveStateCoordinated = this.isWorkspaceLiveStateEnabled(
      entry.query.workspaceCwd,
    );
    const promise = this.createWaiter(entry, revision, liveStateCoordinated);
    if (liveStateCoordinated) {
      this.requestLiveStateRefresh(
        entry.query.workspaceCwd,
        'interactive',
        bypassRetry,
      );
      if (entry.waiters.some((waiter) => !waiter.liveStateCoordinated)) {
        this.ensureScheduled(entry, PRIORITY.interactive, false);
      }
      return promise;
    }
    this.ensureScheduled(entry, PRIORITY.interactive, false);
    return promise;
  }

  // 【補足】new Promise((resolve, reject) => ...) で Promise を作り、その resolve/reject を待機者として保存する。
  // 後で resolveWaiters/rejectWaiters が呼ばれた時点で、この Promise が解決される（Java の CompletableFuture に近い）。
  private createWaiter(
    entry: CatalogEntry,
    revision: number,
    liveStateCoordinated: boolean,
  ): Promise<DaemonSessionListPage> {
    return new Promise<DaemonSessionListPage>((resolve, reject) => {
      entry.waiters.push({
        revision,
        liveStateCoordinated,
        resolve,
        reject,
      });
    });
  }

  // 【補足】背景（ユーザーが待っていない）取得の要求。次の場合は今は取得しない:
  // - 一時停止中 / ライブ状態ループが担当しているワークスペース
  // - タブ非表示（次に表示されたとき取得するよう nextPollAt を今にして stale にする）
  // - エラー後の待機中（待機明けにタイマーで再要求）
  // - 定期ポーリングで、既に取得中/キュー待ち（次回ポーリングを予約し直すだけ）
  // それ以外は（必要なら版を上げて）背景ジョブをキューへ入れる。
  private requestBackground(
    entry: CatalogEntry,
    priority: 'initial' | 'poll',
  ): void {
    if (this.paused) return;
    if (this.isWorkspaceLiveStateEnabled(entry.query.workspaceCwd)) return;
    if (this.isHidden()) {
      entry.nextPollAt = Date.now();
      this.setSnapshot(entry, { ...entry.snapshot, stale: true });
      return;
    }
    const now = Date.now();
    if (entry.retryAt !== undefined && now < entry.retryAt) {
      this.scheduleEntryTimer(entry, entry.retryAt - now);
      return;
    }
    if (
      priority === 'poll' &&
      (entry.runningRevision !== undefined || entry.queuedJob)
    ) {
      this.schedulePollFromNow(entry);
      return;
    }
    if (entry.queuedJob) {
      this.ensureScheduled(entry, PRIORITY[priority], true);
      return;
    }
    if (entry.runningRevision !== undefined) {
      if (entry.runningRevision < entry.desiredRevision) {
        this.ensureScheduled(entry, PRIORITY[priority], true);
      }
      return;
    }
    entry.desiredRevision += 1;
    this.setSnapshot(entry, { ...entry.snapshot, stale: true });
    this.ensureScheduled(entry, PRIORITY[priority], true);
  }

  // 【補足】エントリの取得が確実に行われるようにする（重複ジョブは作らない）。
  // 1. 取得実行中なら「完了後にもう一度」（trailing）として優先度を記録するだけ
  // 2. キュー待ちの準備専用ジョブが古い版を対象にしているなら、同様に trailing として記録
  // 3. 通常のキュー待ちジョブがあれば、優先度を上げ（数値は小さい方）、背景扱いを解除しうる
  // 4. 何も無ければ新しいジョブを作ってキューへ入れ、loading にする
  // 背景フラグは「全員が背景で良い」ときだけ true のまま（&& で合成）。
  private ensureScheduled(
    entry: CatalogEntry,
    priority: number,
    background: boolean,
  ): void {
    if (entry.runningRevision !== undefined) {
      entry.trailingPriority = Math.min(
        entry.trailingPriority ?? priority,
        priority,
      );
      entry.trailingBackground =
        (entry.trailingBackground ?? true) && background;
      return;
    }
    if (entry.queuedJob) {
      if (
        entry.queuedJob.staged &&
        entry.desiredRevision > entry.queuedJob.staged.revision
      ) {
        entry.trailingPriority = Math.min(
          entry.trailingPriority ?? priority,
          priority,
        );
        entry.trailingBackground =
          (entry.trailingBackground ?? true) && background;
        return;
      }
      entry.queuedJob.priority = Math.min(entry.queuedJob.priority, priority);
      entry.queuedJob.background = entry.queuedJob.background && background;
      this.sortQueue();
      this.drainQueue();
      return;
    }
    const job: QueueJob = {
      entry,
      priority,
      background,
      sequence: this.queueSequence++,
    };
    entry.queuedJob = job;
    this.queue.push(job);
    this.setSnapshot(entry, { ...entry.snapshot, loading: true });
    this.sortQueue();
    this.drainQueue();
  }

  private sortQueue(): void {
    this.queue.sort(
      (left, right) =>
        left.priority - right.priority || left.sequence - right.sequence,
    );
  }

  // 【補足】キューからジョブを取り出して開始する。同時実行は全体で最大 2 件、うち背景ジョブは最大 1 件。
  // 背景ジョブの枠が埋まっていても、背景でないジョブは先に進める（findIndex で条件に合う最初のジョブを探す）。
  // デーモンへの負荷を抑えつつ、ユーザー操作起因の取得を待たせないための制御。
  private drainQueue(): void {
    if (this.paused) return;
    while (this.activeRequests < 2) {
      const index = this.queue.findIndex(
        (job) => !job.background || this.activeBackgroundRequests < 1,
      );
      if (index < 0) return;
      const [job] = this.queue.splice(index, 1);
      if (!job) return;
      job.entry.queuedJob = undefined;
      this.startJob(job);
    }
  }

  // 【補足】ジョブを実行する。
  // - 準備専用ジョブ: 結果をキャッシュへは反映せず、finishJob の後に staged の resolve/reject で呼び出し元へ返す
  // - 通常ジョブ: 応答時点の desiredRevision が開始時の版と同じときだけ反映する（その間に無効化されていれば捨てる）。
  //   失敗時はエラーを記録して再試行待ち（30 秒）にする。デーモン利用不可なら単に loading を下ろす
  // どちらも最後に finishJob で実行枠を返し、後続の再取得やポーリングを予約する。
  private startJob(job: QueueJob): void {
    const entry = job.entry;
    const revision = job.staged?.revision ?? entry.desiredRevision;
    entry.runningRevision = revision;
    entry.runningStaged = job.staged !== undefined;
    this.activeRequests += 1;
    if (job.background) this.activeBackgroundRequests += 1;

    const request = this.fetchPage(entry.query);
    let completion: Promise<void>;
    if (job.staged) {
      const staged = job.staged;
      let result: DaemonSessionListPage | undefined;
      let failure: Error | undefined;
      completion = request
        .then(
          (page) => {
            result = page;
          },
          (error: unknown) => {
            failure = normalizeError(error);
          },
        )
        .finally(() => this.finishJob(entry, job, revision))
        .then(() => {
          if (failure) staged.reject(failure);
          else staged.resolve(result!);
        });
    } else {
      // A staged job at the same revision owns it: a trailing non-staged
      // job materialized by finishJob for a staged-owned revision must not
      // publish a page or settle waiters ahead of (or against) the staged
      // commit.
      // （同じ版の準備専用ジョブがその版の「所有者」である。準備専用ジョブが所有する版のために finishJob が
      // 生成した後続の通常ジョブは、準備済みコミットより先に（あるいはそれに反して）ページを公開したり
      // 待機者を解決したりしてはならない）
      const stagedOwnsRevision = (): boolean =>
        entry.queuedJob?.staged?.revision === revision ||
        (entry.runningStaged === true && entry.runningRevision === revision);
      completion = request
        .then(
          (page) => {
            if (entry.desiredRevision === revision) {
              if (stagedOwnsRevision()) return;
              entry.acceptedRevision = revision;
              entry.invalidated = false;
              entry.retryAt = undefined;
              this.setSnapshot(entry, {
                page,
                loading: false,
                stale: false,
                updatedAt: Date.now(),
              });
              this.resolveWaiters(entry, page);
            }
          },
          (error: unknown) => {
            if (entry.desiredRevision !== revision) return;
            if (stagedOwnsRevision()) return;
            const normalized = normalizeError(error);
            if (this.paused || isDaemonUnavailableError(error)) {
              this.setSnapshot(entry, { ...entry.snapshot, loading: false });
              this.rejectWaiters(entry, revision, normalized);
              return;
            }
            entry.retryAt = Date.now() + SESSION_CATALOG_ERROR_RETRY_MS;
            this.setSnapshot(entry, {
              ...entry.snapshot,
              loading: false,
              stale: true,
              error: normalized,
            });
            this.rejectWaiters(entry, revision, normalized);
          },
        )
        .finally(() => this.finishJob(entry, job, revision));
    }
    entry.runningPromise = completion;
    void completion;
  }

  // 【補足】ジョブ完了時の後始末。実行中の印と同時実行カウントを戻し、
  // - 実行中に版が上がり trailing 要求があれば、続けて取得をスケジュールする
  //   （ただし背景要求で、タブ非表示か購読者がいなければ取得せずポーリング予約に回す）
  // - そうでなければ loading を下ろして次回ポーリングを予約
  // 購読者がいなければ破棄を予約し、最後にキューを流す。
  private finishJob(
    entry: CatalogEntry,
    job: QueueJob,
    revision: number,
  ): void {
    entry.runningRevision = undefined;
    entry.runningPromise = undefined;
    entry.runningStaged = undefined;
    this.activeRequests -= 1;
    if (job.background) this.activeBackgroundRequests -= 1;
    if (
      entry.desiredRevision > revision &&
      entry.trailingPriority !== undefined
    ) {
      const priority = entry.trailingPriority;
      const background = entry.trailingBackground ?? true;
      entry.trailingPriority = undefined;
      entry.trailingBackground = undefined;
      if (!background || (!this.isHidden() && entry.subscribers.size > 0)) {
        this.ensureScheduled(entry, priority, background);
      } else {
        if (entry.snapshot.loading) {
          this.setSnapshot(entry, { ...entry.snapshot, loading: false });
        }
        this.schedulePollFromNow(entry);
        if (entry.subscribers.size === 0) this.scheduleCleanup(entry);
      }
    } else {
      entry.trailingPriority = undefined;
      entry.trailingBackground = undefined;
      if (entry.snapshot.loading) {
        this.setSnapshot(entry, { ...entry.snapshot, loading: false });
      }
      this.schedulePollFromNow(entry);
      if (entry.subscribers.size === 0) this.scheduleCleanup(entry);
    }
    this.drainQueue();
  }

  private fetchStagedPage(
    entry: CatalogEntry,
    revision: number,
  ): Promise<DaemonSessionListPage> {
    return new Promise((resolve, reject) => {
      // A staged fetch supersedes a pending non-staged job for the same
      // entry — its waiters settle via the fenced commit instead.
      // （準備専用の取得は、同じエントリの保留中の通常ジョブに取って代わる。その待機者は代わりに、
      // 版で守られたコミット（commitWorkspaceRefresh）によって解決される）
      if (entry.queuedJob && !entry.queuedJob.staged) {
        this.removeQueuedJob(entry);
      }
      const job: QueueJob = {
        entry,
        priority: PRIORITY.interactive,
        background: false,
        sequence: this.queueSequence++,
        staged: { revision, resolve, reject },
      };
      entry.queuedJob = job;
      this.queue.push(job);
      this.setSnapshot(entry, { ...entry.snapshot, loading: true });
      this.sortQueue();
      this.drainQueue();
    });
  }

  // 【補足】実際にデーモンの一覧 API を呼ぶ唯一の場所。routeKind で API を使い分け、
  // workspaceCwd が欠けた行にはクエリのワークスペースを補う（後段の行照合で使うため）。
  private async fetchPage(
    query: SessionCatalogQuery,
  ): Promise<DaemonSessionListPage> {
    const page = await (query.routeKind === 'qualified'
      ? this.client
          .workspaceByCwd(query.workspaceCwd)
          .listWorkspaceSessionsPage(query.options)
      : this.client.listWorkspaceSessionsPage(
          query.workspaceCwd,
          query.options,
        ));
    return {
      ...page,
      sessions: page.sessions.map((session) =>
        session.workspaceCwd
          ? session
          : { ...session, workspaceCwd: query.workspaceCwd },
      ),
    };
  }

  // 【補足】反映済みの版（acceptedRevision）以下を待っていた待機者をページで解決し、より新しい版を
  // 待つ待機者は残す。rejectWaiters は指定版以下の待機者をエラーで失敗させる。
  private resolveWaiters(
    entry: CatalogEntry,
    page: DaemonSessionListPage,
  ): void {
    const pending: Waiter[] = [];
    for (const waiter of entry.waiters) {
      if (waiter.revision <= entry.acceptedRevision) waiter.resolve(page);
      else pending.push(waiter);
    }
    entry.waiters = pending;
  }

  private rejectWaiters(
    entry: CatalogEntry,
    revision: number,
    error: Error,
  ): void {
    const pending: Waiter[] = [];
    for (const waiter of entry.waiters) {
      if (waiter.revision <= revision) waiter.reject(error);
      else pending.push(waiter);
    }
    entry.waiters = pending;
  }

  // 【補足】スナップショット更新の共通入口。仮タイトルを適用し、参照が変わったときだけ購読者へ通知する。
  // 購読者の listener は useSyncExternalStore が渡したもので、呼ぶと React が getSnapshot を読み直す。
  private setSnapshot(
    entry: CatalogEntry,
    snapshot: SessionCatalogSnapshot,
  ): void {
    const next = this.applyPendingSessionTitles(
      entry.query.workspaceCwd,
      snapshot,
    );
    if (entry.snapshot === next) return;
    entry.snapshot = next;
    for (const subscriber of entry.subscribers) subscriber.listener();
  }

  private applyPendingSessionTitles(
    workspaceCwd: string,
    snapshot: SessionCatalogSnapshot,
  ): SessionCatalogSnapshot {
    const page = snapshot.page;
    if (!page) return snapshot;
    const nextPage = this.applyPendingSessionTitlesToPage(workspaceCwd, page);
    return nextPage === page ? snapshot : { ...snapshot, page: nextPage };
  }

  private applyPendingSessionTitlesToPage(
    workspaceCwd: string,
    page: DaemonSessionListPage,
  ): DaemonSessionListPage {
    const pending = this.pendingSessionTitles.get(workspaceCwd);
    if (!pending || pending.size === 0 || page.sessions.length === 0) {
      return page;
    }
    let changed = false;
    const sessions = page.sessions.map((session) => {
      const pendingTitle = pending.get(session.sessionId);
      if (pendingTitle === undefined) return session;
      // A real custom title confirms the rename; stop overriding and keep
      // the daemon's authoritative name.
      // （本物のカスタムタイトル（titleSource あり）が来たら名前変更は確定。上書きをやめ、デーモンの正式な名前を使う。
      // 仮タイトルの記録もここで消す）
      if (session.titleSource !== undefined) {
        pending.delete(session.sessionId);
        return session;
      }
      // The pending title also beats the daemon's first-prompt label (which
      // has no titleSource) until the rename lands.
      // （名前変更が確定するまでは、デーモンの「最初のプロンプト由来のラベル」（titleSource が無い）よりも
      // 仮タイトルを優先する）
      if (session.displayName === pendingTitle) return session;
      changed = true;
      return { ...session, displayName: pendingTitle };
    });
    return changed ? { ...page, sessions } : page;
  }

  private resetPollSchedule(entry: CatalogEntry): void {
    this.schedulePollFromNow(entry);
  }

  // 【補足】次回の取得時刻を決めてタイマーを張る。
  // - 非表示タブで無効化済みなら、タイマーは張らず「表示されたらすぐ取得」（nextPollAt = 今）
  // - ポーリング指定が無く、再試行も不要なら予定なし
  // - 再試行待ち中なら待機明けまで、それ以外はポーリング間隔（無ければ 30 秒）後
  // 非表示タブではタイマーを張らず nextPollAt だけ記録し、onVisibilityChange で再開する。
  private schedulePollFromNow(entry: CatalogEntry): void {
    this.clearPollTimer(entry);
    if (this.paused) return;
    const now = Date.now();
    if (this.isHidden() && entry.invalidated) {
      entry.nextPollAt = Math.min(entry.nextPollAt ?? now, now);
      return;
    }
    const interval = getPollInterval(entry);
    if (
      interval === undefined &&
      (entry.retryAt === undefined || !hasAutoLoadSubscriber(entry))
    ) {
      entry.nextPollAt = undefined;
      return;
    }
    const delay = Math.max(
      0,
      entry.retryAt !== undefined && entry.retryAt > now
        ? entry.retryAt - now
        : (interval ?? SESSION_CATALOG_ERROR_RETRY_MS),
    );
    entry.nextPollAt = now + delay;
    if (!this.isHidden()) this.scheduleEntryTimer(entry, delay);
  }

  private scheduleEntryTimer(entry: CatalogEntry, delay: number): void {
    this.clearPollTimer(entry);
    entry.pollTimer = setTimeout(
      () => {
        entry.pollTimer = undefined;
        const interval = getPollInterval(entry);
        if (entry.retryAt !== undefined && Date.now() >= entry.retryAt) {
          this.requestBackground(entry, 'initial');
        } else if (interval !== undefined) {
          this.requestBackground(entry, 'poll');
        } else if (
          hasAutoLoadSubscriber(entry) &&
          (entry.snapshot.page === undefined || entry.snapshot.stale)
        ) {
          this.requestBackground(entry, 'initial');
        }
      },
      Math.max(0, delay),
    );
  }

  private clearPollTimer(entry: CatalogEntry): void {
    if (entry.pollTimer !== undefined) clearTimeout(entry.pollTimer);
    entry.pollTimer = undefined;
  }

  // 【補足】キュー待ちジョブを取り消す。準備専用ジョブなら呼び出し元の Promise を「追い越された」として reject する。
  private removeQueuedJob(entry: CatalogEntry): void {
    const job = entry.queuedJob;
    if (!job) return;
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
    entry.queuedJob = undefined;
    job.staged?.reject(new Error('Staged session catalog request superseded'));
  }

  // 【補足】保持時間（30 秒）後にエントリを破棄する予約。その時点でまだ使われていれば（購読者・実行中・
  // キュー待ち・待機者あり）予約し直す。メモリ上のキャッシュが無制限に増えないようにするため。
  private scheduleCleanup(entry: CatalogEntry): void {
    if (entry.cleanupTimer !== undefined) clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer = setTimeout(() => {
      entry.cleanupTimer = undefined;
      if (
        entry.subscribers.size > 0 ||
        entry.runningRevision !== undefined ||
        entry.queuedJob ||
        entry.waiters.length > 0
      ) {
        this.scheduleCleanup(entry);
        return;
      }
      this.entries.delete(entry.key);
    }, SESSION_CATALOG_RETENTION_MS);
  }

  private isHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden;
  }

  // 【補足】購読者が 1 人でもいれば visibilitychange（タブの表示/非表示）を監視し、いなければ解除する。
  private updateVisibilityListener(): void {
    const needsListener = Array.from(this.entries.values()).some(
      (entry) => entry.subscribers.size > 0,
    );
    if (
      needsListener &&
      !this.visibilityListening &&
      typeof document !== 'undefined'
    ) {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.visibilityListening = true;
    } else if (!needsListener) {
      this.removeVisibilityListener();
    }
  }

  private removeVisibilityListener(): void {
    if (!this.visibilityListening || typeof document === 'undefined') return;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.visibilityListening = false;
  }

  // 【補足】タブの表示状態が変わったときの処理。アロー関数のフィールドにしているのは、this が
  // インスタンスに固定され、addEventListener/removeEventListener に同じ参照を渡せるため。
  // - 非表示になった: ポーリングタイマーを止め、待機者のいない背景ジョブを取り消して「表示時に取得」にする
  // - 表示された: 購読中のエントリについて、期限の来た/古い/未取得のものを取得し、他はタイマーを張り直す
  private readonly onVisibilityChange = (): void => {
    if (this.paused) return;
    if (this.isHidden()) {
      for (const entry of this.entries.values()) {
        this.clearPollTimer(entry);
        if (entry.queuedJob?.background && entry.waiters.length === 0) {
          entry.nextPollAt = Date.now();
          this.removeQueuedJob(entry);
          this.setSnapshot(entry, {
            ...entry.snapshot,
            loading: entry.runningRevision !== undefined,
          });
        }
      }
      return;
    }
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (entry.subscribers.size === 0) continue;
      if (
        entry.snapshot.stale &&
        entry.nextPollAt !== undefined &&
        entry.nextPollAt <= now
      ) {
        entry.nextPollAt = undefined;
        this.requestBackground(entry, 'initial');
        continue;
      }
      if (
        hasAutoLoadSubscriber(entry) &&
        (entry.snapshot.page === undefined || entry.snapshot.stale)
      ) {
        this.requestBackground(entry, 'initial');
        continue;
      }
      const interval = getPollInterval(entry);
      if (interval === undefined) continue;
      if (entry.nextPollAt !== undefined && entry.nextPollAt <= now) {
        this.requestBackground(entry, 'poll');
      } else {
        this.scheduleEntryTimer(
          entry,
          Math.max(0, (entry.nextPollAt ?? now + interval) - now),
        );
      }
    }
  };
}

// 【補足】クライアント → ストア の対応表。WeakMap はキー（クライアント）が他から参照されなくなると
// エントリごと GC で回収されるので、クライアント破棄時にストアも自動的に解放される。
// 同じクライアントに対しては常に同じストアを返す（シングルトン的に共有）。
const stores = new WeakMap<DaemonClient, SessionCatalogStore>();

export function getSessionCatalogStore(
  client: DaemonClient,
): SessionCatalogStore {
  let store = stores.get(client);
  if (!store) {
    store = new SessionCatalogStore(client);
    stores.set(client, store);
  }
  return store;
}

// 【補足】フックを使わない箇所（イベントハンドラー等）から 1 回だけ一覧を取得するための便利関数。
export function loadSessionCatalogOnce(
  client: DaemonClient,
  query: SessionCatalogQuery,
  options?: { fresh?: boolean },
): Promise<DaemonSessionListPage> {
  return getSessionCatalogStore(client).loadOnce(query, options);
}

/** Sync read of a cached display name; see `SessionCatalogStore.peekSessionDisplayName`. （キャッシュ済みの表示名を同期的に読む。詳細は `SessionCatalogStore.peekSessionDisplayName` を参照） */
export function peekSessionCatalogDisplayName(
  client: DaemonClient,
  sessionId: string | undefined,
  workspaceCwd: string | undefined,
): string | undefined {
  if (!sessionId) return undefined;
  return getSessionCatalogStore(client).peekSessionDisplayName(
    sessionId,
    workspaceCwd,
  );
}
