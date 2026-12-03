/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./chat-recording-failure.ts のユニットテスト。
// 非対話（headless）モードでセッション記録（会話履歴の JSONL 保存）が失敗したとき、
//   - JSON 出力モードでは SDK 向け system メッセージ（session_recording_degraded）として通知し、
//   - テキスト出力モードでは stderr に警告を出す
// こと、そして終了時の記録確定処理 settleChatRecording() が失敗やハングで CLI を止めないことを確認する。
// 本体は packages/cli/src/nonInteractiveCli.ts と ./session.ts から使われる。
// Config やアダプターは必要なメソッドだけ持つオブジェクトを `as unknown as Config` で型を合わせたモック。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OutputFormat,
  type ChatRecordingFailureEvent,
  type ChatRecordingFailureListener,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { JsonOutputAdapterInterface } from './io/BaseJsonOutputAdapter.js';
import {
  createChatRecordingFailureSystemMessage,
  settleChatRecording,
  subscribeToHeadlessChatRecordingFailures,
} from './chat-recording-failure.js';

// 【補足】stderr 出力関数をモックし、テキストモードの警告が出たかを検証できるようにする。
// vi.mock のファクトリから参照するため vi.hoisted で先に生成している。
const { mockWriteStderrLine } = vi.hoisted(() => ({
  mockWriteStderrLine: vi.fn(),
}));

vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

describe('chat recording failure reporting', () => {
  // 【補足】フェイクタイマーを使うテストがあるので、毎回実時間のタイマーに戻して他テストへの影響を防ぐ。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】生成される system メッセージで、トップレベルの session_id と data.session_id の両方に
  // 失敗したセッションの ID が入ること、そしてエラー詳細（ファイルパスなどの私的情報）が
  // メッセージに漏れないこと（reason は固定値 'write_failed' のみ）を確認する。
  it('uses the affected session id in both system-message locations', () => {
    const message = createChatRecordingFailureSystemMessage({
      sessionId: 'failed-session',
      error: new Error('private path details'),
    });

    expect(message).toMatchObject({
      type: 'system',
      subtype: 'session_recording_degraded',
      session_id: 'failed-session',
      parent_tool_use_id: null,
      data: {
        session_id: 'failed-session',
        reason: 'write_failed',
      },
    });
    expect(JSON.stringify(message)).not.toContain('private path details');
  });

  // 【補足】JSON 出力モードでは、Config.onChatRecordingFailure に登録されたリスナーが呼ばれると
  // アダプター（SDK へ JSON メッセージを流す出力層）の emitMessage で通知されること、
  // 返された dispose 関数で購読解除（unsubscribe）されることを確認する。
  // listener 変数にはモック Config が受け取ったコールバックを捕まえておき、テストから直接発火させている。
  it('reports structured failures through the supplied adapter', () => {
    let listener: ChatRecordingFailureListener | undefined;
    const unsubscribe = vi.fn();
    const config = {
      getOutputFormat: () => OutputFormat.JSON,
      onChatRecordingFailure: (next: ChatRecordingFailureListener) => {
        listener = next;
        return unsubscribe;
      },
    } as unknown as Config;
    const adapter = {
      emitMessage: vi.fn(),
    } as unknown as JsonOutputAdapterInterface;

    const dispose = subscribeToHeadlessChatRecordingFailures(config, adapter);
    // 【補足】下の `satisfies` は「この値が型に適合するか」だけをコンパイル時に検査し、値の型自体は変えない構文。
    listener?.({
      sessionId: 'failed-session',
      error: new Error('disk full'),
    } satisfies ChatRecordingFailureEvent);

    expect(adapter.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        subtype: 'session_recording_degraded',
        session_id: 'failed-session',
      }),
    );
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  // 【補足】テキスト出力モードでは JSON メッセージを流さず（人間向け出力を汚さないため）、
  // stderr に 'Warning: Session recording stopped...' を書くことを確認する。
  it('reports text failures to stderr without using the adapter', () => {
    let listener: ChatRecordingFailureListener | undefined;
    const config = {
      getOutputFormat: () => OutputFormat.TEXT,
      onChatRecordingFailure: (next: ChatRecordingFailureListener) => {
        listener = next;
        return vi.fn();
      },
    } as unknown as Config;
    const adapter = {
      emitMessage: vi.fn(),
    } as unknown as JsonOutputAdapterInterface;

    subscribeToHeadlessChatRecordingFailures(config, adapter);
    listener?.({
      sessionId: 'failed-session',
      error: new Error('disk full'),
    });

    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringMatching(/^Warning: Session recording stopped/),
    );
    expect(adapter.emitMessage).not.toHaveBeenCalled();
  });

  // 【補足】finalize: true の場合は finalize（記録の締め処理）→ flush（ディスクへの書き出し）の順で呼ばれること、
  // flush が例外で失敗しても settleChatRecording 自体は reject せず 'settled' で完了することを確認する。
  // 終了処理で記録エラーが CLI 全体の失敗に波及しないための設計。
  it('finalizes before flushing and treats a rejected flush as settled', async () => {
    const order: string[] = [];
    const config = {
      getChatRecordingService: () => ({
        finalize: () => order.push('finalize'),
        flush: async () => {
          order.push('flush');
          throw new Error('disk full');
        },
      }),
    } as unknown as Config;

    await expect(settleChatRecording(config, { finalize: true })).resolves.toBe(
      'settled',
    );
    expect(order).toEqual(['finalize', 'flush']);
  });

  // 【補足】flush が永遠に終わらない（解決しない Promise）場合でも、2 秒で待つのをやめ 'timeout' を返すこと。
  // vi.useFakeTimers() + advanceTimersByTimeAsync(2000) で実時間を待たずに 2 秒経過させている。
  // 書き込み自体はキャンセルせず放置する（途中で止めるとファイル破損の恐れがあるため）。
  it('stops waiting after two seconds without cancelling the write', async () => {
    vi.useFakeTimers();
    const flush = vi.fn(() => new Promise<void>(() => {}));
    const config = {
      getChatRecordingService: () => ({ finalize: vi.fn(), flush }),
    } as unknown as Config;

    const result = settleChatRecording(config, { finalize: false });
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(result).resolves.toBe('timeout');
    expect(flush).toHaveBeenCalledOnce();
  });
});
