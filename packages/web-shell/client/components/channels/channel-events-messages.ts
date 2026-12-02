/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネルイベント画面（./ChannelEventsPage.tsx）用の UI 文言（i18n メッセージ）を
// 英語・中国語（簡体字）・ロシア語の 3 言語分まとめた辞書。
// - EN は ../../i18n.tsx、ZH は ../../i18n-zh-cn.ts、RU は ../../i18n-ru-remainder.ts で各言語の辞書に取り込まれる。
// - キーは 'channelEvents.xxx' 形式で、3 言語とも同じキー集合を持つのが前提（欠けたキーは i18n.tsx の
//   `messages[key] ?? EN[key] ?? key` により英語、さらにキー文字列そのものにフォールバックする）。
// - import パスの `.js` 拡張子は ESM の慣習（TS ソースでも出力後のファイル名で書く）。
import { ruPlural } from '../../utils/plural.js';

// 【補足】メッセージは固定文字列か、変数（vars）を受け取って文字列を返す関数のどちらか（ユニオン型）。
// 件数などを埋め込む文言は関数にし、英語の複数形 s やロシア語の複数形（ruPlural）をここで処理する。
type ChannelEventsMessage =
  | string
  | ((vars?: Record<string, string | number>) => string);

export const CHANNEL_EVENTS_MESSAGES_EN: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': 'Channel events',
    'channelEvents.subtitle':
      'What each Channel did: what it accepted or skipped, what it published, how its tasks moved, and how its polls went.',
    'channelEvents.refresh': 'Refresh',
    'channelEvents.filterChannel': 'Channel',
    'channelEvents.allChannels': 'All channels',
    'channelEvents.filterType': 'Type',
    'channelEvents.typeAll': 'All',
    'channelEvents.type.inbound': 'Inbound',
    'channelEvents.type.outbound': 'Outbound',
    'channelEvents.type.task': 'Task',
    'channelEvents.type.poll': 'Poll',
    'channelEvents.outcome.accepted': 'Accepted',
    'channelEvents.outcome.skipped': 'Skipped',
    'channelEvents.outcome.posted': 'Posted',
    'channelEvents.outcome.suppressed': 'Suppressed',
    'channelEvents.outcome.posting': 'Posting',
    'channelEvents.outcome.failed': 'Failed',
    'channelEvents.outcome.failed_ambiguous': 'Failed (may have posted)',
    'channelEvents.outcome.ok': 'OK',
    'channelEvents.outcome.degraded': 'Degraded',
    'channelEvents.outcome.recovered': 'Recovered',
    'channelEvents.outcome.running': 'Running',
    'channelEvents.outcome.delivered': 'Delivered',
    'channelEvents.outcome.retired': 'Retired',
    'channelEvents.outcome.reply_pending': 'Reply pending',
    'channelEvents.outcome.cancelled': 'Cancelled',
    'channelEvents.emptyTitle': 'No events yet',
    'channelEvents.emptyDescription':
      'Events appear as soon as a Channel polls, receives a message, or publishes a reply.',
    'channelEvents.errorTitle': 'Could not load Channel events',
    'channelEvents.unavailable':
      'Channel events need Channel management in this workspace.',
    'channelEvents.truncated': 'Older events are not shown.',
    'channelEvents.loading': 'Loading events…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} ms`,
    'channelEvents.notifications': (v) =>
      `${v?.count ?? 0} notification${v?.count === 1 ? '' : 's'}`,
    'channelEvents.moreFiltered': (v) =>
      `${v?.count ?? 0} more filtered this poll`,
    'channelEvents.session': (v) => `session ${v?.id ?? ''}`,
    // The streak counts binding scans, not polls: a gone-session retry
    // refreshes the bindings again inside the same poll, so one poll can
    // advance it more than once.
    // この連続回数（streak）はポーリング回数ではなくバインディングのスキャン回数を数える: 消えたセッションの
    // 再試行で同じポーリング内でもう一度バインディングを再読込するため、1 回のポーリングで複数回進むことがある。
    'channelEvents.streak': (v) =>
      `${v?.count ?? 0} consecutive binding scan${v?.count === 1 ? '' : 's'}`,
    'channelEvents.sessions': (v) =>
      `${v?.count ?? 0} session${v?.count === 1 ? '' : 's'} listed`,
    // Both numbers, not just the reason: 199/200 is a near-boundary trip on a
    // shared token while 12/200 means mentions are about to starve, and the
    // reserve confirms what is actually in force after an operator edits it.
    // 理由だけでなく両方の数値を出す: 199/200 なら共有トークンで境界付近に触れただけだが、12/200 ならメンション
    // 処理が枯渇しかけている。また予備枠（reserve）の値は、運用者が編集した後に実際に有効な値を確認するのに役立つ。
    // 【補足】budget は GitHub REST API のレート制限の残量。packages/channels/github/src/GithubAdapter.ts では
    // 残量が reserve 以下になるとコメント監視の処理をスキップし、人間のメンションへの応答用に予算を残す。
    'channelEvents.budget': (v) =>
      `budget ${v?.remaining ?? 0} remaining, reserve ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `Open ${v?.target ?? ''} on GitHub`,
    'channelEvents.openSession': 'Open session',
  };

export const CHANNEL_EVENTS_MESSAGES_ZH: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': '频道事件',
    'channelEvents.subtitle':
      '每个频道做了什么：接收或跳过了什么、发表了什么、入站任务如何流转、轮询是否正常。',
    'channelEvents.refresh': '刷新',
    'channelEvents.filterChannel': '频道',
    'channelEvents.allChannels': '全部频道',
    'channelEvents.filterType': '类型',
    'channelEvents.typeAll': '全部',
    'channelEvents.type.inbound': '入站',
    'channelEvents.type.outbound': '出站',
    'channelEvents.type.task': '任务',
    'channelEvents.type.poll': '轮询',
    'channelEvents.outcome.accepted': '已接收',
    'channelEvents.outcome.skipped': '已跳过',
    'channelEvents.outcome.posted': '已发表',
    'channelEvents.outcome.suppressed': '已抑制',
    'channelEvents.outcome.posting': '发表中',
    'channelEvents.outcome.failed': '失败',
    'channelEvents.outcome.failed_ambiguous': '失败（可能已发表）',
    'channelEvents.outcome.ok': '正常',
    'channelEvents.outcome.degraded': '降级',
    'channelEvents.outcome.recovered': '已恢复',
    'channelEvents.outcome.running': '执行中',
    'channelEvents.outcome.delivered': '已投递',
    'channelEvents.outcome.retired': '已终止',
    'channelEvents.outcome.reply_pending': '等待发表',
    'channelEvents.outcome.cancelled': '已取消',
    'channelEvents.emptyTitle': '还没有事件',
    'channelEvents.emptyDescription':
      '频道轮询、收到消息或发表回复后，事件会出现在这里。',
    'channelEvents.errorTitle': '无法加载频道事件',
    'channelEvents.unavailable': '当前工作区未启用频道管理，无法查看频道事件。',
    'channelEvents.truncated': '更早的事件未显示。',
    'channelEvents.loading': '正在加载事件…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} 毫秒`,
    'channelEvents.notifications': (v) => `${v?.count ?? 0} 条通知`,
    'channelEvents.moreFiltered': (v) => `本轮另有 ${v?.count ?? 0} 条被过滤`,
    'channelEvents.session': (v) => `会话 ${v?.id ?? ''}`,
    'channelEvents.streak': (v) => `连续 ${v?.count ?? 0} 次绑定扫描`,
    'channelEvents.sessions': (v) => `列出 ${v?.count ?? 0} 个会话`,
    'channelEvents.budget': (v) =>
      `预算剩余 ${v?.remaining ?? 0}，预留 ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `在 GitHub 上打开 ${v?.target ?? ''}`,
    'channelEvents.openSession': '打开会话',
  };

export const CHANNEL_EVENTS_MESSAGES_RU: Record<string, ChannelEventsMessage> =
  {
    'channelEvents.title': 'События Channel',
    'channelEvents.subtitle':
      'Что сделал каждый Channel: что принял или пропустил, что опубликовал, как двигались его задачи и как прошли опросы.',
    'channelEvents.refresh': 'Обновить',
    'channelEvents.filterChannel': 'Channel',
    'channelEvents.allChannels': 'Все каналы',
    'channelEvents.filterType': 'Тип',
    'channelEvents.typeAll': 'Все',
    'channelEvents.type.inbound': 'Входящие',
    'channelEvents.type.outbound': 'Исходящие',
    'channelEvents.type.task': 'Задача',
    'channelEvents.type.poll': 'Опрос',
    'channelEvents.outcome.accepted': 'Принято',
    'channelEvents.outcome.skipped': 'Пропущено',
    'channelEvents.outcome.posted': 'Опубликовано',
    'channelEvents.outcome.suppressed': 'Подавлено',
    'channelEvents.outcome.posting': 'Публикация',
    'channelEvents.outcome.failed': 'Ошибка',
    'channelEvents.outcome.failed_ambiguous':
      'Ошибка (возможно, уже опубликовано)',
    'channelEvents.outcome.ok': 'OK',
    'channelEvents.outcome.degraded': 'С ограничениями',
    'channelEvents.outcome.recovered': 'Восстановлено',
    'channelEvents.outcome.running': 'Выполняется',
    'channelEvents.outcome.delivered': 'Доставлено',
    'channelEvents.outcome.retired': 'Снято',
    'channelEvents.outcome.reply_pending': 'Ответ ожидает',
    'channelEvents.outcome.cancelled': 'Отменено',
    'channelEvents.emptyTitle': 'Событий пока нет',
    'channelEvents.emptyDescription':
      'События появляются, как только Channel опрашивает, получает сообщение или публикует ответ.',
    'channelEvents.errorTitle': 'Не удалось загрузить события Channel',
    'channelEvents.unavailable':
      'События Channel требуют управления Channel в этой рабочей области.',
    'channelEvents.truncated': 'Более ранние события не показаны.',
    'channelEvents.loading': 'Загрузка событий…',
    'channelEvents.duration': (v) => `${v?.ms ?? 0} мс`,
    'channelEvents.notifications': (v) =>
      `${v?.count ?? 0} ${ruPlural(v?.count, 'уведомление', 'уведомления', 'уведомлений')}`,
    'channelEvents.moreFiltered': (v) =>
      `ещё ${v?.count ?? 0} отфильтровано в этом опросе`,
    'channelEvents.session': (v) => `сессия ${v?.id ?? ''}`,
    'channelEvents.streak': (v) =>
      `${v?.count ?? 0} ${ruPlural(v?.count, 'последовательное сканирование привязок', 'последовательных сканирования привязок', 'последовательных сканирований привязок')}`,
    'channelEvents.sessions': (v) =>
      `${v?.count ?? 0} ${ruPlural(v?.count, 'сессия в списке', 'сессии в списке', 'сессий в списке')}`,
    'channelEvents.budget': (v) =>
      `бюджет: осталось ${v?.remaining ?? 0}, резерв ${v?.reserve ?? 0}`,
    'channelEvents.openTarget': (v) => `Открыть ${v?.target ?? ''} на GitHub`,
    'channelEvents.openSession': 'Открыть сессию',
  };
