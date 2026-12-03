/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { HOST_ACTIONS, HostActionEventSchema } from '../sdk-message.js';

// 【補足】このファイルの役割: ホスト（IDE などの埋め込み先 UI）から CLI へ送られる
// 「回答に対する操作」イベント（type: 'feedback', subtype: 'action'。例: コピー、役に立った/立たなかった）
// の zod スキーマ HostActionEventSchema を検証するテスト。
// 本番では packages/harness/core/src/io/structured-io-reader.ts が標準入力の JSON 行を
// このスキーマで safeParse して受け付けるかを決めている。

describe('HostActionEventSchema', () => {
  // 【補足】有効なイベントの共通部分。as const はリテラル型（'feedback' など）のまま推論させる TS の構文
  // （Java の定数とは違い、値を型レベルでも固定する）。parent_result_uuid は操作対象の結果メッセージの uuid。
  const base = {
    type: 'feedback',
    subtype: 'action',
    uuid: '22222222-2222-4222-8222-222222222222',
    session_id: 'session-1',
    parent_result_uuid: '11111111-1111-4111-8111-111111111111',
  } as const;

  // 【補足】サポート対象の操作一覧を固定値で比較し（増減したらテストが落ちて気付ける）、
  // 各操作がスキーマを通ることを確認する。
  it('accepts every supported Host operation', () => {
    expect(HOST_ACTIONS).toEqual([
      'copy_text',
      'helpful',
      'not_helpful',
      'create_branch_task',
      'copy_markdown',
      'add_reply_to_task',
    ]);
    for (const action of HOST_ACTIONS) {
      expect(HostActionEventSchema().parse({ ...base, action })).toMatchObject({
        type: 'feedback',
        subtype: 'action',
        action,
      });
    }
  });

  // 【補足】未知の操作名と、余分なフィールドの両方を拒否することを確認する。
  // スキーマが .strict() なので、定義外のキーがあると parse が例外を投げる。
  it('rejects unknown operations and additional fields', () => {
    expect(() =>
      HostActionEventSchema().parse({ ...base, action: 'unknown_action' }),
    ).toThrow();
    expect(() =>
      HostActionEventSchema().parse({
        ...base,
        action: 'copy_text',
        arbitrary: 'not accepted',
      }),
    ).toThrow();
  });

  // 【補足】z.guid() は「8-4-4-4-12 桁の 16 進数」という形だけを見る緩いチェックで、
  // RFC 4122 のバージョン桁・バリアント桁は問わない。例の '1111...-1111-1111-...' は
  // バリアント桁（4 グループ目の先頭）が RFC に合わないが、ホストがこうした GUID を送っても
  // 受け入れられることを確認する（厳密な z.uuid() だと弾かれる）。
  it('accepts version-less GUIDs in uuid and parent_result_uuid', () => {
    const guid = '11111111-1111-1111-1111-111111111111';
    expect(
      HostActionEventSchema().safeParse({
        ...base,
        action: 'copy_text',
        uuid: guid,
      }).success,
    ).toBe(true);
    expect(
      HostActionEventSchema().safeParse({
        ...base,
        action: 'copy_text',
        parent_result_uuid: guid,
      }).success,
    ).toBe(true);
  });

  // 【補足】最後のグループが 1 桁足りない壊れた ID は、uuid / parent_result_uuid のどちらでも拒否する。
  it('rejects malformed uuid and parent_result_uuid', () => {
    const malformed = '11111111-1111-1111-1111-11111111111';
    expect(
      HostActionEventSchema().safeParse({
        ...base,
        action: 'copy_text',
        uuid: malformed,
      }).success,
    ).toBe(false);
    expect(
      HostActionEventSchema().safeParse({
        ...base,
        action: 'copy_text',
        parent_result_uuid: malformed,
      }).success,
    ).toBe(false);
  });
});
