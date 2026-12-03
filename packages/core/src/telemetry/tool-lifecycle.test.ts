/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: tool-lifecycle.ts の createToolLifecycle() のテスト。
// createToolLifecycle() はツール呼び出し 1 件ごとに「started」「ended」の tool_lifecycle イベントを作り、
// チャット記録（ChatRecordingService、セッションごとの JSONL ファイル）へ書き込む記録器を返す。
// 主な検証観点:
//   1. 生成時点のセッション ID・記録先（recorder）を固定して使い続けること（途中でセッションが切り替わっても混ざらない）
//   2. outcome（呼び出しの結末）と executionStatus（ツール本体の実行結果）を別々に記録できること
//   3. start/finish が 1 回限り有効（冪等）であること
//   4. 記録抑止コンテキスト（runWithChatRecordingSuppressed）で作られた記録器は何も書かないこと
// 前半はモックの Config で純粋なロジックを、最後のテストは本物の Config と一時ディレクトリで実ファイル出力を確かめる。
import { describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { createToolLifecycle } from './tool-lifecycle.js';

describe('tool lifecycle', () => {
  // 【補足】記録器の生成後に recorder と sessionId を差し替え、finish 時も「生成時（old）」の値が使われることを確認する。
  // また outcome='error' と executionStatus='success' のように、ツール自体は成功したが呼び出しとしては
  // エラー扱いになったケースを区別して記録できること、2 回目の finish や終了後の start が無視される
  // （undefined を返し記録もしない）ことも検証する。記録回数 2 回 = started + ended の 1 組だけ。
  it('captures original recorder and separates execution from final outcome', () => {
    const oldRecorder = { recordUiTelemetryEvent: vi.fn() };
    const newRecorder = { recordUiTelemetryEvent: vi.fn() };
    let recorder = oldRecorder;
    let sessionId = 'old';
    const config = {
      getSessionId: () => sessionId,
      getChatRecordingService: () => recorder,
    } as unknown as Config;
    const call = createToolLifecycle(config, 'same', 'read');
    expect(call.start(100)).toMatchObject({ startedAt: 100, sessionId: 'old' });
    recorder = newRecorder;
    sessionId = 'new';
    expect(call.finish('error', 'success', 20)).toMatchObject({
      outcome: 'error',
      executionStatus: 'success',
      executionDurationMs: 20,
      sessionId: 'old',
    });
    expect(call.finish('success', 'success')).toBeUndefined();
    expect(call.start()).toBeUndefined();
    expect(oldRecorder.recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
    expect(newRecorder.recordUiTelemetryEvent).not.toHaveBeenCalled();
  });
  // 【補足】start() せずに finish すると executionStatus='not_started' になり、開始時刻や実行時間を
  // 捏造しない（プロパティ自体が無い）ことを確認する。同じ callId（'same'）の記録器を 2 つ作っても
  // executionId（UUID）は別々になること、persist: false なら recorder へ書き込まないことも検証する。
  it('preserves not_started without fabricated times and gives repeated IDs unique occurrences', () => {
    const record = vi.fn();
    const config = {
      getSessionId: () => 'owner',
      getChatRecordingService: () => ({ recordUiTelemetryEvent: record }),
    } as unknown as Config;
    const a = createToolLifecycle(config, 'same', 'read', {
      persist: false,
      subagentId: 'child',
    });
    const b = createToolLifecycle(config, 'same', 'read', {
      persist: false,
      subagentId: 'child',
    });
    const ended = a.finish('cancelled', 'not_started');
    expect(ended).toMatchObject({
      outcome: 'cancelled',
      executionStatus: 'not_started',
      subagentId: 'child',
    });
    expect(ended).not.toHaveProperty('startedAt');
    expect(ended).not.toHaveProperty('executionDurationMs');
    expect(ended?.executionId).not.toEqual(b.start()?.executionId);
    expect(record).not.toHaveBeenCalled();
  });
});

describe('tool lifecycle isolation', () => {
  // 【補足】runWithChatRecordingSuppressed() のコールバック内で作った記録器は、そのコールバックを抜けた後
  // （非同期コンテキスト AsyncLocalStorage の外）で start/finish しても記録されないことを確認する。
  // 抑止判定は生成時に一度だけ行い、その結果を記録器が保持する設計であることの回帰テスト。
  it('keeps suppression after leaving its async context', () => {
    const record = vi.fn();
    const config = {
      getSessionId: () => 'owner',
      getChatRecordingService: () => ({ recordUiTelemetryEvent: record }),
    } as unknown as Config;
    const call = runWithChatRecordingSuppressed(() =>
      createToolLifecycle(config, 'hidden', 'read_file'),
    );
    expect(call.start()).toBeUndefined();
    expect(call.finish('success', 'success', 1)).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
  });

  // 【補足】本物の Config で、ツール実行中にセッションが切り替わった（startNewSession）場合のテスト。
  // 手順:
  //   1. セッション A で記録器 first を作って start
  //   2. セッション B に切り替え（ChatRecordingService も新しいインスタンスになる）
  //   3. first を finish → 終了イベントは「元の」A の JSONL に書かれるべき
  //   4. 同じ callId で second を作り start/finish → B の JSONL に書かれる
  // 最後に両 JSONL を読み、それぞれ started/ended が 1 組ずつ・sessionId が正しい・executionId が
  // A と B で別物であることを確認する。遅れて届く終了イベントが新セッションへ混入するのを防ぐための検証。
  it('writes late terminals to the original real JSONL after session rotation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qwen-tool-rotation-'));
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    // 【補足】vi.stubEnv で保存先（QWEN_HOME 等）を一時ディレクトリへ向け、実ユーザーのデータを汚さないようにする。
    vi.stubEnv('QWEN_HOME', join(root, 'home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', join(root, 'runtime'));
    vi.stubEnv('QWEN_SESSION_ID', '');
    const config = new Config({
      sessionId: 'tool-session-a',
      cwd: workspace,
      targetDir: workspace,
      debugMode: false,
      model: 'test-model',
      chatRecording: true,
      sessionWriterLeaseEnabled: false,
      usageStatisticsEnabled: false,
      telemetry: { enabled: false },
    });
    const original = config.getChatRecordingService()!;
    try {
      const first = createToolLifecycle(config, 'reused-call', 'read_file');
      const started = first.start();
      config.startNewSession('tool-session-b');
      const current = config.getChatRecordingService()!;
      expect(current).not.toBe(original);
      first.finish('cancelled', 'success', 20);
      const second = createToolLifecycle(config, 'reused-call', 'read_file');
      second.start();
      second.finish('success', 'success', 1);
      await original.flush();
      await current.flush();
      for (const owner of ['tool-session-a', 'tool-session-b']) {
        const contents = await readFile(
          join(config.storage.getProjectDir(), 'chats', `${owner}.jsonl`),
          'utf8',
        );
        const rows = contents
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter(
            (row) =>
              row.systemPayload?.uiEvent?.['event.name'] === 'tool_lifecycle',
          );
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.systemPayload.uiEvent.phase)).toEqual([
          'started',
          'ended',
        ]);
        for (const row of rows) {
          expect(row.sessionId).toBe(owner);
          expect(row.systemPayload.uiEvent.sessionId).toBe(owner);
          if (owner === 'tool-session-a')
            expect(row.systemPayload.uiEvent.executionId).toBe(
              started?.executionId,
            );
          else
            expect(row.systemPayload.uiEvent.executionId).not.toBe(
              started?.executionId,
            );
        }
      }
    } finally {
      // 【補足】未書き込みのバッファを flush してから環境変数を戻し、一時ディレクトリを削除する。
      await original.flush();
      await config.getChatRecordingService()?.flush();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});
