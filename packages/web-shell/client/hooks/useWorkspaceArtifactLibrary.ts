// 【補足】このファイルの役割: ワークスペース内の全セッションが生成した成果物（artifact）を一覧する
// 「アーティファクトライブラリ」画面用のカスタムフック useWorkspaceArtifactLibrary を提供する。
// 呼び出し元: components/artifacts/WorkspaceArtifactLibraryPage.tsx。App.tsx は機能フラグ定数
// WORKSPACE_ARTIFACT_LIBRARY_FEATURE だけを参照し、デーモンがこの機能を持つか判定する。
// 取得方法は 2 通り:
//   - ストリーム（SSE、Server-Sent Events）: デーモンが stream 機能を持つ場合。セッションごとの結果が
//     少しずつ届くので、進捗（received/total）を表示しながら一覧を逐次更新する。
//   - JSON: 一括取得。stream 非対応、または SSE の同時接続数上限で拒否（503）された場合に使う。
// 一覧は「更新日時の新しい順」に並べた行（WorkspaceArtifactLibraryRow）として返す。
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonArtifactLibraryMemberError,
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonSessionArtifact,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';
import {
  readDaemonHttpErrorInfo,
  type DaemonHttpErrorInfo,
} from '../components/artifacts/artifactUtils';

// 【補足】デーモンが features 配列で公開する機能名。含まれていればその取得方法が使える。
export const WORKSPACE_ARTIFACT_LIBRARY_FEATURE = 'workspace_artifact_library';
export const WORKSPACE_ARTIFACT_LIBRARY_STREAM_FEATURE =
  'workspace_artifact_library_stream';

// 【補足】一覧の 1 行。key は「セッション ID + NUL 文字 + 成果物 ID」で、React のリスト key に使う一意な文字列。
export interface WorkspaceArtifactLibraryRow {
  key: string;
  sessionId: string;
  session: DaemonArtifactLibrarySessionMetadata;
  artifact: DaemonSessionArtifact;
}

// 【補足】スキャン進捗。received は結果を受け取ったセッション数、total は全セッション数（stream の start 前は undefined）。
export interface WorkspaceArtifactLibraryProgress {
  received: number;
  total: number | undefined;
}

export type WorkspaceArtifactLibraryRequestError = DaemonHttpErrorInfo;

// 【補足】どのスキャン（ワークスペース + 世代番号）が結果を出したかの識別子。画面側で古いスキャン結果を区別するのに使う。
export interface ScanOwner {
  readonly workspaceKey: string;
  readonly generation: number;
}

// 【補足】デーモン API の読み取り口（インターフェースで抽象化し、テストではモックを差し込める）。
// artifactLibrary は一括 JSON、artifactLibraryStream は AsyncIterable（`for await` で 1 件ずつ受け取れる非同期列）を返す。
// signal（AbortSignal）で通信を中断できる。
export interface WorkspaceArtifactLibraryReader {
  artifactLibrary(
    workspaceSelector: string,
    options?: { signal?: AbortSignal },
  ): Promise<DaemonWorkspaceArtifactLibraryResult>;
  artifactLibraryStream(
    workspaceSelector: string,
    options?: { signal?: AbortSignal },
  ): AsyncIterable<DaemonWorkspaceArtifactLibraryStreamEvent>;
}

export interface UseWorkspaceArtifactLibraryOptions {
  workspaceSelector: string | undefined;
  reader: WorkspaceArtifactLibraryReader;
  features: readonly string[] | undefined;
}

// 【補足】フックの戻り値。scanning=取得中、complete=全件取得完了、partial=途中で終わり一部のみ表示中。
// sessionErrors はセッション単位の読み取り失敗（全体は成功していても一部セッションが読めない場合）、
// requestError は要求全体の失敗。refresh() で再スキャンする。
export interface WorkspaceArtifactLibraryState {
  scanning: boolean;
  complete: boolean;
  partial: boolean;
  rows: readonly WorkspaceArtifactLibraryRow[];
  sessionErrors: readonly DaemonArtifactLibraryMemberError[];
  requestError: WorkspaceArtifactLibraryRequestError | undefined;
  progress: WorkspaceArtifactLibraryProgress;
  owner: ScanOwner | undefined;
  refresh: () => void;
}

// 【補足】並べ替えに使う日時（ISO 8601 文字列）。更新日時 → 作成日時 → 空文字の順に採用する。
function artifactSortTimestamp(artifact: DaemonSessionArtifact): string {
  return artifact.updatedAt || artifact.createdAt || '';
}

// 【補足】セッションごとの成果物（envelope）を 1 次元の行配列に平坦化し、並べ替える。
// 順序: 日時の新しい順 → セッション ID 昇順 → 成果物 ID 昇順（同時刻でも表示順が安定するように）。
// ISO 8601 文字列は辞書順比較で時系列順になるため、文字列の < で比較している。
export function flattenAndSortWorkspaceArtifacts(
  envelopes: Iterable<DaemonArtifactLibrarySessionEnvelope>,
): WorkspaceArtifactLibraryRow[] {
  const rows: WorkspaceArtifactLibraryRow[] = [];
  for (const envelope of envelopes) {
    for (const artifact of envelope.artifacts) {
      rows.push({
        key: `${envelope.sessionId}\0${artifact.id}`,
        sessionId: envelope.sessionId,
        session: envelope.session,
        artifact,
      });
    }
  }
  rows.sort((left, right) => {
    const leftTs = artifactSortTimestamp(left.artifact);
    const rightTs = artifactSortTimestamp(right.artifact);
    if (leftTs !== rightTs) return rightTs < leftTs ? -1 : 1;
    if (left.sessionId !== right.sessionId) {
      return left.sessionId < right.sessionId ? -1 : 1;
    }
    return left.artifact.id < right.artifact.id
      ? -1
      : left.artifact.id > right.artifact.id
        ? 1
        : 0;
  });
  return rows;
}

// 【補足】SSE の同時接続数上限による拒否（HTTP 503 + code 'sse_connection_limit_exceeded'）かを判定する。
// この場合だけ JSON 取得へ切り替えて再試行する。
export function isSseAdmissionRefusal(error: unknown): boolean {
  const info = readDaemonHttpErrorInfo(error);
  return info.status === 503 && info.code === 'sse_connection_limit_exceeded';
}

export function extractArtifactLibraryRequestError(
  error: unknown,
): WorkspaceArtifactLibraryRequestError {
  return readDaemonHttpErrorInfo(error);
}

// 【補足】空の既定値は定数として共有する。毎回新しい [] を作ると参照が変わり、無駄な再レンダーや useMemo の再計算を招くため。
const EMPTY_ROWS: readonly WorkspaceArtifactLibraryRow[] = [];
const EMPTY_ERRORS: readonly DaemonArtifactLibraryMemberError[] = [];
const INITIAL_PROGRESS: WorkspaceArtifactLibraryProgress = {
  received: 0,
  total: undefined,
};

// 【補足】フック本体。workspaceSelector（対象ワークスペース）・refresh・機能フラグが変わるたびに、前回のスキャンを中断して最初からやり直す。
export function useWorkspaceArtifactLibrary({
  workspaceSelector,
  reader,
  features,
}: UseWorkspaceArtifactLibraryOptions): WorkspaceArtifactLibraryState {
  const supported =
    features?.includes(WORKSPACE_ARTIFACT_LIBRARY_FEATURE) === true;
  const streamSupported =
    features?.includes(WORKSPACE_ARTIFACT_LIBRARY_STREAM_FEATURE) === true;

  // 【補足】generationRef: スキャンの世代番号（単調増加）。ownerRef: 現在有効なスキャン。
  // abortRef: 実行中スキャンの AbortController（次のスキャン開始時やアンマウント時に abort する）。
  // readerRef: reader が再生成されても effect を再実行しないよう、最新の reader を ref 経由で参照する。
  const generationRef = useRef(0);
  const ownerRef = useRef<ScanOwner | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const readerRef = useRef(reader);
  readerRef.current = reader;

  const [state, setState] = useState<{
    owner: ScanOwner | undefined;
    scanning: boolean;
    complete: boolean;
    partial: boolean;
    rows: readonly WorkspaceArtifactLibraryRow[];
    sessionErrors: readonly DaemonArtifactLibraryMemberError[];
    requestError: WorkspaceArtifactLibraryRequestError | undefined;
    progress: WorkspaceArtifactLibraryProgress;
  }>({
    owner: undefined,
    scanning: false,
    complete: false,
    partial: false,
    rows: EMPTY_ROWS,
    sessionErrors: EMPTY_ERRORS,
    requestError: undefined,
    progress: INITIAL_PROGRESS,
  });

  const [refreshTick, setRefreshTick] = useState(0);

  const refresh = useCallback(() => {
    setRefreshTick((value) => value + 1);
  }, []);

  // 【補足】スキャン本体の effect。手順:
  // 1. 前のスキャンを中断。機能非対応またはワークスペース未選択なら状態を空にして終了。
  // 2. 新しい世代番号と owner、AbortController を用意し、scanning: true の初期状態を設定する。
  // 3. stream 対応なら runStreamScan()、非対応なら runJsonScan() を実行する。
  // 4. stream が SSE 上限で拒否され、まだ何も受け取っていなければ JSON で取り直す。
  // 5. 失敗時は、受け取った分があれば partial として表示し、requestError を設定する。
  // effect が返す関数（クリーンアップ）でタイマー解除と通信中断を行う。
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = undefined;

    if (!supported || !workspaceSelector) {
      ownerRef.current = undefined;
      setState({
        owner: undefined,
        scanning: false,
        complete: false,
        partial: false,
        rows: EMPTY_ROWS,
        sessionErrors: EMPTY_ERRORS,
        requestError: undefined,
        progress: INITIAL_PROGRESS,
      });
      return;
    }

    const generation = ++generationRef.current;
    const owner: ScanOwner = {
      workspaceKey: workspaceSelector,
      generation,
    };
    ownerRef.current = owner;
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;

    // Abort alone is not ownership proof: a transport may still deliver queued
    // events after abort. Every event and terminal commit checks signal +
    // workspaceKey + monotonic generation.
    // （訳）abort しただけでは「まだこのスキャンが持ち主か」の証明にならない: 通信層は abort 後も
    // キューに溜まったイベントを届けることがある。そのため、各イベント処理と最終確定のたびに
    // signal・workspaceKey・単調増加の世代番号をすべて確認する。
    const isOwnerCurrent = (): boolean =>
      !signal.aborted &&
      ownerRef.current?.workspaceKey === owner.workspaceKey &&
      ownerRef.current?.generation === owner.generation;

    // 【補足】このスキャン内だけで使う可変の作業領域（effect のクロージャ内に閉じている）。
    // envelopes: セッション ID → 受信結果。projectionDirty: 行配列の再計算が必要か。
    // batchTimer / lastCommitAt: React state への反映を間引くためのタイマーと前回反映時刻。
    // sawComplete: 'complete' イベントを受けたか。terminalError: 完了前に受けた 'error' イベントの内容。
    const envelopes = new Map<string, DaemonArtifactLibrarySessionEnvelope>();
    const sessionErrors: DaemonArtifactLibraryMemberError[] = [];
    let progress: WorkspaceArtifactLibraryProgress = {
      received: 0,
      total: undefined,
    };
    let projectionDirty = false;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    let lastCommitAt = 0;
    let currentRows: readonly WorkspaceArtifactLibraryRow[] = EMPTY_ROWS;
    let sawComplete = false;
    let terminalError: WorkspaceArtifactLibraryRequestError | undefined;
    const BATCH_INTERVAL_MS = 50;

    const cancelBatchTimer = () => {
      if (batchTimer !== undefined) {
        clearTimeout(batchTimer);
        batchTimer = undefined;
      }
    };

    // 【補足】必要なときだけ envelopes から行配列を作り直す（並べ替えは重いので、変更があったときに限る）。
    const flushProjectionNow = () => {
      if (!projectionDirty) return;
      projectionDirty = false;
      currentRows =
        envelopes.size === 0
          ? EMPTY_ROWS
          : flattenAndSortWorkspaceArtifacts(envelopes.values());
    };

    // 【補足】スキャン途中の状態を React state に反映する（scanning: true のまま）。配列はコピーして渡し、
    // 後から作業領域を変更しても React 側の値が変わらないようにする。
    const commitProgress = () => {
      if (!isOwnerCurrent()) return;
      lastCommitAt = Date.now();
      flushProjectionNow();
      setState({
        owner,
        scanning: true,
        complete: false,
        partial: false,
        rows: currentRows,
        sessionErrors:
          sessionErrors.length === 0 ? EMPTY_ERRORS : [...sessionErrors],
        requestError: undefined,
        progress: { ...progress },
      });
    };

    // Coalesce both bursts (same tick -> 0ms) and trickle streams (subsequent
    // arrivals within BATCH_INTERVAL_MS) into batched projection sorts;
    // terminal commits cancel the timer and flush immediately.
    // （訳）一度に届く集中（同じ tick 内 → 0ms 後に反映）と、ぽつぽつ届く流れ（前回反映から BATCH_INTERVAL_MS
    // 以内の到着）の両方をまとめて、並べ替えを一括で行う。最終確定ではタイマーを止めて即座に反映する。
    // 【補足】例: 100 セッション分のイベントが続けて届いても、50ms ごとに 1 回だけ並べ替え・再描画する。
    const scheduleBatchCommit = () => {
      if (batchTimer !== undefined) return;
      const delay =
        lastCommitAt === 0
          ? 0
          : Math.max(0, BATCH_INTERVAL_MS - (Date.now() - lastCommitAt));
      batchTimer = setTimeout(() => {
        batchTimer = undefined;
        commitProgress();
      }, delay);
    };

    // 【補足】全件取得完了の状態を確定する（scanning: false, complete: true）。
    const commitCompletedState = () => {
      cancelBatchTimer();
      flushProjectionNow();
      setState({
        owner,
        scanning: false,
        complete: true,
        partial: false,
        rows: currentRows,
        sessionErrors:
          sessionErrors.length === 0 ? EMPTY_ERRORS : [...sessionErrors],
        requestError: undefined,
        progress: { ...progress },
      });
    };

    setState({
      owner,
      scanning: true,
      complete: false,
      partial: false,
      rows: EMPTY_ROWS,
      sessionErrors: EMPTY_ERRORS,
      requestError: undefined,
      progress: INITIAL_PROGRESS,
    });

    // 【補足】JSON 一括取得。結果で作業領域を置き換え、完了状態を確定する。
    const runJsonScan = async () => {
      const result = await readerRef.current.artifactLibrary(
        workspaceSelector,
        { signal },
      );
      if (!isOwnerCurrent()) return;
      envelopes.clear();
      sessionErrors.length = 0;
      for (const envelope of result.sessions) {
        envelopes.set(envelope.sessionId, envelope);
      }
      sessionErrors.push(...result.errors);
      projectionDirty = true;
      const total = result.sessions.length + result.errors.length;
      progress = {
        received: total,
        total,
      };
      sawComplete = true;
      commitCompletedState();
    };

    // 【補足】ストリーム取得。イベント種別ごとの処理:
    // - start: 全セッション数 total を得る。
    // - session: 1 セッション分の成果物を受け取る。session_error: 1 セッション分の失敗を記録する。
    // - complete: 正常終了（集計値で進捗を確定）。error: 完了前なら終端エラーとして記録する。
    // ループ終了後、complete を受けていれば完了、受けていなければ partial（途中終了）として確定する。
    const runStreamScan = async () => {
      for await (const event of readerRef.current.artifactLibraryStream(
        workspaceSelector,
        { signal },
      )) {
        if (!isOwnerCurrent()) return;
        switch (event.type) {
          case 'start':
            progress = { ...progress, total: event.total };
            scheduleBatchCommit();
            break;
          case 'session':
            envelopes.set(event.sessionId, event);
            progress = { ...progress, received: progress.received + 1 };
            projectionDirty = true;
            scheduleBatchCommit();
            break;
          case 'session_error':
            sessionErrors.push({
              sessionId: event.sessionId,
              status: event.status,
              code: event.code,
              message: event.message,
            });
            progress = { ...progress, received: progress.received + 1 };
            scheduleBatchCommit();
            break;
          case 'complete':
            progress = {
              received: event.succeeded + event.failed + event.skipped,
              total: event.total,
            };
            if (!terminalError) {
              sawComplete = true;
            }
            break;
          case 'error':
            if (!sawComplete) {
              terminalError = {
                status: event.status,
                code: event.code,
                message: event.message,
              };
            }
            break;
        }
      }
      cancelBatchTimer();
      if (!isOwnerCurrent()) return;
      if (sawComplete) {
        commitCompletedState();
        return;
      }
      flushProjectionNow();
      // Only `complete` terminates a scan: a disconnect or terminal `error`
      // without `complete` is partial, never silently complete.
      // （訳）スキャンを完了扱いにできるのは `complete` だけ。切断や、`complete` の無い終端 `error` は
      // 部分的な結果であり、黙って完了扱いにはしない。
      setState({
        owner,
        scanning: false,
        complete: false,
        partial: true,
        rows: currentRows,
        sessionErrors:
          sessionErrors.length === 0 ? EMPTY_ERRORS : [...sessionErrors],
        requestError: terminalError,
        progress: { ...progress },
      });
    };

    // 【補足】useEffect のコールバック自体は async にできないため、即時実行の async 関数で非同期処理を開始する。
    // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
    void (async () => {
      try {
        if (streamSupported) {
          try {
            await runStreamScan();
          } catch (error) {
            if (!isOwnerCurrent()) return;
            // SSE admission refusal is sent as a plain HTTP 503 before the
            // stream starts; retry the same scan as JSON within the same
            // generation.
            // （訳）SSE の受け入れ拒否は、ストリーム開始前に通常の HTTP 503 として返される。
            // 同じ世代のまま、同じスキャンを JSON でやり直す。
            if (
              isSseAdmissionRefusal(error) &&
              !sawComplete &&
              envelopes.size === 0
            ) {
              await runJsonScan();
              return;
            }
            throw error;
          }
        } else {
          await runJsonScan();
        }
      } catch (error) {
        cancelBatchTimer();
        if (!isOwnerCurrent()) return;
        if (sawComplete) {
          commitCompletedState();
          return;
        }
        flushProjectionNow();
        const hasPartialData =
          envelopes.size > 0 ||
          sessionErrors.length > 0 ||
          progress.total !== undefined;
        setState({
          owner,
          scanning: false,
          complete: false,
          partial: hasPartialData,
          rows: currentRows,
          sessionErrors:
            sessionErrors.length === 0 ? EMPTY_ERRORS : [...sessionErrors],
          requestError: extractArtifactLibraryRequestError(error),
          progress: { ...progress },
        });
      }
    })();

    return () => {
      cancelBatchTimer();
      controller.abort();
    };
  }, [refreshTick, streamSupported, supported, workspaceSelector]);

  return {
    scanning: state.scanning,
    complete: state.complete,
    partial: state.partial,
    rows: state.rows,
    sessionErrors: state.sessionErrors,
    requestError: state.requestError,
    progress: state.progress,
    owner: state.owner,
    refresh,
  };
}
