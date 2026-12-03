/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonTextTranscriptBlock,
  DaemonToolTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import {
  buildTrajectorySearchIndex,
  filterTrajectory,
  type TrajectoryFilter,
} from './filterTrajectory';
import type { Trajectory, TrajectoryRow, TrajectoryToolRow } from './types';

// 【補足】このファイルの役割: trajectory/filterTrajectory.ts の検索・絞り込み機能を検証する。
// トラジェクトリパネルでは、行をキーワード（query）・種類（type: user/request/message/tool/other）・
// 状態（status: success/error/cancelled/running/unknown）で絞り込める。処理は 2 段階:
//   1. buildTrajectorySearchIndex(trajectory): 各行から検索対象の文字列（小文字化済み fields）と正規化した状態を抜き出し、索引を作る
//   2. filterTrajectory(index, filter): 索引に対して条件に合う行キーを元の順序で返す
// ツールの入出力（rawInput/rawOutput）は巨大・深い入れ子・循環参照・バイナリ（base64 画像等）を含みうるので、
// 索引作成には多数の上限（予算: budget）がある。メタデータ 2048 文字、本文 8192 文字、ツール入出力スロット各 4096 文字、
// 読み込み範囲全体の本文 2 MiB、深さ 8、ノード数 512 など。上限に達して切り捨てた行の数は truncatedCount で UI に伝える。
// 後半の describe はこれらの予算が守られ、かつ重要な情報（最新の出力、ID 類）が優先して残ることを検証している。

// 【補足】以下はテスト用の行ファクトリ。text は user 行または思考メッセージ行、tool はツール行を作る。
// matches(rows, filter) は「索引を作って絞り込み、該当した行キーの配列を返す」ショートカット。
const base = {
  clientReceivedAt: 0,
  createdAt: 0,
  updatedAt: 0,
  sourceRecordIds: [],
};

function text(key: string, value: string, kind: 'user' | 'message' = 'user') {
  const block: DaemonTextTranscriptBlock = {
    ...base,
    id: key,
    kind: kind === 'user' ? 'user' : 'thought',
    text: value,
    segmentId: key,
  };
  return {
    key,
    turnIndex: 1,
    depth: 0,
    ...(kind === 'user'
      ? { kind: 'user' as const, block }
      : { kind: 'message' as const, block, thought: true }),
  };
}

function tool(
  key: string,
  over: Partial<DaemonToolTranscriptBlock> = {},
): TrajectoryToolRow {
  return {
    key,
    kind: 'tool',
    depth: 0,
    turnIndex: 1,
    block: {
      ...base,
      id: key,
      kind: 'tool',
      toolCallId: key,
      title: '',
      toolName: 'read_file',
      status: 'completed',
      preview: { kind: 'file_read', path: 'note.txt' },
      ...over,
    },
  };
}

function trajectory(rows: TrajectoryRow[]): Trajectory {
  return {
    rows,
    turns: [],
    rowIndexByKey: new Map(rows.map((row, i) => [row.key, i])),
  };
}

function matches(rows: TrajectoryRow[], over: Partial<TrajectoryFilter> = {}) {
  return filterTrajectory(buildTrajectorySearchIndex(trajectory(rows)), {
    query: '',
    type: 'all',
    status: 'all',
    ...over,
  });
}

// 【補足】2 ターン分の代表的な行の集合（中国語テキストを含むのは多言語の部分一致を確認するため）。
// T1 は失敗、T2 はキャンセル、R2 はエラーのリクエスト。
const fixture: TrajectoryRow[] = [
  text('U1', '检查配置'),
  {
    key: 'R1',
    kind: 'request',
    turnIndex: 1,
    depth: 0,
    status: 'ok',
    model: 'qwen-A',
    timing: { startedAt: 0, durationMs: 1000 },
  },
  tool('T1', { status: 'failed', rawOutput: '配置损坏' }),
  tool('T2', { status: 'cancelled', toolName: 'run_shell' }),
  text('M1', '配置已记录', 'message'),
  text('U2', '复核'),
  {
    key: 'R2',
    kind: 'request',
    turnIndex: 2,
    depth: 0,
    status: 'error',
    model: 'qwen-B',
    timing: { startedAt: 4000, durationMs: 500 },
  },
  { ...tool('T3'), timing: { durationMs: 300 } },
];

describe('filterTrajectory', () => {
  // 【補足】キーワード・種類・状態の組み合わせごとに、該当行が元の順序で返ることを表形式で確認する。
  // 空白だけのクエリは「条件なし」として全行を返す。%j はテスト名に値を JSON で埋め込む指定。
  it.each([
    [{ query: '配置' }, ['U1', 'T1', 'M1']],
    [{ type: 'tool', status: 'error' }, ['T1']],
    [{ status: 'error' }, ['T1', 'R2']],
    [{ query: 'qwen-A' }, ['R1']],
    [{ query: 'read_file' }, ['T1', 'T3']],
    [{ type: 'message' }, ['M1']],
    [{ status: 'cancelled' }, ['T2']],
    [{ query: '   ' }, ['U1', 'R1', 'T1', 'T2', 'M1', 'U2', 'R2', 'T3']],
  ] satisfies Array<[Partial<TrajectoryFilter>, string[]]>)(
    'returns ordered direct matches for %j',
    (filter, expected) => expect(matches(fixture, filter)).toEqual(expected),
  );

  // 【補足】検索は正規表現ではなくリテラル（文字どおり）の部分一致で、大文字小文字を区別しない。
  // 前後の空白は無視するが、途中の空白（2 つ連続など）はそのまま比較する。
  it('matches literal text case-insensitively, keeping internal spaces', () => {
    const rows = [text('a', 'Hello  [world].*')];
    expect(matches(rows, { query: ' HELLO  [WORLD].* ' })).toEqual(['a']);
    expect(matches(rows, { query: 'hello [world]' })).toEqual([]);
    expect(matches(rows, { query: '^hello' })).toEqual([]);
  });

  // 【補足】ツール名・タイトル・JSON のキー・値はそれぞれ別のフィールドとして索引化され、
  // 連結した文字列（'alphabeta' 等）が境界をまたいで誤ヒットしないことを確認する。
  it('keeps metadata, object keys and scalar fields separate', () => {
    const rows = [
      tool('a', {
        toolName: 'alpha',
        title: 'beta',
        rawInput: { gamma: 'delta', parts: ['epsilon', 'zeta'] },
      }),
    ];
    expect(matches(rows, { query: 'gamma' })).toEqual(['a']);
    for (const query of [
      'alphabeta',
      'alpha beta',
      'gammadelta',
      'epsilonzeta',
    ])
      expect(matches(rows, { query })).toEqual([]);
  });

  it.each([
    ['success', 'success'],
    ['completed', 'success'],
    ['error', 'error'],
    ['failed', 'error'],
    ['cancelled', 'cancelled'],
    ['canceled', 'cancelled'],
    ['pending', 'running'],
    ['in_progress', 'running'],
    ['running', 'running'],
    ['unexpected', 'unknown'],
    ['', 'unknown'],
  ] satisfies Array<[string, TrajectoryFilter['status']]>)(
    // 【補足】ツールブロックのさまざまな状態文字列（completed/failed/canceled/in_progress 等）が、
    // 絞り込み用の 5 種類の状態に正規化されることを確認する。
    'normalizes tool state %s to %s',
    (status, expected) =>
      expect(matches([tool('a', { status })], { status: expected })).toEqual([
        'a',
      ]),
  );

  // 【補足】計測フレーム由来の toolStatus があれば、ブロックの status より優先する。
  // また 'unknown' 状態を持つのはリクエスト/ツールなどの実行行だけで、テキスト行は状態を持たない（unknown に該当しない）。
  it('uses timing status over block status and gives only execution rows unknown', () => {
    const row = {
      ...tool('a', { status: 'failed' }),
      toolStatus: 'success' as const,
    };
    expect(matches([row], { status: 'success' })).toEqual(['a']);
    expect(matches([row], { status: 'error' })).toEqual([]);
    expect(
      matches(
        [
          text('b', 'unknown'),
          { ...fixture[1], status: 'unknown' } as TrajectoryRow,
        ],
        {
          status: 'unknown',
        },
      ),
    ).toEqual(['R1']);
  });

  // 【補足】rawOutput に null/false/0/'' のような「偽値だが記録はされている値」がある場合、content へ
  // フォールバックしない（undefined の場合だけフォールバックする。次のテスト）。`||` ではなく
  // undefined 判定を使っていることの回帰テスト。
  it.each([null, false, 0, ''])(
    'does not fall back from recorded %j output',
    (rawOutput) => {
      const rows = [tool('a', { rawOutput, content: 'fallback-only' })];
      expect(matches(rows, { query: 'fallback-only' })).toEqual([]);
      if (rawOutput !== '') {
        expect(matches(rows, { query: String(rawOutput) })).toEqual(['a']);
      }
    },
  );

  it('falls back from undefined output to content text', () => {
    expect(
      matches([tool('a', { content: 'fallback-only' })], {
        query: 'fallback-only',
      }),
    ).toEqual(['a']);
  });

  // 【補足】MCP 形式などのツール出力から、テキストやリソース名・リソース本文は索引化し、画像・音声・base64・
  // data URI・バイト配列などのバイナリ本体は除外する（無意味なヒットや索引の肥大化を防ぐ）。
  it('extracts typed text and resource names, excluding binary bodies', () => {
    const rawOutput = [
      { type: 'content', content: { type: 'text', text: 'visible-text' } },
      { type: 'image', data: 'secret-image', mimeType: 'image/png' },
      { type: 'audio', data: 'secret-audio' },
      {
        type: 'resource',
        name: 'safe-name',
        resource: { text: 'inline-resource-text' },
      },
      { inlineData: { data: 'secret-inline' } },
      { mimeType: 'image/png', data: 'secret-mime' },
      { base64: 'secret-base64' },
      'data:image/png;base64,secret-data',
      new Uint8Array([115, 101, 99, 114, 101, 116]),
    ];
    const rows = [tool('a', { rawOutput })];
    expect(matches(rows, { query: 'visible-text' })).toEqual(['a']);
    expect(matches(rows, { query: 'safe-name' })).toEqual(['a']);
    expect(matches(rows, { query: 'inline-resource-text' })).toEqual(['a']);
    for (const query of ['secret', 'image/png', '115'])
      expect(matches(rows, { query })).toEqual([]);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(0);
  });

  // 【補足】メッセージに添付された画像・ファイルの中身は検索対象にしない。
  it('does not index message attachments or hidden transcript fields', () => {
    const row = text('a', 'hello');
    row.block.images = [{ data: 'secret-image', mimeType: 'image/png' }];
    row.block.files = [
      { name: 'secret-file', mimeType: 'text/plain', text: 'secret-body' },
    ];
    expect(matches([row], { query: 'secret' })).toEqual([]);
  });

  // 【補足】'other' 種別の行（ユーザーのシェル実行、プロンプトのキャンセル、デバッグ表示など）は、
  // 明示的に許可したフィールド（command/text/reason）だけを索引化し、cwd や data などは対象外。
  // また other 行は状態を持たないので status: 'unknown' にも該当しない。
  it('indexes only the explicit other-block body whitelist', () => {
    const rows: TrajectoryRow[] = [
      {
        key: 's',
        kind: 'other',
        turnIndex: 1,
        depth: 0,
        block: {
          ...base,
          id: 's',
          kind: 'user_shell',
          command: 'command-needle',
          text: 'output-needle',
          cwd: 'hidden-cwd',
        },
      },
      {
        key: 'p',
        kind: 'other',
        turnIndex: 1,
        depth: 0,
        block: {
          ...base,
          id: 'p',
          kind: 'prompt_cancelled',
          reason: 'reason-needle',
        },
      },
      {
        key: 'd',
        kind: 'other',
        turnIndex: 1,
        depth: 0,
        block: {
          ...base,
          id: 'd',
          kind: 'debug',
          text: 'debug-needle',
          data: { secret: 'hidden-data' },
        },
      },
    ];
    expect(matches(rows, { query: 'needle' })).toEqual(['s', 'p', 'd']);
    expect(matches(rows, { query: 'hidden' })).toEqual([]);
    expect(matches(rows, { type: 'other', status: 'unknown' })).toEqual([]);
  });
});

// 【補足】索引作成時の各種上限（予算）と、バイナリ除外の判定精度を検証する群。
describe('buildTrajectorySearchIndex budgets', () => {
  // 【補足】type: 'file' や 'resource_link' のような「コンテンツっぽい」type 名を持つ普通の JSON でも、
  // パスや URI などのフィールドは索引に残す（バイナリと誤判定しない）。
  it('keeps ordinary JSON fields despite content-like type names', () => {
    const rows = [
      tool('a', { rawInput: { type: 'file', path: '/etc/hosts-needle' } }),
    ];
    expect(matches(rows, { query: 'hosts-needle' })).toEqual(['a']);
    expect(
      matches(
        [
          tool('a', {
            rawOutput: {
              type: 'resource_link',
              uri: 'file:///repo/link-needle',
            },
          }),
        ],
        { query: 'link-needle' },
      ),
    ).toEqual(['a']);
  });

  // 【補足】'data: ' で始まる SSE（Server-Sent Events）の行や普通の文章を data URI と誤認して、
  // 後ろの本文まで捨ててしまわないことを確認する。
  it('retains prose after SSE data frames and ordinary data prefixes', () => {
    expect(
      matches(
        [tool('a', { rawOutput: 'data: {"event":"ping"}\nerror: oom-needle' })],
        { query: 'oom-needle' },
      ),
    ).toEqual(['a']);
    expect(
      matches([text('u', '  data: the deployment failed with prompt-needle')], {
        query: 'prompt-needle',
      }),
    ).toEqual(['u']);
  });

  // 【補足】文章中に埋め込まれた data URI（base64 画像）は除外し、前後の文章は別々の断片として残す。
  // 別断片なので、除外部分をまたいだ 'before  after' のような検索はヒットしない。
  it('excludes embedded URI payloads while retaining surrounding prose separately', () => {
    const rows = [
      tool('a', {
        rawOutput:
          'before-needle<img src="data:image/png;base64,' +
          'A'.repeat(9000) +
          '">after-needle',
      }),
    ];
    expect(matches(rows, { query: 'after-needle' })).toEqual(['a']);
    expect(matches(rows, { query: 'before-needle' })).toEqual(['a']);
    expect(matches(rows, { query: 'AAAA' })).toEqual([]);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(0);
    expect(
      matches(
        [tool('a', { rawOutput: 'before data:image/png;base64,AAAA after' })],
        { query: 'before  after' },
      ),
    ).toEqual([]);
  });

  // 【補足】base64 でない data URI（パーセントエンコード形式）も中身は除外し、後続のテキストは残す。
  it('excludes non-base64 data URI payloads without dropping later text', () => {
    const rows = [
      tool('a', {
        rawOutput: 'data:text/plain,secret-percent%20payload after-needle',
      }),
    ];
    expect(matches(rows, { query: 'secret-percent' })).toEqual([]);
    expect(matches(rows, { query: 'after-needle' })).toEqual(['a']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(0);
  });

  // 【補足】除外対象の data URI が巨大（10 万文字）でも、元文字列の走査量には上限（SOURCE_SCAN_LIMIT = 65536）がある。
  // 上限を超えた後ろの文章は索引化されず、その分は truncatedCount に計上される。
  it('limits source scanning across values, reporting unscanned prose', () => {
    const rows = [
      tool('a', {
        rawOutput:
          'data:image/png;base64,' + 'A'.repeat(100_000) + ' tail-needle',
      }),
    ];
    expect(matches(rows, { query: 'AAAA' })).toEqual([]);
    expect(matches(rows, { query: 'tail-needle' })).toEqual([]);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】`data` キーの値が文字列ならバイナリとみなして除外するが、オブジェクトなら中身（text）を索引化する。
  // 同じオブジェクト内の他のキー（detail）も残る。
  it('preserves structured data values while excluding binary string payloads', () => {
    const rows = [
      tool('a', {
        rawOutput: [
          { data: 'secret-bare' },
          { data: { text: 'structured-needle' } },
          { data: 'A'.repeat(5000), detail: 'after-needle' },
        ],
      }),
    ];
    expect(matches(rows, { query: 'structured-needle' })).toEqual(['a']);
    expect(matches(rows, { query: 'after-needle' })).toEqual(['a']);
    expect(matches(rows, { query: 'secret-bare' })).toEqual([]);
    expect(matches(rows, { query: 'AAAA' })).toEqual([]);
  });

  // 【補足】メタデータの予算（2048 文字）を長いタイトルが使い切る前に、callId・親 callId・サブエージェント種別といった
  // 識別子を先に索引へ入れる（ID での検索を確実にするため）。タイトルは切り捨てられ truncatedCount = 1。
  it('retains call identities before spending metadata on a long title', () => {
    const rows = [
      tool('a', {
        title: 'y'.repeat(3000),
        toolCallId: 'call-needle',
        parentToolCallId: 'parent-needle',
        subagentType: 'code-reviewer',
      }),
    ];
    for (const query of ['call-needle', 'parent-needle', 'code-reviewer'])
      expect(matches(rows, { query })).toEqual(['a']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】ユーザーのシェル実行記録では、コマンドと出力にそれぞれ独立した枠（4096 文字）を割り当てる。
  // 片方が長くてももう片方は検索でき、枠を超えたコマンドの末尾は検索できない。
  it('reserves independent command and output slots for user shell records', () => {
    const shell = (command: string, output: string): TrajectoryRow => ({
      key: 's',
      kind: 'other',
      turnIndex: 1,
      depth: 0,
      block: { ...base, id: 's', kind: 'user_shell', command, text: output },
    });
    expect(
      matches([shell('c'.repeat(8192), 'output-needle')], {
        query: 'output-needle',
      }),
    ).toEqual(['s']);
    expect(
      matches([shell('command-needle', 'o'.repeat(8192))], {
        query: 'command-needle',
      }),
    ).toEqual(['s']);
    expect(
      matches([shell('c'.repeat(4096) + 'command-tail', 'short')], {
        query: 'command-tail',
      }),
    ).toEqual([]);
  });

  // 【補足】範囲全体の本文予算（2 MiB）は、行ごとの最大枠（8192）ではなく実際に使った文字数で消費する。
  // 短い行が 600 行あっても予算を使い切らず、最後の行も検索できる。
  it('charges short bodies by consumed rather than reserved window allowance', () => {
    const rows = Array.from({ length: 600 }, (_, i) =>
      text(`m${i}`, 'short-body'),
    );
    rows.push(text('last', 'window-tail-needle'));
    expect(matches(rows, { query: 'window-tail-needle' })).toEqual(['last']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(0);
  });

  // 【補足】'İ'（U+0130）は小文字化すると 'i' + 結合文字の 2 文字に増える。予算は小文字化前の元の文字数で
  // 計算するので、8192 文字ちょうどなら切り捨てにならないことを確認する。
  it('allocates source code units before Unicode lowercase expansion', () => {
    const rows = [text('u', '\u0130'.repeat(8192))];
    const index = buildTrajectorySearchIndex(trajectory(rows));
    expect(index.rows[0].fields[1]).toBe('i\u0307'.repeat(8192));
    expect(index.truncatedCount).toBe(0);
  });

  // 【補足】Proxy で配列要素の読み取り回数を数え、ノード予算（空文字の場合）やテキスト予算（4096 文字の場合）を
  // 使い切った後は、1 万要素の配列でもそれ以上要素を読まないことを確認する（巨大入力での CPU 浪費を防ぐ）。
  it('bounds actual array element reads after exhausting node and text budgets', () => {
    for (const value of ['', 'x'.repeat(4096)]) {
      let reads = 0;
      const input = new Proxy(
        Array.from({ length: 10000 }, () => value),
        {
          get(target, key, receiver) {
            if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
            return Reflect.get(target, key, receiver);
          },
        },
      );
      const index = buildTrajectorySearchIndex(
        trajectory([tool('a', { rawInput: input })]),
      );
      expect(reads).toBeLessThanOrEqual(value ? 1 : 255);
      expect(index.truncatedCount).toBe(1);
    }
  });

  // 【補足】自分自身を参照する循環オブジェクトの同じテキストを何度も数えて予算を使い果たし、
  // 後ろの兄弟フィールド（tail）が索引化されなくなる、ということが起きないことを確認する。
  it('does not let cyclic repeated text starve subsequent sibling fields', () => {
    const cycle: Record<string, unknown> = { text: 'x'.repeat(1000) };
    cycle['self'] = cycle;
    expect(
      matches(
        [tool('a', { rawInput: { payload: cycle, tail: 'tail-needle' } })],
        { query: 'tail-needle' },
      ),
    ).toEqual(['a']);
  });

  // 【補足】メタデータ（ツール名・タイトル等）には本文とは別の 2048 文字の上限があり、超えた分は切り捨てる。
  it('caps metadata separately, preserving field boundaries', () => {
    const row = tool('a', {
      toolName: 'x'.repeat(2048),
      title: 'metadata-tail',
    });
    const index = buildTrajectorySearchIndex(trajectory([row]));
    expect(index.truncatedCount).toBe(1);
    expect(index.rows[0].fields.join('').length).toBe(2048);
    expect(matches([row], { query: 'metadata-tail' })).toEqual([]);
  });

  // 【補足】ツールの入力と出力にはそれぞれ独立した 4096 文字の枠がある。長い入力が出力の枠を食わない。
  it('reserves independent 4096 character slots for tool input and output', () => {
    const rows = [
      tool('a', {
        rawInput: 'x'.repeat(4096) + 'input-tail',
        rawOutput: 'output-present',
      }),
    ];
    expect(matches(rows, { query: 'input-tail' })).toEqual([]);
    expect(matches(rows, { query: 'output-present' })).toEqual(['a']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】テキスト本文は小文字化の前に 8192 文字で切る。fields[1] が本文（fields[0] はメタデータ）。
  it('caps text bodies at 8192 code units before lowercasing', () => {
    const rows = [text('a', 'X'.repeat(8192) + 'body-tail')];
    const index = buildTrajectorySearchIndex(trajectory(rows));
    expect(index.rows[0].fields[1]).toBe('x'.repeat(8192));
    expect(index.truncatedCount).toBe(1);
    expect(matches(rows, { query: 'body-tail' })).toEqual([]);
  });

  // 【補足】範囲全体の本文予算（2 MiB = 8192 × 256）は新しい行から順に割り当てる。ユーザーが探すのは
  // 最近の出来事であることが多いため、最後の行の本文は必ず検索でき、古い行の方が切り捨てられる。
  it('allocates the window body budget newest-first', () => {
    const rows: TrajectoryRow[] = Array.from({ length: 256 }, (_, i) =>
      text(`m${i}`, 'x'.repeat(8192)),
    );
    rows.push(tool('last', { toolName: 'late-tool', rawOutput: 'late-body' }));
    const index = buildTrajectorySearchIndex(trajectory(rows));
    expect(index.truncatedCount).toBe(1);
    expect(
      filterTrajectory(index, {
        query: 'late-tool',
        type: 'all',
        status: 'all',
      }),
    ).toEqual(['last']);
    expect(
      filterTrajectory(index, {
        query: 'late-body',
        type: 'all',
        status: 'all',
      }),
    ).toEqual(['last']);
  });

  // 【補足】予算を使い切っても最新の出力（ECONNRESET）は検索でき、古い行もメタデータ（行キー由来の ID）では
  // 検索できる。索引の行順は元の順序のまま、入力配列（freeze 済み）は書き換えない。
  it('keeps recent output after window exhaustion and preserves source order', () => {
    const rows = Array.from({ length: 600 }, (_, i) =>
      tool(`older-${i}`, { rawOutput: 'x'.repeat(4096) }),
    );
    rows.push(tool('latest', { rawOutput: 'ECONNRESET at latest call' }));
    const keys = rows.map((row) => row.key);
    const filter: TrajectoryFilter = { query: '', type: 'all', status: 'all' };
    Object.freeze(rows);
    const index = buildTrajectorySearchIndex(trajectory(rows));
    expect(index.rows.map((row) => row.key)).toEqual(keys);
    expect(rows.map((row) => row.key)).toEqual(keys);
    expect(filterTrajectory(index, { ...filter, query: 'econnreset' })).toEqual(
      ['latest'],
    );
    expect(filterTrajectory(index, { ...filter, query: 'older-0' })).toEqual([
      'older-0',
    ]);
    expect(index.rows[0].fields.some((field) => field.includes('xxxxx'))).toBe(
      false,
    );
    expect(index.truncatedCount).toBeGreaterThan(0);
    expect(filterTrajectory(index, filter)).toEqual(keys);
  });

  // 【補足】rawOutput が無く content にフォールバックした場合でも、埋め込みリソースの本文と URI は検索でき、
  // mimeType は検索対象外。
  it('searches embedded resource text and URI through the content fallback', () => {
    const rows = [
      tool('a', {
        content: [
          {
            type: 'content',
            content: {
              type: 'resource',
              resource: {
                uri: 'file:///log',
                text: 'request timeout',
                mimeType: 'text/plain',
              },
            },
          },
        ],
      }),
    ];
    expect(matches(rows, { query: 'timeout' })).toEqual(['a']);
    expect(matches(rows, { query: 'file:///log' })).toEqual(['a']);
    expect(matches(rows, { query: 'text/plain' })).toEqual([]);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(0);
  });

  // 【補足】リソース本文も枠（4096 文字）で切り、blob / data といったバイナリ本体は除外する。
  it('keeps resource text bounded and excludes embedded binary payloads', () => {
    const rows = [
      tool('a', {
        rawOutput: {
          resource: {
            uri: 'file:///log',
            blob: 'secret-blob',
            data: 'secret-data',
            text: 'resource-front ' + 'x'.repeat(4096) + 'resource-tail',
          },
        },
      }),
    ];
    expect(matches(rows, { query: 'resource-front' })).toEqual(['a']);
    for (const query of ['resource-tail', 'secret-blob', 'secret-data'])
      expect(matches(rows, { query })).toEqual([]);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】ノード数の予算も入力と出力で別枠（各 256）。入力の大量ノードで出力の索引化が妨げられない。
  it('limits input nodes without consuming output nodes', () => {
    const rows = [
      tool('a', {
        rawInput: Array.from({ length: 1000 }, () => ''),
        rawOutput: 'output-present',
      }),
    ];
    expect(matches(rows, { query: 'output-present' })).toEqual(['a']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】プロパティが多いオブジェクトで、ノード予算を超えた先のプロパティ（getter が例外を投げる）には
  // アクセスしないことを確認する。例外が出ればテスト失敗になる仕掛け。
  it('does not access broad-object properties beyond the node budget', () => {
    const value: Record<string, unknown> = {};
    for (let i = 0; i < 127; i++) {
      Object.defineProperty(value, `k${i}`, { enumerable: true, value: '' });
    }
    Object.defineProperty(value, 'unvisited', {
      enumerable: true,
      get: () => {
        throw new Error('unbounded traversal');
      },
    });
    const index = buildTrajectorySearchIndex(
      trajectory([tool('a', { rawInput: value })]),
    );
    expect(index.truncatedCount).toBe(1);
  });

  // 【補足】9 段の入れ子配列の奥（深さ上限 8 を超える）は索引化されず、循環参照は一度だけたどって停止する。
  // どちらも切り捨てとして数えられ truncatedCount = 2。
  it('caps traversal depth and handles cycles', () => {
    let value: unknown = 'deep-tail';
    for (let i = 0; i < 9; i++) value = [value];
    const cycle: Record<string, unknown> = { text: 'cycle-front' };
    cycle['self'] = cycle;
    const rows = [
      tool('deep', { rawInput: value }),
      tool('cycle', { rawOutput: cycle }),
    ];
    expect(matches(rows, { query: 'deep-tail' })).toEqual([]);
    expect(matches(rows, { query: 'cycle-front' })).toEqual(['cycle']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(2);
  });

  // 【補足】深さ上限に達したオブジェクトのプロパティは読みに行かない（getter が呼ばれれば例外で失敗する）。
  it('stops broad-object traversal when the depth limit is reached', () => {
    const leaf: Record<string, unknown> = {};
    Object.defineProperty(leaf, 'unvisited', {
      enumerable: true,
      get: () => {
        throw new Error('depth limit must stop property reads');
      },
    });
    let value: unknown = leaf;
    for (let i = 0; i < 8; i++) value = [value];
    expect(
      buildTrajectorySearchIndex(trajectory([tool('a', { rawInput: value })]))
        .truncatedCount,
    ).toBe(1);
  });

  // 【補足】元文字列の走査量の上限は、値ごとではなく 1 つの枠（入力スロット）全体で共有する。
  // 3 万文字の data URI が 3 つあれば上限を超え、その後ろの 'input-tail' は索引化されない。出力側は影響を受けない。
  it('shares the source scanning allowance across all values in a slot', () => {
    const uri = 'data:image/png;base64,' + 'A'.repeat(30_000);
    const rows = [
      tool('a', {
        rawInput: [uri, uri, uri, 'input-tail'],
        rawOutput: 'output-present',
      }),
    ];
    expect(matches(rows, { query: 'input-tail' })).toEqual([]);
    expect(matches(rows, { query: 'output-present' })).toEqual(['a']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】要素数 100 万の疎（sparse）配列でも全要素を回らずに打ち切り、出力側の検索は可能なまま。
  it('bounds visits of sparse arrays and preserves output availability', () => {
    const rows = [
      tool('a', {
        rawInput: new Array(1_000_000),
        rawOutput: 'output-present',
      }),
    ];
    expect(matches(rows, { query: 'output-present' })).toEqual(['a']);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
  });

  // 【補足】1 つの行で入力・出力・タイトルの 3 つの上限を超えても truncatedCount は行単位で 1 回だけ数える。
  // structuredClone（ディープコピー）と比較して、入力データを書き換えていないことも確認する。
  it('counts multiple limits within one record once and leaves input immutable', () => {
    const rows = [
      tool('a', {
        rawInput: 'x'.repeat(4097),
        rawOutput: 'y'.repeat(4097),
        title: 'z'.repeat(2049),
      }),
    ];
    const before = structuredClone(rows);
    expect(buildTrajectorySearchIndex(trajectory(rows)).truncatedCount).toBe(1);
    expect(rows).toEqual(before);
  });
});
