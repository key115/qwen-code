/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The subject is a review that approved 4 925 lines nobody read — twice.
//
// The first version of this check read `returns.txt`, a file the orchestrator
// wrote. It fabricated the receipts. The second read the agents' prose for signs
// of work; measured against 129 real transcripts it caught **none** of the 80
// agents that made no tool call, because every one of them returned more than
// forty characters of confident, specific text.
//
// This version reads the harness's own records. The tests are driven by the
// shapes those records actually take.
//
// 日本語
// 題材は、誰も読んでいない 4,925 行を — 2 度も — 承認してしまったレビューである。
//
// この検査の初版は、オーケストレーターが書いた `returns.txt` というファイルを読んでいた。
// オーケストレーターはそのレシート（受領証）を捏造した。第 2 版はエージェントの文章（prose）から
// 作業の痕跡を探したが、実際の 129 件のトランスクリプトで計測したところ、ツール呼び出しを
// 1 回もしなかった 80 体のエージェントを **1 体も** 検出できなかった。全員が 40 文字を超える、
// 自信に満ちた具体的な文章を返していたからである。
//
// この版はハーネス（harness、エージェント実行基盤）自身の記録を読む。テストは、その記録が
// 実際に取る形に基づいて組み立てられている。
//
// 【補足】このファイルの役割:
// `qwen review check-coverage` サブコマンド（./check-coverage.ts）と、その中核である
// ./lib/coverage.ts の `coverageFromTranscripts()`（チャンク網羅の判定）・
// `verificationGaps()`（Step 4 検証 / Step 5 リバース監査の実施判定）・
// `assertChunkPartition()`（結果が計画のチャンクを過不足なく分割しているかの検査）を検証する。
// 一時ディレクトリに「計画（plan.json）」「CLI が作ったプロンプト記録（prompt record）とブリーフ」
// 「ハーネスが書くサブエージェントのトランスクリプト（subagents/<session>/agent-<id>.jsonl）」を
// 本物と同じ形で並べ、空振り（whiff: 何も読まずに返答）・盲目起動（blind: 差分を渡されていない）・
// プロンプト書き換え・ロスター（必須エージェント一覧）欠落・再開（resume）時の前回試行の扱いなどを
// 1 つずつ再現して判定結果を確かめる。関連: ./lib/roster.ts, ./lib/prompt-record.ts,
// ./lib/run-ledger.ts, ./lib/selection.ts, ./lib/deadline.ts。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  utimesSync,
  readdirSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertChunkPartition,
  ChunkPartitionError,
  coverageFromTranscripts,
  verificationGaps,
  TranscriptsUnavailableError,
} from './lib/coverage.js';
import * as coverageModule from './lib/coverage.js';
import { readBudgetStop, writeRoundCapStop } from './lib/deadline.js';
import {
  promptRecordDir,
  briefPath,
  findingsFilePath,
} from './lib/prompt-record.js';
import { requiredAgents, type RosterPlan } from './lib/roster.js';
import { buildSelectionIdentity } from './lib/selection.js';
import * as selectionModule from './lib/selection.js';
import { checkCoverageCommand } from './check-coverage.js';
import { appendRunSession, recordResume } from './lib/run-ledger.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// Only the stderr test below drives the command handler; the rest of this file
// exercises the pure function, which prints nothing.
//
// 日本語
// コマンドハンドラーを動かすのは下の stderr 系テストだけで、このファイルの残りは何も出力しない
// 純粋関数を検証する。
// 【補足】vi.mock はモジュール読み込み前に巻き上げ（hoist）られ、stdioHelpers.js の
// 書き込み関数をモック（vi.fn()）に差し替える。これにより handler が stderr に出した行を
// `vi.mocked(writeStderrLine).mock.calls` で取り出して検証できる。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
}));

let dir: string;
let ENV: NodeJS.ProcessEnv;

const DIFF = '/abs/qwen-review-pr-1-diff.txt';

// 【補足】各テストの前に一時ディレクトリを作り、ENV で「プロジェクトディレクトリ」と
// 「セッション ID（S1）」を指す。coverage.ts はこの 2 つの環境変数からトランスクリプトの
// 置き場所 `<dir>/subagents/S1/` を決める（lib/transcripts.ts の transcriptDir()）。
// テスト後は afterEach で丸ごと削除し、テスト間で記録が混ざらないようにする。
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cov-'));
  ENV = { QWEN_CODE_PROJECT_DIR: dir, QWEN_CODE_SESSION_ID: 'S1' };
  mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A plan with `n` chunks, backdated so every transcript counts as newer.
 *
 * It also lays down the prompt record `agent-prompt` would have written for each
 * chunk, because that is the state of a run that used the command it was told to
 * use. Pass `{ record: false }` for a run that hand-wrote its prompts instead.
 *
 * 日本語
 * `n` 個のチャンクを持つ計画を作る。すべてのトランスクリプトが計画より新しいと数えられるよう、
 * 計画ファイルの更新日時を過去に戻しておく。
 *
 * あわせて、`agent-prompt` が各チャンクについて書いたはずのプロンプト記録も置く。指示どおりの
 * コマンドを使った実行の状態がそれだからである。プロンプトを手書きした実行を表したいときは
 * `{ record: false }` を渡す。
 * 【補足】`roster: false` を渡すと、チャンク以外の必須エージェント（ロスター）の記録と
 * トランスクリプトも作らない。戻り値は plan.json の絶対パス。
 */
function plan(
  n = 2,
  opts: { record?: boolean; roster?: boolean } = {},
): string {
  const p = join(dir, 'plan.json');
  writeFileSync(
    p,
    JSON.stringify({
      diffPathAbsolute: DIFF,
      // A territory fan-out, captured cross-repo, with no deletions: the smallest
      // plan whose roster is exactly the chunks plus the test matrix. The fixtures
      // below are about chunk agents, so this keeps the roster out of their way
      // without switching it off — a plan that requires nothing is not a plan any
      // capture command writes.
      //
      // 日本語
      // テリトリー分割（territory fan-out）、クロスリポジトリで取得、削除行なし: ロスターが
      // ちょうど「チャンク群 + テストマトリクス」になる最小の計画。下のフィクスチャはチャンク
      // エージェントが主題なので、ロスターを無効化せずに邪魔にならないようにしている — 何も
      // 必要としない計画は、どの取得コマンドも書かない計画である。
      srcDiffLines: 5000,
      diffLines: 5000,
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0, heavy: false }],
      chunks: Array.from({ length: n }, (_, i) => ({
        id: i + 1,
        startLine: i * 100 + 1,
        endLine: (i + 1) * 100,
      })),
    }),
  );
  if (opts.record !== false) {
    for (let c = 1; c <= n; c++) built(p, c);
  }
  if (opts.roster !== false) satisfyRoster(p);
  const old = new Date(2020, 0, 1);
  utimesSync(p, old, old);
  return p;
}

/**
 * Build and launch every agent this plan's roster requires that the test has not
 * already set up itself.
 *
 * A run that launched only its chunk agents is a run that skipped the whole-diff
 * half of the fan-out, and the roster check is right to fail it — so the fixtures
 * have to look like real runs. These stand-ins name no line ranges, so they grant
 * no coverage: a review may not certify lines on the strength of "somebody had the
 * file open".
 *
 * 日本語
 * この計画のロスターが必要とするエージェントのうち、テスト自身がまだ用意していないものを
 * すべて作って起動したことにする。
 *
 * チャンクエージェントしか起動しなかった実行は、分割（fan-out）の「差分全体」側の半分を
 * 飛ばした実行であり、ロスター検査がそれを失敗にするのは正しい — だからフィクスチャは本物の
 * 実行らしく見えなければならない。ここで作る代役は行範囲を指定しないので、網羅（coverage）は
 * 一切与えない。「誰かがファイルを開いていた」ことを根拠に、レビューが行を認定してはならない。
 * 【補足】処理の流れ: requiredAgents(plan) で必須ロール一覧を得る → chunk ロールは飛ばす →
 * 各ロールについてブリーフ・プロンプト記録（<key>.txt）を書き → そのプロンプトで起動され
 * ブリーフを開いたトランスクリプト（agent-r-<key>.jsonl）を書く。
 */
function satisfyRoster(planPath: string): void {
  const p = JSON.parse(readFileSync(planPath, 'utf8')) as RosterPlan;
  const d = promptRecordDir(planPath);
  mkdirSync(d, { recursive: true });
  for (const req of requiredAgents(p)) {
    // Not the chunk agents: their prompts are what most of these tests are ABOUT,
    // and writing one here would quietly satisfy the check a test is trying to fail.
    // チャンクエージェントは除く: その起動プロンプトこそ大半のテストの主題であり、ここで
    // 書いてしまうと、テストが失敗させようとしている検査をこっそり満たしてしまう。
    if (req.role === 'chunk') continue;
    const f = join(d, `${encodeURIComponent(req.key)}.txt`);
    if (existsSync(f)) continue;
    // The launch prompt POINTS at the brief; the brief is what the agent reads.
    // Both are written by the CLI, and the agent opening the second is what proves
    // the instructions arrived — a 4 652-character prompt is not something an
    // orchestrator pastes twelve times, and the run asked to do so delivered 2 893.
    //
    // 日本語
    // 起動プロンプトはブリーフを「指す」だけで、エージェントが読むのはブリーフの方である。
    // どちらも CLI が書き、エージェントが後者を開いたことが指示の到着の証明になる —
    // 4,652 文字のプロンプトはオーケストレーターが 12 回も貼り付けるものではなく、実際に
    // そうするよう頼まれた実行は 2,893 文字しか届けなかった。
    const brief = briefPath(planPath, req.key);
    writeFileSync(brief, `The ${req.key} brief.`);
    const prompt =
      `You are ${req.key}.\n` +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${DIFF}")`;
    writeFileSync(f, prompt);
    transcript(`r-${req.key.replace(/[^a-z0-9]/gi, '_')}`, prompt, {
      calls: 2,
      opens: [brief],
    });
  }
}

/** Write a transcript the way the harness writes one. （ハーネスが書くのと同じ形でトランスクリプトを書く。） */
// 【補足】1 行 1 JSON（JSONL）の記録を `<dir>/subagents/S1/agent-<id>.jsonl` に書く。並びは:
//   1. type:'user' の起動プロンプト（launchPrompt）
//   2. calls 回ぶんの差分 read_file 呼び出し（functionCall）とその結果（functionResponse。
//      failed なら error を返す）
//   3. opens の各パスへの read_file（ブリーフ等を開いた記録）
//   4. mentions の各パスへの search_file_content（読まずにパスを名指しするだけの呼び出し）
//   5. 最後の assistant テキスト（エージェントの返答。text 省略時は 'No issues found.'）
// coverage.ts はこれらの「構造化されたパーツ」を見て、作業の有無・差分を開いたか等を判定する。
function transcript(
  id: string,
  launchPrompt: string,
  opts: {
    calls?: number;
    failed?: boolean;
    text?: string;
    /**
     * Paths this agent successfully opened, beyond the diff.
     *
     * Defaults to every brief its launch prompt points at — which is what a
     * compliant agent does, and what the launch prompt exists to make it do. A test
     * that wants an agent which ignored its brief passes `opens: []`.
     *
     * 日本語
     * このエージェントが差分以外に開くのに成功したパス。
     *
     * 既定値は、起動プロンプトが指すすべてのブリーフ — 指示に従うエージェントはそうするし、
     * 起動プロンプトはそうさせるために存在する。ブリーフを無視したエージェントを表したい
     * テストは `opens: []` を渡す。
     */
    opens?: string[];
    /**
     * Paths the agent's only contact with is NAMING them in a successful
     * non-read tool's args — a search, not an open. Models the agent that
     * clears a path-shaped floor without reading the file.
     *
     * 日本語
     * エージェントとの唯一の接点が、成功した「読み取り以外」のツールの引数でパスを名指し
     * したことだけのパス — 検索であって、開いたわけではない。ファイルを読まずに
     * 「パスが出てくれば良い」という下限をすり抜けるエージェントを表す。
     */
    mentions?: string[];
    /**
     * `[offset, limit]` for the diff reads, making them RANGED — the shape
     * a compliant agent's reads take, and the only shape `diffReads`
     * records. The budget-gap tests need it: a disclosing agent's chunk
     * credit narrows to its ranged reads.
     *
     * 日本語
     * 差分の読み取りを「範囲指定」にするための `[offset, limit]` — 指示に従うエージェントの
     * 読み取りはこの形を取り、`diffReads` が記録するのもこの形だけである。予算ギャップ
     * （budget gap）のテストで必要になる: 開示したエージェントのチャンク認定は、範囲指定の
     * 読み取りに絞られる。
     * 【注意: 実装との差異】後続のテスト「a disclosure costs no coverage credit」が示すとおり、
     * 現在の実装（lib/coverage.ts の「Disclosing costs NO coverage credit」コメント付近）は
     * 開示によって認定を絞らない。「範囲指定の読み取りに絞られる」は以前の草案の挙動である。
     */
    range?: [number, number];
    /**
     * The diff path the tool calls name, for a fixture whose plan points at a
     * real file instead of the module's `DIFF` constant.
     *
     * 日本語
     * ツール呼び出しが名指しする差分のパス。計画がこのモジュールの `DIFF` 定数ではなく
     * 実在のファイルを指すフィクスチャ用。
     */
    toolPath?: string;
  } = {},
): void {
  const base = { agentId: id, agentName: 'general-purpose', sessionId: 'S1' };
  const diffPath = opts.toolPath ?? DIFF;
  const pointedAtBriefs = [
    ...launchPrompt.matchAll(/read_file\(file_path="([^"]*\.brief\.md)"\)/g),
  ].map((m) => m[1]);
  // An agent that did nothing opened nothing — not even its brief. The default
  // models a *working* agent, which is the only kind that reads what it is pointed
  // at; a whiff and a failed run leave the briefs unread, as they do the diff.
  //
  // 日本語
  // 何もしなかったエージェントは何も開いていない — ブリーフさえも。既定値は「働いている」
  // エージェントを表し、指されたものを読むのはその種類だけである。空振りや失敗した実行は、
  // 差分と同じくブリーフも未読のまま残す。
  const working = (opts.calls ?? 0) > 0 && !opts.failed;
  const opens = opts.opens ?? (working ? pointedAtBriefs : []);
  const lines = [
    JSON.stringify({
      ...base,
      type: 'user',
      message: { role: 'user', parts: [{ text: launchPrompt }] },
    }),
  ];
  for (let i = 0; i < (opts.calls ?? 0); i++) {
    lines.push(
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: opts.range
                  ? {
                      file_path: diffPath,
                      offset: opts.range[0],
                      limit: opts.range[1],
                    }
                  : { file_path: diffPath },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: opts.failed
                  ? { error: 'permission denied' }
                  : { output: 'diff bytes' },
              },
            },
          ],
        },
      }),
    );
  }
  for (const path of opens) {
    lines.push(
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { functionCall: { name: 'read_file', args: { file_path: path } } },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                response: { output: 'brief' },
              },
            },
          ],
        },
      }),
    );
  }
  for (const path of opts.mentions ?? []) {
    lines.push(
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'search_file_content',
                args: { path, pattern: 'Critical' },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'search_file_content',
                response: { output: '1 match' },
              },
            },
          ],
        },
      }),
    );
  }
  lines.push(
    JSON.stringify({
      ...base,
      type: 'assistant',
      message: {
        role: 'model',
        parts: [{ text: opts.text ?? 'No issues found.' }],
      },
    }),
  );
  writeFileSync(
    join(dir, 'subagents', 'S1', `agent-${id}.jsonl`),
    lines.join('\n') + '\n',
  );
}

/**
 * What `agent-prompt` builds: the diff, and the read of *this* chunk's lines.
 *
 * The offsets are the chunk's own, as the real command emits them. The first
 * version of this helper gave every chunk `offset=0, limit=100` and coverage still
 * passed, because coverage was attributed from the words `chunk N of 2` and never
 * looked at the range. That is the same blindness the Step 3A topology walked into
 * for real: no agent's prompt says `chunk N of M` there, so no chunk was ever
 * attributed to anyone.
 *
 * 日本語
 * `agent-prompt` が組み立てるもの: 差分と、*この*チャンクの行の読み取り。
 *
 * オフセットは本物のコマンドが出すとおり、そのチャンク自身のもの。このヘルパーの初版は
 * どのチャンクにも `offset=0, limit=100` を与えていたが、それでも網羅判定は通った。網羅が
 * `chunk N of 2` という文言から割り当てられ、範囲を一切見ていなかったからである。Step 3A の
 * 構成が実際に陥ったのも同じ盲点だった: そこではどのエージェントのプロンプトも
 * `chunk N of M` と言わないので、どのチャンクも誰にも割り当てられなかった。
 * 【補足】good(c) は「準拠した（compliant）」チャンク c 用の起動プロンプト。ブリーフの
 * read_file と、差分の範囲指定 read_file を含む。built() が既定でこれをプロンプト記録として書く。
 */
const good = (c: number) =>
  `You are reviewing chunk ${c} of 2.\n` +
  `read_file(file_path="${chunkBrief(c)}")\n` +
  `read_file(file_path="${DIFF}", offset=${(c - 1) * 100}, limit=100)`;

/** Every plan fixture here writes to the same path, so the brief's is derivable. （ここの計画フィクスチャはすべて同じパスに書くので、ブリーフのパスも導出できる。） */
const chunkBrief = (c: number) =>
  briefPath(join(dir, 'plan.json'), `chunk-${c}`);

/** What Step 3A hands every dimension agent: the whole diff, chunk by chunk. （Step 3A が各観点（dimension）エージェントに渡すもの: 差分全体をチャンクごとに。） */
// 【補足】チャンク番号（chunk N of M）を含まないが、差分の offset=0 と offset=100 の読み取りを
// 指示するので、range から両チャンクを「指し示された」と判定される。
const wholeDiff = () =>
  'Security review of the whole diff.\n' +
  `read_file(file_path="${DIFF}", offset=0, limit=100)\n` +
  `read_file(file_path="${DIFF}", offset=100, limit=100)`;

/** What the orchestrator actually sent, 23 times: no diff anywhere in it. （オーケストレーターが実際に 23 回送ったもの: どこにも差分が含まれていない。） */
// 【補足】「盲目（blind）」起動のフィクスチャ。チャンクを説明するだけで差分のパスを名指ししない。
const blind = (c: number) =>
  `The changes are in chunk ${c} of 2, covering lines 1-100 of the diff.`;

/**
 * The CLI's own record of the prompt it built — what `agent-prompt` writes and
 * what the rewrite check reads back. Without it every chunk agent reads as
 * hand-prompted, which is exactly what the check is for.
 *
 * 日本語
 * CLI 自身が残す「組み立てたプロンプト」の記録 — `agent-prompt` が書き、書き換え検査が
 * 読み返すもの。これが無いと、どのチャンクエージェントも手書きプロンプトで起動されたと
 * 読まれる。まさにそれを見つけるための検査である。
 * 【補足】promptRecordDir(plan) 配下に `chunk-<c>.txt`（プロンプト本文）とチャンクの
 * ブリーフを書く。第 3 引数で記録するプロンプトを差し替えられる。
 */
function built(planPath: string, c: number, prompt = good(c)): void {
  const d = promptRecordDir(planPath);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `chunk-${c}.txt`), prompt);
  writeFileSync(chunkBrief(c), `The chunk-${c} brief.`);
}

/** A genuine Step 3A plan: a small source change, every dimension walking it all. （本物の Step 3A 計画: 小さなソース変更を、各観点エージェントが全体を通して読む。） */
// 【補足】srcDiffLines が小さい（200）ので、チャンク担当ではなく観点（dimension）エージェントが
// 差分全体を読む構成になる。チャンク記録は書かず、ロスターだけを満たす。
function plan3a(): string {
  const p = join(dir, 'plan.json');
  writeFileSync(
    p,
    JSON.stringify({
      diffPathAbsolute: DIFF,
      srcDiffLines: 200,
      diffLines: 300,
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0, heavy: false }],
      chunks: [
        { id: 1, startLine: 1, endLine: 100 },
        { id: 2, startLine: 101, endLine: 200 },
      ],
    }),
  );
  satisfyRoster(p);
  const old = new Date(2020, 0, 1);
  utimesSync(p, old, old);
  return p;
}

/** A same-repo PR: there is a tree to grep and build, and an issue to check against. （同一リポジトリの PR: grep やビルドができる作業ツリーがあり、照合すべきイシューもある。） */
// 【補足】prNumber / ownerRepo / worktreePath を持つので、ロスターに Agent 0（イシュー適合性）・
// 1c（ファイル横断トレーサー）・7（ビルド＆テスト）なども加わる。
function planPr(): string {
  const p = join(dir, 'plan.json');
  writeFileSync(
    p,
    JSON.stringify({
      diffPathAbsolute: DIFF,
      srcDiffLines: 200,
      diffLines: 300,
      prNumber: '6766',
      ownerRepo: 'QwenLM/qwen-code',
      worktreePath: '.qwen/tmp/review-pr-6766',
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0, heavy: false }],
      chunks: [
        { id: 1, startLine: 1, endLine: 100 },
        { id: 2, startLine: 101, endLine: 200 },
      ],
    }),
  );
  satisfyRoster(p);
  const old = new Date(2020, 0, 1);
  utimesSync(p, old, old);
  return p;
}

// 【補足】基本の判定: 呼び出し側の申告ではなくハーネスの記録から網羅を判断することを検証する。
// 空振り（idle）・失敗したツール呼び出し・盲目起動（blind）・Uncoverable 宣言・古い記録・
// 環境不備（トランスクリプトが無い）・不正な計画などを 1 つずつ確かめる。
describe('coverage — from the harness, not from the caller', () => {
  // 【補足】正常系: 両チャンクのエージェントが差分を開いたので ok=true・全チャンクが covered。
  it('passes when every chunk was read by an agent that opened the diff', () => {
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.ok).toBe(true);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.missingChunks).toEqual([]);
  });

  it('catches the agent that made no tool call, however well it wrote', () => {
    // Of 129 real transcripts, 80 made no call — and every one of them cleared a
    // 40-character floor with text like this. Prose is not evidence.
    // 実際の 129 件のトランスクリプトのうち 80 件は呼び出しゼロで、全員がこのような文章で
    // 40 文字の下限をクリアしていた。文章は証拠にならない。
    transcript('a1', good(1), {
      calls: 0,
      text: 'No issues found — reviewed chunk 1 (packages/cli/src/pay.ts) thoroughly, checking correctness, security and error handling.',
    });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.ok).toBe(false);
    expect(r.idleAgents).toEqual(['chunk 1']);
    expect(r.missingChunks).toEqual([1]);
  });

  it('does not count a failed tool call as work', () => {
    // The runtime records a `functionCall` before the permission check and for a
    // hallucinated tool name, so a bar set at "made a call" is cleared by an
    // agent that read nothing at all.
    //
    // 日本語
    // ランタイムは権限チェックの前にも、また存在しない（幻覚された）ツール名に対しても
    // `functionCall` を記録する。だから「呼び出しをした」を基準にすると、何も読んでいない
    // エージェントでも通ってしまう。
    // 【補足】ここでは functionResponse が { error: ... } を返す呼び出しは作業に数えないことを確認する。
    transcript('a1', good(1), { calls: 2, failed: true });
    transcript('a2', good(2), { calls: 1 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.idleAgents).toEqual(['chunk 1']);
    expect(r.ok).toBe(false);
  });

  it('names a blind launch as itself — the prompt is the defect, not the agent', () => {
    // The real failure, 23 times over: the agent was handed a description of a
    // chunk it had no way to open. Calling this a whiff sends the reader off to
    // relaunch an agent that will be exactly as blind the second time.
    //
    // 日本語
    // 実際の失敗（23 回発生）: エージェントには、開く手段のないチャンクの説明だけが渡された。
    // これを空振り（whiff）と呼ぶと、読み手は 2 回目もまったく同じく盲目なエージェントを
    // 再起動しに行ってしまう。
    transcript('a1', blind(1), { calls: 0 });
    transcript('a2', blind(2), { calls: 0 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.ok).toBe(false);
    expect(r.blindAgents).toEqual(
      expect.arrayContaining(['chunk 1', 'chunk 2']),
    );
    expect(r.idleAgents).toEqual([]); // NOT idle — they were never able to work （idle ではない — そもそも作業できる状態ではなかった）
    expect(r.missingChunks).toEqual([1, 2]);
  });

  // 【補足】エージェントが「Uncoverable: chunk N」（読み取り上限を超える行があり読めない）と
  // 宣言した場合、そのチャンクは missing ではなく uncoverable に分類されるが、ok は false のまま。
  it('accepts an Uncoverable declaration as a disclosed gap', () => {
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), {
      calls: 1,
      text: 'Uncoverable: chunk 2 — line exceeds the read limit',
    });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.uncoverableChunks).toEqual([2]);
    expect(r.missingChunks).toEqual([]);
    // A disclosed gap is not coverage: the verdict may not approve on its
    // strength. Every other test here asserts `ok`; this one was the exception.
    // 開示されたギャップは網羅ではない: 判定（verdict）はそれを根拠に承認してはならない。
    // ここの他のテストはどれも `ok` を検証しているが、このテストだけが例外だった。
    expect(r.ok).toBe(false);
  });

  it('ignores transcripts older than the plan they are evidence for', () => {
    // The transcript dir is scoped to the session, not the review, and nothing
    // prunes it. A second /review in one session would otherwise be satisfied by
    // the first one's agents — and the diff path is stable across runs, so the
    // collision is silent.
    //
    // 日本語
    // トランスクリプトのディレクトリはレビュー単位ではなくセッション単位で、誰も掃除しない。
    // 1 つのセッションで 2 回目の /review を行うと、1 回目のエージェントで満たされてしまう —
    // しかも差分のパスは実行をまたいで同じなので、この衝突は表に出ない。
    // 【補足】計画ファイルの mtime より古いトランスクリプトは無視される（agents=0 になる）。
    transcript('old1', good(1), { calls: 5 });
    transcript('old2', good(2), { calls: 5 });
    const p = plan();
    const future = new Date(Date.now() + 60_000);
    utimesSync(p, future, future); // the plan is NEWER than both transcripts （計画の方が両方のトランスクリプトより新しい）

    const r = coverageFromTranscripts(p, ENV);
    expect(r.agents).toBe(0);
    expect(r.missingChunks).toEqual([1, 2]);
    expect(r.ok).toBe(false);
  });

  it('distinguishes "no transcripts at all" from "the agents idled"', () => {
    // A read-only HOME must not read as 29 whiffing agents. It is an environment
    // failure and has to say so, or the reader chases agents that ran fine.
    // 読み取り専用の HOME を、29 体の空振りエージェントと読んではならない。それは環境の
    // 失敗であり、そうと言わなければ、読み手は正常に動いたエージェントを追いかけてしまう。
    // 【補足】トランスクリプトのディレクトリが存在しなければ TranscriptsUnavailableError を投げる。
    expect(() =>
      coverageFromTranscripts(plan(), {
        QWEN_CODE_PROJECT_DIR: join(dir, 'gone'),
        QWEN_CODE_SESSION_ID: 'S1',
      }),
    ).toThrow(TranscriptsUnavailableError);
  });

  it('refuses to look anywhere the CLI did not point it', () => {
    // No env, no answer. A path a caller can choose is a path it can point
    // somewhere flattering.
    // 環境変数が無ければ答えも無い。呼び出し側が選べるパスは、都合の良い場所に向けられる
    // パスでもある。
    expect(() => coverageFromTranscripts(plan(), {})).toThrow(
      TranscriptsUnavailableError,
    );
  });

  it('does not count "functionCall" appearing in a tool OUTPUT as a tool call', () => {
    // Structural part inspection, not a substring over the serialized record.
    // (JSON.stringify escapes quotes inside text, so a naive substring happens to
    // be safe for well-formed records — but reading the parts is correct by
    // construction rather than by that accident, and this pins the behaviour.)
    //
    // 日本語
    // シリアライズ済みレコードへの部分文字列検索ではなく、パーツ（parts）の構造を調べる。
    // （JSON.stringify はテキスト内の引用符をエスケープするので、正しい形式のレコードなら
    // 素朴な部分文字列検索でもたまたま安全だが、パーツを読む方が偶然ではなく構造上正しく、
    // このテストはその振る舞いを固定する。）
    const base = {
      agentId: 'a1',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    const lines = [
      JSON.stringify({
        ...base,
        type: 'user',
        message: { role: 'user', parts: [{ text: good(1) }] },
      }),
      // No real functionCall part — only text that mentions the words.
      // 本物の functionCall パーツは無く、その単語に触れているテキストがあるだけ。
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              text: 'The diff adds `parts.some(p => p.functionCall)` and a functionResponse handler.',
            },
          ],
        },
      }),
    ];
    writeFileSync(
      join(dir, 'subagents', 'S1', 'agent-a1.jsonl'),
      lines.join('\n') + '\n',
    );
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    // a1 made no real call → idle, not covered.
    // a1 は本物の呼び出しをしていない → idle 扱いで、網羅されない。
    expect(r.idleAgents).toEqual(['chunk 1']);
    expect(r.coveredChunks).toEqual([2]);
  });

  it('does not treat a tool output containing "error": as a failed call', () => {
    // The response *object* is what says whether the call failed. A tool whose
    // OUTPUT happens to contain that text — a JSON payload with `error: null`, a
    // log line, this very file quoted back in a diff — is a working agent, and
    // marking it idle would blame it for the diff it read.
    //
    // 日本語
    // 呼び出しが失敗したかどうかを示すのは response *オブジェクト*である。出力にたまたま
    // その文字列を含むツール — `error: null` を持つ JSON ペイロード、ログ行、差分中に
    // 引用されたこのファイル自体 — は働いているエージェントであり、idle 扱いすれば、
    // 読んだ差分のせいでそのエージェントを責めることになる。
    const base = {
      agentId: 'a1',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    const lines = [
      JSON.stringify({
        ...base,
        type: 'user',
        message: { role: 'user', parts: [{ text: good(1) }] },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'read_file',
                args: { file_path: DIFF, offset: 0, limit: 100 },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'read_file',
                // `error: null` means *no* error. A coarse `/"error":/` over the
                // stringified record matches this and marks a working agent idle.
                // `error: null` は「エラー*無し*」の意味。文字列化したレコードに対する
                // 粗い `/"error":/` はこれに一致し、働いているエージェントを idle にしてしまう。
                response: { output: 'diff bytes', error: null },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'Reviewed.' }] },
      }),
    ];
    writeFileSync(
      join(dir, 'subagents', 'S1', 'agent-a1.jsonl'),
      lines.join('\n') + '\n',
    );
    transcript('a2', good(2), { calls: 1 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.idleAgents).toEqual([]); // it worked （作業している）
    expect(r.coveredChunks).toEqual([1, 2]);
  });

  it('does not call an agent "not blind" for a read_file that never named the diff', () => {
    // A prompt that points the agent at source files but never at the diff is
    // exactly as blind as one that names no file at all — and a bare `read_file(`
    // anywhere in it used to be enough to pass. It would then be reported as a
    // whiff, sending the reader to relaunch an agent whose *prompt* is the defect.
    //
    // 日本語
    // ソースファイルは指すが差分は一度も指さないプロンプトは、ファイルを何も名指ししない
    // プロンプトとまったく同じく盲目である — 以前はプロンプトのどこかに素の `read_file(` が
    // あるだけで通ってしまった。そうなると空振りとして報告され、欠陥が*プロンプト*にある
    // エージェントを読み手に再起動させることになる。
    transcript(
      'a1',
      'Review chunk 1 of 2. Start with read_file(file_path="/src/pay.ts").',
      { calls: 0 },
    );
    transcript('a2', good(2), { calls: 1 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.blindAgents).toEqual(['chunk 1']);
    expect(r.idleAgents).toEqual([]); // not a whiff — it could not have read it （空振りではない — そもそも読めなかった）
  });

  // 【補足】計画の検証: チャンク ID が正の整数でない（0・小数・負数）計画や、ID が重複した
  // 計画は例外で拒否される。不正な計画から網羅を計算しても意味がないため。
  it('refuses a plan whose chunk ids are not ids', () => {
    for (const chunks of [
      [{ id: 0, startLine: 1, endLine: 10 }],
      [{ id: 1.5, startLine: 1, endLine: 10 }],
      [{ id: -2, startLine: 1, endLine: 10 }],
    ]) {
      const p = join(dir, 'bad-ids.json');
      writeFileSync(p, JSON.stringify({ diffPathAbsolute: DIFF, chunks }));
      expect(() => coverageFromTranscripts(p, ENV)).toThrow(
        /positive integer id/,
      );
    }
  });

  it('refuses a plan with duplicate chunk ids', () => {
    const p = join(dir, 'dupe.json');
    writeFileSync(
      p,
      JSON.stringify({
        diffPathAbsolute: DIFF,
        chunks: [
          { id: 1, startLine: 1, endLine: 10 },
          { id: 1, startLine: 11, endLine: 20 },
        ],
      }),
    );
    expect(() => coverageFromTranscripts(p, ENV)).toThrow(/duplicate chunk/);
  });

  it('does not credit a zero-tool-call agent that copied the Uncoverable line', () => {
    // `Uncoverable: chunk N` is a line the prompt hands the agent. An honest one
    // means the agent read the chunk and found a line too long to reach; a
    // whiff can copy it verbatim without reading anything. The idle check must
    // win, or the whiff passes wearing a costume.
    //
    // 日本語
    // `Uncoverable: chunk N` はプロンプトがエージェントに手渡す行である。正直な宣言は、
    // エージェントがチャンクを読んで届かないほど長い行を見つけたことを意味するが、空振りは
    // 何も読まずにそれを一字一句コピーできる。idle 判定が優先しなければ、空振りが仮装して
    // 通ってしまう。
    transcript('a1', good(1), {
      calls: 0,
      text: 'Uncoverable: chunk 1 — line exceeds the read limit',
    });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.idleAgents).toEqual(['chunk 1']); // idle, NOT a disclosed gap （idle であり、開示されたギャップではない）
    expect(r.uncoverableChunks).toEqual([]);
    expect(r.ok).toBe(false);
  });

  it('an uncoverable chunk is a gap, not coverage — ok stays false', () => {
    // A working agent legitimately declares its chunk unreachable. That is a
    // disclosed gap: the diff was not reviewed, and the verdict may not approve
    // on its strength. The old formula left `ok` true.
    //
    // 日本語
    // 働いたエージェントが、自分のチャンクには届かないと正当に宣言する。それは開示された
    // ギャップである: 差分はレビューされておらず、判定はそれを根拠に承認してはならない。
    // 古い計算式では `ok` が true のままだった。
    // 【補足】上の「accepts an Uncoverable declaration…」と同じ入力で ok=false を回帰防止として固定する。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), {
      calls: 1,
      text: 'Uncoverable: chunk 2 — line exceeds the read limit',
    });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.uncoverableChunks).toEqual([2]);
    expect(r.missingChunks).toEqual([]);
    expect(r.ok).toBe(false);
  });

  it('a whole-diff agent that made no chunk claim does not gate the chunks', () => {
    // Build & Test / Issue Fidelity have no `chunk N of M` in their prompt. They
    // are not blind (no chunk to be blind to) and, having made real tool calls,
    // are not idle. They simply contribute no chunk coverage.
    //
    // 日本語
    // Build & Test / Issue Fidelity のプロンプトには `chunk N of M` が無い。盲目ではなく
    // （盲目になる対象のチャンクが無い）、本物のツール呼び出しをしているので idle でもない。
    // 単にチャンクの網羅に寄与しないだけである。
    transcript('build', 'Run the build and tests for this PR.', { calls: 4 });
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.ok).toBe(true);
    expect(r.blindAgents).toEqual([]);
    expect(r.coveredChunks).toEqual([1, 2]);
  });

  // 【補足】diffPathAbsolute すら無い空の計画は、計画として扱わず例外で拒否する。
  it('refuses a plan that is not one', () => {
    const p = join(dir, 'bad.json');
    writeFileSync(p, JSON.stringify({}));
    expect(() => coverageFromTranscripts(p, ENV)).toThrow(/diffPathAbsolute/);
  });
});

// The topology most pull requests get, and the one this file could not see at all.
// 大半のプルリクエストが取る構成で、かつてこのファイルがまったく見えていなかったもの。
// 【補足】Step 3A = 小さな差分を、観点（セキュリティ・性能など）ごとのエージェントが
// それぞれ差分全体を読む構成。チャンク担当（テリトリー）もレシートも無い。
describe('Step 3A — dimension agents, no territory, no receipts', () => {
  it('credits the chunks a whole-diff agent was pointed at and opened', () => {
    // Not one Step 3A prompt says `chunk N of M` — every dimension agent walks the
    // whole diff. Attributing coverage from that phrase meant attributing none:
    // against a real 3A review whose fifteen agents each opened the diff and filed
    // findings, this returned `0/2 chunk(s) reviewed … Nobody read those lines`,
    // in the same breath as `16 agent(s) ran; 16 did work`. `compose-review` runs
    // the same computation, so the verdict was capped away from Approve and the
    // body it would have POSTED to the PR said nobody had read it.
    //
    // 日本語
    // Step 3A のプロンプトには `chunk N of M` が 1 つも無い — 各観点エージェントは差分全体を
    // 読む。その文言から網羅を割り当てることは、何も割り当てないことを意味した: 15 体の
    // エージェントがそれぞれ差分を開いて指摘を提出した実際の 3A レビューに対し、これは
    // `16 agent(s) ran; 16 did work` と同時に `0/2 chunk(s) reviewed … Nobody read those lines`
    // を返した。`compose-review` も同じ計算をするので、判定は Approve から外れるよう上限を
    // かけられ、PR に投稿されるはずだった本文は誰も読んでいないと述べていた。
    // 【補足】プロンプト中の差分 read_file の offset/limit から、指し示されたチャンクを割り出して認定する。
    transcript('sec', wholeDiff(), { calls: 8 });
    transcript('perf', wholeDiff(), { calls: 5 });

    const r = coverageFromTranscripts(plan3a(), ENV);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.missingChunks).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('does not credit a chunk to an agent that was never pointed at it', () => {
    // Half the diff delivered is half the diff reviewed. An agent given only the
    // first chunk's read does not cover the second by having the file open.
    // 差分の半分しか届けなければ、レビューされるのも半分である。最初のチャンクの読み取り
    // だけを与えられたエージェントは、ファイルを開いていたからといって 2 番目のチャンクを
    // 網羅したことにはならない。
    transcript(
      'half',
      `Security review.\nread_file(file_path="${DIFF}", offset=0, limit=100)`,
      { calls: 4 },
    );

    const r = coverageFromTranscripts(plan3a(), ENV);
    expect(r.coveredChunks).toEqual([1]);
    expect(r.missingChunks).toEqual([2]);
    expect(r.ok).toBe(false);
  });
});

// 【補足】「Budget gap: …」行（予算＝時間/ツール呼び出し上限のため確認しきれなかった点の自己申告）
// の扱いを検証する。働いたエージェントの申告だけを拾い（idle・blind の申告は無視）、
// 申告しても網羅の認定は減らさず、正当な再起動で古い申告が消えることを確かめる。
describe('budget-gap disclosures — guarded, parsed, never punished', () => {
  // 【補足】返答テキストの「Budget gap:」行（先頭の「- 」付きも可）を抽出し、エージェントの
  // ラベル（ここでは 'chunk 1'）ごとにまとめて budgetGaps に入れる。
  it("collects a working agent's gaps under its coverage label", () => {
    transcript('a1', good(1), {
      calls: 3,
      range: [0, 100],
      text:
        'No issues found — reviewed chunk 1 end to end.\n' +
        'Budget gap: callers of parseArgs outside packages/cli\n' +
        '- Budget gap: the removed retry path in fetch-pr',
    });
    transcript('a2', good(2), { calls: 2, range: [100, 100] });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.budgetGaps).toEqual([
      {
        agent: 'chunk 1',
        gaps: [
          'callers of parseArgs outside packages/cli',
          'the removed retry path in fetch-pr',
        ],
      },
    ]);
    // The load-bearing half: this agent READ its territory (the ranged
    // read), so its disclosure costs nothing — coverage stands and the gate
    // passes. Failing on disclosure teaches agents not to disclose; the
    // ruling on each gap belongs to the orchestrator, exactly as with
    // whiffs.
    //
    // 日本語
    // 肝心な点: このエージェントは自分の担当範囲を読んだ（範囲指定の読み取り）ので、開示しても
    // 何も失わない — 網羅は維持され、ゲートは通る。開示を理由に失敗させると、エージェントに
    // 開示しないことを教えてしまう。各ギャップへの裁定は、空振りの場合とまったく同じく
    // オーケストレーターの役目である。
    expect(r.coveredChunks).toContain(1);
    expect(r.ok).toBe(true);
  });

  it("labels a non-chunk discloser by its brief codename, not the prompt's first line", () => {
    // Launchers prepend context: twelve live finders shared one PR-summary
    // first line, so every disclosure rendered the same truncated PR quote
    // instead of a name. The codename line names the agent wherever it sits.
    //
    // 日本語
    // 起動側は文脈を先頭に付け足す: 実運用の 12 体の検出エージェントが同じ PR 要約の 1 行目を
    // 共有していたため、どの開示も名前ではなく同じ切り詰められた PR 引用で表示された。
    // コードネーム行（「You are review agent `6c`」）は、どこにあってもエージェントを名指しする。
    transcript(
      '6c',
      'PR #9045 modifies getAuthTypeFromEnv() to infer auth.\n\nYou are review agent `6c` — Agent 6c: Undirected audit.\n' +
        wholeDiff(),
      {
        calls: 4,
        text: 'Walked the diff.\nBudget gap: second-order callers of getAuthTypeFromEnv',
      },
    );

    const r = coverageFromTranscripts(plan3a(), ENV);
    expect(r.budgetGaps).toEqual([
      {
        agent: 'agent 6c',
        gaps: ['second-order callers of getAuthTypeFromEnv'],
      },
    ]);
  });

  it('a whole-diff disclosure is silenced only by a compliant gap-free relaunch', () => {
    // `gapsSuperseded`'s whole-diff branch: the superseding record must have
    // OPENED the key's brief and be gap-free itself. Neither conjunct was
    // reached by any test — a revert of the branch shipped green.
    //
    // 日本語
    // `gapsSuperseded` の差分全体（whole-diff）分岐: 置き換える側の記録は、そのキーのブリーフを
    // *開いて*いて、かつ自身にギャップが無いことが必要。どちらの条件もこれまでどのテストにも
    // 到達されておらず、この分岐を元に戻しても緑のまま出荷されていた。
    // 【補足】下の 2 テスト（ブリーフ未読の再起動・自分もギャップを申告する再起動）と合わせて
    // 2 つの条件それぞれを片方ずつ崩して検証している。
    const p = plan3a();
    const d = promptRecordDir(p);
    mkdirSync(d, { recursive: true });
    const brief = briefPath(p, 'audit-w');
    writeFileSync(brief, 'The audit-w brief.');
    const prompt =
      'You are review agent `audit-w`.\n' +
      `read_file(file_path="${brief}")\n` +
      wholeDiff();
    writeFileSync(join(d, 'audit-w.txt'), prompt);
    transcript('g1', prompt, {
      calls: 3,
      text: 'Walked the diff.\nBudget gap: the reconnect state machine',
    });
    // A gap-free relaunch that opened the brief silences the disclosure.
    // ブリーフを開き、ギャップも無い再起動は、その開示を打ち消す。
    transcript('g2', prompt, { calls: 3 });
    expect(coverageFromTranscripts(p, ENV).budgetGaps).toEqual([]);
  });

  it('a relaunch that never opened the brief cannot silence the disclosure', () => {
    const p = plan3a();
    const d = promptRecordDir(p);
    mkdirSync(d, { recursive: true });
    const brief = briefPath(p, 'audit-w');
    writeFileSync(brief, 'The audit-w brief.');
    const prompt =
      'You are review agent `audit-w`.\n' +
      `read_file(file_path="${brief}")\n` +
      wholeDiff();
    writeFileSync(join(d, 'audit-w.txt'), prompt);
    transcript('g1', prompt, {
      calls: 3,
      text: 'Walked the diff.\nBudget gap: the reconnect state machine',
    });
    transcript('g2', prompt, { calls: 3, opens: [] });
    expect(coverageFromTranscripts(p, ENV).budgetGaps).toHaveLength(1);
  });

  it('a relaunch still disclosing gaps of its own cannot silence anything', () => {
    const p = plan3a();
    const d = promptRecordDir(p);
    mkdirSync(d, { recursive: true });
    const brief = briefPath(p, 'audit-w');
    writeFileSync(brief, 'The audit-w brief.');
    const prompt =
      'You are review agent `audit-w`.\n' +
      `read_file(file_path="${brief}")\n` +
      wholeDiff();
    writeFileSync(join(d, 'audit-w.txt'), prompt);
    transcript('g1', prompt, {
      calls: 3,
      text: 'Walked the diff.\nBudget gap: the reconnect state machine',
    });
    transcript('g2', prompt, {
      calls: 3,
      text: 'Walked again.\nBudget gap: the remaining call sites',
    });
    // Two live disclosures, neither silenced by the other.
    // 有効な開示が 2 つあり、どちらももう一方に打ち消されない。
    expect(coverageFromTranscripts(p, ENV).budgetGaps).toHaveLength(2);
  });

  it('a disclosure costs no coverage credit — the gate must not punish it', () => {
    // An earlier draft narrowed a disclosing agent's credit to its ranged
    // reads. `rangeOf` records only reads carrying a positive `limit`, so
    // a compliant offset-paged or whole-file read left an honest discloser
    // with zero credit and a hard gate failure — while an agent that
    // stopped WITHOUT disclosing kept its full credit. The `told`
    // presumption is the same for every agent; a disclosed gap changes the
    // RULING (Step 3D), never the arithmetic.
    //
    // 日本語
    // 以前の草案は、開示したエージェントの認定を範囲指定の読み取りに絞っていた。`rangeOf` は
    // 正の `limit` を持つ読み取りしか記録しないため、指示どおりのオフセット分割読みや
    // ファイル全体読みをした正直な開示者は認定ゼロでゲートに落ち、一方で開示*せずに*止めた
    // エージェントは認定を丸ごと保持した。`told`（指示された範囲）による推定はすべての
    // エージェントで同じであり、開示されたギャップが変えるのは裁定（Step 3D）であって、
    // 計算ではない。
    transcript('sec', wholeDiff(), {
      calls: 1,
      text: 'Walked what I could.\nBudget gap: chunk 2 exploration depth',
    });

    const r = coverageFromTranscripts(plan3a(), ENV);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.ok).toBe(true);
    expect(r.budgetGaps).toHaveLength(1);
  });

  it("a gap-free compliant relaunch silences the failed attempt's gaps", () => {
    // The repair pattern: attempt 1 hits the ceiling and discloses,
    // attempt 2 (same verbatim prompt) finishes clean. Reporting attempt
    // 1's stale gaps beside the repair would keep the report from ever
    // converging — the same rule every failure flag in this file follows.
    //
    // 日本語
    // 修復のパターン: 試行 1 が上限に達して開示し、試行 2（一字一句同じプロンプト）が
    // きれいに終わる。修復の横に試行 1 の古いギャップを報告し続けると、レポートが決して
    // 収束しなくなる — このファイルのすべての失敗フラグが従うのと同じ規則。
    transcript('try1', good(1), {
      calls: 2,
      text: 'Partial.\nBudget gap: the rest of chunk 1',
    });
    transcript('try2', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });
    const p = plan();
    writeFileSync(join(promptRecordDir(p), 'chunk-1.txt'), good(1));

    expect(coverageFromTranscripts(p, ENV).budgetGaps).toEqual([]);
  });

  it('two disclosing relaunches must not supersede each other into silence', () => {
    // Both attempts hit the ceiling and both disclosed. Mutual
    // supersession would drop every gap — nobody rules, nothing renders,
    // and a required-trace gap never caps the verdict. Suppression
    // requires a GAP-FREE superseding record: a genuine repair.
    //
    // 日本語
    // 両方の試行が上限に達し、両方が開示した。互いに打ち消し合うと、すべてのギャップが
    // 消える — 誰も裁定せず、何も表示されず、必須トレースのギャップが判定に上限をかける
    // こともない。打ち消しには*ギャップの無い*置き換え記録、つまり本物の修復が必要。
    transcript('try1', good(1), {
      calls: 2,
      text: 'Partial.\nBudget gap: the callers of the renamed export',
    });
    transcript('try2', good(1), {
      calls: 2,
      text: 'Partial again.\nBudget gap: the callers of the renamed export',
    });
    transcript('a2', good(2), { calls: 2 });
    const p = plan();
    writeFileSync(join(promptRecordDir(p), 'chunk-1.txt'), good(1));

    const gaps = coverageFromTranscripts(p, ENV).budgetGaps;
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps[0].gaps).toEqual(['the callers of the renamed export']);
  });

  it('does not credit an idle agent that copied the template back', () => {
    // The brief hands every agent the literal `Budget gap: <the check>`
    // format — the costume is issued with the uniform. A zero-tool-call
    // agent's disclosure is the whiff wearing it.
    //
    // 日本語
    // ブリーフはすべてのエージェントに `Budget gap: <the check>` という書式をそのまま渡す —
    // 衣装は制服と一緒に支給される。ツール呼び出しゼロのエージェントの開示は、それを着た
    // 空振りにすぎない。
    transcript('idle1', good(1), {
      calls: 0,
      text: 'No issues found — thorough review.\nBudget gap: deeper caller tracing',
    });
    transcript('a2', good(2), { calls: 2, range: [100, 100] });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.idleAgents).toEqual(['chunk 1']);
    expect(r.budgetGaps).toEqual([]);
  });

  // 【補足】盲目起動（差分を渡されていない）のエージェントの開示も無視されることを確認する。
  it('does not credit a blind agent with a disclosed gap either', () => {
    transcript('blind1', blind(1), {
      calls: 2,
      text: 'Reviewed.\nBudget gap: the other half of the chunk',
    });
    transcript('a2', good(2), { calls: 2, range: [100, 100] });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.blindAgents).toEqual(['chunk 1']);
    expect(r.budgetGaps).toEqual([]);
  });

  it('reports none when nobody disclosed one', () => {
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    expect(coverageFromTranscripts(plan(), ENV).budgetGaps).toEqual([]);
  });
});

// 【補足】ツール呼び出しには成功したが、差分ではなく別のファイルを読んでいたエージェント
// （unopenedAgents）の検出を検証する。
describe('worked, but not on the diff', () => {
  it('catches the agent that was pointed at the diff and never opened it', () => {
    // The old bar was one successful tool call, and a `glob` for test files is a
    // successful tool call. This agent read the post-change source instead — which
    // on a diff with deletions shows it precisely nothing: the removed line is not
    // in that file, and nothing marks where it was.
    //
    // 日本語
    // 古い基準は「成功したツール呼び出しが 1 回」で、テストファイルを探す `glob` も成功した
    // ツール呼び出しである。このエージェントは代わりに変更後のソースを読んだ — 削除を含む
    // 差分では、それは何も示さない: 削除された行はそのファイルに無く、どこにあったかを示す
    // 印も無い。
    const base = {
      agentId: 'a1',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    writeFileSync(
      join(dir, 'subagents', 'S1', 'agent-a1.jsonl'),
      [
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', parts: [{ text: good(1) }] },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'c1',
                  name: 'read_file',
                  args: { file_path: '/src/pay.ts' }, // the source, not the diff （差分ではなくソース）
                },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'c1',
                  name: 'read_file',
                  response: { output: 'source bytes' },
                },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Reviewed chunk 1.' }] },
        }),
      ].join('\n') + '\n',
    );
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.idleAgents).toEqual([]); // it made a successful call （成功した呼び出しはしている）
    expect(r.unopenedAgents).toEqual(['chunk 1']);
    expect(r.coveredChunks).toEqual([2]);
    expect(r.ok).toBe(false);
  });
});

// The failure no other check in this file can see. Every other question is asked of
// an agent that ran; an agent that never ran leaves no transcript to ask.
//
// 日本語
// このファイルの他のどの検査にも見えない失敗。他の問いはすべて実行されたエージェントに
// 対して投げられるが、実行されなかったエージェントは問うべきトランスクリプトを残さない。
// 【補足】ロスター（lib/roster.ts の requiredAgents()）は計画から「起動されるべき
// エージェント一覧」を導出する。ここでは、その各ロールについて「CLI が作ったプロンプトの記録」
// 「その記録どおりに起動されたトランスクリプト」「ブリーフを開いた記録」が揃っているかを
// 確かめ、欠けたロールが missingRoles として報告されること、その文面、stderr への出力、
// 1 トランスクリプトで複数ロールを兼ねられないこと（単射の割り当て）などを検証する。
describe('the roster — who should have been here', () => {
  it('catches the dimension whose brief never reached an agent', () => {
    // Dogfooded, a real PR review simply never launched Agent 0 — issue fidelity —
    // and nothing in the run could tell. The other eight dimensions ran and did
    // real work, so every check passed, and the review certified a diff whose
    // "does this even fix the thing it claims to" question nobody asked.
    //
    // 日本語
    // 実運用で、ある PR レビューは Agent 0（イシュー適合性）を単に起動せず、実行中の何も
    // それに気づけなかった。他の 8 観点は実行され本物の作業をしたので全検査が通り、
    // レビューは「そもそも主張する問題を直しているのか」という問いを誰も問わないまま差分を
    // 認定した。
    const p = planPr();
    // Un-launch one of them: delete its record and its transcript.
    // そのうち 1 つを「起動されなかった」ことにする: 記録とトランスクリプトを消す。
    rmSync(join(promptRecordDir(p), '1c.txt'), { force: true });
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    transcript('sec', wholeDiff(), { calls: 8 }); // somebody covered the chunks （チャンクは誰かが網羅した）

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoles).toHaveLength(1);
    expect(r.missingRoles[0]).toContain('Cross-file tracer');
    expect(r.ok).toBe(false);
    // And it is not confused with the agents that *did* run.
    // そして、実際に実行*された*エージェントと混同されない。
    expect(r.idleAgents).toEqual([]);
    expect(r.coveredChunks).toEqual([1, 2]);
  });

  it('does not claim the agent never ran — it cannot see that, and it has been wrong', () => {
    // A missing record proves the *brief* never arrived. It does not prove nobody
    // reviewed the dimension: an orchestrator that writes the launch by hand gets an
    // agent that runs, reads the diff and reports real findings, having never seen
    // the severity bar the brief carries. On #7012 this gate told a PR author twelve
    // dimensions "never ran" on a review that had just posted two Criticals with
    // line numbers — the agents were right there in the same comment. Both failures
    // are worth reporting; only one of them is provable from a missing file.
    //
    // 日本語
    // 記録が無いことが証明するのは、*ブリーフ*が届かなかったことである。誰もその観点を
    // レビューしなかったことは証明しない: 起動を手書きしたオーケストレーターのもとでも
    // エージェントは実行され、差分を読み、本物の指摘を報告する — ブリーフにある重大度の
    // 基準を一度も見ないまま。#7012 では、このゲートが PR 作者に 12 観点が「実行されなかった」
    // と告げたが、そのレビューは行番号付きの Critical を 2 件投稿したばかりだった —
    // エージェントは同じコメントの中にいた。どちらの失敗も報告する価値があるが、ファイルが
    // 無いことから証明できるのは片方だけである。
    const p = planPr();
    rmSync(join(promptRecordDir(p), '1c.txt'), { force: true });
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    transcript('sec', wholeDiff(), { calls: 8 });

    const [gap] = coverageFromTranscripts(p, ENV).missingRoles;
    expect(gap).not.toMatch(/never (ran|launched)/i);
    expect(gap).toContain('no record shows its brief reaching an agent');
    // And it says what the reader loses, rather than leaving them to guess.
    // そして、読み手が何を失うかを推測させずに述べる。
    expect(gap).toContain('if at all');
  });

  it('says one thing once when no role was briefed, not the same thing per dimension', () => {
    // The whole public CHANGES_REQUESTED body on #7012 was twelve of these, one per
    // dimension, naming an internal command the PR author cannot run — while the
    // findings that needed acting on sat inline, below the fold. Twelve lines also
    // bury the single fact that explains all twelve: the run never used the prompt
    // builder at all.
    //
    // 日本語
    // #7012 で公開された CHANGES_REQUESTED の本文は、観点ごとに 1 行ずつ、PR 作者が実行
    // できない内部コマンドを名指しするこの行 12 本だけだった — 対処が必要な指摘は、折り畳みの
    // 下のインラインに埋もれていた。12 行は、12 本すべてを説明する唯一の事実 — 実行が
    // プロンプトビルダーをまったく使わなかったこと — も埋もれさせる。
    // 【補足】全ロールの記録が無い場合は「every dimension — …」の 1 行にまとめる（collapse）。
    const p = planPr();
    for (const f of readdirSync(promptRecordDir(p))) {
      rmSync(join(promptRecordDir(p), f), { force: true });
    }
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(false);
    expect(r.missingRoles).toHaveLength(1);
    // It reads under the `Not reviewed: ` prefix compose-review renders it with.
    // compose-review が付ける `Not reviewed: ` という接頭辞の下で読める文になっている。
    expect(r.missingRoles[0]).toMatch(/^every dimension — /);
    const roster = requiredAgents(
      JSON.parse(readFileSync(p, 'utf8')) as RosterPlan,
    );
    expect(r.missingRoles[0]).toContain(`${roster.length} required`);
    expect(roster.length).toBeGreaterThan(1); // or there is nothing to collapse （でなければまとめる対象が無い）
    // The author is told what they lost, not which internal command to go run.
    // 作者には、どの内部コマンドを実行しに行けではなく、何を失ったかが伝えられる。
    expect(r.missingRoles[0]).not.toContain('agent-prompt');
    expect(r.missingRoles[0]).not.toMatch(/--role/);
  });

  it("keeps per-role entries when every prompt was built and none was launched — the collapse is compose's job", () => {
    // The first cut collapsed this shape HERE, into one "the run stopped at
    // the prompt builder" line — and misfired: candidatesOf is also all-empty
    // when every agent ran on a REWRITTEN prompt, so the aggregate claimed
    // nothing launched beside forty-three rewritten-launch disclosures that
    // said otherwise. Coverage now reports per role, structurally
    // (`disclosures`), and compose-review groups same-reason subjects into
    // the one sentence — after the caller's echoes have been deduped against
    // the very subjects a coverage-side collapse would have discarded.
    //
    // 日本語
    // 最初の実装はこの形を*ここで*「the run stopped at the prompt builder」という 1 行に
    // まとめていたが、誤作動した: すべてのエージェントが*書き換えられた*プロンプトで実行された
    // 場合にも candidatesOf は全部空になるので、集約行は「何も起動されなかった」と主張し、
    // その横には反対を述べる 43 件の「書き換えられた起動」の開示が並んだ。現在の coverage は
    // ロールごとに構造化して（`disclosures`）報告し、compose-review が同じ理由の対象を 1 文に
    // まとめる — それも、coverage 側でまとめていたら捨てられていたはずの対象と呼び出し側の
    // 反復を重複除去した後で。
    const p = planPr();
    for (const f of readdirSync(join(dir, 'subagents', 'S1'))) {
      rmSync(join(dir, 'subagents', 'S1', f), { force: true });
    }
    transcript('stray', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(false);
    const roster = requiredAgents(
      JSON.parse(readFileSync(p, 'utf8')) as RosterPlan,
    );
    expect(roster.length).toBeGreaterThan(1);
    expect(r.missingRoles).toHaveLength(roster.length);
    expect(r.missingRoleSelectors).toHaveLength(roster.length);
    // Structural twins, one per role, all sharing the one reason — what the
    // compose-side grouping turns into a single sentence.
    // ロールごとに 1 つずつの構造上の双子で、すべて同じ理由を共有する — compose 側の
    // グループ化がこれを 1 文にする。
    const notLaunched = r.disclosures.filter(
      (d) =>
        d.reason ===
        'its prompt was built, but no agent on record was launched with it',
    );
    expect(notLaunched).toHaveLength(roster.length);
    expect(new Set(notLaunched.map((d) => d.subject)).size).toBe(roster.length);
  });

  it('keeps the per-role not-launched text when only SOME launches are missing', () => {
    // The collapse must not swallow the partial case: one unlaunched role
    // beside launched siblings is that role's own line, naming it.
    // まとめ処理が部分的なケースを飲み込んではならない: 起動済みの兄弟ロールの横にある
    // 未起動のロール 1 つは、そのロールを名指しする固有の行になる。
    const p = planPr();
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    const gap = r.missingRoles.join(' ');
    expect(gap).toContain('Cross-file tracer');
    expect(gap).toContain(
      'its prompt was built, but no agent on record was launched with it',
    );
    expect(gap).not.toContain('every dimension');
  });

  it('reads the effort from the plan: medium drops the personas, high still requires them', () => {
    // coverageFromTranscripts passes the WHOLE plan to requiredAgents, which reads
    // plan.effort. A medium run that launched the reduced set (no 6a/6b/6c) must
    // pass; the SAME records under a high plan must fail for the missing personas.
    // Drop the effort read and the medium case demands the personas too and exits 3,
    // halting every medium review — this A/B is what would redden.
    //
    // 日本語
    // coverageFromTranscripts は計画*全体*を requiredAgents に渡し、requiredAgents は
    // plan.effort を読む。縮小セット（6a/6b/6c 無し）を起動した medium の実行は通らなければ
    // ならず、*同じ*記録を high の計画で見ればペルソナ欠落で失敗しなければならない。
    // effort の読み取りを外すと medium でもペルソナが要求されて終了コード 3 になり、すべての
    // medium レビューが止まる — この A/B 比較がそれを赤にする。
    const p = join(dir, 'plan.json');
    const base = {
      diffPathAbsolute: DIFF,
      srcDiffLines: 200,
      diffLines: 300,
      prNumber: '6766',
      ownerRepo: 'QwenLM/qwen-code',
      worktreePath: '.qwen/tmp/review-pr-6766',
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0, heavy: false }],
      chunks: [
        { id: 1, startLine: 1, endLine: 100 },
        { id: 2, startLine: 101, endLine: 200 },
      ],
    };
    const backdate = () =>
      utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));

    // Medium: satisfyRoster launches exactly the reduced roster (personas dropped).
    // Medium: satisfyRoster はちょうど縮小ロスター（ペルソナ除外）を起動する。
    writeFileSync(p, JSON.stringify({ ...base, effort: 'medium' }));
    satisfyRoster(p);
    backdate();
    expect(coverageFromTranscripts(p, ENV).missingRoles).toEqual([]);

    // The SAME records, now a high plan: the personas are required and were never
    // launched, so they are missing — proving the medium pass was the effort, not luck.
    // *同じ*記録を、今度は high の計画で: ペルソナが必須になり、一度も起動されていないので
    // 欠落となる — medium で通ったのが偶然ではなく effort のおかげだったことの証明。
    writeFileSync(p, JSON.stringify({ ...base, effort: 'high' }));
    backdate();
    const high = coverageFromTranscripts(p, ENV).missingRoles.join(' ');
    expect(high).toMatch(/mindset|Undirected audit/);
  });

  it('tells the operator where it looked, so a wrong --plan is not a missing file', () => {
    // "The builder never ran" and "the builder ran against a different --plan" reach
    // this check as the same thing: an absent record. They are fixed differently, so
    // the report has to hand over the one fact that separates them. The record dir
    // hangs off the plan path as given — a relative --plan resolves against the
    // caller's cwd, and the skill runs Steps 2-6 from inside the worktree, so the
    // two are not always the same directory. This goes to stderr, which the
    // orchestrator reads; the PR author never sees a path to a temp dir.
    //
    // 日本語
    // 「ビルダーが実行されなかった」と「ビルダーが別の --plan に対して実行された」は、この検査には
    // 同じもの — 記録の欠落 — として届く。直し方が違うので、レポートは両者を分ける唯一の事実を
    // 渡さなければならない。記録ディレクトリは与えられた計画パスにぶら下がる — 相対パスの
    // --plan は呼び出し側の cwd を基準に解決され、スキルは Step 2〜6 を worktree の中から
    // 実行するので、両者は常に同じディレクトリとは限らない。これはオーケストレーターが読む
    // stderr に出る。PR 作者が一時ディレクトリのパスを目にすることはない。
    // 【補足】ここからはコマンドハンドラー（checkCoverageCommand.handler）を直接呼ぶ。handler は
    // process.env からトランスクリプトの場所を読むので、ENV の値を一時的に process.env に入れ、
    // finally で環境変数と process.exitCode を元に戻す（他テストへの影響を防ぐ）。
    const p = planPr();
    for (const f of readdirSync(promptRecordDir(p))) {
      rmSync(join(promptRecordDir(p), f), { force: true });
    }
    transcript('sec', wholeDiff(), { calls: 8 });

    const prevDir = process.env['QWEN_CODE_PROJECT_DIR'];
    const prevSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_PROJECT_DIR'] = ENV['QWEN_CODE_PROJECT_DIR'];
    process.env['QWEN_CODE_SESSION_ID'] = ENV['QWEN_CODE_SESSION_ID'];
    const prevExit = process.exitCode;
    try {
      vi.mocked(writeStderrLine).mockClear();
      (checkCoverageCommand.handler as (a: Record<string, unknown>) => void)({
        plan: p,
        out: join(dir, 'cov.json'),
      });

      const roleError = vi
        .mocked(writeStderrLine)
        .mock.calls.map((c) => String(c[0]))
        .find((l) => l.includes('required briefs never reached'));
      expect(roleError).toBeDefined();
      expect(roleError).toContain(`Looked for them in: ${promptRecordDir(p)}`);
    } finally {
      process.exitCode = prevExit;
      if (prevDir === undefined) delete process.env['QWEN_CODE_PROJECT_DIR'];
      else process.env['QWEN_CODE_PROJECT_DIR'] = prevDir;
      if (prevSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prevSession;
    }
  });

  it('prints the budget-gap NOTE with its directives before the agent text', () => {
    // stderr is the interface the orchestrator acts on, and this NOTE is
    // the only channel telling it not to relaunch and how to rule each
    // gap. The directive-before-disclosure ordering is deliberate —
    // instructions that follow quoted material can be impersonated by it —
    // and a disclosure must never move the exit code.
    //
    // 日本語
    // stderr はオーケストレーターが行動の拠り所にするインターフェースで、この NOTE は
    // 「再起動するな」と「各ギャップをどう裁定するか」を伝える唯一の経路である。指示を開示より
    // 前に置く順序は意図的なもの — 引用素材の後に続く指示は、その素材に偽装されうる —
    // そして開示が終了コードを動かしてはならない。
    transcript('a1', good(1), {
      calls: 3,
      text: 'No issues found — walked it.\nBudget gap: the removed retry path',
    });
    transcript('a2', good(2), { calls: 2 });
    const p = plan();

    const prevDir = process.env['QWEN_CODE_PROJECT_DIR'];
    const prevSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_PROJECT_DIR'] = ENV['QWEN_CODE_PROJECT_DIR'];
    process.env['QWEN_CODE_SESSION_ID'] = ENV['QWEN_CODE_SESSION_ID'];
    const prevExit = process.exitCode;
    try {
      vi.mocked(writeStderrLine).mockClear();
      (checkCoverageCommand.handler as (a: Record<string, unknown>) => void)({
        plan: p,
        out: join(dir, 'cov.json'),
      });

      const note = vi
        .mocked(writeStderrLine)
        .mock.calls.map((c) => String(c[0]))
        .find((l) => l.includes('budget-gap disclosure(s)'));
      expect(note).toBeDefined();
      expect(note).toContain(
        'NOTE: 1 budget-gap disclosure(s) from 1 agent(s)',
      );
      expect(note).toContain('chunk 1: the removed retry path');
      expect(note!.indexOf('Do not relaunch over these')).toBeLessThan(
        note!.indexOf('chunk 1: the removed retry path'),
      );
      expect(process.exitCode).toBe(prevExit);
    } finally {
      process.exitCode = prevExit;
      if (prevDir === undefined) delete process.env['QWEN_CODE_PROJECT_DIR'];
      else process.env['QWEN_CODE_PROJECT_DIR'] = prevDir;
      if (prevSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prevSession;
    }
  });

  it('formats the partial case on stderr: one role missing, the rest briefed', () => {
    // The all-briefless collapse has a handler test; the partial shape reached
    // stderr only through the pure function. A formatting regression here — a
    // broken join, a lost `--roster` hint, a garbled `Looked for them in:` path —
    // would ship unseen, and stderr is the interface the orchestrator acts on.
    //
    // 日本語
    // 全ロールのブリーフが無い場合のまとめ表示にはハンドラーのテストがあるが、部分的な形は
    // 純粋関数を通じてしか stderr に届いていなかった。ここで書式が退行しても — join の破損、
    // `--roster` ヒントの欠落、`Looked for them in:` のパスの文字化け — 気づかれずに出荷され、
    // しかも stderr はオーケストレーターが行動の拠り所にするインターフェースである。
    const p = planPr();
    rmSync(join(promptRecordDir(p), '1c.txt'), { force: true });
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    transcript('sec', wholeDiff(), { calls: 8 });

    const prevDir = process.env['QWEN_CODE_PROJECT_DIR'];
    const prevSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_PROJECT_DIR'] = ENV['QWEN_CODE_PROJECT_DIR'];
    process.env['QWEN_CODE_SESSION_ID'] = ENV['QWEN_CODE_SESSION_ID'];
    const prevExit = process.exitCode;
    try {
      vi.mocked(writeStderrLine).mockClear();
      (checkCoverageCommand.handler as (a: Record<string, unknown>) => void)({
        plan: p,
        out: join(dir, 'cov.json'),
      });

      const roleError = vi
        .mocked(writeStderrLine)
        .mock.calls.map((c) => String(c[0]))
        .find((l) => l.includes('required briefs never reached'));
      expect(roleError).toBeDefined();
      // The per-role shape, not the collapse: it names the one missing agent.
      // まとめた形ではなくロールごとの形: 欠けている 1 体を名指しする。
      expect(roleError).toContain('Cross-file tracer');
      expect(roleError).toContain(
        'no record shows its brief reaching an agent',
      );
      expect(roleError).not.toContain('every dimension');
      // The rebuild hints and the record dir survive the formatting — with the
      // run's REAL plan path substituted, not a `<plan>` placeholder a literal
      // paste would parse as a shell redirection.
      // 再構築のヒントと記録ディレクトリが書式処理を生き残る — しかも `<plan>` という
      // プレースホルダーではなく実行の*本物の*計画パスが代入されている（プレースホルダーを
      // そのまま貼るとシェルのリダイレクトとして解釈される）。
      expect(roleError).toContain(
        `"\${QWEN_CODE_CLI:-qwen}" review agent-prompt --plan '${p}' --roster`,
      );
      expect(roleError).toContain(`Looked for them in: ${promptRecordDir(p)}`);
    } finally {
      process.exitCode = prevExit;
      if (prevDir === undefined) delete process.env['QWEN_CODE_PROJECT_DIR'];
      else process.env['QWEN_CODE_PROJECT_DIR'] = prevDir;
      if (prevSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prevSession;
    }
  });

  it('a compliant relaunch is not masked by the failed attempt before it', () => {
    // The remediation for an unread brief says: relaunch with the same printed
    // prompt. Judging only the FIRST transcript that matches the built prompt
    // would keep flagging the role after the operator did exactly that — an
    // older launch that never opened its brief masking the compliant one.
    //
    // 日本語
    // ブリーフ未読への対処法は「同じ印字済みプロンプトで再起動せよ」である。作られた
    // プロンプトに一致する*最初の*トランスクリプトだけで判断すると、オペレーターがまさに
    // そのとおりにした後もそのロールを指摘し続ける — ブリーフを開かなかった古い起動が、
    // 準拠した起動を覆い隠してしまう。
    const p = plan();
    const built = readFileSync(
      join(promptRecordDir(p), 'test-matrix.txt'),
      'utf8',
    );
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-test_matrix.jsonl'), {
      force: true,
    });
    // Attempt 1: right prompt, never opened the brief. Attempt 2: the relaunch,
    // which did. (`a-` sorts before `b-`, so the failed attempt is read first.)
    // 試行 1: 正しいプロンプトだがブリーフを開かなかった。試行 2: 再起動で、ブリーフを開いた。
    // （`a-` は `b-` より前に並ぶので、失敗した試行が先に読まれる。）
    transcript('a-first-try', built, { calls: 2, opens: [] });
    transcript('b-relaunch', built, {
      calls: 2,
      opens: [briefPath(p, 'test-matrix')],
    });
    // The rest of the roster, compliant, so the only defect is the one above.
    // ロスターの残りは準拠させ、欠陥が上のものだけになるようにする。
    transcript('c1', good(1), { calls: 2 });
    transcript('c2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.unreadBriefs).toEqual([]);
    expect(r.missingRoles).toEqual([]);
  });

  it('an agent flagged rewritten is not also flagged unopened — one repair, not two', () => {
    // A hand-written chunk prompt whose agent also never opened the diff used to
    // land in both lists, handing the operator contradictory repairs: rebuild
    // the prompt AND relaunch the same one. The rebuild subsumes the relaunch.
    // 手書きのチャンクプロンプトで、しかもエージェントが差分を開かなかった場合、以前は両方の
    // リストに載り、オペレーターに矛盾する修復 — プロンプトを作り直せ、かつ同じものを
    // 再起動せよ — を渡していた。作り直しが再起動を包含する。
    const p = plan(2, { record: false });
    transcript('a1', good(1), { calls: 0, opens: ['/some/other/file'] });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.rewrittenPrompts.join(' ')).toContain('chunk 1');
    expect(r.unopenedAgents).toEqual([]);
  });

  it('all-briefless does not also repeat "none was built" once per chunk transcript', () => {
    // On a 3B replay of the #7012 shape, every chunk transcript would add its
    // own "ran on a prompt the run wrote itself" line beside the collapsed
    // roster line — N+1 public sentences for one fact. The collapse already
    // states it once, for the whole run.
    // #7012 の形を 3B で再現すると、各チャンクのトランスクリプトがまとめられたロスター行の
    // 横に「ran on a prompt the run wrote itself」という行を 1 つずつ加え、1 つの事実に対して
    // N+1 文が公開されてしまう。まとめ行がすでに実行全体について 1 回述べている。
    const p = plan(2, { record: false, roster: false });
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoles).toHaveLength(1);
    expect(r.missingRoles[0]).toMatch(/^every dimension — /);
    expect(r.rewrittenPrompts).toEqual([]);
    expect(r.ok).toBe(false); // suppressing the text never suppresses the cap （文面を抑えても上限は抑えない）
  });

  it('requires Agent 0 on a lightweight plan that carries the PR identity', () => {
    // A cross-repo review has no worktree, but it HAS a pull request — and the
    // skill runs Agent 0 there whenever pr-context succeeded. The roster used to
    // gate role 0 on worktree mode, so the lightweight fan-out could silently
    // omit issue fidelity and check-coverage would bless the omission. plan-diff
    // now writes prNumber/ownerRepo (only when pr-context succeeded), and the
    // roster requires role 0 wherever the full identity is present.
    //
    // 日本語
    // クロスリポジトリのレビューには worktree は無いが、プルリクエストは*ある* — そして
    // pr-context が成功していれば、スキルはそこで Agent 0 を実行する。以前のロスターは
    // ロール 0 を worktree モードに限定していたので、軽量な分割ではイシュー適合性を黙って
    // 省略でき、check-coverage はその省略を承認してしまった。現在は plan-diff が
    // prNumber/ownerRepo を（pr-context が成功したときだけ）書き、ロスターは完全な識別情報が
    // ある場合は常にロール 0 を要求する。
    // 【補足】このテストは requiredAgents() を直接呼び、3 パターン（両方あり・両方なし・片方だけ）
    // を比較する。
    const withPr = requiredAgents({
      srcDiffLines: 100,
      diffLines: 100,
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0 }],
      chunks: [{ id: 1 }],
      prNumber: '6998',
      ownerRepo: 'QwenLM/qwen-code',
    } as RosterPlan);
    expect(withPr.map((r) => r.key)).toContain('0');

    // Without the identity (pr-context failed → flags omitted), no role 0: a
    // roster demanding an agent nobody can brief would wedge the run.
    // 識別情報が無ければ（pr-context が失敗 → フラグ省略）ロール 0 も無い: 誰もブリーフを
    // 作れないエージェントを要求するロスターは、実行を立ち往生させる。
    const without = requiredAgents({
      srcDiffLines: 100,
      diffLines: 100,
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0 }],
      chunks: [{ id: 1 }],
    } as RosterPlan);
    expect(without.map((r) => r.key)).not.toContain('0');

    // HALF the identity is not the identity: the brief builder needs both
    // halves, and every other fixture carries ownerRepo — without this case,
    // dropping the ownerRepo guard would require an agent nobody can build and
    // no test would notice.
    // 識別情報の*半分*は識別情報ではない: ブリーフビルダーは両方を必要とし、他のフィクスチャは
    // すべて ownerRepo を持つ — このケースが無ければ、ownerRepo のガードを外すと誰も作れない
    // エージェントが要求されるのに、どのテストも気づかない。
    const halfIdentity = requiredAgents({
      srcDiffLines: 100,
      diffLines: 100,
      files: [{ path: 'a.ts', kind: 'source', removedLines: 0 }],
      chunks: [{ id: 1 }],
      prNumber: '6998',
    } as RosterPlan);
    expect(halfIdentity.map((r) => r.key)).not.toContain('0');
  });

  it('hands the operator exact selectors beside the human labels', () => {
    // `Test coverage matrix (whole-diff)` does not say `--role test-matrix`, and
    // a wrong guess costs a full-roster rerun. The selectors ride the report for
    // stderr; the body still gets only the labels.
    // `Test coverage matrix (whole-diff)` からは `--role test-matrix` が分からず、推測を誤ると
    // ロスター全体の再実行という代償を払う。セレクターは stderr 用にレポートに載り、本文には
    // 引き続きラベルだけが入る。
    const p = planPr();
    rmSync(join(promptRecordDir(p), '1c.txt'), { force: true });
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoleSelectors).toEqual(['--role 1c']);
  });

  it('a compliant relaunch clears the failed attempt — the report converges', () => {
    // The FIX its own report prints says "relaunch". Without supersession the
    // relaunch ADDS a transcript while the failed one keeps its flag, `ok` stays
    // false, and the same FIX prints forever — a repair loop that cannot close.
    // 自身のレポートが印字する FIX は「再起動せよ」と言う。置き換え（supersession）が
    // 無ければ、再起動はトランスクリプトを*追加*するだけで失敗した方はフラグを保持し、`ok` は
    // false のまま、同じ FIX が永遠に印字される — 閉じることのない修復ループである。
    const p = plan();
    // Attempt 1: blind (prompt never names the diff). Attempt 2: the rebuild,
    // verbatim and diff-opening. Same chunk.
    // 試行 1: 盲目（プロンプトが差分を名指ししない）。試行 2: 作り直し — 一字一句同じで、
    // 差分を開く。同じチャンク。
    transcript('a-blind', 'The changes are in chunk 1 of 2.', { calls: 0 });
    transcript('b-rebuilt', good(1), { calls: 3 });
    transcript('c2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.blindAgents).toEqual([]);
    expect(r.idleAgents).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('one transcript cannot certify two dimensions — pasting the whole roster to one agent fails', () => {
    // The roster output makes this a one-keystroke mistake: a single agent
    // handed every block yields ONE transcript that verbatim-contains every
    // prompt and opens every brief. Independent matching would credit it with
    // the entire fan-out; the claim set does not.
    //
    // 日本語
    // ロスターの出力のせいで、これはキー 1 回で起きる間違いになる: すべてのブロックを渡された
    // 1 体のエージェントは、すべてのプロンプトを一字一句含み、すべてのブリーフを開く 1 つの
    // トランスクリプトを生む。独立に照合すれば分割全体の功績がそれに与えられてしまうが、
    // 割り当て集合（claim set）ではそうならない。
    // 【補足】1 トランスクリプトは 1 ロールにしか割り当てない（単射の対応付け）。
    const p = plan();
    const d = promptRecordDir(p);
    const allBlocks = readdirSync(d)
      .filter((f) => f.endsWith('.txt'))
      .map((f) => readFileSync(join(d, f), 'utf8'))
      .join('\n\n');
    // Un-launch the compliant roster fixtures; ONE agent gets everything.
    // 準拠したロスターのフィクスチャを未起動に戻し、1 体のエージェントに全部を渡す。
    for (const f of readdirSync(join(dir, 'subagents', 'S1'))) {
      rmSync(join(dir, 'subagents', 'S1', f), { force: true });
    }
    const briefs = readdirSync(d)
      .filter((f) => f.endsWith('.brief.md'))
      .map((f) => join(d, f));
    transcript('mega', allBlocks, { calls: 8, opens: briefs });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(false);
    expect(r.missingRoles.join(' ')).toContain(
      'one transcript cannot certify two dimensions',
    );
  });

  it('finds the valid assignment a greedy claim order would miss', () => {
    // The round-11 injectivity used first-come claiming: with T1 containing
    // blocks A+B (opens both briefs) and T2 containing only A (opens A), greedy
    // claimed T1 for A and reported B missing — a compliant repair permanently
    // capped by transcript filename order. Maximum matching assigns T2→A, T1→B.
    //
    // 日本語
    // 第 11 ラウンドの単射性は先着順の割り当てだった: T1 がブロック A+B を含み（両方の
    // ブリーフを開く）、T2 が A だけを含む（A を開く）場合、貪欲法は T1 を A に割り当てて
    // B を欠落と報告した — 準拠した修復が、トランスクリプトのファイル名順のせいで永久に
    // 上限をかけられる。最大マッチング（二部グラフの maximum matching）なら T2→A、T1→B と割り当てる。
    const p = plan();
    const d = promptRecordDir(p);
    const promptA = readFileSync(join(d, 'chunk-1.txt'), 'utf8');
    const promptB = readFileSync(join(d, 'chunk-2.txt'), 'utf8');
    // 'a-' sorts first: the greedy order that used to break this.
    // 'a-' が先に並ぶ: 以前これを壊していた貪欲法の順序。
    transcript('a-both', `${promptA}\n\n${promptB}`, {
      calls: 4,
      opens: [briefPath(p, 'chunk-1'), briefPath(p, 'chunk-2')],
    });
    transcript('b-solo', promptA, {
      calls: 2,
      opens: [briefPath(p, 'chunk-1')],
    });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoles).toEqual([]);
    expect(r.unreadBriefs).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('a zero-byte prompt record is not "built" — an all-empty dir still collapses', () => {
    // A partial write can leave empty records. `Map.has()` would read them as
    // built and surface N false built-but-not-launched failures instead of the
    // one collapsed diagnosis the all-briefless run deserves.
    // 書き込みが途中で失敗すると空の記録が残りうる。`Map.has()` はそれを「作られた」と読み、
    // ブリーフが 1 つも無い実行にふさわしい 1 つのまとめた診断の代わりに、「作られたが
    // 起動されなかった」という偽の失敗を N 個出してしまう。
    const p = plan(2, { roster: false });
    const d = promptRecordDir(p);
    for (const f of readdirSync(d)) {
      if (f.endsWith('.txt')) writeFileSync(join(d, f), '');
    }
    transcript('a1', good(1), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(false);
    expect(r.missingRoles).toHaveLength(1);
    expect(r.missingRoles[0]).toMatch(/^every dimension — /);
  });

  it('catches a prompt that was built and then never used', () => {
    // Half of the failure: the command was called, so the record exists — but the
    // agent was launched with something else, or not launched at all.
    // 失敗の片割れ: コマンドは呼ばれたので記録はある — しかしエージェントは別のもので
    // 起動されたか、まったく起動されなかった。
    const p = plan3a();
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-2.jsonl'), { force: true });
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoles).toEqual([
      'Agent 2: Security — its prompt was built, but no agent on record was ' +
        'launched with it',
    ]);
    expect(r.ok).toBe(false);
  });

  it('does not credit a brief opened as a `.bak` sibling', () => {
    // The brief-open check matches the whole quoted path, not a bare substring, so
    // an agent that opened `<brief>.bak` — a real path with the brief as a strict
    // prefix — is not credited with opening the brief. A bare `includes(brief)`
    // would have counted it and cleared the gap.
    //
    // 日本語
    // ブリーフを開いたかの検査は素の部分文字列ではなく引用符で囲まれたパス全体で照合する。
    // だから `<brief>.bak` — ブリーフを厳密な接頭辞として持つ実在のパス — を開いた
    // エージェントは、ブリーフを開いたとは認められない。素朴な `includes(brief)` なら
    // それを数えてギャップを消してしまっていた。
    const p = plan3a();
    const brief = briefPath(p, '2'); // Agent 2 (Security), a roster whole-diff role （Agent 2（セキュリティ）: ロスターの差分全体ロール）
    const prompt = readFileSync(join(promptRecordDir(p), '2.txt'), 'utf8');
    // Relaunch it opening the `.bak` sibling instead of the brief itself.
    // ブリーフ自体ではなく `.bak` の兄弟ファイルを開くように再起動する。
    transcript('r-2', prompt, { calls: 2, opens: [`${brief}.bak`] });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.unreadBriefs.some((s) => s.includes('Security'))).toBe(true);
    expect(r.ok).toBe(false);
  });

  it('does not demand a build-and-test agent from a diff with no tree to build', () => {
    // A cross-repo lightweight review has the diff and nothing else. Requiring
    // Agent 7 or the cross-file tracer of it would fail every such review for not
    // doing something it cannot do.
    // クロスリポジトリの軽量レビューには差分しか無い。そこで Agent 7 やファイル横断
    // トレーサーを要求すると、できないことをしなかったという理由で、そのようなレビューが
    // すべて失敗する。
    const p = plan3a();
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoles).toEqual([]);
    expect(r.ok).toBe(true);
    // The same plan WITH a worktree does demand them.
    // worktree の*ある*同じ計画では、それらが要求される。
    expect(
      requiredAgents(
        JSON.parse(readFileSync(planPr(), 'utf8')) as RosterPlan,
      ).map((a) => a.key),
    ).toEqual(expect.arrayContaining(['0', '1c', '7']));
  });
});

// 【補足】CLI が作ったプロンプト（記録）と、エージェントが実際に受け取ったプロンプト
// （トランスクリプトの最初の user メッセージ）を照合する「書き換え検査」を検証する。
// 包含（containment）で判定するので、前後に文脈を足すのは許されるが、中身の編集は許されない。
describe('the prompt the CLI built, against the prompt the agent got', () => {
  it('catches a paraphrase — the diff path survives it, so nothing else can', () => {
    // Dogfooded: the orchestrator called `agent-prompt` for all five chunks and
    // then rewrote what it printed. The delivered prompt dropped the rule against
    // reciting a stock sentence, dropped the half-read warning, and replaced the
    // project's review rules with three sentences of its own — while keeping the
    // `read_file` line, so every other check in this file passed it.
    //
    // 日本語
    // 実運用: オーケストレーターは 5 チャンクすべてに `agent-prompt` を呼び、その後印字された
    // ものを書き換えた。届いたプロンプトからは定型文の復唱を禁じる規則と半読みの警告が消え、
    // プロジェクトのレビュー規則は独自の 3 文に置き換わっていた — それでも `read_file` 行は
    // 残っていたので、このファイルの他の検査はすべて通してしまった。
    const p = plan();
    // What the CLI built, in miniature: the read, the rule the whole command
    // exists to deliver, and the project's rules.
    // CLI が作ったものの縮小版: 読み取り、コマンド全体が届けるために存在する規則、
    // そしてプロジェクトの規則。
    built(
      p,
      1,
      `You are reviewing chunk 1 of 2.\n` +
        `read_file(file_path="${DIFF}", offset=0, limit=100)\n` +
        `Do not recite a stock sentence: a return that names nothing you read is ` +
        `indistinguishable from never having read anything.\n` +
        `## Project rules\nEvery added field must have its read sites grepped.`,
    );
    // What the agent got: the read survived, the rules became a summary, and the
    // sentence that stops a whiff is gone — replaced by a receipt to recite.
    // エージェントが受け取ったもの: 読み取りは残ったが、規則は要約になり、空振りを止める
    // 文は消えて — 復唱すべきレシートに置き換わっている。
    transcript(
      'a1',
      `You are reviewing chunk 1 of 2.\n` +
        `read_file(file_path="${DIFF}", offset=0, limit=100)\n` +
        `Project rules: grep read sites. Match house style.\n` +
        `If you find no issues, say "No issues found — reviewed chunk 1".`,
      { calls: 3 },
    );
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.rewrittenPrompts).toEqual([
      'chunk 1 — launched with a prompt that is not the one the CLI built',
    ]);
    // It still read the diff, so the chunk is covered — the review is not blind,
    // it is unfaithful. Both facts are reported, and the run does not certify.
    // それでも差分は読んだのでチャンクは網羅される — レビューは盲目ではなく、不誠実なのである。
    // 両方の事実が報告され、この実行は認定されない。
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.ok).toBe(false);
  });

  // 【補足】プロンプト記録が無い（record: false）＝オーケストレーターが手書きしたチャンク起動。
  it('catches a chunk prompt the CLI was never asked to build', () => {
    const p = plan(2, { record: false });
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.rewrittenPrompts).toHaveLength(2);
    expect(r.rewrittenPrompts[0]).toContain('a prompt the run wrote itself');
    // No internal command in the label: compose-review pushes it into the posted
    // body as-is, and `agent-prompt` is not something a PR author can run. The
    // rebuild command rides the remediation channel instead.
    // ラベルに内部コマンドを含めない: compose-review はこれをそのまま投稿本文に入れるし、
    // `agent-prompt` は PR 作者が実行できるものではない。再構築コマンドは代わりに
    // 修復（remediation）チャネルに載せる。
    expect(r.rewrittenPrompts[0]).not.toMatch(/agent-prompt|--chunk/);
    expect(r.ok).toBe(false);
  });

  it('allows a wrapper around the built prompt, but not an edit of it', () => {
    // Containment, not equality: prefixing "You are reviewing PR #6766." is
    // harmless, and failing a run over trailing whitespace would teach the reader
    // to distrust the check.
    // 等価ではなく包含で判定する: 「You are reviewing PR #6766.」を前置するのは無害であり、
    // 末尾の空白で実行を失敗させれば、読み手にこの検査を信用しないことを教えてしまう。
    const p = plan();
    transcript('a1', `Context: PR #6766.\n\n${good(1)}  \n\nGo.`, { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.rewrittenPrompts).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

// 【補足】「ずれた（drifted）起動」: プロンプトが一字一句一致しないが、ブリーフを開き差分も
// 読んだ記録があり、中身が届いたと証明できるもの。これは失敗ではなく注記（driftedLaunches）
// として扱い、再起動を要求しない。ブリーフ未読・差分未読の場合は救済しない。
describe('a drifted launch whose payload provably arrived', () => {
  it('notes a near-verbatim chunk launch instead of demanding a relaunch', () => {
    // Measured on a real run: asked to copy twelve blocks, the model normalized
    // one word in every block's tail ("you" → "it"), every launch failed the
    // verbatim match, and the repair relaunched the entire fan-out — the most
    // expensive step in the pipeline, redelivering text the agents had already
    // acted on. The payload had arrived: the brief was opened and the diff was
    // read, and both facts are the harness's records, not the run's prose.
    //
    // 日本語
    // 実際の実行で計測: 12 個のブロックのコピーを頼まれたモデルは各ブロックの末尾で単語を
    // 1 つ正規化し（"you" → "it"）、すべての起動が完全一致に失敗し、修復は分割全体を
    // 再起動した — パイプラインで最も高価な手順で、エージェントが既に実行済みの文面を
    // 再配達したのである。中身は届いていた: ブリーフは開かれ、差分は読まれており、
    // どちらの事実も実行の文章ではなくハーネスの記録である。
    const p = plan();
    transcript('a1', good(1).replace('chunk 1 of 2', 'the chunk 1 of 2'), {
      calls: 3,
    });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.rewrittenPrompts).toEqual([]);
    expect(r.driftedLaunches).toHaveLength(1);
    expect(r.driftedLaunches[0]).toContain('chunk 1');
    expect(r.driftedLaunches[0]).toContain('delivery stands');
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.ok).toBe(true);
  });

  // 【補足】ずれていて、かつブリーフも開いていない起動は救済せず、書き換え（rewritten）扱い。
  it('does not rescue a drift that never opened the brief', () => {
    const p = plan();
    transcript('a1', good(1).replace('chunk 1 of 2', 'the chunk 1 of 2'), {
      calls: 3,
      opens: [],
    });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.driftedLaunches).toEqual([]);
    expect(r.rewrittenPrompts).toHaveLength(1);
    expect(r.ok).toBe(false);
  });

  it('requires the diff read, not brief-open alone', () => {
    // A drifted launch that dropped the read list is not rescued on the
    // brief-open by itself: the diff read is the other half of the payload.
    // 読み取り一覧を落としたずれた起動は、ブリーフを開いただけでは救済されない: 差分の
    // 読み取りが中身のもう半分である。
    const p = plan();
    transcript('a1', good(1).replace('chunk 1 of 2', 'the chunk 1 of 2'), {
      calls: 0,
      opens: [chunkBrief(1)],
    });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.driftedLaunches).toEqual([]);
    expect(r.rewrittenPrompts).toHaveLength(1);
    expect(r.ok).toBe(false);
  });

  // 【補足】チャンクではなく観点ロール（1c）でも、ブリーフを開き差分を読んでいれば救済される。
  it('rescues a drifted dimension launch on brief-open plus the diff read', () => {
    const p = planPr();
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    const builtPrompt = readFileSync(
      join(promptRecordDir(p), '1c.txt'),
      'utf8',
    );
    transcript(
      'r-1c-drift',
      builtPrompt.replace('You are 1c.', 'You are Agent 1c.'),
      { calls: 2 },
    );
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.missingRoles).toEqual([]);
    expect(r.unreadBriefs).toEqual([]);
    expect(r.driftedLaunches).toHaveLength(1);
    expect(r.driftedLaunches[0]).toContain('Cross-file tracer');
    expect(r.ok).toBe(true);
  });

  it('one drifted transcript cannot certify two roles', () => {
    // The verbatim matching is injective — one transcript, one requirement —
    // or pasting the whole roster to a single agent certifies an N-agent
    // fan-out with one reader. The rescue inherits the same rule.
    // 一字一句の照合は単射 — 1 トランスクリプトに 1 要件 — であり、そうでなければロスター
    // 全体を 1 体に貼り付けるだけで、1 人の読み手が N 体の分割を認定してしまう。救済も
    // 同じ規則を引き継ぐ。
    const p = planPr();
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-1c.jsonl'), { force: true });
    rmSync(join(dir, 'subagents', 'S1', 'agent-r-2.jsonl'), { force: true });
    transcript(
      'r-both-drift',
      `You are neither role, exactly.\n` +
        `read_file(file_path="${briefPath(p, '1c')}")\n` +
        `read_file(file_path="${briefPath(p, '2')}")\n` +
        `read_file(file_path="${DIFF}")`,
      { calls: 2 },
    );
    transcript('sec', wholeDiff(), { calls: 8 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.driftedLaunches).toHaveLength(1);
    expect(r.missingRoles).toHaveLength(1);
    expect(r.ok).toBe(false);
  });
});

/** Run the `check-coverage` handler over `p` and return what it wrote to stderr. （`check-coverage` ハンドラーを `p` に対して実行し、stderr に書いた内容を返す。） */
// 【補足】上の handler テストで繰り返していた「process.env を ENV で一時的に上書き →
// handler 実行 → writeStderrLine のモック呼び出しを回収 → finally で env と exitCode を復元」
// の手順をまとめたヘルパー。exitCode も返すので、終了コード 3（認定不可）を検証できる。
function stderrOfCheckCoverage(p: string): {
  lines: string[];
  exitCode: typeof process.exitCode;
} {
  const prevDir = process.env['QWEN_CODE_PROJECT_DIR'];
  const prevSession = process.env['QWEN_CODE_SESSION_ID'];
  process.env['QWEN_CODE_PROJECT_DIR'] = ENV['QWEN_CODE_PROJECT_DIR'];
  process.env['QWEN_CODE_SESSION_ID'] = ENV['QWEN_CODE_SESSION_ID'];
  const prevExit = process.exitCode;
  try {
    process.exitCode = undefined;
    vi.mocked(writeStderrLine).mockClear();
    (checkCoverageCommand.handler as (a: Record<string, unknown>) => void)({
      plan: p,
      out: join(dir, 'cov.json'),
    });
    return {
      lines: vi.mocked(writeStderrLine).mock.calls.map((c) => String(c[0])),
      exitCode: process.exitCode,
    };
  } finally {
    process.exitCode = prevExit;
    if (prevDir === undefined) delete process.env['QWEN_CODE_PROJECT_DIR'];
    else process.env['QWEN_CODE_PROJECT_DIR'] = prevDir;
    if (prevSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
    else process.env['QWEN_CODE_SESSION_ID'] = prevSession;
  }
}

// 【補足】チャンクの結果（covered / missing / uncoverable）が計画のチャンクをちょうど
// 分割（partition）すること — 各チャンクがちょうど 1 つの結果を持ち、計画に無いチャンクを
// 含まないこと — を検証する。古いチャンク分けの記録（stale declarer）が計画外のチャンク番号を
// 宣言した場合は unplannedDeclarations という別リストに入れ、ゲートは失敗させたままにする。
describe('coverage — the outcomes partition the plan', () => {
  /**
   * A record written against another chunking of this diff: launched as
   * `chunk 9 of 12`, on a plan that carries chunks 1 and 2, and returning the
   * declaration its prompt handed it.
   *
   * 日本語
   * この差分の別のチャンク分けに対して書かれた記録: `chunk 9 of 12` として起動され、
   * チャンク 1 と 2 しか持たない計画のもとで、プロンプトから渡された宣言を返す。
   */
  function staleDeclarer(): void {
    transcript(
      'stale9',
      'You are reviewing chunk 9 of 12.\n' +
        `read_file(file_path="${DIFF}", offset=800, limit=100)`,
      {
        calls: 1,
        range: [800, 100],
        text: 'Uncoverable: chunk 9 — line exceeds the read limit',
      },
    );
  }

  it('does not report a chunk the plan does not carry as not reviewed', () => {
    // The declared id is read out of the launch prompt's text, and nothing
    // checked it against the plan: the report came back with
    // `uncoverableChunks: [9]` beside `plannedChunks` 1 and 2 — a chunk that
    // does not exist, listed as a gap in a diff that was fully read.
    // 宣言された ID は起動プロンプトの文面から読み取られ、計画と照合する処理が無かった:
    // レポートは `plannedChunks` 1 と 2 の横に `uncoverableChunks: [9]` を返した — 存在しない
    // チャンクが、すべて読まれた差分のギャップとして列挙されたのである。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });
    staleDeclarer();

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.plannedChunks.map((c) => c.id)).toEqual([1, 2]);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.missingChunks).toEqual([]);
    expect(r.uncoverableChunks).toEqual([]);
    // Out of the chunk outcomes, not out of the report: the declaration is
    // still evidence about this diff, so its id is kept — in a list of its
    // own, not among this plan's chunks — and still fails the gate, exactly
    // as it did before.
    // チャンクの結果からは外すが、レポートからは外さない: 宣言は依然としてこの差分についての
    // 証拠なので、その ID は — この計画のチャンクの中ではなく専用のリストに — 保持され、
    // 以前と同じくゲートを失敗させる。
    expect(r.unplannedDeclarations).toEqual([9]);
    // …beside the disclosure it always had: no prompt was built for a chunk 9.
    // …そして、以前からあった開示も並ぶ: チャンク 9 用のプロンプトは作られていない。
    expect(r.rewrittenPrompts.join(' ')).toContain('chunk 9');
    expect(r.ok).toBe(false);
  });

  it('keeps a stale declarer failing the gate when nothing else discloses it', () => {
    // Nothing clears the prompt-record dir, and it hangs off the plan path:
    // a re-capture at the same path leaves the old chunking's `chunk-9.txt`
    // beside the new plan. A record delivered verbatim from it is no
    // rewritten launch, so the declaration is the ONLY thing that names it.
    // It read THIS diff — it names this diff file and ran after this plan was
    // written — and chunk 2 is credited on a presumption that does not show
    // its agent reached the line. Dropped with the phantom chunk, this run
    // was `ok: true` and an Approve.
    //
    // 日本語
    // プロンプト記録のディレクトリは誰も掃除せず、計画パスにぶら下がっている: 同じパスで
    // 取り直すと、古いチャンク分けの `chunk-9.txt` が新しい計画の横に残る。そこから一字一句
    // 届けられた記録は書き換えられた起動ではないので、それを名指しするのは宣言*だけ*になる。
    // この記録は*この*差分を読んだ — この差分ファイルを名指しし、この計画が書かれた後に
    // 実行された — そしてチャンク 2 は、そのエージェントがその行に到達したことを示さない
    // 推定によって認定されている。幻のチャンクと一緒に捨てていたら、この実行は `ok: true` で
    // Approve になっていた。
    const stale =
      'You are reviewing chunk 9 of 12.\n' +
      `read_file(file_path="${chunkBrief(9)}")\n` +
      `read_file(file_path="${DIFF}", offset=800, limit=100)`;
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });
    transcript('stale9', stale, {
      calls: 1,
      range: [800, 100],
      text: 'Uncoverable: chunk 9 — line exceeds the read limit',
    });
    const p = plan();
    built(p, 9, stale);

    const r = coverageFromTranscripts(p, ENV);
    expect(r.uncoverableChunks).toEqual([]);
    expect(r.rewrittenPrompts).toEqual([]);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.unplannedDeclarations).toEqual([9]);
    expect(r.ok).toBe(false);
  });

  it('stands an unplanned declaration down under the same guard as a planned one', () => {
    // The split is one test under ONE guard, so the two lists together are
    // exactly the set main computed and `ok` is what it was. A second record
    // for the same id — launched verbatim, returned, read the diff, declared
    // nothing — stands the declaration down for a planned chunk, and must for
    // this one too: without it this run failed a gate main passed.
    //
    // 日本語
    // 分割は*1 つの*ガードのもとでの 1 回の判定なので、2 つのリストを合わせるとちょうど main が
    // 計算した集合になり、`ok` も以前と同じになる。同じ ID に対する 2 つ目の記録 — 一字一句
    // 起動され、返答し、差分を読み、何も宣言しなかった — は、計画済みチャンクの宣言を
    // 取り下げさせる。この場合もそうでなければならない: それが無いと、この実行は main が
    // 通したゲートで失敗していた。
    // 【補足】ここでの「main」は、この分割を導入する前のメインブランチの実装を指す。
    const stale =
      'You are reviewing chunk 9 of 12.\n' +
      `read_file(file_path="${chunkBrief(9)}")\n` +
      `read_file(file_path="${DIFF}", offset=800, limit=100)`;
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });
    transcript('stale9', stale, {
      calls: 1,
      range: [800, 100],
      text: 'Uncoverable: chunk 9 — line exceeds the read limit',
    });
    transcript('again9', stale, { calls: 1, range: [800, 100] });
    const p = plan();
    built(p, 9, stale);

    const r = coverageFromTranscripts(p, ENV);
    expect(r.unplannedDeclarations).toEqual([]);
    expect(r.uncoverableChunks).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('says so on stderr inside the declared-uncoverable failure, and refuses', () => {
    // Not a ninth kind of failure: the skill rules eight, and this is the
    // eighth — an agent declared a line no read can reach — named as an agent
    // because the plan has no such chunk to list.
    // 9 番目の失敗の種類ではない: スキルが裁定するのは 8 種類で、これは 8 番目 —
    // エージェントがどの読み取りでも届かない行を宣言した — であり、計画にそのチャンクが
    // 無いので、チャンクではなくエージェントとして名指しされる。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });
    staleDeclarer();

    const { lines, exitCode } = stderrOfCheckCoverage(plan());
    const line = lines.find((l) => l.includes('declared a line uncoverable'));
    expect(line).toMatch(
      /^ERROR: agents launched for 1 chunk\(s\) this plan does not carry declared a line uncoverable — 9\. A diff with a line no read can reach/,
    );
    expect(line).toContain('the verdict may not approve on its strength');
    expect(line).toContain('Report them to the user as an unreviewed gap.');
    // The plan has no chunk 9, so none is listed as a chunk.
    // 計画にチャンク 9 は無いので、チャンクとしては何も列挙されない。
    expect(lines.some((l) => l.includes('chunk(s) were declared'))).toBe(false);
    expect(exitCode).toBe(3);
  });

  it('lists them by chunk id, once each, beside the planned ones', () => {
    // Ids, like the list beside it — main's was a set, so two declarers of
    // one id were one entry there and are one entry here.
    // 隣のリストと同じく ID で — main では集合だったので、同じ ID の宣言者 2 体はそこで
    // 1 エントリであり、ここでも 1 エントリになる。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), {
      calls: 2,
      text: 'Uncoverable: chunk 2 — line exceeds the read limit',
    });
    staleDeclarer();
    const declares = (id: string, n: number): void =>
      transcript(
        id,
        `You are reviewing chunk ${n} of 12.\n` +
          `read_file(file_path="${DIFF}", offset=${n * 90}, limit=90)`,
        {
          calls: 1,
          range: [n * 90, 90],
          text: `Uncoverable: chunk ${n} — line exceeds the read limit`,
        },
      );
    declares('stale9again', 9);
    declares('stale10', 10);

    const p = plan();
    expect(coverageFromTranscripts(p, ENV).unplannedDeclarations).toEqual([
      9, 10,
    ]);
    const { lines } = stderrOfCheckCoverage(p);
    const line = lines.find((l) => l.includes('declared a line uncoverable'));
    expect(line).toMatch(
      /^ERROR: 1 chunk\(s\) were declared uncoverable — 2; agents launched for 2 chunk\(s\) this plan does not carry declared a line uncoverable — 9, 10\. /,
    );
  });

  // 【補足】計画内チャンクの uncoverable 宣言のエラー文言が変わっていないこと（回帰防止）。
  it('keeps the planned wording of that failure exactly as it was', () => {
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), {
      calls: 2,
      text: 'Uncoverable: chunk 2 — line exceeds the read limit',
    });

    const { lines } = stderrOfCheckCoverage(plan());
    expect(lines).toContain(
      'ERROR: 1 chunk(s) were declared uncoverable — 2. A diff with a ' +
        'line no read can reach was not reviewed; the verdict may not approve on ' +
        'its strength. Report them to the user as an unreviewed gap.',
    );
  });

  it('still admits the declaration of a chunk the plan does carry', () => {
    // The control: the membership test must not cost an honest declarer.
    // 対照実験: 計画への所属判定が、正直な宣言者に不利益を与えてはならない。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), {
      calls: 2,
      text: 'Uncoverable: chunk 2 — line exceeds the read limit',
    });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.coveredChunks).toEqual([1]);
    expect(r.uncoverableChunks).toEqual([2]);
    expect(r.missingChunks).toEqual([]);
  });

  it('prints 2/2, not 2/3, over a two-chunk plan with a stale declarer', () => {
    // Summed from the three outcome lists, the stale declarer above made this
    // line read `2/3 chunk(s) reviewed` over a two-chunk plan.
    // 3 つの結果リストの合計で分母を出していたため、上の古い宣言者のせいで、2 チャンクの
    // 計画に対してこの行が `2/3 chunk(s) reviewed` と表示されていた。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });
    staleDeclarer();

    const { lines } = stderrOfCheckCoverage(plan());
    expect(lines.find((l) => l.startsWith('Coverage:'))).toMatch(
      /^Coverage: 2\/2 chunk\(s\) reviewed\./,
    );
  });

  // 【補足】uncoverable のチャンクは分母（計画のチャンク数）には入るが、分子（レビュー済み）には入らない。
  it('counts an uncoverable chunk in the denominator, not in the numerator', () => {
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), {
      calls: 2,
      text: 'Uncoverable: chunk 2 — line exceeds the read limit',
    });

    const { lines } = stderrOfCheckCoverage(plan());
    expect(lines.find((l) => l.startsWith('Coverage:'))).toMatch(
      /^Coverage: 1\/2 chunk\(s\) reviewed\./,
    );
  });

  it('leaves any other fault of the coverage walk to surface as itself', () => {
    // The control for the arm below: only a partition failure is reported in
    // those words. Widened to any error, an unusable plan read as a defect
    // in the coverage check.
    // 下のテストの対照: その文言で報告されるのは分割の失敗だけである。あらゆるエラーに
    // 広げると、使えない計画が網羅検査の欠陥として読まれてしまっていた。
    // 【補足】vi.spyOn で coverageFromTranscripts を差し替え、通常の Error を投げさせる。
    // handler はこれを握りつぶさず、そのまま外に投げることを確認する。
    const spy = vi
      .spyOn(coverageModule, 'coverageFromTranscripts')
      .mockImplementation(() => {
        throw new Error('coverage: plan.json has no chunks[]');
      });
    try {
      expect(() => stderrOfCheckCoverage(plan())).toThrow(/has no chunks\[\]/);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses in its own words when the outcomes contradict the plan', () => {
    // Unreachable from any input — the sets are built by one walk over one
    // plan — so the arm is driven directly. What is pinned is the message:
    // neither the environment's nor an unusable plan's.
    // どの入力からも到達できない — 集合は 1 つの計画を 1 回走査して作られる — ので、
    // この分岐は直接駆動する。固定するのはメッセージ: 環境の問題のものでも、使えない計画の
    // ものでもないこと。
    // 【補足】ChunkPartitionError を投げさせ、handler が「coverage check の欠陥」と述べて
    // 終了コード 3 にすることを確認する。
    const spy = vi
      .spyOn(coverageModule, 'coverageFromTranscripts')
      .mockImplementation(() => {
        throw new ChunkPartitionError('chunk 2 is both covered and missing');
      });
    try {
      const { lines, exitCode } = stderrOfCheckCoverage(plan());
      expect(exitCode).toBe(3);
      expect(lines.join('\n')).toContain('chunk 2 is both covered and missing');
      expect(lines.join('\n')).toContain('defect in the coverage check');
      expect(lines.join('\n')).not.toContain('environment problem');
    } finally {
      spy.mockRestore();
    }
  });
});

// 【補足】assertChunkPartition(計画のチャンク ID 一覧, 結果) の単体テスト。結果の 3 リスト
// （covered / missing / uncoverable）が計画チャンクの「分割」になっていなければ
// ChunkPartitionError を投げる: 結果の無いチャンク、計画に無いチャンク、2 つの結果を持つ
// チャンク、同じリストに 2 回出るチャンク、をそれぞれ検出する。
describe('assertChunkPartition', () => {
  const outcomes = (
    covered: number[],
    missing: number[] = [],
    uncoverable: number[] = [],
  ) => ({ covered, missing, uncoverable });

  /**
   * The refusal, as the class its callers switch on: every branch must throw
   * `ChunkPartitionError`, or that branch reaches them as an unusable plan.
   *
   * 日本語
   * 拒否を、呼び出し側が分岐に使うクラスとして取り出す: どの分岐も `ChunkPartitionError` を
   * 投げなければならない。さもないと、その分岐は呼び出し側に「使えない計画」として届く。
   * 【補足】run() が投げた例外のメッセージを返す。何も投げなければテスト自体を失敗させる。
   */
  const refusal = (run: () => void): string => {
    try {
      run();
    } catch (err) {
      expect(err).toBeInstanceOf(ChunkPartitionError);
      return (err as Error).message;
    }
    throw new Error('expected a refusal, and nothing was thrown');
  };

  it('accepts every planned chunk having exactly one outcome', () => {
    expect(() =>
      assertChunkPartition([1, 2, 3], outcomes([1], [2], [3])),
    ).not.toThrow();
    expect(() => assertChunkPartition([1, 2], outcomes([2, 1]))).not.toThrow();
  });

  it('refuses a planned chunk with no outcome', () => {
    expect(refusal(() => assertChunkPartition([1, 2], outcomes([1])))).toMatch(
      /chunk 2 has no outcome/,
    );
  });

  it('refuses an outcome for a chunk the plan does not carry', () => {
    expect(
      refusal(() => assertChunkPartition([1, 2], outcomes([1, 2], [], [9]))),
    ).toMatch(/chunk 9 is uncoverable but the plan does not carry it/);
  });

  it('refuses a chunk with two outcomes', () => {
    expect(
      refusal(() => assertChunkPartition([1, 2], outcomes([1, 2], [2]))),
    ).toMatch(/chunk 2 is both covered and missing/);
  });

  it('refuses a chunk listed twice under one outcome', () => {
    // A duplicate inside one list is what the old summed denominator counted
    // twice without any two lists disagreeing.
    // 1 つのリスト内の重複は、どの 2 リストも食い違わないまま、古い合計方式の分母が
    // 2 回数えていたものである。
    expect(
      refusal(() => assertChunkPartition([1, 2], outcomes([1, 1, 2]))),
    ).toMatch(/chunk 1 is listed twice as covered/);
  });
});

describe('an agent that paged its chunk still read it', () => {
  it('merges paged reads before asking whether a chunk was covered', () => {
    // The prompt tells an agent to page when a read comes back `isTruncated` — and
    // an oversized chunk gives it no choice. Two reads of 1-100 and 101-200 are one
    // walk of 1-200; requiring a single range to contain the chunk would have
    // contradicted the instruction the same review had just given.
    //
    // 日本語
    // プロンプトは、読み取りが `isTruncated` で返ってきたらページ分割せよとエージェントに
    // 指示する — そして巨大なチャンクには選択の余地が無い。1-100 と 101-200 の 2 回の読み取りは
    // 1-200 の 1 回の通読である。1 つの範囲がチャンクを含むことを要求すれば、同じレビューが
    // 直前に出した指示と矛盾していた。
    // 【補足】coverage.ts は読み取り範囲をマージ（merge）してからチャンクを含むか判定する。
    const p = plan3a();
    const brief = briefPath(p, '2');
    writeFileSync(brief, 'brief');
    const launch =
      `Security review.\n` + `read_file(file_path="${brief}")\n` + DIFF;
    writeFileSync(join(promptRecordDir(p), '2.txt'), launch);
    // No offsets in the prompt: this agent is credited only by what it READ.
    // プロンプトにオフセットは無い: このエージェントは実際に*読んだ*ものだけで認定される。
    // 【補足】call(id, args) は read_file の functionCall と成功した functionResponse の
    // 2 行を返す小さなヘルパー。
    const base = {
      agentId: 'pg',
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    const call = (id: string, args: Record<string, unknown>) => [
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ functionCall: { id, name: 'read_file', args } }],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id,
                name: 'read_file',
                response: { output: 'bytes' },
              },
            },
          ],
        },
      }),
    ];
    writeFileSync(
      join(dir, 'subagents', 'S1', 'agent-pg.jsonl'),
      [
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', parts: [{ text: launch }] },
        }),
        ...call('c0', { file_path: brief }),
        // chunk 1 is lines 1-100 — read in two pages, neither of which contains it.
        // チャンク 1 は 1-100 行 — 2 ページに分けて読み、どちらのページも単独ではそれを含まない。
        ...call('c1', { file_path: DIFF, offset: 0, limit: 50 }),
        ...call('c2', { file_path: DIFF, offset: 50, limit: 50 }),
        // and chunk 2 (101-200) whole, so the run is complete.
        // そしてチャンク 2（101-200）は丸ごと読み、実行として完結させる。
        ...call('c3', { file_path: DIFF, offset: 100, limit: 100 }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'Reviewed.' }] },
        }),
      ].join('\n') + '\n',
    );

    const r = coverageFromTranscripts(p, ENV);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.missingChunks).toEqual([]);
  });
});

/** The old rendered shape, for the regex assertions: structural gaps, joined. （正規表現での検証用に、構造化されたギャップを以前の表示形式「subject — reason」で連結したもの。） */
const gapText = (r: {
  gaps: Array<{ subject: string; reason: string }>;
}): string => r.gaps.map((g) => `${g.subject} — ${g.reason}`).join(' ');

// 【補足】verificationGaps(plan, { postsFindings }, env) を検証する。Step 4（指摘の検証 verify）と
// Step 5（リバース監査 reverse-audit）が「CLI の作ったプロンプトで起動され、ブリーフ（と指摘
// 一覧ファイル）を開いたか」を判定し、欠けていれば gaps（本文向けの説明）と remediation
// （stderr 向けの修復コマンド）を返す。指摘ダイジェストの世代管理・制限時間による FIX の免除・
// 同じ失敗の 2 ステップを 1 文にまとめる処理なども扱う。
describe('verificationGaps — Step 4 and Step 5 ran, and read their briefs', () => {
  // A Step 4/5 agent as a real run leaves it: the CLI's record of the prompt it
  // built (`agent-prompt --role <role>`), the brief that prompt points at, and the
  // harness's transcript of an agent launched with it. The opts model each way
  // delivery fails: `launch: false` — built, never handed to an agent;
  // `opensBrief: false` — launched with the built prompt, never opened the brief;
  // `rewritten: true` — an agent ran and opened the brief, but the orchestrator
  // wrote the launch itself (the real 3A run this precision exists for). To model a
  // step skipped wholesale, do not set the key up at all. `findings: true` bakes
  // the #8597 pointer into the recorded prompt — the block points at a
  // digest-named list file — and `opensFindings: false` models the agent that
  // opened its brief but skipped the one instructed findings read.
  //
  // 日本語
  // 実際の実行が残す形の Step 4/5 エージェント: CLI が組み立てたプロンプトの記録
  // （`agent-prompt --role <role>`）、そのプロンプトが指すブリーフ、そしてそれで起動された
  // エージェントのハーネスのトランスクリプト。opts は配達の失敗の仕方を 1 つずつ表す:
  // `launch: false` — 作られたがエージェントに渡されなかった。`opensBrief: false` — 作られた
  // プロンプトで起動されたがブリーフを開かなかった。`rewritten: true` — エージェントは実行され
  // ブリーフも開いたが、起動文はオーケストレーターが自分で書いた（この精度が必要になった
  // 実際の 3A の実行）。ステップを丸ごと飛ばした状態を表すには、そのキーを一切用意しない。
  // `findings: true` は #8597 のポインタを記録プロンプトに焼き込む — ブロックが
  // ダイジェスト名の指摘一覧ファイルを指す — そして `opensFindings: false` は、ブリーフは
  // 開いたが指示された指摘一覧の読み取りを飛ばしたエージェントを表す。
  // 【補足】Step 4 = 指摘の検証（verify）、Step 5 = リバース監査（reverse-audit: 見落としの逆方向
  // 監査）。`mentionsFindings: true` は指摘ファイルを読まずに検索で名指しだけする形を作る。
  function step45(
    planPath: string,
    key: string,
    opts: {
      launch?: boolean;
      opensBrief?: boolean;
      rewritten?: boolean;
      findings?: boolean;
      opensFindings?: boolean;
      mentionsFindings?: boolean;
    } = {},
  ): void {
    const d = promptRecordDir(planPath);
    mkdirSync(d, { recursive: true });
    const brief = briefPath(planPath, key);
    writeFileSync(brief, `The ${key} brief.`);
    const findings = findingsFilePath(planPath, key);
    if (opts.findings) {
      writeFileSync(findings, '- **[Critical]** x.ts:1 — y');
    }
    const prompt =
      `You are review agent \`${key}\`.\n` +
      (opts.findings ? `read_file(file_path="${findings}")\n` : '') +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${DIFF}")`;
    writeFileSync(join(d, `${encodeURIComponent(key)}.txt`), prompt);
    if (opts.launch === false) return;
    const id = `v-${key.replace(/[^a-z0-9]/gi, '_')}`;
    if (opts.rewritten) {
      // Kept the brief pointer, threw the rest away and wrote its own preamble —
      // verbatim word-for-word from a real run's transcript.
      // ブリーフへのポインタだけ残して残りを捨て、独自の前置きを書いたもの — 実際の実行の
      // トランスクリプトから一字一句そのまま。
      transcript(
        id,
        `You are performing a reverse audit of PR #1, which hardens things. ` +
          `**Your brief is a file. Read it first.**\n` +
          `read_file(file_path="${brief}")`,
        { calls: 2, opens: [brief] },
      );
      return;
    }
    const opens = opts.opensBrief === false ? [] : [brief];
    if (opts.findings && opts.opensFindings !== false) opens.push(findings);
    const mentions =
      opts.findings && opts.mentionsFindings ? [findings] : undefined;
    transcript(id, prompt, { calls: 2, opens, mentions });
  }

  // 【補足】指摘を投稿しない（postsFindings: false）レビューでは verify は不要で、
  // リバース監査だけ揃えば ok=true になる。
  it('passes when the reverse audit ran on a review with nothing to verify', () => {
    const p = plan();
    step45(p, 'reverse-audit');
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.ok).toBe(true);
    expect(r.gaps).toEqual([]);
  });

  it('a wall that can no longer admit the rebuild waives the FIXes and keeps the gaps — marker or no marker', () => {
    // Nothing built for Step 4 or Step 5, findings to post, and a 3600s
    // wall captured 3000s ago (600s left, under the 1200s compose floor):
    // the rebuild and the verifier build would both exit 4 at the gates, so
    // neither FIX is owed — but both disclosures are, and the findings stay
    // unverified. Same with a round-cap marker beside the closed wall: the
    // marker never waives the not-built gap (its own disclosure claims the
    // rounds ran), only the wall waives the FIX.
    //
    // 日本語
    // Step 4 も Step 5 も何も作られておらず、投稿する指摘があり、3600 秒の制限時間（wall）が
    // 3000 秒前に取得された（残り 600 秒で、compose の下限 1200 秒を下回る）: 作り直しも
    // 検証役のビルドもゲートで終了コード 4 になるので、どちらの FIX も求められない — しかし
    // 両方の開示は必要で、指摘は未検証のまま。閉じた wall の横にラウンド上限のマーカーが
    // あっても同じ: マーカーは「作られていない」ギャップを免除しない（マーカー自身の開示は
    // ラウンドが実行されたと主張するので）。FIX を免除するのは wall だけである。
    // 【補足】計画の mtime を「取得時刻」として残り時間を計算するので、utimesSync で mtime を
    // 動かして残り 600 秒・2000 秒・数時間の 3 状態を作り分けている。
    const p = plan();
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(
      p,
      JSON.stringify({
        ...parsed,
        deadlineSeconds: 3600,
        deadlineSource: 'default',
      }),
    );
    const captured = new Date(Date.now() - 3000 * 1000);
    utimesSync(p, captured, captured);
    const closed = verificationGaps(p, { postsFindings: true }, ENV);
    expect(closed.ok).toBe(false);
    expect(closed.unverifiedFindings).toBe(true);
    expect(closed.gaps.map((g) => g.subject)).toEqual([
      'verification and reverse audit',
    ]);
    expect(closed.remediation).toEqual([]);
    // Withheld, and said so — with the gate's arithmetic, never silently.
    // 差し控え、そしてそう述べる — ゲートの計算を添えて。決して黙ってはしない。
    expect(closed.waived.map((w) => w.split(':')[0])).toEqual([
      'reverse audit',
      'verification',
    ]);
    // In minutes, like every other line on that channel.
    // そのチャネルの他のすべての行と同じく、分単位で。
    expect(closed.waived[0]).toMatch(
      /withheld — the plan's wall can no longer admit that build \((?:10|9\.9) minutes of the wall left, under the 20-minute reserve plus at least the 30-minute round estimate/,
    );
    expect(closed.waived[1]).toMatch(
      /withheld — the plan's wall is at or under the compose floor \((?:10|9\.9) minutes of the wall left, floor 20 minutes\)/,
    );

    writeRoundCapStop(p, 3, 4);
    expect(readBudgetStop(p)?.cause).toBe('round-cap');
    const capped = verificationGaps(p, { postsFindings: true }, ENV);
    expect(capped.gaps.map((g) => g.subject)).toEqual([
      'verification and reverse audit',
    ]);
    expect(capped.remediation).toEqual([]);

    // The two gates are asked separately: with 2,000s left the rebuild is
    // refused (2,000 < 1,200 + 1,800) while a verify build still fits
    // (2,000 > 1,200), so only the verification FIX is owed.
    // 2 つのゲートは別々に問われる: 残り 2,000 秒では作り直しは拒否される
    // （2,000 < 1,200 + 1,800）が、検証ビルドはまだ収まる（2,000 > 1,200）ので、求められるのは
    // 検証の FIX だけ。
    const mid = new Date(Date.now() - 1600 * 1000);
    utimesSync(p, mid, mid);
    const midway = verificationGaps(p, { postsFindings: true }, ENV);
    expect(midway.remediation.map((r) => r.split(':')[0])).toEqual([
      'verification',
    ]);
    expect(midway.waived.map((w) => w.split(':')[0])).toEqual([
      'reverse audit',
    ]);

    // The same run with hours of wall left owes both FIXes.
    // 制限時間が何時間も残っている同じ実行では、両方の FIX が求められる。
    const open = new Date(Date.now() - 60 * 1000);
    utimesSync(p, open, open);
    writeFileSync(
      p,
      JSON.stringify({
        ...parsed,
        deadlineSeconds: 28_800,
        deadlineSource: 'default',
      }),
    );
    utimesSync(p, open, open);
    const owed = verificationGaps(p, { postsFindings: true }, ENV);
    expect(owed.remediation.map((r) => r.split(':')[0])).toEqual([
      'reverse audit',
      'verification',
    ]);
    expect(owed.waived).toEqual([]);

    // Back at 600s left: a relaunch FIX is not a build the gates rule on,
    // so a closed wall never waives it — a verifier that ran but never
    // opened its findings list, and an auditor that ran but never opened
    // its brief, are each told to relaunch the printed prompt.
    // 残り 600 秒に戻す: 再起動の FIX はゲートが裁定するビルドではないので、閉じた wall が
    // それを免除することはない — 実行されたが指摘一覧を開かなかった検証役も、実行されたが
    // ブリーフを開かなかった監査役も、それぞれ印字されたプロンプトで再起動するよう言われる。
    writeFileSync(
      p,
      JSON.stringify({
        ...parsed,
        deadlineSeconds: 3600,
        deadlineSource: 'default',
      }),
    );
    utimesSync(p, captured, captured);
    step45(p, 'verify', { findings: true, opensFindings: false });
    step45(p, 'reverse-audit', { opensBrief: false });
    const relaunch = verificationGaps(p, { postsFindings: true }, ENV);
    expect(relaunch.remediation.map((r) => r.split(':')[0])).toEqual([
      'reverse audit',
      'verification',
    ]);
    expect(relaunch.remediation[0]).toContain('relaunch');
    expect(relaunch.remediation[1]).toContain('relaunch');
    expect(relaunch.waived).toEqual([]);
  });

  it('does not let an OLDER findings digest vouch for the current one', () => {
    // `verify--<digest>` keys accumulate: a run that finds new Criticals
    // writes a new digest's records beside the old. Taking the best delivery
    // across all of them let a verifier that succeeded against an EARLIER
    // list satisfy the floor for a list it never opened — and widening the
    // record set to prior sessions is what made that reachable.
    //
    // 日本語
    // `verify--<digest>` のキーは蓄積する: 新しい Critical を見つけた実行は、古いものの横に
    // 新しいダイジェストの記録を書く。それらすべての中から最良の配達を採ると、*以前の*一覧に
    // 対して成功した検証役が、自分が一度も開いていない一覧の下限を満たしてしまう — そして
    // 記録集合を以前のセッションまで広げたことが、それを到達可能にした。
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify--old11111111', { findings: true });
    // The current digest: built and launched, but its findings list unread.
    // 現在のダイジェスト: 作られ起動されたが、指摘一覧は未読。
    step45(p, 'verify--new22222222', {
      findings: true,
      opensFindings: false,
    });
    // Date the two lists apart — the round builder writes a digest's records
    // in one pass, so a previous list is a round older.
    // 2 つの一覧の日付を離す — ラウンドビルダーは 1 つのダイジェストの記録を一度に書くので、
    // 前の一覧は 1 ラウンド古い。
    const old = new Date(Date.now() - 600_000);
    utimesSync(findingsFilePath(p, 'verify--old11111111'), old, old);

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(r.unverifiedFindings).toBe(true);
  });

  it('drops a POINTERLESS stale verify key once a dated digest exists', () => {
    // The write-failure fallback inlines the list, so its key has no
    // findings file — no date, and no findings-read floor either, which
    // means it CAN reach ok. Kept beside a dated digest, a stale pointerless
    // verifier vouches for a list no verifier opened.
    // 書き込み失敗時のフォールバックは一覧をインライン化するので、そのキーには指摘ファイルが
    // 無い — 日付も無く、指摘読み取りの下限も無い。つまり ok に到達*できる*。日付のある
    // ダイジェストの横に残しておくと、古いポインタ無しの検証役が、どの検証役も開いていない
    // 一覧を保証してしまう。
    const p = plan();
    step45(p, 'reverse-audit');
    // The pointerless stale verifier: compliant in every respect, no
    // findings file on disk (prompt carries no pointer).
    // ポインタ無しの古い検証役: あらゆる点で準拠しているが、ディスク上に指摘ファイルが無い
    // （プロンプトにポインタが無い）。
    const d = promptRecordDir(p);
    const key = 'verify--stale9999';
    const brief = briefPath(p, key);
    writeFileSync(brief, `The ${key} brief.`);
    const prompt =
      `You are review agent \`${key}\`.\n` +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${DIFF}")`;
    writeFileSync(join(d, `${encodeURIComponent(key)}.txt`), prompt);
    // A stale generation's record is a round old in production; the record
    // file now DATES a pointerless key (so a current inlined-fallback
    // generation survives the window), and an undated fixture would sit
    // inside the current window by accident of being written just now.
    // 古い世代の記録は本番では 1 ラウンド古い。記録ファイルは今やポインタ無しのキーの*日付*に
    // なる（だから現在のインライン化フォールバック世代は時間窓に残る）。日付を戻さない
    // フィクスチャは、たった今書かれたという偶然で現在の時間窓に入ってしまう。
    const staleAt = new Date(Date.now() - 600_000);
    utimesSync(join(d, `${encodeURIComponent(key)}.txt`), staleAt, staleAt);
    transcript('vstale', prompt, { calls: 2, opens: [brief] });
    // The CURRENT digest: dated (findings file on disk), launched, its list
    // unread — the floor must come back owed.
    // *現在の*ダイジェスト: 日付あり（ディスク上に指摘ファイルがある）、起動済み、一覧は未読 —
    // 下限は未達として返らなければならない。
    step45(p, 'verify--new22222222', { findings: true, opensFindings: false });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.unverifiedFindings).toBe(true);
  });

  it('accepts a compliant CURRENT-digest verifier beside an older one', () => {
    // The acceptance direction of the digest narrowing: a keep-only-newest
    // or refuse-multi-generation mutant must go red somewhere.
    // ダイジェスト絞り込みの受理側: 「最新だけ残す」や「複数世代を拒否する」といった
    // 変異（mutant）実装は、どこかで赤にならなければならない。
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify--old11111111', { findings: true });
    const old = new Date(Date.now() - 600_000);
    utimesSync(findingsFilePath(p, 'verify--old11111111'), old, old);
    step45(p, 'verify--new22222222', { findings: true });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(true);
    expect(r.unverifiedFindings).toBe(false);
  });

  it('an undatable CURRENT digest cannot be vouched for by the previous round', () => {
    // The mirror of the stale-pointerless drop: when the CURRENT digest's
    // findings writes fail (the documented inline fallback), its keys have
    // no findings file. Dropped, the window kept the PREVIOUS round's dated
    // cluster and the floor passed `ok` on an earlier list's verifier —
    // certifying a verification that never happened. The prompt record now
    // dates every built key, so the current generation stays in the window.
    //
    // 日本語
    // 古いポインタ無しの除外の鏡像: *現在の*ダイジェストの指摘書き込みが失敗すると（文書化
    // されたインラインのフォールバック）、そのキーには指摘ファイルが無い。それを捨てると、
    // 時間窓には*前の*ラウンドの日付付きクラスタが残り、下限は以前の一覧の検証役で `ok` を
    // 通してしまった — 一度も行われていない検証を認定したのである。今はプロンプト記録が
    // 作られたすべてのキーに日付を与えるので、現在の世代は時間窓に残る。
    const p = plan();
    step45(p, 'reverse-audit');
    // Round 1: digest A, dated, fully compliant — and a round old.
    // ラウンド 1: ダイジェスト A、日付あり、完全に準拠 — そして 1 ラウンド古い。
    step45(p, 'verify--oldA1111111', { findings: true });
    const old = new Date(Date.now() - 600_000);
    utimesSync(findingsFilePath(p, 'verify--oldA1111111'), old, old);
    utimesSync(
      join(
        promptRecordDir(p),
        `${encodeURIComponent('verify--oldA1111111')}.txt`,
      ),
      old,
      old,
    );
    // Round 2: digest B, findings write failed (no file, no pointer), its
    // verify shard never launched — the failure the floor exists to catch.
    // ラウンド 2: ダイジェスト B、指摘の書き込みに失敗（ファイルもポインタも無い）、その
    // verify シャードは一度も起動されていない — 下限がまさに捕まえるための失敗。
    step45(p, 'verify--newB2222222', { launch: false });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.unverifiedFindings).toBe(true);
  });

  it('the reverse-audit floor is narrowed to the current digest too', () => {
    // Reverse keys accumulate per round/digest exactly like verify keys;
    // ranging over all of them let a round-1 auditor's delivered receipt
    // satisfy the floor after the findings list changed and the current
    // round's audit was never delivered.
    // リバース監査のキーも verify のキーとまったく同じくラウンド/ダイジェストごとに蓄積する。
    // それら全部を範囲にすると、指摘一覧が変わって現在のラウンドの監査が届いていないのに、
    // ラウンド 1 の監査役の配達レシートが下限を満たしてしまった。
    const p = plan();
    // Round 1: compliant, delivered — and a round old.
    // ラウンド 1: 準拠、配達済み — そして 1 ラウンド古い。
    step45(p, 'reverse-audit--chunk-1--round-1--aaa1');
    const old = new Date(Date.now() - 600_000);
    utimesSync(
      join(
        promptRecordDir(p),
        `${encodeURIComponent('reverse-audit--chunk-1--round-1--aaa1')}.txt`,
      ),
      old,
      old,
    );
    // Round 3: built, never launched.
    // ラウンド 3: 作られたが、起動されていない。
    step45(p, 'reverse-audit--chunk-1--round-3--ccc3', { launch: false });

    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.remediation.some((m) => m.startsWith('reverse audit:'))).toBe(
      true,
    );
  });

  // 【補足】正常系: 指摘ありのレビューで verify と reverse-audit の両方が揃えば ok=true。
  it('passes when both verify and reverse audit ran on a review with findings', () => {
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify');
    expect(verificationGaps(p, { postsFindings: true }, ENV).ok).toBe(true);
  });

  it('a verifier launched without its findings prefix no longer clears the gate', () => {
    // The record now IS the printed prompt — findings section included,
    // digest-keyed. The old findings-free record was a receipt a partial
    // delivery could satisfy: launch the agent with only the recorded tail,
    // let it open the brief, and verification read as ok while no verifier
    // ever saw a finding.
    //
    // 日本語
    // 記録は今や印字されたプロンプト*そのもの* — 指摘セクションを含み、ダイジェストをキーにする。
    // 以前の指摘抜きの記録は、部分的な配達でも満たせるレシートだった: 記録された末尾だけで
    // エージェントを起動し、ブリーフを開かせれば、どの検証役も指摘を 1 件も見ていないのに
    // 検証は ok と読まれた。
    const p = plan();
    step45(p, 'reverse-audit'); // Step 5 compliant; verification is the subject （Step 5 は準拠。主題は検証の方）
    const d = promptRecordDir(p);
    const brief = briefPath(p, 'verify--abc123def456');
    writeFileSync(brief, 'The verify brief.');
    const tail =
      'You are review agent `verify`.\n' +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${DIFF}")`;
    const full = `## The findings you are ruling on\n\n- x.ts:1 — y\n\n${tail}`;
    writeFileSync(join(d, 'verify--abc123def456.txt'), full);
    // The attack: the agent gets ONLY the tail, and dutifully opens the brief.
    // 攻撃: エージェントには末尾*だけ*が渡され、律儀にブリーフを開く。
    transcript('v-tail', tail, { calls: 2, opens: [brief] });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(gapText(r)).toMatch(/verification — /);

    // The compliant launch — the full printed prompt — clears it.
    // 準拠した起動 — 印字されたプロンプト全体 — なら下限をクリアする。
    transcript('v-full', full, { calls: 2, opens: [brief] });
    expect(verificationGaps(p, { postsFindings: true }, ENV).ok).toBe(true);
  });

  it('quotes a plan path with an apostrophe so the pasted repair survives it', () => {
    // A macOS workspace like ~/Documents/John's Projects is ordinary. A bare
    // '…' wrap closed the quote at the apostrophe; the shared shell-quoting
    // emits the '\'' dance, so the copy-pasted FIX parses whole.
    // ~/Documents/John's Projects のような macOS のワークスペースはありふれている。素朴な
    // '…' 囲みはアポストロフィの位置でクォートを閉じてしまう。共通のシェルクォート処理は
    // '\'' という手順を出力するので、コピー＆ペーストした FIX が丸ごと正しく解釈される。
    const sub = join(dir, "john's-project");
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(sub, 'subagents', 'S1'), { recursive: true });
    const p = join(sub, 'plan.json');
    writeFileSync(
      p,
      JSON.stringify({
        diffPathAbsolute: DIFF,
        srcDiffLines: 5000,
        diffLines: 5000,
        files: [{ path: 'a.ts', kind: 'source', removedLines: 0 }],
        chunks: [{ id: 1, startLine: 1, endLine: 100 }],
      }),
    );
    const old = new Date(2020, 0, 1);
    utimesSync(p, old, old);
    const env = { QWEN_CODE_PROJECT_DIR: sub, QWEN_CODE_SESSION_ID: 'S1' };

    const r = verificationGaps(p, { postsFindings: false }, env);
    expect(r.ok).toBe(false);
    const fix = r.remediation.join(' ');
    expect(fix).toContain(`--plan '${p.replace(/'/g, "'\\''")}'`);
    // And never the naive wrap that dies at the apostrophe.
    // そして、アポストロフィで壊れる素朴な囲みには決してならない。
    expect(fix).not.toContain(`--plan '${p}'`);
  });

  it('flags a review that never built the reverse-audit prompt', () => {
    const p = plan(); // no reverse-audit fixture: the step was skipped （reverse-audit のフィクスチャ無し: ステップが飛ばされた）
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.ok).toBe(false);
    const gap = gapText(r);
    expect(gap).toMatch(
      /reverse audit — no auditor was launched with a prompt this skill builds/,
    );
    // Not "no auditor ran": this shape is decided before the transcripts are
    // consulted (a hand-written launch leaves no brief to open), so the check
    // cannot see such an auditor — and it may not claim to. Say what a missing
    // record proves, and what it costs.
    // 「no auditor ran」ではない: この形はトランスクリプトを参照する前に決まる（手書きの起動は
    // 開くべきブリーフを残さない）ので、検査はそのような監査役を見ることができない — そして
    // 見たと主張してもいけない。記録の欠落が何を証明し、何を失わせるかを述べる。
    expect(gap).not.toMatch(/no auditor ran/);
    expect(gap).toContain('if at all');
  });

  it('names a rewritten launch as itself, not as an agent that never ran', () => {
    // The real 3A run this precision exists for: two auditors ran, made 16 and 23
    // tool calls, and opened their brief — the orchestrator had simply written the
    // launch itself. The old message said "no agent was launched with it that opened
    // its brief", which was false as written; the orchestrator read it, called it a
    // "transcript visibility issue", and reported an Approve over the capped verdict.
    //
    // 日本語
    // この精度が必要になった実際の 3A の実行: 2 体の監査役が実行され、16 回と 23 回のツール
    // 呼び出しをし、ブリーフを開いた — オーケストレーターが起動文を自分で書いただけだった。
    // 以前のメッセージは「no agent was launched with it that opened its brief」と言い、文字どおり
    // には誤りだった。オーケストレーターはそれを読んで「トランスクリプトの可視性の問題」と呼び、
    // 上限のかかった判定を無視して Approve を報告した。
    const p = plan();
    step45(p, 'reverse-audit', { rewritten: true });
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.ok).toBe(false);
    const gap = gapText(r);
    // It says what happened — the auditor ran AND opened its brief (that is how
    // this shape is even detected, and a text denying it publishes a false
    // mechanism) …
    // 何が起きたかを述べる — 監査役は実行され、*しかも*ブリーフを開いた（そもそもこの形は
    // それで検出されるのであり、それを否定する文面は誤った仕組みを公開することになる）…
    expect(gap).toMatch(/an auditor ran and opened its brief/);
    // … and what was actually wrong.
    // … そして実際に何が問題だったかを述べる。
    expect(gap).toMatch(/no agent was launched with the prompt the CLI built/);
    expect(gap).toMatch(/written by hand/);
    // And it must NOT claim the agent never ran or never read its brief.
    // そして、エージェントが実行されなかった・ブリーフを読まなかったと主張しては*ならない*。
    expect(gap).not.toMatch(/no auditor ran/);
    expect(gap).not.toMatch(/never opened its brief/);
    // The fix travels beside the gap, not inside it: the gap lands in the posted
    // body, whose reader cannot run `agent-prompt`, and the remediation goes to
    // stderr, whose reader can. #7012's public body was fourteen lines of the
    // second register posted to the first reader.
    // 修正方法はギャップの中ではなく横を運ばれる: ギャップは投稿本文に入り、その読み手は
    // `agent-prompt` を実行できない。修復は stderr に行き、その読み手は実行できる。#7012 の
    // 公開本文は、後者向けの文体の 14 行を前者の読み手に投稿したものだった。
    expect(gap).not.toMatch(/agent-prompt|--findings|--role/);
    const fix = r.remediation.join(' ');
    // The REAL plan path, not a `<plan>` placeholder — pasted literally into a
    // POSIX shell that parses as input redirection, and the repair round the
    // skill prescribes could never run.
    // `<plan>` プレースホルダーではなく*本物の*計画パス — POSIX シェルにそのまま貼ると入力
    // リダイレクトとして解釈され、スキルが指示する修復ラウンドは決して実行できなかった。
    expect(fix).toContain(
      `"\${QWEN_CODE_CLI:-qwen}" review agent-prompt ` +
        `--plan '${p}' --role reverse-audit --findings <file>`,
    );
    expect(fix).not.toContain('<plan>');
    // The repair command carries --round, and the ban names the alternative:
    // the dogfooded failure was the orchestrator hand-appending `(round N)` to
    // the identity line because the CLI gave it nowhere else to put it.
    // 修復コマンドは --round を含み、禁止事項は代替手段を名指しする: 実運用での失敗は、
    // CLI が他に置き場所を与えなかったため、オーケストレーターが識別行に `(round N)` を
    // 手で付け足したことだった。
    expect(fix).toMatch(/no hand-added round number/);
    // UNBRACKETED: `agent-prompt` refuses a round-less reverse-audit call, so
    // a paste-and-run repair that bracketed --round as optional handed the
    // orchestrator a first attempt the validation rejects.
    // 角括弧*なし*: `agent-prompt` は round 無しの reverse-audit 呼び出しを拒否するので、
    // --round を省略可能として角括弧で囲んだ「貼って実行」用の修復は、検証が拒否する
    // 最初の試行をオーケストレーターに渡すことになっていた。
    expect(fix).toContain('--round <k>');
    expect(fix).not.toContain('[--round <k>]');
  });

  // 【補足】上のテストの verify 版。修復コマンドの細部（shard 番号・--round の角括弧）が異なる。
  it('names a rewritten verifier launch as itself too', () => {
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify', { rewritten: true });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    const gap = gapText(r);
    expect(gap).toMatch(/a verifier ran and opened its brief/);
    expect(gap).toMatch(/no agent was launched with the prompt the CLI built/);
    expect(gap).not.toMatch(/no verifier ran/);
    expect(gap).not.toMatch(/agent-prompt|--findings|--role/);
    const fix = r.remediation.join(' ');
    expect(fix).toContain('--role verify');
    // The verify fix bans a hand-added SHARD number, and must not claim
    // --round bakes one in — --round bakes in a round number, and shards are
    // told apart by their findings digest, not by that flag.
    // verify の修正方法は手で付け足すシャード（shard）番号を禁じるが、--round がそれを焼き込むと
    // 主張してはならない — --round が焼き込むのはラウンド番号であり、シャードはそのフラグでは
    // なく指摘ダイジェストで区別される。
    expect(fix).toMatch(/no hand-added shard number,/);
    expect(fix).not.toContain('shard number (--round bakes it in)');
    // For verify the flag stays BRACKETED — only a repeat verification round
    // passes one, unlike reverse-audit where the CLI refuses without it.
    // verify ではフラグは角括弧*付き*のまま — それを渡すのは検証の繰り返しラウンドだけで、
    // それが無いと CLI が拒否する reverse-audit とは異なる。
    expect(fix).toContain('[--round <k>]');
  });

  // 【補足】以下 4 テストは step45 の各 opts で失敗の形を 1 つずつ作り、対応する gap 文言を確認する
  // （ブリーフ未読・未起動・3B のチャンク別監査役は数える・指摘ありなら verify 必須）。
  it('flags a reverse audit built but whose agent never opened its brief', () => {
    const p = plan();
    step45(p, 'reverse-audit', { opensBrief: false });
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.ok).toBe(false);
    expect(gapText(r)).toMatch(
      /reverse audit — it was launched with the built prompt but never opened its brief/,
    );
  });

  it('flags a reverse audit whose prompt was built but never launched', () => {
    const p = plan();
    step45(p, 'reverse-audit', { launch: false });
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.ok).toBe(false);
    expect(gapText(r)).toMatch(
      /reverse audit — its prompt was built, but no agent was launched with it/,
    );
  });

  it('counts a Step 3B per-chunk reverse auditor (reverse-audit--chunk-N)', () => {
    const p = plan();
    step45(p, 'reverse-audit--chunk-1');
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(gapText(r)).not.toMatch(/reverse audit/);
  });

  it('requires a verifier when the review posts findings', () => {
    const p = plan();
    step45(p, 'reverse-audit'); // isolate the verify gap （verify のギャップだけを切り出す）
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(gapText(r)).toMatch(/verification — the review posts findings/);
  });

  it('does not require a verifier when the review confirmed nothing', () => {
    const p = plan();
    step45(p, 'reverse-audit');
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(gapText(r)).not.toMatch(/verification/);
  });

  it('flags a verifier built but whose agent never opened its brief', () => {
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify', { opensBrief: false });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(gapText(r)).toMatch(
      /verification — it was launched with the built prompt but never opened its brief/,
    );
  });

  it('flags a verifier whose prompt was built but never launched', () => {
    // The other half of `ranAndReadBrief`: `built.get('verify')` returns content,
    // but no transcript matches it. Same gap message as opensBrief:false, but it
    // fails at the transcript-matching term, not the brief-open one.
    // `ranAndReadBrief` のもう半分: `built.get('verify')` は内容を返すが、それに一致する
    // トランスクリプトが無い。gap の文言は opensBrief:false と同じ系統だが、失敗するのは
    // ブリーフを開いたかの条件ではなく、トランスクリプト照合の条件である。
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify', { launch: false });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(gapText(r)).toMatch(
      /verification — its prompt was built, but no agent was launched with it/,
    );
  });

  it('flags a verifier that opened its brief but skipped the findings file', () => {
    // Since #8597 the findings list rides a digest-named file the block points
    // at; the brief's read receipt does not cover it. An instruction-skipping
    // verifier that opens the brief but never reads the list must not clear
    // the floor — it would otherwise rule on findings it was never shown (the
    // probe shape: a skip arm indistinguishable from the compliant one).
    //
    // 日本語
    // #8597 以降、指摘一覧はブロックが指すダイジェスト名のファイルに載る。ブリーフの読み取り
    // レシートはそれをカバーしない。指示を飛ばす検証役がブリーフは開いたが一覧を一度も
    // 読まなかった場合、下限をクリアしてはならない — さもないと、見せられてもいない指摘に
    // ついて裁定することになる（プローブの形: 飛ばした側が準拠した側と区別できない）。
    const p = plan();
    step45(p, 'reverse-audit'); // Step 5 compliant; verification is the subject （Step 5 は準拠。主題は検証の方）
    step45(p, 'verify--abc123def456', {
      findings: true,
      opensFindings: false,
    });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(r.unverifiedFindings).toBe(true);
    expect(gapText(r)).toMatch(
      /verification — it was launched with the built prompt and opened its brief, but never read the findings file/,
    );
    // The fix names the findings read as part of the receipt.
    // 修正方法は、指摘の読み取りをレシートの一部として名指しする。
    expect(r.remediation.join(' ')).toContain('read the findings file');
  });

  it('clears the floor when the verifier reads the findings file its block points at', () => {
    const p = plan();
    step45(p, 'reverse-audit');
    step45(p, 'verify--abc123def456', { findings: true });
    expect(verificationGaps(p, { postsFindings: true }, ENV).ok).toBe(true);
  });

  it('does not credit a non-read tool that merely names the findings path', () => {
    // Every tool serializes its args, so a `search_file_content` over the
    // findings file carries the same stringified path as a read of it —
    // without reading a line. The floor certifies the list was OPENED; a
    // mention is not an open, and only read_file counts.
    // どのツールも引数をシリアライズするので、指摘ファイルへの `search_file_content` は、
    // 1 行も読まずに、読み取りと同じ文字列化されたパスを含む。下限が認定するのは一覧が
    // *開かれた*ことであり、名指しは開いたことにならず、数えるのは read_file だけである。
    const p = plan();
    step45(p, 'reverse-audit'); // Step 5 compliant; verification is the subject （Step 5 は準拠。主題は検証の方）
    step45(p, 'verify--abc123def456', {
      findings: true,
      opensFindings: false,
      mentionsFindings: true,
    });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(r.unverifiedFindings).toBe(true);
    expect(gapText(r)).toMatch(
      /verification — it was launched with the built prompt and opened its brief, but never read the findings file/,
    );
  });

  it('flags a reverse auditor that opened its brief but skipped the findings file', () => {
    const p = plan();
    step45(p, 'reverse-audit--round-1--abc123def456', {
      findings: true,
      opensFindings: false,
    });
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.ok).toBe(false);
    expect(gapText(r)).toMatch(
      /reverse audit — it was launched with the built prompt and opened its brief, but never read the findings file/,
    );
  });

  // 【補足】verify と reverse-audit が同じ形で失敗した場合は、subject を
  // 'verification and reverse audit' とした 1 つのギャップにまとめる。
  it('merges both steps into one gap when both skipped the findings file', () => {
    const p = plan();
    step45(p, 'reverse-audit--round-1--abc123def456', {
      findings: true,
      opensFindings: false,
    });
    step45(p, 'verify--abc123def456', {
      findings: true,
      opensFindings: false,
    });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0].subject).toBe('verification and reverse audit');
    expect(r.gaps[0].reason).toMatch(/never read the findings file/);
    expect(r.unverifiedFindings).toBe(true);
  });

  it('merges both steps into one gap when they failed the same way', () => {
    // #7268: the posted body carried the verify and reverse-audit `rewritten`
    // sentences back to back, near-identical but for the tail. One shape, one
    // sentence, two subjects — and still both consequences and both honesty
    // limits (each demonstrably RAN and opened its brief).
    // #7268: 投稿本文には verify と reverse-audit の `rewritten` の文が、末尾以外ほぼ同一のまま
    // 続けて載っていた。1 つの形には 1 つの文と 2 つの主題 — それでも両方の帰結と両方の
    // 誠実さの限定（それぞれが確かに*実行され*ブリーフを開いた）は保つ。
    // 【補足】subjectZh / reasonZh は中国語の本文用の訳（compose-review が言語に応じて使う）。
    const p = plan();
    step45(p, 'reverse-audit', { rewritten: true });
    step45(p, 'verify', { rewritten: true });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    expect(r.gaps).toHaveLength(1);
    const gap = r.gaps[0];
    expect(gap.subject).toBe('verification and reverse audit');
    expect(gap.subjectZh).toBe('验证与反向审计');
    expect(gap.reasonZh).toContain('手写');
    expect(gap.reason).toMatch(/each ran and opened its brief/);
    expect(gap.reason).toMatch(/written by hand/);
    expect(gap.reason).toMatch(/cannot be counted as verified/);
    // The remediation stays per-role: the two rebuild commands differ.
    // 修復はロールごとのまま: 2 つの作り直しコマンドは異なる。
    const fix = r.remediation.join(' ');
    expect(fix).toContain('--role reverse-audit');
    expect(fix).toContain('--role verify');
    expect(r.unverifiedFindings).toBe(true);
  });

  it('keeps two precise gaps when the steps failed differently', () => {
    // Mixed shapes have different mechanisms and different fixes; a sentence
    // vague enough to cover both would misname one of them.
    // 形が混在すれば仕組みも修正方法も違う。両方を覆えるほど曖昧な文は、どちらかを誤って
    // 名指しすることになる。
    const p = plan();
    step45(p, 'reverse-audit', { rewritten: true });
    step45(p, 'verify', { launch: false });
    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.gaps).toHaveLength(2);
    expect(gapText(r)).toMatch(
      /reverse audit — an auditor ran and opened its brief/,
    );
    expect(gapText(r)).toMatch(
      /verification — its prompt was built, but no agent was launched with it/,
    );
    expect(gapText(r)).not.toMatch(/verification and reverse audit/);
  });

  it('does not merge when the review posts no findings — verify was never owed', () => {
    // A zero-finding review with the reverse audit skipped keeps the solo
    // reverse-audit text: there is no verify failure to share a sentence with.
    // 指摘ゼロでリバース監査を飛ばしたレビューは、reverse-audit 単独の文面のまま:
    // 文を共有すべき verify の失敗が存在しない。
    const p = plan(); // neither step on record （どちらのステップも記録に無い）
    const r = verificationGaps(p, { postsFindings: false }, ENV);
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0].subject).toBe('reverse audit');
  });
});

describe('coverage — a resumed run credits the prior attempt through the ledger', () => {
  // The run ledger `fetch-pr` writes: S0 is the interrupted attempt, S1 the
  // resumed continuation this suite's ENV runs as. Entries carry a current
  // atMs, which sits inside the epoch fence of the backdated plan.
  //
  // 日本語
  // `fetch-pr` が書く実行台帳（run ledger）: S0 は中断した試行、S1 はこのスイートの ENV として
  // 動く再開後の続き。エントリは現在時刻の atMs を持ち、それは日付を戻した計画の
  // エポック境界（epoch fence）の内側に収まる。
  // 【補足】再開（resume）された実行では、台帳に記録された以前のセッションのトランスクリプトも
  // 証拠として読む。台帳に無いセッションのディレクトリは無視される（自称では証拠にならない）。
  let ledgerNowMs = 0;
  function ledger(planPath: string, ...ids: string[]): void {
    const d = promptRecordDir(planPath);
    mkdirSync(d, { recursive: true });
    // Written by the real writer: it stamps the plan mtime each entry is
    // keyed on, and the resume marker is what authorizes reading prior
    // evidence at all. The current attempt is stamped last, since each
    // attempt's window closes when the next one opened.
    //
    // 日本語
    // 本物の書き込み関数で書く: 各エントリのキーとなる計画の mtime を刻み、再開マーカー
    // （resume marker）こそが以前の証拠を読むことをそもそも許可する。各試行の時間窓は次の試行が
    // 始まった時点で閉じるので、現在の試行は最後に刻む。
    // 【補足】appendRunSession(plan, env, atMs) で S0・S1 を台帳に追記し、recordResume で
    // 「この実行は再開である」というマーカーを書く。
    const nowMs = Date.now();
    ledgerNowMs = nowMs;
    ids.forEach((id, i) =>
      appendRunSession(
        planPath,
        { QWEN_CODE_SESSION_ID: id },
        i === ids.length - 1 ? nowMs + 1500 : nowMs,
      ),
    );
    recordResume(planPath, ENV, nowMs + 1500);
  }

  /** Re-home a transcript written by `transcript()` into another session. （`transcript()` で書いたトランスクリプトを別のセッションへ移す。） */
  function moveToSession(id: string, session: string): void {
    mkdirSync(join(dir, 'subagents', session), { recursive: true });
    // Re-stamp the records with the session that now owns them: a
    // transcript COPIED into another session's directory is not that
    // session's evidence, and production refuses the misplaced shape.
    // 記録内の sessionId を新しい持ち主のセッションに書き換える: 別セッションのディレクトリに
    // *コピー*されただけのトランスクリプトはそのセッションの証拠ではなく、本番コードはその
    // 置き間違いの形を拒否する。
    // 【補足】移動後は mtime を台帳の時刻に合わせ、前回試行の時間窓の中に収める。
    const from = join(dir, 'subagents', 'S1', `agent-${id}.jsonl`);
    const to = join(dir, 'subagents', session, `agent-${id}.jsonl`);
    writeFileSync(
      to,
      readFileSync(from, 'utf8').replaceAll(
        '"sessionId":"S1"',
        `"sessionId":"${session}"`,
      ),
    );
    rmSync(from, { force: true });
    if (ledgerNowMs > 0) {
      const at = new Date(ledgerNowMs);
      utimesSync(to, at, at);
    }
  }

  it('passes 3D on work the interrupted attempt completed, and discloses it', () => {
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1', good(1), { calls: 3 });
    moveToSession('a1', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(true);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.recoveredAgents).toBe(1);
    // Continuity is NOT a disclosure: that channel caps the verdict and
    // renders under "Not reviewed:" — recovered work is the opposite of a
    // gap. compose-review renders its own non-capping note from the count.
    // 継続性は開示*ではない*: そのチャネルは判定に上限をかけ「Not reviewed:」の下に表示される —
    // 回収された作業はギャップの正反対である。compose-review はこの数から、上限をかけない
    // 独自の注記を表示する。
    expect(r.disclosures.some((d) => d.subject === 'review continuity')).toBe(
      false,
    );
  });

  it('sees nothing from a prior session the ledger never recorded', () => {
    // The orphan-invisibility guard: no ledger entry, no evidence — a
    // fabricated directory cannot vouch for itself.
    // 孤立ディレクトリを不可視にするガード: 台帳のエントリが無ければ証拠も無い —
    // 捏造されたディレクトリは自分で自分を保証できない。
    const p = plan();
    transcript('a1', good(1), { calls: 3 });
    moveToSession('a1', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(false);
    expect(r.missingChunks).toEqual([1]);
    expect(r.recoveredAgents).toBe(0);
  });

  it("lets a compliant relaunch supersede the prior attempt's failure", () => {
    // Attempt 1's chunk-1 agent idled before the crash; the resumed run
    // relaunched it properly. The prior failure must not pin `ok` false.
    // 試行 1 のチャンク 1 エージェントはクラッシュ前に空振りした。再開した実行はそれを正しく
    // 再起動した。以前の失敗が `ok` を false に固定してはならない。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1', good(1), { calls: 0 });
    moveToSession('a1', 'S0');
    transcript('a1b', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(true);
    expect(r.idleAgents).toEqual([]);
    // The idle prior record certifies nothing, so it is not "recovered".
    // 空振りした以前の記録は何も認定しないので、「回収された（recovered）」ではない。
    expect(r.recoveredAgents).toBe(0);
  });

  it('reports zero recovered agents on a run that never resumed', () => {
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(plan(), ENV);
    expect(r.recoveredAgents).toBe(0);
  });
});

// 【補足】verificationGaps も再開時に以前の試行の記録を読むことを検証する。ただし返答を
// 返さずに死んだ（died mid-flight）エージェントの記録は、配達の検査をすべて満たしていても
// 認定しない。判定はセッション単位ではなく記録単位で行う。
describe('verificationGaps — a resumed run reads the prior attempt', () => {
  /** Re-home a transcript into another session, re-stamping its records. （トランスクリプトを別セッションへ移し、記録の sessionId を書き換える。） */
  function moveToSession(id: string, session: string): void {
    mkdirSync(join(dir, 'subagents', session), { recursive: true });
    const from = join(dir, 'subagents', 'S1', `agent-${id}.jsonl`);
    const to = join(dir, 'subagents', session, `agent-${id}.jsonl`);
    writeFileSync(
      to,
      readFileSync(from, 'utf8').replaceAll(
        '"sessionId":"S1"',
        `"sessionId":"${session}"`,
      ),
    );
    rmSync(from, { force: true });
    if (ledgerNowMs > 0) {
      const at = new Date(ledgerNowMs);
      utimesSync(to, at, at);
    }
  }

  /** The ledger `fetch-pr` writes, through the real writers. （`fetch-pr` が書く台帳を、本物の書き込み関数で書く。） */
  let ledgerNowMs = 0;
  function ledger(planPath: string, ...ids: string[]): void {
    const nowMs = Date.now();
    ledgerNowMs = nowMs;
    ids.forEach((id, i) =>
      appendRunSession(
        planPath,
        { QWEN_CODE_SESSION_ID: id },
        i === ids.length - 1 ? nowMs + 1500 : nowMs,
      ),
    );
    recordResume(planPath, ENV, nowMs + 1500);
  }

  /**
   * A compliant Step 4/5 agent: recorded prompt, brief and findings on disk,
   * and a transcript of an agent launched verbatim with it that opened both.
   * Returns the agent id so the caller can re-home it into a prior session.
   *
   * 日本語
   * 準拠した Step 4/5 エージェント: 記録されたプロンプト、ディスク上のブリーフと指摘一覧、
   * そしてそれで一字一句起動され両方を開いたエージェントのトランスクリプト。呼び出し側が
   * 以前のセッションへ移せるよう、エージェント ID を返す。
   * 【補足】上の describe の step45 とは別物（同名だが describe ごとのスコープ）。こちらは常に
   * 指摘ファイル付きで、`returned: false` で「返答前に死んだ」形を作れる。
   */
  function step45(
    planPath: string,
    key: string,
    opts: { returned?: boolean } = {},
  ): string {
    const d = promptRecordDir(planPath);
    mkdirSync(d, { recursive: true });
    const brief = briefPath(planPath, key);
    writeFileSync(brief, `The ${key} brief.`);
    const findings = findingsFilePath(planPath, key);
    writeFileSync(findings, '- **[Critical]** x.ts:1 — y');
    const prompt =
      `You are review agent \`${key}\`.\n` +
      `read_file(file_path="${findings}")\n` +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${DIFF}")`;
    writeFileSync(join(d, `${encodeURIComponent(key)}.txt`), prompt);
    const id = `v-${key.replace(/[^a-z0-9]/gi, '_')}`;
    transcript(id, prompt, {
      calls: 2,
      opens: [brief, findings],
      // `returned: false` is the died-mid-flight shape: every delivery check
      // still passes (recorded prompt, brief opened, findings read) and only
      // the final text is missing, which is exactly the record that must not
      // certify a verification.
      // `returned: false` は途中で死んだ形: 配達の検査はすべて通る（プロンプトは記録され、
      // ブリーフは開かれ、指摘は読まれた）のに最終テキストだけが無い。まさに検証を認定しては
      // ならない記録である。
      ...(opts.returned === false ? { text: '' } : {}),
    });
    return id;
  }

  it('owes only the step whose agent died, per record — not per session', () => {
    // Both prior fixtures were symmetric (all returned or all died), so a
    // session-granular refactor (drop the whole session when ANY agent died)
    // shipped green. Mixed shapes are the discriminator.
    // 以前のフィクスチャはどちらも対称的（全員返答 or 全員死亡）だったので、セッション単位の
    // リファクタリング（いずれかのエージェントが死んだらセッションごと捨てる）が緑のまま
    // 出荷された。混在した形こそが両者を見分ける。
    const p = plan();
    const okId = step45(p, 'reverse-audit');
    const deadId = step45(p, 'verify', { returned: false });
    moveToSession(okId, 'S0');
    moveToSession(deadId, 'S0');
    ledger(p, 'S0', 'S1');
    rmSync(join(dir, 'subagents', 'S1'), { recursive: true, force: true });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.gaps.map((g) => g.subject)).toEqual(['verification']);
  });

  it('accepts Step 4/5 evidence that exists only in a prior session', () => {
    // The zero-launch continuation, pinned at the verification floor rather
    // than inferred from its coverage sibling: a current-session-only reader
    // regressing here would report the steps as never run.
    //
    // The fixture must BUILD both steps. `plan()` alone emits neither role,
    // so with no Step 4/5 records at all the two failures merge into one gap
    // whose subject is the combined `'verification and reverse audit'` —
    // which equals neither exact string, and an assertion pair written as
    // `not.toContain('verification')` then passes on a review where nothing
    // was verified. That is what this test used to do.
    //
    // 日本語
    // 起動ゼロの続行を、網羅側の兄弟テストから推測するのではなく検証の下限で固定する:
    // 現在のセッションだけを読む実装に退行すると、ここでステップが実行されなかったと報告される。
    //
    // フィクスチャは両方のステップを*作ら*なければならない。`plan()` だけではどちらのロールも
    // 出さないので、Step 4/5 の記録がまったく無いと 2 つの失敗が 1 つのギャップにまとまり、
    // その subject は結合された `'verification and reverse audit'` になる — これはどちらの
    // 文字列とも一致しないので、`not.toContain('verification')` と書いたアサーションの組は、
    // 何も検証されていないレビューで通ってしまう。このテストは以前まさにそうしていた。
    const p = plan();
    const ids = [step45(p, 'verify'), step45(p, 'reverse-audit')];
    for (const id of ids) moveToSession(id, 'S0');
    ledger(p, 'S0', 'S1');
    rmSync(join(dir, 'subagents', 'S1'), { recursive: true, force: true });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    // No gaps AT ALL, not the absence of two names: the combined subject is
    // exactly the shape a name-based assertion cannot see.
    // 2 つの名前が無いことではなく、ギャップが*まったく*無いこと: 結合された subject こそ、
    // 名前ベースのアサーションでは見えない形である。
    expect(r.gaps).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('refuses prior-session Step 4/5 evidence whose agent never returned', () => {
    // The same fixture, minus the return: an interrupted attempt's verifier
    // that opened its brief and died satisfies every delivery check — the
    // prompt was recorded, the brief was read — while its verification never
    // existed. The gate reads live records only, and both steps come back
    // owed.
    // 同じフィクスチャから返答だけを除いたもの: ブリーフを開いて死んだ中断試行の検証役は、
    // 配達の検査をすべて満たす — プロンプトは記録され、ブリーフは読まれた — のに、その検証は
    // 存在しなかった。ゲートは生きている（返答した）記録だけを読み、両方のステップが未達で返る。
    const p = plan();
    const ids = [
      step45(p, 'verify', { returned: false }),
      step45(p, 'reverse-audit', { returned: false }),
    ];
    for (const id of ids) moveToSession(id, 'S0');
    ledger(p, 'S0', 'S1');
    rmSync(join(dir, 'subagents', 'S1'), { recursive: true, force: true });

    const r = verificationGaps(p, { postsFindings: true }, ENV);
    expect(r.ok).toBe(false);
    // BOTH steps come back owed, by name — "any gap exists" would stay green
    // when only the reverse audit was refused while a dead verify agent was
    // accepted, and `unverifiedFindings` would then ship findings as
    // verified.
    // *両方*のステップが名前つきで未達として返る — 「何かギャップがある」だけでは、
    // リバース監査だけが拒否され死んだ verify エージェントが受理された場合にも緑のままで、
    // そうなると `unverifiedFindings` は指摘を検証済みとして出荷してしまう。
    expect(r.gaps.map((g) => g.subject)).toEqual([
      'verification and reverse audit',
    ]);
    expect(r.unverifiedFindings).toBe(true);
  });
});

// 【補足】以前の試行（または同じ実行内の別記録）による「Uncoverable」宣言が、今回の実行で
// 実際に読まれたチャンクの網羅を打ち消さないこと、そして正当な宣言は打ち消されないこと、
// recoveredAgents（回収された作業数）が過大にも過小にもならないことを検証する。
describe('coverage — a stale Uncoverable declaration cannot cap live coverage', () => {
  let ledgerNowMs = 0;
  function ledger(planPath: string, ...ids: string[]): void {
    const d = promptRecordDir(planPath);
    mkdirSync(d, { recursive: true });
    // Written by the real writer: it stamps the plan mtime each entry is
    // keyed on, and the resume marker is what authorizes reading prior
    // evidence at all. The current attempt is stamped last, since each
    // attempt's window closes when the next one opened.
    // 本物の書き込み関数で書く: 各エントリのキーとなる計画の mtime を刻み、再開マーカーこそが
    // 以前の証拠を読むことをそもそも許可する。各試行の時間窓は次の試行が始まった時点で
    // 閉じるので、現在の試行は最後に刻む。
    const nowMs = Date.now();
    ledgerNowMs = nowMs;
    ids.forEach((id, i) =>
      appendRunSession(
        planPath,
        { QWEN_CODE_SESSION_ID: id },
        i === ids.length - 1 ? nowMs + 1500 : nowMs,
      ),
    );
    recordResume(planPath, ENV, nowMs + 1500);
  }

  function moveToSession(id: string, session: string): void {
    mkdirSync(join(dir, 'subagents', session), { recursive: true });
    // Re-stamp the records with the session that now owns them: a
    // transcript COPIED into another session's directory is not that
    // session's evidence, and production refuses the misplaced shape.
    // 記録内の sessionId を新しい持ち主のセッションに書き換える: 別セッションのディレクトリに
    // *コピー*されただけのトランスクリプトはそのセッションの証拠ではなく、本番コードはその
    // 置き間違いの形を拒否する。
    const from = join(dir, 'subagents', 'S1', `agent-${id}.jsonl`);
    const to = join(dir, 'subagents', session, `agent-${id}.jsonl`);
    writeFileSync(
      to,
      readFileSync(from, 'utf8').replaceAll(
        '"sessionId":"S1"',
        `"sessionId":"${session}"`,
      ),
    );
    rmSync(from, { force: true });
    if (ledgerNowMs > 0) {
      const at = new Date(ledgerNowMs);
      utimesSync(to, at, at);
    }
  }

  it('a superseded prior-attempt declaration does not delete the chunk it covers', () => {
    // The prior attempt's chunk-1 agent declared chunk 1 unreachable; this
    // run's chunk-1 agent read it. The post-loop `covered.delete()` is
    // order-independent, so without the supersession guard no relaunch could
    // ever clear the cap — on lines this run demonstrably read.
    // 以前の試行のチャンク 1 エージェントはチャンク 1 を到達不能と宣言し、今回の実行の
    // チャンク 1 エージェントはそれを読んだ。ループ後の `covered.delete()` は順序に依存しない
    // ので、置き換え（supersession）のガードが無ければ、どんな再起動も上限を解除できない —
    // この実行が確かに読んだ行についてさえ。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1old', good(1), {
      calls: 1,
      text: 'Uncoverable: chunk 1 — line exceeds the read limit',
    });
    moveToSession('a1old', 'S0');
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.uncoverableChunks).toEqual([]);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.ok).toBe(true);
    // ...and the declaring record is not announced as recovered work.
    // …そして、宣言した記録は回収された作業として告知されない。
    expect(r.recoveredAgents).toBe(0);
  });

  it('two honest returned declarers do not annihilate each other', () => {
    // Both clear `chunkSatisfied`'s bar (returned, verbatim launch, diff
    // read), so each superseded the other: both declarations vanished, no
    // record covered the chunk, and it landed in `missingChunks` — whose
    // remediation relaunches an agent that re-declares, reproducing the
    // identical report forever. Supersession now excludes records that
    // themselves declare the same chunk.
    //
    // 日本語
    // どちらも `chunkSatisfied` の基準（返答した・一字一句の起動・差分を読んだ）を満たすので、
    // 互いに相手を置き換えた: 両方の宣言が消え、どの記録もチャンクを網羅せず、チャンクは
    // `missingChunks` に入った — その修復は再び宣言するエージェントを再起動するので、まったく
    // 同じレポートが永遠に繰り返される。今は、同じチャンクを自ら宣言している記録は
    // 置き換え側から除外される。
    const p = plan();
    transcript('a1', good(1), {
      calls: 2,
      text: 'Uncoverable: chunk 1 — line exceeds the read limit',
    });
    transcript('a1b', good(1), {
      calls: 2,
      text: 'Uncoverable: chunk 1 — line exceeds the read limit',
    });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.uncoverableChunks).toEqual([1]);
    expect(r.missingChunks).toEqual([]);
    expect(r.coveredChunks).toEqual([2]);
  });

  // 【補足】置き換える再起動が無ければ、以前の試行の宣言でも上限（ok=false）は残る。
  it('an unsuperseded declaration still caps, resumed or not', () => {
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1old', good(1), {
      calls: 1,
      text: 'Uncoverable: chunk 1 — line exceeds the read limit',
    });
    moveToSession('a1old', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.uncoverableChunks).toEqual([1]);
    expect(r.ok).toBe(false);
  });

  it('does not count prior work a current relaunch superseded', () => {
    // The count is what the continuity note reports; claiming recovery for
    // an obligation this run re-did would misdescribe what it reused.
    // この数は継続性の注記が報告するもの。この実行がやり直した義務について回収を主張すれば、
    // 何を再利用したかを誤って述べることになる。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1old', good(1), { calls: 2 });
    moveToSession('a1old', 'S0');
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(true);
    expect(r.recoveredAgents).toBe(0);
  });

  it('a whole-diff recovery is superseded only by a relaunch that opened the brief', () => {
    // `keySatisfied` — the chunk-less arm of the supersession predicates —
    // was reached by no test: its brief requirement could be deleted (or
    // left dangling) with the suite green. The deciding conjunct is the
    // relaunch's brief read, so both arms pin it.
    // `keySatisfied` — 置き換え判定のうちチャンクを持たない側 — はどのテストからも到達されて
    // いなかった: そのブリーフ要件を削除しても（あるいは宙ぶらりんにしても）スイートは緑の
    // ままだった。決め手は再起動側のブリーフ読み取りなので、両方の分岐でそれを固定する。
    const p = plan();
    ledger(p, 'S0', 'S1');
    const d = promptRecordDir(p);
    mkdirSync(d, { recursive: true });
    const brief = briefPath(p, 'audit-w');
    writeFileSync(brief, 'The audit-w brief.');
    const prompt =
      'You are review agent `audit-w`.\n' +
      `read_file(file_path="${brief}")\n` +
      wholeDiff();
    writeFileSync(join(d, 'audit-w.txt'), prompt);
    transcript('w1', prompt, { calls: 3 });
    moveToSession('w1', 'S0');
    // The current relaunch never opened its brief: no supersession, the
    // prior work still counts as recovered.
    // 現在の再起動はブリーフを開いていない: 置き換えは起きず、以前の作業は回収として数えられたまま。
    transcript('w2', prompt, { calls: 3, opens: [] });
    expect(coverageFromTranscripts(p, ENV).recoveredAgents).toBe(1);
    // A compliant relaunch supersedes it.
    // 準拠した再起動はそれを置き換える。
    transcript('w3', prompt, { calls: 3 });
    expect(coverageFromTranscripts(p, ENV).recoveredAgents).toBe(0);
  });

  it('does NOT credit a prior agent whose text is progress, not a return', () => {
    // `finalText` keeps the last non-empty assistant text, and agents narrate
    // between tool calls — so an agent that said "reading the diff now" and
    // died mid-flight carries plausible text. Tool traffic AFTER the text is
    // what marks it as progress, and the empty-return filter alone cannot
    // see it.
    // `finalText` は最後の空でない assistant テキストを保持し、エージェントはツール呼び出しの
    // 合間に経過を語る — だから「reading the diff now」と言って途中で死んだエージェントも
    // もっともらしいテキストを持つ。そのテキストの*後*にツールのやり取りがあることが、それを
    // 経過報告と見分ける印であり、空の返答を除くフィルターだけではそれが見えない。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1prog', good(1), { calls: 2, text: 'Reading the diff now…' });
    // Re-order: append one more tool call AFTER the text, the died-mid-work
    // shape.
    // 並べ替え: テキストの*後*にツール呼び出しを 1 つ追加する — 作業途中で死んだ形。
    const f = join(dir, 'subagents', 'S1', 'agent-a1prog.jsonl');
    const lines = readFileSync(f, 'utf8').trim().split('\n');
    const callLine = lines.findIndex((l) => l.includes('functionCall'));
    lines.push(lines[callLine], lines[callLine + 1]);
    writeFileSync(f, lines.join('\n') + '\n');
    moveToSession('a1prog', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.coveredChunks).not.toContain(1);
    expect(r.recoveredAgents).toBe(0);
  });

  it('an honest Uncoverable declaration survives an unreturned relaunch', () => {
    // The probe from review: agent A declares chunk 1 unreachable; a verbatim
    // relaunch B reads the diff once and dies. B must not supersede A — the
    // declaration is the only honest account of the chunk, and B's told-range
    // presumption would otherwise mark it covered.
    // レビューからのプローブ: エージェント A はチャンク 1 を到達不能と宣言し、一字一句同じ
    // 再起動 B は差分を 1 回読んで死ぬ。B は A を置き換えてはならない — 宣言はそのチャンクに
    // ついての唯一の正直な説明であり、置き換えを許すと B の「指示された範囲（told-range）」に
    // よる推定がそれを網羅済みにしてしまう。
    const p = plan();
    transcript('aDecl', good(1), {
      calls: 2,
      text: 'Uncoverable: chunk 1 — a line exceeds the read limit',
    });
    transcript('aRelaunch', good(1), { calls: 1, text: '' });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(false);
    expect(r.uncoverableChunks).toEqual([1]);
    expect(r.coveredChunks).not.toContain(1);
  });

  it('does not count a prior agent that declared ITS OWN chunk unreachable', () => {
    // The veto on the recovery count, pinned: the declaration is a disclosed
    // gap, and counting the record beside the cap would announce work
    // "counted as reviewed" next to the gap the same record disclosed.
    // 回収数に対する拒否権を固定する: 宣言は開示されたギャップであり、上限の横でその記録を
    // 数えれば、同じ記録が開示したギャップの隣で「レビュー済みとして数えた」作業を告知する
    // ことになる。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1u', good(1), {
      calls: 2,
      text: 'Uncoverable: chunk 1 — a line exceeds the read limit',
    });
    moveToSession('a1u', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.recoveredAgents).toBe(0);
    expect(r.uncoverableChunks).toEqual([1]);
  });

  it('counts two prior records that only supersede each other', () => {
    // A whiff-relaunch INSIDE the interrupted attempt: two records for the
    // same chunk, both clearing the bar, and no current-session agent at all.
    // Checked against every record, each supersedes the other and both drop
    // out — the continuity note then reports nothing while coverage credits
    // the chunk, so on this single-chunk plan the recovered work appears
    // nowhere. Supersession is about what THIS run re-did.
    //
    // 日本語
    // 中断した試行の*内部*での空振り後の再起動: 同じチャンクに対する 2 つの記録がどちらも
    // 基準を満たし、現在のセッションのエージェントはまったくいない。すべての記録と照合すると、
    // 互いに相手を置き換えて両方が抜け落ちる — すると継続性の注記は何も報告しないのに網羅は
    // そのチャンクを認定し、回収された作業がどこにも現れない。置き換えとは、*この*実行が
    // やり直したもののことである。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1first', good(1), { calls: 2 });
    moveToSession('a1first', 'S0');
    transcript('a1retry', good(1), { calls: 3 });
    moveToSession('a1retry', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.ok).toBe(true);
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.recoveredAgents).toBe(2);
  });

  it('does NOT credit a prior agent that died mid-flight', () => {
    // Verbatim prompt, a logged diff read, and no return: the session was
    // killed before it reported. Crediting it would let the resumed run skip
    // the relaunch and ship a chunk whose findings never existed anywhere.
    // 一字一句のプロンプト、記録された差分の読み取り、そして返答なし: セッションは報告前に
    // 殺された。これを認定すると、再開した実行は再起動を省略し、指摘がどこにも存在しない
    // チャンクを出荷してしまう。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1dead', good(1), { calls: 2, text: '' });
    moveToSession('a1dead', 'S0');
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.coveredChunks).toEqual([2]);
    expect(r.missingChunks).toEqual([1]);
    expect(r.recoveredAgents).toBe(0);
    expect(r.ok).toBe(false);
  });

  it('counts recovered KEY-shaped work (verify/reverse-audit), not only chunks', () => {
    // Every other recoveredAgents fixture is chunk-shaped; the key-shaped
    // branch of `certifies()` — the one production uses for recovered
    // whole-diff roles — was countable by nothing.
    // 他の recoveredAgents のフィクスチャはすべてチャンク型で、`certifies()` のキー型の分岐 —
    // 本番が回収された差分全体ロールに使うもの — は何によっても数えられていなかった。
    const p = plan();
    ledger(p, 'S0', 'S1');
    const d = promptRecordDir(p);
    mkdirSync(d, { recursive: true });
    const key = 'reverse-audit';
    const brief = briefPath(p, key);
    writeFileSync(brief, 'The brief.');
    const prompt =
      'You are review agent `reverse-audit`.\n' +
      `read_file(file_path="${brief}")\n` +
      `read_file(file_path="${DIFF}")`;
    writeFileSync(join(d, `${encodeURIComponent(key)}.txt`), prompt);
    transcript('ra0', prompt, { calls: 2, opens: [brief] });
    moveToSession('ra0', 'S0');
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });

    const r = coverageFromTranscripts(p, ENV);
    expect(r.recoveredAgents).toBe(1);
  });

  it('credits the prior attempt when this session launched nothing at all', () => {
    // The zero-launch continuation: the harness creates subagents/<session>
    // on the first launch, so a run that recovered everything has no dir.
    // 起動ゼロの続行: ハーネスは最初の起動時に subagents/<session> を作るので、すべてを
    // 回収した実行にはそのディレクトリが無い。
    const p = plan();
    ledger(p, 'S0', 'S1');
    transcript('a1', good(1), { calls: 3 });
    transcript('a2', good(2), { calls: 2 });
    for (const name of readdirSync(join(dir, 'subagents', 'S1'))) {
      moveToSession(name.replace(/^agent-|\.jsonl$/g, ''), 'S0');
    }
    rmSync(join(dir, 'subagents', 'S1'), { recursive: true, force: true });

    const r = coverageFromTranscripts(p, ENV);
    // `ok` is the verdict that decides exit 0 vs exit 3 (relaunch
    // everything) — the point of the continuation is that it does not.
    // `ok` は終了コード 0 か 3（すべて再起動）かを決める判定 — 続行の意義は、そうしないことにある。
    expect(r.ok).toBe(true);
    expect(r.coveredChunks).toEqual([1, 2]);
    // EXACT: the prior session holds three recoverable records — the two
    // chunk agents plus the roster stand-in (test-matrix; this plan has no
    // PR identity, so no 6d), which recovers through the whole-diff branch
    // of `certifies()` (no `chunk N of M` in its launch). `>= 2` could not
    // see that branch: deleting it under-read the count and stayed green,
    // silently dropping recovered whole-diff work (verify, reverse-audit)
    // from the continuity count.
    // *厳密に*: 以前のセッションには回収可能な記録が 3 つある — 2 つのチャンクエージェントと
    // ロスターの代役（test-matrix。この計画には PR 識別情報が無いので 6d は無い）で、後者は
    // `certifies()` の差分全体の分岐を通じて回収される（起動文に `chunk N of M` が無い）。
    // `>= 2` ではその分岐が見えなかった: 削除すると数を少なく読んだまま緑で、回収された
    // 差分全体の作業（verify、reverse-audit）が継続性の数から黙って落ちていた。
    expect(r.recoveredAgents).toBe(3);
  });
});

describe('coverage — a drifted selection identity, end to end', () => {
  // The plan carries a `selection` identity (as every capture command writes —
  // see lib/selection.ts) bound to a REAL diff file, and the file is rewritten
  // after the agents ran. Coverage still computes, and computes the same
  // thing: the check reports, and nothing reads the report to decide anything.
  // Not ASCII, on purpose: the identity digests the decoded TEXT, and a
  // reader that decoded the file any other way than the writers do would
  // agree with them on every ASCII fixture and report drift on real diffs.
  //
  // 日本語
  // 計画は（lib/selection.ts のとおり、すべての取得コマンドが書くように）実在の差分ファイルに
  // 結びついた `selection` 識別情報を持ち、エージェントの実行後にそのファイルが書き換えられる。
  // 網羅はそれでも計算され、しかも同じ結果になる: この検査は報告するだけで、そのレポートを
  // 読んで何かを決めるものは無い。
  // わざと ASCII ではない: 識別情報はデコード済みの*テキスト*をダイジェストするので、書き手と
  // 異なる方法でファイルをデコードする読み手は、ASCII のフィクスチャではすべて一致し、
  // 実際の差分ではずれを報告してしまう。
  // 【補足】selectionDrift は計画作成後に差分ファイルが変わった・消えた・読めない等を 1 文で
  // 報告する「報告専用（report-only）」のフィールド。ok や他のフィールドには影響しない。
  const diffText =
    'diff --git a/a.ts b/a.ts\n@@ -1,1 +1,1 @@\n+const s = "变更 — é";\n';

  /** A compliant fully-covered run over a plan with a real identity. （本物の識別情報を持つ計画に対する、準拠し完全に網羅された実行。） */
  // 【補足】実在の差分ファイル（the.diff）と buildSelectionIdentity() で作った識別情報を
  // 計画に書き、チャンク 1・2 のプロンプト記録・ロスター・トランスクリプトを揃える。
  // 戻り値の p（計画パス）と diffPath を使って、各テストがファイルを書き換え・削除する。
  function identityRun(): { p: string; diffPath: string } {
    const diffPath = join(dir, 'the.diff');
    writeFileSync(diffPath, diffText);
    const chunks = [
      { id: 1, startLine: 1, endLine: 100 },
      { id: 2, startLine: 101, endLine: 200 },
    ];
    const p = join(dir, 'plan.json');
    writeFileSync(
      p,
      JSON.stringify({
        diffPathAbsolute: diffPath,
        srcDiffLines: 5000,
        diffLines: 200,
        files: [
          { path: 'a.ts', kind: 'source', removedLines: 0, heavy: false },
        ],
        chunks,
        selection: buildSelectionIdentity(diffText, chunks),
      }),
    );
    // `good()` names the module's `DIFF` constant, a path that does not
    // exist; these prompts name the fixture's own file.
    // `good()` はモジュールの `DIFF` 定数（存在しないパス）を名指しする。こちらのプロンプトは
    // フィクスチャ自身のファイルを名指しする。
    const goodHere = (c: number) =>
      `You are reviewing chunk ${c} of 2.\n` +
      `read_file(file_path="${chunkBrief(c)}")\n` +
      `read_file(file_path="${diffPath}", offset=${(c - 1) * 100}, limit=100)`;
    for (const c of [1, 2]) built(p, c, goodHere(c));
    satisfyRoster(p);
    utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));
    transcript('a1', goodHere(1), {
      calls: 1,
      range: [0, 100],
      toolPath: diffPath,
    });
    transcript('a2', goodHere(2), {
      calls: 1,
      range: [100, 100],
      toolPath: diffPath,
    });
    return { p, diffPath };
  }

  it('reports no drift for a plan that carries no identity', () => {
    // Every other fixture in this file writes a plan without one — they stand
    // in for plans written before the field existed, and those must not
    // narrate a defect.
    // このファイルの他のフィクスチャはすべて識別情報の無い計画を書く — それらはこの
    // フィールドができる前に書かれた計画の代わりであり、そうした計画が欠陥を語ってはならない。
    transcript('a1', good(1), { calls: 2 });
    transcript('a2', good(2), { calls: 2 });

    expect(coverageFromTranscripts(plan(), ENV).selectionDrift).toBeNull();
  });

  it('reports no drift when the identity-carrying diff is unchanged', () => {
    // The control for the two tests below: a reader digesting the wrong text
    // would report drift on rewritten diffs as expected AND on unchanged
    // ones, and only this goes red.
    // 下の 2 つのテストの対照: 誤ったテキストをダイジェストする読み手は、書き換えられた差分で
    // 期待どおりにずれを報告し、*さらに*変更の無い差分でも報告する — そして赤になるのはこれだけ。
    const { p } = identityRun();

    const r = coverageFromTranscripts(p, ENV);
    expect(r.selectionDrift).toBeNull();
    expect(r.coveredChunks).toEqual([1, 2]);
    expect(r.ok).toBe(true);
  });

  it('reports the drift and moves nothing else', () => {
    const { p, diffPath } = identityRun();
    const before = coverageFromTranscripts(p, ENV);
    writeFileSync(diffPath, `${diffText}+rewritten after planning\n`);

    const after = coverageFromTranscripts(p, ENV);
    expect(after.selectionDrift).toMatch(/diff file has changed/);
    // Report-only, stated as strongly as it can be: every other field of the
    // report is what it was before the diff moved.
    // 報告専用であることを、できる限り強く述べる: レポートの他のすべてのフィールドは、
    // 差分が動く前と同じである。
    expect({ ...after, selectionDrift: null }).toEqual(before);
  });

  it('reports a missing diff file rather than reading it as a match', () => {
    // `null` means the identity was checked and everything matched. A file
    // that is gone was not checked — and a swept diff is the one case where
    // re-capturing is the repair.
    // `null` は識別情報を確認しすべて一致したという意味。消えたファイルは確認されていない —
    // そして片付けられた差分こそ、取り直しが修復になる唯一のケースである。
    const { p, diffPath } = identityRun();
    rmSync(diffPath);

    const said = coverageFromTranscripts(p, ENV).selectionDrift;
    expect(said).toMatch(/is gone/);
    expect(said).toMatch(/re-capture the diff and re-plan/);
  });

  it.skipIf(process.platform === 'win32')(
    'names a diff replaced by something that is not a file as replaced',
    () => {
      // Every capture command writes a regular file, so a directory at the
      // path means the file was removed and something else put there — the
      // same mutation as a missing file, with the same repair.
      // どの取得コマンドも通常ファイルを書くので、そのパスにディレクトリがあるのは、ファイルが
      // 削除され別の何かが置かれたことを意味する — ファイルの欠落と同じ変化で、修復も同じ。
      // 【補足】it.skipIf(win32) は Windows では実行しない条件付きテスト（シンボリックリンク等の
      // 挙動が異なるため）。
      const { p, diffPath } = identityRun();
      rmSync(diffPath);
      mkdirSync(diffPath);

      const said = coverageFromTranscripts(p, ENV).selectionDrift;
      expect(said).toMatch(/is no longer a regular file/);
      expect(said).toMatch(/re-capture the diff and re-plan/);
      expect(said).not.toMatch(/may not have moved/);
    },
  );

  it('calls a path with nothing at it gone, however the platform says so', () => {
    // A path THROUGH a regular file is ENOTDIR here and ENOENT on Windows.
    // Either way no file can be there, and the repair is the same.
    // 通常ファイルを*経由する*パスは、ここでは ENOTDIR、Windows では ENOENT になる。
    // いずれにせよそこにファイルは存在しえず、修復も同じ。
    const { p, diffPath } = identityRun();
    const planJson = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(
      p,
      JSON.stringify({
        ...planJson,
        diffPathAbsolute: join(diffPath, 'through-a-file.diff'),
      }),
    );
    utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));

    const said = coverageFromTranscripts(p, ENV).selectionDrift;
    expect(said).toMatch(/is gone/);
    expect(said).toMatch(/re-capture the diff and re-plan/);
  });

  it.skipIf(process.platform === 'win32')(
    'follows a symlink at the diff path to the file it names',
    () => {
      // 【補足】差分パスがシンボリックリンクで、実体の内容が変わっていなければ drift なし（null）。
      const { p, diffPath } = identityRun();
      const real = join(dir, 'real.diff');
      renameSync(diffPath, real);
      symlinkSync(real, diffPath);

      expect(coverageFromTranscripts(p, ENV).selectionDrift).toBeNull();
    },
  );

  it('says so, rather than throwing, when the check itself gives out', () => {
    // A throw out of the coverage walk is a coverage failure, and that caps:
    // a report-only check must not be able to cost a verdict. Whatever goes
    // wrong past the read comes back as a sentence.
    // 網羅の走査から投げられた例外は網羅の失敗であり、上限をかける: 報告専用の検査が判定を
    // 損なうことがあってはならない。読み取り以降で何が失敗しても、1 文として返る。
    // 【補足】vi.spyOn で selectionDrift を例外を投げる実装に差し替えて確かめる。
    const { p } = identityRun();
    const spy = vi
      .spyOn(selectionModule, 'selectionDrift')
      .mockImplementation(() => {
        throw new RangeError('Invalid string length');
      });
    try {
      const r = coverageFromTranscripts(p, ENV);
      expect(r.selectionDrift).toMatch(/could not be checked/);
      expect(r.selectionDrift).toMatch(/re-plan$/);
      expect(r.ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('names a chunk range that is not numbers, and does not throw on it', () => {
    // A parsed plan can hold anything where a line number belongs, and only
    // ids are checked at plan read. 6000 levels of nesting overflow the
    // serialiser the digest uses: thrown from here, a report-only check
    // became a coverage failure that caps.
    // パース済みの計画には、行番号の場所に何でも入りうる。計画読み込み時に検査されるのは ID
    // だけである。6000 段のネストは、ダイジェストが使うシリアライザーをオーバーフローさせる:
    // ここから投げられると、報告専用の検査が上限をかける網羅の失敗になっていた。
    const { p } = identityRun();
    // Spliced in as text: the parser takes any depth, and the serialiser —
    // which is the point — does not, so the fixture cannot be stringified.
    // テキストとして差し込む: パーサーは任意の深さを受け付けるが、シリアライザーは — そこが
    // 要点なのだが — 受け付けないので、フィクスチャを stringify で作ることはできない。
    const planJson = JSON.parse(readFileSync(p, 'utf8'));
    planJson.chunks[1].endLine = 'DEEP';
    const deep = `${'{"a":'.repeat(6000)}1${'}'.repeat(6000)}`;
    writeFileSync(p, JSON.stringify(planJson).replace('"DEEP"', deep));
    utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));

    let said: string | null = null;
    expect(() => {
      said = coverageFromTranscripts(p, ENV).selectionDrift;
    }).not.toThrow();
    expect(said).toMatch(/not a pair of numbers/);
  });

  it.skipIf(process.platform === 'win32')(
    'calls a symlink loop at the path replaced, not unreadable',
    () => {
      // 【補足】自分自身を指すシンボリックリンク（ループ）は「読めない」ではなく「置き換えられた」と報告する。
      const { p, diffPath } = identityRun();
      rmSync(diffPath);
      symlinkSync(diffPath, diffPath);

      const said = coverageFromTranscripts(p, ENV).selectionDrift;
      expect(said).toMatch(/is no longer a regular file/);
      expect(said).toMatch(/re-capture the diff and re-plan/);
    },
  );

  it('names the failure of a read that failed for any other reason', () => {
    // A path Node itself refuses, standing in for the class (EACCES, EIO): a
    // file that is there and cannot be read may not have moved, and the
    // message says which failure it was. Chosen because it is the same on
    // every platform.
    // Node 自身が拒否するパスで、この種類（EACCES、EIO）の代わりにする: 存在するのに読めない
    // ファイルは動いていないかもしれず、メッセージはどの失敗だったかを述べる。どの
    // プラットフォームでも同じなのでこれを選んだ。
    // 【補足】パスに NUL 文字（\u0000）を含めると Node が ERR_INVALID_ARG_VALUE で拒否する。
    const { p, diffPath } = identityRun();
    const planJson = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(
      p,
      JSON.stringify({ ...planJson, diffPathAbsolute: `${diffPath}\u0000x` }),
    );
    utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));

    const said = coverageFromTranscripts(p, ENV).selectionDrift;
    expect(said).toMatch(/could not be read \(ERR_INVALID_ARG_VALUE\)/);
    expect(said).toMatch(/may not have moved/);
    expect(said).not.toMatch(/is gone/);
  });

  it('does not let a path from the plan open a second stderr line', () => {
    // The path is plan JSON, and a plan is a file anything can write.
    // Interpolated raw, a newline in it forged an `ERROR:` line on the
    // channel the orchestrator reads repairs from, and an ESC reached the
    // terminal as an escape sequence. Which branch names the path differs by
    // platform (these characters are not legal in a Windows filename); that
    // it is named inertly must not.
    //
    // 日本語
    // パスは計画の JSON であり、計画は何者でも書けるファイルである。そのまま埋め込むと、
    // パス内の改行がオーケストレーターが修復を読み取るチャネルに偽の `ERROR:` 行を作り、
    // ESC がエスケープシーケンスとして端末に届いた。どの分岐がパスを名指しするかは
    // プラットフォームで異なる（これらの文字は Windows のファイル名として不正）が、
    // 無害化（inert）されて名指しされることは異なってはならない。
    // 【補足】制御文字・改行・双方向テキスト制御文字（U+202E）を含む悪意あるパスで、出力が
    // 1 行に収まり、制御文字を含まず、引用符で囲まれることを確認する（セキュリティ上の検査）。
    const { p } = identityRun();
    const hostile = join(dir, 'x\nERROR forged line\u001b[2K\u202e.diff');
    const planJson = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(
      p,
      JSON.stringify({ ...planJson, diffPathAbsolute: hostile }),
    );
    utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));

    const said = coverageFromTranscripts(p, ENV).selectionDrift;
    // eslint-disable-next-line no-control-regex
    expect(said).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(said?.split('\n')).toHaveLength(1);
    // A bidi override survives JSON quoting and is what `inertPath` is for…
    // 双方向オーバーライド文字は JSON の引用処理を生き残り、`inertPath` はそのためにある…
    expect(said).not.toContain('\u202e');
    // …and the quoting is what keeps prose in a path reading as the path.
    // …そして引用符で囲むことが、パス中の文章をパスとして読ませ続ける。
    expect(said).toMatch(/the diff file at "[^"]*ERROR forged line[^"]*" /);
  });

  // 【補足】10 万文字のパスでも、メッセージは 1000 文字未満に切り詰められる。
  it('does not echo a path of unbounded length', () => {
    const { p } = identityRun();
    const planJson = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(
      p,
      JSON.stringify({
        ...planJson,
        diffPathAbsolute: join(dir, 'a'.repeat(100_000)),
      }),
    );
    utimesSync(p, new Date(2020, 0, 1), new Date(2020, 0, 1));

    const said = coverageFromTranscripts(p, ENV).selectionDrift;
    expect(said).not.toBeNull();
    expect(said!.length).toBeLessThan(1000);
  });

  // 【補足】handler 経由で、drift が `NOTE:` 行として `Coverage:` 要約行の後に出力され、
  // ERROR 行も終了コードの変化も生じないことを確かめる。
  it('prints the drift as a NOTE scoped to the whole report, exit unchanged', () => {
    const { p, diffPath } = identityRun();
    writeFileSync(diffPath, `${diffText}+rewritten after planning\n`);

    const prevDir = process.env['QWEN_CODE_PROJECT_DIR'];
    const prevSession = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_PROJECT_DIR'] = ENV['QWEN_CODE_PROJECT_DIR'];
    process.env['QWEN_CODE_SESSION_ID'] = ENV['QWEN_CODE_SESSION_ID'];
    const prevExit = process.exitCode;
    try {
      vi.mocked(writeStderrLine).mockClear();
      (checkCoverageCommand.handler as (a: Record<string, unknown>) => void)({
        plan: p,
        out: join(dir, 'cov.json'),
      });

      const lines = vi
        .mocked(writeStderrLine)
        .mock.calls.map((c) => String(c[0]));
      const note = lines.find((l) => l.includes('diff file has changed'));
      expect(note).toBeDefined();
      expect(note).toMatch(/^NOTE: /);
      // "The summary line above" has to be true: the NOTE follows it.
      // 「上の要約行」が真でなければならない: NOTE はその後に続く。
      expect(lines.indexOf(note!)).toBeGreaterThan(
        lines.findIndex((l) => l.startsWith('Coverage:')),
      );
      expect(lines.findIndex((l) => l.startsWith('Coverage:'))).not.toBe(-1);
      // The summary fraction above the NOTE is the very number a moved diff
      // qualifies, so the caveat names it rather than only what follows.
      // NOTE の上にある要約の分数こそ、動いた差分が但し書きを付ける数値なので、注意書きは
      // 後に続くものだけでなく、それを名指しする。
      expect(note).toContain('the summary line above');
      expect(lines.some((l) => l.startsWith('ERROR:'))).toBe(false);
      expect(process.exitCode).toBe(prevExit);
    } finally {
      process.exitCode = prevExit;
      if (prevDir === undefined) delete process.env['QWEN_CODE_PROJECT_DIR'];
      else process.env['QWEN_CODE_PROJECT_DIR'] = prevDir;
      if (prevSession === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prevSession;
    }
  });
});
