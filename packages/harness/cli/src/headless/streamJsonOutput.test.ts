/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { StreamJsonOutput } from './streamJsonOutput.js';
import type { ThreadEvent } from '../thread-manager/thread-session/contract/hostContext.js';

// 【補足】このファイルの役割: ./streamJsonOutput.ts の StreamJsonOutput のテスト。
// --output-format stream-json のとき、スレッド（会話セッション）内部のイベント（ThreadEvent）を
// 外部向けの NDJSON フレーム（1 行 1 JSON。type / subtype / session_id は snake_case）へ変換して出力する。
// 外部の SDK や自動化ツールがこの出力を解析するため、旧バージョン（1.1.80）とのフレーム形式・順序の
// 互換性が重要で、テストはそれを固定する:
// - init フレーム（system/init）の重複抑止とターンごとの再送
// - 通知（artifacts_update / hook_diagnostics）のレガシー形式への変換と出力順
// - --include-hook-events / --replay-user-messages オプションによる出力の有無
// - ユーザー発言のエコー抑止、未公開イベント種別の無視

// 【補足】出力された行を配列に集めるヘルパー。StreamJsonOutput の第 1 引数は 1 行書き出す関数。
function collect(options?: {
  includeHookEvents?: boolean;
  replayUserMessages?: boolean;
}) {
  const lines: string[] = [];
  const output = new StreamJsonOutput((line) => lines.push(line), {
    getSessionId: () => 'sess-1',
    ...options,
  });
  return { output, lines };
}

// 【補足】セッションの状態スナップショット（init フレームの元データ）の最小例。
const snapshot = {
  sessionId: 'sess-1',
  cwd: '/workspace',
  model: 'mmodel',
  permissionMode: 'default',
  tools: [],
  mcpServers: [],
  slashCommands: [],
  outputStyle: 'default',
  agents: [],
  skills: [],
  plugins: [],
  version: '1.0.0',
  apiKeySource: 'none',
};

describe('StreamJsonOutput', () => {
  // 【補足】連続した同じスナップショットでは init を 1 回しか出さないが、会話メッセージを挟んだ後の
  // スナップショットでは再び init を出す（ターン区切りとして利用者が使うため）。
  it('dedupes consecutive init frames but re-emits one for the next turn', () => {
    const { output, lines } = collect();
    const snapshotEvent = {
      kind: 'sessionSnapshot',
      snapshot,
    } as unknown as ThreadEvent;

    // initialize 与首轮提交前的两次快照只保留一帧。
    // （訳）initialize 時と最初のターン送信前の 2 回のスナップショットは、1 フレームだけ残す。
    output.handle(snapshotEvent);
    output.handle(snapshotEvent);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: 'system',
      subtype: 'init',
      session_id: 'sess-1',
      capabilities: [],
    });

    // 中间有会话消息后，下一轮的 init 照常发（1.1.80 每轮一帧）。
    // （訳）間にセッションのメッセージが挟まれば、次のターンの init は通常どおり出す
    // （1.1.80 ではターンごとに 1 フレーム）。
    output.handle({
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        message: { role: 'assistant', content: [] },
        uuid: 'u1',
        session_id: 'sess-1',
      },
    } as unknown as ThreadEvent);
    output.handle(snapshotEvent);
    const inits = lines.filter(
      (line) => JSON.parse(line).subtype === 'init',
    );
    expect(inits).toHaveLength(2);
  });

  // 【補足】内部通知（camelCase の artifactsChanged / hookDiagnostics）が、レガシー形式の
  // system フレーム（artifacts_update / hook_diagnostics、フィールドは snake_case）に変換され、
  // assistant メッセージより前の順序で出力されることを確認する。
  it('forwards artifacts and hook diagnostics notices as legacy frames', () => {
    const { output, lines } = collect();
    output.handle({
      kind: 'notice',
      notice: { kind: 'artifactsChanged', artifacts: [] },
    } as unknown as ThreadEvent);
    output.handle({
      kind: 'notice',
      notice: {
        kind: 'hookDiagnostics',
        snapshot: {
          readStatus: 'complete',
          checkedAt: '2026-01-01T00:00:00.000Z',
          diagnostics: [],
        },
      },
    } as unknown as ThreadEvent);
    // hook_diagnostics 压到首条会话消息之前，对齐 1.1.80 帧序。
    // （訳）hook_diagnostics は最初のセッションメッセージより前に出し、1.1.80 のフレーム順に合わせる。
    output.handle({
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        message: { role: 'assistant', content: [] },
        uuid: 'u1',
        session_id: 'sess-1',
      },
    } as unknown as ThreadEvent);

    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: 'system',
      subtype: 'artifacts_update',
      artifacts: [],
      session_id: 'sess-1',
    });
    expect(JSON.parse(lines[1]!)).toMatchObject({
      type: 'system',
      subtype: 'hook_diagnostics',
      read_status: 'complete',
      checked_at: '2026-01-01T00:00:00.000Z',
      diagnostics: [],
    });
    expect(JSON.parse(lines[2]!)).toMatchObject({ type: 'assistant' });
  });

  // 【補足】フックの開始などのライフサイクルイベントは出力量が多いため、オプトイン
  // （--include-hook-events）時だけ hook_started フレームとして出す。
  it('forwards hook lifecycle frames only when --include-hook-events is set', () => {
    const event = {
      kind: 'notice',
      notice: {
        kind: 'hookStarted',
        payload: {
          hook_id: 'h1',
          hook_name: 'SessionStart',
          hook_event: 'SessionStart',
        },
      },
    } as unknown as ThreadEvent;

    const off = collect();
    off.output.handle(event);
    expect(off.lines).toHaveLength(0);

    const on = collect({ includeHookEvents: true });
    on.output.handle(event);
    expect(on.lines).toHaveLength(1);
    expect(JSON.parse(on.lines[0]!)).toMatchObject({
      type: 'system',
      subtype: 'hook_started',
      hook_id: 'h1',
    });
  });

  // 【補足】入力として受け取ったユーザーメッセージを出力側にも返す（リプレイ）のは
  // --replay-user-messages 指定時のみ。返すときは isReplay: true と元の commandUuid を uuid に付ける。
  it('replays inbound user messages only when --replay-user-messages is set', () => {
    const event = {
      kind: 'messageReplay',
      commandUuid: 'u1',
      message: {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
    } as unknown as ThreadEvent;

    const off = collect();
    off.output.handle(event);
    expect(off.lines).toHaveLength(0);

    const on = collect({ replayUserMessages: true });
    on.output.handle(event);
    expect(on.lines).toHaveLength(1);
    expect(JSON.parse(on.lines[0]!)).toMatchObject({
      type: 'user',
      uuid: 'u1',
      session_id: 'sess-1',
      isReplay: true,
    });
  });

  // 【補足】role: user のメッセージのうち、ただのテキスト発言（エコー）は出さないが、
  // ツール実行結果（tool_result。LLM API の慣習で user ロールとして送られる）は出力する。
  it('gates plain user echo and keeps tool-result user frames', () => {
    const { output, lines } = collect();
    output.handle({
      kind: 'threadMessage',
      message: {
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        uuid: 'u1',
        session_id: 'sess-1',
      },
    } as unknown as ThreadEvent);
    output.handle({
      kind: 'threadMessage',
      message: {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
        },
        uuid: 'u2',
        session_id: 'sess-1',
      },
    } as unknown as ThreadEvent);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: 'user', uuid: 'u2' });
  });

  // 【補足】会話メッセージは出力し、commandLifecycle のような公開仕様に無い内部イベントは出さない。
  it('forwards session messages and ignores non-documented event kinds', () => {
    const { output, lines } = collect();
    output.handle({
      kind: 'threadMessage',
      message: {
        type: 'assistant',
        message: { role: 'assistant', content: [] },
        uuid: 'u1',
        session_id: 'sess-1',
      },
    } as unknown as ThreadEvent);
    output.handle({
      kind: 'commandLifecycle',
      commandUuid: 'c1',
      state: 'completed',
    } as unknown as ThreadEvent);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      type: 'assistant',
      session_id: 'sess-1',
    });
  });
});
