/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./ChannelAgentBridge.ts の parseBackgroundResponseContext() と
// parseChannelWorkflowOrigin() の単体テスト。これらはエージェント側から届く session update の
// `_meta.backgroundTask`（unknown 型の信頼できない生データ）を検証して型付きの文脈情報に変換する関数で、
// AcpBridge.ts / DaemonChannelBridge.ts がバックグラウンド完了通知を受けたときに呼ぶ。
// 検証が厳しすぎると正当な通知がヘッダーやターン単位の集約を失い、緩すぎると不正な宛先へ配信されうるため、
// 「受け入れるもの」と「捨てるもの」の両方をテストで固定している。
import { describe, expect, it } from 'vitest';
import {
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  parseBackgroundResponseContext,
  parseChannelWorkflowOrigin,
} from './ChannelAgentBridge.js';

describe('parseBackgroundResponseContext', () => {
  // A context this parser rejects is delivered to the channel without one,
  // which costs the message its header and its turn grouping. Every kind a
  // session can produce has to be listed here as well as in the type.
  //
  // 日本語
  // このパーサーが拒否した文脈情報は、文脈なしでチャネルに配信される。そうなるとメッセージは
  // ヘッダーとターン単位のグルーピングを失う。セッションが生成しうるすべての種類（kind）は、
  // 型定義だけでなくここ（パーサーの許可リスト）にも列挙されていなければならない。
  // 【補足】各 kind について、taskId / status / kind / label がそのまま通ることを検証する。
  // 型の union に kind を足してパーサーの許可リストを更新し忘れる、という不整合をここで検出する。
  it.each(['agent', 'monitor', 'shell', 'workflow', 'peer'] as const)(
    'carries a %s context through',
    (kind) => {
      expect(
        parseBackgroundResponseContext({
          taskId: 'k1',
          status: 'completed',
          kind,
          label: 'a label',
        }),
      ).toEqual({
        taskId: 'k1',
        status: 'completed',
        kind,
        label: 'a label',
      });
    },
  );

  // A workflow result is delivered only to the chat that launched it, so a
  // workflow context must keep its origin; an origin that fails to parse
  // leaves the result undeliverable.
  //
  // 日本語
  // ワークフローの結果はそれを起動したチャットにだけ配信されるので、workflow の文脈情報は
  // 起動元（origin）を保持していなければならない。起動元の解析に失敗すると、結果は配信不能になる。
  // 【補足】下の origin は全フィールドが正しく埋まった起動元の見本。以降のテストでこれを少しずつ壊して使う。
  const origin = {
    channelName: 'dingtalk',
    chatId: 'launch-chat',
    senderId: 'alice',
    threadId: 'thread-1',
    isGroup: true,
    messageRoute: 'route-1',
    userInitiated: true,
  };

  // 【補足】workflow のときは CHANNEL_WORKFLOW_ORIGIN_META_KEY（'qwen.channel.workflowOrigin'）の値が
  // channelWorkflowOrigin として取り込まれ、agent など他の種類では無視されることを検証。
  // `[KEY]: value` はキーを変数の値で決める計算プロパティ名（computed property name）の構文。
  it('carries the launch origin of a workflow context', () => {
    expect(
      parseBackgroundResponseContext({
        taskId: 'wf_1',
        status: 'completed',
        kind: 'workflow',
        [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: origin,
      }),
    ).toEqual({
      taskId: 'wf_1',
      status: 'completed',
      kind: 'workflow',
      channelWorkflowOrigin: origin,
    });
    // Other kinds route by session and ignore the field.
    // それ以外の種類はセッション単位で宛先が決まるため、このフィールドを無視する。
    expect(
      parseBackgroundResponseContext({
        taskId: 'k1',
        status: 'completed',
        kind: 'agent',
        [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: origin,
      }),
    ).not.toHaveProperty('channelWorkflowOrigin');
  });

  // 【補足】起動元の各フィールドが不正（空の chatId、senderId 欠落、isGroup が boolean 以外、空の threadId、
  // userInitiated が true 以外、オブジェクトでなく配列）な場合、parseChannelWorkflowOrigin は undefined を返し、
  // parseBackgroundResponseContext の結果にも channelWorkflowOrigin が付かないことを検証（部分的な受け入れをしない）。
  it.each([
    ['no chat', { ...origin, chatId: '' }],
    ['no sender', { ...origin, senderId: undefined }],
    ['a non-boolean isGroup', { ...origin, isGroup: 'yes' }],
    ['an empty thread', { ...origin, threadId: '' }],
    ['userInitiated other than true', { ...origin, userInitiated: false }],
    ['a list', [origin]],
  ])('drops a workflow origin with %s', (_label, value) => {
    expect(parseChannelWorkflowOrigin(value)).toBeUndefined();
    expect(
      parseBackgroundResponseContext({
        taskId: 'wf_1',
        status: 'completed',
        kind: 'workflow',
        [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: value,
      }),
    ).not.toHaveProperty('channelWorkflowOrigin');
  });

  // 【補足】既知のフィールド（backgroundWorkflowBlocked を含む）だけを残し、未知のフィールド（extra）は
  // 捨てることを検証。外部入力の余計なプロパティを内部へ持ち込まないため。
  it('keeps only the known origin fields', () => {
    expect(
      parseChannelWorkflowOrigin({
        ...origin,
        backgroundWorkflowBlocked: true,
        extra: 'ignored',
      }),
    ).toEqual({ ...origin, backgroundWorkflowBlocked: true });
  });

  // 【補足】未知の kind を持つ文脈情報は全体として undefined（不採用）になることを検証。
  it('drops a kind it does not know', () => {
    expect(
      parseBackgroundResponseContext({
        taskId: 'k1',
        status: 'completed',
        kind: 'something-else',
      }),
    ).toBeUndefined();
  });
});
