// 【補足】このファイルの役割: 「コンテキスト使用量」UI（ポップオーバー/パネル）から
// コンテキスト圧縮（/compress）を実行するためのコントロール一式を組み立てるフック。
// 圧縮の可否（canCompress）、実行中フラグ、結果、使用量の再取得関数を返す。
// - 呼び出し元: client/App.tsx（主セッション用）、client/components/ChatPane.tsx（分割表示の各ペイン用）
// - 結果の表示: client/components/ContextUsagePopover.tsx、ContextCompressionFeedback.tsx、
//   client/components/artifacts/ContextUsagePanel.tsx
// - 入力欄から直接打たれた /compress の後処理は useContextCompressionReconcile.ts が担う。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonConnectionState,
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
  DaemonSessionOwnerGuard,
  DaemonSessionOwnerSnapshot,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { isGoalGateBlocked } from '../utils/goalGate';

// 【補足】判別可能なユニオン型（discriminated union）。kind の値で型が絞り込まれ、
// 'completed' のときだけ usage を持つ。Java の sealed interface + record に近い。
type CompressionResult =
  | { kind: 'completed'; usage: DaemonSessionContextUsageStatus }
  | { kind: 'failed' | 'cancelled' | 'refreshFailed' | 'interrupted' };

export interface ContextCompressionControls {
  canCompress: boolean;
  compressing: boolean;
  result?: CompressionResult | { kind: 'compressed' | 'noop' };
  compress(): Promise<void>;
}

export interface ContextUsageControls extends ContextCompressionControls {
  sessionId: string;
  result?: CompressionResult;
  captureOwner(): DaemonSessionOwnerSnapshot;
  getContextUsage: DaemonSessionActions['getContextUsage'];
}

// 【補足】コントロールを登録し、登録解除関数を返す関数の型（App.tsx/ChatPane.tsx/SplitView.tsx で使用）。
export type RegisterContextUsageControls = (
  controls: ContextUsageControls,
) => () => void;

export function useContextUsageControls({
  connection,
  actions,
  ownerGuard,
  busy,
  writeBlocked,
  onBeforeCompress,
}: {
  connection: DaemonConnectionState;
  actions: DaemonSessionActions;
  ownerGuard: DaemonSessionOwnerGuard;
  busy: boolean;
  writeBlocked: boolean;
  onBeforeCompress: () => void;
}): ContextUsageControls | undefined {
  // 【補足】圧縮が可能な条件: セッションあり・接続済み・トランスクリプト読み込み/追いつき中でない・
  // 処理中（busy）でない・書き込み禁止でない・ゴールゲートでブロックされていない・
  // daemon が組み込みコマンド 'compress' を公開している。
  const available =
    Boolean(connection.sessionId) &&
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp &&
    !busy &&
    !writeBlocked &&
    !isGoalGateBlocked(connection) &&
    connection.commands?.some(
      (command) =>
        command.name === 'compress' && command.source === 'builtin-command',
    ) === true;
  const sessionId = connection.sessionId;
  const workspaceCwd = connection.workspaceCwd;
  const scope = useMemo(
    () => ({ sessionId, workspaceCwd }),
    [sessionId, workspaceCwd],
  );
  // 【補足】scope（セッション ID + ワークスペース）は useMemo で同一参照を保つので、
  // 参照比較（===）で「同じセッションかどうか」を判定できる。latest は非同期処理の途中で
  // 最新の可否・スコープを参照するための ref（クロージャが古い値を掴む問題の回避）。
  const latest = useRef({ available, scope });
  latest.current = { available, scope };
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = useRef<typeof scope | undefined>(undefined);
  const [operation, setOperation] = useState<{
    scope: typeof scope;
    result?: CompressionResult;
  }>();
  const currentOperation = operation?.scope === scope ? operation : undefined;
  // 【補足】圧縮の手順:
  // 1) アンマウント済み・利用不可・スコープ変更済み・同スコープで実行中なら何もしない
  // 2) 所有者スナップショットを取り、実行中状態にする
  // 3) onBeforeCompress() の後、'/compress' をプロンプトとして送信（入力履歴には残さない）
  // 4) キャンセルなら cancelled、成功なら getContextUsage(syncCounters) で使用量を取り直す
  // 5) 途中で所有者が変わった（別クライアントに奪われた等）なら interrupted とする
  // settle() はスコープがまだ現在のものの場合だけ結果を状態に反映する。
  const compress = useCallback(async () => {
    if (
      !mounted.current ||
      !latest.current.available ||
      latest.current.scope !== scope ||
      pending.current === scope
    ) {
      return;
    }
    const owner = ownerGuard.capture();
    pending.current = scope;
    setOperation({ scope });
    const isCurrent = () => mounted.current && latest.current.scope === scope;
    const settle = (result: CompressionResult) => {
      if (isCurrent()) {
        setOperation({
          scope,
          result: owner.isCurrent() ? result : { kind: 'interrupted' },
        });
      }
    };
    try {
      onBeforeCompress();
      const result = await actions.sendPrompt('/compress', {
        suppressInputHistory: true,
      });
      if (!isCurrent()) return;
      if (!owner.isCurrent()) {
        settle({ kind: 'interrupted' });
        return;
      }
      if (result.stopReason === 'cancelled') {
        settle({ kind: 'cancelled' });
        return;
      }
      try {
        const usage = await actions.getContextUsage({
          detail: true,
          silent: true,
          syncCounters: true,
        });
        settle(
          usage.sessionId === sessionId && usage.usage.contextWindowSize > 0
            ? { kind: 'completed', usage }
            : { kind: 'refreshFailed' },
        );
      } catch {
        settle({ kind: 'refreshFailed' });
      }
    } catch {
      settle({ kind: 'failed' });
    } finally {
      if (pending.current === scope) pending.current = undefined;
    }
  }, [actions, onBeforeCompress, ownerGuard, sessionId, scope]);

  const compressing = Boolean(currentOperation && !currentOperation.result);
  const result = currentOperation?.result;
  return useMemo(
    () =>
      sessionId
        ? {
            sessionId,
            canCompress: available && !compressing,
            compressing,
            result,
            compress,
            getContextUsage: actions.getContextUsage,
            captureOwner: () => ownerGuard.capture({ includeRecovery: true }),
          }
        : undefined,
    [sessionId, available, compressing, result, compress, actions, ownerGuard],
  );
}
