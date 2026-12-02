/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Monitor の観測 1 件を、エージェントのターンに届ける
// <task-notification> 形式の XML 風テキストに整形し、セッションへの通知入力（ManagedSessionInputRequest）を組み立てる。
// 主な呼び出し元: hosted-monitor-loop.ts の HostedMonitorLoop.notification()、
// hosted-shell-publisher.ts（ワーカー側から届いた観測の通知）、managed-background-delivery.ts（monitorNotificationText()）。
import { escapeXml } from '@qwen-code/qwen-code-core/utils/xml.js';
import {
  stripDisplayControlChars,
  truncateNotificationLabel,
} from '@qwen-code/qwen-code-core/utils/terminalSafe.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionInputRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';

// H3 of #12827: the task-notification envelope a Managed Monitor's wake
// delivers to its turn, in the exact handle/tag shape the Legacy Monitor
// established — a turn that has behaved across harness replacements learns
// nothing new it has not already read. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.
//
// 日本語
// #12827 の H3: Managed Monitor の wake がターンに届ける task-notification の封筒。
// Legacy Monitor が確立したハンドル・タグの形をそのまま使う — ハーネスが置き換わっても振る舞いが
// 変わらないターンにとって、まだ読んだことのない新しい形は何も現れない。
// docs/design/2026-10-03-managed-shell-monitor-runtime.md を参照。

/** Legacy's per-line cap, verbatim from `monitorRegistry.ts`. （Legacy の 1 行あたりの上限。`monitorRegistry.ts` からそのまま引き写したもの） */
const EVENT_LINE_TRUNCATE = 2000;

function truncateEventLine(line: string): string {
  return line.length > EVENT_LINE_TRUNCATE
    ? line.slice(0, EVENT_LINE_TRUNCATE) + '...[truncated]'
    : line;
}

/** The text of one due monitor observation, wrapped for its matching turn. （期限の来たモニター観測 1 件のテキストを、対応するターン向けに包んだもの） */
export function monitorNotificationText(params: {
  readonly monitorId: string;
  readonly toolUseId: string | null;
  readonly description: string;
  readonly eventCount: number;
  readonly lines: readonly string[];
}): string {
  // 【補足】各値は escapeXml() でエスケープし、出力行は表示制御文字を除去して 1 行 2000 文字に切り詰める
  // （コマンド出力が閉じタグを含んでいても封筒を壊せないようにする、プロンプトインジェクション対策）。
  const parts = [
    '<task-notification>',
    `<task-id>${escapeXml(params.monitorId)}</task-id>`,
  ];
  if (params.toolUseId !== null) {
    parts.push(`<tool-use-id>${escapeXml(params.toolUseId)}</tool-use-id>`);
  }
  parts.push(
    '<kind>monitor</kind>',
    '<status>running</status>',
    `<event-count>${params.eventCount}</event-count>`,
    `<summary>Monitor "${escapeXml(truncateNotificationLabel(params.description))}" emitted event #${params.eventCount}.</summary>`,
    `<result>${escapeXml(
      params.lines
        .map((line) => truncateEventLine(stripDisplayControlChars(line)))
        .join('\n'),
    )}</result>`,
    '</task-notification>',
  );
  return parts.join('\n');
}

/**
 * One notification input per accepted observation, exactly as the Legacy
 * wake emitted: the envelope rides the observation revision's own
 * transaction, and the embedded wake scheduler delivers it as an ordinary
 * text turn. A tail window an ownerless end leaves behind commits through
 * the same shape, not silently with the settled record.
 *
 * 日本語
 * 受理された観測 1 件につき通知入力 1 件。Legacy の wake が発行していたのとまったく同じ:
 * 封筒は観測リビジョン自身のトランザクションに乗り、組み込みの wake スケジューラが通常のテキストターンとして届ける。
 * 所有者のいない終了が残した末尾の窓も、確定した記録と一緒に黙ってではなく、同じ形でコミットされる。
 * 【補足】inputId（= turnId）は `${monitorId}:notify:${sequence}` で決定的に作られるため、
 * 同じ観測を再処理しても同じ入力 ID になり、二重通知を防げる。本文は 'managed-input' リソースとして、
 * 空の入場記録は 'managed-admission' リソースとして公開してから参照を入力に載せる。
 */
export async function buildMonitorNotificationInput(params: {
  readonly monitorId: string;
  readonly toolUseId: string | null;
  readonly description: string;
  readonly sequence: number;
  readonly lines: readonly string[];
  readonly resourceStore: {
    publish: (kind: string, bytes: Buffer) => Promise<ManagedSessionDurableRef>;
  };
}): Promise<ManagedSessionInputRequest> {
  const inputId = `${params.monitorId}:notify:${params.sequence}`;
  return {
    inputId,
    turnId: inputId,
    source: 'monitor',
    contentRef: await params.resourceStore.publish(
      'managed-input',
      Buffer.from(
        JSON.stringify({
          text: monitorNotificationText({
            monitorId: params.monitorId,
            toolUseId: params.toolUseId,
            description: params.description,
            eventCount: params.sequence,
            lines: params.lines,
          }),
        }),
        'utf8',
      ),
    ),
    deadline: null,
    admissionRef: await params.resourceStore.publish(
      'managed-admission',
      Buffer.from('{}', 'utf8'),
    ),
    wakeReason: 'input',
  };
}
