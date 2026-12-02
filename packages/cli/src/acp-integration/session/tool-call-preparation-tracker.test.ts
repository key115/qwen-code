/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./tool-call-preparation-tracker.ts の ToolCallPreparationTracker の単体テスト。
// LLM のストリーミング応答中、関数呼び出しの引数が揃う前に「準備中（phase: 'preparing'）」の
// ツールカードを ACP クライアントへ先行表示し、最終的に実行されなかったものを「破棄」で閉じる仕組みを検証する。
// 本体は session/Session.ts からモデルへのストリーム要求 1 回ごとに生成される。
// ToolCallEmitter はモック（emitStart / emitPreparationDiscarded のみ）で、送信された内容と回数を検査する。
// setToolCallPreparations() は core 側のヘルパーで、応答オブジェクトに「準備中のツール呼び出し」情報を付与する。
import { GenerateContentResponse } from '@google/genai';
import { setToolCallPreparations } from '@qwen-code/qwen-code-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCallEmitter } from './emitters/tool-call-emitter.js';
import { ToolCallPreparationTracker } from './tool-call-preparation-tracker.js';

describe('ToolCallPreparationTracker', () => {
  let emitStart: ReturnType<typeof vi.fn>;
  let emitPreparationDiscarded: ReturnType<typeof vi.fn>;
  let emitter: ToolCallEmitter;

  // 【補足】各テスト前にモックを作り直す。emitStart は既定で true（開始フレームを送った）を返し、
  // false を返すと「表示を抑止した」ことを意味する（最後のテストで使用）。
  beforeEach(() => {
    emitStart = vi.fn().mockResolvedValue(true);
    emitPreparationDiscarded = vi.fn().mockResolvedValue(undefined);
    emitter = {
      emitStart,
      emitPreparationDiscarded,
    } as unknown as ToolCallEmitter;
  });

  // 【補足】同じ準備情報を持つチャンクを 2 回観測しても開始フレームは 1 回だけ（重複カード防止）。
  // その後 resolve()（完全な関数呼び出しを解析済み）された呼び出しは discard() でも破棄通知しない。
  it('emits a preparation once and does not discard it after resolution', async () => {
    const tracker = new ToolCallPreparationTracker(emitter);
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'call-1', toolName: 'read_file' },
    ]);

    await tracker.observe(response);
    await tracker.observe(response);

    expect(emitStart).toHaveBeenCalledTimes(1);
    expect(emitStart).toHaveBeenCalledWith({
      callId: 'call-1',
      toolName: 'read_file',
      args: {},
      status: 'pending',
      phase: 'preparing',
    });

    tracker.resolve([
      { id: 'call-1', name: 'read_file', args: { file_path: 'a.sql' } },
    ]);
    await tracker.discard();

    expect(emitPreparationDiscarded).not.toHaveBeenCalled();
  });

  // 【補足】emitStart が永遠に解決しない Promise を返す状況でも、observe() の呼び出し直後（同期的に）
  // hasToolCall が true になることを検証する。送信の完了を待たずに「ツール呼び出しあり」と判断できる必要がある。
  // `void` は Promise を意図的に待たない（floating promise の lint 警告を抑える）ための書き方。
  it('reports a tool call as soon as one starts, before its frame is emitted', () => {
    emitStart.mockReturnValue(new Promise(() => {}));
    const tracker = new ToolCallPreparationTracker(emitter);
    const text = new GenerateContentResponse();
    const preparing = new GenerateContentResponse();
    setToolCallPreparations(preparing, [
      { callId: 'call-1', toolName: 'write_file' },
    ]);

    void tracker.observe(text);
    expect(tracker.hasToolCall).toBe(false);
    void tracker.observe(preparing);
    expect(tracker.hasToolCall).toBe(true);
  });

  // 【補足】準備段階を経ずにいきなり完全な functionCalls が届いた場合も hasToolCall は true。
  // ただし準備中カードは出さない（emitStart は呼ばれない）。
  it('reports a complete function call that had no preparation', () => {
    const tracker = new ToolCallPreparationTracker(emitter);

    void tracker.observe({
      functionCalls: [{ id: 'call-1', name: 'read_file', args: {} }],
    } as unknown as GenerateContentResponse);

    expect(tracker.hasToolCall).toBe(true);
    expect(emitStart).not.toHaveBeenCalled();
  });

  // 【補足】discard() の引数（試行全体の放棄か）による違い: 引数なしでは hasToolCall を保持し、
  // discard(true)（リトライ等でストリーム試行ごと捨てる）でのみ忘れる。
  it('forgets its tool calls only when the whole attempt is discarded', async () => {
    const tracker = new ToolCallPreparationTracker(emitter);
    const preparing = new GenerateContentResponse();
    setToolCallPreparations(preparing, [
      { callId: 'call-1', toolName: 'write_file' },
    ]);
    await tracker.observe(preparing);

    await tracker.discard();
    expect(tracker.hasToolCall).toBe(true);
    await tracker.discard(true);
    expect(tracker.hasToolCall).toBe(false);
  });

  // 【補足】未解決の準備中呼び出しはすべて破棄通知され、discard() を 2 回呼んでも通知は 1 回ずつ（冪等性）。
  it('discards every unresolved preparation exactly once', async () => {
    const tracker = new ToolCallPreparationTracker(emitter);
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'call-1', toolName: 'read_file' },
      { callId: 'call-2', toolName: 'shell' },
    ]);

    await tracker.observe(response);
    await tracker.discard();
    await tracker.discard();

    expect(emitPreparationDiscarded.mock.calls).toEqual([
      ['call-1', 'read_file'],
      ['call-2', 'shell'],
    ]);
  });

  // 【補足】resolve 済みでも、ストリーム試行そのものを放棄（discard(true)）する場合はツール実行に渡らないので
  // 破棄通知する。そうしないとクライアントに準備中カードが残り続ける。
  it('discards a resolved preparation when the stream attempt is abandoned', async () => {
    const tracker = new ToolCallPreparationTracker(emitter);
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'call-1', toolName: 'read_file' },
    ]);

    await tracker.observe(response);
    tracker.resolve([
      { id: 'call-1', name: 'read_file', args: { file_path: 'a.sql' } },
    ]);
    await tracker.discard(true);

    expect(emitPreparationDiscarded).toHaveBeenCalledOnce();
    expect(emitPreparationDiscarded).toHaveBeenCalledWith(
      'call-1',
      'read_file',
    );
  });

  // 【補足】id が undefined や空文字の関数呼び出しは準備中の呼び出しと対応付けられないので、
  // 'call-1' は未解決のまま残り、discard() で破棄通知されることを検証する。
  it('keeps preparations unresolved for missing or empty function call IDs', async () => {
    const tracker = new ToolCallPreparationTracker(emitter);
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'call-1', toolName: 'read_file' },
    ]);

    await tracker.observe(response);
    tracker.resolve([
      { id: undefined, name: 'read_file', args: {} },
      { id: '', name: 'read_file', args: {} },
    ]);
    await tracker.discard();

    expect(emitPreparationDiscarded).toHaveBeenCalledOnce();
    expect(emitPreparationDiscarded).toHaveBeenCalledWith(
      'call-1',
      'read_file',
    );
  });

  // 【補足】1 件目の破棄通知が失敗しても 2 件目の破棄は試み、その後で最初のエラーを投げること。
  // 2 回目の discard() では再送しない（失敗分も含め再試行しない）ことも確認している。
  it('attempts every unresolved discard before surfacing the first cleanup error', async () => {
    const cleanupError = new Error('first discard failed');
    emitPreparationDiscarded
      .mockRejectedValueOnce(cleanupError)
      .mockResolvedValueOnce(undefined);
    const tracker = new ToolCallPreparationTracker(emitter);
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'call-1', toolName: 'read_file' },
      { callId: 'call-2', toolName: 'shell' },
    ]);

    await tracker.observe(response);

    await expect(tracker.discard()).rejects.toBe(cleanupError);
    expect(emitPreparationDiscarded.mock.calls).toEqual([
      ['call-1', 'read_file'],
      ['call-2', 'shell'],
    ]);
    await tracker.discard();
    expect(emitPreparationDiscarded).toHaveBeenCalledTimes(2);
  });

  // 【補足】emitter が開始を抑止（false を返す。例: TodoWrite のようにカード表示しないツール）した場合、
  // 次のチャンクで再送を試みず、表示していないので破棄通知もしない。
  it('does not retry a preparation when the emitter suppresses its start', async () => {
    emitStart.mockResolvedValue(false);
    const tracker = new ToolCallPreparationTracker(emitter);
    const response = new GenerateContentResponse();
    setToolCallPreparations(response, [
      { callId: 'todo-1', toolName: 'TodoWrite' },
    ]);

    await tracker.observe(response);
    await tracker.observe(response);
    await tracker.discard();

    expect(emitStart).toHaveBeenCalledTimes(1);
    expect(emitPreparationDiscarded).not.toHaveBeenCalled();
  });
});
