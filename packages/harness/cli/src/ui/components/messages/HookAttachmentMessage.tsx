/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import type { HookAttachment } from '@qwen-code/core';
import { HookEventName, truncateString } from '@qwen-code/core';
import type { HistoryItemCustomContent } from '../../types.js';

// 【補足】このファイルの役割: フック（hook）の実行結果を会話履歴に 1〜2 行で表示する。
// フック = ユーザーが設定したシェルコマンドを、ツール実行前後やエージェント停止時などのイベント（HookEventName）で
// 自動実行する仕組み。core はその結果を HookAttachment（エラー、ブロック、システムメッセージ、権限判定など）として通知する。
// 呼び出し元: hooks/useLocalTuiSessionOrchestrator.ts が buildHookAttachmentHistoryItem() で履歴項目に変換して追加する。
// Stop/SubagentStop（エージェント停止時）のフック結果は個別に出さず、まとめて StopHookSummaryMessage.tsx で要約表示する。

/**
 * Whether a hook event is a Stop-like event (Stop or SubagentStop).
 * Used to gate rendering (stop events go to summary) and accumulation.
 */
// Stop または SubagentStop に該当するイベントかを判定する。
// 該当する場合は通常の表示を避けて要約に回し、集計の条件にも使う。
export function isStopHookEvent(hookEvent: string): boolean {
  return (
    hookEvent === HookEventName.Stop ||
    hookEvent === HookEventName.SubagentStop
  );
}

// 【補足】フックの出力から表示用の 1 行を作る。stderr を優先し（空なら stdout）、最初の行だけを最大 200 文字に切り詰める。
// '\u2026' は省略記号「…」。
function udoFormat(stderr: string, stdout: string): string {
  const raw = stderr.trim() || stdout.trim();
  if (!raw) return '';
  const nl = raw.indexOf('\n');
  const firstBlock = nl === -1 ? raw : raw.substring(0, nl).trim();
  return truncateString(firstBlock, 200, '\u2026');
}

/**
 * Convert a HookAttachment into a custom_content HistoryItem.
 *
 * Returns null when the attachment should not be rendered (Stop events
 * routed to the summary, hook_success, hook_cancelled).
 */
// HookAttachment を履歴の custom_content 項目に変換する。
// 要約に回す Stop イベント、成功、取り消しなど、個別に表示しない場合は null を返す。
export function buildHookAttachmentHistoryItem(
  att: HookAttachment,
): HistoryItemCustomContent | null {
  const isStop = isStopHookEvent(att.hookEvent);
  // 【補足】1 つ目の if: Stop 系のエラー・ブロック・継続停止は要約側で表示するので、ここでは描画しない。
  // 2 つ目の if: それ以外のイベントで表示対象の種類なら、custom_content（任意の React 要素を持つ履歴項目）にする。

  if (
    isStop &&
    (att.type === 'hook_non_blocking_error' ||
      att.type === 'hook_error_during_execution' ||
      att.type === 'hook_blocking_error' ||
      att.type === 'hook_stopped_continuation')
  ) {
    return null;
  }

  if (
    att.type === 'hook_non_blocking_error' ||
    att.type === 'hook_error_during_execution' ||
    att.type === 'hook_blocking_error' ||
    att.type === 'hook_stopped_continuation' ||
    att.type === 'hook_system_message' ||
    att.type === 'hook_permission_decision'
  ) {
    return {
      type: 'custom_content',
      content: <HookAttachmentMessage att={att} />,
    };
  }

  return null;
}

// 【補足】HookAttachment の種類（att.type）ごとに文言と色を決めて描画する。
// non_blocking_error = 処理は続行するエラー、error_during_execution = フック実行自体の失敗（警告扱い）、
// blocking_error = フックが処理を止めたエラー、stopped_continuation = フックがエージェントの続行を止めた、
// system_message = フックからの通知、permission_decision = フックがツール実行を許可/拒否した。
// useThemeRevision() はテーマ変更時にこのコンポーネントを再描画させるためだけに呼んでいる（戻り値は使わない）。
function HookAttachmentMessage({ att }: { att: HookAttachment }) {
  useThemeRevision();

  if (att.type === 'hook_non_blocking_error') {
    const body = udoFormat(att.stderr, att.stdout);
    return wrap([
      <Text key="title" color={theme.status.error} dimColor>
        {att.hookName} hook error
      </Text>,
      body ? (
        <Text key="body" color={theme.status.error} dimColor>
          {body}
        </Text>
      ) : null,
    ]);
  }

  if (att.type === 'hook_error_during_execution') {
    return wrap(<Text dimColor>{att.hookName} hook warning</Text>);
  }

  if (att.type === 'hook_blocking_error') {
    const stderr = att.blockingError.blockingError.trim();
    return wrap([
      <Text key="title" color={theme.status.error} dimColor>
        {att.hookName} hook returned blocking error
      </Text>,
      stderr ? (
        <Text key="body" color={theme.status.error} dimColor>
          {stderr}
        </Text>
      ) : null,
    ]);
  }

  if (att.type === 'hook_stopped_continuation') {
    return wrap(
      <Text color={theme.status.warning} dimColor>
        {att.hookName} hook stopped continuation: {att.message}
      </Text>,
    );
  }

  if (att.type === 'hook_system_message') {
    return wrap(
      <Text dimColor>
        {att.hookName} says: {att.content}
      </Text>,
    );
  }

  if (att.type === 'hook_permission_decision') {
    const action = att.decision === 'allow' ? 'Allowed' : 'Denied';
    return wrap(
      <Text dimColor>
        {action} by{' '}
        <Text bold dimColor>
          {att.hookEvent}
        </Text>{' '}
        hook
      </Text>,
    );
  }

  return null;
}

/**
 * Wrap one or more lines with per-line dim `⎿  ` connectors, matching CC's
 * `xP` component which is invoked per text block. Falsy entries (e.g. empty
 * body line) are skipped so the connector count tracks visible lines.
 */
// 1行以上のテキストの各行に薄い接続記号を添える。
// CC がテキストブロックごとに呼ぶ xP と同じ表示にし、空の本文行などは除いて、見える行の数と接続記号の数を合わせる。
function wrap(
  lines: React.ReactNode | Array<React.ReactNode | null | false>,
): React.ReactElement {
  const arr = Array.isArray(lines) ? lines : [lines];
  return (
    <Box flexDirection="column">
      {arr.map((line, i) =>
        line ? (
          <Box key={i} flexDirection="row">
            <Text dimColor>{'⎿  '}</Text>
            <Box flexShrink={1}>{line}</Box>
          </Box>
        ) : null,
      )}
    </Box>
  );
}
