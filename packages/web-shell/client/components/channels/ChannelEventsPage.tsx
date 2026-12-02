/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（GitHub 等の外部サービス連携）のイベントジャーナル閲覧ページ。
// - デーモンが記録するチャネルイベント（inbound=受信、outbound=送信、task=タスク、poll=ポーリング）を
//   新しい順に一覧表示し、ワークスペース・チャネル・種別で絞り込める。
// - データ取得は daemon-react-sdk の useChannelEvents（イベント）/ useChannels（チャネル設定）フック。
// - 表示元: App.tsx の activePanel === 'channel-events' のとき。
// - 行のセッションボタンは window の CustomEvent 'qwen:open-session' を発行し、App.tsx のリスナーが
//   該当セッションへ遷移させる（components/messages/session-link.ts と同じ経路）。
// - 外部リンクは isSafeHref で安全な URL（http/https 等）のみリンク化する（XSS 対策）。
import { useEffect, useMemo, useState, type Ref } from 'react';
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowLeftIcon,
  MessageSquareIcon,
  RefreshCwIcon,
} from 'lucide-react';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  useChannelEvents,
  useChannels,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { workspaceLabel } from '../../utils/workspace';
import { isSafeHref } from '../messages/Markdown';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '../ui/empty';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { githubEventNumber, githubEventWebUrl } from './channel-platform';
import styles from './ChannelEventsPage.module.css';

interface ChannelEventsPageProps {
  onClose?: () => void;
  initialFocusRef?: Ref<HTMLHeadingElement>;
}

// 【補足】`as const` で readonly なリテラル型のタプルにし、`(typeof EVENT_TYPES)[number]` で
// 'inbound' | 'outbound' | 'task' | 'poll' のユニオン型を導出している（配列から型を作る TS の定番手法）。
// ALL_CHANNELS は「全チャネル」を表す番兵値（実在のチャネル名と衝突しない文字列）。
const EVENT_TYPES = ['inbound', 'outbound', 'task', 'poll'] as const;
type EventTypeFilter = (typeof EVENT_TYPES)[number] | 'all';
const ALL_CHANNELS = '__all__';

/**
 * Outcomes the page knows how to label. Anything else renders as its raw
 * token, so a new adapter outcome degrades to an unreadable-but-safe row
 * rather than a missing translation key. Exported for the catalog
 * completeness test: every entry here needs an EN and a ZH label.
 *
 * 日本語
 * このページがラベル付けの方法を知っている結果（outcome）。それ以外は生のトークンのまま表示されるので、
 * アダプターに新しい outcome が増えても、翻訳キー欠落ではなく「読みにくいが安全な行」に劣化するだけで済む。
 * カタログの網羅性テスト用に export している: ここの各項目には英語（EN）と中国語（ZH）のラベルが必要。
 */
export const KNOWN_OUTCOMES = new Set([
  'accepted',
  'skipped',
  'posted',
  'suppressed',
  'posting',
  'failed',
  'failed_ambiguous',
  'ok',
  'degraded',
  'running',
  'delivered',
  'retired',
  'reply_pending',
  'cancelled',
]);

/**
 * Recovery edges keep `degraded` on the wire (the outcome vocabulary is
 * unchanged); labeling them "Degraded" would read as an ongoing failure, so
 * the reason names the label instead. Module-level like KNOWN_OUTCOMES — it
 * is a constant, not per-render state.
 *
 * 日本語
 * 回復を表すイベントは通信上は `degraded` のまま（outcome の語彙は変えていない）。それを「Degraded」と
 * 表示すると障害が続いているように読めてしまうので、reason の値によってラベルを決める。
 * KNOWN_OUTCOMES と同じくモジュールレベルに置くのは、描画ごとの状態ではなく定数だから。
 */
const RECOVERY_REASONS = new Set([
  'watch_reconcile_recovered',
  'watch_budget_recovered',
]);

export function ChannelEventsPage({
  onClose,
  initialFocusRef,
}: ChannelEventsPageProps) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const workspace = useWorkspace();
  const supportsChannelEvents =
    workspace.capabilities?.features.includes('channel_management') === true;
  // The provider's cwd is the daemon-wide primary workspace, so a Channel
  // started in a registered secondary workspace needs its own selection here
  // — the same one the management page offers.
  //
  // 日本語
  // Provider の cwd はデーモン全体のプライマリワークスペースなので、登録済みのセカンダリワークスペースで
  // 起動したチャネルを見るには、ここで独自に選択できる必要がある（管理ページと同じ選択肢）。
  // 【補足】ライブ（kind === 'live'）ワークスペースは除外。一覧が空ならプライマリの cwd だけで代替する。
  // 既定の選択は primary → trusted → 先頭 の順で決まる。
  const registeredWorkspaces = useMemo<DaemonWorkspaceCapability[]>(() => {
    const listed = (workspace.capabilities?.workspaces ?? []).filter(
      (entry) => entry.kind !== 'live',
    );
    if (listed.length > 0) return listed;
    if (!workspace.workspaceCwd) return [];
    return [
      {
        id: 'primary',
        cwd: workspace.workspaceCwd,
        primary: true,
        trusted: true,
      },
    ];
  }, [workspace.capabilities?.workspaces, workspace.workspaceCwd]);
  const defaultWorkspace =
    registeredWorkspaces.find((entry) => entry.primary) ??
    registeredWorkspaces.find((entry) => entry.trusted) ??
    registeredWorkspaces[0];
  const [selectedWorkspaceCwd, setSelectedWorkspaceCwd] = useState<
    string | undefined
  >();
  const activeWorkspace =
    registeredWorkspaces.find((entry) => entry.cwd === selectedWorkspaceCwd) ??
    defaultWorkspace;
  const workspaceCwd = activeWorkspace?.cwd;
  const [channel, setChannel] = useState<string>(ALL_CHANNELS);
  const [type, setType] = useState<EventTypeFilter>('all');

  // 【補足】ワークスペースを切り替えたらチャネル絞り込みを「全チャネル」に戻す（別ワークスペースに同名チャネルが無いことがあるため）。
  useEffect(() => {
    setChannel(ALL_CHANNELS);
  }, [workspaceCwd]);

  // 【補足】絞り込み条件付きでイベントを取得（最大 200 件）。`...(cond ? {} : { channel })` は
  // 条件付きでプロパティを含めるスプレッド構文の定番パターン（キー自体を省略できる）。

  const { data, loading, error, reload } = useChannelEvents({
    enabled: supportsChannelEvents && Boolean(workspaceCwd),
    workspaceCwd,
    ...(channel === ALL_CHANNELS ? {} : { channel }),
    ...(type === 'all' ? {} : { types: [type] }),
    limit: 200,
  });
  const { channels } = useChannels({
    autoLoad: supportsChannelEvents,
    enabled: supportsChannelEvents,
    workspaceCwd,
  });

  // 【補足】チャネル選択肢は「設定済みチャネル」と「イベントに現れたチャネル」の和集合をソートしたもの
  // （削除済みチャネルの過去イベントも絞り込めるようにするため）。
  const events = useMemo(() => data?.events ?? [], [data?.events]);
  const channelOptions = useMemo(() => {
    const names = new Set(Object.keys(channels));
    for (const event of events) names.add(event.channel);
    return [...names].sort((left, right) => left.localeCompare(right));
  }, [channels, events]);
  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(language, {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }),
    [language],
  );

  // 【補足】outcome の表示ラベル。回復理由なら「回復」、既知の outcome なら翻訳、それ以外は生の値。
  const outcomeLabel = (outcome: string, reason?: string) =>
    RECOVERY_REASONS.has(reason ?? '')
      ? t('channelEvents.outcome.recovered')
      : KNOWN_OUTCOMES.has(outcome)
        ? t(`channelEvents.outcome.${outcome}`)
        : outcome;

  // 【補足】描画: ヘッダー、機能非対応時の案内、ツールバー（ワークスペース/チャネル/種別フィルタと更新）、
  // エラー・読み込み中・空表示、イベント一覧。一覧は取得順（古い→新しい）を slice().reverse() で
  // 新しい順に並べ替える（slice() で複製してから反転するのは元配列を破壊しないため）。
  // poll イベントでは detail の notifications / streak / sessions / remaining / reserve などを補助表示する。
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        {onClose && (
          <Button
            variant="ghost"
            size="icon"
            className={styles.backButton}
            onClick={onClose}
            aria-label={t('common.back')}
          >
            <ArrowLeftIcon />
          </Button>
        )}
        <h1 ref={initialFocusRef} tabIndex={-1} className={styles.title}>
          {t('channelEvents.title')}
        </h1>
      </header>

      <div className={styles.pageBody}>
        <p className={styles.subtitle}>{t('channelEvents.subtitle')}</p>

        {!supportsChannelEvents ? (
          <Alert>
            <AlertCircleIcon />
            <AlertTitle>{t('channelEvents.errorTitle')}</AlertTitle>
            <AlertDescription>
              {t('channelEvents.unavailable')}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <div className={styles.toolbar}>
              <div className={styles.filters}>
                {registeredWorkspaces.length > 0 && (
                  <Select
                    value={workspaceCwd ?? ''}
                    onValueChange={setSelectedWorkspaceCwd}
                  >
                    <SelectTrigger
                      className={styles.channelSelect}
                      aria-label={t('channels.workspace.label')}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {registeredWorkspaces.map((entry) => (
                        <SelectItem
                          key={entry.id}
                          value={entry.cwd}
                          disabled={!entry.trusted}
                        >
                          {workspaceLabel(entry)}
                          {entry.primary
                            ? ` · ${t('channels.workspace.primary')}`
                            : ''}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <Select value={channel} onValueChange={setChannel}>
                  <SelectTrigger
                    className={styles.channelSelect}
                    aria-label={t('channelEvents.filterChannel')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_CHANNELS}>
                      {t('channelEvents.allChannels')}
                    </SelectItem>
                    {channelOptions.map((name) => (
                      <SelectItem key={name} value={name}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div
                  className={styles.typeFilters}
                  role="group"
                  aria-label={t('channelEvents.filterType')}
                >
                  {(['all', ...EVENT_TYPES] as EventTypeFilter[]).map(
                    (value) => (
                      <Button
                        key={value}
                        type="button"
                        size="sm"
                        variant={type === value ? 'secondary' : 'outline'}
                        aria-pressed={type === value}
                        onClick={() => setType(value)}
                      >
                        {value === 'all'
                          ? t('channelEvents.typeAll')
                          : t(`channelEvents.type.${value}`)}
                      </Button>
                    ),
                  )}
                </div>
              </div>
              <Button
                variant="outline"
                className={styles.refreshButton}
                disabled={loading}
                onClick={() => void reload()}
              >
                {loading ? <Spinner /> : <RefreshCwIcon />}
                {t('channelEvents.refresh')}
              </Button>
            </div>

            {error ? (
              <Alert variant="destructive">
                <AlertCircleIcon />
                <AlertTitle>{t('channelEvents.errorTitle')}</AlertTitle>
                <AlertDescription>{extractErrorDetail(error)}</AlertDescription>
              </Alert>
            ) : null}

            {loading && events.length === 0 ? (
              <div
                className={styles.loadingState}
                role="status"
                aria-label={t('channelEvents.loading')}
              >
                <Spinner />
                {t('channelEvents.loading')}
              </div>
            ) : null}

            {!loading && !error && events.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ActivityIcon />
                  </EmptyMedia>
                  <EmptyTitle>{t('channelEvents.emptyTitle')}</EmptyTitle>
                  <EmptyDescription>
                    {t('channelEvents.emptyDescription')}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : null}

            {data?.truncated ? (
              <p className={styles.truncated}>{t('channelEvents.truncated')}</p>
            ) : null}

            {events.length > 0 ? (
              <ul
                className={styles.eventList}
                data-testid="channel-events-list"
              >
                {events
                  .slice()
                  .reverse()
                  .map((event, index) => {
                    const at = new Date(event.at);
                    // Same derivation the URL uses: the shared inbound path
                    // journals without `number`, only `thread: 'pr:42'`.
                    // URL と同じ導出方法を使う: 共有の受信経路は `number` を記録せず、
                    // `thread: 'pr:42'` だけを記録するため。
                    const number = githubEventNumber(event);
                    const target = event.repository
                      ? `${event.repository}${
                          number !== undefined ? `#${number}` : ''
                        }`
                      : event.thread;
                    const targetUrl = githubEventWebUrl(
                      event,
                      // The journal's merged metadata is authoritative:
                      // system settings can override a same-named workspace
                      // channel, which the scope-local listing would miss.
                      // The listing stays as the fallback for older daemons
                      // that do not send channelLinkMeta.
                      // ジャーナルのマージ済みメタデータが正: システム設定が同名のワークスペース
                      // チャネルを上書きしうるが、スコープ内の一覧ではそれを見落とすため。
                      // 一覧は channelLinkMeta を送らない古いデーモン向けのフォールバックとして残す。
                      data?.channelLinkMeta?.[event.channel] ??
                        channels[event.channel]?.config,
                    );
                    const safeTargetUrl =
                      targetUrl && isSafeHref(targetUrl)
                        ? targetUrl
                        : undefined;
                    return (
                      <li
                        key={`${event.at}-${event.channel}-${index}`}
                        className={styles.eventRow}
                      >
                        <span className={styles.time}>
                          {Number.isNaN(at.getTime())
                            ? event.at
                            : timeFormatter.format(at)}
                        </span>
                        <Badge variant="outline" className={styles.channel}>
                          {event.channel}
                        </Badge>
                        <Badge variant="secondary" className={styles.type}>
                          {t(`channelEvents.type.${event.type}`)}
                        </Badge>
                        <span
                          className={styles.outcome}
                          data-outcome={event.outcome}
                        >
                          {outcomeLabel(event.outcome, event.reason)}
                        </span>
                        <span className={styles.target}>
                          {safeTargetUrl ? (
                            <a
                              href={safeTargetUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={styles.targetLink}
                              aria-label={t('channelEvents.openTarget', {
                                target: target ?? '',
                              })}
                              onClick={(click) =>
                                openExternalLink(click, safeTargetUrl)
                              }
                            >
                              {target ?? ''}
                            </a>
                          ) : (
                            (target ?? '')
                          )}
                          {event.actor ? (
                            <span className={styles.actor}>@{event.actor}</span>
                          ) : null}
                        </span>
                        <span className={styles.marker}>
                          {event.reason || event.triggerKind ? (
                            <code className={styles.markerCode}>
                              {event.reason ?? event.triggerKind}
                            </code>
                          ) : null}
                          {event.sessionId ? (
                            <code
                              className={styles.markerCode}
                              title={event.sessionId}
                            >
                              {t('channelEvents.session', {
                                id: event.sessionId.slice(0, 8),
                              })}
                            </code>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['notifications'] ===
                            'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.notifications', {
                                count: event.detail['notifications'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['streak'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.streak', {
                                count: event.detail['streak'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['sessions'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.sessions', {
                                count: event.detail['sessions'] as number,
                              })}
                            </span>
                          ) : null}
                          {typeof event.detail?.['filtered'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.moreFiltered', {
                                count: event.detail['filtered'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.type === 'poll' &&
                          typeof event.detail?.['remaining'] === 'number' &&
                          typeof event.detail?.['reserve'] === 'number' ? (
                            <span className={styles.duration}>
                              {t('channelEvents.budget', {
                                remaining: event.detail['remaining'] as number,
                                reserve: event.detail['reserve'] as number,
                              })}
                            </span>
                          ) : null}
                          {event.durationMs !== undefined ? (
                            <span className={styles.duration}>
                              {t('channelEvents.duration', {
                                ms: event.durationMs,
                              })}
                            </span>
                          ) : null}
                          {event.sessionId ? (
                            <Button
                              variant="ghost"
                              size="icon"
                              className={styles.sessionButton}
                              aria-label={t('channelEvents.openSession')}
                              title={t('channelEvents.openSession')}
                              onClick={() => {
                                // Same navigation path as markdown session
                                // links and turn notifications. Older
                                // records lack the owner workspace; the
                                // journal's own workspace is the fallback
                                // (correct for the Channel's own reply
                                // session).
                                // Markdown 内のセッションリンクやターン通知と同じ遷移経路。
                                // 古い記録には所有ワークスペースが無いので、ジャーナル自身の
                                // ワークスペースをフォールバックにする（チャネル自身の返信
                                // セッションならこれで正しい）。
                                window.dispatchEvent(
                                  new CustomEvent('qwen:open-session', {
                                    detail: {
                                      sessionId: event.sessionId,
                                      workspaceCwd:
                                        event.sessionWorkspaceCwd ??
                                        workspaceCwd,
                                    },
                                  }),
                                );
                              }}
                            >
                              <MessageSquareIcon />
                            </Button>
                          ) : null}
                        </span>
                        {event.error ? (
                          <span className={styles.error}>{event.error}</span>
                        ) : null}
                      </li>
                    );
                  })}
              </ul>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
