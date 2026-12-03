/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStatsService, ToolCallDecision } from './session-stats.js';
import {
  createAssistantMessage,
  createToolResultMessage,
} from '../protocol/transcript/conversions.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: session-stats.ts の SessionStatsService（対話セッション中の
// モデル呼び出し回数・トークン数・ツール呼び出し・変更行数・クレジットを集計し、
// 'update' イベントで UI に通知するクラス）の単体テスト。
// 本番ではモジュール末尾のシングルトン sessionStatsService が CLI の統計表示（/stats 等）や
// コンテキスト残量の判定に使われる。テスト名は中国語のため、各 it の上に日本語で意味を書く。
//
// describe 名の意味: 「ローカルセッション統計」。各テストで新しいインスタンスを作り、状態を共有しない。
describe('本地会话统计', () => {
  let service: SessionStatsService;
  beforeEach(() => {
    service = new SessionStatsService();
  });

  // 【補足】テスト名の意味: 「成功・失敗・中断のリクエストを累計する。中断はトークンもエラーも加算しない」。
  // - 3 件とも totalRequests と所要時間（10+20+30=60ms）には数える。
  // - error は totalErrors に数えるがトークンは無し。abort（中断）は usage があってもトークンを加算しない。
  // - input = prompt(100) - cached(30) = 70。キャッシュから読んだ分を除いた「新規入力」トークン数。
  // - total = 入力 100 + 出力 20 + 思考 5 = 125（キャッシュ分は prompt に含まれるので二重に足さない）。
  it('累计成功、失败和取消请求，取消不累计 token 或错误', () => {
    service.recordModelRequest({
      model: 'main',
      status: 'success',
      durationMs: 10,
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 30,
        thinkingTokens: 5,
      },
    });
    service.recordModelRequest({
      model: 'main',
      status: 'error',
      durationMs: 20,
    });
    service.recordModelRequest({
      model: 'main',
      status: 'abort',
      durationMs: 30,
      usage: { inputTokens: 999 },
    });
    expect(service.getStats().models['main']).toMatchObject({
      api: { totalRequests: 3, totalErrors: 1, totalLatencyMs: 60 },
      tokens: {
        input: 70,
        prompt: 100,
        candidates: 20,
        cached: 30,
        thoughts: 5,
        total: 125,
      },
    });
  });

  // 【補足】テスト名の意味: 「ツールの判定（承認/拒否/修正/自動承認）、所要時間、ファイル行数を保持する」。
  // it.each で ToolCallDecision の全値について同じ検証を繰り返す（%s に値が入る）。
  // decision を指定しない失敗呼び出しは、判定の集計に影響しないことも確認している。
  it.each(Object.values(ToolCallDecision))(
    '保留工具判定、耗时和文件行数：%s',
    (decision) => {
      service.recordToolCall({
        name: 'Read',
        success: true,
        durationMs: 42,
        decision,
        linesAdded: 3,
        linesRemoved: 1,
      });
      service.recordToolCall({ name: 'Read', success: false, durationMs: 8 });
      expect(service.getStats().tools).toMatchObject({
        totalCalls: 2,
        totalSuccess: 1,
        totalFail: 1,
        totalDurationMs: 50,
        totalDecisions: { [decision]: 1 },
        byName: {
          Read: {
            count: 2,
            success: 1,
            fail: 1,
            durationMs: 50,
            decisions: { [decision]: 1 },
          },
        },
      });
      expect(service.getStats().files).toEqual({
        totalLinesAdded: 3,
        totalLinesRemoved: 1,
      });
    },
  );

  // 【補足】テスト名の意味: 「オブザーバー（リスナー）の例外が、統計や他のオブザーバーに影響しない」。
  // 1 つ目のリスナーが例外を投げても、2 つ目のリスナーは呼ばれ、値も更新される。
  // UI 側の不具合で集計処理まで止まらないようにするための確認。ログ出力は spy で黙らせている。
  it('观察器异常不影响统计或其他观察器', () => {
    const log = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    try {
      service.on('update', () => {
        throw new Error('observer');
      });
      const update = vi.fn();
      service.on('update', update);
      expect(() => service.setLastPromptTokenCount(100)).not.toThrow();
      expect(update).toHaveBeenCalledOnce();
      expect(service.getLastPromptTokenCount()).toBe(100);
    } finally {
      log.mockRestore();
    }
  });

  // 【補足】テスト名の意味: 「圧縮（/compact）後に現在のコンテキストトークン数を 0 にしても、累計指標には影響しない」。
  // setLastPromptTokenCount(0) は表示用の「現在のコンテキスト量」だけを変え、
  // 累計統計は変わらず、update イベントがちょうど 1 回通知されることを確認する。
  // structuredClone で変更前の統計のディープコピーを取って比較している。
  it('压缩后清零上下文 token，不影响累计指标', () => {
    service.recordModelRequest({
      model: 'main',
      status: 'success',
      durationMs: 1,
      usage: { inputTokens: 100 },
    });
    const previous = structuredClone(service.getStats());
    const update = vi.fn();
    service.on('update', update);
    service.setLastPromptTokenCount(0);
    expect(service.getLastPromptTokenCount()).toBe(0);
    expect(service.getStats()).toEqual(previous);
    expect(update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ stats: previous, lastPromptTokenCount: 0 }),
    );
  });

  // 【補足】テスト名の意味: 「履歴から復元するときは最後のターンの値を現在のコンテキスト量とし、
  // 繰り返し復元してもツール呼び出し回数が累積しない」。
  // hydrateFromMessages() は /resume 時に会話ログ（transcript）から統計を再構築する。
  // - 現在のコンテキスト量は合計（130）ではなく最後のアシスタント応答の入力トークン（30）。
  //   合計を使うと実際より大きく見え、上限到達と誤判定してしまう。
  // - 同じメッセージで 2 回呼んでも、毎回 clear してから再構築するので値が倍にならない。
  it('恢复历史使用最后一轮上下文，重复恢复不累计工具次数', () => {
    const first = createAssistantMessage({
      messageId: 'first',
      model: 'main',
      blocks: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: {} }],
    });
    first.message.usage = {
      ...cloneUsage(),
      input_tokens: 100,
      output_tokens: 5,
      cache_read_input_tokens: 20,
    };
    const tool = createToolResultMessage(
      [
        {
          type: 'tool_result',
          tool_use_id: 'read-1',
          content: 'ok',
          is_error: false,
        },
      ],
      first.uuid,
    );
    const last = createAssistantMessage({
      messageId: 'last',
      model: 'main',
      blocks: [{ type: 'text', text: 'done' }],
    });
    last.message.usage = {
      ...cloneUsage(),
      input_tokens: 30,
      output_tokens: 10,
    };
    for (let index = 0; index < 2; index++) {
      service.hydrateFromMessages('session', [first, tool, last]);
      expect(service.getLastPromptTokenCount()).toBe(30);
      expect(service.getStats().models['main'].tokens.prompt).toBe(130);
      expect(service.getStats().tools).toMatchObject({
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
      });
    }
  });

  // 【補足】テスト名の意味: 「クレジット（費用）スナップショットは参照を共有しない。
  // 同じセッションの復元では費用を保持し、別セッションへの切り替えでは 0 に戻す」。
  // - 渡したオブジェクトや取得したオブジェクトを書き換えても内部値（1.25）は変わらない（防御的コピー）。
  // - clear('session')（同じセッション ID）では費用を保持し、clear('other') ではリセットされる。
  it('费用快照不共享引用，同会话恢复保留费用，切换会话清零', () => {
    const snapshot = {
      observed: true,
      totalCredits: 1.25,
      byModel: { main: { credits: 1.25 } },
    };
    service.setSessionCreditsSnapshot('session', snapshot);
    snapshot.byModel.main.credits = 99;
    service.getSessionCreditsSnapshot().byModel['main'].credits = 88;
    service.clear('session');
    expect(service.getSessionCreditsSnapshot().byModel['main'].credits).toBe(1.25);
    service.clear('other');
    expect(service.getSessionCreditsSessionId()).toBe('other');
    expect(service.getSessionCreditsSnapshot()).toEqual({
      observed: false,
      totalCredits: 0,
      byModel: {},
    });
  });
});
