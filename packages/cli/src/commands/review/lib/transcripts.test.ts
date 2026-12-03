/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The defensive branches of the transcript reader, in isolation. They exist
// because the files come off disk while agents may still be writing them — a
// partial last line, an empty file materialised before the first record, a file
// that is not a transcript at all — and the reader must degrade to "this is not
// evidence" rather than throw and take the whole coverage check down.
//
// 日本語
// トランスクリプト読み取り処理の防御的な分岐を、単体で検証する。これらの分岐が存在するのは、
// エージェントがまだ書き込み中かもしれないファイルをディスクから読むためだ。最終行が書きかけ、
// 最初のレコードより前に作られた空ファイル、そもそもトランスクリプトでないファイルなどがあり得る。
// 読み取り処理は例外を投げて確認範囲の検査（coverage check）全体を止めるのではなく、
// 「これは証拠にならない」として扱うよう縮退しなければならない。
//
// 【補足】このファイルの役割: lib/transcripts.ts の単体テスト。
// transcripts.ts は、ハーネス（qwen-code 本体）が書くサブエージェントの記録
// `<projectDir>/subagents/<sessionId>/agent-<id>.jsonl`（1 行 1 イベントの JSON Lines）を読み、
// 起動プロンプト・成功したツール呼び出し・差分ファイルの読み取り範囲・最終テキストなどを AgentRecord にまとめる。
// 主な呼び出し元: lib/coverage.ts（確認範囲の検査）、lib/retirement.ts、lib/layer-audit-gate.ts、
// recover-findings.ts、cost-ledger.ts。
// オーケストレーター（検査される側）が書いたファイルではなく、ハーネスの記録だけを証拠として使うのが設計意図。
// 各テストは一時ディレクトリに jsonl を書き、環境変数 QWEN_CODE_PROJECT_DIR / QWEN_CODE_SESSION_ID を
// 模した ENV を渡して読み取り結果を検証する。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
  utimesSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readTranscripts,
  readRunTranscripts,
  priorSessionDirs,
  wasGivenTheDiff,
  transcriptDir,
  TranscriptsUnavailableError,
  type AgentRecord,
  serializedArgsNamePath,
} from './transcripts.js';
import { appendRunSession, recordResume } from './run-ledger.js';
import { arePermissionBitsEnforced } from '../../../test-utils/permission-bits.js';

// 【補足】各テストで共有する一時ディレクトリと、process.env の代わりに渡す環境変数オブジェクト。
// 本物の process.env を汚さないよう、関数の引数として明示的に渡す設計になっている。
let dir: string;
let ENV: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'transcripts-'));
  ENV = { QWEN_CODE_PROJECT_DIR: dir, QWEN_CODE_SESSION_ID: 'S1' };
  mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// 【補足】現在のセッション S1 のトランスクリプトディレクトリにファイルを書くヘルパー。
function file(name: string, contents: string): void {
  writeFileSync(join(dir, 'subagents', 'S1', name), contents);
}

// 【補足】transcriptDir(env): ディレクトリは環境変数だけから決まり、モデルが渡すパスは使わない。
// 2 つのキーがそろわなければ TranscriptsUnavailableError（インフラ側の問題）を投げることを確認する。
describe('transcriptDir — resolved from the environment only', () => {
  it('throws when the CLI exported neither key', () => {
    expect(() => transcriptDir({})).toThrow(TranscriptsUnavailableError);
  });

  it('throws when only one key is present', () => {
    expect(() => transcriptDir({ QWEN_CODE_SESSION_ID: 'S1' })).toThrow(
      TranscriptsUnavailableError,
    );
    expect(() => transcriptDir({ QWEN_CODE_PROJECT_DIR: '/p' })).toThrow(
      TranscriptsUnavailableError,
    );
  });
});

// 【補足】readTranscripts(since, env, diffPath?): 現在のセッションのトランスクリプトを読む。
// 壊れた・無関係なファイルを例外にせず読み飛ばすことを検証する。
describe('readTranscripts — defensive parsing', () => {
  it('throws TranscriptsUnavailableError when the session dir is absent', () => {
    // Not a verdict about the agents — an infrastructure fact.
    // エージェントの良し悪しの判定ではなく、インフラ側の事実として扱う（だから専用の例外を投げる）。
    expect(() =>
      readTranscripts(undefined, {
        QWEN_CODE_PROJECT_DIR: join(dir, 'gone'),
        QWEN_CODE_SESSION_ID: 'S1',
      }),
    ).toThrow(TranscriptsUnavailableError);
  });

  // 【補足】拡張子が .jsonl でないファイルは対象外。
  it('skips a non-.jsonl file', () => {
    file('notes.txt', 'not a transcript');
    expect(readTranscripts(undefined, ENV)).toEqual([]);
  });

  it('skips the harness sidecar files beside a transcript', () => {
    // The harness writes sibling files per agent into this dir —
    // agent-transcript.ts writes `agent-<id>.meta.json` via writeAgentMeta,
    // and a meta carries an `agentId` key. Admitted by the filter, it would
    // parse to a phantom zero-tool-call AgentRecord: it is the
    // `.endsWith('.jsonl')` filter, not parseTranscript, that keeps it out.
    // ハーネスはこのディレクトリにエージェントごとの付随ファイルも書く。
    // agent-transcript.ts の writeAgentMeta が `agent-<id>.meta.json` を書き、その中に `agentId` キーがある。
    // フィルターを通してしまうと、ツール呼び出し 0 件の架空の AgentRecord として解析されてしまう。
    // それを防いでいるのは parseTranscript ではなく `.endsWith('.jsonl')` のフィルターである。
    file(
      'agent-a1.jsonl',
      JSON.stringify({
        agentId: 'a1',
        agentName: 'general-purpose',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'chunk 1 of 1' }] },
      }) + '\n',
    );
    file(
      'agent-a1.meta.json',
      JSON.stringify({
        agentId: 'a1',
        agentType: 'general-purpose',
        description: 'dimension 1',
        parentSessionId: 'S1',
        parentAgentId: null,
        createdAt: '2026-08-03T10:06:00.000Z',
        status: 'completed',
      }),
    );
    file('agent-a1.jsonl.stream', 'streaming text, not jsonl records');
    const recs = readTranscripts(undefined, ENV);
    expect(recs).toHaveLength(1);
    expect(recs[0].agentId).toBe('a1');
  });

  // 【補足】最初のレコードが書かれる前の空ファイルは、レコードなしとして読み飛ばす。
  it('skips an empty transcript file', () => {
    file('agent-empty.jsonl', '');
    expect(readTranscripts(undefined, ENV)).toEqual([]);
  });

  it('skips a transcript whose records carry no agentId', () => {
    // A file of well-formed JSON that is not an agent transcript.
    // JSON としては正しいが、エージェントのトランスクリプトではないファイル。
    file('agent-x.jsonl', JSON.stringify({ hello: 'world' }) + '\n');
    expect(readTranscripts(undefined, ENV)).toEqual([]);
  });

  it('tolerates a malformed final line — an agent still writing', () => {
    // The harness flushes per record; a reader can catch a half-written last
    // line. The complete records before it must still parse.
    // ハーネスはレコード単位でフラッシュするので、読み手は書きかけの最終行に出くわすことがある。
    // その前の完全なレコードは、それでも解析できなければならない。
    const good = {
      agentId: 'a1',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    file(
      'agent-a1.jsonl',
      JSON.stringify({
        ...good,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'chunk 1 of 1' }] },
      }) +
        '\n' +
        '{"type":"assistant","message":{"parts":[{"text":"partial', // truncated （途中で切れた行）
    );
    const recs = readTranscripts(undefined, ENV);
    expect(recs).toHaveLength(1);
    expect(recs[0].agentId).toBe('a1');
    expect(recs[0].launchPrompt).toBe('chunk 1 of 1');
  });

  // 【補足】functionCall（モデルのツール呼び出し）に対応する functionResponse が error なら、
  // 成功したツール呼び出しとして数えない。失敗した呼び出しは「作業した証拠」にならないため。
  it('counts only successful tool calls', () => {
    const b = { agentId: 'a1', agentName: 'general-purpose', sessionId: 'S1' };
    const call = {
      ...b,
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ functionCall: { name: 'read_file', args: {} } }],
      },
    };
    file(
      'agent-a1.jsonl',
      [
        JSON.stringify({
          ...b,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'chunk 1 of 1' }] },
        }),
        JSON.stringify(call),
        JSON.stringify({
          ...b,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { error: 'denied' }, // a FAILED call （失敗した呼び出し）
                },
              },
            ],
          },
        }),
      ].join('\n') + '\n',
    );
    const [rec] = readTranscripts(undefined, ENV);
    expect(rec.successfulToolCalls).toBe(0);
  });

  it('separates read_file calls from other tools that merely name a path', () => {
    // successfulReadFileArgs backs the checks where NAMING a path is not
    // OPENING it: a search over the findings file carries the same
    // stringified path in its args without reading a line of it.
    // successfulReadFileArgs は、パスを「挙げる」ことと「開く」ことを区別する検査の根拠になる。
    // 指摘ファイルを検索する呼び出しは、1 行も読まずに同じパス文字列を引数に含みうる。
    const b = { agentId: 'a1', agentName: 'general-purpose', sessionId: 'S1' };
    const pairs: object[] = [];
    for (const [name, args] of [
      ['read_file', { file_path: '/r/f.findings.md' }],
      ['search_file_content', { path: '/r/f.findings.md', pattern: 'Crit' }],
    ]) {
      pairs.push(
        {
          ...b,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [{ functionCall: { name, args } }],
          },
        },
        {
          ...b,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [{ functionResponse: { name, response: { output: 'ok' } } }],
          },
        },
      );
    }
    file(
      'agent-a1.jsonl',
      [
        JSON.stringify({
          ...b,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'chunk 1 of 1' }] },
        }),
        ...pairs.map((r) => JSON.stringify(r)),
      ].join('\n') + '\n',
    );
    const [rec] = readTranscripts(undefined, ENV);
    expect(rec.successfulToolCalls).toBe(2);
    expect(rec.successfulCallArgs).toHaveLength(2);
    expect(rec.successfulReadFileArgs).toHaveLength(1);
    expect(rec.successfulReadFileArgs[0]).toContain('/r/f.findings.md');
    expect(rec.successfulReadFileArgs[0]).not.toContain('search_file_content');
  });

  it('counts a diff read via serializedArgsNamePath, not a look-alike', () => {
    // The diff-read half of the shared needle: `diffToolCalls` is populated
    // only when `diffPath` is passed, and no other test passes one. A swap of
    // the two args at the `serializedArgsNamePath(JSON.stringify(args), path)`
    // call site (both strings, so it compiles) ships green and every coverage
    // gate then reads `diffToolCalls: 0`. Pin it with the exact read counted
    // and two look-alikes — a `.bak` sibling and a shell command that only
    // NAMES the diff — refused.
    // 共通の照合関数のうち、差分読み取り側の検証。`diffToolCalls` は `diffPath` を渡したときだけ集計され、
    // 他のテストはどれも渡さない。`serializedArgsNamePath(JSON.stringify(args), path)` の呼び出し箇所で
    // 2 引数を取り違えても（どちらも文字列なのでコンパイルは通る）テストは成功し、すべての確認範囲の
    // 判定が `diffToolCalls: 0` を読むことになる。そこで、正確な読み取り 1 件が数えられ、紛らわしい
    // 2 件（`.bak` の兄弟ファイルと、差分を名前で挙げるだけのシェルコマンド）が拒否されることを固定する。
    const b = { agentId: 'a1', agentName: 'general-purpose', sessionId: 'S1' };
    const call = (
      name: string,
      args: object,
      response: object = { output: 'ok' },
    ): object[] => [
      {
        ...b,
        type: 'assistant',
        message: { role: 'model', parts: [{ functionCall: { name, args } }] },
      },
      {
        ...b,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [{ functionResponse: { name, response } }],
        },
      },
    ];
    file(
      'agent-a1.jsonl',
      [
        // A plain object literal like its siblings — pre-stringifying it here
        // would let the trailing `.map` encode it twice, so `parseTranscript`
        // parses a bare string and silently drops the launch line.
        // 隣の要素と同じく素のオブジェクトリテラルにする。ここで先に文字列化すると末尾の `.map` で
        // 二重にエンコードされ、`parseTranscript` がただの文字列を解析して起動行を黙って捨ててしまう。
        {
          ...b,
          type: 'user',
          message: { role: 'user', parts: [{ text: 'chunk 1 of 1' }] },
        },
        ...call('read_file', { file_path: '/d.txt', offset: 0, limit: 40 }),
        ...call('read_file', { file_path: '/d.txt.bak' }),
        ...call('run_shell_command', { command: 'rm /d.txt' }),
        // A FAILED read of the diff: names it, but the response is an error.
        // Hoisting the `diffToolCalls++` / `diffReads.push` out of the
        // `!isErrorPart` branch would count this as a diff read.
        // 差分の読み取りに「失敗した」呼び出し。差分を指定しているが応答はエラー。
        // `diffToolCalls++` / `diffReads.push` を `!isErrorPart` の分岐の外へ移すと、これも差分の読み取りとして数えてしまう。
        ...call(
          'read_file',
          { file_path: '/d.txt', offset: 40, limit: 40 },
          { error: 'denied' },
        ),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    const [rec] = readTranscripts(undefined, ENV, '/d.txt');
    // The launch line survived — proof the fixture is single-encoded.
    // 起動行が残っていることが、フィクスチャが一重にしかエンコードされていない証拠になる。
    expect(rec.launchPrompt).toBe('chunk 1 of 1');
    // Only the ONE successful, exact-path read counts: not the `.bak`
    // sibling, not the shell mention, not the denied read.
    // 数えるのは、成功しかつパスが完全一致する 1 件の読み取りだけ。`.bak`、シェルでの言及、拒否された読み取りは数えない。
    expect(rec.diffToolCalls).toBe(1);
    // The RANGE too, not only the count: `range` is wired through the same
    // `namedTheDiff` decision, so dropping that wiring leaves the count
    // right and every chunk-coverage ruling — which reads the lines, not
    // the tally — with nothing to rule on. The denied read's [41, 80] is
    // absent, pinning the success gate on `diffReads` as well.
    // 件数だけでなく範囲も検証する。`range` は同じ `namedTheDiff` の判定を通って渡されるため、その配線を
    // 外すと件数は正しいまま、行を読む区画ごとの確認範囲の判定（集計値ではなく行範囲を見る）が判断材料を失う。
    // 拒否された読み取りの [41, 80] が含まれないことで、`diffReads` にも成功条件が掛かっていることを固定する。
    // 【補足】offset: 0, limit: 40 は 0 始まりの指定なので、記録される範囲は 1 始まりの [1, 40] になる。
    expect(rec.diffReads).toEqual([[1, 40]]);
    // The same gate guards the evidence lists the certification atoms read
    // (`openedBrief`, `readBrief`, `readFindingsPointer`): the denied read
    // must stay out of them too, not only out of the diff fields.
    // 同じ成功条件が、認定（certification）の判定要素が読む証拠リスト（`openedBrief`、`readBrief`、
    // `readFindingsPointer`）も守っている。拒否された読み取りは差分のフィールドだけでなく、これらからも除外される。
    expect(rec.successfulCallArgs).toHaveLength(3);
    expect(rec.successfulReadFileArgs).toHaveLength(2);
    // And with no diffPath the field stays 0, whatever was read.
    // diffPath を渡さなければ、何を読んでもこのフィールドは 0 のまま。
    expect(readTranscripts(undefined, ENV)[0].diffToolCalls).toBe(0);
  });
});

// 【補足】wasGivenTheDiff(rec, diffPath): 起動プロンプトに差分ファイルのパスが含まれていたか。
// 含まれていなければエージェントは差分を読みようがない「起動の欠陥」と判定される（lib/coverage.ts が使用）。
describe('wasGivenTheDiff', () => {
  const rec = (launchPrompt: string): AgentRecord => ({
    agentId: 'a',
    agentName: 'general-purpose',
    recordedSession: '',
    launchPrompt,
    successfulToolCalls: 0,
    diffToolCalls: 0,
    diffReads: [],
    successfulCallArgs: [],
    successfulReadFileArgs: [],
    finalText: '',
    returned: false,
    mtimeMs: 0,
  });

  it('is true only when the prompt names the diff path', () => {
    expect(
      wasGivenTheDiff(rec('read_file(file_path="/d.txt")'), '/d.txt'),
    ).toBe(true);
  });

  it('is false for a prompt that names only source files', () => {
    expect(
      wasGivenTheDiff(rec('read_file(file_path="/src/pay.ts")'), '/d.txt'),
    ).toBe(false);
  });

  it('is false for an empty prompt', () => {
    expect(wasGivenTheDiff(rec(''), '/d.txt')).toBe(false);
  });
});

// 【補足】readRunTranscripts(planPath, since, env, diffPath?, opts?): 1 回のレビュー実行（run）が
// 中断・再開（resume）で複数の CLI セッションにまたがる場合に、実行台帳（run ledger、lib/run-ledger.ts）に
// 記録された過去のセッションのトランスクリプトも合わせて読む。過去分には fromPriorSession=true が付く。
// 他人のトランスクリプトの混入（コピー、シンボリックリンク、時刻の範囲外）を拒否できるかを重点的に検証する。
describe('readRunTranscripts — the run across its sessions', () => {
  // A minimal valid transcript: launch prompt only.
  // 最小限の有効なトランスクリプト（起動プロンプトのみ）。
  const transcript = (agentId: string): string =>
    JSON.stringify({
      agentId,
      agentName: 'general-purpose',
      type: 'user',
      message: { role: 'user', parts: [{ text: `launch ${agentId}` }] },
    }) + '\n';

  // The run ledger fetch-pr would have written: sessions S0 (interrupted
  // attempt) then S1 (current). Entries must postdate the plan's epoch.
  // fetch-pr が書くはずの実行台帳を作る。セッション S0（中断した試行）の後に S1（現在）。
  // 台帳のエントリは計画ファイルの作成時刻より後でなければならない。
  function planWithLedger(...sessionIds: string[]): string {
    const plan = join(dir, 'qwen-review-pr-7-fetch.json');
    writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
    const recordDir = join(dir, 'qwen-review-pr-7-fetch-prompts');
    mkdirSync(recordDir, { recursive: true });
    // Prior attempts first, the current one stamped slightly later: each
    // attempt's window closes when the next one opened, and a fixture that
    // stamped them together would fence out transcripts written "now".
    // 先に過去の試行を、現在の試行は少し後の時刻で記録する。各試行の期間は次の試行が始まった時点で閉じるため、
    // 同時刻で記録すると「今」書いたトランスクリプトが期間外として除外されてしまう。
    const now = Date.now();
    sessionIds.forEach((id, i) => {
      appendRunSession(
        plan,
        { QWEN_CODE_SESSION_ID: id },
        i === sessionIds.length - 1 ? now + 1500 : now,
      );
    });
    recordResume(plan, ENV, now + 1500);
    return plan;
  }

  function priorFile(session: string, name: string, contents: string): void {
    mkdirSync(join(dir, 'subagents', session), { recursive: true });
    const f = join(dir, 'subagents', session, name);
    writeFileSync(f, contents);
    // Backdated: the ledger fixture closes the prior window ~1.5s after its
    // own `Date.now()`, and these files are written AFTERWARD — a CI stall
    // between the two would fence them out via the `until` clamp and flake
    // every positive test. Ten seconds back keeps them inside any window a
    // stall can produce, and still after the backdated plan.
    // 更新時刻を過去にずらす。台帳フィクスチャは自身の `Date.now()` の約 1.5 秒後に過去の期間を閉じるが、
    // これらのファイルはその「後」に書かれる。間で CI が停滞すると `until` の上限で除外され、
    // 成功を期待するテストがすべて不安定になる。10 秒前なら停滞で生じうるどの期間にも収まり、
    // かつ過去にずらした計画ファイルよりは後になる。
    const past = new Date(Date.now() - 10_000);
    utimesSync(f, past, past);
  }

  // 【補足】台帳にある S0 のトランスクリプトと現在の S1 のものを合わせて返し、S0 由来に印が付くこと。
  it('unions prior-session transcripts, marked fromPriorSession', () => {
    const plan = planWithLedger('S0', 'S1');
    priorFile('S0', 'agent-a0.jsonl', transcript('a0'));
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => [r.agentId, r.fromPriorSession === true])).toEqual([
      ['a1', false],
      ['a0', true],
    ]);
  });

  it('reads only the current session when no ledger exists', () => {
    // The orphan-invisibility guard: without a ledger entry, a prior
    // session's transcripts do not exist to any reader.
    // 孤立した記録を見えなくする保護。台帳にエントリがなければ、過去のセッションのトランスクリプトは
    // どの読み手からも存在しないものとして扱われる。
    const plan = join(dir, 'qwen-review-pr-7-fetch.json');
    writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
    priorFile('S0', 'agent-a0.jsonl', transcript('a0'));
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['a1']);
  });

  // 【補足】台帳にあっても過去セッションのディレクトリが消えていれば、例外にせず黙って読み飛ばす。
  it('skips a prior session whose directory is gone, silently', () => {
    const plan = planWithLedger('S0', 'S1');
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['a1']);
  });

  // 【補足】一方、現在のセッションのディレクトリがない場合はインフラの異常なので例外を投げる。
  it('still throws when the CURRENT session dir is absent', () => {
    const plan = planWithLedger('S0', 'S1');
    priorFile('S0', 'agent-a0.jsonl', transcript('a0'));
    expect(() =>
      readRunTranscripts(plan, undefined, {
        QWEN_CODE_PROJECT_DIR: dir,
        QWEN_CODE_SESSION_ID: 'S-gone',
      }),
    ).toThrow(TranscriptsUnavailableError);
  });

  // 【補足】since（この時刻より前のファイルは除外）の制限が、過去セッションの記録にも適用されること。
  it('applies the since fence to prior-session records too', () => {
    const plan = planWithLedger('S0', 'S1');
    priorFile('S0', 'agent-a0.jsonl', transcript('a0'));
    const past = new Date(Date.now() - 3600_000);
    utimesSync(join(dir, 'subagents', 'S0', 'agent-a0.jsonl'), past, past);
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, Date.now() - 60_000, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['a1']);
  });

  it('refuses a foreign-stamped transcript in the CURRENT directory too', () => {
    // The one-sided version of the copy rule was the gap: prior directories
    // checked ownership, the current one did not, so an S0-stamped file
    // planted under S1 was trusted as current evidence — `since` cannot
    // catch a copy (fresh mtime), and the prompt pairing passes (prompts are
    // deterministic per plan).
    // The fixture's records carry no session stamp (older harness shape), so
    // stamp this one explicitly: the check refuses a MISMATCH, not absence.
    // コピー判定の規則が片側にしか掛かっていなかったのが穴だった。過去のディレクトリでは所有者を確認するが
    // 現在のディレクトリでは確認しておらず、S1 の下に置かれた S0 の印付きファイルが現在の証拠として信頼されていた。
    // `since` はコピー（更新時刻が新しい）を検出できず、プロンプトの照合も通る（プロンプトは計画ごとに決定的）。
    // フィクスチャのレコードは（旧ハーネスの形式で）セッションの印を持たないので、これには明示的に付ける。
    // 検査が拒否するのは「不一致」であって、「印がないこと」ではない。
    file(
      'agent-planted.jsonl',
      JSON.stringify({
        agentId: 'planted',
        agentName: 'general-purpose',
        sessionId: 'S0',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'launch planted' }] },
      }) + '\n',
    );
    file('agent-own.jsonl', transcript('own'));
    const recs = readTranscripts(undefined, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['own']);
  });

  it('looks up the session directory under the SANITIZED id', () => {
    // The harness writes `subagents/<sanitized>` — everything outside
    // [A-Za-z0-9_-] maps to '_' — while the ledger's charset admits dots
    // ("room for prefixed variants"). Joined raw, an id like `resume.1`
    // reaches a path that does not exist and every reader silently sees
    // nothing, one underscore away from the records.
    // ハーネスは `subagents/<サニタイズ済み ID>` に書く（[A-Za-z0-9_-] 以外は '_' に置換）。一方、台帳の
    // 文字種はドットを許す（「接頭辞付きの派生形のための余地」）。そのまま連結すると `resume.1` のような ID は
    // 存在しないパスを指し、記録まであと下線 1 つの違いなのに、すべての読み手が黙って何も見つけられない。
    const env = { QWEN_CODE_PROJECT_DIR: dir, QWEN_CODE_SESSION_ID: 'S.dot' };
    mkdirSync(join(dir, 'subagents', 'S_dot'), { recursive: true });
    writeFileSync(
      join(dir, 'subagents', 'S_dot', 'agent-a9.jsonl'),
      JSON.stringify({
        agentId: 'a9',
        agentName: 'general-purpose',
        sessionId: 'S.dot',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'launch a9' }] },
      }) + '\n',
    );
    const recs = readTranscripts(undefined, env);
    expect(recs.map((r) => r.agentId)).toEqual(['a9']);
  });

  it('refuses a foreign-stamped transcript in a PRIOR directory', () => {
    // The refusing side of the copy rule for prior dirs: every other fixture
    // either matches the stamp or omits it. Deleting the guard shipped green.
    // 過去のディレクトリに対するコピー判定の「拒否する側」の検証。他のフィクスチャは印が一致するか
    // 印がないかのどちらかで、この保護を削除してもテストが通ってしまっていた。
    const plan = planWithLedger('S0', 'S1');
    priorFile(
      'S0',
      'agent-planted.jsonl',
      JSON.stringify({
        agentId: 'planted',
        agentName: 'general-purpose',
        sessionId: 'S9',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'launch planted' }] },
      }) + '\n',
    );
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['a1']);
  });

  it('excludes a prior transcript written AFTER its attempt ended', () => {
    // The refusing side of the per-attempt window: an operator who kept
    // using the interrupted CLI session writes transcripts after the resume
    // took over, and those are not this review's evidence. Every other
    // fixture writes prior files before endsAtMs, so deleting the clamp
    // shipped green.
    // 試行ごとの期間の「拒否する側」の検証。中断した CLI セッションを使い続けた運用者は、再開が引き継いだ後にも
    // トランスクリプトを書くが、それはこのレビューの証拠ではない。他のフィクスチャはすべて endsAtMs より前に
    // 過去ファイルを書くため、上限の処理を削除してもテストが通ってしまっていた。
    const plan = planWithLedger('S0', 'S1');
    priorFile('S0', 'agent-late.jsonl', transcript('late'));
    // The prior attempt's window closed at the S1 entry (now + 1500 in the
    // ledger fixture); stamp the file well past it.
    // 過去の試行の期間は S1 のエントリ（台帳フィクスチャでは now + 1500）で閉じているので、それより十分後の時刻にする。
    const future = new Date(Date.now() + 3600_000);
    utimesSync(
      join(dir, 'subagents', 'S0', 'agent-late.jsonl'),
      future,
      future,
    );
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['a1']);
  });

  it('finds a dotted PRIOR session under its sanitized directory', () => {
    // The ledger charset admits dots; the harness writes `subagents/S_0dot`.
    // Under a raw join the lookup ENOENTs and every reader silently sees
    // nothing — the current-session side is pinned, this is the prior side.
    // 台帳の文字種はドットを許し、ハーネスは `subagents/S_0dot` に書く。そのまま連結すると参照が ENOENT になり、
    // すべての読み手が黙って何も見つけられない。現在のセッション側は上で固定済みで、こちらは過去のセッション側。
    const plan = planWithLedger('S.0dot', 'S1');
    mkdirSync(join(dir, 'subagents', 'S_0dot'), { recursive: true });
    const f = join(dir, 'subagents', 'S_0dot', 'agent-ap.jsonl');
    writeFileSync(
      f,
      JSON.stringify({
        agentId: 'ap',
        agentName: 'general-purpose',
        sessionId: 'S.0dot',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'launch ap' }] },
      }) + '\n',
    );
    const past = new Date(Date.now() - 10_000);
    utimesSync(f, past, past);
    file('agent-a1.jsonl', transcript('a1'));
    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => r.agentId).sort()).toEqual(['a1', 'ap']);
  });

  it('lists each prior session once, and only those that exist', () => {
    const plan = planWithLedger('S0', 'S0', 'S1');
    // A prior session that exists on disk: the accessor skips a ledgered id
    // whose directory is absent or symlinked, so the fixture must be real.
    // ディスク上に実在する過去のセッション。取得関数は、ディレクトリがない・シンボリックリンクである
    // 台帳上の ID を読み飛ばすので、フィクスチャは実体である必要がある。
    // 【補足】台帳に S0 が 2 回あっても、priorSessionDirs() の結果には 1 回だけ現れることを確認する。
    priorFile('S0', 'agent-a0.jsonl', transcript('a0'));
    expect(priorSessionDirs(plan, ENV).map((p) => p.dir)).toEqual([
      join(dir, 'subagents', 'S0'),
    ]);
  });
});

// 【補足】currentDirOptional: 再開直後でまだ新しいセッションのディレクトリが作られていない段階
// （エージェント起動前）でも、過去の証拠だけを読めるようにするオプション。
describe('readRunTranscripts — currentDirOptional', () => {
  const transcript = (agentId: string): string =>
    JSON.stringify({
      agentId,
      agentName: 'general-purpose',
      type: 'user',
      message: { role: 'user', parts: [{ text: `launch ${agentId}` }] },
    }) + '\n';

  it('absorbs a missing CURRENT dir when asked — the pre-launch resume read', () => {
    const plan = join(dir, 'qwen-review-pr-7-fetch.json');
    writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
    const now = Date.now();
    appendRunSession(plan, { QWEN_CODE_SESSION_ID: 'S0' }, now);
    mkdirSync(join(dir, 'subagents', 'S0'), { recursive: true });
    writeFileSync(
      join(dir, 'subagents', 'S0', 'agent-a0.jsonl'),
      transcript('a0'),
    );

    const env = { QWEN_CODE_PROJECT_DIR: dir, QWEN_CODE_SESSION_ID: 'S-new' };
    // Reading prior evidence requires this session's own authorized resume.
    // (The stamp's position relative to the transcripts is fixture realism,
    // not a requirement — no code compares a resume's atMs to any transcript
    // mtime; the only time clamps on prior records are `since` and the next
    // session's ledger `atMs`.)
    // 過去の証拠を読むには、このセッション自身が承認された再開（resume）を記録している必要がある。
    // （印の時刻とトランスクリプトの前後関係はフィクスチャを現実に近づけるためで、要件ではない。再開の atMs と
    // トランスクリプトの更新時刻を比べるコードはなく、過去のレコードに掛かる時刻の制限は `since` と
    // 次のセッションの台帳 `atMs` だけである。）
    appendRunSession(plan, env, now + 1500);
    recordResume(plan, env, now + 1500);
    // Without the option: the current dir is still load-bearing.
    // オプションなしなら、現在のディレクトリは依然として必須。
    expect(() => readRunTranscripts(plan, undefined, env)).toThrow(
      TranscriptsUnavailableError,
    );
    const recs = readRunTranscripts(plan, undefined, env, undefined, {
      currentDirOptional: true,
    });
    expect(recs.map((r) => [r.agentId, r.fromPriorSession === true])).toEqual([
      ['a0', true],
    ]);
  });

  // 【補足】オプションがあっても、環境変数自体が欠けている場合は例外を投げる（ディレクトリが特定できないため）。
  it('still throws on a missing ENVIRONMENT even with the option', () => {
    const plan = join(dir, 'qwen-review-pr-7-fetch.json');
    writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
    expect(() =>
      readRunTranscripts(plan, undefined, {}, undefined, {
        currentDirOptional: true,
      }),
    ).toThrow(TranscriptsUnavailableError);
  });
});

// 【補足】封じ込め（外部ファイルの混入防止）と障害時の扱いの検証。
describe('readRunTranscripts — containment and fault handling', () => {
  const transcript = (agentId: string): string =>
    JSON.stringify({
      agentId,
      agentName: 'general-purpose',
      type: 'user',
      message: { role: 'user', parts: [{ text: `launch ${agentId}` }] },
    }) + '\n';

  function planWithLedger(...sessionIds: string[]): string {
    const plan = join(dir, 'qwen-review-pr-7-fetch.json');
    writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
    const recordDir = join(dir, 'qwen-review-pr-7-fetch-prompts');
    mkdirSync(recordDir, { recursive: true });
    const now = Date.now();
    sessionIds.forEach((id, i) => {
      appendRunSession(
        plan,
        { QWEN_CODE_SESSION_ID: id },
        i === sessionIds.length - 1 ? now + 1500 : now,
      );
    });
    recordResume(plan, ENV, now + 1500);
    return plan;
  }

  it('refuses a prior session whose directory is a symlink', () => {
    // The ledger's charset gate stops `..`, but `subagents/<id>` can BE a
    // symlink and readdir/readFile follow one — that would let foreign
    // transcripts enter as this run's prior evidence.
    // 台帳の文字種の検査は `..` を防ぐが、`subagents/<id>` 自体がシンボリックリンクであることはあり得て、
    // readdir や readFile はリンクをたどる。そうなると外部のトランスクリプトがこの実行の過去の証拠として入り込む。
    const plan = planWithLedger('S0', 'S1');
    const outside = join(dir, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'agent-foreign.jsonl'), transcript('foreign'));
    symlinkSync(outside, join(dir, 'subagents', 'S0'));
    mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
    file('agent-a1.jsonl', transcript('a1'));

    const recs = readRunTranscripts(plan, undefined, ENV);
    expect(recs.map((r) => r.agentId)).toEqual(['a1']);
    expect(priorSessionDirs(plan, ENV)).toEqual([]);
  });

  // 【補足】it.skipIf(条件) は条件が真ならテストをスキップする。root 実行や Windows など、
  // パーミッションビットが効かない環境では chmod 000 で読めなくする再現ができないため。
  it.skipIf(!arePermissionBitsEnforced())(
    'still throws when the current dir is unreadable, not merely absent',
    () => {
      // EACCES on an EXISTING directory is a live fault; absorbing it would
      // certify on prior evidence while the current records are unreadable.
      // 存在するディレクトリでの EACCES は現に起きている障害である。これを吸収すると、現在の記録が
      // 読めないのに過去の証拠だけで認定してしまう。
      const plan = planWithLedger('S0', 'S1');
      mkdirSync(join(dir, 'subagents', 'S0'), { recursive: true });
      writeFileSync(
        join(dir, 'subagents', 'S0', 'agent-a0.jsonl'),
        transcript('a0'),
      );
      const cur = join(dir, 'subagents', 'S1');
      mkdirSync(cur, { recursive: true });
      chmodSync(cur, 0o000);
      try {
        expect(() =>
          readRunTranscripts(plan, undefined, ENV, undefined, {
            currentDirOptional: true,
          }),
        ).toThrow(TranscriptsUnavailableError);
      } finally {
        chmodSync(cur, 0o755);
      }
    },
  );

  it('throws on a missing current dir when the run has no prior evidence', () => {
    // No ledger: this is a run that has shown nothing, not a continuation.
    // 台帳がない。これは継続中の実行ではなく、何も示していない実行である。
    const plan = join(dir, 'qwen-review-pr-7-fetch.json');
    writeFileSync(plan, JSON.stringify({ diffLines: 1, chunks: [] }));
    expect(() =>
      readRunTranscripts(
        plan,
        undefined,
        { QWEN_CODE_PROJECT_DIR: dir, QWEN_CODE_SESSION_ID: 'S-none' },
        undefined,
        { currentDirOptional: true },
      ),
    ).toThrow(TranscriptsUnavailableError);
  });
});

// 【補足】再開処理が読む「不完全なトランスクリプト」の形の検証。
// returned（エージェントが結果を返し終えたか）と finalText（最終応答テキスト）の判定が中心。
describe('the incomplete-transcript shapes the resume path reads', () => {
  const user = (text: string) =>
    JSON.stringify({
      agentId: 'a1',
      agentName: 'general-purpose',
      sessionId: 'S1',
      type: 'user',
      message: { role: 'user', parts: [{ text }] },
    });
  const assistant = (parts: unknown[]) =>
    JSON.stringify({
      agentId: 'a1',
      sessionId: 'S1',
      type: 'assistant',
      message: { role: 'assistant', parts },
    });

  it('a non-terminal sidecar status makes the last text progress, not a return', () => {
    // The harness appends ROUND_TEXT before the round's tool calls and
    // writes NO terminal transcript record on completion, so an agent
    // killed after a text flush ends IDENTICALLY to a completed one. The
    // sidecar is the authoritative lifecycle record: a killed agent's
    // persisted status stays 'running'.
    // ハーネスはラウンドのツール呼び出しより前に ROUND_TEXT を追記し、完了時に終端のレコードを書かない。
    // そのため、テキストのフラッシュ後に強制終了されたエージェントは、完了したものと「まったく同じ形」で終わる。
    // 付随ファイル（.meta.json）がライフサイクルの正式な記録であり、強制終了されたエージェントの保存済み
    // ステータスは 'running' のまま残る。
    file(
      'agent-a1.jsonl',
      [user('go'), assistant([{ text: 'Verdict: clean.' }])].join('\n') + '\n',
    );
    file(
      'agent-a1.meta.json',
      JSON.stringify({ agentId: 'a1', status: 'running' }),
    );
    const recs = readTranscripts(undefined, ENV);
    expect(recs).toHaveLength(1);
    expect(recs[0].finalText).toBe('Verdict: clean.');
    expect(recs[0].returned).toBe(false);
  });

  // 【補足】付随ファイルが completed の場合や存在しない場合は、内容からの推定（最後のテキストを返答とみなす）を使う。
  it('a completed sidecar (or none) leaves content inference standing', () => {
    file(
      'agent-a1.jsonl',
      [user('go'), assistant([{ text: 'Verdict: clean.' }])].join('\n') + '\n',
    );
    file(
      'agent-a1.meta.json',
      JSON.stringify({ agentId: 'a1', status: 'completed' }),
    );
    expect(readTranscripts(undefined, ENV)[0].returned).toBe(true);
    rmSync(join(dir, 'subagents', 'S1', 'agent-a1.meta.json'));
    expect(readTranscripts(undefined, ENV)[0].returned).toBe(true);
  });

  it('a thought-only final record is not a return and never final text', () => {
    // Thinking mode emits {text, thought: true} parts in ROUND_TEXT before
    // the round's tool calls land as records — a kill between the two
    // leaves a complete thought-only last record, and counting thoughts
    // handed the agent's INTERNAL REASONING downstream as its verdict.
    // 思考モード（thinking mode）では、ラウンドのツール呼び出しがレコードになる前に、ROUND_TEXT で
    // {text, thought: true} の部分を出力する。その間で強制終了されると、思考だけの完全な最終レコードが残る。
    // 思考を数えていたため、エージェントの「内部の推論」を判定結果として後段へ渡してしまっていた。
    file(
      'agent-a1.jsonl',
      [
        user('go'),
        assistant([{ text: 'Real return.' }]),
        assistant([
          {
            text: 'Let me consider whether UNCOVERABLE applies…',
            thought: true,
          },
        ]),
      ].join('\n') + '\n',
    );
    const recs = readTranscripts(undefined, ENV);
    expect(recs[0].finalText).toBe('Real return.');
    expect(recs[0].returned).toBe(true);
  });

  it('rejects a transcript whose records carry two different sessions', () => {
    // A GRAFT: a forged head stamped with the directory's session (the
    // launch prompt is deterministic per plan) spliced onto another
    // session's genuine records. The ownership check keys on the first
    // stamp, so per-line consistency has to be what rejects the file.
    // 「接ぎ木（graft）」の攻撃。ディレクトリのセッションの印を付けた偽の先頭行（起動プロンプトは計画ごとに
    // 決定的なので作れる）を、別セッションの本物のレコードにつなげる。所有者の検査は最初の印で判定するため、
    // ファイルを拒否するのは行ごとの一貫性の検査でなければならない。
    file(
      'agent-a1.jsonl',
      [
        user('go'),
        JSON.stringify({
          agentId: 'a1',
          sessionId: 'S0',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'grafted return' }] },
        }),
      ].join('\n') + '\n',
    );
    expect(readTranscripts(undefined, ENV)).toEqual([]);
  });

  it('keeps accepting unstamped lines beside stamped ones', () => {
    // Older harness writes stamp nothing; absence is not a conflict.
    // 旧ハーネスは印を何も付けない。印がないことは矛盾ではない。
    file(
      'agent-a1.jsonl',
      [
        user('go'),
        JSON.stringify({
          agentId: 'a1',
          type: 'assistant',
          message: { role: 'assistant', parts: [{ text: 'ok' }] },
        }),
      ].join('\n') + '\n',
    );
    expect(readTranscripts(undefined, ENV)).toHaveLength(1);
  });
});

// 【補足】serializedArgsNamePath(serializedArgs, path): JSON 文字列化したツール引数の中に、
// path が「JSON の文字列値として丸ごと」現れるかを判定する。差分読み取りの集計と、
// ブリーフ（担当範囲の指示書）を開いたかの判定の両方がこの 1 つの関数を使う。
describe('serializedArgsNamePath — the one needle both halves use', () => {
  const brief = '/plan/chunk-3.brief.md';

  // 【補足】{"absolute_path":"<path>"} のように値全体が一致すれば true。
  it('matches the path as a whole JSON string value', () => {
    expect(
      serializedArgsNamePath(JSON.stringify({ absolute_path: brief }), brief),
    ).toBe(true);
  });

  // 【補足】`<path>.bak` のように前方一致するだけの別パスは認めない。
  it('does not credit a longer path holding this one as a prefix', () => {
    expect(
      serializedArgsNamePath(
        JSON.stringify({ absolute_path: `${brief}.bak` }),
        brief,
      ),
    ).toBe(false);
  });

  it('does not credit a shell command that merely mentions the path', () => {
    // The divergence the review measured between this and the prose-boundary
    // `namesPath` in `findings.ts`, which returns true here. Both the
    // diff-read half and the brief atoms route through THIS one, so the
    // certification bar cannot credit `rm <file>` as opening it.
    // レビューで計測された、この関数と `findings.ts` の文章境界ベースの `namesPath`（こちらは true を返す）との違い。
    // 差分読み取りの集計とブリーフの判定要素の両方がこの関数を通るので、`rm <file>` をファイルを開いたこととして
    // 認定の基準に数えることはない。
    expect(
      serializedArgsNamePath(JSON.stringify({ command: `rm ${brief}` }), brief),
    ).toBe(false);
  });
});
