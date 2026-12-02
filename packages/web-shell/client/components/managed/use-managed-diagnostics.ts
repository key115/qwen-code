import { useEffect, useMemo, useState } from 'react';
import type {
  ManagedDiagnosticAgentTrace,
  ManagedDiagnosticContextUsage,
  ManagedDiagnosticResources,
  ManagedDiagnosticStats,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';

// 【補足】このファイルの役割: Managed セッションの診断パネル（コンテキスト使用量・統計・リソース・
// エージェントトレース）のデータを取得する React フック useManagedDiagnostics を提供する。
// 主な呼び出し元: ManagedDiagnosticsPanel.tsx。
// タブごとに provider（ManagedDiagnosticsProvider）の別 API を呼び、実行中セッションの統計/エージェント
// タブはタブが表示中のときだけ 5 秒間隔でポーリングする。エージェントタブはカーソルでページングする。

// 【補足】診断パネルのタブ種別（文字列リテラルのユニオン型。Java の enum に近い使い方）。
export type ManagedDiagnosticsTab =
  | 'context'
  | 'statistics'
  | 'resources'
  | 'agents';
// 【補足】判別可能なユニオン型（discriminated union）。kind の値によって value の型が決まり、
// `if (snapshot.kind === 'agents')` と分岐すると TypeScript が value を ManagedDiagnosticAgentTrace に絞り込む。
export type ManagedDiagnosticsSnapshot =
  | { kind: 'context'; value: ManagedDiagnosticContextUsage }
  | { kind: 'statistics'; value: ManagedDiagnosticStats }
  | { kind: 'resources'; value: ManagedDiagnosticResources }
  | { kind: 'agents'; value: ManagedDiagnosticAgentTrace };

// 【補足】引数はオブジェクトの分割代入（destructuring）で受け取る。enabled = true は既定値。
// - running: セッションが実行中か（ポーリングの要否に使う）
// - revision: 変化すると再取得を促す外部のリビジョン値
// - enabled: false の間は取得しない（パネル非表示時など）
export function useManagedDiagnostics({
  provider,
  sessionId,
  clientId,
  tab,
  running,
  revision,
  enabled = true,
}: {
  provider: ManagedDiagnosticsProvider;
  sessionId: string;
  clientId: string;
  tab: ManagedDiagnosticsTab;
  running: boolean;
  revision?: string;
  enabled?: boolean;
}) {
  // 【補足】owner は (provider, sessionId, clientId, tab) の組。frame / paging に owner を記録しておき、
  // タブやセッションが変わった直後に前のタブのデータを表示しないよう参照比較で判定する。
  const owner = useMemo(
    () => ({ provider, sessionId, clientId, tab }),
    [provider, sessionId, clientId, tab],
  );
  const [frame, setFrame] = useState<{
    owner: object;
    snapshot?: ManagedDiagnosticsSnapshot;
    loading: boolean;
    error: boolean;
  }>();
  const [paging, setPaging] = useState<{
    owner: object;
    cursors: Array<string | undefined>;
  }>();
  const [refreshRevision, setRefreshRevision] = useState(0);
  // 【補足】cursors はページングの履歴スタック。末尾が現在ページのカーソル（undefined は先頭ページ）。
  // 「前へ」は末尾を取り除き、「次へ」は nextCursor を積む。`.at(-1)` は配列の末尾要素を返す。
  const cursors = paging?.owner === owner ? paging.cursors : [undefined];
  const cursor = cursors.at(-1);
  const current = frame?.owner === owner ? frame : undefined;

  // 【補足】取得の副作用。inFlight で同時実行を防ぎ、AbortController でアンマウントや依存変更時に中断する。
  // 取得結果の sessionId / schemaVersion が想定と異なる場合はエラー扱い（別セッションや未知の形式の混入防止）。
  // タブが再表示（visibilitychange）されたときも再取得する。
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let inFlight = false;
    const read = async (): Promise<ManagedDiagnosticsSnapshot> => {
      const options = { clientId, signal: abort.signal };
      switch (tab) {
        case 'context':
          return {
            kind: tab,
            value: await provider.getContextUsage(sessionId, options),
          };
        case 'statistics':
          return {
            kind: tab,
            value: await provider.getStatistics(sessionId, options),
          };
        case 'resources':
          return {
            kind: tab,
            value: await provider.getResources(sessionId, options),
          };
        case 'agents':
          return {
            kind: tab,
            value: await provider.listAgentTrace(sessionId, {
              ...options,
              cursor,
              limit: 20,
            }),
          };
      }
    };
    const refresh = async () => {
      if (abort.signal.aborted || inFlight) return;
      inFlight = true;
      // 【補足】読み込み中も同じ owner の前回スナップショットは残し、画面がちらつかないようにする。
      setFrame((previous) => ({
        owner,
        snapshot: previous?.owner === owner ? previous.snapshot : undefined,
        loading: true,
        error: false,
      }));
      try {
        const snapshot = await read();
        if (abort.signal.aborted) return;
        if (
          snapshot.value.sessionId !== sessionId ||
          snapshot.value.schemaVersion !== 1
        ) {
          throw new Error('Managed diagnostics identity mismatch');
        }
        setFrame({ owner, snapshot, loading: false, error: false });
      } catch {
        if (!abort.signal.aborted) {
          setFrame({ owner, loading: false, error: true });
        }
      } finally {
        inFlight = false;
      }
    };
    const visibleRefresh = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    void refresh();
    const polling = running && (tab === 'statistics' || tab === 'agents');
    const timer = polling
      ? window.setInterval(visibleRefresh, 5_000)
      : undefined;
    document.addEventListener('visibilitychange', visibleRefresh);
    return () => {
      abort.abort();
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibleRefresh);
    };
  }, [
    provider,
    sessionId,
    clientId,
    tab,
    owner,
    cursor,
    running,
    revision,
    refreshRevision,
    enabled,
  ]);

  return {
    snapshot: current?.snapshot,
    loading: enabled && (current?.loading ?? true),
    error: enabled && (current?.error ?? false),
    refresh: () => setRefreshRevision((value) => value + 1),
    hasPrevious: cursors.length > 1,
    previous: () => setPaging({ owner, cursors: cursors.slice(0, -1) }),
    next: () => {
      const snapshot = current?.snapshot;
      if (snapshot?.kind === 'agents' && snapshot.value.nextCursor) {
        setPaging({ owner, cursors: [...cursors, snapshot.value.nextCursor] });
      }
    },
  };
}
