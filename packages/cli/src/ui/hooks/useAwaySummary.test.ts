/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import * as core from '@qwen-code/qwen-code-core';
import { useAwaySummary } from './useAwaySummary.js';
import type { HistoryItem } from '../types.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';

// 【補足】このファイルの役割: useAwaySummary（useAwaySummary.ts）の単体テスト。
// このフックは AppContainer.tsx などから呼ばれ、ユーザーが端末から一定時間離れて（フォーカスを失って）
// 戻ってきたときに、LLM で「ここまでの作業の要約（recap）」を自動生成して履歴に表示する。
// 検証すること:
// 1. Mods（ユーザー拡張）の起動完了を待ってから生成し、失敗/中断/応答中なら生成しない
// 2. 自動生成した要約を chatRecordingService に `/recap` として記録し、/resume 後も残るようにする
// 3. 実際にモデルへ送られていないユーザー入力（steer）は発火条件のカウントに含めない
// 4. 前回の要約以降に新しいユーザーターンが少なければ生成しない（重複抑止）
// LLM 呼び出し（generateSessionRecap）はモックし、時間経過は偽タイマーで進める。

// 【補足】コアパッケージを丸ごと差し替えると他の関数が使えなくなるため、importActual で本物を読み込み、
// generateSessionRecap だけモック関数で上書きする（部分モック）。

vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core')
  >('@qwen-code/qwen-code-core');
  return {
    ...actual,
    generateSessionRecap: vi.fn(),
  };
});

const generateSessionRecapMock = vi.mocked(core.generateSessionRecap);

// 【補足】フックが使う getChatRecordingService().recordSlashCommand だけを持つ Config モックを作る。
// 引数でモック関数を受け取り、記録内容をテスト側で検証できるようにしている。
function makeConfig(recordSlashCommand = vi.fn()) {
  return {
    getChatRecordingService: vi.fn().mockReturnValue({
      recordSlashCommand,
    }),
  } as unknown as core.Config;
}

function userMsg(text: string): HistoryItem {
  return { id: Math.random(), type: 'user', text };
}

// 【補足】steer（ツール実行中に打ち込まれ、まだモデルに送られていない割り込み入力）を表す履歴項目。
// sentToModel: false が付いており、要約の発火条件では実ユーザーターンとして数えない。
function steerMsg(text: string): HistoryItem {
  return { id: Math.random(), type: 'user', text, sentToModel: false };
}

// 【補足】発火に必要な最小ユーザーターン数（MIN_USER_MESSAGES_TO_FIRE = 3）をちょうど満たす履歴。
const THREE_USER_HISTORY: HistoryItem[] = [
  userMsg('one'),
  userMsg('two'),
  userMsg('three'),
];

beforeEach(() => {
  vi.useFakeTimers();
  generateSessionRecapMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useAwaySummary', () => {
  // 【補足】Mods の起動（ready Promise）の結末ごとに生成するかを検証するパラメータ化テスト。
  // - failed: Mods 起動失敗 → 生成しない
  // - ready: 起動成功 → 1 回生成して履歴に追加
  // - aborted: 起動待ちの間にアンマウント → 生成しない
  // - busy: 起動待ちの間にモデルが応答中（isIdle=false）になった → 生成しない
  // 手順: フォーカス外で 7 秒経過（閾値 0.1 分 = 6 秒を超える）→ フォーカス復帰 → この時点では
  // ready が未解決なので生成されない → 各状態を作ってから ready を解決/拒否 → 結果を確認。
  // `void ready.catch(() => {})` は reject 時の「未処理の Promise 拒否」警告を抑えるため。
  it.each(['failed', 'ready', 'aborted', 'busy'])(
    'respects Mod startup before generating an away recap: %s',
    async (state) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const ready = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      void ready.catch(() => {});
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({ ready } as interactiveMods.InteractiveModSession);
      const config = makeConfig();
      const addItem = vi.fn();
      generateSessionRecapMock.mockResolvedValue('recap text');
      const { rerender, unmount } = renderHook(
        ({ isFocused, isIdle }) =>
          useAwaySummary({
            enabled: true,
            config,
            isFocused,
            isIdle,
            addItem,
            history: THREE_USER_HISTORY,
            awayThresholdMinutes: 0.1,
          }),
        { initialProps: { isFocused: false, isIdle: true } },
      );
      try {
        vi.advanceTimersByTime(7000);
        rerender({ isFocused: true, isIdle: true });
        await Promise.resolve();
        expect(generateSessionRecapMock).not.toHaveBeenCalled();
        if (state === 'aborted') unmount();
        if (state === 'busy') rerender({ isFocused: true, isIdle: false });
        if (state === 'failed') reject(new Error('Mod startup failed'));
        else resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(generateSessionRecapMock).toHaveBeenCalledTimes(
          state === 'ready' ? 1 : 0,
        );
        expect(addItem).toHaveBeenCalledTimes(state === 'ready' ? 1 : 0);
      } finally {
        resolve();
        unmount();
        owner.mockRestore();
      }
    },
  );

  // 【補足】自動生成された要約が画面（addItem）に出るだけでなく、セッション記録にも
  // 「/recap コマンドの結果」として保存されることを確認する。保存されないと /resume で
  // セッションを再開したときに要約が消えてしまう。
  it('records the auto-fired recap to chatRecordingService so it survives /resume', async () => {
    const recordSlashCommand = vi.fn();
    const config = makeConfig(recordSlashCommand);
    const addItem = vi.fn();
    generateSessionRecapMock.mockResolvedValue('recap text');

    // Mount blurred to set the away-start timestamp.
    // フォーカスが外れた状態でマウントし、離席開始時刻を記録させる。
    const { rerender } = renderHook(
      ({ isFocused }: { isFocused: boolean }) =>
        useAwaySummary({
          enabled: true,
          config,
          isFocused,
          isIdle: true,
          addItem,
          history: THREE_USER_HISTORY,
          awayThresholdMinutes: 0.1, // 6 s （6 秒）
        }),
      { initialProps: { isFocused: false } },
    );

    // Advance past the threshold while still blurred.
    // フォーカスが外れたまま閾値を超える時間を進める。
    vi.advanceTimersByTime(7000);

    // Focus comes back — should kick off the LLM call.
    // フォーカスが戻る — ここで LLM 呼び出しが始まるはず。
    rerender({ isFocused: true });

    // Drain the resolved promise + microtasks.
    // 解決済み Promise とマイクロタスクを流し切る。
    // 【補足】vi.waitFor は条件が満たされるまで繰り返し確認する（非同期の完了待ち）。
    await vi.waitFor(() => {
      expect(addItem).toHaveBeenCalledTimes(1);
    });

    expect(addItem).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'away_recap', text: 'recap text' }),
      expect.any(Number),
    );
    expect(recordSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'result',
        rawCommand: '/recap',
        outputHistoryItems: [
          expect.objectContaining({ type: 'away_recap', text: 'recap text' }),
        ],
      }),
    );
  });

  // 【補足】steer をカウントしてしまうと、ほとんど会話していないセッションでも要約（LLM 呼び出し）が
  // 走ってしまう。2 回の `await Promise.resolve()` は、もし生成が始まるならその非同期処理が
  // 進む余地を与えたうえで「呼ばれていない」ことを確認するため。
  it('excludes sentToModel-false steer items from user message counts', async () => {
    const recordSlashCommand = vi.fn();
    const config = makeConfig(recordSlashCommand);
    const addItem = vi.fn();
    generateSessionRecapMock.mockResolvedValue('should not appear');

    // 2 real user messages + 1 steer → only 2 real turns, below the
    // MIN_USER_MESSAGES_TO_FIRE threshold of 3.
    //
    // 日本語
    // 実ユーザーメッセージ 2 件 + steer 1 件 → 実ターンは 2 件だけで、
    // MIN_USER_MESSAGES_TO_FIRE の閾値 3 に届かない。
    const historyWithSteer: HistoryItem[] = [
      userMsg('one'),
      userMsg('two'),
      steerMsg('steer during tool run'),
    ];

    const { rerender } = renderHook(
      ({ isFocused }: { isFocused: boolean }) =>
        useAwaySummary({
          enabled: true,
          config,
          isFocused,
          isIdle: true,
          addItem,
          history: historyWithSteer,
          awayThresholdMinutes: 0.1,
        }),
      { initialProps: { isFocused: false } },
    );

    vi.advanceTimersByTime(7000);
    rerender({ isFocused: true });

    await Promise.resolve();
    await Promise.resolve();

    expect(generateSessionRecapMock).not.toHaveBeenCalled();
    expect(addItem).not.toHaveBeenCalled();
  });

  // 【補足】履歴に前回の要約（away_recap）があり、その後のユーザーターンが 1 件だけ
  // （MIN_USER_MESSAGES_SINCE_LAST_RECAP = 2 未満）なら、要約を生成も記録もしないことを確認する。
  // 何も作業していないのに離席のたびに同じ要約が出るのを防ぐ。
  it('skips the recap when shouldFireRecap returns false (no new user turns since last recap)', async () => {
    const recordSlashCommand = vi.fn();
    const config = makeConfig(recordSlashCommand);
    const addItem = vi.fn();
    generateSessionRecapMock.mockResolvedValue('should not appear');

    const historyWithRecentRecap: HistoryItem[] = [
      ...THREE_USER_HISTORY,
      { id: 999, type: 'away_recap', text: 'previous recap' },
      // Fewer than 2 user messages since the recap → gated.
      // 前回の要約以降のユーザーメッセージが 2 件未満 → 発火を抑止。
      userMsg('only one new turn'),
    ];

    const { rerender } = renderHook(
      ({ isFocused }: { isFocused: boolean }) =>
        useAwaySummary({
          enabled: true,
          config,
          isFocused,
          isIdle: true,
          addItem,
          history: historyWithRecentRecap,
          awayThresholdMinutes: 0.1,
        }),
      { initialProps: { isFocused: false } },
    );

    vi.advanceTimersByTime(7000);
    rerender({ isFocused: true });

    // Give any pending microtasks a chance to flush — they shouldn't.
    // 保留中のマイクロタスクが流れる機会を与える — ただし何も起きないはず。
    await Promise.resolve();
    await Promise.resolve();

    expect(generateSessionRecapMock).not.toHaveBeenCalled();
    expect(addItem).not.toHaveBeenCalled();
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });
});
