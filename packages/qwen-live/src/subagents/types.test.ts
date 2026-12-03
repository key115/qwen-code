/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_SUBAGENTS_CONTROL_BYTES,
  parseSubagentsSnapshot,
  parseSubagentsControlRequest,
  parseSubagentsControlResult,
} from './types.js';

// 【補足】このファイルの役割: src/subagents/types.ts の実行時検証関数
// （parseSubagentsSnapshot / parseSubagentsControlRequest / parseSubagentsControlResult）のテスト。
// これらは daemon と Live Host（デスクトップ UI）の間でやり取りする JSON を受信時に検証し、
// 形が不正なら undefined を返して捨てる。TypeScript の型は実行時に消える（Java のように
// 実行時の型チェックが無い）ため、外部から来たデータはこうした手書きの検証が必要になる。

// 【補足】検証を通る最小限の正常なタスク／スナップショット。各テストはこれをスプレッド構文
// （{ ...task, kind: ... }）でコピーしつつ 1 項目だけ壊して、拒否されることを確かめる。
const task = {
  id: 'job:1',
  kind: 'harness',
  status: 'running',
  title: 'Task',
  request: 'Request',
  createdAt: 0,
  updatedAt: 0,
  activity: '',
  output: '',
  events: [],
};
const snapshot = {
  revision: 1,
  omitted: 0,
  counts: {
    running: 1,
    completed: 0,
    needsAttention: 0,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
  },
  tasks: [task],
};
describe('subagent snapshot identity and value validation', () => {
  // 【補足】列挙値の項目に配列（['harness'] など）が来た場合に、String(['harness']) === 'harness'
  // のような暗黙変換で通ってしまわないこと、同じ id のタスクが重複したら拒否することを確認する。
  it('rejects coerced enums and duplicate task ids', () => {
    expect(parseSubagentsSnapshot(snapshot)).toBeDefined();
    for (const invalid of [
      { ...task, kind: ['harness'] },
      { ...task, notification: ['delivered'] },
      { ...task, events: [{ at: 0, text: 'x', kind: ['status'] }] },
    ])
      expect(
        parseSubagentsSnapshot({ ...snapshot, tasks: [invalid] }),
      ).toBeUndefined();
    expect(
      parseSubagentsSnapshot({
        ...snapshot,
        tasks: [task, { ...task, title: 'Other task' }],
      }),
    ).toBeUndefined();
  });
});

describe('subagent management contracts', () => {
  // 【補足】権限承認（permission）の説明文は最大 4096 文字。さらに説明が切り詰められている
  // （titleTruncated: true）場合は「許可（allow）」の選択肢を出してはいけない。ユーザーが内容を
  // 全部読めないまま許可するのを防ぐ安全策。titleTruncated に文字列 'true' が来るのも拒否する。
  it('bounds approval descriptions and never offers Allow for incomplete descriptions', () => {
    const permission = {
      requestHandle: 'req:1',
      title: 'x'.repeat(4096),
      titleTruncated: true,
      choices: [{ decision: 'deny', scope: 'once' }],
    };
    const response = (value: unknown) => ({
      type: 'page',
      page: { snapshot, offset: 0, total: 1, unassignedPermissions: [value] },
    });
    expect(parseSubagentsControlResult(response(permission))).toBeDefined();
    expect(
      parseSubagentsControlResult(
        response({ ...permission, title: 'x'.repeat(4097) }),
      ),
    ).toBeUndefined();
    expect(
      parseSubagentsControlResult(
        response({
          ...permission,
          choices: [{ decision: 'allow', scope: 'once' }],
        }),
      ),
    ).toBeUndefined();
    expect(
      parseSubagentsControlResult(
        response({ ...permission, titleTruncated: 'true' }),
      ),
    ).toBeUndefined();
  });

  // 【補足】UI から daemon への操作要求（list / stop / permission）は、決められたフィールドだけを
  // 正確な形で受け付ける。空や長すぎる taskId（129 文字）、余計なフィールド（all: true）、
  // 負数・小数の offset、未提供の決定種別（'always'）、配列化された action などはすべて拒否する。
  it('accepts only exact bounded action fields and offered decision types', () => {
    for (const action of [
      { action: 'list' },
      { action: 'list', offset: 32, selectedId: 'job:1' },
      { action: 'stop', taskId: 'job:1' },
      { action: 'permission', requestHandle: 'req:1', decision: 'allow' },
    ])
      expect(parseSubagentsControlRequest(action)).toEqual(action);
    for (const action of [
      { action: 'stop', taskId: '' },
      { action: 'stop', taskId: 'x'.repeat(129) },
      { action: 'stop', taskId: 'job:1', all: true },
      { action: 'list', offset: -1 },
      { action: 'list', offset: 1.5 },
      { action: 'permission', requestHandle: 'req:1', decision: 'always' },
      { action: ['stop'], taskId: 'job:1' },
    ])
      expect(parseSubagentsControlRequest(action)).toBeUndefined();
  });

  // 【補足】daemon から UI への応答（page / error / outcome）の検証。正常系に加えて、
  // offset が total 以上、canStop が文字列、未知の stopReason、負の省略件数、長すぎる backend 名、
  // 未知の scope、未定義のエラーコード、taskId/requestHandle 欠落の outcome、
  // 全体サイズが MAX_SUBAGENTS_CONTROL_BYTES 超過、をそれぞれ拒否することを確認する。
  it('validates selected detail, permissions, paging and owned results', () => {
    const result = {
      type: 'page',
      page: {
        snapshot,
        offset: 32,
        total: 40,
        selected: {
          ...task,
          canStop: false,
          stopReason: 'stopping',
          permissions: [
            {
              requestHandle: 'req:1',
              title: 'Write file',
              choices: [
                { decision: 'allow', scope: 'once' },
                { decision: 'deny', scope: 'once' },
              ],
            },
          ],
          permissionsOmitted: 1,
        },
      },
    };
    expect(parseSubagentsControlResult(result)).toEqual(result);
    expect(
      parseSubagentsControlResult({
        ...result,
        page: {
          ...result.page,
          unassignedPermissions: [
            {
              requestHandle: 'req:other',
              title: 'External approval',
              choices: [],
            },
          ],
        },
      }),
    ).toBeDefined();
    for (const bad of [
      { ...result, page: { ...result.page, offset: 40 } },
      {
        ...result,
        page: { ...result.page, selected: { ...task, canStop: 'yes' } },
      },
      {
        ...result,
        page: {
          ...result.page,
          selected: { ...task, stopReason: 'cancel_all' },
        },
      },
      { ...result, page: { ...result.page, unassignedPermissionsOmitted: -1 } },
      {
        ...result,
        page: {
          ...result.page,
          unassignedPermissions: [
            {
              requestHandle: 'req:long',
              title: 'Request',
              backend: 'x'.repeat(257),
              choices: [],
            },
          ],
        },
      },
      {
        ...result,
        page: {
          ...result.page,
          selected: {
            ...task,
            permissions: [
              {
                requestHandle: 'req:1',
                title: 'Bad',
                choices: [{ decision: 'allow', scope: 'all' }],
              },
            ],
          },
        },
      },
      { type: 'error', code: 'raw_backend_error' },
      { type: 'outcome', outcome: 'stopped' },
      { type: 'outcome', outcome: ['stopped'], taskId: 'job:1' },
      { type: 'outcome', outcome: 'allowed', requestHandle: '' },
      { ...result, extra: 'x'.repeat(MAX_SUBAGENTS_CONTROL_BYTES + 1) },
    ])
      expect(parseSubagentsControlResult(bad)).toBeUndefined();
    expect(
      parseSubagentsControlResult({
        type: 'outcome',
        outcome: 'stopped',
        taskId: 'job:1',
      }),
    ).toBeDefined();
    expect(
      parseSubagentsControlResult({
        type: 'outcome',
        outcome: 'allowed',
        requestHandle: 'req:1',
      }),
    ).toBeDefined();
  });
});
