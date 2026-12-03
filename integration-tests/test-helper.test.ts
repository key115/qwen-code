/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統合テスト用ヘルパー TestRig（test-helper.ts）自体の単体テスト。
// 統合テスト全体の土台なので、タイムアウト値・一時ディレクトリの作成/削除・既定設定・
// cleanup() による子プロセス終了とポーリング停止・テレメトリ読み取りが壊れていないかを確認する。
// 実 CLI や LLM は使わず、ダミーのスクリプトや手書きの telemetry.log で検証する。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestRig } from './test-helper.js';

// 【補足】プロセスが生きているかを調べる。kill(pid, 0) はシグナルを送らず存在確認だけを行う
// （存在しなければ例外になる）。
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('TestRig', () => {
  // 【補足】KEEP_OUTPUT を直接書き換えるテストがあるので、元の値を保存して afterEach で戻す。
  // vi.stubEnv で差し替えた環境変数は unstubAllEnvs() で、spyOn は restoreAllMocks() で元に戻す。
  const originalKeepOutput = process.env['KEEP_OUTPUT'];

  afterEach(() => {
    if (originalKeepOutput === undefined) {
      delete process.env['KEEP_OUTPUT'];
    } else {
      process.env['KEEP_OUTPUT'] = originalKeepOutput;
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】既定タイムアウトの判定順（CI → QWEN_SANDBOX → ローカル）を固定する。CI が最優先であること、
  // 各値（60 秒 / 30 秒 / 15 秒）が変わっていないことを確認する。
  it('pins getDefaultTimeout to the CI-first environment table', () => {
    const rig = new TestRig();

    vi.stubEnv('CI', 'true');
    vi.stubEnv('QWEN_SANDBOX', 'docker');
    expect(rig.getDefaultTimeout()).toBe(60_000);

    // The documented scripts export QWEN_SANDBOX=false, which the helper's
    // truthiness check still treats as a container.
    // ドキュメントにあるスクリプトは QWEN_SANDBOX=false を export するが、ヘルパーの真偽判定
    // （文字列 'false' は truthy）ではそれでもコンテナ扱いになる。
    // 【補足】つまり現状の挙動（30 秒）をそのまま仕様として固定している。
    vi.stubEnv('CI', '');
    vi.stubEnv('QWEN_SANDBOX', 'false');
    expect(rig.getDefaultTimeout()).toBe(30_000);

    vi.stubEnv('QWEN_SANDBOX', '');
    expect(rig.getDefaultTimeout()).toBe(15_000);
  });

  // 【補足】同名テストで setup() を 2 回呼んだとき、前回のファイルが消えていることを確認する
  // （前のケースの残骸で結果が変わる事故を防ぐ）。
  it('resets a reused test directory during setup', async () => {
    const rig = new TestRig();
    await rig.setup('reused test directory');
    const staleFile = rig.createFile('stale.txt', 'stale');

    await rig.setup('reused test directory');

    expect(existsSync(staleFile)).toBe(false);
    expect(rig.testDir).not.toBeNull();
    expect(existsSync(rig.testDir!)).toBe(true);
  });

  // 【補足】settings.json の memory 設定が既定ではすべて false になり、テストが 1 つだけ true に
  // 上書きしても他のキーは false のまま（キー単位マージ）であることを確認する。
  it('disables managed auto-memory by default and honors a suite override', async () => {
    const rig = new TestRig();
    await rig.setup('managed memory default off');

    const written = JSON.parse(
      readFileSync(join(rig.testDir!, '.qwen', 'settings.json'), 'utf-8'),
    ) as { memory?: Record<string, unknown> };
    expect(written.memory).toEqual({
      enableManagedAutoMemory: false,
      enableManagedAutoDream: false,
    });

    const override = new TestRig();
    await override.setup('managed memory opted back in', {
      settings: { memory: { enableManagedAutoMemory: true } },
    });
    const overridden = JSON.parse(
      readFileSync(join(override.testDir!, '.qwen', 'settings.json'), 'utf-8'),
    ) as { memory?: Record<string, unknown> };
    expect(overridden.memory).toEqual({
      enableManagedAutoMemory: true,
      enableManagedAutoDream: false,
    });
  });

  // 【補足】KEEP_OUTPUT なしなら cleanup() でテストディレクトリが削除される。
  it('removes the test directory during cleanup', async () => {
    delete process.env['KEEP_OUTPUT'];
    const rig = new TestRig();
    await rig.setup('cleanup test directory');
    const testDir = rig.testDir!;

    await rig.cleanup();

    expect(existsSync(testDir)).toBe(false);
  });

  // 【補足】KEEP_OUTPUT=true なら調査用にディレクトリを残す。
  it('keeps the test directory during cleanup when KEEP_OUTPUT is set', async () => {
    process.env['KEEP_OUTPUT'] = 'true';
    const rig = new TestRig();
    await rig.setup('keep output test directory');
    const testDir = rig.testDir!;

    await rig.cleanup();

    expect(existsSync(testDir)).toBe(true);
  });

  // 【補足】閉じ忘れた対話セッション（pty の子プロセス）を cleanup() が確実に終了させることを確認する
  // （#10969: 生き残った子が EPIPE を起こし CI を落とした問題の回帰テスト）。
  it('kills an interactive session a test never closed during cleanup', async () => {
    // KEEP_OUTPUT is what CI sets, and it makes cleanup() keep the test
    // directory — the spawned child must not survive that path either.
    // KEEP_OUTPUT は CI が設定する値で、これがあると cleanup() はテストディレクトリを残す。
    // その経路でも、起動した子プロセスが生き残ってはならない。
    process.env['KEEP_OUTPUT'] = 'true';
    const rig = new TestRig();
    await rig.setup('cleanup kills interactive session');
    // Stands in for the CLI bundle: what is under test is that cleanup ends
    // whatever runInteractive spawned, not what the CLI itself does.
    // CLI バンドルの代役（何もせず待ち続けるだけのスクリプト）。ここで検証したいのは、
    // runInteractive が起動したものを cleanup が終わらせることであって、CLI 自体の動作ではない。
    rig.bundlePath = rig.createFile(
      'idle-cli.js',
      'setInterval(() => {}, 1000);\n',
    );

    const { ptyProcess } = rig.runInteractive();
    expect(isProcessAlive(ptyProcess.pid)).toBe(true);

    await rig.cleanup();

    await expect
      .poll(() => isProcessAlive(ptyProcess.pid), {
        message: 'the interactive CLI child outlived cleanup()',
        timeout: 10_000,
      })
      .toBe(false);
  });

  // 【補足】cleanup() で _closed が立った rig を再度 setup() すると、poll() が再び機能することを確認する。
  it('re-arms a reused rig after cleanup', async () => {
    const rig = new TestRig();
    await rig.setup('reused after cleanup');

    await rig.cleanup();
    await rig.setup('reused after cleanup');

    await expect(rig.poll(() => true, 1_000, 10)).resolves.toBe(true);
  });

  // 【補足】待機中の waitForText() が cleanup() によって即座に false で終わることを確認する。
  it('stops a pending readiness poll when the rig is cleaned up', async () => {
    const rig = new TestRig();
    await rig.setup('cleanup stops readiness poll');

    const settled = rig.waitForText('never-rendered', 60_000);
    await rig.cleanup();

    // Without the stop flag the abandoned poll keeps scanning until its 60s
    // budget expires; the race bounds the failure so a regression reddens
    // this case instead of stalling the lane.
    // 停止フラグが無いと、放置されたポーリングは 60 秒の予算が尽きるまで走査し続ける。
    // Promise.race で 5 秒の上限を設けることで、退行（regression）があればテストが長時間止まるのではなく
    // このケースが失敗（'still polling' になる）するようにしている。
    // 【補足】unref() はタイマーがプロセス終了を妨げないようにする Node.js の機能。
    await expect(
      Promise.race([
        settled,
        new Promise<'still polling'>((resolve) =>
          setTimeout(() => resolve('still polling'), 5_000).unref(),
        ),
      ]),
    ).resolves.toBe(false);
  });

  // 【補足】it.each で 3 種類の待機メソッドを同じ観点で検証する（%s にラベルが入る）。
  // waitForTelemetryReady をモックで即完了させ、poll もモックで false を返させて、
  // 「準備待ちが終わった後に必ず poll() に進むこと」と「poll の結果（false）がそのまま返ること」を確認する。
  it.each([
    [
      'telemetry events',
      (rig: TestRig) => rig.waitForTelemetryEvent('tool_call'),
    ],
    ['tool calls', (rig: TestRig) => rig.waitForToolCall('read_file')],
    [
      'any tool call',
      (rig: TestRig) => rig.waitForAnyToolCall(['read_file', 'write_file']),
    ],
  ])(
    'keeps polling for %s when telemetry is not ready yet',
    async (_label, waitFor) => {
      const rig = new TestRig();
      vi.spyOn(rig, 'waitForTelemetryReady').mockResolvedValue(undefined);
      const poll = vi.spyOn(rig, 'poll').mockResolvedValue(false);

      await expect(waitFor(rig)).resolves.toBe(false);
      expect(poll).toHaveBeenCalled();
    },
  );

  // 【補足】readTelemetryEvent: 同名イベントが複数あるとき最新（最後）のものを返し、無ければ null を返す。
  // telemetry.log を JSON の改行区切りで手書きし、他種イベントが混ざっても正しく選ぶことを確認する。
  describe('readTelemetryEvent', () => {
    it('returns the latest matching event with its attributes', async () => {
      const rig = new TestRig();
      await rig.setup('read telemetry event latest');
      rig.createFile(
        'telemetry.log',
        [
          JSON.stringify({
            attributes: {
              'event.name': 'qwen-code.chat_compression',
              tokens_before: 1000,
              tokens_after: 900,
            },
          }),
          JSON.stringify({
            attributes: { 'event.name': 'qwen-code.api_request' },
          }),
          JSON.stringify({
            attributes: {
              'event.name': 'qwen-code.chat_compression',
              tokens_before: 28891,
              tokens_after: 27128,
            },
          }),
          JSON.stringify({
            attributes: { 'event.name': 'qwen-code.api_request' },
          }),
        ].join('\n'),
      );

      const event = rig.readTelemetryEvent('chat_compression');

      expect(event?.attributes?.['tokens_before']).toBe(28891);
      expect(event?.attributes?.['tokens_after']).toBe(27128);

      await rig.cleanup();
    });

    it('returns null when the event never landed', async () => {
      const rig = new TestRig();
      await rig.setup('read telemetry event absent');

      expect(rig.readTelemetryEvent('chat_compression')).toBeNull();

      await rig.cleanup();
    });
  });
});
