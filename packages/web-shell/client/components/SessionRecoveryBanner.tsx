import { isDaemonTurnError } from '@qwen-code/sdk/daemon';
import { useEffect, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
  useStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../i18n';
import { Button } from './ui/button';

// 【補足】このファイルの役割: デーモン（qwen serve）の再起動などで前回のターンが途中で中断された
// セッションを開いたとき、「前回のリクエストは中断されました」等の案内と「実行を続ける」ボタンを
// 出すバナー。表示内容はセッションコンテキストの recovery 情報（kind: clean / interrupted_prompt /
// interrupted_turn / degraded_history、canContinue、cancellationConfirmationId）で決まる。
// 呼び出し元: App.tsx のメインチャット入力部と components/ChatPane.tsx。
// ボタン押下で daemon-react-sdk の actions.continueSession() を呼び、デーモンに続行を依頼する。
// blocked=true のときは（呼び出し側が他の UI を優先したい場合に）何も表示しない。

export function SessionRecoveryBanner({
  blocked = false,
}: {
  blocked?: boolean;
}) {
  const connection = useConnection();
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const streamingState = useStreamingState();
  const { t } = useI18n();
  // 【補足】ownerGuard.capture() は「今どのセッションを表示しているか」のスナップショットを取り、
  // 後で isCurrent() により、非同期処理の完了時点でもまだ同じセッションを表示しているか確認できる
  // （実装: client/daemon/session/DaemonSessionProvider.tsx の ownerGuardValue）。
  // includeRecovery: true なら、その間に新たなリカバリーが始まっていないかも比較する。
  // これにより、セッション切替後に古い要求の結果で別セッションの表示を汚すことを防ぐ。
  // ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript のユーティリティ型。
  // pendingRef は実行中の続行要求（の所有者）を保持し、二重送信を防ぐ同期的なロックとして使う
  // （state と違い、セット直後から即座に参照できる）。
  const pendingRef = useRef<ReturnType<typeof ownerGuard.capture> | null>(null);
  const [pending, setPending] = useState(false);
  const [failedOwner, setFailedOwner] = useState<ReturnType<
    typeof ownerGuard.capture
  > | null>(null);
  // 【補足】失敗表示は、失敗を記録したときと同じセッション・同じリカバリー世代を見ている間だけ有効。
  const failed = failedOwner?.isCurrent() === true;
  const recovery = connection.context?.recovery;

  // 【補足】セッション（ID または作業ディレクトリ）が切り替わったら、実行中・失敗状態をリセットする。
  useEffect(() => {
    pendingRef.current = null;
    setPending(false);
    setFailedOwner(null);
  }, [connection.sessionId, connection.workspaceCwd]);

  // 【補足】ストリーミングが始まった（＝続行に成功した、または別のプロンプトが走った）ら失敗表示を消す。
  useEffect(() => {
    if (streamingState !== 'idle') setFailedOwner(null);
  }, [streamingState]);

  // 【補足】バナーを出さない条件（いずれかに該当すれば null を返す）:
  // - 呼び出し側から blocked 指定、未接続、トランスクリプト読み込み中・追いつき（catch-up）中
  // - セッション ID 未確定、またはコンテキストが別セッションのもの（切替直後の古い情報）
  // - ストリーミング中（すでに何かが実行されている）
  // - 失敗表示中でなく、かつ recovery 情報が無い / clean / 続行不可（ただし degraded_history は
  //   続行できなくても「履歴が不完全」という案内を出すため表示対象に残す）
  if (
    blocked ||
    connection.status !== 'connected' ||
    connection.loadingTranscript ||
    connection.catchingUp ||
    !connection.sessionId ||
    connection.context?.sessionId !== connection.sessionId ||
    streamingState !== 'idle' ||
    (!failed &&
      (!recovery ||
        recovery.kind === 'clean' ||
        (!recovery.canContinue && recovery.kind !== 'degraded_history')))
  ) {
    return null;
  }

  // 【補足】「続行」ボタンの処理。流れ:
  // 1. 実行中なら何もしない（二重クリック防止）。
  // 2. キャンセル理由が記録されていない旧セッション（cancellationConfirmationId あり）では
  //    window.confirm で利用者に確認し、確認中にセッションが切り替わっていたら中止する。
  // 3. 現在のセッションを所有者として記録し、actions.continueSession() をデーモンへ送る。
  // 4. ターン実行由来のエラー（isDaemonTurnError）は無視する（【推測】ターンのエラーとして
  //    トランスクリプト側に表示されるため）。
  //    それ以外の失敗は、まだ同じセッションを表示している場合のみ失敗表示にする。
  // 5. finally で、自分が出した要求のときだけ実行中フラグを解除する。
  const continueSession = async () => {
    if (pendingRef.current) return;
    const confirmCancellation = recovery?.cancellationConfirmationId;
    if (confirmCancellation) {
      // Re-check identity after the blocking dialog; only when one was shown.
      // （ブロッキングするダイアログの後に、表示中のセッションが同一かを再確認する。ダイアログを出したときだけ行う。）
      // 【補足】window.confirm は応答まで JavaScript の実行を止める同期ダイアログなので、
      // その間に別経路でセッションが切り替わる可能性がある。
      const confirmationOwner = ownerGuard.capture({ includeRecovery: true });
      if (!window.confirm(t('session.recovery.confirmCancellation'))) return;
      if (!confirmationOwner.isCurrent()) return;
    }
    const owner = ownerGuard.capture();
    pendingRef.current = owner;
    setPending(true);
    setFailedOwner(null);
    try {
      await actions.continueSession(
        confirmCancellation ? { confirmCancellation } : undefined,
      );
    } catch (error) {
      if (isDaemonTurnError(error)) return;
      if (owner.isCurrent()) {
        setFailedOwner(ownerGuard.capture({ includeRecovery: true }));
      }
    } finally {
      if (pendingRef.current === owner) {
        pendingRef.current = null;
        setPending(false);
      }
    }
  };

  return (
    <div
      className="mb-2 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
      role="status"
      data-testid="session-recovery-banner"
    >
      <div>
        {recovery && recovery.kind !== 'clean' && (
          <p>{t(`session.recovery.${recovery.kind}`)}</p>
        )}
        {recovery?.cancellationConfirmationId && (
          <p>{t('session.recovery.unknownCancellation')}</p>
        )}
        {failed && <p role="alert">{t('session.recovery.failed')}</p>}
      </div>
      {recovery?.canContinue && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => void continueSession()}
        >
          {t(
            pending
              ? 'session.recovery.continuing'
              : recovery.cancellationConfirmationId
                ? 'session.recovery.confirmContinue'
                : 'session.recovery.continue',
          )}
        </Button>
      )}
    </div>
  );
}
