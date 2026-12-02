/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { CopyIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';

// 【補足】このファイルの役割: 1 つのエージェントを、このワークスペース外の呼び出し元（caller）へ
// A2A（Agent-to-Agent プロトコル、JSON-RPC 形式）で共有するためのダイアログ。
// 共有を作るとデーモンがエンドポイント URL と一度だけ表示される秘密トークンを返し、それをコピー可能な形で
// 表示する。既存共有の一覧と取り消し（revoke）もここで行う。
// 主な呼び出し元: ./ThreadsPage.tsx（エージェント一覧の共有操作）。API は ./threads-api.ts の
// createShare / listShares / revokeShare。

/** What the daemon returns for a new share; the secret is shown once. （新しい共有に対しデーモンが返す内容。secret は一度しか表示されない） */
// 【補足】callerId は共有ごとに発行される呼び出し元 ID。共有は callerId 単位の独立した許可なので、
// 1 つを取り消しても他は動き続ける。expiresAt は有効期限（エポックミリ秒）で、無期限なら省略。
export interface AgentShare {
  endpoint: string;
  workspaceId: string;
  callerId: string;
  agentId: string;
  secret: string;
  expiresAt?: number;
}

// 【補足】既存共有の一覧表示用の要約。secret は含まない（再表示できない）。
export interface AgentShareSummary {
  callerId: string;
  createdAt: number;
  expiresAt?: number;
}

// 【補足】ループバック（自分自身を指す）ホスト名。URL の hostname は IPv6 を角括弧付きで返すので '[::1]'。
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The daemon builds the endpoint from the address this page was opened on. （デーモンはこのページを開いたアドレスからエンドポイントを組み立てる） */
// 【補足】そのため localhost で開いているとエンドポイントもループバックになり、他のマシンからは届かない。
// その場合にダイアログで警告（collab.share.loopback）を出すための判定。URL 解析失敗時は false。
function isLoopback(endpoint: string): boolean {
  try {
    return LOOPBACK.has(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

// 【補足】共有をすぐ試せる 1 行の curl コマンドを組み立てる。A2A の SendMessage を JSON-RPC 2.0 で送り、
// Bearer トークンと x-qwen-* ヘッダーでワークスペース・呼び出し元・エージェントを指定する。
function curlFor(share: AgentShare): string {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: {
      message: {
        role: 'ROLE_USER',
        messageId: 'hello-1',
        parts: [{ text: 'Hello! What can you help with?' }],
      },
    },
  });
  return [
    `curl -s ${share.endpoint}`,
    `-H 'A2A-Version: 1.0'`,
    `-H 'Authorization: Bearer ${share.secret}'`,
    `-H 'x-qwen-workspace-id: ${share.workspaceId}'`,
    `-H 'x-qwen-caller-id: ${share.callerId}'`,
    `-H 'x-qwen-agent-id: ${share.agentId}'`,
    `-H 'content-type: application/json'`,
    `-d '${body}'`,
  ].join(' ');
}

// 【補足】ラベル付きの値とコピーボタン。クリップボード書き込みの失敗は警告ログに回す。
function Copyable({ label, text }: { label: string; text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">{label}</span>
      <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 py-1.5 pr-1.5 pl-3">
        <code className="min-w-0 flex-1 truncate font-mono text-xs">
          {text}
        </code>
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void writeClipboardText(text).then(
              () => setCopied(true),
              (error: unknown) => warnClipboardWriteFailure(error),
            )
          }
        >
          <CopyIcon aria-hidden="true" />
          {copied ? t('collab.share.copied') : t('collab.share.copy')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Share one agent with a caller outside this workspace over A2A. The agent
 * runs under its live workspace configuration; the caller gets an endpoint,
 * a token shown once and a one-line test. Each share is its own grant, so
 * revoking one leaves the others working.
 *
 * 日本語
 * 1 つのエージェントを、このワークスペース外の呼び出し元と A2A で共有する。エージェントは
 * ワークスペースの現在の設定で動き、呼び出し元はエンドポイント、一度だけ表示されるトークン、
 * 1 行のテストコマンドを受け取る。共有はそれぞれ独立した許可なので、1 つを取り消しても他は動き続ける。
 * 【補足】onCreate/onList/onRevoke は親から渡される非同期コールバック（ThreadsApi の呼び出しを包んだもの）。
 */
export function ShareAgentDialog({
  agentName,
  open,
  onOpenChange,
  onCreate,
  onList,
  onRevoke,
}: {
  agentName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: () => Promise<AgentShare>;
  onList: () => Promise<AgentShareSummary[]>;
  onRevoke: (callerId: string) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [share, setShare] = useState<AgentShare>();
  const [shares, setShares] = useState<AgentShareSummary[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  // Read on open only; the caller's handler identity may change every render.
  // 一覧はダイアログを開いたときだけ読む。呼び出し側のハンドラーは描画ごとに別の関数になりうる。
  // 【補足】onList を useEffect の依存配列に入れると毎描画で再取得が走るため、useRef で最新の関数だけ
  // 保持し、依存は open のみにしている（React でよく使う「最新コールバックの ref 保持」パターン）。
  const listRef = useRef(onList);
  listRef.current = onList;
  useEffect(() => {
    if (!open) return;
    setShare(undefined);
    setError(undefined);
    void listRef.current().then(setShares, () => setShares([]));
  }, [open]);

  // 【補足】作成・取り消しの共通実行ラッパー。busy で二重操作を防ぎ、成功後は一覧を再取得し、
  // 失敗時はエラーメッセージを表示する。
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      setShares(await listRef.current());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  // 【補足】下の JSX 内コメント「One track as wide as the dialog …」の訳: ダイアログと同じ幅の
  // グリッドトラック 1 本にする。長いコマンドやトークンはダイアログを画面外まで広げるのではなく、
  // その中で省略表示（truncate）されなければならない。
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* One track as wide as the dialog: long commands and tokens must
          truncate inside it instead of widening the dialog past the screen. */}
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {t('collab.share.title', { name: agentName })}
          </DialogTitle>
          <DialogDescription>{t('collab.share.description')}</DialogDescription>
        </DialogHeader>

        {share && (
          <div className="flex flex-col gap-3">
            <Copyable
              label={t('collab.share.endpoint')}
              text={share.endpoint}
            />
            <Copyable label={t('collab.share.token')} text={share.secret} />
            <Copyable label={t('collab.share.try')} text={curlFor(share)} />
            <p className="text-xs text-muted-foreground">
              {share.expiresAt
                ? t('collab.share.onceUntil', {
                    date: new Date(share.expiresAt).toLocaleDateString(),
                  })
                : t('collab.share.once')}
            </p>
            {isLoopback(share.endpoint) && (
              <p role="alert" className="text-xs text-destructive">
                {t('collab.share.loopback')}
              </p>
            )}
          </div>
        )}

        {shares.length > 0 && (
          <div className="flex flex-col gap-1 text-sm">
            <span className="text-xs text-muted-foreground">
              {t('collab.share.active', { count: shares.length })}
            </span>
            {shares.map((entry) => (
              <div
                key={entry.callerId}
                className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted"
              >
                <span className="min-w-0 flex-1 truncate">
                  {entry.callerId}
                  <span className="ml-2 text-xs text-muted-foreground">
                    {entry.expiresAt
                      ? t('collab.share.until', {
                          date: new Date(entry.expiresAt).toLocaleDateString(),
                        })
                      : ''}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run(() => onRevoke(entry.callerId))}
                >
                  {t('collab.share.revoke')}
                </Button>
              </div>
            ))}
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          {share ? (
            <Button onClick={() => onOpenChange(false)}>
              {t('collab.share.done')}
            </Button>
          ) : (
            <Button
              disabled={busy}
              onClick={() => void run(async () => setShare(await onCreate()))}
            >
              {t('collab.share.create')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
