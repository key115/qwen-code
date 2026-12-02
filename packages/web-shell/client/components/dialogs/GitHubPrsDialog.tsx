/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type ReactNode } from 'react';
import {
  CheckIcon,
  ClockIcon,
  GitPullRequestIcon,
  GitPullRequestDraftIcon,
  XIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestChecks,
  DaemonGitHubPullRequestList,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import styles from './GitHubPrsDialog.module.css';

// 【補足】このファイルの役割: Git ダイアログ（GitDialog.tsx）の「GitHub PR」タブの中身。
// デーモン経由でワークスペースの GitHub プルリクエスト一覧（サーバー側で gh CLI を使う）を取得し、
// 状態アイコン・レビュー状態バッジ・CI チェック結果・更新からの経過時間を 1 行ずつ表示する。
// 各行には autofixPr/AutofixPrActionButton.tsx の「自動修正」ボタンを付け、CI 失敗や変更要求のある
// PR ではボタンを目立たせる（prominent）。単独ダイアログはなく、GitHubPrsContent だけを export する。

// 【補足】デーモン API のエラーオブジェクトから body.code（例: 'github_cli_unavailable'）を安全に取り出す。
// unknown 型は Java の Object に近く、プロパティを読む前に typeof で絞り込む（型の絞り込み）必要がある。
function errorCode(error: unknown): string | null {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  const code =
    body && typeof body === 'object'
      ? (body as { code?: unknown }).code
      : undefined;
  return typeof code === 'string' ? code : null;
}

// 【補足】CI チェック状態（passing/failing/pending）に対応するアイコン。それ以外（チェックなし等）は何も描かない。
function ChecksIcon({ checks }: { checks: DaemonGitHubPullRequestChecks }) {
  const { t } = useI18n();
  switch (checks) {
    case 'passing':
      return (
        <span
          className={styles.checksPassing}
          title={t('githubPrs.checksPassing')}
        >
          <CheckIcon size={12} />
        </span>
      );
    case 'failing':
      return (
        <span
          className={styles.checksFailing}
          title={t('githubPrs.checksFailing')}
        >
          <XIcon size={12} />
        </span>
      );
    case 'pending':
      return (
        <span
          className={styles.checksPending}
          title={t('githubPrs.checksPending')}
        >
          <ClockIcon size={12} />
        </span>
      );
    default:
      return null;
  }
}

// 【補足】PR 1 件分の行。本体はリンク（外部ブラウザで開く）で、右側に自動修正ボタンを置く。
function PullRequestRow({
  pr,
  now,
  workspaceCwd,
  onActionTriggered,
}: {
  pr: DaemonGitHubPullRequest;
  now: number;
  workspaceCwd: string;
  onActionTriggered?: () => void;
}) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const StateIcon =
    pr.state === 'draft' ? GitPullRequestDraftIcon : GitPullRequestIcon;
  const reviewBadge =
    pr.reviewDecision === 'approved' ? (
      <span className={`${styles.badge} ${styles.badgeApproved}`}>
        {t('githubPrs.reviewApproved')}
      </span>
    ) : pr.reviewDecision === 'changes_requested' ? (
      <span className={`${styles.badge} ${styles.badgeChanges}`}>
        {t('githubPrs.reviewChanges')}
      </span>
    ) : pr.reviewDecision === 'review_required' ? (
      <span className={`${styles.badge} ${styles.badgeReviewRequired}`}>
        {t('githubPrs.reviewRequired')}
      </span>
    ) : null;
  // 【補足】CI 失敗または変更要求ありの PR は自動修正の候補なので、ボタンを強調表示する。
  const needsAutofixAttention =
    pr.checks === 'failing' || pr.reviewDecision === 'changes_requested';

  return (
    <div className={styles.prRow}>
      <a
        href={pr.url}
        target="_blank"
        rel="noopener noreferrer"
        className={styles.prMain}
        aria-label={t('githubPrs.open', { number: pr.number })}
        onClick={(event) => openExternalLink(event, pr.url)}
      >
        <span className={styles.prLine}>
          <StateIcon
            size={12}
            className={
              pr.state === 'draft' ? styles.stateDraft : styles.stateOpen
            }
          />
          <span className={styles.prTitle}>{pr.title}</span>
          {reviewBadge}
          <ChecksIcon checks={pr.checks} />
        </span>
        <span className={styles.prMeta}>
          #{pr.number} · {pr.headRefName}
          {pr.author ? ` · ${pr.author}` : ''} ·{' '}
          {timeAgo(pr.updatedAt, now, language)}
        </span>
      </a>
      <AutofixPrActionButton
        prNumber={pr.number}
        prUrl={pr.url}
        prState={pr.state}
        workspaceCwd={workspaceCwd}
        prominent={needsAutofixAttention}
        onTriggered={onActionTriggered}
      />
    </div>
  );
}

export function GitHubPrsContent({
  workspaceCwd,
  onSubtitleChange,
  onActionTriggered,
}: {
  workspaceCwd: string;
  onSubtitleChange?: (subtitle: string | undefined) => void;
  onActionTriggered?: () => void;
}) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  const [list, setList] = useState<DaemonGitHubPullRequestList | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  // 【補足】経過時間表示（timeAgo）用の現在時刻（秒）。1 分ごとに更新して「n 分前」を進める。
  const [now, setNow] = useState(Date.now() / 1000);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  // 【補足】PR 一覧の取得。ワークスペースが変わったら再取得する。cancelled フラグで、
  // アンマウントや再実行後に古いリクエストの結果が state を上書きしないようにする（React の定番パターン）。
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    client
      .workspaceByCwd(workspaceCwd)
      .workspaceGitHubPullRequests()
      .then((result) => {
        if (!cancelled) setList(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) setFailure(errorCode(error) ?? 'unknown');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd]);

  const subtitle = list?.available
    ? t('githubPrs.subtitle', { count: list.pullRequests.length })
    : undefined;

  useEffect(() => {
    onSubtitleChange?.(subtitle);
  }, [onSubtitleChange, subtitle]);

  // 【補足】状態に応じて本文を切り替える: 読み込み中 → gh CLI なし → その他のエラー →
  // GitHub リポジトリでない（available=false）→ PR 0 件 → 一覧。
  let body: ReactNode;
  if (loading) {
    body = <div className={styles.placeholder}>{t('githubPrs.loading')}</div>;
  } else if (failure === 'github_cli_unavailable') {
    body = (
      <div className={styles.placeholder}>{t('githubPrs.cliUnavailable')}</div>
    );
  } else if (failure !== null) {
    body = <div className={styles.placeholder}>{t('githubPrs.error')}</div>;
  } else if (!list || !list.available) {
    body = (
      <div className={styles.placeholder}>{t('githubPrs.unavailable')}</div>
    );
  } else if (list.pullRequests.length === 0) {
    body = <div className={styles.placeholder}>{t('githubPrs.empty')}</div>;
  } else {
    body = (
      <div className={styles.prList}>
        {list.pullRequests.map((pr) => (
          <PullRequestRow
            key={pr.number}
            pr={pr}
            now={now}
            workspaceCwd={workspaceCwd}
            onActionTriggered={onActionTriggered}
          />
        ))}
      </div>
    );
  }

  return <div className={styles.content}>{body}</div>;
}
