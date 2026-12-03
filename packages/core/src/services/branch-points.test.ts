/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import type { ChatRecord } from './chatRecordingService.js';
import {
  resolveBranchPoints,
  resolveCompletedTurnBranchCandidateFromRecords,
  type BranchPoint,
} from './branch-points.js';

// 【補足】このファイルの役割: branch-points.ts の単体テスト。
// 「分岐点（branch point）」とは、セッション記録（ChatRecord の列、親子関係は parentUuid で連結）の中で
// 会話をフォーク（分岐・複製）してよい安全な位置のこと。条件は「ターンが完全に終わっている」こと:
//   - そのターンで発行したツール呼び出し（functionCall）がすべて対応する結果（functionResponse）で閉じている
//   - 最後のツール結果の後に、可視テキストを持つアシスタント応答がちょうど 1 つある
// 記録側（chatRecordingService.ts）はターン完了時に resolveCompletedTurnBranchCandidateFromRecords() で判定し、
// 'branch_checkpoint' の system レコードを書く。読み取り側（sessionService.ts など）は resolveBranchPoints() で
// チェックポイントを記録と同じ規則で再検証し、一致したものだけを信用する。
// ここでは正常系に加え、ツール呼び出しの未完了・不一致・重複 ID・壊れたペイロードなど、
// 「分岐点として採用してはいけない」ケースを網羅的に検証する（誤って採用するとフォーク後の会話が壊れるため）。

// 【補足】テスト用の ChatRecord を作るヘルパー。type に応じて provenance（出所: 実ユーザー入力／モデル出力／
// ツール結果／システム）と message.role（assistant なら 'model'、それ以外は 'user'）を自動で決める。
// parentUuid で前のレコードとつなぎ、会話のチェーンを表現する。
function record(
  uuid: string,
  parentUuid: string | null,
  type: ChatRecord['type'],
  parts: NonNullable<ChatRecord['message']>['parts'] = [],
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId: '00000000-0000-4000-8000-000000000001',
    timestamp: '2026-07-30T00:00:00.000Z',
    type,
    provenance:
      type === 'user'
        ? 'real_user'
        : type === 'assistant'
          ? 'assistant_output'
          : type === 'tool_result'
            ? 'tool_result'
            : 'system',
    cwd: '/workspace',
    version: 'test',
    message: { role: type === 'assistant' ? 'model' : 'user', parts },
  };
}

// 【補足】subtype='branch_checkpoint' の system レコードを作るヘルパー。
// parentUuid: 直前のレコード、assistantRecordUuid: そのターンの最終応答、
// startExclusiveRecordUuid: ターン開始の直前レコード（null はトランスクリプト先頭から）。
function checkpoint(
  uuid: string,
  parentUuid: string,
  assistantRecordUuid: string,
  startExclusiveRecordUuid: string | null = null,
): ChatRecord {
  return {
    ...record(uuid, parentUuid, 'system'),
    subtype: 'branch_checkpoint',
    systemPayload: {
      v: 1,
      startExclusiveRecordUuid,
      assistantRecordUuid,
    },
  };
}

// 【補足】resolveBranchPoints() は「チェックポイント uuid → 分岐点」の Map を返す。その最初の 1 件だけを取り出す。
function resolveSingle(records: ChatRecord[]): BranchPoint | undefined {
  return resolveBranchPoints(records).values().next().value;
}

describe('branch points', () => {
  // 【補足】Code Mode（モデルが exec ツールでスクリプトを実行し、その中から read_file などを呼ぶ方式）のターン。
  // 内部で呼ばれたツールの結果は subtype='code_mode_tool_result' として記録されるが、これはモデルが直接発行した
  // 呼び出しではないので、未対応の結果（孤立したレスポンス）扱いしてはいけない。
  // 外側の exec 呼び出しと結果が閉じ、最後に 'answer' があれば分岐候補になり、チェックポイントからも復元できる。
  it('creates and recovers checkpoints for turns with internal Code Mode evidence', () => {
    const records = [
      record('calls', null, 'assistant', [
        { functionCall: { id: 'outer', name: 'exec', args: {} } },
      ]),
      ...[
        ['nested-read', 'read_file'],
        ['nested-goal', 'get_goal'],
      ].map(
        ([id, name], index): ChatRecord => ({
          ...record(id, index === 0 ? 'calls' : 'nested-read', 'tool_result', [
            {
              functionResponse: { id, name, response: { output: 'internal' } },
            },
          ]),
          subtype: 'code_mode_tool_result',
          provenance: name === 'get_goal' ? 'goal_runtime' : 'tool_result',
        }),
      ),
      record('outer-result', 'nested-goal', 'tool_result', [
        {
          functionResponse: {
            id: 'outer',
            name: 'exec',
            response: { output: 'ok' },
          },
        },
      ]),
      record('answer', 'outer-result', 'assistant', [{ text: 'done' }]),
    ];
    expect(
      resolveCompletedTurnBranchCandidateFromRecords({
        records,
        startExclusiveRecordUuid: null,
        pendingCallsAtStart: [],
      }),
    ).toEqual({
      startExclusiveRecordUuid: null,
      endInclusiveRecordUuid: 'answer',
      assistantRecordUuid: 'answer',
    });
    expect(
      resolveSingle([...records, checkpoint('c1', 'answer', 'answer')]),
    ).toMatchObject({ checkpointUuid: 'c1', assistantRecordUuid: 'answer' });
  });
  // 【補足】最も単純な正常系: ユーザー質問 → テキスト応答 → チェックポイント。全フィールドが期待どおりに復元される。
  it('resolves a durable checkpoint for a completed text turn', () => {
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);

    expect(
      resolveSingle([user, assistant, checkpoint('c1', 'a1', 'a1')]),
    ).toEqual({
      startExclusiveRecordUuid: null,
      endInclusiveRecordUuid: 'a1',
      assistantRecordUuid: 'a1',
      checkpointUuid: 'c1',
    });
  });

  // 【補足】parts 配列に null が混ざっていても（古い／破損した記録を想定）、それを無視して判定できること。
  // `as unknown as Part[]` は型チェックを意図的にすり抜けて不正なデータを作るための二段キャスト。
  it('accepts a closed tool loop with null transcript parts', () => {
    const records = [
      record('u1', null, 'user', [{ text: 'question' }]),
      record('a-tool', 'u1', 'assistant', [
        null,
        { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
      ] as unknown as Part[]),
      record('tool', 'a-tool', 'tool_result', [
        null,
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'ok' },
          },
        },
      ] as unknown as Part[]),
      record('a-final', 'tool', 'assistant', [
        null,
        { text: 'done' },
      ] as unknown as Part[]),
    ];

    expect(
      resolveSingle([...records, checkpoint('c1', 'a-final', 'a-final')])
        ?.assistantRecordUuid,
    ).toBe('a-final');
  });

  // 【補足】分岐点として拒否すべきパターンの表形式テスト（'$name' に各行の name が入る）:
  //   - ツール呼び出しに結果が無い（ぶら下がり）
  //   - 結果の id が呼び出しと一致しない
  //   - id が無く name だけで、同名の呼び出しが 2 つあり対応が曖昧
  //   - 呼び出しの無い結果（孤立）
  //   - ターン内に可視のアシスタント応答が 2 つ
  //   - 思考（thought）だけで可視テキストの無い応答
  // いずれもチェックポイントを付けても resolveBranchPoints() は空の Map を返す。
  it.each([
    {
      name: 'a dangling tool call',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a1', 'u1', 'assistant', [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ]),
      ],
    },
    {
      name: 'a mismatched tool response',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a-tool', 'u1', 'assistant', [
          { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
        ]),
        record('tool', 'a-tool', 'tool_result', [
          {
            functionResponse: {
              id: 'wrong-id',
              name: 'read_file',
              response: {},
            },
          },
        ]),
        record('a1', 'tool', 'assistant', [{ text: 'done' }]),
      ],
    },
    {
      name: 'an ambiguous name-only response',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a-tool', 'u1', 'assistant', [
          { functionCall: { name: 'read_file', args: { path: 'a' } } },
          { functionCall: { name: 'read_file', args: { path: 'b' } } },
        ]),
        record('tool', 'a-tool', 'tool_result', [
          {
            functionResponse: {
              name: 'read_file',
              response: {},
            },
          },
        ]),
        record('a1', 'tool', 'assistant', [{ text: 'done' }]),
      ],
    },
    {
      name: 'an orphan tool response',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('tool', 'u1', 'tool_result', [
          {
            functionResponse: {
              id: 'ghost',
              name: 'read_file',
              response: {},
            },
          },
        ]),
        record('a1', 'tool', 'assistant', [{ text: 'done' }]),
      ],
    },
    {
      name: 'two visible assistants',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a1', 'u1', 'assistant', [{ text: 'first' }]),
        record('a2', 'a1', 'assistant', [{ text: 'second' }]),
      ],
    },
    {
      name: 'a thought-only assistant',
      records: () => [
        record('u1', null, 'user', [{ text: 'question' }]),
        record('a1', 'u1', 'assistant', [{ thought: true, text: 'internal' }]),
      ],
    },
  ])('rejects $name', ({ records: makeRecords }) => {
    const records = makeRecords();
    const end = records.at(-1)!.uuid;
    expect(
      resolveBranchPoints([...records, checkpoint('c1', end, end)]),
    ).toEqual(new Map());
  });

  // 【補足】過去に（クラッシュ等で）結果の無いツール呼び出しが残っていても、それ以降のターンは分岐点になれること。
  // c1 は区間が先頭から（startExclusive=null）で未完了の 'crashed' 呼び出しを含むため不採用。
  // 一方 c2 の区間は c1 の後から始まり、閉じたターンなので採用される。
  // 一度の失敗で以降すべてのフォークが不可能になるのを防ぐための確認。
  it('allows later balanced turns after an earlier dangling call', () => {
    const chain: ChatRecord[] = [
      record('u0', null, 'user', [{ text: 'first' }]),
      record('a-dangling', 'u0', 'assistant', [
        { functionCall: { id: 'crashed', name: 'read_file', args: {} } },
      ]),
      record('u1', 'a-dangling', 'user', [{ text: 'second' }]),
      record('a1', 'u1', 'assistant', [{ text: 'answer' }]),
      checkpoint('c1', 'a1', 'a1'),
      record('u2', 'c1', 'user', [{ text: 'third' }]),
      record('a2', 'u2', 'assistant', [{ text: 'third answer' }]),
      checkpoint('c2', 'a2', 'a2', 'c1'),
    ];

    const points = resolveBranchPoints(chain);
    expect(points.has('c1')).toBe(false);
    expect(points.get('c2')?.assistantRecordUuid).toBe('a2');
  });

  // 【補足】ターン開始時点で前のターンから持ち越した未完了呼び出し（pendingCallsAtStart）と、
  // 新しいターン内の同名の呼び出しを混同しないこと。新ターンの read_file はその結果で閉じているので候補になる。
  it('keeps carried pending calls separate from calls in the new turn', () => {
    const records = [
      record('u1', 'old-tail', 'user', [{ text: 'continue' }]),
      record('a-tool', 'u1', 'assistant', [
        { functionCall: { name: 'read_file', args: {} } },
      ]),
      record('tool', 'a-tool', 'tool_result', [
        {
          functionResponse: { name: 'read_file', response: { output: 'ok' } },
        },
      ]),
      record('a1', 'tool', 'assistant', [{ text: 'done' }]),
    ];

    expect(
      resolveCompletedTurnBranchCandidateFromRecords({
        records,
        startExclusiveRecordUuid: 'old-tail',
        pendingCallsAtStart: [{ name: 'read_file' }],
      })?.assistantRecordUuid,
    ).toBe('a1');
  });

  // 【補足】レコード uuid の重複や、同じアシスタント応答を指すチェックポイントの重複は、記録の破損・改ざんとみなして拒否する。
  it('rejects duplicate record and checkpoint identifiers', () => {
    const duplicateRecord = [
      record('duplicate', null, 'user', [{ text: 'question' }]),
      record('duplicate', 'duplicate', 'assistant', [{ text: 'answer' }]),
      checkpoint('c1', 'duplicate', 'duplicate'),
    ];
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);
    const first = checkpoint('c1', 'a1', 'a1');
    const second = checkpoint('c2', 'c1', 'a1');

    expect(resolveBranchPoints(duplicateRecord)).toEqual(new Map());
    expect(resolveBranchPoints([user, assistant, first, second])).toEqual(
      new Map(),
    );
  });

  // 【補足】チェックポイント自体の不整合を拒否する: 親が終了レコードでない（切り離されている）、
  // 存在しない開始境界を参照している、別のアシスタント応答を主張している。
  it.each([
    {
      name: 'detached from its parent',
      checkpoint: checkpoint('c1', 'u1', 'a1'),
    },
    {
      name: 'using a missing start boundary',
      checkpoint: checkpoint('c1', 'a1', 'a1', 'missing'),
    },
    {
      name: 'claiming a different assistant',
      checkpoint: checkpoint('c1', 'a1', 'other'),
    },
  ])('rejects a checkpoint $name', ({ checkpoint: invalid }) => {
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);
    expect(resolveBranchPoints([user, assistant, invalid])).toEqual(new Map());
  });

  // 【補足】ペイロードの形式不正を拒否する: 未知のバージョン（v: 2）、空の assistantRecordUuid、文字列でない開始位置。
  // '%#' はテスト名にケースの番号を入れるプレースホルダー。
  it.each([
    { v: 2, startExclusiveRecordUuid: null, assistantRecordUuid: 'a1' },
    { v: 1, startExclusiveRecordUuid: null, assistantRecordUuid: '' },
    { v: 1, startExclusiveRecordUuid: 42, assistantRecordUuid: 'a1' },
  ])('rejects malformed checkpoint payload %#', (payload) => {
    const user = record('u1', null, 'user', [{ text: 'question' }]);
    const assistant = record('a1', 'u1', 'assistant', [{ text: 'answer' }]);
    const invalid: ChatRecord = {
      ...record('c1', 'a1', 'system'),
      subtype: 'branch_checkpoint',
      systemPayload: payload as ChatRecord['systemPayload'],
    };
    expect(resolveBranchPoints([user, assistant, invalid])).toEqual(new Map());
  });

  // 【補足】c1 の後に c2 が続く連続ターンで、両方が分岐点として Map のキー順（記録順）に返ること。
  it('resolves successive checkpoints without rescanning through a wrapper API', () => {
    const chain = [
      record('u1', null, 'user', [{ text: 'first' }]),
      record('a1', 'u1', 'assistant', [{ text: 'first answer' }]),
      checkpoint('c1', 'a1', 'a1'),
      record('u2', 'c1', 'user', [{ text: 'second' }]),
      record('a2', 'u2', 'assistant', [{ text: 'second answer' }]),
      checkpoint('c2', 'a2', 'a2', 'c1'),
    ];

    expect([...resolveBranchPoints(chain).keys()]).toEqual(['c1', 'c2']);
  });
});
