/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（外部チャットサービス連携）の「ペアリング要求」と「承認済み一覧」を管理するパネル。
// - ペアリング: 未承認のユーザー/グループがボットに話しかけるとデーモンがペアリングコード付きの要求を記録し、
//   オペレーターがここで承認するとそのユーザー（またはグループ）がボットを使えるようになる（アクセス制御）。
// - 上段: 保留中の要求一覧（承認ボタン）。下段: 承認済みユーザー/グループ一覧（取り消しボタン + 確認ダイアログ）。
// - 親: ChannelEditorDialog.tsx。list/approve/revoke 系の関数は props で渡され、デーモンの
//   ペアリング API（daemon/workspace/hooks/useDaemonChannels.ts 等）を呼ぶ。
// - staticAllowedUsers は設定ファイル側の固定許可リスト（ここからは取り消せない旨を案内表示する）。
import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  InfoIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UsersRoundIcon,
} from 'lucide-react';
import type {
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequest,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import styles from './ChannelPairingRequests.module.css';

export interface ChannelPairingRequestsProps {
  channelName: string;
  listRequests: (name: string) => Promise<DaemonChannelPairingRequestsSnapshot>;
  approveRequest: (
    name: string,
    code: string,
  ) => Promise<DaemonChannelPairingApprovalResult>;
  listApprovals: (
    name: string,
  ) => Promise<DaemonChannelPairingApprovalsSnapshot>;
  revokeApproval: (
    name: string,
    request: DaemonChannelPairingRevocationRequest,
  ) => Promise<DaemonChannelPairingRevocationResult>;
  staticAllowedUsers?: readonly string[];
}

// 【補足】承認対象を表す判別共用体（discriminated union）。`type` フィールドで 'user' か 'group' かを区別する。
// Java の sealed interface + record の組み合わせに近い。
type PairingApprovalTarget =
  | { type: 'user'; id: string }
  | { type: 'group'; id: string };

function senderLabel(request: DaemonChannelPairingRequest): string {
  return request.senderName.trim() || request.senderId;
}

// 【補足】要求の対象（subject）を返す。subject が無い古い形式の要求は送信者本人（user）を対象とみなす。
// `'user' as const` はリテラル型 'user' として扱わせる指定（string に広がらないようにする）。
function requestSubject(request: DaemonChannelPairingRequest) {
  return (
    request.subject ?? {
      type: 'user' as const,
      id: request.senderId,
      name: request.senderName,
    }
  );
}

// 【補足】React の key や「取り消し中」判定に使う一意キー（例: `user:123`, `group:abc`）。
function targetKey(target: PairingApprovalTarget): string {
  return `${target.type}:${target.id}`;
}

// 【補足】デーモン API エラーの `body.code`（機械可読なエラーコード）を安全に取り出す。
function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const body = (error as { body?: unknown }).body;
  if (!body || typeof body !== 'object') return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

// 【補足】表示用のエラーメッセージを決める。HTTP 応答由来のエラー（`status` を持つ）で `body.error` に
// 文字列があればそれを使い、それ以外（ネットワーク失敗など）は汎用の「利用不可」メッセージにする。
function pairingErrorDetail(error: unknown, unavailable: string): string {
  if (!error || typeof error !== 'object' || !('status' in error)) {
    return unavailable;
  }
  const body = (error as { body?: unknown }).body;
  const message =
    body && typeof body === 'object'
      ? (body as { error?: unknown }).error
      : undefined;
  return typeof message === 'string' && message ? message : unavailable;
}

export function ChannelPairingRequests({
  channelName,
  listRequests,
  approveRequest,
  listApprovals,
  revokeApproval,
  staticAllowedUsers = [],
}: ChannelPairingRequestsProps) {
  const { t } = useI18n();
  const headingId = useId();
  const approvalsHeadingId = useId();
  // 【補足】mounted と currentChannelName は、非同期処理（承認・取り消し）の完了時に「まだ表示中か」
  // 「同じチャネルのままか」を確認するための ref。途中でチャネルが切り替わった場合、古い結果で
  // 別チャネルの表示を上書きしないようにする。
  const mounted = useRef(false);
  const currentChannelName = useRef(channelName);
  currentChannelName.current = channelName;
  const [requests, setRequests] = useState<DaemonChannelPairingRequest[]>([]);
  const [loading, setLoading] = useState(true);
  // 【補足】reloadToken / approvalsReloadToken は値をインクリメントするだけで再取得を起こすためのカウンタ
  // （useEffect の依存配列に入っているので、値が変わると一覧取得の effect が再実行される）。
  const [reloadToken, setReloadToken] = useState(0);
  const [approvingCode, setApprovingCode] = useState<string>();
  const [error, setError] = useState<string>();
  const [success, setSuccess] = useState<string>();
  const [approvedSenderIds, setApprovedSenderIds] = useState<string[]>([]);
  const [approvedGroupIds, setApprovedGroupIds] = useState<string[]>([]);
  const [approvalsLoading, setApprovalsLoading] = useState(true);
  const [approvalsReloadToken, setApprovalsReloadToken] = useState(0);
  const [approvalsError, setApprovalsError] = useState<string>();
  const [revokeSuccess, setRevokeSuccess] = useState<string>();
  const [revokeTarget, setRevokeTarget] = useState<PairingApprovalTarget>();
  const [revokingTarget, setRevokingTarget] = useState<string>();

  const approvalLabel = (target: PairingApprovalTarget) =>
    target.type === 'group'
      ? t('channels.editor.pairing.subject.group', { name: target.id })
      : target.id;

  const approvedTargets: PairingApprovalTarget[] = [
    ...approvedSenderIds.map((id) => ({ type: 'user' as const, id })),
    ...approvedGroupIds.map((id) => ({ type: 'group' as const, id })),
  ];

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 【補足】保留中のペアリング要求一覧を取得する。チャネル変更・再読込時に再実行され、
  // active フラグで古いリクエストの応答（競合状態）を無視する。
  useEffect(() => {
    let active = true;
    setLoading(true);
    setRequests([]);
    setError(undefined);
    setSuccess(undefined);
    setApprovingCode(undefined);
    void listRequests(channelName).then(
      (snapshot) => {
        if (!active) return;
        setRequests(snapshot.requests);
        setLoading(false);
      },
      (loadError: unknown) => {
        if (!active) return;
        setError(
          pairingErrorDetail(
            loadError,
            t('channels.editor.pairing.unavailable'),
          ),
        );
        setLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [channelName, listRequests, reloadToken, t]);

  // 【補足】承認済みユーザー/グループ一覧を取得する。groupIds は古いデーモンでは無い可能性があるので `?? []`。
  useEffect(() => {
    let active = true;
    setApprovalsLoading(true);
    setApprovedSenderIds([]);
    setApprovedGroupIds([]);
    setApprovalsError(undefined);
    setRevokeSuccess(undefined);
    setRevokeTarget(undefined);
    setRevokingTarget(undefined);
    void listApprovals(channelName).then(
      (snapshot) => {
        if (!active) return;
        setApprovedSenderIds(snapshot.senderIds);
        setApprovedGroupIds(snapshot.groupIds ?? []);
        setApprovalsLoading(false);
      },
      (loadError: unknown) => {
        if (!active) return;
        setApprovalsError(
          pairingErrorDetail(
            loadError,
            t('channels.editor.pairing.approvals.unavailable'),
          ),
        );
        setApprovalsLoading(false);
      },
    );
    return () => {
      active = false;
    };
  }, [approvalsReloadToken, channelName, listApprovals, t]);

  // 【補足】要求の承認。成功時は最新の要求一覧で置き換え、承認済み一覧を再取得させる。
  // エラーコード channel_pairing_request_not_found（既に期限切れ・他所で処理済み）の場合は、
  // 一覧を取り直して画面を実態に合わせたうえでエラーも表示する。
  // 各 await の後で mounted / チャネル同一性を確認し、状況が変わっていれば何もしない。
  const approve = async (request: DaemonChannelPairingRequest) => {
    if (approvingCode) return;
    const approvalChannel = channelName;
    setApprovingCode(request.code);
    setError(undefined);
    setSuccess(undefined);
    setRevokeSuccess(undefined);
    try {
      const result = await approveRequest(channelName, request.code);
      if (!mounted.current || currentChannelName.current !== approvalChannel) {
        return;
      }
      setRequests(result.requests);
      const subject = requestSubject(result.approved);
      setSuccess(
        t('channels.editor.pairing.approved', {
          sender:
            subject.type === 'group'
              ? t('channels.editor.pairing.subject.group', {
                  name: subject.name.trim() || subject.id,
                })
              : subject.name.trim() || subject.id,
        }),
      );
      setApprovalsReloadToken((current) => current + 1);
    } catch (approvalError) {
      if (!mounted.current || currentChannelName.current !== approvalChannel) {
        return;
      }
      if (errorCode(approvalError) === 'channel_pairing_request_not_found') {
        try {
          const snapshot = await listRequests(approvalChannel);
          if (
            mounted.current &&
            currentChannelName.current === approvalChannel
          ) {
            setRequests(snapshot.requests);
          }
        } catch (refreshError) {
          if (
            mounted.current &&
            currentChannelName.current === approvalChannel
          ) {
            setError(
              pairingErrorDetail(
                refreshError,
                t('channels.editor.pairing.unavailable'),
              ),
            );
          }
          return;
        }
      }
      if (!mounted.current || currentChannelName.current !== approvalChannel) {
        return;
      }
      setError(
        pairingErrorDetail(
          approvalError,
          t('channels.editor.pairing.unavailable'),
        ),
      );
    } finally {
      if (mounted.current && currentChannelName.current === approvalChannel) {
        setApprovingCode(undefined);
      }
    }
  };

  // 【補足】承認の取り消し。確認ダイアログの「取り消す」から呼ばれる。
  // channel_pairing_approval_not_found（既に取り消し済み）の場合は一覧を取り直すだけでエラーは出さない
  // （結果的に目的は達成されているため）。承認時とは扱いが異なる点に注意。
  const revoke = async (target: PairingApprovalTarget) => {
    if (revokingTarget) return;
    const revokeChannel = channelName;
    const key = targetKey(target);
    const label = approvalLabel(target);
    setRevokeTarget(undefined);
    setRevokingTarget(key);
    setApprovalsError(undefined);
    setRevokeSuccess(undefined);
    setSuccess(undefined);
    try {
      const result = await revokeApproval(
        channelName,
        target.type === 'group'
          ? { groupId: target.id }
          : { senderId: target.id },
      );
      if (!mounted.current || currentChannelName.current !== revokeChannel) {
        return;
      }
      setApprovedSenderIds(result.senderIds);
      setApprovedGroupIds(result.groupIds ?? []);
      setRevokeSuccess(
        t('channels.editor.pairing.approvals.revoked', { senderId: label }),
      );
    } catch (revokeError) {
      if (!mounted.current || currentChannelName.current !== revokeChannel) {
        return;
      }
      if (errorCode(revokeError) === 'channel_pairing_approval_not_found') {
        try {
          const snapshot = await listApprovals(revokeChannel);
          if (mounted.current && currentChannelName.current === revokeChannel) {
            setApprovedSenderIds(snapshot.senderIds);
            setApprovedGroupIds(snapshot.groupIds ?? []);
          }
          return;
        } catch (refreshError) {
          if (mounted.current && currentChannelName.current === revokeChannel) {
            setApprovalsError(
              pairingErrorDetail(
                refreshError,
                t('channels.editor.pairing.approvals.unavailable'),
              ),
            );
          }
          return;
        }
      }
      if (!mounted.current || currentChannelName.current !== revokeChannel) {
        return;
      }
      setApprovalsError(
        pairingErrorDetail(
          revokeError,
          t('channels.editor.pairing.approvals.unavailable'),
        ),
      );
    } finally {
      if (mounted.current && currentChannelName.current === revokeChannel) {
        setRevokingTarget(undefined);
      }
    }
  };

  // 【補足】描画: 保留中要求セクション（件数バッジ・更新ボタン・一覧）、承認済みセクション、
  // 固定許可リストの案内、取り消し確認用の AlertDialog（revokeTarget がある間だけ開く）。
  // 承認中・取り消し中は互いのボタンを無効化して同時実行を防ぐ。
  return (
    <section className={styles.panel} aria-labelledby={headingId}>
      <div className={styles.header}>
        <div>
          <h4 id={headingId} className={styles.title}>
            {t('channels.editor.pairing.title')}
          </h4>
          <p className={styles.description}>
            {t('channels.editor.pairing.description')}
          </p>
        </div>
        <div className={styles.headerActions}>
          <Badge variant="outline">{requests.length}</Badge>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            disabled={loading || Boolean(approvingCode)}
            aria-label={t('channels.editor.pairing.refresh')}
            onClick={() => {
              setSuccess(undefined);
              setReloadToken((current) => current + 1);
            }}
          >
            {loading ? <Spinner /> : <RefreshCwIcon />}
          </Button>
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <AlertCircleIcon />
          <AlertTitle>{t('channels.editor.pairing.error')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <Button
            className="mt-2 w-fit"
            type="button"
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={() => setReloadToken((current) => current + 1)}
          >
            {t('channels.editor.pairing.retry')}
          </Button>
        </Alert>
      ) : null}

      {success ? (
        <div role="status" className={styles.success}>
          <CheckIcon />
          {success}
        </div>
      ) : null}

      {!loading && !error && requests.length === 0 ? (
        <div className={styles.empty}>
          <UsersRoundIcon aria-hidden="true" />
          <div>
            <p className={styles.emptyTitle}>
              {t('channels.editor.pairing.empty.title')}
            </p>
            <p className={styles.emptyDescription}>
              {t('channels.editor.pairing.empty.description')}
            </p>
          </div>
        </div>
      ) : null}

      {requests.length > 0 ? (
        <ul className={styles.list}>
          {requests.map((request) => {
            const subject = requestSubject(request);
            const label =
              subject.type === 'group'
                ? t('channels.editor.pairing.subject.group', {
                    name: subject.name.trim() || subject.id,
                  })
                : subject.name.trim() || subject.id;
            return (
              <li key={request.code} className={styles.request}>
                <div className={styles.requestIdentity}>
                  <span className={styles.senderName}>{label}</span>
                  {label !== subject.id ? (
                    <span className={styles.senderId}>{subject.id}</span>
                  ) : null}
                  {subject.type === 'group' ? (
                    <span className={styles.senderId}>
                      {t('channels.editor.pairing.requestedBy', {
                        sender: senderLabel(request),
                      })}
                    </span>
                  ) : null}
                  <span className={styles.requestTime}>
                    {formatRelativeTime(
                      new Date(request.createdAt).toISOString(),
                      t,
                    )}
                  </span>
                </div>
                <code className={styles.code}>{request.code}</code>
                <Button
                  type="button"
                  size="sm"
                  disabled={Boolean(approvingCode) || Boolean(revokingTarget)}
                  aria-label={t('channels.editor.pairing.approveFor', {
                    sender: label,
                    code: request.code,
                  })}
                  onClick={() => void approve(request)}
                >
                  {approvingCode === request.code ? <Spinner /> : null}
                  {t('channels.editor.pairing.approve')}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <section aria-labelledby={approvalsHeadingId}>
        <div className={styles.divider} />

        <div className={styles.header}>
          <div>
            <h4 id={approvalsHeadingId} className={styles.title}>
              {t('channels.editor.pairing.approvals.title')}
            </h4>
            <p className={styles.description}>
              {t('channels.editor.pairing.approvals.description')}
            </p>
          </div>
          <div className={styles.headerActions}>
            <Badge variant="outline">{approvedTargets.length}</Badge>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              disabled={approvalsLoading || Boolean(revokingTarget)}
              aria-label={t('channels.editor.pairing.approvals.refresh')}
              onClick={() => {
                setRevokeSuccess(undefined);
                setApprovalsReloadToken((current) => current + 1);
              }}
            >
              {approvalsLoading ? <Spinner /> : <RefreshCwIcon />}
            </Button>
          </div>
        </div>

        {approvalsError ? (
          <Alert variant="destructive">
            <AlertCircleIcon />
            <AlertTitle>
              {t('channels.editor.pairing.approvals.error')}
            </AlertTitle>
            <AlertDescription>{approvalsError}</AlertDescription>
            <Button
              className="mt-2 w-fit"
              type="button"
              size="sm"
              variant="outline"
              disabled={approvalsLoading}
              onClick={() => setApprovalsReloadToken((current) => current + 1)}
            >
              {t('channels.editor.pairing.retry')}
            </Button>
          </Alert>
        ) : null}

        {revokeSuccess ? (
          <div role="status" className={styles.success}>
            <CheckIcon />
            {revokeSuccess}
          </div>
        ) : null}

        {!approvalsLoading &&
        !approvalsError &&
        approvedTargets.length === 0 ? (
          <div className={styles.empty}>
            <ShieldCheckIcon aria-hidden="true" />
            <div>
              <p className={styles.emptyTitle}>
                {t('channels.editor.pairing.approvals.empty.title')}
              </p>
              <p className={styles.emptyDescription}>
                {t('channels.editor.pairing.approvals.empty.description')}
              </p>
            </div>
          </div>
        ) : null}

        {approvedTargets.length > 0 ? (
          <ul className={styles.list}>
            {approvedTargets.map((target) => {
              const label = approvalLabel(target);
              const key = targetKey(target);
              return (
                <li key={key} className={styles.approval}>
                  <div className={styles.approvalIdentity}>
                    <ShieldCheckIcon aria-hidden="true" />
                    <code className={styles.approvalSenderId}>{label}</code>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={Boolean(revokingTarget) || Boolean(approvingCode)}
                    aria-label={t(
                      'channels.editor.pairing.approvals.revokeFor',
                      { senderId: label },
                    )}
                    onClick={() => setRevokeTarget(target)}
                  >
                    {revokingTarget === key ? <Spinner /> : <Trash2Icon />}
                    {t('channels.editor.pairing.approvals.revoke')}
                  </Button>
                </li>
              );
            })}
          </ul>
        ) : null}

        {staticAllowedUsers.length > 0 ? (
          <Alert>
            <InfoIcon />
            <AlertTitle>
              {t('channels.editor.pairing.allowlist.title')}
            </AlertTitle>
            <AlertDescription>
              <p>{t('channels.editor.pairing.allowlist.description')}</p>
              <code className={styles.allowlist}>
                {staticAllowedUsers.join(', ')}
              </code>
            </AlertDescription>
          </Alert>
        ) : null}
      </section>

      <AlertDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open) setRevokeTarget(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('channels.editor.pairing.approvals.confirm.title', {
                senderId: revokeTarget ? approvalLabel(revokeTarget) : '',
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('channels.editor.pairing.approvals.confirm.description')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel type="button">
              {t('channels.editor.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              type="button"
              variant="destructive"
              onClick={() => {
                if (revokeTarget) void revoke(revokeTarget);
              }}
            >
              {t('channels.editor.pairing.approvals.confirm.action')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
