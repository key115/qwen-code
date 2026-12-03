/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resume replay rules for subtyped user records: U-32 steering
 * (mid_turn_user_message) replays as a real user row, side-band records
 * (goal_runtime, cron) stay out of the transcript, and a replayed functionCall
 * carries its arguments for ink's inline args row.
 *
 * 日本語
 * サブタイプ付きユーザー記録をセッション再開（resume）時にリプレイするときのルールを検証する:
 * U-32 のステアリング（ターン途中にユーザーが送る追加指示 mid_turn_user_message）は本物のユーザー行として
 * 再現し、サイドバンド記録（goal_runtime や cron など、ユーザーが打ったのではない内部的な記録）は
 * トランスクリプトに出さない。また、リプレイされた functionCall（ツール呼び出し）は、ink のインライン
 * 引数行に表示するための引数を保持する。
 */

// 【補足】このファイルの役割: transcript-adapter.ts の transcriptToEvents() の単体テスト。
// この関数は保存済みセッションの JSONL（1 行 1 JSON の記録）を読み、ライブ実行時と同じ
// OpenTuiStreamEvent の列（user / text / tool-start / tool-end / done など）に変換する。
// 再開した画面が、元のセッションの表示と同じになることを保証するのが目的。

import { describe, it, expect } from 'vitest';
import { transcriptToEvents } from './transcript-adapter.js';
import { MID_TURN_USER_MESSAGE_PREFIX } from '../../utils/midTurnUserMessage.js';

// 【補足】サブタイプ付きユーザー記録の JSONL 1 行を作るヘルパー（表示用テキスト displayText 付き）。
function userLine(subtype: string, text: string): string {
  return JSON.stringify({
    type: 'user',
    subtype,
    message: { role: 'user', parts: [{ text }] },
    systemPayload: { displayText: text },
  });
}

describe('transcriptToEvents subtyped user records', () => {
  // 【補足】ターン途中の追加指示が、再開後も通常のユーザー発言として表示されること。
  it('replays a mid_turn_user_message (U-32 steering) as a user event', () => {
    const events = transcriptToEvents(
      [
        userLine('mid_turn_user_message', 'STEER_CANARY_ONE'),
        JSON.stringify({ type: 'done' }),
      ].join('\n'),
    );
    expect(events).toEqual([
      { type: 'user', text: 'STEER_CANARY_ONE' },
      { type: 'done' },
    ]);
  });

  // 【補足】`@a.ts` のようなファイル参照は、送信時にファイル本文へ展開されて parts に入る。
  // 再開時には展開後の長い本文ではなく、ユーザーが実際に打った displayText を表示すること。
  it('replays the typed displayText, not the @-expanded parts (U-32)', () => {
    const line = JSON.stringify({
      type: 'user',
      subtype: 'mid_turn_user_message',
      message: {
        role: 'user',
        parts: [
          { text: 'steer me' },
          { text: '--- Content from a.ts ---\nFILE BODY' },
        ],
      },
      systemPayload: { displayText: 'steer me @a.ts' },
    });
    const events = transcriptToEvents(
      [line, JSON.stringify({ type: 'done' })].join('\n'),
    );
    expect(events).toEqual([
      { type: 'user', text: 'steer me @a.ts' },
      { type: 'done' },
    ]);
  });

  // 【補足】画像だけの追加指示（テキストが空）は、内部用の接頭辞ではなく
  // '[User message with attachments]' というプレースホルダーとして表示すること。
  it('renders an image-only steer as the attachment placeholder (R1-61)', () => {
    const line = JSON.stringify({
      type: 'user',
      subtype: 'mid_turn_user_message',
      message: {
        role: 'user',
        parts: [{ text: MID_TURN_USER_MESSAGE_PREFIX }],
      },
      systemPayload: {
        displayText: '',
        attachmentReferences: [{ type: 'image', mimeType: 'image/png' }],
      },
    });
    const events = transcriptToEvents(
      [line, JSON.stringify({ type: 'done' })].join('\n'),
    );
    expect(events).toEqual([
      { type: 'user', text: '[User message with attachments]' },
      { type: 'done' },
    ]);
  });

  // 【補足】displayText を持たない古い形式（legacy）の記録では、parts のテキストにフォールバックすること。
  it('falls back to the parts text when a record carries no displayText', () => {
    const line = JSON.stringify({
      type: 'user',
      subtype: 'mid_turn_user_message',
      message: { role: 'user', parts: [{ text: 'legacy steer' }] },
    });
    const events = transcriptToEvents(
      [line, JSON.stringify({ type: 'done' })].join('\n'),
    );
    expect(events).toEqual([
      { type: 'user', text: 'legacy steer' },
      { type: 'done' },
    ]);
  });

  // 【補足】goal_runtime・cron のような内部生成のユーザー記録は表示しないこと（ユーザーが打っていないため）。
  it('still skips side-band subtyped user records', () => {
    const events = transcriptToEvents(
      [
        userLine('goal_runtime', 'goal tick'),
        userLine('cron', 'scheduled prompt'),
        JSON.stringify({ type: 'done' }),
      ].join('\n'),
    );
    expect(events).toEqual([{ type: 'done' }]);
  });
});

describe('transcriptToEvents resumed tool calls', () => {
  // 【補足】call はモデルのツール呼び出し（functionCall）記録、result はその結果記録の JSONL 1 行を作る。
  const call = (id: string, name: string, args: unknown) =>
    JSON.stringify({
      type: 'assistant',
      message: { role: 'model', parts: [{ functionCall: { id, name, args } }] },
    });
  const result = (id: string) =>
    JSON.stringify({ type: 'tool_result', toolCallResult: { callId: id } });

  // 【補足】引数のあるツール呼び出しは tool-args イベント（JSON 文字列化した引数）付きで再現され、
  // 引数が空のもの（list_directory {}）は tool-args を出さないことを確認する。
  it("replays the arguments for ink's inline args row", () => {
    const events = transcriptToEvents(
      [
        call('c1', 'edit', { file_path: 'a.ts' }),
        result('c1'),
        call('c2', 'list_directory', {}),
        result('c2'),
      ].join('\n'),
    );
    // ink's resume placeholder records `args` for the same row, so a resumed
    // session shows what the live one did — and a call without arguments
    // carries no row at all.
    //
    // 日本語
    // ink の再開用プレースホルダーも同じ行に `args` を記録するので、再開したセッションでもライブ時と同じ
    // 内容が表示される。そして引数のない呼び出しには引数行自体が付かない。
    expect(events).toEqual([
      { type: 'tool-start', id: 'c1', tool: 'edit', title: 'edit' },
      { type: 'tool-args', id: 'c1', args: '{"file_path":"a.ts"}' },
      { type: 'tool-end', id: 'c1', success: true, summary: 'ok' },
      {
        type: 'tool-start',
        id: 'c2',
        tool: 'list_directory',
        title: 'list_directory',
      },
      { type: 'tool-end', id: 'c2', success: true, summary: 'ok' },
      { type: 'done' },
    ]);
  });

  // 【補足】Code Mode（モデルが書いたコードの中から内部的に呼ばれたツール）の結果記録
  // （subtype: code_mode_tool_result）はリプレイ時に表示せず、外側の呼び出しの結果だけを出すこと。
  it('skips internal Code Mode results during resume replay', () => {
    const events = transcriptToEvents(
      [
        JSON.stringify({
          type: 'tool_result',
          subtype: 'code_mode_tool_result',
          toolCallResult: {
            callId: 'outer:code:1',
            status: 'success',
            resultDisplay: 'internal result',
          },
        }),
        JSON.stringify({
          type: 'tool_result',
          toolCallResult: { callId: 'outer', status: 'success' },
        }),
      ].join('\n'),
    );
    expect(events).toEqual([
      { type: 'tool-end', id: 'outer', success: true, summary: 'ok' },
      { type: 'done' },
    ]);
  });
});

describe('transcriptToEvents assistant timestamps (#76)', () => {
  const RECORDED = '2026-09-18T07:05:09.000Z';

  // 【補足】アシスタント応答記録の JSONL 1 行を作る。extra で timestamp などを追加できる。
  function assistantLine(
    parts: Array<Record<string, unknown>>,
    extra: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', parts },
      ...extra,
    });
  }

  // 【補足】1 行の記録 + done 記録をまとめて transcriptToEvents に通すヘルパー。
  function replay(line: string) {
    return transcriptToEvents(
      [line, JSON.stringify({ type: 'done' })].join('\n'),
    );
  }

  // 【補足】記録の時刻（timestamp）は、最初の本文テキストイベントにだけ付けること。
  // 思考（thought）部分や 2 つ目以降のテキストには付けない。
  it('stamps the first text run of the record, and only that one', () => {
    // A leading thought must not consume the stamp: ink puts the clock label
    // above the assistant message, not above the reasoning block.
    // 先頭の思考ブロックが時刻を使ってしまってはいけない。ink は時刻ラベルを推論ブロックの上ではなく、
    // アシスタントのメッセージの上に表示するため。
    const events = replay(
      assistantLine(
        [
          { thought: true, text: 'READING' },
          { text: 'FIRST' },
          { text: 'SECOND' },
        ],
        { timestamp: RECORDED },
      ),
    );
    expect(events).toEqual([
      { type: 'thinking', delta: 'READING' },
      { type: 'thinking-end' },
      { type: 'text', delta: 'FIRST', timestamp: Date.parse(RECORDED) },
      { type: 'text', delta: 'SECOND' },
      { type: 'done' },
    ]);
  });

  // 【補足】timestamp が無い、または日付として解釈できない場合は、時刻を付けないこと（NaN を付けない）。
  it('leaves text events unstamped when the record has no usable time', () => {
    expect(replay(assistantLine([{ text: 'FIRST' }]))).toEqual([
      { type: 'text', delta: 'FIRST' },
      { type: 'done' },
    ]);
    expect(
      replay(assistantLine([{ text: 'FIRST' }], { timestamp: 'not-a-date' })),
    ).toEqual([{ type: 'text', delta: 'FIRST' }, { type: 'done' }]);
  });
});
