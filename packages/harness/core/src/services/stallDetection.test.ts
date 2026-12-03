/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: stallDetection.ts の単体テスト。
// バックグラウンドで実行中のシェルコマンドが「対話入力待ち（例: Continue? (y/n)）」で止まっていないかを監視する仕組みを検証する。
// startStallWatchdog() は shellExecutionService.ts からバックグラウンドタスク開始時に呼ばれ、
// 一定間隔で出力ファイルのサイズを確認 → 一定時間増えなければ末尾を読み → 入力待ちらしければ
// 所有エージェントへ task-notification をメッセージキュー（messageQueueManager）に積む。
// これが無いと、モデルは入力待ちで固まったコマンドに気付けず、いつまでも完了を待ち続けてしまう。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  looksLikePrompt,
  startStallWatchdog,
  STALL_CHECK_INTERVAL_MS,
  STALL_THRESHOLD_MS,
  STALL_TAIL_BYTES,
} from './stallDetection.js';
import {
  _resetQueueForTest,
  getCommandQueueSnapshot,
} from './messageQueueManager.js';

// ---------------------------------------------------------------------------
// Mock fs/promises.stat and tailFile
// ---------------------------------------------------------------------------
// fs/promises の stat と tailFile をモックする
// 【補足】stat はファイルサイズ（出力が増えているか）、tailFile はファイル末尾の内容（プロンプトらしいか）の取得に使われる。

const mockStat = vi.fn<(path: string) => Promise<{ size: number }>>();
const mockTailFile =
  vi.fn<
    (
      path: string,
      maxBytes: number,
    ) => Promise<{ content: string; bytesRead: number; bytesTotal: number }>
  >();

vi.mock('node:fs/promises', () => ({
  stat: (...args: [string]) => mockStat(...args),
}));

vi.mock('../utils/fsOperations.js', () => ({
  tailFile: (...args: [string, number]) => mockTailFile(...args),
}));

/**
 * Helper: advance fake timers by `ms` and flush all pending microtasks.
 * Uses advanceTimersByTimeAsync to avoid the infinite-loop problem that
 * runAllTimersAsync has with setInterval.
 *
 * 日本語
 * ヘルパー: 偽タイマー（fake timers）を `ms` ミリ秒進め、保留中のマイクロタスク（Promise の続き）をすべて流す。
 * runAllTimersAsync は setInterval があると無限ループになる問題があるため、advanceTimersByTimeAsync を使う。
 * 【補足】ウォッチドッグは setInterval で周期実行し、各回で await stat() する非同期処理なので、
 * 時間を進めるだけでなく Promise の解決まで待つ Async 版が必要。
 */
async function tick(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('stallDetection', () => {
  // 【補足】各テストで偽タイマーを有効化し（実時間 45 秒を待たずに済む）、共有のメッセージキューとモックを初期化する。
  beforeEach(() => {
    vi.useFakeTimers();
    _resetQueueForTest();
    mockStat.mockReset();
    mockTailFile.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // =========================================================================
  // looksLikePrompt
  // =========================================================================
  // 【補足】出力末尾が対話入力のプロンプトに見えるかを判定する関数のテスト。

  describe('looksLikePrompt', () => {
    // 【補足】(y/n)・[y/n]・(yes/no)・「Do you want to…?」・「Press Enter」・「Continue?」などの典型的な形を検出できること。
    it('detects (y/n) prompts', () => {
      expect(looksLikePrompt('Install packages? (y/n)')).toBe(true);
      expect(looksLikePrompt('Continue? (Y/N)')).toBe(true);
    });

    it('detects [y/n] prompts', () => {
      expect(looksLikePrompt('Proceed? [y/n]')).toBe(true);
      expect(looksLikePrompt('Replace file? [Y/N]')).toBe(true);
    });

    it('detects (yes/no) prompts', () => {
      expect(looksLikePrompt('Are you sure? (yes/no)')).toBe(true);
    });

    it('detects directed question prompts', () => {
      expect(looksLikePrompt('Do you want to continue?')).toBe(true);
      expect(looksLikePrompt('Would you like to overwrite the file?')).toBe(
        true,
      );
      expect(looksLikePrompt('Are you sure you want to delete?')).toBe(true);
    });

    it('detects "Press Enter" prompts', () => {
      expect(looksLikePrompt('Press Enter to continue')).toBe(true);
      expect(looksLikePrompt('Press any key to continue')).toBe(true);
    });

    it('detects Continue? and Overwrite? prompts', () => {
      expect(looksLikePrompt('Continue?')).toBe(true);
      expect(looksLikePrompt('Overwrite?')).toBe(true);
    });

    // 【補足】通常のビルドログや空文字は誤検出しないこと。
    it('returns false for normal output', () => {
      expect(looksLikePrompt('Compiling main.ts...')).toBe(false);
      expect(looksLikePrompt('Build succeeded')).toBe(false);
      expect(looksLikePrompt('')).toBe(false);
    });

    // 【補足】判定対象は最後の空でない行だけ。途中に Continue? があっても、その後に出力が続いていれば入力待ちではない。
    it('only checks the last non-empty line', () => {
      expect(looksLikePrompt('Continue?\nBuild completed')).toBe(false);
      expect(looksLikePrompt('Building...\nContinue?')).toBe(true);
    });

    // 【補足】末尾の空白行は無視して判定する。
    it('trims trailing whitespace before checking', () => {
      expect(looksLikePrompt('Continue?\n   \n  ')).toBe(true);
    });
  });

  // =========================================================================
  // Constants
  // =========================================================================
  // 定数
  // 【補足】確認間隔 5 秒、停止とみなすしきい値 45 秒、末尾読み取り 1024 バイト。意図せず変更されないよう値を固定で確認する。

  describe('constants', () => {
    it('exports expected constant values', () => {
      expect(STALL_CHECK_INTERVAL_MS).toBe(5_000);
      expect(STALL_THRESHOLD_MS).toBe(45_000);
      expect(STALL_TAIL_BYTES).toBe(1024);
    });
  });

  // =========================================================================
  // startStallWatchdog
  // =========================================================================
  // 【補足】監視本体のテスト。戻り値は監視を止める cancel 関数（タスク完了時などに呼ばれる）。

  describe('startStallWatchdog', () => {
    const OUTPUT_PATH = '/tmp/tasks/task-123.output';

    it('returns a cancel function', () => {
      mockStat.mockResolvedValue({ size: 0 });
      const cancel = startStallWatchdog({
        taskId: 123,
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });
      expect(typeof cancel).toBe('function');
      cancel();
    });

    // 【補足】stat のたびにサイズが増える＝出力が進んでいる間は通知しない。
    it('does not enqueue if output keeps growing', async () => {
      let size = 100;
      mockStat.mockImplementation(async () => ({ size: size++ }));

      const cancel = startStallWatchdog({
        taskId: 123,
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });

      // Advance 20 intervals — file keeps growing
      // 20 回分の間隔だけ時間を進める（その間ファイルは成長し続ける）
      for (let i = 0; i < 20; i++) {
        await tick(STALL_CHECK_INTERVAL_MS);
      }

      expect(getCommandQueueSnapshot().length).toBe(0);
      cancel();
    });

    // 【補足】出力が止まっていても、末尾がプロンプトに見えなければ（長いコンパイル中など）通知しない。
    it('does not enqueue if stalled but no prompt detected', async () => {
      mockStat.mockResolvedValue({ size: 100 });
      mockTailFile.mockResolvedValue({
        content: 'Compiling main.ts...',
        bytesRead: 20,
        bytesTotal: 100,
      });

      const cancel = startStallWatchdog({
        taskId: 123,
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });

      // Advance well past the stall threshold
      // 停止しきい値を十分に超えるまで時間を進める
      await tick(STALL_THRESHOLD_MS + STALL_CHECK_INTERVAL_MS * 3);

      expect(getCommandQueueSnapshot().length).toBe(0);
      cancel();
    });

    // 【補足】出力停止＋プロンプト検出で task-notification が優先度 'next' で 1 件キューに積まれ、
    // タスク ID・入力待ちの説明・最後の出力を含むことを確認する。完了通知ではないので <status> タグは含まない。
    it('enqueues notification when stalled with prompt detected', async () => {
      mockStat.mockResolvedValue({ size: 100 });
      mockTailFile.mockResolvedValue({
        content: 'Do you want to continue?',
        bytesRead: 24,
        bytesTotal: 100,
      });

      const cancel = startStallWatchdog({
        taskId: '123',
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });

      // Advance past the stall threshold + one more interval to trigger tail check
      // しきい値を超え、さらに 1 間隔進めて末尾チェックを発動させる
      await tick(STALL_THRESHOLD_MS + STALL_CHECK_INTERVAL_MS * 2);

      const queue = getCommandQueueSnapshot();
      expect(queue.length).toBe(1);
      expect(queue[0]?.commandMode).toBe('task-notification');
      expect(queue[0]?.priority).toBe('next');
      expect(queue[0]?.prompt).toContain('<task-notification>');
      expect(queue[0]?.prompt).toContain('<task-id>123</task-id>');
      expect(queue[0]?.prompt).toContain(
        'appears to be waiting for interactive input',
      );
      // Should NOT contain <status> tag
      // <status> タグは含まないこと
      expect(queue[0]?.prompt).not.toContain('<status>');
      // Should contain the last output
      // 最後の出力を含むこと
      expect(queue[0]?.prompt).toContain('Do you want to continue?');

      cancel();
    });

    // 【補足】通知は 1 回限り。通知後は自分で監視を止め、同じ入力待ちを何度も通知してモデルを煩わせない。
    it('is a one-shot notification (does not re-enqueue)', async () => {
      mockStat.mockResolvedValue({ size: 100 });
      mockTailFile.mockResolvedValue({
        content: 'Continue?',
        bytesRead: 9,
        bytesTotal: 100,
      });

      const cancel = startStallWatchdog({
        taskId: '123',
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });

      // Advance past threshold — should fire once
      // しきい値を超えるまで進める — 1 回だけ発火するはず
      await tick(STALL_THRESHOLD_MS + STALL_CHECK_INTERVAL_MS * 2);
      expect(getCommandQueueSnapshot().length).toBe(1);

      // Advance further — should NOT fire again (cancelled itself)
      // さらに進めても再発火しない（自分自身を停止済み）
      await tick(STALL_THRESHOLD_MS * 2);
      expect(getCommandQueueSnapshot().length).toBe(1);

      cancel();
    });

    // 【補足】しきい値に達する前に cancel() すれば、その後どれだけ時間が経っても通知しない。
    it('cancel stops the watchdog before it fires', async () => {
      mockStat.mockResolvedValue({ size: 100 });
      mockTailFile.mockResolvedValue({
        content: 'Continue?',
        bytesRead: 9,
        bytesTotal: 100,
      });

      const cancel = startStallWatchdog({
        taskId: '123',
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });

      // Advance a bit but NOT past the threshold
      // 少しだけ進める（しきい値は超えない）
      await tick(STALL_CHECK_INTERVAL_MS * 2);

      // Cancel while still within threshold
      // しきい値内のうちに停止する
      cancel();

      // Now advance past threshold — should NOT fire
      // ここでしきい値を超えて進めても — 発火しないはず
      await tick(STALL_THRESHOLD_MS + STALL_CHECK_INTERVAL_MS * 2);

      expect(getCommandQueueSnapshot().length).toBe(0);
    });

    // 【補足】toolUseId が指定されていれば通知に含める（どのツール呼び出しのタスクかをモデルが特定できるように）。
    it('includes toolUseId when provided', async () => {
      mockStat.mockResolvedValue({ size: 100 });
      mockTailFile.mockResolvedValue({
        content: 'Overwrite?',
        bytesRead: 10,
        bytesTotal: 100,
      });

      const cancel = startStallWatchdog({
        taskId: '123',
        outputPath: OUTPUT_PATH,
        description: 'npm test',
        toolUseId: 'tool-abc',
      });

      await tick(STALL_THRESHOLD_MS + STALL_CHECK_INTERVAL_MS * 2);

      const queue = getCommandQueueSnapshot();
      expect(queue.length).toBe(1);
      expect(queue[0]?.prompt).toContain('<tool-use-id>tool-abc</tool-use-id>');

      cancel();
    });

    // 【補足】通知の宛先（targetAgentId: サブエージェント等、sessionId）をキューのエントリにそのまま渡すこと。
    // これが無いと、サブエージェントが起動したタスクの通知がメインエージェントなど別の相手に届いてしまう。
    it('passes session and agent routing through to the queue entry', async () => {
      mockStat.mockResolvedValue({ size: 100 });
      mockTailFile.mockResolvedValue({
        content: 'Continue?',
        bytesRead: 9,
        bytesTotal: 100,
      });

      const cancel = startStallWatchdog({
        taskId: '123',
        outputPath: OUTPUT_PATH,
        description: 'npm test',
        targetAgentId: 'agent-1',
        sessionId: 'session-1',
      });

      await tick(STALL_THRESHOLD_MS + STALL_CHECK_INTERVAL_MS * 2);

      const queue = getCommandQueueSnapshot();
      expect(queue.length).toBe(1);
      expect(queue[0]?.targetAgentId).toBe('agent-1');
      expect(queue[0]?.sessionId).toBe('session-1');

      cancel();
    });

    // 【補足】出力ファイルが無い（ENOENT）などで stat が失敗しても、例外で落ちず、通知もしない。
    it('handles stat errors gracefully', async () => {
      mockStat.mockRejectedValue(new Error('ENOENT'));

      const cancel = startStallWatchdog({
        taskId: '123',
        outputPath: OUTPUT_PATH,
        description: 'npm test',
      });

      // Advance multiple intervals — should not throw
      // 複数間隔進めても — 例外を投げないこと
      await tick(STALL_CHECK_INTERVAL_MS * 5);

      expect(getCommandQueueSnapshot().length).toBe(0);
      cancel();
    });
  });
});
