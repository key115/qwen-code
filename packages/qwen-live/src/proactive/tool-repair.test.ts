/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { detectProactiveRepairIntent } from './tool-repair.js';
// 【補足】このファイルの役割: tool-repair.ts の detectProactiveRepairIntent() の単体テスト。
// アシスタントの最終発話（中国語）を入力し、「約束したのにタスクを作っていない（'mutation'）」
// 「止めたと言ったのに止めていない（'cancel'）」「修復不要（undefined）」を正しく判定できるかを確認する。
// 判定結果は packages/qwen-live/src/orchestrator/live-session.ts の修復応答（repair）の起動条件になるため、
// 誤検出すると不要な修復が走り、見逃すとユーザーへの約束が実行されないまま終わる。
// 【補足】it.each([...])('… %s', fn) は配列の各要素でテストを繰り返す vitest の機能
// （JUnit の @ParameterizedTest に相当）。%s にはその要素がテスト名として埋め込まれる。

describe('Proactive missing-tool repair detection', () => {
  // 【補足】「これから見張る/知らせる」という約束表現（例: 鍋を見張って煙が出たら知らせる、5 分後に水を飲むよう
  // 提醒する）は 'mutation'（タスク作成漏れの修復対象）と判定されること。
  // 「奴才…立马…提醒」のような口調（キャラクター設定）の言い回しも拾えることを確認している。
  it.each([
    '好的，我会一直帮你盯着锅，冒烟就通知你。',
    '我来继续听着，听到咳嗽就提醒你。',
    '奴才遵旨，只要听到您咳嗽，奴才立马就提醒您。',
    '我会在五分钟后提醒你喝水。',
  ])('detects an assistant promise: %s', (text) => {
    expect(detectProactiveRepairIntent(text)).toBe('mutation');
  });

  // 【補足】「手の動きの描写を停止した」「画面解説は取消済み」等、実行していない停止・取消の主張は
  // 'cancel'（取消漏れの修復対象）と判定されること。
  it.each([
    '好的，已经停止手部动作描述了。',
    '画面解说已取消。',
    '可以，我为你关闭这个监控任务。',
  ])('detects an unsupported cancellation claim: %s', (text) => {
    expect(detectProactiveRepairIntent(text)).toBe('cancel');
  });

  // 【補足】誤検出しないことの確認。ユーザー側の依頼文（「見張って」「教えて」）、
  // 否定を含む返答（「できない」「しない」「止められなかった」）、提案だけの文は修復対象にしない。
  // これらで修復が走ると、モデルが勝手にタスクを作る/消すという副作用が起きるため重要。
  it.each([
    '帮我盯着锅，冒烟了告诉我。',
    '有变化告诉我。',
    '别让我走神。',
    '提醒我五分钟后喝水。',
    '我不会持续监测这个画面。',
    '奴才建议您设置一个咳嗽提醒。',
    '奴才不会在后台监听或提醒您。',
    '我会尝试，但无法在回复结束后继续提醒。',
    '抱歉，这次没能停止画面解说。',
  ])(
    'does not infer a repair from requests or negative replies: %s',
    (text) => {
      expect(detectProactiveRepairIntent(text)).toBeUndefined();
    },
  );
});
