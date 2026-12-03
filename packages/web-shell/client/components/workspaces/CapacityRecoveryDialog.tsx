import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { isRecord } from '../../daemon/session/httpErrors';
import { useEffect, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonRuntimeStopOptions,
  DaemonRuntimeStopResult,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useInteractionBlocker } from '../../interactionBlockContext';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import { RadioGroup, RadioGroupItem } from '../ui/radio-group';

// 【補足】このファイルの役割: daemon の ACP 子プロセス（エージェント実行ランタイム）が同時実行数の
// 上限に達してセッション開始に失敗したとき、ユーザーに「他のワークスペースのランタイムを停止して
// 枠を空ける」選択肢を提示する回復ダイアログ。
// 1. 開いた時点で daemon の runtimeStopOptions() から停止候補一覧を取得
// 2. ユーザーがワークスペースを 1 つ選び、stopRuntime() で停止（楽観的並行性制御のため
//    channelId / runtimeEpoch / stopToken / セッション ID 一覧を「期待値」として送る）
// 3. 停止かつ枠解放（released）が確認できたら intent.resume() で元の操作を再開する
// 呼び出し元: hooks/useCapacityRecovery.ts が intent を生成し、client/App.tsx が本ダイアログを描画する。

// 【補足】回復の「意図（intent）」。失敗した操作を後で再開するための情報を保持する。
// - requesterCwd: 枠を必要としているワークスペース（自分自身は停止候補から除外する）
// - isCurrent(): この intent がまだ有効か（接続先の切り替えやアンマウントで無効になる）
// - resume(): 失敗した操作（セッションの読み込み／再開）を再実行する
export interface CapacityRecoveryIntent {
  client: DaemonClient;
  requesterCwd?: string;
  isCurrent(): boolean;
  resume(): Promise<unknown>;
}

export function CapacityRecoveryDialog({
  intent,
  onClose,
}: {
  intent: CapacityRecoveryIntent;
  onClose(): void;
}) {
  const { t } = useI18n();
  const registerInteractionBlocker = useInteractionBlocker();
  useEffect(() => registerInteractionBlocker(), [registerInteractionBlocker]);
  const [options, setOptions] = useState<DaemonRuntimeStopOptions>();
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [outcome, setOutcome] = useState<DaemonRuntimeStopResult>();
  const [unknownOutcome, setUnknownOutcome] = useState(false);
  const [failedResponse, setFailedResponse] = useState(false);
  const [continued, setContinued] = useState(false);
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const consumed = useRef(false);
  const target = useRef<{ workspaceId: string; token: string } | undefined>(
    undefined,
  );
  // 【補足】mounted: アンマウント後の setState 防止。inFlight: stop() の多重実行防止。
  // consumed: resume() を 1 回だけ実行するためのラッチ。target: 直前に停止要求した
  // ワークスペースとトークン（refresh() 時に lastStop レシートと突き合わせて結果を復元する）。
  // remotePending: 停止結果が不明・停止中・失敗したが未解放のいずれかで、daemon 側の処理待ちの状態。
  const releasePending = outcome?.state === 'failed' && !outcome.released;
  const remotePending =
    unknownOutcome || outcome?.state === 'stopping' || releasePending;
  const current = intent.isCurrent();
  const candidate = options?.workspaces.find(
    (workspace) => workspace.workspaceId === selected,
  );

  const refresh = async () => {
    setBusy(true);
    try {
      const next = await intent.client.runtimeStopOptions();
      if (!mounted.current) return;
      setError(undefined);
      setOptions(next);
      setSelected('');
      const receipt = next.workspaces.find(
        (workspace) => workspace.workspaceId === target.current?.workspaceId,
      )?.lastStop;
      if (receipt && receipt.stopToken === target.current?.token) {
        setOutcome(receipt);
        setUnknownOutcome(false);
      }
    } catch (cause) {
      if (mounted.current)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
    // Each dialog instance belongs to one captured recovery intent.
    // 日本語: 各ダイアログのインスタンスは捕捉した 1 つの回復 intent に属する（依存配列は intent のみで十分）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent]);

  const resume = async () => {
    if (!mounted.current || consumed.current || !intent.isCurrent()) return;
    consumed.current = true;
    setContinued(true);
    try {
      await intent.resume();
      if (mounted.current) onClose();
    } catch (cause) {
      if (!mounted.current) return;
      // A rejected continuation never consumed the intent: release the latch
      // so Continue stays retryable instead of leaving an inert dialog.
      // 日本語: 再開（continuation）が reject された場合は intent を消費していないので、ラッチを外して
      // 「続行」を再試行可能にする（反応しないダイアログを残さないため）。
      consumed.current = false;
      setContinued(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  // 【補足】stop(): 選択中のワークスペースのランタイムを停止する。自ワークスペースや停止不可の候補、
  // 無効になった intent では何もしない。リクエスト前に unknownOutcome=true としておき、
  // 応答が得られなかった（ネットワーク断など）場合は「結果不明」として扱う。
  // エラー時、認可エラー（401/403/404）や「確実に停止していない」ことを示すエラーコードなら
  // 結果不明フラグを下ろす。最後に refresh() で最新状態（lastStop レシート）を取り直す。
  const stop = async () => {
    if (
      inFlight.current ||
      !candidate?.canStop ||
      !candidate.channelId ||
      !intent.isCurrent() ||
      candidate.cwd === intent.requesterCwd
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    setUnknownOutcome(true);
    setFailedResponse(false);
    setOutcome(undefined);
    target.current = {
      workspaceId: candidate.workspaceId,
      token: candidate.stopToken,
    };
    try {
      const result = await intent.client
        .workspaceById(candidate.workspaceId)
        .stopRuntime({
          confirmInterruptions: true,
          expectedChannelId: candidate.channelId,
          expectedRuntimeEpoch: candidate.runtimeEpoch,
          expectedStopToken: candidate.stopToken,
          expectedSessionIds: candidate.sessions.map(
            (session) => session.sessionId,
          ),
        });
      if (!mounted.current) return;
      setUnknownOutcome(false);
      setOutcome(result);
      if (result.stopped && result.released) await resume();
    } catch (cause) {
      if (!mounted.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
      setFailedResponse(
        cause instanceof DaemonHttpError &&
          isRecord(cause.body) &&
          cause.body.code === 'workspace_runtime_stop_failed',
      );
      if (
        cause instanceof DaemonHttpError &&
        ([401, 403, 404].includes(cause.status) ||
          (isRecord(cause.body) &&
            [
              'workspace_runtime_stop_stale',
              'workspace_runtime_stop_blocked',
              'invalid_runtime_stop_confirmation',
              'workspace_runtime_stop_not_supported',
              'workspace_runtime_unavailable',
              'workspace_mismatch',
            ].includes(String(cause.body.code))))
      ) {
        setUnknownOutcome(false);
      }
      await refresh();
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <DialogShell title={t('capacityChoice.title')} onClose={onClose}>
      <div
        className="flex flex-col gap-4"
        data-testid="capacity-recovery-dialog"
      >
        <p className="text-sm text-muted-foreground">
          {t('capacityChoice.description')}
        </p>
        {options && (
          <p className="text-sm">
            {t('capacityChoice.capacity', {
              used: options.committedAcpChildren,
              limit: options.maxConcurrentChildren ?? '?',
            })}
          </p>
        )}
        {!current && !continued && (
          <p role="alert">{t('capacityChoice.outdated')}</p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {outcome && (
          <p role="status" className="text-sm">
            {t('capacityChoice.outcome', {
              closed: outcome.closedSessionIds.length,
              remaining: outcome.remainingSessionIds.length,
            })}{' '}
            {outcome.error ?? ''}
          </p>
        )}
        {remotePending && (
          <p role="status">
            {t(
              releasePending
                ? 'capacityChoice.failedUnreleased'
                : failedResponse && unknownOutcome
                  ? 'capacityChoice.failedUnknownCleanup'
                  : 'capacityChoice.inProgress',
            )}
          </p>
        )}
        <RadioGroup
          value={selected}
          onValueChange={setSelected}
          disabled={busy || !current || continued || remotePending}
          aria-label={t('capacityChoice.workspaces')}
        >
          {options?.workspaces.map((workspace) => {
            const ownWorkspace = workspace.cwd === intent.requesterCwd;
            const disabled = !workspace.canStop || ownWorkspace;
            return (
              <label
                key={workspace.workspaceId}
                className="flex items-start gap-3 rounded-md border p-3"
              >
                <RadioGroupItem
                  value={workspace.workspaceId}
                  disabled={disabled}
                />
                <span className="min-w-0 flex-1 break-all text-sm">
                  <strong>
                    {workspace.displayName || workspace.cwd}
                    {workspace.primary
                      ? ` · ${t('channels.workspace.primary')}`
                      : ''}
                  </strong>
                  {workspace.displayName && (
                    <span className="block text-muted-foreground">
                      {workspace.cwd}
                    </span>
                  )}
                  <span className="block">
                    {t('capacityChoice.sessions', {
                      count: workspace.sessions?.length ?? 0,
                    })}
                  </span>
                  {disabled && (
                    <span className="block text-muted-foreground">
                      {ownWorkspace
                        ? t('capacityChoice.requester')
                        : workspace.blockedReasons
                            .map((reason) =>
                              t(`capacityChoice.blocked.${reason}`),
                            )
                            .join(', ')}
                    </span>
                  )}
                  {workspace.sessions?.map((session) => (
                    <span className="block" key={session.sessionId}>
                      {session.displayName || session.sessionId}
                      {session.hasActivePrompt
                        ? ` · ${t('capacityChoice.running')}`
                        : ''}
                      {session.queuedPrompts > 0
                        ? ` · ${t('capacityChoice.queued', { count: session.queuedPrompts })}`
                        : ''}
                      {session.isWaitingForPermission ||
                      session.isWaitingForUserQuestion
                        ? ` · ${t('capacityChoice.waiting')}`
                        : ''}
                      {session.hasRunningBackgroundTasks !== false
                        ? ` · ${t(session.hasRunningBackgroundTasks ? 'capacityChoice.background' : 'capacityChoice.backgroundUnknown')}`
                        : ''}
                    </span>
                  ))}
                </span>
              </label>
            );
          })}
        </RadioGroup>
        {options &&
          !options.workspaces.some(
            (workspace) =>
              workspace.canStop && workspace.cwd !== intent.requesterCwd,
          ) && <p className="text-sm">{t('capacityChoice.none')}</p>}
        <p className="text-sm">{t('capacityChoice.warning')}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void refresh()}
          >
            {t('capacityChoice.refresh')}
          </Button>
          {outcome?.stopped && outcome.released ? (
            <Button
              disabled={!current || continued || busy}
              onClick={() => void resume()}
            >
              {t('capacityChoice.continue')}
            </Button>
          ) : (
            <Button
              disabled={
                busy ||
                !current ||
                continued ||
                remotePending ||
                !candidate?.canStop ||
                candidate.cwd === intent.requesterCwd
              }
              onClick={() => void stop()}
            >
              {t('capacityChoice.confirm')}
            </Button>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
