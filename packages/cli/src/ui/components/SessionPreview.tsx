/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Static, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import type {
  ResumedSessionData,
  SessionService,
} from '@qwen-code/qwen-code-core';
import { theme } from '../semantic-colors.js';
import { HistoryItemDisplay } from './HistoryItemDisplay.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { buildResumedHistoryItems } from '../utils/resumeHistoryUtils.js';
import { formatRelativeTime } from '../utils/formatters.js';
import { formatMessageCount } from '../utils/sessionPickerUtils.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: セッション選択画面（SessionPicker.tsx）で過去セッションを選び
// プレビュー操作をしたときに、その会話履歴を読み込んで全文表示する画面。
// Enter で再開（onResume）、Esc / Ctrl+C で一覧へ戻る（onExit）。
// 処理の流れ:
//   1. SessionService.loadSession() で記録済みの会話（JSONL）を非同期に読み込む
//   2. buildResumedHistoryItems()（../utils/resumeHistoryUtils.ts）で UI 表示用の履歴アイテムに変換
//   3. Ink の <Static> で一度だけ描画（スクロールバックに流す）
// 読み込み中・エラー時は <Static> を使わず通常描画でメッセージを出す。

// 【補足】`?` 付きのプロパティは省略可能（undefined になりうる）。Java の Optional とは違い、
// 値の有無はコンパイラが undefined を含む型として追跡する。
export interface SessionPreviewProps {
  sessionService: SessionService;
  sessionId: string;
  sessionTitle?: string;
  /** Message count from the session list entry, for the footer. （フッター表示用の、セッション一覧項目に含まれるメッセージ数） */
  messageCount?: number;
  /** Last-modified time (ms epoch) from the session list entry, for the footer. （フッター表示用の、セッション一覧項目の最終更新時刻（エポックからのミリ秒）） */
  mtime?: number;
  /** Git branch from the session list entry, for the footer. （フッター表示用の、セッション一覧項目の Git ブランチ） */
  gitBranch?: string;
  onExit: () => void;
  onResume: (sessionId: string) => void;
}

export function SessionPreview(props: SessionPreviewProps) {
  const {
    sessionService,
    sessionId,
    sessionTitle,
    messageCount,
    mtime,
    gitBranch,
    onExit,
    onResume,
  } = props;
  const { columns } = useTerminalSize();
  const [data, setData] = useState<ResumedSessionData | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 【補足】sessionId が変わるたびにセッションを読み込み直す。cancelled フラグは、
  // 読み込み完了前に別セッションへ切り替わった/画面が閉じた場合に古い結果を捨てるためのもの
  // （useEffect のクリーンアップで true にする）。
  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError(null);
    sessionService
      .loadSession(sessionId)
      .then((d: ResumedSessionData | undefined) => {
        if (cancelled) return;
        if (!d) {
          setError('Session not found');
          return;
        }
        setData(d);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionService, sessionId]);

  // Preview passes `null` config: tool_group entries degrade to name-only
  // (no description). Users can press Enter to resume for full fidelity.
  // プレビューでは config に `null` を渡すため、tool_group（ツール呼び出し）項目は
  // ツール名だけの簡易表示（説明なし）になる。完全な表示が必要なら Enter で再開すればよい。
  // 【補足】【推測】null を渡すのは、単体起動のピッカー（StandaloneSessionPicker）が loadCliConfig より前に
  // 動き Config（ツールレジストリ）がまだ存在しない場合とも共通に扱うためと思われる（`/resume` ダイアログ内でも
  // 常に null を渡している）。useMemo は data が変わったときだけ再計算する。
  const items = useMemo(() => {
    if (!data) return [];
    return buildResumedHistoryItems(data, null);
  }, [data]);

  // `listSessions` omits `messageCount` for perf, so the prop is usually
  // undefined in practice. Compute the count from the loaded conversation
  // using the same unique-user/assistant-uuid semantics as
  // `SessionService.countSessionMessages` — the data is already in memory,
  // so this is free and avoids an extra disk read.
  // `listSessions` は性能のため `messageCount` を省略するので、実際にはこの prop は
  // たいてい undefined になる。そこで読み込み済みの会話から件数を計算する。
  // 意味は `SessionService.countSessionMessages` と同じ（user / assistant メッセージの
  // uuid を重複なしで数える）。データは既にメモリ上にあるのでコストはかからず、
  // 余分なディスク読み込みも避けられる。
  const computedMessageCount = useMemo(() => {
    if (!data) return undefined;
    const seen = new Set<string>();
    for (const msg of data.conversation.messages) {
      if (msg.type === 'user' || msg.type === 'assistant') {
        seen.add(msg.uuid);
      }
    }
    return seen.size;
  }, [data]);
  const displayMessageCount = messageCount ?? computedMessageCount;

  useKeypress(
    (key) => {
      const { name, ctrl } = key;
      if (name === 'escape' || (ctrl && name === 'c')) {
        onExit();
        return;
      }
      if (name === 'return') {
        onResume(sessionId);
      }
    },
    { isActive: true },
  );

  // Clamp to a safe minimum: `'─'.repeat(boxWidth - 2)` would throw RangeError
  // in very narrow terminals (tmux splits, small panes) if boxWidth < 2.
  // 安全な最小値に丸める: boxWidth < 2 だと `'─'.repeat(boxWidth - 2)` が負数となり、
  // 非常に狭い端末（tmux の分割や小さなペイン）で RangeError を投げてしまうため。
  const boxWidth = Math.max(10, columns - 4);
  const separatorWidth = Math.max(0, boxWidth - 2);

  const metaParts: string[] = [];
  if (typeof displayMessageCount === 'number') {
    metaParts.push(formatMessageCount(displayMessageCount));
  }
  if (typeof mtime === 'number') {
    metaParts.push(formatRelativeTime(mtime));
  }
  if (gitBranch) {
    metaParts.push(gitBranch);
  }
  const metaLine = metaParts.join(' · ');

  const header = (
    <Box key="header" paddingX={1}>
      <Text bold color={theme.text.primary}>
        {sessionTitle ?? t('Session Preview')}
      </Text>
    </Box>
  );
  const topSeparator = (
    <Box key="top-separator">
      <Text color={theme.border.default}>{'─'.repeat(separatorWidth)}</Text>
    </Box>
  );
  const footerSeparator = (
    <Box key="footer-separator">
      <Text color={theme.border.default}>{'─'.repeat(separatorWidth)}</Text>
    </Box>
  );
  const meta = metaLine ? (
    <Box key="meta" paddingX={1}>
      <Text color={theme.text.secondary}>{metaLine}</Text>
    </Box>
  ) : null;
  const footer = (
    <Box key="footer" paddingX={1}>
      <Text color={theme.text.secondary}>
        {t('Enter to resume · Esc to back')}
      </Text>
    </Box>
  );

  // 【補足】読み込み成功時は Ink の <Static> で全体を描画する。<Static> は一度描画した要素を
  // 再描画せずに端末のスクロールバックへ確定出力するので、長い会話でも再レンダリングの負荷がない。
  // key={sessionId} により、セッションが変わると <Static> 自体を作り直して内容を出し直す。
  if (data && !error) {
    return (
      <Box flexDirection="column" width={boxWidth}>
        <Static
          key={sessionId}
          items={[
            header,
            topSeparator,
            ...items.map((item) => (
              <HistoryItemDisplay
                key={item.id}
                item={item}
                terminalWidth={boxWidth}
                isPending={false}
                thoughtExpanded={true}
              />
            )),
            footerSeparator,
            ...(meta ? [meta] : []),
            footer,
          ]}
        >
          {(item) => item}
        </Static>
      </Box>
    );
  }

  // 【補足】読み込み中・エラー時の描画。JSX 内の英語コメントの訳:
  // Header = ヘッダー、Body = 本文（エラーまたは読み込み中の表示）、Footer = フッター
  return (
    <Box flexDirection="column" width={boxWidth}>
      {/* Header */}
      {header}
      {topSeparator}

      {/* Body */}
      {error ? (
        <Box paddingY={1} justifyContent="center">
          <Text color={theme.status.error}>{error}</Text>
        </Box>
      ) : (
        <Box paddingY={1} justifyContent="center">
          <Text color={theme.text.secondary}>
            {t('Loading session preview...')}
          </Text>
        </Box>
      )}

      {/* Footer */}
      {footerSeparator}
      {meta}
      {footer}
    </Box>
  );
}
