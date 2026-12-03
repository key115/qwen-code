/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: collect.ts の collectSessionData() の単体テスト。
// collectSessionData は、保存済みセッションの記録（ChatRecord[]、JSONL で永続化された会話ログ）を
// HistoryReplayer で再生し、エクスポート用の ExportSessionData（messages + metadata）に変換する。
// 主な呼び出し元は /export コマンド（ui/commands/exportCommand.ts）と、デーモンの
// セッションエクスポート API（serve/server/session-export.ts）。ここで得たデータを
// formatters/（Markdown / JSON / JSONL / HTML）が各形式に書き出す。
// 検証している主な観点:
// - メタデータ（書き込んだファイル数・追加/削除行数）の集計ルール
// - 巨大なツール結果を欠損なくエクスポートできること
// - デーモン用の最小 Config（ExportConfig）でも動くこと
// - /goal（目標管理）の状態遷移記録・外部エージェントの返信の扱い
// - 各メッセージが元レコードの uuid / timestamp を保つこと（出所の追跡可能性）

import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type {
  ChatRecord,
  Config,
  GoalRecord,
  GoalStateCause,
} from '@qwen-code/qwen-code-core';
import { collectSessionData } from './collect.js';
import { toJson } from './formatters/json.js';
import { toJsonl } from './formatters/jsonl.js';
import { toMarkdown } from './formatters/markdown.js';
import type { ExportConfig } from './types.js';

describe('collectSessionData', () => {
  // 【補足】共通で使う Config のモック。再生処理はツール名から表示名などを引くために
  // getToolRegistry().getTool() を呼ぶが、ここでは常に null（未登録ツール）を返して
  // ツール定義に依存しない素の再生結果を確認する。
  const config = {
    getToolRegistry: vi.fn().mockReturnValue({
      getTool: vi.fn().mockReturnValue(null),
    }),
  } as unknown as Config;

  // 【補足】Code Mode（モデルがスクリプト内から複数ツールを呼ぶ仕組み）の内部で行われた書き込み
  // （subtype: 'code_mode_tool_result' のネストした結果）は、ファイル統計に二重計上しない。
  // テストデータ: アシスタントの直接呼び出し 'direct' 1 件 + ネストした結果 'nested-1', 'nested-2'。
  // 期待: 書き込みファイル数 1、追加行数 2（direct の diff 分のみ）。
  it('keeps nested writes out of direct-call file statistics', async () => {
    const base = {
      sessionId: 'session-1',
      timestamp: '2026-08-16T00:00:00.000Z',
      cwd: '/workspace',
      version: 'test',
    };
    const records: ChatRecord[] = [
      {
        ...base,
        uuid: 'calls',
        parentUuid: null,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'direct',
                name: 'write_file',
                args: { file_path: '/workspace/direct.txt' },
              },
            },
          ],
        },
      },
      ...['nested-1', 'nested-2', 'direct'].map(
        (id, index): ChatRecord => ({
          ...base,
          uuid: id,
          parentUuid: index === 0 ? 'calls' : `nested-${index}`,
          type: 'tool_result',
          ...(id !== 'direct'
            ? { subtype: 'code_mode_tool_result' as const }
            : {}),
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id,
                  name: 'write_file',
                  response: { output: 'written' },
                },
              },
            ],
          },
          toolCallResult: {
            callId: id,
            resultDisplay: {
              fileName: `${id}.txt`,
              fileDiff: '@@ -0,0 +1,2 @@\n+one\n+two',
              originalContent: null,
              newContent: 'one\ntwo',
            },
          },
        }),
      ),
    ];
    const data = await collectSessionData(
      {
        sessionId: base.sessionId,
        startTime: base.timestamp,
        messages: records,
      },
      config,
    );
    expect(data.metadata).toMatchObject({
      filesWritten: 1,
      linesAdded: 2,
      linesRemoved: 0,
      uniqueFiles: ['/workspace/direct.txt'],
    });
  });

  // 【補足】約 50 万文字のツール結果を、切り詰めずにそのままエクスポートできること。
  // 先頭 'head-' と末尾 '-tail' を付けた文字列を使い、長さと SHA-256 ハッシュの一致で
  // 「1 文字も欠けていない（lossless）」ことを確かめる（巨大な文字列同士を toBe で比べると
  // 失敗時の差分表示が膨大になるため、ハッシュで比較している【推測】）。
  it('keeps oversized canonical tool results lossless in offline export', async () => {
    const source = `head-${'x'.repeat(499_999)}-tail`;
    const records: ChatRecord[] = [
      {
        uuid: 'assistant-large',
        parentUuid: null,
        sessionId: 'session-large',
        timestamp: '2026-08-03T00:00:00.000Z',
        type: 'assistant',
        cwd: '/workspace',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-large',
                name: 'read_file',
                args: { path: '/workspace/large.txt' },
              },
            },
          ],
        },
      },
      {
        uuid: 'tool-large',
        parentUuid: 'assistant-large',
        sessionId: 'session-large',
        timestamp: '2026-08-03T00:00:01.000Z',
        type: 'tool_result',
        cwd: '/workspace',
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-large',
                name: 'read_file',
                response: { output: source },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-large',
          responseParts: [],
          resultDisplay: source,
        },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-large',
        startTime: '2026-08-03T00:00:00.000Z',
        messages: records,
      },
      config,
    );
    const toolCall = data.messages.find(
      (message) => message.type === 'tool_call',
    );
    const exportedText = (
      toolCall?.toolCall?.content?.[0] as
        | { content?: { text?: string } }
        | undefined
    )?.content?.text;

    expect(exportedText?.length).toBe(source.length);
    expect(
      createHash('sha256')
        .update(exportedText ?? '')
        .digest('hex'),
    ).toBe(createHash('sha256').update(source).digest('hex'));
  });

  // 【補足】セッション保存時に diff が切り詰められた記録（truncatedForSession: true）では、
  // 残っているプレビューから行数を数えると実際より少ない誤った値になる。そのため
  // ファイル数・パスは数えるが、追加/削除行数のフォールバック計算は行わず 0 のままにする。
  it('skips line-count fallback for truncated saved-session previews', async () => {
    const records: ChatRecord[] = [
      {
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: 'session-1',
        timestamp: '2025-01-01T00:00:00.000Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'edit_file',
                args: { file_path: '/test/file.ts' },
              },
            },
          ],
        },
      },
      {
        uuid: 'tool-1',
        parentUuid: 'assistant-1',
        sessionId: 'session-1',
        timestamp: '2025-01-01T00:00:01.000Z',
        type: 'tool_result',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'edit_file',
                response: { output: 'ok' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'call-1',
          resultDisplay: {
            fileName: 'file.ts',
            fileDiff:
              '--- file.ts\n+++ file.ts\n@@ -1,2 +1,2 @@\n-old\n-preview\n+new\n+preview',
            originalContent: 'old\npreview',
            newContent: 'new\npreview',
            truncatedForSession: true,
          },
        },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-1',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: records,
      },
      config,
    );

    expect(data.metadata?.filesWritten).toBe(1);
    expect(data.metadata?.uniqueFiles).toEqual(['/test/file.ts']);
    expect(data.metadata?.linesAdded).toBe(0);
    expect(data.metadata?.linesRemoved).toBe(0);
  });

  // 【補足】デーモン（qwen serve）側は完全な Config を持たず、ExportConfig という最小の形
  // （ここでは getChannel だけ）を渡す。それでもエクスポートでき、channel がメタデータに入ること。
  it('accepts the minimal daemon export config shape', async () => {
    const minimalConfig: ExportConfig = {
      getChannel: () => 'web-shell',
    };

    const data = await collectSessionData(
      {
        sessionId: 'session-minimal',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: [
          {
            uuid: 'user-1',
            parentUuid: null,
            sessionId: 'session-minimal',
            timestamp: '2025-01-01T00:00:00.000Z',
            type: 'user',
            cwd: '',
            version: '1.0.0',
            message: {
              role: 'user',
              parts: [{ text: 'hello' }],
            },
          },
        ],
      },
      minimalConfig,
    );

    expect(data.metadata?.channel).toBe('web-shell');
    expect(data.messages[0]?.message?.parts?.[0]?.text).toBe('hello');
  });

  it('exports a session whose transcript ends on an active goal', async () => {
    // The daemon export config is a Proxy that throws on any method it does not
    // implement, and it implements none of the /goal trust gates. Anything the
    // replayer asks of `config` beyond that shape takes the whole export down.
    //
    // 日本語
    // デーモンのエクスポート用 config は、実装していないメソッドを呼ばれると例外を投げる Proxy で、
    // /goal の信頼ゲート（trust gate）系メソッドは一つも実装していない。リプレイヤーがこの形を超えて
    // `config` に何かを要求すると、エクスポート全体が失敗する。
    // 【補足】Proxy は collect.ts の createExportSessionConfig() で作られる。/goal が有効な状態で
    // 終わったセッションでも、再生処理がその種のメソッドに触れないことをこのテストで保証する。
    const minimalConfig: ExportConfig = { getChannel: () => 'daemon' };

    const data = await collectSessionData(
      {
        sessionId: 'session-goal',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: [
          {
            uuid: 'goal-1',
            parentUuid: null,
            sessionId: 'session-goal',
            timestamp: '2025-01-01T00:00:00.000Z',
            type: 'system',
            subtype: 'slash_command',
            cwd: '',
            version: '1.0.0',
            systemPayload: {
              phase: 'result',
              rawCommand: '/goal',
              outputHistoryItems: [
                { type: 'goal_status', kind: 'set', condition: 'ship it' },
              ],
            },
          } as unknown as ChatRecord,
        ],
      },
      minimalConfig,
    );

    expect(data.metadata?.channel).toBe('daemon');
  });

  // 【補足】/goal 機能（エージェントに達成目標を与え、ターンごとに検証器で達成判定する仕組み）は、
  // 状態が変わるたびに subtype: 'goal_state' のシステム記録を残す。ここではそれらがエクスポートに
  // どう載るかを検証する。cause は遷移の理由（create / turn_finished / checkpoint /
  // verifier_reject / clear など）、snapshot はその時点の目標の状態。
  describe('goal_state records', () => {
    // 【補足】テストの基準となる「有効（active）な目標」。各テストはこれをスプレッドで部分変更して使う。
    const GOAL: GoalRecord = {
      goalId: 'goal-1',
      revision: 1,
      objective: 'ship it',
      status: 'active',
      evidenceCursor: { recordId: 'user-1' },
      turnCount: 0,
      activeTimeMs: 0,
      tokensUsed: 0,
      createdAt: 100,
      updatedAt: 100,
    };

    // 【補足】テスト用記録の生成ヘルパー群:
    // - base(): 全記録共通のフィールド。second でタイムスタンプの秒を変え、記録順を表現する
    // - goalState(): goal_state システム記録（ペイロード形式 v2）
    // - text(): 'user' / 'assistant' の通常テキスト記録
    function base(uuid: string, second: number) {
      return {
        uuid,
        parentUuid: null,
        sessionId: 'session-goal-state',
        timestamp: `2026-09-17T00:00:0${second}.000Z`,
        cwd: '',
        version: '1.0.0',
      };
    }

    function goalState(
      uuid: string,
      second: number,
      cause: GoalStateCause,
      goal: GoalRecord | null,
    ): ChatRecord {
      return {
        ...base(uuid, second),
        type: 'system',
        subtype: 'goal_state',
        systemPayload: {
          v: 2,
          cause,
          snapshot: { v: 2, activity: 'idle', goal },
        },
      } as unknown as ChatRecord;
    }

    function text(uuid: string, second: number, type: 'user' | 'assistant') {
      return {
        ...base(uuid, second),
        type,
        message: {
          role: type === 'user' ? 'user' : 'model',
          parts: [{ text: `${type} ${uuid}` }],
        },
      } as unknown as ChatRecord;
    }

    // 【補足】1 ターン進んだ状態と、検証器が「未達成」と判定して理由（lastReason）を付けた状態。
    const turned: GoalRecord = { ...GOAL, turnCount: 1, updatedAt: 200 };
    const rejected: GoalRecord = {
      ...turned,
      updatedAt: 300,
      lastReason: 'npm test output is missing',
    };

    // 【補足】画面上のリプレイでは省略される内部的な遷移（checkpoint など）も含め、すべての遷移が
    // 記録順にエクスポートされること。エクスポートは監査・解析用の完全な記録なので、UI より情報を落とさない。
    it('writes every Goal transition in record order, bookkeeping included', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [
            text('user-1', 0, 'user'),
            goalState('goal-create', 1, 'create', GOAL),
            text('assistant-1', 2, 'assistant'),
            goalState('goal-turn', 3, 'turn_finished', turned),
            // Replay hides this one: same snapshot, checkpoint cause.
            // （訳）リプレイではこれは表示されない: スナップショットが直前と同じで、理由が checkpoint のため。
            goalState('goal-checkpoint', 4, 'checkpoint', turned),
            goalState('goal-reject', 5, 'verifier_reject', rejected),
            text('assistant-2', 6, 'assistant'),
          ],
        },
        config,
      );

      expect(
        data.messages.map((message) => [
          message.type,
          message.goalState?.cause ??
            message.message?.parts?.map((part) => part.text).join(' | '),
        ]),
      ).toEqual([
        // The replayed `/goal …` line joins the user message before it, and
        // the transition it caused follows both.
        // （訳）再生された `/goal …` の行は直前のユーザーメッセージに合流し、それが引き起こした遷移は
        // その両方の後に続く。
        ['user', 'user user-1 | /goal ship it'],
        ['system', 'create'],
        ['assistant', 'assistant assistant-1'],
        ['system', 'turn_finished'],
        ['system', 'checkpoint'],
        ['system', 'verifier_reject'],
        ['assistant', 'assistant assistant-2'],
      ]);

      // One uuid, one entry: the text replayed from the transition's own
      // record keeps that record's timestamp but not its uuid, so a record
      // reference in a snapshot resolves to the transition alone.
      //
      // 日本語
      // 1 つの uuid には 1 つのエントリ: 遷移記録そのものから再生されたテキスト（`/goal ship it`）は、
      // その記録のタイムスタンプは引き継ぐが uuid は引き継がない。そのためスナップショット内の
      // 記録参照（例: evidenceCursor.recordId）は遷移エントリだけを一意に指す。
      // 【補足】そのため下の期待値では、user-1 のメッセージのタイムスタンプが goal-create の
      // 記録時刻（00:00:01）になっている。
      const uuids = data.messages.map((message) => message.uuid);
      expect(new Set(uuids).size).toBe(uuids.length);
      expect(data.messages[0]).toMatchObject({
        uuid: 'user-1',
        type: 'user',
        timestamp: '2026-09-17T00:00:01.000Z',
      });
      expect(data.messages[1]).toMatchObject({
        uuid: 'goal-create',
        goalState: { v: 2, cause: 'create' },
      });

      const assistant = data.messages.find((message) =>
        message.message?.parts?.some(
          (part) => part.text === 'assistant assistant-1',
        ),
      );
      expect(assistant).toMatchObject({
        uuid: 'assistant-1',
        timestamp: '2026-09-17T00:00:02.000Z',
      });

      const reject = data.messages.find(
        (message) => message.goalState?.cause === 'verifier_reject',
      );
      expect(reject).toMatchObject({
        uuid: 'goal-reject',
        timestamp: '2026-09-17T00:00:05.000Z',
        message: {
          role: 'system',
          parts: [
            {
              text: 'Goal verifier_reject (active, turn 1): npm test output is missing',
            },
          ],
        },
        goalState: { snapshot: { v: 2, goal: rejected } },
      });
    });

    // 【補足】セッション最後の記録が遷移（ここでは目標のクリア）でも取りこぼさないこと。
    // 再生処理はバッファを持つため、末尾の記録が flush されずに失われる不具合を防ぐ。
    // JSONL 出力でも goalState を持つ行が goal-create と goal-clear の 2 行であることを確認する。
    it('writes a transition that is the last record of the session', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [
            text('user-1', 0, 'user'),
            goalState('goal-create', 1, 'create', GOAL),
            goalState('goal-clear', 2, 'clear', null),
          ],
        },
        config,
      );

      expect(data.messages.at(-1)).toMatchObject({
        type: 'system',
        message: { parts: [{ text: 'Goal clear' }] },
        goalState: { cause: 'clear', snapshot: { goal: null } },
      });
      const clearLine = data.messages.find((message) =>
        message.message?.parts?.some((part) => part.text === '/goal clear'),
      );
      expect(clearLine).toMatchObject({
        timestamp: '2026-09-17T00:00:02.000Z',
      });
      expect(clearLine?.uuid).not.toBe('goal-clear');
      const uuids = data.messages.map((message) => message.uuid);
      expect(new Set(uuids).size).toBe(uuids.length);
      const lines = toJsonl(data)
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(
        lines.filter((line) => line.goalState).map((line) => line.uuid),
      ).toEqual(['goal-create', 'goal-clear']);
    });

    // 【補足】記録されたペイロードは型に無い追加フィールド（blockedAudit: 外部要因で進めなかった
    // ターンの監査情報）も含めて丸ごとエクスポートに載ること。一部フィールドだけを詰め直すと情報が欠ける。
    it('carries the whole journaled payload, blocked audit included', async () => {
      const audited = goalState('goal-turn', 1, 'turn_finished', turned);
      const blockedAudit = {
        fingerprint: 'external\nregistry is down',
        count: 2,
        turnIds: ['turn-1', 'turn-2'],
      };
      (audited.systemPayload as unknown as Record<string, unknown>)[
        'blockedAudit'
      ] = blockedAudit;

      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [text('user-1', 0, 'user'), audited],
        },
        config,
      );

      expect(data.messages.at(-1)?.goalState).toEqual({
        v: 2,
        cause: 'turn_finished',
        snapshot: { v: 2, activity: 'idle', goal: turned },
        blockedAudit,
      });
    });

    // 【補足】snapshot が欠けた不正な goal_state 記録は、エクスポート全体を失敗させず黙って除外する。
    it('leaves out a goal_state record it cannot parse', async () => {
      const malformed = {
        ...goalState('goal-bad', 1, 'create', GOAL),
        systemPayload: { v: 2, cause: 'create' },
      } as unknown as ChatRecord;

      const data = await collectSessionData(
        {
          sessionId: 'session-goal-state',
          startTime: '2026-09-17T00:00:00.000Z',
          messages: [text('user-1', 0, 'user'), malformed],
        },
        config,
      );

      expect(data.messages.map((message) => message.type)).toEqual(['user']);
    });
  });

  // 【補足】エクスポートされた各メッセージが、生成元の記録の uuid と timestamp を保持すること。
  // 思考（thought: true のパート）は role 'thinking' の別メッセージになるが、uuid は元の
  // assistant-1 のまま。
  it('keeps every exported message on its source record identity', async () => {
    const records: ChatRecord[] = [
      {
        uuid: 'user-1',
        parentUuid: null,
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:52:44.524Z',
        type: 'user',
        cwd: '',
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'first question' }] },
      },
      {
        uuid: 'assistant-1',
        parentUuid: 'user-1',
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:52:48.291Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [
            { text: 'thinking about it', thought: true },
            { text: 'first answer' },
          ],
        },
      },
      {
        uuid: 'user-2',
        parentUuid: 'assistant-1',
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:53:10.000Z',
        type: 'user',
        cwd: '',
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'second question' }] },
      },
      {
        uuid: 'assistant-2',
        parentUuid: 'user-2',
        sessionId: 'session-identity',
        timestamp: '2026-09-17T15:53:14.500Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: { role: 'model', parts: [{ text: 'second answer' }] },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-identity',
        startTime: '2026-09-17T15:52:44.524Z',
        messages: records,
      },
      config,
    );

    // Identity is a provenance invariant: a message's uuid/timestamp identify
    // the record it came from. A single record may legitimately yield several
    // messages (its thought and text parts), so uuid is not unique per message.
    //
    // 日本語
    // 同一性は出所（provenance）に関する不変条件: メッセージの uuid/timestamp は、それが由来する記録を示す。
    // 1 つの記録が正当に複数のメッセージ（思考パートとテキストパート）を生むことがあるので、
    // uuid はメッセージごとに一意とは限らない。
    expect(
      data.messages.map((message) => [
        message.message?.role,
        message.uuid,
        message.timestamp,
      ]),
    ).toEqual([
      ['user', 'user-1', '2026-09-17T15:52:44.524Z'],
      ['thinking', 'assistant-1', '2026-09-17T15:52:48.291Z'],
      ['assistant', 'assistant-1', '2026-09-17T15:52:48.291Z'],
      ['user', 'user-2', '2026-09-17T15:53:10.000Z'],
      ['assistant', 'assistant-2', '2026-09-17T15:53:14.500Z'],
    ]);
  });

  // 【補足】ストリーミング応答は 1 記録に複数のテキストパート（チャンク）として保存されることがある。
  // それらを 1 つのメッセージに連結し、文章が細切れの複数メッセージにならないことを確認する。
  it('merges the text chunks of one record into a single message', async () => {
    const records: ChatRecord[] = [
      {
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: 'session-chunks',
        timestamp: '2026-09-17T15:52:48.291Z',
        type: 'assistant',
        cwd: '',
        version: '1.0.0',
        message: {
          role: 'model',
          parts: [{ text: 'first chunk ' }, { text: 'second chunk' }],
        },
      },
    ];

    const data = await collectSessionData(
      {
        sessionId: 'session-chunks',
        startTime: '2026-09-17T15:52:48.291Z',
        messages: records,
      },
      config,
    );

    expect(data.messages).toHaveLength(1);
    expect(data.messages[0]?.uuid).toBe('assistant-1');
    expect(data.messages[0]?.timestamp).toBe('2026-09-17T15:52:48.291Z');
    expect(
      data.messages[0]?.message?.parts?.map((part) => part.text).join(''),
    ).toBe('first chunk second chunk');
  });

  // 【補足】セッションに外部エージェント（他の AI エージェント）が返信した記録
  // （subtype: 'agent_message'、provenance: 'external_agent'）の扱いを検証する。
  // 記録上は role: 'user' の <agent_message> タグ付きテキストだが、エクスポートでは
  // 「そのエージェントを author とする assistant メッセージ」として表示テキスト（displayText）を出す。
  // agentReply() はそのような記録を作るヘルパー。
  describe('session agent replies', () => {
    const base = {
      sessionId: 'session-agents',
      cwd: '',
      version: '1.0.0',
    };
    const agentReply = (
      uuid: string,
      parentUuid: string,
      name: string,
      displayText: string,
    ): ChatRecord =>
      ({
        ...base,
        uuid,
        parentUuid,
        timestamp: '2026-10-06T10:00:02.000Z',
        type: 'user',
        subtype: 'agent_message',
        provenance: 'external_agent',
        message: {
          role: 'user',
          parts: [{ text: `<agent_message>${displayText}</agent_message>` }],
        },
        systemPayload: {
          displayText,
          author: { agentId: `id-${name}`, name },
          runId: `run-${uuid}`,
          status: 'completed',
        },
        agentId: `id-${name}`,
        agentName: name,
      }) as unknown as ChatRecord;
    const records: ChatRecord[] = [
      {
        ...base,
        uuid: 'user-1',
        parentUuid: null,
        timestamp: '2026-10-06T10:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Plan the release' }] },
      },
      {
        ...base,
        uuid: 'assistant-1',
        parentUuid: 'user-1',
        timestamp: '2026-10-06T10:00:01.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Main answer.' }] },
      },
      agentReply('agent-1', 'assistant-1', 'claude-B', 'Looks good.'),
      agentReply('agent-2', 'agent-1', 'codex-C', 'One nit.'),
    ];

    // 【補足】連続する 2 つのエージェント返信が 1 つに結合されず、それぞれ author 付きの別メッセージになること。
    it('keeps each agent reply its own message, with its agent as author', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-agents',
          startTime: '2026-10-06T10:00:00.000Z',
          messages: records,
        },
        config,
      );

      expect(
        data.messages.map((message) => [
          message.type,
          message.author?.name,
          message.message?.parts?.map((part) => part.text).join(''),
        ]),
      ).toEqual([
        ['user', undefined, 'Plan the release'],
        ['assistant', undefined, 'Main answer.'],
        ['assistant', 'claude-B', 'Looks good.'],
        ['assistant', 'codex-C', 'One nit.'],
      ]);
    });

    // 【補足】収集結果を実際のフォーマッター（toMarkdown / toJson）に通し、Markdown では
    // 「**エージェント名**:」の見出し、JSON では author.name として出力されることを確認する。
    it('prints the agent name in Markdown and carries it in JSON', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-agents',
          startTime: '2026-10-06T10:00:00.000Z',
          messages: records,
        },
        config,
      );

      const markdown = toMarkdown(data);
      expect(markdown).toContain(
        '## Assistant\n\n**claude-B**:\n\nLooks good.',
      );
      expect(markdown).toContain('## Assistant\n\n**codex-C**:\n\nOne nit.');
      expect(markdown).toContain('## Assistant\n\nMain answer.');

      const json = JSON.parse(toJson(data)) as {
        messages: Array<{ author?: { name: string } }>;
      };
      expect(json.messages.map((message) => message.author?.name)).toEqual([
        undefined,
        undefined,
        'claude-B',
        'codex-C',
      ]);
    });

    // 【補足】エージェント名は外部から来る文字列なので、`*` `_` や HTML の `<` をエスケープし、
    // Markdown の書式崩れや HTML 挿入を防ぐ。
    it('escapes Markdown in an agent name', async () => {
      const data = await collectSessionData(
        {
          sessionId: 'session-agents',
          startTime: '2026-10-06T10:00:00.000Z',
          messages: [agentReply('agent-x', 'none', 'a*b_<c>', 'Hi.')],
        },
        config,
      );
      expect(toMarkdown(data)).toContain('**a\\*b\\_&lt;c>**:');
    });
  });

  // 【補足】ExportConfig が空（getToolRegistry すら無い）でも、ツール呼び出しを再生できること。
  // ツール定義が引けないのでタイトルはツール名 'shell' のまま、結果記録が無いので status は 'failed'。
  it('replays tool calls when daemon export config has no tool registry', async () => {
    const minimalConfig: ExportConfig = {};

    const data = await collectSessionData(
      {
        sessionId: 'session-minimal-tool',
        startTime: '2025-01-01T00:00:00.000Z',
        messages: [
          {
            uuid: 'assistant-tool-1',
            parentUuid: null,
            sessionId: 'session-minimal-tool',
            timestamp: '2025-01-01T00:00:00.000Z',
            type: 'assistant',
            cwd: '',
            version: '1.0.0',
            message: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-minimal',
                    name: 'shell',
                    args: { command: 'pwd' },
                  },
                },
              ],
            },
          },
        ],
      },
      minimalConfig,
    );

    const toolCall = data.messages.find(
      (message) => message.type === 'tool_call',
    );
    expect(toolCall?.toolCall).toMatchObject({
      toolCallId: 'call-minimal',
      title: 'shell',
      status: 'failed',
    });
  });
});
