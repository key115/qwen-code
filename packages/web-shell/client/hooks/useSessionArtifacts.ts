// 【補足】このファイルの役割: 現在接続中のセッションが生成した成果物（artifact: ファイルや生成物の一覧）を
// daemon から取得し、セッションごとにキャッシュして返すフック。
// 主な呼び出し元: client/components/ChatPane.tsx、client/components/artifacts/SubagentDetail.tsx
// （どちらも artifacts / hydrated / refresh を使う）。
// データの出どころは 3 つあり、優先順位は「取得済みキャッシュ > 接続時に埋め込まれた復元スナップショット
// （connection.restoredArtifacts）> 空配列」。加えて、読み込み前の件数表示用ヒント（artifactCountHint）を返す。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { setBoundedMapEntry } from '../utils/bounded-map';

// 【補足】daemon が capabilities.features で広告する機能名。これが無い daemon では取得しない。
// MAX_CACHED_SESSIONS はキャッシュするセッション数の上限（超えると最も古く使われたものから削除）。
const SESSION_ARTIFACTS_FEATURE = 'session_artifacts';
const MAX_CACHED_SESSIONS = 20;

// 【補足】成果物一覧を LRU（最近使われていないものから追い出す）上限付き Map に保存する。
// hydratedOwner は「どのセッション所有者のときに daemon から正式に取得できたか」の記録で、
// 取得失敗時の空配列キャッシュでは渡さない（＝ hydrated 扱いにしない）。
// <Owner> はジェネリクス（型引数）。所有者スナップショットの型を呼び出し側から受け取る。
function cacheArtifacts<Owner>(
  cache: Map<
    string,
    { artifacts: DaemonSessionArtifact[]; hydratedOwner?: Owner }
  >,
  sessionKey: string,
  artifacts: DaemonSessionArtifact[],
  hydratedOwner?: Owner,
): void {
  setBoundedMapEntry(
    cache,
    sessionKey,
    { artifacts, hydratedOwner },
    MAX_CACHED_SESSIONS,
  );
}

// A stable empty array for sessions whose artifact list cannot load (e.g. a
// subagent session without an artifacts endpoint). Returning a fresh literal
// here would change `artifacts` identity every render and re-run every
// consumer effect that depends on it, which cascades into an update loop.
//
// 日本語
// 成果物一覧を読み込めないセッション（例: artifacts エンドポイントを持たないサブエージェントのセッション）用の、
// 参照が変わらない空配列。ここで毎回新しい `[]` リテラルを返すと、レンダーのたびに `artifacts` の同一性が変わり、
// それに依存するすべての利用側 effect が再実行され、更新の無限ループへ連鎖してしまう。
const EMPTY_ARTIFACTS: DaemonSessionArtifact[] = [];

// 【補足】フックの戻り値。artifactById は ID → 成果物の読み取り専用 Map、loading は初回取得待ちか、
// error は現状常に null、hydrated は現在の所有者で daemon から正式取得済みか、refresh は手動再取得。
export interface SessionArtifactsState {
  artifacts: DaemonSessionArtifact[];
  artifactById: ReadonlyMap<string, DaemonSessionArtifact>;
  loading: boolean;
  error: string | null;
  hydrated: boolean;
  refresh: () => Promise<void>;
  /**
   * Click-time artifact count from the session-list summary, valid only
   * while no authoritative data exists for the current session (no cache
   * entry, no keyed restored snapshot). Undefined once the load-embedded
   * snapshot or a gated fetch lands, so a stale hint cannot outlive the load.
   *
   * 日本語
   * セッション一覧の要約から得た、クリック時点の成果物件数。現在のセッションについて権威あるデータ
   * （キャッシュエントリも、セッションに紐づく復元スナップショットも）が無い間だけ有効。
   * 読み込み時に埋め込まれたスナップショット、または条件付きの取得が届いた時点で undefined になるので、
   * 古いヒントが読み込み後まで残ることはない。
   */
  artifactCountHint?: number;
}

export function useSessionArtifacts(): SessionArtifactsState {
  const actions = useActions();
  const connection = useConnection();
  const ownerGuard = useDaemonSessionOwnerGuard();
  // 【補足】owner はセッション所有者のスナップショット。セッションが切り替わったら取り直し、
  // 非同期取得の完了時に isCurrent() で古い応答を破棄するのに使う。
  const ownerRef = useRef(ownerGuard.capture());
  if (!ownerRef.current?.isCurrent()) ownerRef.current = ownerGuard.capture();
  const owner = ownerRef.current;
  const workspaceEventSignals = useWorkspaceEventSignals();
  const artifactsVersion = workspaceEventSignals?.artifactsVersion;
  const isConnected = connection.status === 'connected';
  const supportsArtifacts =
    connection.capabilities?.features?.includes(SESSION_ARTIFACTS_FEATURE) ??
    false;
  const sessionId = connection.sessionId;
  // 【補足】キャッシュのキーは「ワークスペース cwd + NUL 文字（\0）+ セッション ID」。
  // 別ワークスペースに同じ ID があっても衝突しないよう、区切りに通常のパスに現れない NUL を使う。
  const sessionKey = sessionId
    ? `${connection.workspaceCwd ?? ''}\0${sessionId}`
    : undefined;
  // 【補足】state の値そのものは読まない（分割代入で 1 つ目を捨てている）。実データは ref のキャッシュにあり、
  // setArtifacts は「キャッシュを更新したので再描画して」という合図としてだけ使う。
  // requestIdRef は最新リクエストの番号で、古いリクエストの完了が新しい結果を上書きしないようにする。
  const [, setArtifacts] = useState<DaemonSessionArtifact[]>([]);
  const requestIdRef = useRef(0);
  const artifactsBySessionRef = useRef(
    new Map<
      string,
      { artifacts: DaemonSessionArtifact[]; hydratedOwner?: typeof owner }
    >(),
  );
  const previousArtifactsVersionRef = useRef(artifactsVersion);

  // 【補足】接続（セッション読み込み）時に daemon が埋め込んで返した成果物スナップショット。
  // 別セッション用のものを誤用しないよう、セッション ID が一致する場合だけ採用する。
  const restoredSnapshot =
    connection.restoredArtifactsSessionId === sessionId
      ? connection.restoredArtifacts
      : undefined;
  // Read by the refresh failure path: a failed gated fetch must not cache an
  // empty placeholder over a snapshot the client already holds for this session.
  // 取得失敗時の処理から読まれる: 条件付き取得が失敗しても、クライアントがこのセッション用に既に持っている
  // スナップショットの上から空のプレースホルダーをキャッシュしてはならない。
  // 【補足】ref に毎レンダー最新値を入れておくことで、refresh の依存配列に含めずに最新値を参照できる。
  const restoredSnapshotRef = useRef(restoredSnapshot);
  restoredSnapshotRef.current = restoredSnapshot;

  // 【補足】成果物一覧の取得処理。流れ:
  // 1. リクエスト番号を進める（以降の古い完了を無視するため）
  // 2. セッションが無ければ空にして終了。未接続・追いつき中（catchingUp）・機能非対応なら何もしない
  // 3. daemon から取得し、所有者が変わっておらず最新リクエストならキャッシュに保存
  // 4. 失敗時は、既存キャッシュも復元スナップショットも無い場合だけ空配列をキャッシュ（エラー表示状態）
  // 5. 最後に最新リクエストなら setArtifacts で再描画を促す
  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    if (!sessionKey) {
      setArtifacts([]);
      return;
    }
    if (!isConnected || connection.catchingUp || !supportsArtifacts) {
      return;
    }
    try {
      const result = await actions.loadArtifacts();
      if (!owner.isCurrent()) return;
      if (requestIdRef.current === requestId) {
        cacheArtifacts(
          artifactsBySessionRef.current,
          sessionKey,
          result.artifacts,
          owner,
        );
      }
    } catch {
      // The artifacts panel treats a failed refresh as an empty error state —
      // but only when there is no load-embedded snapshot to keep showing. A
      // cached [] would shadow the snapshot for the rest of the hook's life,
      // since ?? does not fall through on a defined empty array.
      // 成果物パネルは取得失敗を「空のエラー状態」として扱う。ただしそれは、表示し続けるべき
      // 読み込み時埋め込みのスナップショットが無い場合に限る。[] をキャッシュすると、`??` は定義済みの空配列では
      // 右辺へ進まないため、フックが生きている間ずっとスナップショットを覆い隠してしまう。
      if (
        requestIdRef.current === requestId &&
        owner.isCurrent() &&
        !artifactsBySessionRef.current.has(sessionKey) &&
        restoredSnapshotRef.current === undefined
      ) {
        cacheArtifacts(artifactsBySessionRef.current, sessionKey, []);
      }
    } finally {
      if (requestIdRef.current === requestId) {
        setArtifacts(
          artifactsBySessionRef.current.get(sessionKey)?.artifacts ??
            EMPTY_ARTIFACTS,
        );
      }
    }
  }, [
    actions,
    connection.catchingUp,
    isConnected,
    owner,
    sessionKey,
    supportsArtifacts,
  ]);

  // 【補足】refresh の依存（接続状態・セッションなど）が変わるたびに取得する。
  // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 【補足】daemon のワークスペースイベントで artifactsVersion が変化したときだけ再取得する。
  // 初回（previous が undefined）や値が未定義の場合は、上の effect に任せて二重取得を避ける。

  useEffect(() => {
    const previous = previousArtifactsVersionRef.current;
    previousArtifactsVersionRef.current = artifactsVersion;
    if (
      previous !== undefined &&
      artifactsVersion !== undefined &&
      artifactsVersion !== previous
    ) {
      void refresh();
    }
  }, [artifactsVersion, refresh]);

  // 【補足】表示する一覧: キャッシュ → 復元スナップショット → 空配列の順で決める。
  const visibleArtifacts =
    sessionKey && supportsArtifacts
      ? (artifactsBySessionRef.current.get(sessionKey)?.artifacts ??
        restoredSnapshot ??
        EMPTY_ARTIFACTS)
      : EMPTY_ARTIFACTS;
  const artifactById = useMemo(
    () => new Map(visibleArtifacts.map((artifact) => [artifact.id, artifact])),
    [visibleArtifacts],
  );
  // 【補足】現在の所有者のもとで daemon から正式に取得できたかどうか。
  const hydrated = Boolean(
    sessionKey &&
      artifactsBySessionRef.current.get(sessionKey)?.hydratedOwner === owner,
  );
  // The hint bridges the click→load window only. Any authoritative data for
  // this session — a cache entry (even an empty list from a successful fetch)
  // or the keyed restored snapshot — retires it; the session keying keeps the
  // optimistic switch from leaking the previous session's count.
  // このヒントはクリックから読み込み完了までの間をつなぐためだけのもの。このセッションの権威あるデータ
  // （正常取得した空リストを含むキャッシュエントリ、またはセッションに紐づく復元スナップショット）が
  // あれば無効になる。セッション ID で紐づけているので、楽観的な切り替え時に前のセッションの件数が漏れない。
  const artifactCountHint =
    sessionKey &&
    supportsArtifacts &&
    connection.artifactCountHintSessionId === sessionId &&
    connection.artifactCountHint !== undefined &&
    connection.artifactCountHint > 0 &&
    !artifactsBySessionRef.current.has(sessionKey) &&
    restoredSnapshot === undefined
      ? connection.artifactCountHint
      : undefined;
  return {
    artifacts: visibleArtifacts,
    artifactById,
    loading:
      Boolean(
        sessionId && isConnected && !connection.catchingUp && supportsArtifacts,
      ) &&
      Boolean(sessionKey && !artifactsBySessionRef.current.has(sessionKey)) &&
      // The embedded snapshot already supplies a list; showing a skeleton over
      // it between catch-up and the gated fetch would flicker the early entry.
      // 埋め込みスナップショットが既に一覧を提供している。追いつきから条件付き取得までの間に
      // その上へスケルトン表示を出すと、早く出した項目がちらついてしまう。
      restoredSnapshot === undefined,
    error: null,
    hydrated,
    refresh,
    artifactCountHint,
  };
}
