/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: response-groups.ts の単体テスト。
// - splitForCompaction(): 履歴を「要約に回す古い部分（summaryHistory）」と
//   「そのまま残す最新の応答グループ（preservedMessages）」に分ける。
// - canPreserveResponseGroup(): 残そうとする区間に「結果の無い古いツール呼び出し」が含まれないか判定する。
// どちらも本番では fork-compact.ts から呼ばれる。分割位置を誤ると、tool_use と tool_result のペアが
// 要約側と保持側に引き裂かれて API エラーになったり、最新の作業文脈が要約で失われたりする。

import { describe, expect, it } from 'vitest';
import {
  canPreserveResponseGroup,
  splitForCompaction,
} from './response-groups.js';
import { makeAssistant, makeUser } from './test-helpers.js';
import type { AssistantMessage, Message } from './message-types.js';

// 【補足】応答グループ ID（responseGroupId）付きで、ツール呼び出し（tool_use、ID=call）を 1 つ持つ
// assistant メッセージを作るヘルパー。{ ...obj, key: v } はスプレッド構文によるコピー＋上書き。
function assistant(group: string, call: string): AssistantMessage {
  return {
    ...makeAssistant([{ type: 'tool_use', id: call, name: 'Read', input: {} }]),
    responseGroupId: group,
  };
}

// 【補足】テスト用の 10 件の履歴 M1〜M10（配列インデックスは 0〜9）。
// 応答グループは r1(M2)・r2(M4)・r3(M6)・r4(M9) の 4 つで、各ツール呼び出し t1〜t4 の結果が直後に続く。
// M8 はツール結果ではない普通のユーザー入力。最新の応答グループは M9（r4）から末尾まで。
function tenMessages(): Message[] {
  return [
    makeUser('M1'),
    assistant('r1', 't1'),
    makeUser([{ type: 'tool_result', tool_use_id: 't1', content: 'M3' }]),
    assistant('r2', 't2'),
    makeUser([{ type: 'tool_result', tool_use_id: 't2', content: 'M5' }]),
    assistant('r3', 't3'),
    makeUser([{ type: 'tool_result', tool_use_id: 't3', content: 'M7' }]),
    makeUser('M8'),
    assistant('r4', 't4'),
    makeUser([{ type: 'tool_result', tool_use_id: 't4', content: 'M10' }]),
  ];
}

// 【補足】分割位置の決め方（最新応答の先頭で切る）と、識別情報が欠けたときの安全側の振る舞いを検証する。
describe('splitForCompaction', () => {
  // 【補足】基本ケース: 最新応答 r4 の開始位置（M9）で切り、M1〜M8 を要約、M9〜M10 を保持する。
  it('summarizes M1-M8 and keeps the complete M9-M10 response group', () => {
    const messages = tenMessages();
    expect(splitForCompaction(messages)).toEqual({
      summaryHistory: messages.slice(0, 8),
      preservedMessages: messages.slice(8),
    });
  });

  // 【補足】M1〜M7 までの途中時点のスナップショット（バックグラウンド圧縮などで取られるもの）では、
  // 最後の user ロール（M7）ではなく最新応答 r3（M6）の先頭で切り、M1〜M5 が要約側になることを確認する。
  it('cuts the M7 background snapshot at M5, not at the last user role', () => {
    const messages = tenMessages().slice(0, 7);
    expect(splitForCompaction(messages)).toEqual({
      summaryHistory: messages.slice(0, 5),
      preservedMessages: messages.slice(5),
    });
  });

  // 【補足】同じ応答 r4 に属するテキストブロックのレコードを M9 の前に挿入し、さらにプロバイダーの
  // メッセージ ID を全部空にしても、responseGroupId で束ねて応答全体（挿入したブロックも含む）を保持側に
  // 入れることを確認する。uuid が異なる＝別レコードでも同じグループとして扱われることも確認している。
  it('keeps every block of a response even with empty or repeated provider IDs', () => {
    const messages = tenMessages();
    const latest = messages[8] as AssistantMessage;
    const text = {
      ...makeAssistant([{ type: 'text', text: 'M9 text' }]),
      responseGroupId: latest.responseGroupId,
    };
    for (const message of messages) {
      if (message.type === 'assistant') message.message.id = '';
    }
    messages.splice(8, 0, text);
    const result = splitForCompaction(messages);
    expect(result.summaryHistory).toEqual(messages.slice(0, 8));
    expect(result.preservedMessages).toEqual(messages.slice(8));
    expect(text.uuid).not.toBe(latest.uuid);
  });

  // 【補足】ツール呼び出しの無いテキストだけの最新応答 r5 と、その後のユーザー入力が保持されることを確認する。
  it('preserves a latest plain-text response and all following user input', () => {
    const messages = tenMessages();
    const reply = {
      ...makeAssistant([{ type: 'text', text: 'done' }]),
      responseGroupId: 'r5',
    };
    const user = makeUser('follow-up');
    messages.push(reply, user);
    expect(splitForCompaction(messages).preservedMessages).toEqual([
      reply,
      user,
    ]);
  });

  // 【補足】responseGroupId を持たない旧形式（legacy）のレコードでも、requestId → プロバイダー ID の順で
  // 応答を識別できることを確認する。前半は requestId、delete 後の後半はプロバイダーのメッセージ ID で区別している。
  it('uses request and provider IDs for legacy rows', () => {
    const first = makeAssistant([{ type: 'text', text: 'first' }]);
    first.requestId = 'local-old-1';
    const last = makeAssistant([{ type: 'text', text: 'last' }]);
    last.requestId = 'local-old-2';
    expect(splitForCompaction([first, last]).preservedMessages).toEqual([last]);
    delete first.requestId;
    delete last.requestId;
    expect(splitForCompaction([first, last]).preservedMessages).toEqual([last]);
  });

  // 【補足】画面表示用の仮想メッセージ（isVirtual）や API エラー表示用メッセージ（isApiErrorMessage）は
  // モデルの実際の応答ではないので、新しい応答境界として扱わない（保持区間は M9 からのまま）ことを確認する。
  it('does not create a response boundary for virtual or API-error rows', () => {
    const messages = tenMessages();
    const virtual = {
      ...makeAssistant([{ type: 'text', text: 'display' }]),
      isVirtual: true,
    };
    const error = {
      ...makeAssistant([{ type: 'text', text: 'error' }]),
      isApiErrorMessage: true,
    };
    messages.push(virtual, error);
    expect(splitForCompaction(messages).preservedMessages).toEqual(
      messages.slice(8),
    );
  });

  // 【補足】応答が 1 つしかなければ要約対象は無く、summaryHistory が空になる。
  // 呼び出し側はこれを見て全体要約のフォールバックに切り替える。
  it('keeps all messages when only the latest response exists', () => {
    const messages = tenMessages().slice(0, 3);
    expect(splitForCompaction(messages)).toEqual({
      summaryHistory: [],
      preservedMessages: messages,
    });
  });

  // 【補足】応答の識別情報（responseGroupId / requestId / プロバイダー ID）がすべて無い assistant が
  // 1 件でもあれば、推測で切らずに全体を保持側に回す（安全側に倒す）ことを確認する。
  it('does not guess a boundary for legacy assistant records without any response identity', () => {
    const messages = tenMessages();
    const old = messages[1] as AssistantMessage;
    delete old.responseGroupId;
    old.message.id = '';
    expect(splitForCompaction(messages)).toEqual({
      summaryHistory: [],
      preservedMessages: messages,
    });
  });
});

// 【補足】保持しようとする区間に「圧縮前に結果を見たが、区間内に結果が無い」ツール呼び出しが
// 含まれていないかの判定を検証する。第 2 引数 Set は圧縮前に結果を処理済みのツール呼び出し ID。
describe('canPreserveResponseGroup', () => {
  // 【補足】呼び出し t4 とその結果が区間内でペアになっていれば、t4 が処理済みでも保持してよい（true）。
  // 「budgeted」はツール結果の容量制限（tool-result-budget）で結果が置き換えられた場合を指す。
  it('keeps a complete call/result pair even after its result was budgeted', () => {
    const group = tenMessages().slice(8);
    expect(canPreserveResponseGroup(group, new Set(['t4']))).toBe(true);
  });

  // 【補足】処理済みの古い呼び出し 'old' の結果が区間内に無ければ false。新しい呼び出しと混在した
  // グループでも 1 つでも該当すれば false。'new' だけなら（処理済みでないので）true。
  it('rejects an old call without its result, including a partly stale multi-call group', () => {
    const call = assistant('r4', 'old');
    const fresh = assistant('r4', 'new');
    expect(canPreserveResponseGroup([call], new Set(['old']))).toBe(false);
    expect(canPreserveResponseGroup([call, fresh], new Set(['old']))).toBe(
      false,
    );
    expect(canPreserveResponseGroup([fresh], new Set(['old']))).toBe(true);
  });
});
