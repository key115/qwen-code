/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LoopWakeupTool（loop-wakeup.ts、LLM 向けツール `loop_wakeup`）の単体テスト。
// このツールは「N 秒後にこのプロンプトでもう一度自分を起こして」と予約するためのもので、
// /loop の自己ペース実行（CI 待ちなどで定期的に様子を見る）で使われる。
// 実際の予約は CronScheduler（services/cronScheduler.ts）の scheduleWakeup() に委譲される。
// テストでは本物の CronScheduler を一時ディレクトリ上で動かし、予約結果（list/size/sessionSize）と
// LLM に返す文言、権限、AUTO モードの分類器入力などを検証する。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import { CronScheduler } from '../services/cronScheduler.js';
import type { Config } from '../config/config.js';
import { LoopWakeupTool } from './loop-wakeup.js';
import { todoWorkChainContext } from '../utils/promptIdContext.js';

// The scheduling math (clamp / wasClamped / second-precise fire time) is
// covered in cronScheduler.test.ts `session wakeups`. These tests cover the
// tool surface: it delegates to scheduleWakeup and reports the outcome.
//
// 日本語
// スケジューリングの計算（範囲への丸め込み clamp / wasClamped / 秒精度の発火時刻）は cronScheduler.test.ts の
// `session wakeups` でカバーしている。ここではツールの表面（scheduleWakeup に委譲し、その結果を報告すること）を検証する。
describe('LoopWakeupTool', () => {
  let tmpDir: string;
  let scheduler: CronScheduler;
  let tool: LoopWakeupTool;

  // 【補足】本物の CronScheduler を一時ディレクトリで作り、Config モックから返す。
  // scheduler 変数は外側に保持し、各テストから直接状態を確認できるようにしている。
  function makeConfig(): Config {
    scheduler = new CronScheduler(tmpDir);
    return {
      getCronScheduler: () => scheduler,
      getProjectRoot: () => tmpDir,
    } as unknown as Config;
  }

  // 【補足】Storage.setRuntimeBaseDir で実行時データの保存先を一時ディレクトリに切り替え、利用者の実環境（~/.qwen 等）を汚さない。
  // scheduler.start(() => {}) は発火時コールバックを空にして開始する（テスト中に実際に発火させる必要はない）。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loop-wakeup-test-'));
    Storage.setRuntimeBaseDir(tmpDir);
    tool = new LoopWakeupTool(makeConfig());
    scheduler.start(() => {});
  });

  // 【補足】タイマーを止めて（destroy）保存先設定を元に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    scheduler.destroy();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('loop_wakeup');
  });

  // 【補足】ツール説明が「フォールバックの心拍（heartbeat）」としての使い方を説明しているか確認する。
  // Monitor やバックグラウンドタスクは終了時に <task-notification> で起こしてくれるので、
  // loop_wakeup はその保険（長めの間隔）として使うべき、という LLM 向けの指針が書かれていること。
  it('documents the fallback-heartbeat semantics for monitor/background work', () => {
    expect(tool.description).toContain('fallback heartbeat');
    expect(tool.description).toContain('<task-notification>');
    expect(tool.description).toContain('terminal `<task-notification>`');
    expect(tool.description).not.toContain('per stdout line');
    const params = tool.schema.parametersJsonSchema as {
      properties: { delaySeconds: { description: string } };
    };
    const delay = params.properties.delaySeconds.description;
    // Both sides of the rule: long fallback when something else wakes you,
    // short poll only when you are the sole watcher.
    //
    // 日本語
    // ルールの両面: 他の何かが起こしてくれるなら長いフォールバック間隔（1200〜1800 秒）、
    // 自分が唯一の見張り役のときだけ短いポーリング間隔（60〜270 秒）。
    expect(delay).toContain('1200-1800s');
    expect(delay).toContain('60-270s');
    expect(delay).toContain('Monitor');
  });

  // 【補足】将来のモデル入力（プロンプト）を予約する操作なので、既定の権限は 'ask'（利用者確認）。
  it('uses ask permission because it schedules future model input', async () => {
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });
    await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
  });

  // 【補足】範囲外の遅延（5 秒）は 60〜3600 秒に丸め込まれる。権限確認の説明文に丸め後の値と要求値の両方を表示する。
  it('shows the clamped delay in the permission description', () => {
    const invocation = tool.build({ delaySeconds: 5, prompt: 'continue loop' });

    expect(invocation.getDescription()).toBe(
      '60s (requested 5s): continue loop',
    );
  });

  // 【補足】範囲内なら要求値をそのまま表示する。
  it('shows the plain delay in the permission description when in range', () => {
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });

    expect(invocation.getDescription()).toBe('300s: continue loop');
  });

  // 【補足】範囲内の小数（60.4 秒）が整数に丸められただけの場合は「requested ...」と表示しない。
  it('does not show rounded in-range delays as requested values', () => {
    const invocation = tool.build({
      delaySeconds: 60.4,
      prompt: 'continue loop',
    });

    expect(invocation.getDescription()).toBe('60s: continue loop');
  });

  // 【補足】正常系: セッション限定のワンショット起床が登録されることを確認する。
  // todoWorkChainContext.run（AsyncLocalStorage、Java の ThreadLocal に近い非同期コンテキスト）で
  // TODO 作業チェーン ID を設定して実行し、その ID が予約ジョブに引き継がれることも検証する。
  it('schedules a session-only one-shot wakeup on the scheduler', async () => {
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
      reason: 'CI is still running',
    });

    const result = await todoWorkChainContext.run('work-chain-1', () =>
      invocation.execute(new AbortController().signal),
    );

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Session-only one-shot');
    expect(result.llmContent).toContain('Scheduled for:');
    // Registered as a wakeup: it holds the session open and is manageable
    // through CronList/CronDelete, but does not count against cron capacity.
    //
    // 日本語
    // 起床（wakeup）として登録される: セッションを開いたまま保持し、CronList/CronDelete で管理できるが、
    // cron ジョブ数の上限にはカウントされない。
    // 【補足】cronExpr '@wakeup' は通常の cron 式ではなく「起床由来のジョブ」であることを示す目印。
    expect(scheduler.sessionSize).toBe(1);
    expect(scheduler.list()[0]).toMatchObject({
      cronExpr: '@wakeup',
      prompt: 'continue loop',
      todoWorkChainId: 'work-chain-1',
    });
    expect(scheduler.size).toBe(1);
  });

  // 【補足】トークン上限到達などでスケジューラが無効化（disable）された後は、予約を拒否してエラー文言を返す。
  it('rejects scheduling when the scheduler is disabled', async () => {
    scheduler.disable();
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error?.message).toBe(
      'Loop wakeups are disabled for the rest of this session ' +
        '(token limit reached). Restart the session to re-enable.',
    );
    expect(scheduler.sessionSize).toBe(0);
  });

  it('schedules even when the scheduler is stopped but not disabled', async () => {
    // The first self-paced /loop in a session with no cron jobs arms a
    // wakeup before the scheduler has started — the post-prompt hook starts
    // the tick afterwards. A merely-stopped scheduler must not reject.
    //
    // 日本語
    // cron ジョブの無いセッションで最初の自己ペース /loop は、スケジューラが開始される前に起床を予約する
    // —— プロンプト後のフックがその後でタイマー（tick）を開始する。単に停止中（stopped）のスケジューラは拒否してはならない。
    scheduler.stop();
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('Scheduled loop wakeup');
    expect(scheduler.sessionSize).toBe(1);
  });

  // 【補足】LLM に「ループを続けたければ再度予約（re-arm）せよ」と伝える。予約しなければループはそこで終わる。
  it('tells the model to re-arm to keep the loop alive', async () => {
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.llmContent).toContain('keep the loop alive');
  });

  // 【補足】範囲外の要求は丸め込んだうえで、その旨（clamped）と実際の発火までの秒数を LLM に報告する。
  it('reports the clamp when the requested delay is out of range', async () => {
    const invocation = tool.build({ delaySeconds: 5, prompt: 'continue loop' });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).toContain('clamped');
    expect(result.llmContent).toContain('Scheduled for:');
    expect(result.llmContent).toContain('(in 60s).');
    expect(result.llmContent).toContain(
      'Requested 5s was clamped to the [60, 3600] s range.',
    );
  });

  // 【補足】起床予約はセッションに同時に 1 つだけ。新たに予約すると保留中の前の予約を置き換え、その ID を報告する。
  it('reports when a wakeup replaces an earlier pending wakeup', async () => {
    const first = await tool
      .build({ delaySeconds: 300, prompt: 'first' })
      .execute(new AbortController().signal);
    const firstId = String(first.llmContent).match(/wakeup ([a-z0-9]+)\./)?.[1];

    const second = await tool
      .build({ delaySeconds: 300, prompt: 'second' })
      .execute(new AbortController().signal);

    expect(firstId).toBeDefined();
    expect(second.llmContent).toContain(`Replaced pending wakeup ${firstId}.`);
  });

  it('does not report a clamp when the delay is in range', async () => {
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).not.toContain('clamped');
  });

  // 【補足】予約理由（reason）は LLM 向け出力と UI 表示の両方に含める。
  it('echoes the reason back to the user', async () => {
    const invocation = tool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
      reason: 'waiting on the deploy',
    });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.llmContent).toContain('waiting on the deploy');
    expect(result.returnDisplay).toContain('waiting on the deploy');
  });

  // 【補足】空白だけの継続プロンプトは拒否し、何も予約しない。
  it('rejects an empty continuation prompt', async () => {
    const invocation = tool.build({ delaySeconds: 300, prompt: '   ' });
    const result = await invocation.execute(new AbortController().signal);

    expect(result.error?.message).toBe('Loop wakeup prompt must not be empty.');
    expect(scheduler.sessionSize).toBe(0);
  });

  // 【補足】AUTO 権限モードでは分類器（classifier、ツール呼び出しを自動承認してよいか判定する LLM）に
  // ツール引数を渡す。toAutoClassifierInput はそのための入力形式への射影（変換）。
  it('projects scheduling details into AUTO classifier input', () => {
    expect(
      tool.toAutoClassifierInput({
        delaySeconds: 300,
        prompt: 'continue loop',
        reason: 'CI is still running',
      }),
    ).toEqual({
      delaySeconds: 300,
      prompt: 'continue loop',
      reason: 'CI is still running',
    });
  });

  // 【補足】分類器には丸め込み後の遅延を渡す（実際に予約される値で判断させるため）。
  it('projects the clamped delay into AUTO classifier input', () => {
    expect(
      tool.toAutoClassifierInput({
        delaySeconds: 5,
        prompt: 'continue loop',
      }),
    ).toMatchObject({
      delaySeconds: 60,
      prompt: 'continue loop',
    });
  });

  // 【補足】reason 省略時は空文字にして、分類器入力の形を常に一定にする。
  it('defaults reason to an empty string in classifier input when omitted', () => {
    expect(
      tool.toAutoClassifierInput({
        delaySeconds: 300,
        prompt: 'continue loop',
      }),
    ).toEqual({
      delaySeconds: 300,
      prompt: 'continue loop',
      reason: '',
    });
  });

  // 【補足】スケジューラが例外を投げても、ツールとして構造化エラー（error.message に原因 cause も連結）を返し、
  // 例外を外に漏らさないことを確認する。
  it('surfaces a scheduler failure as a structured tool error', async () => {
    const failingConfig = {
      getCronScheduler: () => ({
        disabled: false,
        scheduleWakeup: () => {
          throw new Error('scheduler boom', {
            cause: new Error('clock unavailable'),
          });
        },
      }),
      getProjectRoot: () => tmpDir,
    } as unknown as Config;
    const failingTool = new LoopWakeupTool(failingConfig);
    const invocation = failingTool.build({
      delaySeconds: 300,
      prompt: 'continue loop',
    });

    const result = await invocation.execute(new AbortController().signal);

    expect(result.error?.message).toBe(
      'scheduler boom (cause: clock unavailable)',
    );
    expect(result.llmContent).toContain('Error scheduling loop wakeup:');
  });
});
