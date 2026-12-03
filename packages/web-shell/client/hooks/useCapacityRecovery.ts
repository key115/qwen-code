// 【補足】このファイルの役割: daemon の ACP 子プロセス（エージェント実行ランタイム）が同時実行数の
// 上限に達して操作が失敗したとき、「他ワークスペースのランタイムを停止して枠を空け、元の操作を再開する」
// 回復ダイアログを開くための intent（意図）を管理する React フック。
// - 呼び出し元: client/App.tsx（offer を各所のエラー処理から呼ぶ）と client/components/ChatPane.tsx。
// - intent を受け取って描画するのは components/workspaces/CapacityRecoveryDialog.tsx。
// - 2 つの入口がある: (1) 呼び出し側がエラーを捕まえて offer() を直接呼ぶ、
//   (2) 接続状態 connection.capacityRecovery（セッション読み込み/再開の失敗）を effect で検知して自動で offer する。
// - 同時に開く intent は 1 つだけ。クライアント（接続先 daemon）が変わったりアンマウントされたら無効化する。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
} from '../daemon/session/types';
import { isRecoverableAcpCapacityError } from '../daemon/session/httpErrors';
import type { CapacityRecoveryIntent } from '../components/workspaces/CapacityRecoveryDialog';

export function useCapacityRecovery(
  client: DaemonClient | undefined,
  features: readonly string[] | undefined,
  connection: DaemonConnectionState,
  actions: Pick<DaemonSessionActions, 'loadSession' | 'resumeSession'>,
) {
  // 【補足】状態と ref の役割:
  // - intent / intentRef: 現在開いている回復の意図。state は描画用、ref は同一レンダー内の
  //   連続呼び出しでも即座に「開いている」と判定できるようにするための同期的なコピー。
  // - owner: client ごとの所有者トークン。client が変わると新しいオブジェクトに差し替わり、
  //   古い client で作った intent の isCurrent() が false になる（参照の同一性で世代を判定する手法）。
  // - mounted: アンマウント後に intent を無効化するためのフラグ。
  // - latest: 最新の connection / actions を ref で保持し、後から呼ばれる resume()/isCurrent() で参照する。
  const [intent, setIntent] = useState<CapacityRecoveryIntent>();
  const intentRef = useRef<CapacityRecoveryIntent | undefined>(undefined);
  const owner = useRef({ client });
  if (owner.current.client !== client) owner.current = { client };
  const renderOwner = owner.current;
  const mounted = useRef(true);
  const latest = useRef({ connection, actions });
  latest.current = { connection, actions };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // 【補足】daemon がランタイム停止機能（workspace_runtime_stop）を公開しているときだけ回復を提案できる。
  const supported = features?.includes('workspace_runtime_stop') === true;
  // 【補足】offer(error, continuation): 回復ダイアログを開くよう提案する。開いたら true を返す。
  // 次のいずれかなら何もせず false: client なし／既に intent が開いている／render 時の所有者が古い／
  // 機能非対応／回復可能な容量エラーではない（daemon/session/httpErrors.ts の isRecoverableAcpCapacityError）／
  // 継続処理側が既に無効。
  // 作成する intent の isCurrent() は「マウント中」「同じ client 世代」「継続処理が有効」の 3 条件を合成する。
  // `Omit<T, 'client'>` は T から client プロパティを除いた型を作るユーティリティ型（client はここで補う）。
  const offer = useCallback(
    (error: unknown, continuation: Omit<CapacityRecoveryIntent, 'client'>) => {
      if (
        !client ||
        intentRef.current !== undefined ||
        owner.current !== renderOwner ||
        !supported ||
        !isRecoverableAcpCapacityError(error) ||
        !continuation.isCurrent()
      )
        return false;
      const capturedOwner = renderOwner;
      intentRef.current = {
        ...continuation,
        client,
        isCurrent: () =>
          mounted.current &&
          owner.current === capturedOwner &&
          continuation.isCurrent(),
      };
      setIntent(intentRef.current);
      return true;
    },
    [client, supported, renderOwner],
  );
  // 【補足】接続状態に載ってきた容量エラー（セッション読み込み/再開の失敗）を自動で offer する effect。
  // offered は「既に処理済みの recovery オブジェクト」を覚えておき、同じ失敗で何度もダイアログを開かないようにする。
  // resume() は recovery.mode に応じて loadSession / resumeSession をブラケット記法で選んで再実行する。
  // isCurrent() は接続状態がまだ同じ recovery を保持し status が 'error' のままである間だけ true。
  // 依存配列に intent を含めるため intent の開閉時にも再評価される【推測】（記録済みの recovery は
  // offered の判定で再提案されないので、下の英語コメントの記録処理が無限再表示を防ぐ要になる）。
  // `DaemonConnectionState['capacityRecovery']` はインデックスアクセス型で、プロパティの型を取り出す。
  const offered = useRef<DaemonConnectionState['capacityRecovery']>(undefined);
  useEffect(() => {
    const recovery = connection.capacityRecovery;
    if (!recovery || offered.current === recovery) return;
    const accepted = offer(recovery.error, {
      requesterCwd:
        recovery.sessionContext?.kind === 'workspace'
          ? recovery.sessionContext.cwd
          : undefined,
      isCurrent: () =>
        latest.current.connection.capacityRecovery === recovery &&
        latest.current.connection.status === 'error',
      resume: () =>
        latest.current.actions[
          recovery.mode === 'load' ? 'loadSession' : 'resumeSession'
        ](recovery.sessionId, { sessionContext: recovery.sessionContext }),
    });
    // A rejection caused by another open intent must be recorded too:
    // otherwise dismissing that intent re-offers the same recovery and the
    // chooser re-opens on Cancel forever. Rejections with no intent open
    // (e.g. the capability arriving late) stay retryable.
    //
    // 日本語
    // 別の intent が開いていたために拒否された場合も「処理済み」として記録しなければならない。
    // そうしないと、その intent を閉じた瞬間に同じ recovery が再提案され、Cancel を押すたびに
    // 選択ダイアログが永遠に開き直してしまう。intent が開いていない状態での拒否
    // （例: 機能フラグ workspace_runtime_stop が遅れて届く場合）は、後で再試行できるよう記録しない。
    if (accepted || intentRef.current !== undefined) offered.current = recovery;
  }, [connection.capacityRecovery, offer, intent]);
  // 【補足】戻り値: intent（ダイアログに渡す。undefined なら非表示）、offer（手動提案）、
  // dismiss（ダイアログを閉じたときに呼び、ref と state の両方をクリアする）。
  return {
    intent,
    offer,
    dismiss: () => {
      intentRef.current = undefined;
      setIntent(undefined);
    },
  };
}
