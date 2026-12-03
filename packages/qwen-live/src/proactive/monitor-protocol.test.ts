/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildMonitorInstruction,
  formatProactiveEvent,
  parseMonitorAction,
} from './monitor-protocol.js';
// 【補足】このファイルの役割: monitor-protocol.ts（監視モデルとのテキスト入出力の約束事）の単体テスト。
// - buildMonitorInstruction(): 監視モデルへ渡す常設指示（standing instruction）の組み立て
// - parseMonitorAction(): 監視モデルの生出力（'wait' / 'Reply: …' / 'Func_call: …'）の解釈
// - formatProactiveEvent(): 発火時にメインの会話モデルへ注入する [PROACTIVE_EVENT] テキストの整形
// 監視モデルは決まった書式（学習済みの「行動ヘッド」）でしか答えない前提なので、
// 書式の解釈を誤ると誤発火・見逃し・内部情報の漏えいにつながる。

describe('Proactive monitor protocol', () => {
  // 【補足】'event'（条件成立時だけ通知）モードでは、条件文だけが指示になり、narrationStyle（応答の口調指定）は
  // 監視モデルに渡らないこと。応答の指針は発火後にメイン会話側で使うもので、監視判定に混ぜると判断がぶれるため。
  it('uses only the condition as the event standing instruction', () => {
    expect(
      buildMonitorInstruction({
        title: 'Tea',
        taskDescription: 'The kettle starts boiling',
        monitorMode: 'event',
        narrationStyle: 'Do not leak this response guidance',
      }),
    ).toBe('The kettle starts boiling');
  });

  // 【補足】'always'（実況）モードでは、条件文の次の行に実況スタイルを付け足すこと。
  it('appends narration style only for always mode', () => {
    expect(
      buildMonitorInstruction({
        title: 'Narrate',
        taskDescription: 'Describe meaningful changes',
        monitorMode: 'always',
        narrationStyle: 'Use concise Chinese.',
      }),
    ).toBe('Describe meaningful changes\nUse concise Chinese.');
  });

  // 【補足】学習済みの書式（行動ヘッド）だけを受け付けること:
  // - 'wait' → 発火なし
  // - 'Reply: 水开了' → 発火し、summary に本文が入る
  // - 'Func_call:…' → 発火なし＋ignoredAction='function_call'（監視モデルにはツール実行させない）
  // - 書式外（先頭が Reply: でない、<think> 思考タグ付き）→ 例外。思考内容が通知として漏れるのを防ぐ。
  it('accepts only the trained action head', () => {
    expect(parseMonitorAction('wait', 'event').triggered).toBe(false);
    expect(parseMonitorAction('Reply: 水开了', 'event')).toMatchObject({
      triggered: true,
      summary: '水开了',
    });
    expect(parseMonitorAction('Func_call:好的\n{}', 'event')).toEqual({
      triggered: false,
      summary: '',
      currentState: '',
      ignoredAction: 'function_call',
    });
    expect(() => parseMonitorAction('水开了', 'event')).toThrow(
      'Monitor action',
    );
    expect(() =>
      parseMonitorAction('<think>secret</think>\nReply: 水开了', 'event'),
    ).toThrow('Monitor action');
  });

  // 【補足】'always' モードでは「好的，我现在看到」のような前置き（つなぎ言葉・知覚の前置き）を取り除いて
  // 要約と現在状態にするが、'event' モードでは証拠となる本文を加工せずそのまま残すこと。
  it('normalizes narration wrappers but leaves event evidence unchanged', () => {
    expect(
      parseMonitorAction('Reply: 好的，我现在看到一只猫进来了', 'always'),
    ).toMatchObject({ summary: '一只猫进来了', currentState: '一只猫进来了' });
    expect(
      parseMonitorAction('Reply: 我现在看到一只猫进来了', 'event').summary,
    ).toBe('我现在看到一只猫进来了');
  });

  // 【補足】発火イベントのテキストに、マーカー [PROACTIVE_EVENT]、配信 ID（delivery_id、重複配信や
  // 世代管理の追跡に使う）、ユーザー指定の介入文（interventionText）が含まれること。
  it('formats a generation-bearing foreground event', () => {
    const event = formatProactiveEvent({
      taskId: 'task_1',
      deliveryId: 'delivery_1',
      title: 'Tea',
      taskType: 'perception_monitor',
      summary: 'The kettle is boiling.',
      sourceModalities: ['vision', 'audio'],
      interventionText: 'Tell me to turn it off.',
      monitorMode: 'event',
    });
    expect(event).toContain('[PROACTIVE_EVENT]');
    expect(event).toContain('"delivery_id": "delivery_1"');
    expect(event).toContain('Tell me to turn it off.');
  });
});
