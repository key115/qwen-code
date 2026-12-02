/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonRestartRecoveryContinueResult,
  DaemonRestartRecoveryItem,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../i18n';
import { formatTimestamp } from './MessageTimestamp';
import { Button } from './ui/button';

// 【補足】このファイルの役割: デーモン再起動によって最後のプロンプト処理が中断されたセッションを
// サイドバー上部に一覧表示し、会話を開かずに「続行」させるパネル。
// 呼び出し元: client/App.tsx（WebShellSidebar の sessionHeader。デーモンが restart_recovery 機能を
// 持つ場合のみ supported=true）。通信は DaemonClient の getRestartRecoveries()（一覧取得）と
// continueRestartRecoveries()（続行要求）。
// 続行要求の結果ごとに行を更新する: accepted / not_continuable は行を削除、ツール呼び出し中の中断は
// 「確認して続行」が必要、意図的なキャンセルの可能性がある場合は会話を開いて確認するよう促す。

// 【補足】「すべて続行」で 1 回の続行要求に含めるセッション数と、一覧取得 1 回あたりのワークスペース数。
const BATCH_SIZE = 10;
const WORKSPACE_BATCH_SIZE = 20;

// 【補足】Pick<T, K> は型 T から指定したメソッド/プロパティだけを取り出すユーティリティ型。
// 必要な 2 メソッドだけに依存させることで、テストでモックを用意しやすくしている。
type RestartRecoveryClient = Pick<
  DaemonClient,
  'getRestartRecoveries' | 'continueRestartRecoveries'
>;

// 【補足】表示用の 1 行。デーモンから返る項目（sessionId, lastActivityAt, interruption 等）に、
// 画面側の状態（要ツール確認 / 要会話確認 / 失敗コード）を足したもの。
interface RestartRecoveryRow extends DaemonRestartRecoveryItem {
  /** Absolute workspace path used for the continuation request. （続行要求に使うワークスペースの絶対パス） */
  workspace: string;
  needsToolConfirmation?: boolean;
  /** The turn may have been cancelled intentionally; confirm it in chat. （ターンが意図的にキャンセルされた可能性がある。チャットで確認すること） */
  needsConversation?: boolean;
  errorCode?: string;
}

export interface RestartRecoveryPanelProps {
  client: RestartRecoveryClient;
  available: boolean;
  /** `restart_recovery` capability; false keeps older daemons untouched. （`restart_recovery` 機能の有無。false なら古いデーモンには一切触れない） */
  supported?: boolean;
  workspaceCwds: readonly string[];
  workspaceLabels?: ReadonlyMap<string, string>;
}

// 【補足】行を一意に識別するキー（ワークスペース + セッション ID）。JSON 配列化で区切り文字の衝突を避ける。
function rowKey(row: { workspace: string; sessionId: string }): string {
  return JSON.stringify([row.workspace, row.sessionId]);
}

function rowFromResult(entry: DaemonRestartRecoveryContinueResult): {
  workspace: string;
  sessionId: string;
} {
  return { workspace: entry.workspace, sessionId: entry.sessionId };
}

/**
 * Lists sessions whose last prompt was interrupted by a daemon restart and
 * continues them without opening each conversation. The list is fetched once
 * when the daemon becomes available; continuation results are applied per row.
 *
 * 日本語
 * デーモンの再起動によって最後のプロンプトが中断されたセッションを一覧表示し、各会話を開かずに
 * 続行させる。一覧はデーモンが利用可能になったときに 1 回だけ取得し、続行結果は行ごとに反映する。
 */
export function RestartRecoveryPanel({
  client,
  available,
  supported = true,
  workspaceCwds,
  workspaceLabels,
}: RestartRecoveryPanelProps) {
  const { t } = useI18n();
  const [rows, setRows] = useState<RestartRecoveryRow[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [scanFailures, setScanFailures] = useState<string[]>([]);
  const [scanNonce, setScanNonce] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [scanTruncated, setScanTruncated] = useState(false);
  // 【補足】requestEpoch: 一覧を取り直すたびに増やす世代番号。続行要求の応答が返った時点で
  // 世代が変わっていれば結果を捨てる。availabilityRef: 非同期処理の途中でも最新の可用性を読むための ref。
  const requestEpoch = useRef(0);
  const availabilityRef = useRef({ available, supported });
  availabilityRef.current = { available, supported };

  // 【補足】workspaceCwds は親の再描画ごとに新しい配列になりうるため、ソートして JSON 文字列化した
  // キーで内容の同一性を判定し、内容が変わったときだけ requestWorkspaces を作り直す
  // （これにより下の取得 effect が不要に再実行されない）。
  const workspaceKey = useMemo(
    () => JSON.stringify([...workspaceCwds].sort()),
    [workspaceCwds],
  );
  const requestWorkspaces = useMemo<string[]>(
    () => JSON.parse(workspaceKey),
    [workspaceKey],
  );

  // 【補足】一覧の取得。可用性・クライアント・対象ワークスペース・再試行（scanNonce）が変わるたびに、
  // 状態をリセットしてから取得し直す:
  // 1. ワークスペースを 20 件ずつに分けて getRestartRecoveries() を順に呼ぶ
  // 2. items を持たない応答はそのワークスペースのスキャン失敗として記録し、truncated（件数上限で
  //    打ち切られた）フラグを集約する。`||=` は左辺が偽のときだけ代入する論理代入演算子
  // 3. 最終活動時刻の新しい順に並べて state に反映する
  // `void (async () => { ... })()` は effect 内で非同期関数を即時実行する定型（effect 自体は async にできない）。
  // クリーンアップで cancelled を立て、古い取得結果を反映しないようにする。
  useEffect(() => {
    requestEpoch.current += 1;
    setRows([]);
    setLoadFailed(false);
    setScanFailures([]);
    setNotice(null);
    setScanTruncated(false);
    setBusy(false);
    if (!available || !supported || requestWorkspaces.length === 0) {
      setOpen(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      const next: RestartRecoveryRow[] = [];
      const failed: string[] = [];
      let truncated = false;
      try {
        for (
          let index = 0;
          index < requestWorkspaces.length;
          index += WORKSPACE_BATCH_SIZE
        ) {
          const result = await client.getRestartRecoveries({
            workspaces: requestWorkspaces.slice(
              index,
              index + WORKSPACE_BATCH_SIZE,
            ),
          });
          if (cancelled) return;
          for (const member of result.workspaces) {
            if (!('items' in member)) {
              failed.push(member.workspace);
              continue;
            }
            truncated ||= member.truncated;
            for (const item of member.items) {
              next.push({ ...item, workspace: member.cwd });
            }
          }
        }
        next.sort(
          (left, right) =>
            Date.parse(right.lastActivityAt) - Date.parse(left.lastActivityAt),
        );
        setRows(next);
        setScanFailures(failed);
        setScanTruncated(truncated);
        setLoadFailed(failed.length > 0);
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [available, client, requestWorkspaces, scanNonce, supported]);

  // 【補足】指定した行群について continueRestartRecoveries() で続行を要求し、結果を行に反映する。
  // confirmToolTurn=true は「ツール呼び出し中に中断したターンを、未完了の呼び出しを失敗扱いにして続行してよい」
  // というユーザー確認済みの指示。結果ごとの処理:
  // - accepted / not_continuable → 行を削除（not_continuable は通知も出す）
  // - confirmation_required + cancellation_confirmation → needsConversation（会話で確認が必要）
  // - confirmation_required + tool_turn → needsToolConfirmation（「確認して続行」ボタンに切替）
  // - それ以外 → errorCode を表示
  // 戻り値は「バッチが最後まで処理されたか」。false なら continueAll() は以降のバッチを中止する。
  const runBatch = useCallback(
    async (
      targets: readonly RestartRecoveryRow[],
      confirmToolTurn: boolean,
      options: { clearNotice?: boolean } = {},
    ): Promise<boolean> => {
      if (targets.length === 0) return true;
      const epoch = requestEpoch.current;
      if (
        !availabilityRef.current.available ||
        !availabilityRef.current.supported
      ) {
        return false;
      }
      setBusy(true);
      if (options.clearNotice !== false) setNotice(null);
      const isCurrent = () =>
        requestEpoch.current === epoch &&
        availabilityRef.current.available &&
        availabilityRef.current.supported;
      try {
        const result = await client.continueRestartRecoveries({
          sessions: targets.map((row) => ({
            workspace: row.workspace,
            sessionId: row.sessionId,
          })),
          ...(confirmToolTurn ? { confirmToolTurn: true } : {}),
        });
        if (!isCurrent()) return false;
        const notContinuable = result.results.find(
          (entry) => entry.status === 'not_continuable',
        );
        setRows((current) => {
          const next = [...current];
          for (const entry of result.results) {
            const key = rowKey(rowFromResult(entry));
            const index = next.findIndex((row) => rowKey(row) === key);
            if (index < 0) continue;
            const row = next[index]!;
            if (
              entry.status === 'accepted' ||
              entry.status === 'not_continuable'
            ) {
              next.splice(index, 1);
            } else if (
              entry.status === 'confirmation_required' &&
              entry.code === 'cancellation_confirmation'
            ) {
              next[index] = {
                ...row,
                needsConversation: true,
                errorCode: undefined,
              };
            } else if (
              entry.status === 'confirmation_required' &&
              entry.code === 'tool_turn'
            ) {
              next[index] = {
                ...row,
                needsToolConfirmation: true,
                errorCode: undefined,
              };
            } else {
              next[index] = {
                ...row,
                errorCode: entry.code ?? entry.status,
              };
            }
          }
          return next;
        });
        if (notContinuable) {
          setNotice(
            `${t('restartRecovery.notContinuable')} (${
              notContinuable.code ??
              notContinuable.kind ??
              notContinuable.status
            })`,
          );
        }
        return true;
      } catch {
        if (isCurrent()) setNotice(t('restartRecovery.batchStopped'));
        return false;
      } finally {
        if (isCurrent()) setBusy(false);
      }
    },
    [client, t],
  );

  // 【補足】確認不要な行だけを 10 件ずつ順番に続行する（並列ではなく逐次 await）。
  // 通知のクリアは最初のバッチでのみ行い、途中のバッチで出た通知を後続バッチで消さない。
  const continueAll = useCallback(async () => {
    const pending = rows.filter(
      (row) =>
        row.needsToolConfirmation !== true && row.needsConversation !== true,
    );
    for (let index = 0; index < pending.length; index += BATCH_SIZE) {
      const completed = await runBatch(
        pending.slice(index, index + BATCH_SIZE),
        false,
        { clearNotice: index === 0 },
      );
      if (!completed) break;
    }
  }, [rows, runBatch]);

  // 【補足】非対応・利用不可、または表示すべき行・エラー・通知が何も無ければパネル自体を出さない。
  if (!available || !supported) return null;

  if (
    rows.length === 0 &&
    !loadFailed &&
    scanFailures.length === 0 &&
    !scanTruncated &&
    notice === null
  ) {
    return null;
  }

  // 【補足】描画構成:
  // - 見出し: スキャン失敗のワークスペース名 → 読み込み失敗 → 件数 → 打ち切り の優先順で 1 つ表示
  // - ボタン: 通知を閉じる / 再試行（失敗・打ち切り時）/ エラーを閉じる / すべて続行（展開時）/ 展開・折りたたみ
  // - 展開時の一覧: ワークスペース名、セッション ID 先頭 8 文字、最終活動時刻（MessageTimestamp.tsx の
  //   formatTimestamp）、中断理由（in_flight=処理中のプロセス中断、daemon_shutdown=デーモン再起動 等）と、
  //   行ごとの「続行」「確認して続行」または（要会話確認の行は）「閉じる」ボタン
  return (
    <div
      className="mb-2 rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
      data-testid="restart-recovery-panel"
      role="status"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate">
          {scanFailures.length > 0
            ? t('restartRecovery.scanFailedWorkspaces', {
                workspaces: scanFailures.join(', '),
              })
            : loadFailed
              ? t('restartRecovery.loadFailed')
              : rows.length > 0
                ? t('restartRecovery.title', { count: rows.length })
                : scanTruncated
                  ? t('restartRecovery.truncated')
                  : ''}
        </span>
        <div className="flex shrink-0 gap-1">
          {notice !== null &&
            rows.length === 0 &&
            !loadFailed &&
            scanFailures.length === 0 &&
            !scanTruncated && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setNotice(null)}
              >
                {t('restartRecovery.hide')}
              </Button>
            )}
          {(loadFailed || scanFailures.length > 0 || scanTruncated) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setScanNonce((value) => value + 1)}
            >
              {t('restartRecovery.retry')}
            </Button>
          )}
          {(loadFailed || scanFailures.length > 0) && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                setLoadFailed(false);
                setScanFailures([]);
              }}
            >
              {t('restartRecovery.hide')}
            </Button>
          )}
          {open && rows.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void continueAll()}
            >
              {t('restartRecovery.continueAll')}
            </Button>
          )}
          {rows.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setOpen((value) => !value)}
            >
              {open ? t('restartRecovery.hide') : t('restartRecovery.review')}
            </Button>
          )}
        </div>
      </div>

      {notice && (
        <p className="mt-1 text-xs text-destructive" role="alert">
          {notice}
        </p>
      )}

      {scanTruncated && rows.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          {t('restartRecovery.truncated')}
        </p>
      )}

      {open && rows.length > 0 && (
        <ul className="mt-2 space-y-2">
          {rows.map((row) => (
            <li
              key={rowKey(row)}
              className="flex items-start justify-between gap-2 border-t border-border pt-2 first:border-t-0 first:pt-0"
            >
              <div className="min-w-0">
                <p className="truncate">
                  {workspaceLabels?.get(row.workspace) ?? row.workspace}
                </p>
                <p className="text-xs text-muted-foreground">
                  {row.sessionId.slice(0, 8)} ·{' '}
                  {formatTimestamp(Date.parse(row.lastActivityAt))} ·{' '}
                  {row.interruption === 'in_flight'
                    ? t('restartRecovery.inFlight')
                    : row.interruption === 'daemon_shutdown'
                      ? t('restartRecovery.daemonShutdown')
                      : row.interruption === 'interrupted'
                        ? t('restartRecovery.interrupted')
                        : `${t('restartRecovery.interrupted')} (${row.interruption})`}
                </p>
                {row.needsToolConfirmation && (
                  <p className="mt-1 text-xs">
                    {t('restartRecovery.toolTurnHint')}
                  </p>
                )}
                {row.needsConversation && (
                  <p className="mt-1 text-xs">
                    {t('restartRecovery.cancellationNeedsConversation')}
                  </p>
                )}
                {row.errorCode && (
                  <p className="mt-1 text-xs text-destructive">
                    {t('restartRecovery.failed')} ({row.errorCode})
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-1">
                {row.needsConversation ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="restart-recovery-row-dismiss"
                    onClick={() =>
                      setRows((current) =>
                        current.filter(
                          (candidate) => rowKey(candidate) !== rowKey(row),
                        ),
                      )
                    }
                  >
                    {t('restartRecovery.hide')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void runBatch([row], row.needsToolConfirmation === true)
                    }
                  >
                    {row.needsToolConfirmation
                      ? t('restartRecovery.confirmToolTurn')
                      : t('restartRecovery.continue')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
