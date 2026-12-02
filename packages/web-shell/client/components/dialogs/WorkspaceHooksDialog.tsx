/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonHookConfig,
  DaemonWorkspaceHooksStatus,
} from '@qwen-code/sdk/daemon';
import {
  useWorkspace,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Alert, AlertDescription } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';

// 【補足】このファイルの役割: ワークスペース（作業ディレクトリ）に設定されたフック（hooks）の一覧と、
// プロジェクトフックの承認待ち状態を表示・承認/拒否するダイアログの中身。
// 呼び出し元は packages/web-shell/client/App.tsx（DialogShell の中に配置）。
// データ取得・承認は SDK の DaemonClient（packages/sdk-typescript/src/daemon/DaemonClient.ts）の
// workspaceHooks()（GET /workspace/hooks）と approveWorkspaceHooks()（POST /workspace/hooks/approve）を使う。
// 【補足】フックとは、ツール実行前後などのイベントで外部コマンド・URL・プロンプトを自動実行する仕組み。
// リポジトリ由来のフックは任意コードを実行し得るため、ユーザーが明示的に承認するまで保留される（セキュリティ上の理由）。

// 【補足】フック設定の種類（コマンド / URL / プロンプト）に応じて、一覧に表示する 1 行の文字列を選ぶ。
// DaemonHookConfig は種類ごとに形の違うユニオン型なので、`'command' in config` のような
// in 演算子による絞り込み（narrowing）と typeof チェックで安全に値を取り出す。
// どれにも当たらなければ name → description → type の順に代替表示する。

function describeHookConfig(config: DaemonHookConfig): string {
  if ('command' in config && typeof config.command === 'string') {
    return config.command;
  }
  if ('url' in config && typeof config.url === 'string') {
    return config.url;
  }
  if ('prompt' in config && typeof config.prompt === 'string') {
    return config.prompt;
  }
  return config.name || config.description || config.type;
}

export interface WorkspaceHooksDialogProps {
  workspaceCwd: string;
}

export function WorkspaceHooksDialog({
  workspaceCwd,
}: WorkspaceHooksDialogProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const signals = useWorkspaceEventSignals();
  const [status, setStatus] = useState<DaemonWorkspaceHooksStatus>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [decisionError, setDecisionError] = useState(false);
  // 【補足】リクエスト世代番号。load() のたびに 1 増やし、await 後に自分が最新かを確認する。
  // 古いリクエストの応答が遅れて届いても状態を上書きしない（レースコンディション対策）。
  // useRef は値を変えても再描画を起こさない、描画をまたいで保持される変数（Java のフィールドに近い）。
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await workspace.client
        .workspaceByCwd(workspaceCwd)
        .workspaceHooks();
      if (requestId === requestIdRef.current) {
        setStatus(next);
      }
    } catch (err) {
      if (requestId === requestIdRef.current) {
        setStatus(undefined);
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [workspace.client, workspaceCwd]);

  // 【補足】初回表示時、ワークスペースが変わったとき、そして設定が変更された通知
  // （useWorkspaceEventSignals の settingsVersion が増える）を受けたときに再取得する。
  // `void` は Promise を意図的に待たない（fire-and-forget）ことを明示する書き方。
  useEffect(() => {
    void load();
  }, [load, signals?.settingsVersion]);

  // 【補足】承認/拒否の送信。pendingApprovalHash（ユーザーが見た保留ブロックのハッシュ）を一緒に送り、
  // 表示後にフック内容が変わっていた場合はデーモン側で承認されないようにする。
  // 成功・失敗にかかわらず finally で最新状態を再取得してから busy を解除する。
  // 失敗時はメッセージ文字列でなくフラグだけ立て、定型の「失敗しました」文言を表示する。
  const decide = useCallback(
    async (decision: 'approve' | 'reject') => {
      if (decisionBusy) return;
      setDecisionBusy(true);
      setDecisionError(false);
      try {
        await workspace.client
          .workspaceByCwd(workspaceCwd)
          .approveWorkspaceHooks(decision, status?.pendingApprovalHash);
      } catch {
        setDecisionError(true);
      } finally {
        await load();
        setDecisionBusy(false);
      }
    },
    [
      decisionBusy,
      load,
      status?.pendingApprovalHash,
      workspace.client,
      workspaceCwd,
    ],
  );

  // 【補足】まだ一度もデータが無い初回読み込み中だけスピナーを出す。再取得中は既存の一覧を表示し続ける。
  if (loading && !status) {
    return (
      <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
        <Spinner />
        <span>{t('workspaceHooks.loading')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <Alert variant="destructive">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  }

  // 【補足】一覧に出すフックと、承認待ちフックの表示用テキスト行（デーモン側でサニタイズ済み）。
  // 以下の JSX: 先頭にワークスペースパスと「フック無効」バッジ、承認待ちがあれば承認パネル、
  // 最後にフックごとのカード（イベント名・matcher・設定元・有効/無効理由・設定内容）を並べる。
  const hooks = status?.hooks ?? [];
  const pendingLines = status?.pendingApprovalHooks ?? [];

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate font-mono" title={workspaceCwd}>
          {workspaceCwd}
        </span>
        {status?.disabled ? (
          <Badge variant="outline">{t('workspaceHooks.disabled')}</Badge>
        ) : null}
      </div>

      {status?.pendingApproval ? (
        <div
          className="flex flex-col gap-3 rounded-md border border-border bg-muted/30 p-3"
          data-testid="workspace-hooks-pending-approval"
        >
          <div className="font-medium text-foreground">
            {t('hooksApproval.title')}
          </div>
          {pendingLines.length > 0 ? (
            <pre className="overflow-x-auto rounded bg-background p-2 font-mono text-xs">
              {pendingLines.join('\n')}
            </pre>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {t('hooksApproval.scopeNote')}
          </p>
          {decisionError ? (
            <p className="text-xs text-destructive">
              {t('hooksApproval.failed')}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={decisionBusy}
              onClick={() => void decide('reject')}
            >
              {t('hooksApproval.reject')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={decisionBusy}
              onClick={() => void decide('approve')}
            >
              {t('hooksApproval.approve')}
            </Button>
          </div>
        </div>
      ) : null}

      {hooks.length === 0 ? (
        <p className="py-4 text-center text-muted-foreground">
          {t('workspaceHooks.empty')}
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {hooks.map((hook, index) => (
            <div
              key={`${hook.eventName}-${hook.hookId ?? index}`}
              className="flex flex-col gap-1 rounded-md border border-border p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">
                    {hook.eventName}
                  </span>
                  {hook.matcher ? (
                    <Badge variant="secondary" className="font-mono text-xs">
                      {hook.matcher}
                    </Badge>
                  ) : null}
                  <Badge variant="outline" className="text-xs">
                    {hook.source}
                  </Badge>
                </div>
                <Badge
                  variant={hook.enabled ? 'secondary' : 'outline'}
                  className="text-xs"
                >
                  {hook.enabled
                    ? t('workspaceHooks.enabled')
                    : (hook.disabledReason ?? t('workspaceHooks.disabled'))}
                </Badge>
              </div>
              <div className="truncate font-mono text-xs text-muted-foreground">
                {describeHookConfig(hook.config)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
