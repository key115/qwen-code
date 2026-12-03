/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoreEvent,
  coreEvents,
  initializeI18nService,
  type CompressionProgressPayload,
} from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import { useCompressionProgress } from './useCompressionProgress.js';

// 【補足】このファイルの役割: ./useCompressionProgress.ts の単体テスト。
// 会話が長くなりコンテキストウィンドウを圧迫すると、core 側が会話履歴を LLM に要約させて圧縮（compaction）する。
// その進捗は core の coreEvents（Node の EventEmitter に近いイベントバス）に CoreEvent.CompressionProgress として
// 流れ、useCompressionProgress がそれを TUI 用の「段階・パーセント・色調（tone）」に変換する。
// 呼び出し元は ui/AppContainer.tsx（useCompressionProgress(config.getSessionId())）。
// 主な仕様（実装側の定数）:
//   - 表示遅延 200ms（SHOW_DELAY_MS）: 短時間で終わる圧縮でパネルがチラつかないようにする
//   - 段階ごとの目安: starting=2%, summarizing=8%から漸近的に増加（上限 75% 未満）, post_processing=90%, done=100%
//   - done 後は 1000ms かけて 100% へ補間し、さらに 400ms 表示して消す
//   - failed は遅延なしで即表示し、1500ms で消す（cancelled はユーザー中断なので即消す）
// vi.useFakeTimers() で setTimeout/setInterval/Date.now を偽物にし、時間経過を手動で進めて検証する。

const SESSION_ID = 'session-main';

// 【補足】進捗イベントを 1 件発行するヘルパー。既定はメインスレッド（target: 'main'）・同一セッションの
// 自動圧縮（trigger: 'auto'）の starting 段階で、overrides で任意の項目だけ上書きする。
// Partial<T> は「T の全プロパティを省略可能にした型」（TypeScript のユーティリティ型）。
function emitProgress(
  overrides: Partial<CompressionProgressPayload> = {},
): void {
  coreEvents.emit(CoreEvent.CompressionProgress, {
    stage: 'starting',
    trigger: 'auto',
    sessionId: SESSION_ID,
    sessionScopeId: SESSION_ID,
    target: 'main',
    ...overrides,
  });
}

describe('useCompressionProgress', () => {
  beforeEach(() => {
    initializeI18nService();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】一連の流れを通しで検証する代表テスト:
  //   1. starting 直後〜199ms は null（まだ表示しない）、200ms ちょうどで 2% が表示される
  //   2. summarizing で 8% になり、時間経過で 8% 超・75% 未満へ増える
  //   3. post_processing では一度に 90% へ飛ばず、700ms かけて 90% に到達する
  //   4. done では 90% から始まり、1000ms で 100%、さらに 400ms 後に非表示（null）になる
  it('delays visibility and advances by compression phase', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => emitProgress());
    expect(result.current).toBeNull();

    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(result.current).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toMatchObject({
      stage: 'starting',
      percent: 2,
    });

    act(() => emitProgress({ stage: 'summarizing' }));
    expect(result.current).toMatchObject({
      stage: 'summarizing',
      percent: 8,
    });

    // The summarizing curve only pushes a re-render once the displayed integer
    // percent advances, so give it enough time to cross the first step.
    // 要約の進捗は、表示する整数の百分率が上がったときだけ再描画します。
    // 最初の段階を超えるまで十分に時間を進めます。
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(result.current?.percent).toBeGreaterThan(8);
    expect(result.current?.percent).toBeLessThan(75);

    act(() => emitProgress({ stage: 'post_processing' }));
    expect(result.current?.stage).toBe('post_processing');
    expect(result.current?.percent).toBeLessThan(90);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(result.current?.percent).toBe(90);

    act(() => emitProgress({ stage: 'done' }));
    expect(result.current?.stage).toBe('done');
    expect(result.current?.percent).toBe(90);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(result.current?.percent).toBe(100);

    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(result.current?.stage).toBe('done');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBeNull();

    unmount();
  });

  // 【補足】summarizing 段階は LLM から途中の進捗率が得られないため、指数関数で漸近する曲線
  // （8 + 67 × (1 - e^(-t/35))）で見かけの進捗を作る。10s→約24.6%、30s→約46%、60s→約62%、120s→約72% と
  // 減速しながら増え、長時間でも 75% を超えない（次の段階の手前で張り付く）ことを確認する。
  it('slows summarizing progress instead of racing to a hard ceiling', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => emitProgress({ stage: 'summarizing' }));
    act(() => {
      vi.advanceTimersByTime(200);
    });

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(result.current?.percent).toBeGreaterThan(24);
    expect(result.current?.percent).toBeLessThan(25);

    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(result.current?.percent).toBeGreaterThan(46);
    expect(result.current?.percent).toBeLessThan(47);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(result.current?.percent).toBeGreaterThan(62);
    expect(result.current?.percent).toBeLessThan(63);

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current?.percent).toBeGreaterThan(72);
    expect(result.current?.percent).toBeLessThan(73);
    expect(result.current?.percent).toBeLessThan(75);

    unmount();
  });

  // 【補足】200ms 以内に done まで終わる速い圧縮では、一度もパネルを表示しないことを確認する。
  // 完了は履歴側の行で別途表示されるため、一瞬だけ 100% が光る（flash）のを避ける。
  it('does not flash a panel for fast compactions', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => emitProgress());
    act(() => {
      vi.advanceTimersByTime(100);
    });
    act(() => emitProgress({ stage: 'done' }));
    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(result.current).toBeNull();
    unmount();
  });

  // 【補足】失敗は履歴に残らない場合があるので、表示遅延中であっても即座に warning 表示し、
  // 1500ms（FAILURE_HOLD_MS）経ったら消えることを境界（1499ms / 1500ms）で確認する。
  it('surfaces a fast failure and then clears it', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => emitProgress());
    act(() => emitProgress({ stage: 'failed' }));

    expect(result.current).toMatchObject({
      stage: 'failed',
      percent: 100,
      tone: 'warning',
    });

    act(() => {
      vi.advanceTimersByTime(1_499);
    });
    expect(result.current?.stage).toBe('failed');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBeNull();

    unmount();
  });

  // 【補足】failureReason が 'cancelled'（ユーザーが Esc などで中断）なら失敗扱いせず、表示中の進捗を即消す。
  // 時間を進めても再表示されないことまで確認している。
  it('clears visible progress immediately when compaction is cancelled', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => emitProgress({ stage: 'summarizing' }));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current?.stage).toBe('summarizing');

    act(() =>
      emitProgress({ stage: 'failed', failureReason: 'cancelled' }),
    );
    expect(result.current).toBeNull();

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(result.current).toBeNull();

    unmount();
  });

  // 【補足】LLM プロバイダーへの要約リクエストが失敗し、翻訳表に無いエラーコードが来た場合は、
  // プロバイダーが返したメッセージ（errorFallbackMessage）をそのままラベルに出すことを確認する。
  it('surfaces dynamic provider text for a model request failure', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() =>
      emitProgress({
        stage: 'failed',
        failureReason: 'provider_error',
        providerSource: 'qoder',
        displayErrorCode: 'missing.compact.error.code',
        errorFallbackMessage: 'This conversation contains sensitive content.',
      }),
    );

    expect(result.current).toMatchObject({
      stage: 'failed',
      label: 'This conversation contains sensitive content.',
      tone: 'warning',
    });

    unmount();
  });

  // 【補足】認証エラー（HTTP 403 / エラーコード 122）のときは、ラベルに「provider permissions」を含む
  // 権限確認のヒントが出ることを確認する（原因がユーザーの契約・権限側にあると伝えるため）。
  it('shows a permission hint for a third-party HTTP 403/code 122', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() =>
      emitProgress({
        stage: 'failed',
        failureReason: 'auth_error',
        providerSource: 'qwen-subscription',
        providerStatus: 403,
        displayErrorCode: '122',
      }),
    );

    expect(result.current?.label).toContain('provider permissions');
    unmount();
  });

  // 【補足】/compress などの手動圧縮（trigger: 'manual'）でも自動圧縮と同じく進捗が表示されることを確認する。
  it('shows manual main-thread progress', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => emitProgress({ trigger: 'manual' }));
    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(result.current).toMatchObject({
      stage: 'starting',
      percent: 2,
    });
    unmount();
  });

  // 【補足】サブエージェント（target: 'subagent'）や別セッション（sessionScopeId 不一致）の圧縮イベントは
  // メイン画面に出さないことを確認する。coreEvents はプロセス全体で共有されるため、このフィルタが無いと
  // 無関係な圧縮の進捗が表示されてしまう。
  it('ignores subagent and other-session progress', async () => {
    const { result, unmount } = await renderHook(() =>
      useCompressionProgress(SESSION_ID),
    );

    act(() => {
      emitProgress({ target: 'subagent', agentId: 'agent-1' });
      emitProgress({ sessionScopeId: 'session-other' });
      vi.advanceTimersByTime(1_000);
    });

    expect(result.current).toBeNull();
    unmount();
  });
});
