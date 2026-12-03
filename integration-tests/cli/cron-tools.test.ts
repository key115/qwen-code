/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// cron 系ツール（cron_create / cron_list / cron_delete）の E2E テスト。実モデルに自然文で指示し、
// TestRig（integration-tests/test-helper.ts）のツールログで実際にツールが呼ばれたかを確認する。
// 既定で登録されていること、環境変数 QWEN_CODE_DISABLE_CRON や settings の experimental.cron=false で
// 無効化できること、作成・一覧・削除の一連と単発（非繰り返し）ジョブ、cron 無しの -p 実行が普通に終了することを検証する。
import { describe, it, expect, afterEach } from 'vitest';
import {
  TestRig,
  printDebugInfo,
  validateModelOutput,
} from '../test-helper.js';

// 【補足】サンドボックス（docker 等）実行中かの判定。環境変数がコンテナへ渡らないテストを skip するのに使う。
const IS_SANDBOX =
  process.env['QWEN_SANDBOX'] &&
  process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false';

describe('cron-tools', () => {
  let rig: TestRig;

  // 【補足】各テスト後に rig を片付け、テスト内で設定した QWEN_CODE_DISABLE_CRON を必ず消す（後続テストへの影響防止）。
  afterEach(async () => {
    if (rig) {
      await rig.cleanup();
    }
    delete process.env['QWEN_CODE_DISABLE_CRON'];
  });

  // 【補足】既定設定で cron ツールが使えるかをモデル自身に答えさせて確認する。
  it('should have cron tools registered by default', async () => {
    rig = new TestRig();
    await rig.setup('cron-tools-registered');

    const result = await rig.run(
      'Do you have access to tools called cron_create, cron_list, and cron_delete? Reply with just "yes" or "no".',
    );

    validateModelOutput(result, null, 'cron tools registered');
    expect(result.toLowerCase()).toContain('yes');
  });

  // Env vars set in the test process are not forwarded into Docker containers,
  // so this test cannot pass in sandbox mode.
  // 日本語
  // テストプロセスで設定した環境変数は Docker コンテナへ転送されないため、このテストはサンドボックスモードでは成功できない。
  // 【補足】process.env を直接書き換えて子 CLI に QWEN_CODE_DISABLE_CRON=1 を引き継がせ、cron_create が呼ばれないことを確認する。
  (IS_SANDBOX ? it.skip : it)(
    'should NOT have cron tools when disabled via env var',
    async () => {
      rig = new TestRig();
      await rig.setup('cron-tools-disabled-env-var');

      process.env['QWEN_CODE_DISABLE_CRON'] = '1';

      const result = await rig.run(
        'Try to create a cron job with cron_create using cron "*/5 * * * *", prompt "disabled test", and recurring true. If you cannot call that tool, say so briefly.',
      );

      validateModelOutput(result, null, 'cron disabled via env var');
      const toolLogs = rig.readToolLogs();
      expect(
        toolLogs.some((log) => log.toolRequest.name === 'cron_create'),
        'cron_create should not be callable when cron is disabled',
      ).toBe(false);
    },
  );

  // 【補足】settings の experimental.cron=false でも cron_create が呼べないことを検証する。
  it('should NOT have cron tools when disabled via settings', async () => {
    rig = new TestRig();
    await rig.setup('cron-tools-disabled-via-settings', {
      settings: { experimental: { cron: false } },
    });

    const result = await rig.run(
      'Try to create a cron job with cron_create using cron "*/5 * * * *", prompt "disabled test", and recurring true. If you cannot call that tool, say so briefly.',
    );

    validateModelOutput(result, null, 'cron disabled via settings');
    const toolLogs = rig.readToolLogs();
    expect(
      toolLogs.some((log) => log.toolRequest.name === 'cron_create'),
      'cron_create should not be callable when cron is disabled',
    ).toBe(false);
  });

  // 【補足】1 ターン内で作成→一覧→削除→再一覧を行わせ、3 種のツール呼び出しと最終的な残数 0 を検証する。
  // ツールが見つからなかった場合は printDebugInfo で調査用の情報を出力する。
  it('should create, list, and delete a cron job in a single turn', async () => {
    rig = new TestRig();
    await rig.setup('cron-create-list-delete');

    const result = await rig.run(
      'Call cron_create with cron "*/5 * * * *", prompt "test ping", recurring true. Then call cron_list. Then delete that job using cron_delete. Then call cron_list again. How many jobs remain? Reply with just the number.',
    );

    const foundCreate = await rig.waitForToolCall('cron_create');
    const foundList = await rig.waitForToolCall('cron_list');
    const foundDelete = await rig.waitForToolCall('cron_delete');

    if (!foundCreate || !foundList || !foundDelete) {
      printDebugInfo(rig, result, {
        'cron_create found': foundCreate,
        'cron_list found': foundList,
        'cron_delete found': foundDelete,
      });
    }

    expect(foundCreate, 'Expected cron_create tool call').toBeTruthy();
    expect(foundList, 'Expected cron_list tool call').toBeTruthy();
    expect(foundDelete, 'Expected cron_delete tool call').toBeTruthy();

    validateModelOutput(result, '0', 'cron create-list-delete');
  });

  // 【補足】recurring false で作ったジョブが cron_list で one-shot として表示されることを検証する。
  it('should create a one-shot (non-recurring) job', async () => {
    rig = new TestRig();
    await rig.setup('cron-one-shot');

    const result = await rig.run(
      'Do these steps: (1) Call cron_create with cron "*/5 * * * *", prompt "one-shot test", recurring false. (2) Call cron_list. Is the job marked as recurring or one-shot? Remember the answer. (3) Delete all cron jobs. Reply with just "recurring" or "one-shot".',
    );

    const foundCreate = await rig.waitForToolCall('cron_create');
    const foundList = await rig.waitForToolCall('cron_list');

    if (!foundCreate || !foundList) {
      printDebugInfo(rig, result, {
        'cron_create found': foundCreate,
        'cron_list found': foundList,
      });
    }

    expect(foundCreate, 'Expected cron_create tool call').toBeTruthy();
    expect(foundList, 'Expected cron_list tool call').toBeTruthy();

    validateModelOutput(result, 'one-shot', 'cron one-shot');
  });

  // 【補足】cron ジョブを作らない -p（ヘッドレス）実行が、スケジューラに引き止められず通常どおり終了することを検証する。
  it('should exit normally in -p mode when no cron jobs are created', async () => {
    rig = new TestRig();
    await rig.setup('cron-no-jobs-exit');

    // A normal -p call without cron should still exit quickly （cron を使わない通常の -p 呼び出しは、すぐに終了するはず）
    const result = await rig.run('What is 2+2? Reply with just the number.');

    validateModelOutput(result, '4', 'no cron exit');
  });
});
