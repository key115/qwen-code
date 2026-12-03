// 【補足】このファイルの役割: セッションの成果物（artifact）一覧が変化したときに、Web Shell を埋め込む
// ホストアプリのコールバック（onSessionArtifactsChange、client/customization.tsx の公開 API）へ通知するフック。
// client/App.tsx の useSessionArtifactsChange({...}) から呼ばれる。
// 通知の reason は 2 種類:
// - 'restore': セッションを開いて最初に一覧が揃ったとき（既存の成果物の復元）
// - 'change' : daemon のイベント（artifactsVersion の増加）や内容の変化で一覧が変わったとき
// 内容が実質同じなら通知しないよう、正規化した JSON 文字列（シグネチャ）で前回と比較する。
import { useEffect, useRef } from 'react';
import { useWorkspaceEventSignals } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import type {
  WebShellSessionArtifactsChange,
  WebShellSessionArtifactsChangeReason,
} from '../customization';

// 【補足】引数。ready=接続済みで transcript 読み込みや追いつき中でないか、hydrated=daemon から正式取得済みか、
// artifactsByTurn=ターン ID ごとの成果物一覧（client/App.tsx の getArtifactsByTurn で作る）、onChange=通知先。
interface SessionArtifactsChangeOptions {
  sessionId?: string;
  ready: boolean;
  hydrated: boolean;
  artifacts: readonly DaemonSessionArtifact[];
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
  onChange?: (change: WebShellSessionArtifactsChange) => void;
}

// 【補足】オブジェクトのキーを辞書順に並べ替えた形へ再帰的に変換する（正規化）。
// JSON.stringify はキーの挿入順に出力するため、中身が同じでもキー順が違うと別の文字列になる。それを防ぐ。
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  }
  return value;
}

// 【補足】一覧全体とターン別一覧を正規化して 1 本の文字列にしたもの。変化検知の比較キーとして使う。
// Map は JSON.stringify で中身が出ないため、[キー, 値] 配列の配列に変換し、ターン ID 順に並べる。
function snapshotSignature(
  artifacts: readonly DaemonSessionArtifact[],
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>,
): string {
  return JSON.stringify(
    canonicalize({
      artifacts,
      artifactsByTurn: Array.from(artifactsByTurn.entries()).sort(
        ([left], [right]) => left.localeCompare(right),
      ),
    }),
  );
}

// 【補足】ターン別一覧の Map と各配列をコピーする。ホスト側へ渡したデータが、後で内部の配列変更に
// 引きずられたり、ホスト側の変更が内部に影響したりしないようにするため。
function cloneProjection(
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>,
): ReadonlyMap<string, readonly DaemonSessionArtifact[]> {
  return new Map(
    Array.from(artifactsByTurn, ([turnId, artifacts]) => [
      turnId,
      [...artifacts],
    ]),
  );
}

export function useSessionArtifactsChange({
  sessionId,
  ready,
  hydrated,
  artifacts,
  artifactsByTurn,
  onChange,
}: SessionArtifactsChangeOptions): void {
  const artifactsVersion = useWorkspaceEventSignals()?.artifactsVersion;
  // 【補足】再描画をまたいで保持する内部状態（変更しても再描画は起きない）。
  // pendingReason=次に通知すべき理由、lastSignature=最後に通知した内容のシグネチャ、sequence=通知の連番。
  const stateRef = useRef<{
    sessionId?: string;
    artifactsVersion?: number;
    pendingReason?: WebShellSessionArtifactsChangeReason;
    lastSignature?: string;
    sequence: number;
  }>({
    sessionId,
    artifactsVersion,
    sequence: 0,
  });

  // 【補足】判定の流れ:
  // 1. セッションが変わったら内部状態をリセットする（次の通知は 'restore' になる）
  //    同じセッションで artifactsVersion が変わったら 'change' を保留する
  // 2. セッション・コールバック・ready・hydrated が揃っていなければ待つ（保留理由は残る）
  // 3. 未通知かつ保留理由なし → 'restore'、通知済みで内容が変わった → 'change'
  // 4. 内容が前回通知と同じなら保留を消して何もしない（version が変わっても実質変化なしなら通知しない）
  // 5. 通知を組み立てて連番を進め、コールバックを呼ぶ。ホスト側の例外は握りつぶしてログだけ出す
  //    （ホストのバグで Web Shell 本体の描画が壊れないようにするため）
  useEffect(() => {
    let state = stateRef.current;
    if (state.sessionId !== sessionId) {
      state = {
        sessionId,
        artifactsVersion,
        sequence: 0,
      };
      stateRef.current = state;
    } else {
      const previousVersion = state.artifactsVersion;
      state.artifactsVersion = artifactsVersion;
      if (
        previousVersion !== undefined &&
        artifactsVersion !== undefined &&
        previousVersion !== artifactsVersion
      ) {
        state.pendingReason = 'change';
      }
    }
    if (!sessionId || !onChange || !ready || !hydrated) return;

    const signature = snapshotSignature(artifacts, artifactsByTurn);
    if (
      state.lastSignature === undefined &&
      state.pendingReason === undefined
    ) {
      state.pendingReason = 'restore';
    }
    if (
      state.lastSignature !== undefined &&
      state.lastSignature !== signature &&
      state.pendingReason === undefined
    ) {
      state.pendingReason = 'change';
    }
    if (state.lastSignature === signature) {
      state.pendingReason = undefined;
      return;
    }
    if (!state.pendingReason) return;

    const change: WebShellSessionArtifactsChange = {
      reason: state.pendingReason,
      sessionId,
      sequence: state.sequence + 1,
      artifacts: [...artifacts],
      artifactsByTurn: cloneProjection(artifactsByTurn),
    };
    state.sequence = change.sequence;
    state.lastSignature = signature;
    state.pendingReason = undefined;
    try {
      onChange(change);
    } catch (error) {
      console.error(
        '[WebShell] onSessionArtifactsChange listener failed:',
        error,
      );
    }
  }, [
    artifacts,
    artifactsVersion,
    artifactsByTurn,
    hydrated,
    onChange,
    ready,
    sessionId,
  ]);
}
