/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
  DaemonTranscriptTimingMeta,
} from '@qwen-code/sdk/daemon';
import { buildTrajectory } from './buildTrajectory';
import type { TrajectoryEntry, TrajectoryRequestRow } from './types';

// 【補足】このファイルの役割: trajectory/buildTrajectory.ts の buildTrajectory() を検証する。
// buildTrajectory() は、デーモンから取得したトランスクリプト（会話記録）のエントリ列
// （TrajectoryEntry: 'block' = 会話ブロック、'timing' = LLM リクエスト/ツールの計測記録、'usage' = トークン使用量）を
// 受け取り、表示用の行（rows）とターン（turns）に組み立てる。主な処理:
//   1. user ブロックでターンを開始する（ただしデーモンが途中注入した user メッセージは新しいターンにしない）
//   2. リクエストの timing フレームを request 行にし、メインセッションのリクエストに 1, 2, ... と番号を振る
//   3. ツールの timing フレームを callId で対応するツールブロックに紐付ける（ツール名・セッション種別が食い違えば拒否）
//   4. サブエージェントのリクエスト/ツールは、それを起動した親ツール行の subagentSummary に集計する
//   5. usage フレームを直前のリクエスト行に付ける
// 結果はトラジェクトリパネル（client/components/artifacts/TrajectoryPanel.tsx）の表やタイムラインの元データになる。

// 【補足】promptId の形式: メインセッションは `<セッションID>########<n>`（中央が空）、
// サブエージェントは `<セッションID>#<サブエージェントID>#<ラウンド>`。buildTrajectory はこれを '#' で分割して
// メインかサブエージェントかを判定する。
const SESSION = 'sess-1';
const mainPromptId = (n = 1) => `${SESSION}########${n}`;
const subagentPromptId = (id: string, round = 0) => `${SESSION}#${id}#${round}`;

// 【補足】ブロック ID の連番生成器（b1, b2, ...）。ID を明示しないテストでも行キーが重複しないようにする。
let seq = 0;
const nextId = () => `b${(seq += 1)}`;

// 【補足】以下はテスト入力を作るヘルパー:
// - textBlock / toolBlock: 会話ブロック（user/assistant/thought のテキスト、またはツール呼び出し）
// - block: ブロックを TrajectoryEntry（kind: 'block'）に包む
// - requestTiming / toolTiming: LLM リクエスト・ツール呼び出しの計測フレーム（kind: 'timing'）
// - usage: トークン使用量フレーム（kind: 'usage'）
function textBlock(
  kind: 'user' | 'assistant' | 'thought',
  over: Partial<DaemonTextTranscriptBlock> = {},
): DaemonTextTranscriptBlock {
  const id = over.id ?? nextId();
  return {
    id,
    kind,
    text: `${kind} text`,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    segmentId: `${id}:0`,
    sourceRecordIds: [id],
    ...over,
  };
}

function toolBlock(
  toolCallId: string,
  over: Partial<DaemonToolTranscriptBlock> = {},
): DaemonToolTranscriptBlock {
  const id = over.id ?? nextId();
  return {
    id,
    kind: 'tool',
    toolCallId,
    title: `Tool ${toolCallId}`,
    status: 'completed',
    toolName: 'read_file',
    preview: { kind: 'file_read', path: 'note.txt' },
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    sourceRecordIds: [id],
    ...over,
  };
}

const block = (
  b: DaemonTextTranscriptBlock | DaemonToolTranscriptBlock,
): TrajectoryEntry => ({ kind: 'block', block: b });

function requestTiming(
  over: Partial<DaemonTranscriptTimingMeta> = {},
  recordId?: string,
): TrajectoryEntry {
  return {
    kind: 'timing',
    timing: {
      kind: 'request',
      durationMs: 1000,
      startedAt: 1_000_000,
      ttftMs: 400,
      status: 'ok',
      model: 'qwen3.8-max',
      promptId: mainPromptId(),
      ...over,
    },
    ...(recordId !== undefined ? { recordId } : {}),
  };
}

const usage = (inputTokens: number, outputTokens = 10): TrajectoryEntry => ({
  kind: 'usage',
  usage: { inputTokens, outputTokens },
});

function toolTiming(
  callId: string,
  over: Partial<DaemonTranscriptTimingMeta> = {},
): TrajectoryEntry {
  return {
    kind: 'timing',
    timing: {
      kind: 'tool',
      durationMs: 35,
      callId,
      toolName: 'read_file',
      toolStatus: 'success',
      promptId: mainPromptId(),
      ...over,
    },
  };
}

describe('buildTrajectory', () => {
  // 【補足】典型的な 1 ターン（ユーザー入力 → リクエスト 1 → 思考・応答・ツール 2 件 → リクエスト 2 → 応答）を
  // 組み立てたとき、行の種類と順序、ターンの集計（リクエスト数・ツール数・合計リクエスト時間 7823+2530）、
  // usage の紐付け、ツールの所要時間、各行がどのリクエストに属するか（requestIndex）を一通り確認する。
  // `(row): row is TrajectoryRequestRow => ...` は型ガード（type guard）で、filter 後の配列型を絞り込む。
  it('pairs a turn of requests, messages and tools', () => {
    const { turns, rows } = buildTrajectory([
      block(textBlock('user')),
      requestTiming({ durationMs: 7823, ttftMs: 3908 }),
      block(textBlock('thought')),
      block(textBlock('assistant')),
      usage(26578, 253),
      block(toolBlock('call_a')),
      block(toolBlock('call_b', { toolName: 'glob' })),
      toolTiming('call_a', { durationMs: 35 }),
      toolTiming('call_b', { durationMs: 20, toolName: 'glob' }),
      requestTiming({ durationMs: 2530, ttftMs: 1255 }),
      block(textBlock('assistant')),
    ]);

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      index: 1,
      partial: false,
      requestCount: 2,
      toolCount: 2,
      requestMs: 10353,
    });
    expect(rows.map((row) => row.kind)).toEqual([
      'user',
      'request',
      'message',
      'message',
      'tool',
      'tool',
      'request',
      'message',
    ]);

    const [first, second] = rows.filter(
      (row): row is TrajectoryRequestRow => row.kind === 'request',
    );
    expect(first).toMatchObject({
      requestIndex: 1,
      status: 'ok',
      timing: { durationMs: 7823, ttftMs: 3908, startedAt: 1_000_000 },
      usage: { inputTokens: 26578, outputTokens: 253 },
    });
    expect(second?.requestIndex).toBe(2);
    expect(second?.usage).toBeUndefined();

    const tools = rows.filter((row) => row.kind === 'tool');
    expect(tools.map((row) => row.timing?.durationMs)).toEqual([35, 20]);
    expect(tools.every((row) => row.toolStatus === 'success')).toBe(true);
    // Rows produced before a request frame belong to no request; rows after it
    // belong to it until the next one.
    // リクエストフレームより前に生成された行はどのリクエストにも属さない。フレームの後の行は、
    // 次のフレームが来るまでそのリクエストに属する。
    expect(rows.map((row) => row.requestIndex)).toEqual([
      undefined,
      1,
      1,
      1,
      1,
      1,
      2,
      2,
    ]);
  });

  // 【補足】ページ単位で読み込むため、読み込み範囲（window）がターンの途中から始まることがある。
  // その場合は user 行の無い「部分的なターン（partial）」として扱うことを確認する。
  it('opens a partial turn when the window starts mid-turn', () => {
    const { turns, rows } = buildTrajectory([
      requestTiming(),
      block(textBlock('assistant')),
    ]);

    expect(turns).toHaveLength(1);
    expect(turns[0]?.partial).toBe(true);
    expect(turns[0]?.userRowKey).toBeUndefined();
    expect(turns[0]?.rowKeys).toEqual(rows.map((row) => row.key));
  });

  // 【補足】エラーで失敗して再試行（retry）されたリクエストも、まとめずに別々の行・別々の番号として残す。
  it('keeps a retried request as its own row', () => {
    const rows = buildTrajectory([
      block(textBlock('user')),
      requestTiming({ status: 'error', durationMs: 500 }, 'rec-err'),
      requestTiming({ status: 'ok', durationMs: 900 }, 'rec-ok'),
      block(textBlock('assistant')),
    ]).rows;

    const requests = rows.filter(
      (row): row is TrajectoryRequestRow => row.kind === 'request',
    );
    expect(requests.map((row) => [row.status, row.requestIndex])).toEqual([
      ['error', 1],
      ['ok', 2],
    ]);
    // The message follows the second request, so it belongs to it.
    // メッセージは 2 つ目のリクエストの後にあるので、2 つ目に属する。
    expect(rows.at(-1)?.requestIndex).toBe(2);
  });

  // 【補足】ツール呼び出しだけを返し、テキストも usage も無いリクエストでも行は消さない。
  it('keeps a request that produced no text and no usage', () => {
    const rows = buildTrajectory([
      block(textBlock('user')),
      requestTiming(),
      block(toolBlock('call_a')),
      toolTiming('call_a'),
    ]).rows;

    const request = rows.find(
      (row): row is TrajectoryRequestRow => row.kind === 'request',
    );
    expect(request).toBeDefined();
    expect(request?.usage).toBeUndefined();
  });

  it('keeps a textless round’s tokens off the round before it', () => {
    // The reducer folds a round with no assistant block onto the previous
    // round's block, so reading tokens off blocks would bill round 1 twice.
    //
    // 日本語
    // リデューサー（reducer: ブロックを組み立てる処理）は、assistant ブロックを持たないラウンドを前のラウンドの
    // ブロックに畳み込む。そのためブロックからトークン数を読むと、ラウンド 1 を二重に計上してしまう。
    // 【補足】ここでは usage フレームを「届いた位置」で読み、ラウンド 2（思考とツールだけ）の 900 トークンが
    // ラウンド 2 のリクエスト行に付くことを確認する。
    const requests = buildTrajectory([
      block(textBlock('user')),
      requestTiming({ durationMs: 100 }, 'rec-1'),
      block(textBlock('assistant')),
      usage(100, 10),
      block(toolBlock('call_a')),
      toolTiming('call_a'),
      requestTiming({ durationMs: 200 }, 'rec-2'),
      block(textBlock('thought')),
      block(toolBlock('call_b')),
      usage(900, 90),
      requestTiming({ durationMs: 300 }, 'rec-3'),
      block(textBlock('assistant')),
      usage(50, 5),
    ]).rows.filter(
      (row): row is TrajectoryRequestRow => row.kind === 'request',
    );

    expect(requests.map((row) => row.usage?.inputTokens)).toEqual([
      100, 900, 50,
    ]);
  });

  it('keeps the first counts reported for a round', () => {
    // A second report with no round of its own to belong to is a fold of
    // something already counted, not a second round's spend.
    // 対応する独自のラウンドが無い 2 回目の報告は、既に数えたものの畳み込みであり、別ラウンドの消費ではない。
    // 【補足】そのため最初の報告（100/10）を採用し、後の 999/99 は無視する。
    const rows = buildTrajectory([
      block(textBlock('user')),
      requestTiming(),
      block(textBlock('assistant')),
      usage(100, 10),
      usage(999, 99),
    ]).rows;

    const request = rows.find(
      (row): row is TrajectoryRequestRow => row.kind === 'request',
    );
    expect(request?.usage).toEqual({ inputTokens: 100, outputTokens: 10 });
  });

  // 【補足】リクエストフレームより前の usage は付け先が無いので捨てる（後のリクエストに誤って付けない）。
  it('ignores tokens reported before any request frame', () => {
    const rows = buildTrajectory([
      block(textBlock('user')),
      usage(123),
      requestTiming(),
      block(textBlock('assistant')),
    ]).rows;

    const request = rows.find(
      (row): row is TrajectoryRequestRow => row.kind === 'request',
    );
    expect(request?.usage).toBeUndefined();
  });

  // 【補足】計測記録が全く無い（古いセッション等の）ターンでも、行は作られ時間情報が空になるだけで壊れない。
  it('reads a turn with no timing frames at all', () => {
    const { turns, rows } = buildTrajectory([
      block(textBlock('user')),
      block(textBlock('assistant')),
      block(toolBlock('call_a')),
    ]);

    expect(rows.map((row) => row.kind)).toEqual(['user', 'message', 'tool']);
    expect(rows.every((row) => row.requestIndex === undefined)).toBe(true);
    expect(rows.find((row) => row.kind === 'tool')?.timing).toBeUndefined();
    expect(turns[0]).toMatchObject({ requestCount: 0, requestMs: 0 });
  });

  // 【補足】ツールの timing フレームを、どのツールブロックに紐付けてよいか（claim）の判定を検証する群。
  // callId が一致するだけでは不十分で、ツール名やメイン/サブエージェントの区別も一致する必要がある。
  // 誤った紐付けは嘘の所要時間を表示することになるため、疑わしければ紐付けない方針。
  describe('tool frame claims', () => {
    it('refuses a frame whose tool name disagrees with the block', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_a', { toolName: 'read_file' })),
        toolTiming('call_a', { toolName: 'glob' }),
      ]).rows;

      expect(rows.find((row) => row.kind === 'tool')?.timing).toBeUndefined();
    });

    // 【補足】'tool_call' のようなラッパーツール（rawInput.name に本当のツール名を持つ）では、
    // 計測フレーム側は解決後の名前（MCP ツール名）で記録されることがあるので、それも一致とみなす。
    // 無関係な名前（wrong_tool）は拒否する。
    it('matches wrapper calls to the resolved tool while rejecting unrelated names', () => {
      for (const toolName of ['mcp__yuque__yuque_whoami', 'wrong_tool']) {
        const rows = buildTrajectory([
          block(
            toolBlock('call_a', {
              toolName: 'tool_call',
              rawInput: { name: 'mcp__yuque__yuque_whoami', arguments: {} },
            }),
          ),
          toolTiming('call_a', { toolName, durationMs: 515 }),
        ]).rows;
        expect(
          rows.find((row) => row.kind === 'tool')?.timing?.durationMs,
        ).toBe(toolName === 'wrong_tool' ? undefined : 515);
      }
    });

    // 【補足】parentToolCallId を持つ（＝サブエージェント内の）ツールブロックに、メインセッションの
    // promptId を持つフレームを紐付けない。次のテストはその逆向きのケース。
    it('refuses a main-session frame on a subagent block', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_a', { parentToolCallId: 'call_parent' })),
        toolTiming('call_a', { promptId: mainPromptId() }),
      ]).rows;

      expect(rows.find((row) => row.kind === 'tool')?.timing).toBeUndefined();
    });

    it('refuses a subagent frame on a main-session block', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_a')),
        toolTiming('call_a', {
          promptId: subagentPromptId('general-purpose-call_parent'),
        }),
      ]).rows;

      expect(rows.find((row) => row.kind === 'tool')?.timing).toBeUndefined();
    });

    // 【補足】対応するブロックが無いツールフレームは行を作らずに捨てる。
    it('drops a frame with no matching block', () => {
      const rows = buildTrajectory([
        block(textBlock('assistant')),
        toolTiming('call_missing'),
      ]).rows;

      expect(rows.map((row) => row.kind)).toEqual(['message']);
    });

    it('pairs only the first of two rows sharing a call id', () => {
      // Replay rewrites a colliding call id, but the tool result keeps the
      // original, so a window can carry the same id twice.
      // リプレイ（replay: 記録からの再構築）は衝突した call id を書き換えるが、ツール結果は元の id のまま残るので、
      // 1 つの読み込み範囲に同じ id が 2 回現れることがある。
      // 【補足】最初の行にだけ最初のフレームを紐付け、2 つ目は紐付けない。行キーは別々のまま一意に保つ。
      const rows = buildTrajectory([
        block(toolBlock('call_a', { id: 'first' })),
        block(toolBlock('call_a', { id: 'second' })),
        toolTiming('call_a', { durationMs: 12 }),
        toolTiming('call_a', { durationMs: 99 }),
      ]).rows;

      const tools = rows.filter((row) => row.kind === 'tool');
      expect(tools).toHaveLength(2);
      expect(tools[0]?.timing?.durationMs).toBe(12);
      expect(tools[1]?.timing).toBeUndefined();
      expect(new Set(tools.map((row) => row.key)).size).toBe(2);
    });

    // 【補足】ツールの開始時刻は記録されていればそのまま使い、記録が無ければ（次のテスト）推測で補わない。
    it('preserves an explicitly recorded tool start time', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_a')),
        {
          kind: 'timing',
          timing: {
            kind: 'tool',
            durationMs: 35,
            callId: 'call_a',
            startedAt: 123,
          },
        },
      ]).rows;

      expect(rows.find((row) => row.kind === 'tool')?.timing).toEqual({
        durationMs: 35,
        startedAt: 123,
      });
    });

    it('gives a tool no start time when its frame has none', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_a')),
        {
          kind: 'timing',
          timing: { kind: 'tool', durationMs: 35, callId: 'call_a' },
        },
      ]).rows;

      expect(rows.find((row) => row.kind === 'tool')?.timing).toEqual({
        durationMs: 35,
      });
    });
  });

  // 【補足】サブエージェント（task ツール等でメインのエージェントから起動される子エージェント）に関する群。
  // サブエージェント ID は `<エージェント種別>-<親ツールの callId>` の形で、そこから親ツール行を特定する。
  describe('subagents', () => {
    const SUB = 'general-purpose-call_parent';

    // 【補足】サブエージェントのリクエスト 1 件・ツール 2 件が親ツール行の subagentSummary に集計され、
    // サブエージェントのリクエスト行は depth: 1・番号無しで残り、ターン集計にはメインの分しか入らないことを確認する。
    it('rolls a subagent round up onto the tool that spawned it', () => {
      const { rows, turns } = buildTrajectory([
        block(textBlock('user')),
        requestTiming(),
        block(toolBlock('call_parent', { toolName: 'task' })),
        requestTiming({
          durationMs: 5619,
          promptId: subagentPromptId(SUB),
          subagentId: SUB,
        }),
        toolTiming('call_sub', { promptId: subagentPromptId(SUB) }),
        toolTiming('call_sub2', { promptId: subagentPromptId(SUB) }),
      ]);

      const parent = rows.find((row) => row.kind === 'tool');
      expect(parent?.subagentSummary).toEqual({
        requests: 1,
        tools: 2,
        requestMs: 5619,
      });

      const delegated = rows.filter(
        (row): row is TrajectoryRequestRow =>
          row.kind === 'request' && row.subagentId !== undefined,
      );
      expect(delegated).toHaveLength(1);
      expect(delegated[0]).toMatchObject({
        depth: 1,
        parentToolCallId: 'call_parent',
      });
      expect(delegated[0]?.requestIndex).toBeUndefined();
      // Only the main-session round is numbered and counted.
      // 番号付けと集計の対象はメインセッションのラウンドだけ。
      expect(turns[0]).toMatchObject({ requestCount: 1, requestMs: 1000 });
    });

    it('does not let a delegated round renumber the main session', () => {
      const rows = buildTrajectory([
        block(textBlock('user')),
        requestTiming({}, 'rec-1'),
        block(toolBlock('call_parent', { toolName: 'task' })),
        requestTiming({ promptId: subagentPromptId(SUB), subagentId: SUB }),
        block(textBlock('assistant')),
        // The round after the delegated one is the session's second, not its
        // third: a subagent must not consume a main-session number.
        // 委譲されたラウンドの次のラウンドは、セッションの 3 番目ではなく 2 番目。
        // サブエージェントがメインセッションの番号を消費してはならない。
        requestTiming({}, 'rec-2'),
        block(textBlock('assistant')),
      ]).rows;

      const numbered = rows
        .filter((row): row is TrajectoryRequestRow => row.kind === 'request')
        .map((row) => row.requestIndex);
      expect(numbered).toEqual([1, undefined, 2]);
      expect(rows.at(-1)).toMatchObject({ kind: 'message', requestIndex: 2 });
    });

    // 【補足】エージェント種別 'general-purpose' 自体にハイフンが含まれていても、'call_parent' を正しく取り出せること。
    it('resolves a parent call id through an agent type containing a dash', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_parent', { toolName: 'task' })),
        requestTiming({
          promptId: subagentPromptId('general-purpose-call_parent'),
          subagentId: 'general-purpose-call_parent',
        }),
      ]).rows;

      expect(rows.find((row) => row.kind === 'tool')?.subagentSummary).toEqual({
        requests: 1,
        tools: 0,
        requestMs: 1000,
      });
    });

    // 【補足】起動元のツールが読み込み範囲外（またはツール起動ではない自動メモリ抽出など）のサブエージェントでも、
    // リクエスト行は捨てずに depth: 1・親無しで残す。
    it('carries a subagent whose spawning tool is outside the window', () => {
      const rows = buildTrajectory([
        requestTiming({
          promptId: subagentPromptId('managed-auto-memory-extractor-3e254eae'),
          subagentId: 'managed-auto-memory-extractor-3e254eae',
        }),
      ]).rows;

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: 'request', depth: 1 });
      expect(
        rows[0]?.kind === 'request' ? rows[0].parentToolCallId : 'unset',
      ).toBeUndefined();
    });

    // 【補足】subagentId を持たず promptId だけのツールフレームでも、promptId からサブエージェントを判定して
    // サブエージェント内のツール行に紐付け、親の集計にも数えることを確認する。
    it('reads a subagent tool frame that carries only a prompt id', () => {
      const rows = buildTrajectory([
        block(toolBlock('call_parent', { toolName: 'task' })),
        block(toolBlock('call_sub', { parentToolCallId: 'call_parent' })),
        toolTiming('call_sub', {
          durationMs: 7,
          promptId: subagentPromptId(SUB),
        }),
      ]).rows;

      const sub = rows.find((row) => row.kind === 'tool' && row.depth === 1);
      expect(sub?.timing).toEqual({ durationMs: 7 });
      expect(rows[0]?.kind === 'tool' && rows[0].subagentSummary).toEqual({
        requests: 0,
        tools: 1,
        requestMs: 0,
      });
    });
  });

  // 【補足】ターンの区切り方に関する群。
  describe('turn boundaries', () => {
    it('starts a turn on each ordinary user message', () => {
      const { turns } = buildTrajectory([
        block(textBlock('user')),
        block(textBlock('assistant')),
        block(textBlock('user')),
        block(textBlock('assistant')),
      ]);

      expect(turns.map((t) => [t.index, t.partial])).toEqual([
        [1, false],
        [2, false],
      ]);
    });

    // 【補足】バックグラウンド通知・cron（定期実行）・ターン途中の割り込みメッセージ・エージェントへのメンションなど、
    // デーモンがターン途中に注入する user メッセージ（meta.source で識別）は新しいターンを開始しない。
    it('keeps an injected user message inside the open turn', () => {
      for (const source of [
        'background_notification',
        'cron',
        'mid_turn_message_injected',
        'agent_mention',
      ]) {
        const { turns, rows } = buildTrajectory([
          block(textBlock('user')),
          block(textBlock('user', { meta: { source } })),
        ]);

        expect(turns).toHaveLength(1);
        expect(rows.map((row) => row.kind)).toEqual(['user', 'user']);
        expect(turns[0]?.userRowKey).toBe(rows[0]?.key);
      }
    });

    it('resets request numbering context at a turn boundary', () => {
      const rows = buildTrajectory([
        block(textBlock('user')),
        requestTiming(),
        block(textBlock('assistant')),
        block(textBlock('user')),
        block(textBlock('assistant')),
      ]).rows;

      // The second turn has no request frame yet, so its message belongs to no
      // request rather than inheriting the first turn's.
      // 2 つ目のターンにはまだリクエストフレームが無いので、そのメッセージは 1 つ目のターンのリクエストを
      // 引き継がず、どのリクエストにも属さない。
      expect(rows.at(-1)?.requestIndex).toBeUndefined();
    });
  });

  // 【補足】行キー（row.key）の安定性に関する群。行キーは React の key や選択状態の保持に使われるため、
  // 同じ入力で毎回同じ値になり、古いページを先頭に追加（prepend）しても既存行のキーが変わらない必要がある。
  // キーは配列の位置ではなく、永続化されたレコード ID や call ID から作られる。
  describe('row identity', () => {
    const entries = (): TrajectoryEntry[] => [
      block(textBlock('user', { id: 'u1' })),
      requestTiming({}, 'rec-1'),
      block(textBlock('assistant', { id: 'a1' })),
      block(toolBlock('call_a', { id: 't1' })),
      toolTiming('call_a'),
    ];

    it('is stable across repeated projection', () => {
      const first = buildTrajectory(entries()).rows.map((row) => row.key);
      const second = buildTrajectory(entries()).rows.map((row) => row.key);
      expect(second).toEqual(first);
    });

    it('survives an older page being prepended', () => {
      const tail = entries();
      const before = buildTrajectory(tail).rows.map((row) => row.key);
      const after = buildTrajectory([
        block(textBlock('user', { id: 'older' })),
        requestTiming({}, 'rec-older'),
        ...tail,
      ]).rows.map((row) => row.key);

      expect(after.slice(-before.length)).toEqual(before);
    });

    it('indexes every row by its key', () => {
      const { rows, rowIndexByKey } = buildTrajectory(entries());
      expect(rowIndexByKey.size).toBe(rows.length);
      for (const [index, row] of rows.entries()) {
        expect(rowIndexByKey.get(row.key)).toBe(index);
      }
    });

    // 【補足】1 つの記録から複数ブロックが生まれた（sourceRecordIds が同じ）場合でも、キーが衝突しないこと。
    it('keeps keys unique when blocks share a source record', () => {
      const { rows, rowIndexByKey } = buildTrajectory([
        block(
          textBlock('assistant', {
            id: 'x',
            segmentId: undefined,
            sourceRecordIds: ['same'],
          }),
        ),
        block(
          textBlock('assistant', {
            id: 'y',
            segmentId: undefined,
            sourceRecordIds: ['same'],
          }),
        ),
      ]);

      expect(new Set(rows.map((row) => row.key)).size).toBe(2);
      expect(rowIndexByKey.size).toBe(2);
    });
  });

  // 【補足】250 ラウンド分の大きな入力でも、すべての行・ツールの時間が正しく組み立てられることを確認する
  // （フレームとブロックの対応付けが 1 回の走査で済む実装であることの回帰テスト）。
  it('folds a large window in one pass', () => {
    const entries: TrajectoryEntry[] = [block(textBlock('user'))];
    for (let i = 0; i < 250; i += 1) {
      entries.push(
        requestTiming({}, `rec-${i}`),
        block(textBlock('assistant')),
        block(toolBlock(`call_${i}`)),
        toolTiming(`call_${i}`),
      );
    }

    const { rows, turns } = buildTrajectory(entries);
    expect(rows).toHaveLength(1 + 250 * 3);
    expect(turns[0]).toMatchObject({ requestCount: 250, toolCount: 250 });
    expect(
      rows.filter((row) => row.kind === 'tool' && row.timing !== undefined),
    ).toHaveLength(250);
  });
});

// 【補足】ラッパーツールの計測フレームは、ラッパー名（tool_call）でも解決後の名前（mcp__server__lookup）でも
// 一致とみなし、無関係な名前は拒否する。所要時間 0ms でも正しく紐付くことも同時に確認している。
it.each(['tool_call', 'mcp__server__lookup', 'wrong_tool'])(
  'matches wrapper timing name %s without accepting unrelated tools',
  (toolName) => {
    const { rows } = buildTrajectory([
      block(
        toolBlock('wrapped', {
          toolName: 'tool_call',
          rawInput: { name: 'mcp__server__lookup', arguments: {} },
        }),
      ),
      toolTiming('wrapped', { toolName, durationMs: 0 }),
    ]);
    expect(rows.find((row) => row.kind === 'tool')?.timing?.durationMs).toBe(
      toolName === 'wrong_tool' ? undefined : 0,
    );
  },
);

// 【補足】ゴール（goal）機能が注入する user メッセージも、既存のターンの中に留まることを確認する。
it.each(['goal_runtime', 'goal_control'])(
  'keeps %s within the existing turn',
  (source) => {
    const { rows, turns } = buildTrajectory([
      block(textBlock('user')),
      block(toolBlock('first')),
      block(textBlock('user', { meta: { source } })),
      block(toolBlock('second')),
    ]);
    expect(turns).toHaveLength(1);
    expect(
      rows.filter((row) => row.kind === 'tool').map((row) => row.turnIndex),
    ).toEqual([1, 1]);
  },
);

// 【補足】リクエスト行は executionId（実行単位の ID）を保持するが、行キーは永続レコード ID 由来の
// 'req:record-1' のままで、executionId に置き換わらないことを確認する。
it('preserves execution identity without replacing the persistent row key', () => {
  const trajectory = buildTrajectory([
    requestTiming({ executionId: 'execution-1' }, 'record-1'),
  ]);
  expect(trajectory.rows[0]).toMatchObject({
    kind: 'request',
    executionId: 'execution-1',
    key: 'req:record-1',
  });
  expect(trajectory.rows).toHaveLength(1);
});
