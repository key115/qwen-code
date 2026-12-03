/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Reproduction for issue #9206 — FAILING on the unfixed tree.
//
// /review: chunk retirement silently does not fire in the reverse-audit loop,
// and cleanup destroys the evidence.
//
// A real round-5 reverse audit (PR #9118, 12 chunks) returned substantive dry
// receipts for four chunks in BOTH rounds 1 and 2; rounds 3, 4 and 5 still
// built auditors for all 12 chunks, no `retirement:` note ever appeared, and
// no diagnostic said which certification condition rejected the receipts. Step 9
// cleanup then deleted the prompt-record directory of the non-converged run,
// making the failure undiagnosable after the fact.
//
// This file pins the two expectations the issue states:
//
//   1. A chunk whose two most recent audits returned substantive dry receipts
//      either RETIRES from round 3 on, or the builder emits a diagnostic naming
//      the certification condition that failed. Silently re-auditing a
//      twice-dry chunk with no word anywhere is the bug. Two receipt shapes a
//      human reader calls "substantive dry" stand in for the destroyed real
//      ones: an English receipt whose separator is a period, and a Chinese
//      receipt whose separator is a full-width comma. Both name what the
//      auditor re-examined; both reproduce the reported symptom end to end on
//      the installed CLI (rounds 3-5 build every chunk, zero notes, zero
//      diagnostics).
//   2. Step 9 cleanup of a NON-CONVERGED run (the loop hit its round cap)
//      must leave the prompt-record directory recoverable, because it is the
//      only place the certification history lives.
//
// 日本語
// issue #9206 の再現テスト。修正前のツリーでは「失敗する」。
//
// /review: 逆監査（reverse-audit）ループでチャンクの退役（retirement）が黙って発動せず、しかも後片付けが証拠を消してしまう。
//
// 実際のラウンド 5 までの逆監査（PR #9118、12 チャンク）では、4 つのチャンクがラウンド 1 と 2 の「両方」で実質的な
// 「指摘なし」の受領文（dry receipt）を返した。それでもラウンド 3・4・5 は 12 チャンクすべてに監査役（auditor）を立て、
// `retirement:` の注記は一度も出ず、どの認定条件が受領文を拒否したかを示す診断もなかった。さらに Step 9 の後片付けが
// 収束しなかった実行のプロンプト記録ディレクトリを削除したので、後から原因を調べることもできなくなった。
//
// このファイルは issue が述べる 2 つの期待を固定する:
//
//   1. 直近 2 回の監査が実質的な指摘なしの受領文を返したチャンクは、ラウンド 3 以降で退役するか、
//      ビルダーが失敗した認定条件を名指しする診断を出す。2 回続けて指摘なしのチャンクを、どこにも何も言わずに
//      黙って再監査するのがバグである。消失した本物の受領文の代わりに、人が読めば「実質的な指摘なし」と呼ぶ
//      2 つの形を使う。区切りがピリオドの英語の受領文と、区切りが全角カンマの中国語の受領文である。どちらも監査役が
//      再確認した内容を述べており、どちらもインストール済みの CLI で報告された症状を端から端まで再現する
//      （ラウンド 3-5 がすべてのチャンクを構築し、注記 0 件、診断 0 件）。
//   2. 収束しなかった実行（ループがラウンド上限に達した）に対する Step 9 の後片付けは、プロンプト記録ディレクトリを
//      復元可能な状態で残さなければならない。認定の履歴が残るのはそこだけだからである。
//
// 【補足】このファイルの役割: 回帰テスト（issue 再現）。前半は agent-prompt.ts の `--role reverse-audit --all-chunks` の
// ハンドラー（agentPromptCommand）を本物のまま実行し、監査役のトランスクリプト（subagents/S1/agent-*.jsonl）を
// 手で書いてラウンドを進め、退役の注記か診断が出ることを確認する（退役判定の本体は lib/retirement.ts・lib/convergence.ts）。
// 後半は cleanup.ts の runCleanup が、収束しなかった実行や中断された実行のプロンプト記録（lib/prompt-record.ts）を保持することを確認する。

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));
// 【補足】標準出力・標準エラー出力の書き込み関数をモックし、ハンドラーの出力をモックの呼び出し履歴から読み取る。
import {
  writeStdoutLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { agentPromptCommand } from './agent-prompt.js';
import {
  findingsPointerOf,
  promptRecordDir,
  readRecordedPrompts,
} from './lib/prompt-record.js';
import {
  DEADLINE_ENV,
  RESERVE_ENV,
  readBudgetStop,
  writeRoundCapStop,
} from './lib/deadline.js';
import { runCleanup } from './cleanup.js';

// 【補足】テスト用の差分計画（plan）。3 つのチャンク（13・14・15）を持つ。13 と 14 は毎回「指摘なし」を返す冷えた（cold）チャンク、
// 15 は毎ラウンド新しい指摘を返す熱い（hot）チャンクとして使う。diffPathAbsolute は監査役が読む差分ファイルの絶対パス。
const PLAN = {
  diffPathAbsolute: '/abs/.qwen/tmp/qwen-review-pr-9206-diff.txt',
  chunks: [
    {
      id: 13,
      startLine: 1,
      endLine: 100,
      lines: 100,
      chars: 4000,
      maxLineChars: 100,
      oversized: false,
      files: [
        { path: 'packages/example/src/part1.ts', newStart: 1, newEnd: 100 },
      ],
    },
    {
      id: 14,
      startLine: 101,
      endLine: 200,
      lines: 100,
      chars: 4000,
      maxLineChars: 100,
      oversized: false,
      files: [
        { path: 'packages/example/src/part2.ts', newStart: 1, newEnd: 100 },
      ],
    },
    {
      id: 15,
      startLine: 201,
      endLine: 300,
      lines: 100,
      chars: 4000,
      maxLineChars: 100,
      oversized: false,
      files: [
        { path: 'packages/example/src/part3.ts', newStart: 1, newEnd: 100 },
      ],
    },
  ],
};

// A substantive dry receipt whose separator is a PERIOD: the phrase, a full
// stop, then the clause naming what was re-examined. A human reader calls this
// a clean all-clear; the classifier's separator class (dash / colon) does not.
// 日本語
// 区切りが「ピリオド」の実質的な指摘なしの受領文: 定型句、終止符、そして再確認した内容を述べる節。
// 人が読めば問題のない「異常なし」だが、分類器の区切り文字クラス（ダッシュ／コロン）はそう判定しない。
const DRY_EN_PERIOD =
  'No new issues were found. Re-walked the retry cap and both changed ' +
  "exports' call sites; every gap I checked was already in the confirmed " +
  'list.';

// A substantive Chinese dry receipt whose separator is a full-width COMMA —
// the most natural zh phrasing. Same shape, same problem.
// 日本語: 区切りが全角「カンマ」の実質的な中国語の指摘なしの受領文。中国語で最も自然な言い回しで、形も問題も同じ。
// 【補足】文字列の中国語は「新しい問題は見つからなかった。再接続の状態機械と変更された 2 つのエクスポートの全呼び出し箇所を見直し、
// 疑わしい点はすべて確認済みリストにあった」という意味。
const DRY_ZH_COMMA =
  '未发现新问题，重新走查了重连状态机与两个已改导出的全部调用点，' +
  '每个疑点都已在确认清单中。';

// The canonical shape the classifier accepts — the wiring control.
// 分類器が受け入れる正規の形。配線が正しいことを確かめる対照群（control）。
const DRY_CANONICAL =
  'No new issues found — re-walked the retry cap and both changed ' +
  "exports' call sites; every gap I checked was already in the confirmed " +
  'list.';

// 【補足】新しい指摘を 1 件見つけた監査役の返答（チャンク 15 用）。**File:** 行の形式で指摘を述べる。
const YIELD =
  'Found one gap the prior rounds missed.\n\n' +
  '- **File:** packages/example/src/part3.ts:12\n' +
  '- **Anchor:** const a = 1\n' +
  '- **Issue:** off-by-one in the retry cap\n' +
  '- **Severity:** Suggestion\n';

describe('issue #9206 — retirement must retire twice-dry chunks, or say why it cannot', () => {
  const dirs: string[] = [];
  let dir: string;
  let plan: string;
  let findings: string;
  let seq = 0;
  // 【補足】SAVED は beforeEach で書き換える環境変数の元の値を保存し、afterEach で復元する（テスト間の環境汚染を防ぐ）。
  const SAVED: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'issue-9206-'));
    dirs.push(dir);
    plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(PLAN));
    // Backdate the plan so every record and transcript this test writes
    // clears the plan-mtime fence, exactly like the scheduler's own tests.
    // 日本語: 計画ファイルの更新時刻を過去にずらし、このテストが書くすべての記録とトランスクリプトが計画の mtime による
    // 境界（fence）を越えるようにする。スケジューラー自身のテストと同じ方法である。
    const old = new Date(2020, 0, 1);
    utimesSync(plan, old, old);
    findings = join(dir, 'findings.md');
    writeFileSync(findings, '');
    for (const k of [
      'QWEN_CODE_PROJECT_DIR',
      'QWEN_CODE_SESSION_ID',
      // The budget gate reads these three straight from process.env on
      // every round admission (#9259): an ambient deadline inherited from
      // a concurrent review makes round admission environment-dependent
      // and fails this suite for reasons that have nothing to do with it.
      // 日本語: 予算の関門はラウンドの受け入れごとにこの 3 つを process.env から直接読む（#9259）。同時に動く別のレビューから
      // 引き継いだ締め切りがあると、ラウンドの受け入れが環境依存になり、このスイートと無関係な理由で失敗する。
      DEADLINE_ENV,
      RESERVE_ENV,
      'QWEN_CODE_MAX_TOOL_CONCURRENCY',
    ]) {
      SAVED[k] = process.env[k];
    }
    process.env['QWEN_CODE_PROJECT_DIR'] = dir;
    process.env['QWEN_CODE_SESSION_ID'] = 'S1';
    delete process.env[DEADLINE_ENV];
    delete process.env[RESERVE_ENV];
    delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
    mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
  });

  afterEach(() => {
    process.exitCode = undefined;
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  /** Run one --all-chunks round through the real handler. */
  // --all-chunks のラウンドを本物のハンドラーで 1 回実行する。
  // 【補足】戻り値は stdout・stderr・stderr(Safe) の出力を連結した文字列。各テストはこの文字列に対して退役の注記や診断を検査する。
  function runRound(round: number): string {
    (writeStdoutLine as unknown as Mock).mockClear();
    (writeStderrLine as unknown as Mock).mockClear();
    // The Safe writer carries the certification diagnostics (#9259) —
    // leaving it out of the round's text makes every `chunk N —` failure
    // line invisible to the assertions below.
    // 日本語: Safe 版の書き込み関数が認定の診断を運ぶ（#9259）。ラウンドの出力からこれを外すと、`chunk N —` の失敗行が
    // 下のアサーションからすべて見えなくなる。
    (writeStderrLineSafe as unknown as Mock).mockClear();
    (agentPromptCommand.handler as (a: unknown) => void)({
      plan,
      role: 'reverse-audit',
      findings,
      'all-chunks': true,
      round,
    });
    const out = (writeStdoutLine as unknown as Mock).mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    const err = (writeStderrLine as unknown as Mock).mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    const safe = (writeStderrLineSafe as unknown as Mock).mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    return `${out}\n${err}\n${safe}`;
  }

  /** The recorded launch prompt for one (round, chunk). */
  // ある（ラウンド、チャンク）について記録された起動プロンプト。
  function recordOf(round: number, chunk: number): string {
    // The exported production reader owns record naming and encoding — a
    // hand-rolled scan here drifts from it silently (the sibling harness
    // in agent-prompt.test.ts calls it for exactly this purpose).
    // 日本語: 記録の命名とエンコードは、エクスポートされた本番の読み取り関数が担う。ここで独自に走査すると黙ってずれていく
    // （agent-prompt.test.ts の兄弟ハーネスもまさにこの目的でそれを呼んでいる）。
    for (const [key, prompt] of readRecordedPrompts(plan)) {
      if (key.startsWith(`reverse-audit--chunk-${chunk}--round-${round}--`)) {
        return prompt;
      }
    }
    throw new Error(`no record for chunk ${chunk} round ${round}`);
  }

  /**
   * Write a harness-shaped transcript: the recorded prompt delivered VERBATIM
   * (with the block separator above it, as the orchestrator pastes it), one
   * successful read of the baked diff window, then the final text. This
   * satisfies pairing, the tool-call bar and the territory bar — whatever
   * fails afterwards fails in the receipt classification the issue suspects.
   *
   * 日本語
   * ハーネスの形をしたトランスクリプトを書く: 記録されたプロンプトを「そのまま」渡し（オーケストレーターが貼り付けるとおり、
   * 上にブロック区切りを付ける）、焼き込まれた差分の範囲を 1 回読み取りに成功し、最後に最終テキストを返す。
   * これでペアリング・ツール呼び出しの基準・担当範囲（territory）の基準を満たすので、その後に失敗するとすれば、
   * issue が疑っている受領文の分類で失敗することになる。
   * 【補足】JSONL の各行は user（プロンプト）→ assistant（functionCall: read_file）→ tool_result（functionResponse）→
   * （任意で findings リストの読み取り）→ assistant（最終テキスト）の順。lib/transcripts.ts が読む形式に合わせている。
   */
  function auditorTranscript(
    launchPrompt: string,
    finalText: string,
    chunk: number,
  ): void {
    const id = `aud-${++seq}`;
    const base = { agentId: id, agentName: 'reverse-audit', sessionId: 'S1' };
    const c = PLAN.chunks.find((x) => x.id === chunk);
    const lines = [
      JSON.stringify({
        ...base,
        type: 'user',
        message: {
          role: 'user',
          parts: [
            { text: `───── auditor — chunk ${chunk} ─────\n\n${launchPrompt}` },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: `${id}-c1`,
                name: 'read_file',
                args: {
                  file_path: PLAN.diffPathAbsolute,
                  offset: (c as { startLine: number }).startLine - 1,
                  limit: (c as { lines: number }).lines,
                },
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
                id: `${id}-c1`,
                name: 'read_file',
                response: { output: 'diff bytes' },
              },
            },
          ],
        },
      }),
    ];
    // A compliant auditor reads the cumulative findings list its prompt
    // points at — the comparison against known findings IS the audit's
    // method, and the dry bar (#9091) refuses a receipt from an auditor
    // that skipped the read.
    // 日本語: 規則に従う監査役は、プロンプトが指す累積の指摘リストを読む。既知の指摘との比較こそが監査の方法であり、
    // 指摘なしの基準（#9091）は、その読み取りを飛ばした監査役の受領文を拒否する。
    const pointer = findingsPointerOf(launchPrompt);
    if (pointer !== null) {
      lines.push(
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: `${id}-c2`,
                  name: 'read_file',
                  args: { file_path: pointer },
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
                  id: `${id}-c2`,
                  name: 'read_file',
                  response: { output: 'findings list' },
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
        message: { role: 'model', parts: [{ text: finalText }] },
      }),
    );
    writeFileSync(
      join(dir, 'subagents', 'S1', `agent-${id}.jsonl`),
      lines.join('\n') + '\n',
    );
  }

  /**
   * Chunk 15's finding, fresh each round (#9259): a fixed `**File:**` line
   * lands on the baked findings list from round 3 on, the return's only
   * FILE_LINE_RE match reads as a quotation of the list, and the "yields
   * every round" control classifies `unknown` instead — emitting the very
   * diagnostic noise this suite exists to catch. Varying the line number
   * keeps every round's finding off the list the round was launched with.
   *
   * 日本語
   * チャンク 15 の指摘をラウンドごとに新しくする（#9259）。`**File:**` 行を固定すると、ラウンド 3 以降は焼き込まれた指摘リストに
   * 載ってしまい、返答中で唯一 FILE_LINE_RE に一致する行がリストからの引用と読まれる。すると「毎ラウンド指摘を出す」対照群が
   * `unknown` と分類され、このスイートが捕まえるべき診断ノイズそのものを出してしまう。行番号を変えることで、
   * 各ラウンドの指摘がそのラウンドの起動時のリストに載らないようにする。
   */
  function yieldFor(round: number): string {
    return YIELD.replace('part3.ts:12', `part3.ts:${round}2`);
  }

  /** Rounds 1-2 with the given receipt for the two cold chunks; 15 yields. */
  // ラウンド 1-2 で、冷えた 2 チャンクには指定した受領文を返し、チャンク 15 は指摘を出す。
  function twiceDry(receipt: string): void {
    for (const round of [1, 2]) {
      runRound(round);
      auditorTranscript(recordOf(round, 13), receipt, 13);
      auditorTranscript(recordOf(round, 14), receipt, 14);
      auditorTranscript(recordOf(round, 15), yieldFor(round), 15);
      // The loop found something every round — grow the list like the real
      // run, so a later round's list holds exactly the earlier rounds'
      // findings and no more.
      // 日本語: ループは毎ラウンド何かを見つけた。本物の実行と同じようにリストを伸ばし、後のラウンドのリストが
      // それ以前のラウンドの指摘をちょうど含み、それ以上は含まないようにする。
      appendFileSync(findings, yieldFor(round));
    }
  }

  /**
   * Whether a round's output says something about chunk `id` — a
   * retirement note naming it, or a certification-failure diagnostic
   * naming it and the fallen bar. One predicate at describe scope
   * (#9272): the two tests below assert on the same oracle, and a
   * production-wording change must not pay a double edit (a stale inline
   * copy reads green while asserting the old wording).
   *
   * 日本語
   * あるラウンドの出力がチャンク `id` について何かを述べているか。それを名指しする退役の注記か、それと落ちた基準を名指しする
   * 認定失敗の診断のいずれか。describe の範囲に述語を 1 つだけ置く（#9272）。下の 2 つのテストは同じ判定基準でアサーションし、
   * 本番の文言を変えたときに 2 箇所の修正が必要になってはならない（古いインラインのコピーは古い文言をアサーションしたまま緑になる）。
   */
  function mentionsChunk(out: string, id: number): boolean {
    return (
      new RegExp(`chunk ${id} — retired`).test(out) ||
      new RegExp(
        `chunk ${id}[^\\n]*(?:certif|receipt|territory|transcript)`,
        'i',
      ).test(out) ||
      new RegExp(
        `(?:certif|receipt|territory|transcript)[^\\n]*chunk ${id}\\b`,
        'i',
      ).test(out)
    );
  }

  it('wiring control: the canonical receipt retires its chunk at round 3', () => {
    // 【補足】対照群: 正規の形の受領文なら、ラウンド 3 で 13・14 が退役し、監査役は 15 の 1 つだけになることを確認する。
    // これが通ることで、ハーネス（トランスクリプトの書き方）自体が正しいことが保証される。
    twiceDry(DRY_CANONICAL);
    const out = runRound(3);
    expect(out).toContain('1 auditors required this round');
    expect(out).toContain('retirement:');
    expect(out).toContain('chunk 13 — retired: dry in rounds 1 and 2');
    expect(out).toContain('chunk 14 — retired: dry in rounds 1 and 2');
  });

  // 【補足】区切りがピリオドの英語・全角カンマの中国語の 2 形について、ラウンド 3 で退役するか診断が出ることを確認する（issue の期待 1）。
  it.each([
    ['an English receipt separated by a period', DRY_EN_PERIOD],
    ['a Chinese receipt separated by a full-width comma', DRY_ZH_COMMA],
  ])(
    'twice-dry chunks with %s retire at round 3 — or the builder says why certification failed',
    (_label, receipt) => {
      twiceDry(receipt);
      const r3 = runRound(3);

      // The reported symptom: rounds 3-5 each built auditors for EVERY chunk,
      // no retirement note ever appeared, and nothing anywhere said which
      // certification condition rejected the receipts. Either outcome the
      // issue expects must show up in the builder's output — PER CHUNK
      // (#9259): a pair-wide existential match lets one chunk's retirement
      // cover the other's silent re-audit, the asymmetric shape real runs
      // show (#9206 hit 4 of 12 chunks, not all).
      //
      // 日本語
      // 報告された症状: ラウンド 3-5 はそれぞれ「すべての」チャンクに監査役を立て、退役の注記は一度も出ず、どの認定条件が受領文を
      // 拒否したかもどこにも示されなかった。issue が期待するどちらの結果も、ビルダーの出力に「チャンクごとに」現れなければならない（#9259）。
      // ペア全体での存在判定だと、一方のチャンクの退役が他方の黙った再監査を覆い隠してしまう。これは本物の実行が示す非対称な形である
      // （#9206 では 12 チャンク中 4 つに起きただけで、全部ではない）。
      for (const id of [13, 14]) {
        // A twice-dry chunk may stay under audit, but never silently: the
        // round-3 output must carry EITHER a retirement note naming it OR a
        // certification-failure diagnostic. Today it carries neither.
        // 日本語: 2 回続けて指摘なしのチャンクが監査に残ってもよいが、黙ってはいけない。ラウンド 3 の出力は、それを名指しする
        // 退役の注記か、認定失敗の診断の「どちらか」を含まなければならない。現状はどちらも含まない。
        expect(mentionsChunk(r3, id)).toBe(true);
      }
    },
  );

  it('the silence is not one round: across rounds 3-5 the twice-dry chunks are retired or diagnosed at least once', () => {
    // 【補足】ラウンド 3 だけでなく 3〜5 を通して、13・14 がそれぞれ少なくとも 1 回は退役または診断されることを確認する。
    twiceDry(DRY_EN_PERIOD);
    const mentioned = new Set<number>();
    for (const round of [3, 4, 5]) {
      const out = runRound(round);
      // Today every one of these reads `3 auditors required this round`.
      // 現状では、どのラウンドも `3 auditors required this round` と出力する。
      for (const id of [13, 14]) {
        if (mentionsChunk(out, id)) mentioned.add(id);
      }
      // The hot control stays honest (#9259): chunk 15's finding is fresh
      // each round, so it classifies yielded and never produces the
      // certifiable-but-never-retiring diagnostic this suite exists to
      // catch — a `chunk 15 —` failure line here is the harness misreading
      // its own control, not production speaking.
      // 日本語: 熱い対照群が正直なままであること（#9259）。チャンク 15 の指摘は毎ラウンド新しいので「指摘あり」と分類され、
      // このスイートが捕まえるべき「認定可能なのに退役しない」診断を出すことはない。ここで `chunk 15 —` の失敗行が出たら、
      // それは本番の出力ではなく、ハーネスが自分の対照群を読み違えていることを意味する。
      expect(out).not.toContain('chunk 15 —');
      // Answer whatever chunks the round actually built, so the next round's
      // schedule reads a complete history — the loop shape of the real run.
      // 日本語: そのラウンドが実際に構築したチャンクすべてに応答し、次のラウンドのスケジュールが完全な履歴を読めるようにする。本物の実行のループの形である。
      // 【補足】matchAll は正規表現のすべての一致を反復する。出力中の「— chunk N ─」見出しから構築されたチャンク ID を取り出す。
      for (const m of out.matchAll(/— chunk (\d+)(?: \(cold check\))? ─/g)) {
        const chunkId = Number(m[1]);
        auditorTranscript(
          recordOf(round, chunkId),
          chunkId <= 14 ? DRY_EN_PERIOD : yieldFor(round),
          chunkId,
        );
      }
      // Grow the list with this round's finding, like the real loop.
      // 本物のループと同じく、このラウンドの指摘でリストを伸ばす。
      appendFileSync(findings, yieldFor(round));
    }
    // Observed today (and on the installed CLI end to end): rounds 3, 4 and 5
    // each built every chunk (`3 auditors required this round` three times)
    // and never said a word about the twice-dry ones. Per chunk (#9259): one
    // chunk's word must not cover the other's silence.
    // 日本語
    // 現状の観測（インストール済み CLI でも端から端まで同じ）: ラウンド 3・4・5 はそれぞれすべてのチャンクを構築し
    // （`3 auditors required this round` が 3 回）、2 回続けて指摘なしのチャンクについて一言も述べなかった。
    // チャンクごと（#9259）: 一方のチャンクについての言及が、他方の沈黙を覆い隠してはならない。
    expect([...mentioned].sort()).toEqual([13, 14]);
  });
});

describe('issue #9206 — Step 9 cleanup must not destroy a non-converged run’s certification history', () => {
  // 【補足】後半: cleanup.ts の runCleanup（Step 9 の後片付け）が、前回の実行・中断された実行の認定履歴（プロンプト記録ディレクトリ）を
  // 消さずに残し、収束した単一の実行の記録は消すことを確認する（issue の期待 2）。各テストは一時ディレクトリへ chdir して実行する。
  let dir: string;
  let savedCwd: string;

  beforeEach(() => {
    (writeStdoutLine as unknown as Mock).mockClear();
    (writeStderrLine as unknown as Mock).mockClear();
    dir = mkdtempSync(join(tmpdir(), 'issue-9206-cleanup-'));
    savedCwd = process.cwd();
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(savedCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  it('a previous run\u2019s marked stop survives a retry at the same plan path (#9206)', () => {
    // Run A stops without converging (cap marker written) and is killed
    // before Step 9; the CI retry re-captures the plan at the SAME path,
    // so the plan's fresh mtime fences run A's marker out of the
    // verdict-oriented reader. Retention must not key on that fence — the
    // marker is exactly the evidence it exists to keep — or the sweep
    // deletes run A's history with no Kept line: the evidence loss this
    // issue reports, recurring for the killed-run shape.
    //
    // 日本語
    // 実行 A は収束せずに停止し（上限マーカーを書く）、Step 9 の前に強制終了される。CI の再試行は「同じ」パスに計画を取り込み直すので、
    // 計画の新しい mtime が、判定用の読み取り関数から実行 A のマーカーを締め出してしまう。保持判断はその境界をキーにしてはならない
    // （マーカーこそ保持すべき証拠である）。さもないと後片付けは Kept 行を出さずに実行 A の履歴を削除する。これがこの issue の報告する
    // 証拠の消失であり、強制終了された実行の形で再発する。
    mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
    const planPath = join(
      dir,
      '.qwen',
      'tmp',
      'qwen-review-pr-9206-fetch.json',
    );
    writeFileSync(planPath, JSON.stringify({ prNumber: '9206' }));
    const recordDir = promptRecordDir(planPath);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(
      join(recordDir, 'reverse-audit--chunk-1--round-1--abc123.txt'),
      'a recorded launch prompt — the certification history',
    );
    writeRoundCapStop(planPath, 5, 6);
    // The retry's fresh capture dates the plan AFTER run A's marker.
    // 再試行の新しい取り込みにより、計画の日時が実行 A のマーカーより「後」になる。
    const fresh = new Date(Date.now() + 60 * 60 * 1000);
    utimesSync(planPath, fresh, fresh);
    expect(readBudgetStop(planPath)).toBeNull(); // fenced out — verdict side （境界の外に締め出される。判定側の挙動）

    runCleanup('pr-9206');

    expect(existsSync(recordDir)).toBe(true);
  });

  it('a killed run\u2019s marker-LESS record directory survives too (#9206)', () => {
    // A loop killed mid-round stops without converging and leaves NO
    // marker — only refusals (round cap, budget) write one. Its records
    // predate the retry's plan capture and are the only certification
    // history of the killed run; the sweep must keep them on that signal
    // alone.
    // 日本語
    // ラウンドの途中で強制終了されたループは収束せずに止まり、マーカーを「残さない」（マーカーを書くのは拒否時、つまりラウンド上限と予算だけ）。
    // その記録は再試行時の計画の取り込みより古く、強制終了された実行の唯一の認定履歴なので、後片付けはその信号だけで保持しなければならない。
    mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
    const planPath = join(
      dir,
      '.qwen',
      'tmp',
      'qwen-review-pr-9206-fetch.json',
    );
    writeFileSync(planPath, JSON.stringify({ prNumber: '9206' }));
    const recordDir = promptRecordDir(planPath);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(
      join(recordDir, 'reverse-audit--chunk-1--round-1--abc123.txt'),
      'a recorded launch prompt — the certification history',
    );
    // The retry's fresh capture dates the plan after run A's records.
    // 再試行の新しい取り込みにより、計画の日時が実行 A の記録より後になる。
    const fresh = new Date(Date.now() + 60 * 60 * 1000);
    utimesSync(planPath, fresh, fresh);

    runCleanup('pr-9206');

    expect(existsSync(recordDir)).toBe(true);
  });

  it('a marker-less kept directory survives a SECOND cleanup once its plan is swept (#9213)', () => {
    // The first cleanup keeps the killed run's record directory but sweeps
    // the plan file beside it (retention only preserves the -prompts
    // entry). A second cleanup before the evidence is examined then finds
    // no marker and an unstatable plan — runEpochMs reads -Infinity, the
    // mtime comparison computes false — and silently deletes the directory
    // the first cleanup explicitly kept. A record directory whose plan is
    // gone is itself the retained shape: keep it.
    // 日本語
    // 1 回目の後片付けは強制終了された実行の記録ディレクトリを残すが、その横の計画ファイルは削除する（保持は -prompts のエントリだけを守る）。
    // 証拠を調べる前に 2 回目の後片付けを行うと、マーカーはなく計画も stat できない。runEpochMs は -Infinity を返し、mtime の比較は
    // false になり、1 回目が明示的に残したディレクトリを黙って削除していた。計画が消えた記録ディレクトリは、それ自体が保持すべき形なので残す。
    mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
    const planPath = join(
      dir,
      '.qwen',
      'tmp',
      'qwen-review-pr-9206-fetch.json',
    );
    const recordDir = promptRecordDir(planPath);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(
      join(recordDir, 'reverse-audit--chunk-1--round-1--abc123.txt'),
      'a recorded launch prompt — the certification history',
    );
    writeFileSync(planPath, JSON.stringify({ prNumber: '9206' }));
    const fresh = new Date(Date.now() + 60 * 60 * 1000);
    utimesSync(planPath, fresh, fresh);

    runCleanup('pr-9206');
    expect(existsSync(recordDir)).toBe(true);
    expect(existsSync(planPath)).toBe(false);

    (writeStdoutLine as unknown as Mock).mockClear();
    runCleanup('pr-9206');

    expect(existsSync(recordDir)).toBe(true);
    const out = (writeStdoutLine as unknown as Mock).mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(out).toContain('Kept');
  });

  it('one unstatable record entry does not veto the previous-run evidence (#9213)', () => {
    // Retention is existential — ANY file older than the plan — but the
    // scan wrapped every stat in ONE try/catch, so a single broken entry
    // (a vanished file, a planted broken symlink) aborted the walk and
    // swept the older evidence beside it. `a-broken-symlink` sorts before
    // the record, so the old code hit the throw first.
    // 日本語
    // 保持は存在判定である（計画より古いファイルが「1 つでも」あれば保持）。しかし走査はすべての stat を「1 つの」try/catch で囲んでいたので、
    // 壊れたエントリが 1 つ（消えたファイル、仕込まれた壊れたシンボリックリンク）あるだけで走査が中断し、横にある古い証拠を削除していた。
    // `a-broken-symlink` は記録より前にソートされるので、古いコードはまず例外に当たっていた。
    mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
    const planPath = join(
      dir,
      '.qwen',
      'tmp',
      'qwen-review-pr-9206-fetch.json',
    );
    const recordDir = promptRecordDir(planPath);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(
      join(recordDir, 'reverse-audit--chunk-1--round-1--abc123.txt'),
      'a recorded launch prompt — the certification history',
    );
    symlinkSync(
      join(dir, 'does-not-exist'),
      join(recordDir, 'a-broken-symlink'),
    );
    writeFileSync(planPath, JSON.stringify({ prNumber: '9206' }));
    const fresh = new Date(Date.now() + 60 * 60 * 1000);
    utimesSync(planPath, fresh, fresh);

    runCleanup('pr-9206');

    expect(existsSync(recordDir)).toBe(true);
  });

  it('records NEWER than the plan are this run\u2019s — a single run still sweeps (#9213)', () => {
    // The negative direction of the mtime signal: only records OLDER than
    // the plan are a previous run's. A converged single run writes its
    // records after the capture and leaves no marker — its history earned
    // nothing, and the sweep takes it. Pinning the comparison keeps a
    // `<` \u2192 `!==` mutant (retain a converged run's own records forever,
    // under a false Kept claim) from shipping green.
    // 日本語
    // mtime の信号の逆方向: 計画より「古い」記録だけが前回の実行のものである。収束した単一の実行は取り込み後に記録を書き、
    // マーカーを残さない。その履歴は何も残す理由がなく、後片付けはそれを削除する。比較を固定することで、`<` を `!==` に変える
    // 変異（mutant）（収束した実行自身の記録を、誤った Kept の主張のもとで永久に保持する）が緑のまま出荷されるのを防ぐ。
    mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
    const planPath = join(
      dir,
      '.qwen',
      'tmp',
      'qwen-review-pr-9206-fetch.json',
    );
    writeFileSync(planPath, JSON.stringify({ prNumber: '9206' }));
    const recordDir = promptRecordDir(planPath);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(
      join(recordDir, 'reverse-audit--chunk-1--round-1--abc123.txt'),
      'this run\u2019s own record',
    );

    runCleanup('pr-9206');

    expect(existsSync(recordDir)).toBe(false);
  });

  it('a non-converged run (round cap hit) keeps its prompt-record directory', () => {
    // The real run's shape: the loop never converged and hit the 5-round cap,
    // so the builder wrote its round-cap stop marker INSIDE the record dir.
    // 日本語: 本物の実行の形。ループは収束せずラウンド上限 5 に達したので、ビルダーはラウンド上限の停止マーカーを記録ディレクトリの「中」に書いた。
    mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
    const planPath = join(
      dir,
      '.qwen',
      'tmp',
      'qwen-review-pr-9206-fetch.json',
    );
    writeFileSync(planPath, JSON.stringify({ prNumber: '9206' }));
    const recordDir = promptRecordDir(planPath);
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(
      join(recordDir, 'reverse-audit--chunk-1--round-1--abc123.txt'),
      'a recorded launch prompt — the certification history',
    );
    writeRoundCapStop(planPath, 5, 6);
    expect(readBudgetStop(planPath)?.cause).toBe('round-cap');

    runCleanup('pr-9206');

    // Expected (issue #9206): a non-converged run keeps the record directory
    // (or a copy beside the saved report) so the no-retirement loop can be
    // diagnosed. Observed: cleanup deletes it unconditionally — the same
    // `Removed temp file: …-fetch-prompts` that destroyed the PR #9118
    // evidence.
    // 日本語
    // 期待（issue #9206）: 収束しなかった実行は記録ディレクトリ（または保存済みレポートの横のコピー）を残し、退役しないループを
    // 診断できるようにする。観測: 後片付けは無条件に削除していた。PR #9118 の証拠を消したのと同じ `Removed temp file: …-fetch-prompts` である。
    expect(existsSync(recordDir)).toBe(true);
  });
});
