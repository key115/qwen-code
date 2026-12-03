/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { scheduleReverseAuditRound } from './retirement.js';
import { appendRunSession, recordResume } from './run-ledger.js';
import {
  findingsPointerOf,
  briefPath,
  promptRecordDir,
  recordPrompt,
  writeFindingsFile,
} from './prompt-record.js';
import { REVERSE_AUDIT_EXAMPLE_RECEIPT } from './agent-briefs.js';

// Direct unit coverage for the scheduler's own rules — the classifier's
// thresholds, the outcome merge, the injective guard and the parity rules —
// driving `scheduleReverseAuditRound` over synthetic histories instead of
// the full command handler. The handler tests exercise the same module end
// to end; this file is where a guard wired in the wrong direction fails
// loudly at the level it lives at.
//
// 日本語
// スケジューラー自身の規則（分類器のしきい値、結果（outcome）のマージ、単射性のガード、偶奇の規則）を直接単体テストする。
// コマンドハンドラー全体ではなく、合成した履歴に対して `scheduleReverseAuditRound` を動かす。
// ハンドラーのテストも同じモジュールを端から端まで通すが、ガードの向きを逆に配線してしまった場合に、
// そのガードが実装されている層で大きく失敗させるのがこのファイルの役目である。
//
// 【補足】このファイルの役割: retirement.ts の scheduleReverseAuditRound()（逆監査ループで各ラウンドに
// どのチャンクの監査担当を起動するかを決めるスケジューラー）の単体テスト。本番では agent-prompt.ts から呼ばれる。
// テストは一時ディレクトリに計画ファイル（plan.json）を置き、prompt-record.ts の recordPrompt() で
// 「CLI が作成したプロンプトの記録」を、transcript() ヘルパーで「ハーネスが書くサブエージェントの実行記録（JSONL）」を
// 合成し、その組み合わせからスケジュール（due / narrowed / coldChecks / skipped / converged / diagnostics）を検証する。
// 主な観点: (1) 連続 2 回 dry のチャンクの引退と 1 ラウンドおきの冷えた確認（cold check）、
// (2) 修正監査姿勢での delta 以外のチャンクの絞り込み（narrowed, #10104/#10136）、
// (3) 記録の欠落・改変・複数ブロックの起動など「証明できないものは監査を続ける」方向に倒れること。
// 環境変数 QWEN_CODE_PROJECT_DIR / QWEN_CODE_SESSION_ID で、トランスクリプトの置き場所とセッションを差し替えている。

// 【補足】監査担当の最終応答の代表例。DRY ＝何をどう見直したかを述べた中身のある「問題なし」受領文、
// WHIFF ＝中身のない空振りの応答（dry とは認証されない）、YIELD ＝指摘（File/Anchor/Issue/Severity）を 1 件提出した応答。
const DRY =
  'No new issues found — re-walked the whole territory, the retry cap and ' +
  "both changed exports' call sites; every gap I checked was already in " +
  'the confirmed list.';
const WHIFF = 'No issues found.';
const YIELD =
  'Found one gap the prior rounds missed.\n\n' +
  '- **File:** packages/cli/src/commands/review/x.test.ts:12\n' +
  '- **Anchor:** const a = 1\n' +
  '- **Issue:** off-by-one in the retry cap\n' +
  '- **Severity:** Suggestion\n';

describe('scheduleReverseAuditRound — the scheduler on its own', () => {
  let dir: string;
  let plan: string;
  let diff: string;
  let seq = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'retirement-'));
    plan = join(dir, 'plan.json');
    writeFileSync(plan, '{}');
    // Backdate the plan so every transcript this test writes counts as
    // newer — the same mtime fence the scheduler applies against a previous
    // review's agents in the same session.
    // 計画ファイルの日時を過去に戻し、このテストが書くすべてのトランスクリプトが計画より新しいとみなされるようにする。
    // スケジューラーが同じセッション内の前回のレビューのエージェントを除外するのに使う、mtime（更新時刻）の柵と同じもの。
    // 【補足】QWEN_CODE_PROJECT_DIR と QWEN_CODE_SESSION_ID は、トランスクリプト読み取り（transcripts.ts）が
    // <プロジェクト>/subagents/<セッション ID>/ を探す場所を決める。afterEach で必ず消して他テストへの漏れを防ぐ。
    const old = new Date(2020, 0, 1);
    utimesSync(plan, old, old);
    diff = join(dir, 'diff.txt');
    process.env['QWEN_CODE_PROJECT_DIR'] = dir;
    process.env['QWEN_CODE_SESSION_ID'] = 'S1';
    mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_PROJECT_DIR'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Record a built (chunk, round) prompt the way the builder does. The role
   * id is stapled onto the body because the real builder always emits it —
   * the identity line and the brief path both carry `reverse-audit` — and
   * the scheduler's cheap transcript pre-filter keys on it: a synthetic
   * launch without it is dropped before the pairing walk.
   *
   * 日本語
   * 作成した（チャンク, ラウンド）のプロンプトを、作成側（builder）と同じ方法で記録する。本文にロール ID を付けているのは、
   * 本物の作成側が必ずそれを出力し（識別行と指示書のパスの両方に `reverse-audit` が入る）、スケジューラーの安価な
   * トランスクリプト事前フィルターがそれを手がかりにするから: それを持たない合成の起動は、対応付けの走査の前に捨てられる。
   *
   * 【補足】キーの形式は `reverse-audit--chunk-<n>--round-<k>--<digest>`。digest は指摘一覧のダイジェストを模したもので、
   * 同じラウンドの再作成（rebuild）やマージの有無をテストで表現するために値を変える。戻り値は起動プロンプトとして transcript() に渡す。
   */
  function record(
    round: number,
    chunk: number,
    body: string,
    digest = 'abc123',
  ): string {
    const prompt = `reverse-audit ${body}`;
    recordPrompt(
      plan,
      `reverse-audit--chunk-${chunk}--round-${round}--${digest}`,
      prompt,
    );
    return prompt;
  }

  /** Where `record` put a key's file — for tests that backdate one. （`record` があるキーのファイルを置いた場所。日時を戻したり削除したりするテスト用。） */
  function recordFile(round: number, chunk: number, digest: string): string {
    return join(
      promptRecordDir(plan),
      `${encodeURIComponent(`reverse-audit--chunk-${chunk}--round-${round}--${digest}`)}.txt`,
    );
  }

  /**
   * Write a transcript the way the harness writes one: launch prompt first,
   * then `calls` successful reads of `filePath` (the diff unless told
   * otherwise), then the final text. `calls: 0` is the whiff shape — prose
   * and nothing else.
   *
   * 日本語
   * ハーネスと同じ形でトランスクリプトを書く: 最初に起動プロンプト、次に `filePath`（指定がなければ差分）を成功裏に読んだ
   * 呼び出しを `calls` 回、最後に最終テキスト。`calls: 0` は空振り（whiff）の形で、文章だけで他に何もない。
   *
   * 【補足】1 行 1 JSON（JSONL）で、type が user / assistant / tool_result の行を並べる。functionCall / functionResponse は
   * Gemini 形式の部品で、スケジューラーは「差分を実際に読んだか（テリトリーを開いたか）」をこの記録から判定する。
   * 書き出し先は subagents/S1/agent-<id>.jsonl で、戻り値のパスは日時を変えたい（utimesSync）テストが使う。
   */
  function transcript(
    launchPrompt: string,
    finalText: string,
    calls = 1,
    filePath: string = diff,
    offset = 0,
    limit = 100,
  ): string {
    const id = `aud-${++seq}`;
    const base = {
      agentId: id,
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    const lines = [
      JSON.stringify({
        ...base,
        type: 'user',
        message: { role: 'user', parts: [{ text: launchPrompt }] },
      }),
    ];
    for (let i = 0; i < calls; i++) {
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
                  args: { file_path: filePath, offset, limit },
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
                  response: { output: 'diff bytes' },
                },
              },
            ],
          },
        }),
      );
    }
    // A compliant auditor reads the cumulative findings list its prompt
    // points at — the comparison against known findings IS the audit's
    // method, and the scheduler now refuses receipts from an auditor that
    // skipped it. Modeled by default, like the brief-opens elsewhere; a test
    // that wants a skipping auditor writes its own transcript.
    // 規則に従う監査担当は、プロンプトが指す累積の指摘一覧を読む。既知の指摘との比較こそが監査の方法であり、
    // スケジューラーはそれを省いた監査担当の受領文を受け付けなくなった。他所での指示書を開く動作と同様に既定でこれを模倣する。
    // 読み飛ばす監査担当を試したいテストは、自分でトランスクリプトを書く。
    // 【補足】findingsPointerOf() はプロンプト中の指摘一覧ファイルへのポインタ（read_file 行）を取り出す。無ければ null。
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
                  name: 'read_file',
                  response: { output: 'the cumulative list' },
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
    const file = join(dir, 'subagents', 'S1', `agent-${id}.jsonl`);
    writeFileSync(file, lines.join('\n') + '\n');
    return file;
  }

  // 【補足】絞り込みの文脈（narrowing）なしで、既定のチャンク 13〜15 についてスケジュールを求める短縮形。
  function schedule(round: number, chunks = [13, 14, 15]) {
    return scheduleReverseAuditRound(plan, chunks, round, process.env, diff);
  }

  /** Two dry rounds answered honestly, one transcript per record. （正直に応答した dry のラウンドを 2 回分。記録 1 件につきトランスクリプト 1 件。） */
  function dryTwice(chunks: number[]): void {
    for (const r of [1, 2]) {
      for (const c of chunks) {
        transcript(record(r, c, `chunk ${c} round ${r} territory walk`), DRY);
      }
    }
  }

  // 【補足】ラウンド 1・2 は各チャンクの実績を作る段階なので、履歴を読まずに全チャンクを対象にすることを検証する。
  it('rounds 1 and 2 fan out to every chunk, reading no history', () => {
    expect(schedule(1)).toEqual({
      due: [13, 14, 15],
      coldChecks: [],
      skipped: [],
      narrowed: [],
      converged: false,
      // No history yet — nothing is certifiable, so nothing is diagnosed.
      // まだ履歴がないので何も認証できず、したがって何も診断しない。
      diagnostics: [],
    });
    expect(schedule(2).due).toEqual([13, 14, 15]);
  });

  // 【補足】修正監査姿勢の絞り込み（#10104）の基本形: delta 以外で最新が dry のチャンクだけを外し、
  // 指摘ありや不明（unknown）のチャンクは残すことを検証する。
  it('posture narrowing drops a dry non-delta chunk, keeps yields and unknowns (#10104)', () => {
    // Delta territory: 13. 14 and 15 are interaction-only chunks.
    // delta のテリトリーは 13。14 と 15 は相互作用だけのチャンク。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), YIELD);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY);
    transcript(record(1, 14, 'chunk 14 round 1 territory walk'), DRY);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk'), DRY);
    transcript(record(1, 15, 'chunk 15 round 1 territory walk'), DRY);
    transcript(record(2, 15, 'chunk 15 round 2 territory walk'), YIELD);
    record(1, 16, 'chunk 16 round 1 territory walk'); // no transcript: unknown （トランスクリプトなし: unknown）
    record(2, 16, 'chunk 16 round 2 territory walk');

    const r3 = scheduleReverseAuditRound(
      plan,
      [13, 14, 15, 16],
      3,
      process.env,
      diff,
      { deltaChunkIds: new Set([13]) },
    );
    // 13 is delta and keeps the ordinary rules (yield+dry: hot). 14 is
    // non-delta with a dry latest audit: narrowed out, no cold check. 15
    // yielded last wave: due. 16 never certified anything: fails toward
    // auditing, due.
    // 13 は delta なので通常の規則に従う（指摘あり＋dry で熱い）。14 は delta 以外で最新の監査が dry なので外され、
    // 冷えた確認もない。15 は直前のウェーブで指摘を出したので対象。16 は何も認証していないので監査側に倒れて対象。
    expect(r3.due).toEqual([13, 15, 16]);
    expect(r3.narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
    expect(r3.coldChecks).toEqual([]);
    expect(r3.converged).toBe(false);
  });

  it('one dry launch narrows a non-delta chunk that YIELDED the launch before (#10136 R1-4)', () => {
    // The distinguishing fixture: chunk 14's convergence pair yielded (round
    // 2) and round 3 returned a substantive dry receipt. Round 3 was built
    // after the pair's findings merged — the loop merges before every round
    // build — so its single dry receipt prices the non-delta chunk out of
    // the wave. Ordinary retirement needs two dry audits after the yield and
    // keeps it hot; delta chunk 13 with the same history stays hot — the
    // narrowing never touches a delta territory.
    // 区別のための前提データ: チャンク 14 の収束ペアは指摘を出し（ラウンド 2）、ラウンド 3 は中身のある dry 受領文を返した。
    // ラウンド 3 はペアの指摘がマージされた後に作られた（ループは各ラウンドの作成前にマージする）ので、その 1 回の dry 受領文で
    // delta 以外のチャンクはウェーブから外れる。通常の引退には指摘の後に 2 回の dry 監査が必要で熱いままになる。
    // 同じ履歴の delta チャンク 13 は熱いまま。絞り込みは delta のテリトリーには決して触れない。
    for (const c of [13, 14]) {
      transcript(record(1, c, `chunk ${c} round 1 territory walk`, 'b1'), DRY);
      transcript(
        record(2, c, `chunk ${c} round 2 territory walk`, 'b1'),
        YIELD,
      );
      transcript(record(3, c, `chunk ${c} round 3 territory walk`, 'b2'), DRY);
    }

    const r4 = scheduleReverseAuditRound(plan, [13, 14], 4, process.env, diff, {
      deltaChunkIds: new Set([13]),
    });
    expect(r4.due).toEqual([13]);
    expect(r4.narrowed).toEqual([{ chunkId: 14, dryRound: 3 }]);
    expect(r4.coldChecks).toEqual([]);
    // Without the narrowing context the same history keeps BOTH hot — the
    // one-launch bar is the posture's alone.
    // 絞り込みの文脈がなければ、同じ履歴でも両方とも熱いまま。「1 回の起動で十分」という基準は修正監査姿勢だけのもの。
    const plain = scheduleReverseAuditRound(
      plan,
      [13, 14],
      4,
      process.env,
      diff,
    );
    expect(plain.due).toEqual([13, 14]);
    expect(plain.narrowed).toEqual([]);
  });

  it('the convergence pair is ONE launch — its dry member never narrows beside a non-dry partner (#10136 R20-3 round 24)', () => {
    // Rounds 1 and 2 are built together against one findings list, so round
    // 2's dry receipt was built before round 1's findings entered it —
    // whatever that list's bytes or rendering say. Each member here ran on
    // a DIFFERENT digest (tags cleared between the two builds): the shape
    // the list-reading arms used to rule fresh on, until a misreading of the
    // list granted the narrowing. Chunk 14's partner yielded, chunk 15's
    // never certified; chunk 13's whole pair is dry and narrows.
    // ラウンド 1 と 2 は 1 つの指摘一覧に対して同時に作られるので、ラウンド 2 の dry 受領文は、一覧のバイト列や表示が何を示そうと、
    // ラウンド 1 の指摘が一覧に入る前に作られたものである。ここでは各メンバーが別々のダイジェストで実行された（2 回の作成の間でタグが消えた）。
    // これは一覧を読む分岐が「新しい」と判定していた形で、一覧の読み違いが絞り込みを許してしまっていた。
    // チャンク 14 の相方は指摘を出し、チャンク 15 の相方は認証されなかった。チャンク 13 はペア全体が dry なので外れる。
    // 【補足】つまり収束ペアは 1 つの起動として扱い、ペアの両方が dry のときだけ絞り込みの対象にする。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk', 'a1'), DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk', 'a2'), DRY);
    transcript(record(1, 14, 'chunk 14 round 1 territory walk', 'a1'), YIELD);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk', 'a2'), DRY);
    record(1, 15, 'chunk 15 round 1 territory walk', 'a1'); // no transcript （トランスクリプトなし）
    transcript(record(2, 15, 'chunk 15 round 2 territory walk', 'a2'), DRY);

    const r3 = scheduleReverseAuditRound(
      plan,
      [13, 14, 15],
      3,
      process.env,
      diff,
      { deltaChunkIds: new Set([99]) },
    );
    expect(r3.due).toEqual([14, 15]);
    expect(r3.narrowed).toEqual([{ chunkId: 13, dryRound: 2 }]);
    expect(r3.converged).toBe(false);
  });

  it('a dry launch built on an unmerged round’s very list bytes does not narrow (#10136)', () => {
    // Order is the bar, and the loop merges before every build — but a later
    // launch whose findings digest is also an earlier non-dry round's says
    // that merge never ran. Chunk 14's pair yielded in round 2 under digest
    // feed01 and round 3 was built on feed01 again; chunk 15's round 2 never
    // certified, same bytes. Chunk 13 is the control: the same history under
    // a list the merge changed.
    // 順序が基準であり、ループは各作成の前にマージする。しかし後の起動の指摘ダイジェストが、dry でない以前のラウンドのものと
    // 同じなら、そのマージは実行されなかったことになる。チャンク 14 のペアはダイジェスト feed01 でラウンド 2 に指摘を出し、
    // ラウンド 3 もまた feed01 で作られた。チャンク 15 のラウンド 2 は認証されず、同じバイト列。チャンク 13 は対照群で、
    // 同じ履歴だがマージで変化した一覧を使っている。
    // 【補足】ダイジェスト＝指摘一覧ファイルの内容のハッシュ。同じダイジェストのまま次のラウンドが作られた＝マージが走っていない証拠。
    for (const c of [13, 14, 15]) {
      transcript(
        record(1, c, `chunk ${c} round 1 territory walk`, 'feed00'),
        DRY,
      );
    }
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk', 'feed01'),
      YIELD,
    );
    transcript(record(3, 13, 'chunk 13 round 3 territory walk', 'feed02'), DRY);
    transcript(
      record(2, 14, 'chunk 14 round 2 territory walk', 'feed01'),
      YIELD,
    );
    transcript(record(3, 14, 'chunk 14 round 3 territory walk', 'feed01'), DRY);
    record(2, 15, 'chunk 15 round 2 territory walk', 'feed01'); // no transcript （トランスクリプトなし）
    transcript(record(3, 15, 'chunk 15 round 3 territory walk', 'feed01'), DRY);

    const r4 = scheduleReverseAuditRound(
      plan,
      [13, 14, 15],
      4,
      process.env,
      diff,
      { deltaChunkIds: new Set([99]) },
    );
    expect(r4.due).toEqual([14, 15]);
    expect(r4.narrowed).toEqual([{ chunkId: 13, dryRound: 3 }]);
    expect(r4.converged).toBe(false);
  });

  it('a PARTIAL merge — one sibling merged, one return dropped — still refuses the narrowing (#10136 R26-1)', () => {
    // `unmerged`'s byte comparison detects a TOTAL merge skip; a partial
    // one always changes the bytes, so the tripwire stays false. The
    // witness reads the list the dry launch was built from: chunk 14's
    // round-2 yield filed `**File:** src/pay.ts:42`, the round-3 launch's
    // list carries chunk 13's filing but NOT that line, so the merge
    // between them dropped chunk 14's return — and the narrowing is
    // refused. Refusal only, never a grant: a misread keeps the chunk hot.
    // `unmerged` のバイト比較が検出するのはマージの「全面的な」スキップ。部分的なスキップは必ずバイト列を変えるので、この仕掛けは false のまま。
    // 証人（witness）は dry の起動が作られた元の一覧を読む: チャンク 14 のラウンド 2 の指摘は `**File:** src/pay.ts:42` を提出したが、
    // ラウンド 3 の起動の一覧はチャンク 13 の提出は含むのにその行を含まない。つまりその間のマージがチャンク 14 の戻り値を落としたので、
    // 絞り込みは拒否される。拒否するだけで許可には使わない: 読み違えてもチャンクは熱いまま残る。
    // 【補足】writeFindingsFile() で「ラウンド 3 が作られた元の一覧」を直接置き、部分マージの状況を再現している。
    const YIELD_PAY =
      'Found one gap the prior rounds missed.\n\n' +
      '- **File:** src/pay.ts:42\n' +
      '- **Anchor:** const a = 1\n' +
      '- **Issue:** double charge\n' +
      '- **Severity:** Critical\n';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk', 'feed00'), DRY);
    transcript(record(1, 14, 'chunk 14 round 1 territory walk', 'feed00'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk', 'feed01'),
      YIELD,
    );
    transcript(
      record(2, 14, 'chunk 14 round 2 territory walk', 'feed01'),
      YIELD_PAY,
    );
    // The list round 3 was built from: chunk 13's filing merged, chunk
    // 14's dropped — the partial merge.
    // ラウンド 3 が作られた元の一覧: チャンク 13 の提出はマージされ、チャンク 14 のものは落ちた（部分マージ）。
    writeFindingsFile(plan, 'reverse-audit--round-3--feed02', YIELD);
    transcript(record(3, 13, 'chunk 13 round 3 territory walk', 'feed02'), DRY);
    transcript(record(3, 14, 'chunk 14 round 3 territory walk', 'feed02'), DRY);

    const r4 = scheduleReverseAuditRound(plan, [13, 14], 4, process.env, diff, {
      deltaChunkIds: new Set([13]),
    });
    expect(r4.narrowed).toEqual([]);
    expect(r4.due).toEqual([13, 14]);
    expect(r4.converged).toBe(false);
    // The control from the witness: the same history with the round-3 list
    // carrying BOTH filings narrows chunk 14 exactly as before — the
    // witness refuses only on evidence of the drop.
    // 証人に対する対照: 同じ履歴でもラウンド 3 の一覧が両方の提出を含めば、従来どおりチャンク 14 は外れる。
    // 証人が拒否するのは、落ちたという証拠があるときだけ。
    writeFindingsFile(
      plan,
      'reverse-audit--round-3--feed02',
      `${YIELD}${YIELD_PAY}`,
    );
    const r4b = scheduleReverseAuditRound(
      plan,
      [13, 14],
      4,
      process.env,
      diff,
      { deltaChunkIds: new Set([13]) },
    );
    expect(r4b.due).toEqual([13]);
    expect(r4b.narrowed).toEqual([{ chunkId: 14, dryRound: 3 }]);
  });

  it('a non-delta chunk with NO audit history stays in the wave (#10136)', () => {
    // The `latest !== undefined` arm alone keeps such a chunk hot: no
    // receipt at all is not a dry receipt. Chunk 17 has no record in
    // rounds 1-2; it is due at round 3, not narrowed, beside a narrowed
    // sibling that holds its single dry receipt.
    // `latest !== undefined` の分岐だけで、このようなチャンクは熱いまま残る: 受領文がまったくないことは dry の受領文ではない。
    // チャンク 17 はラウンド 1〜2 に記録がない。dry 受領文を持って外される隣のチャンクの横で、ラウンド 3 では外されず対象になる。
    transcript(record(1, 14, 'chunk 14 round 1 territory walk', 'd1'), DRY);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk', 'd2'), DRY);
    const r3 = scheduleReverseAuditRound(plan, [14, 17], 3, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r3.due).toEqual([17]);
    expect(r3.narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
    expect(r3.converged).toBe(false);
  });

  it('the list-bytes tripwire reads only rounds not dry in every member (#10136)', () => {
    // A dry round leaves the cumulative list unchanged, so a later launch on
    // the same bytes is the ordinary case, not a skipped merge: chunk 14's
    // round 3 was dry in every member and must not hold its round-4
    // narrowing. Chunk 15's round 3 folded dry beside an uncertified
    // rebuild — a member that may have filed what never merged — and round 4
    // was built on round 3's bytes, so the tripwire holds that chunk.
    // dry のラウンドは累積の一覧を変えないので、後の起動が同じバイト列なのは通常のことで、マージのスキップではない:
    // チャンク 14 のラウンド 3 は全メンバーが dry だったので、ラウンド 4 での絞り込みを止めてはならない。
    // チャンク 15 のラウンド 3 は、認証されない再作成（マージされなかったものを提出したかもしれないメンバー）の横で dry に畳まれ、
    // ラウンド 4 はラウンド 3 のバイト列で作られたので、この仕掛けがそのチャンクを留める。
    transcript(record(1, 14, 'chunk 14 round 1 territory walk', 'a0'), DRY);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk', 'a0'), YIELD);
    transcript(record(3, 14, 'chunk 14 round 3 territory walk', 'b0'), DRY);
    transcript(record(4, 14, 'chunk 14 round 4 territory walk', 'b0'), DRY);
    transcript(record(1, 15, 'chunk 15 round 1 territory walk', 'a0'), DRY);
    transcript(record(2, 15, 'chunk 15 round 2 territory walk', 'a0'), YIELD);
    transcript(record(3, 15, 'chunk 15 round 3 territory walk a', 'b0'), DRY);
    record(3, 15, 'chunk 15 round 3 territory walk b', 'b1'); // no transcript （トランスクリプトなし）
    transcript(record(4, 15, 'chunk 15 round 4 territory walk', 'b0'), DRY);

    const r5 = scheduleReverseAuditRound(plan, [14, 15], 5, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r5.narrowed).toEqual([{ chunkId: 14, dryRound: 4 }]);
  });

  it('a launch that matched several records is an uncertified member — a dry relaunch beside it does not narrow (#10136)', () => {
    // One agent handed two chunks' round-3 blocks certifies neither, then
    // chunk 14's block is relaunched alone and returns dry. The ambiguous
    // launch filed no yield — one would decide the round on its own — but
    // certified nothing either, so the round is not dry in every member.
    // 2 つのチャンクのラウンド 3 のブロックを渡された 1 人のエージェントはどちらも認証せず、その後チャンク 14 のブロックが
    // 単独で再起動されて dry を返した。曖昧な起動は指摘を提出していない（提出していればそれだけでラウンドが決まる）が、
    // 何も認証もしていないので、そのラウンドは全メンバーが dry とは言えない。
    transcript(record(1, 14, 'chunk 14 round 1 territory walk', 'c1'), DRY);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk', 'c1'), DRY);
    const r14 = record(3, 14, 'chunk 14 round 3 territory walk', 'c3');
    const r15 = record(3, 15, 'chunk 15 round 3 territory walk', 'c3');
    transcript(`${r14}\n${r15}`, WHIFF);
    transcript(r14, DRY);

    const r4 = scheduleReverseAuditRound(plan, [14], 4, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r4.narrowed).toEqual([]);
  });

  // 【補足】記録（CLI が作成時に保存したプロンプト）が失われた・壊れた・改変された起動の扱いを検証するグループ（#10136 R25-1）。
  // 記録と対応付かない起動でも、指示書（brief）のパスやエージェントが開いたファイルからブロックを特定し、
  // チャンクを監査下に留める方向にだけ使う、という設計を多数の境界ケースで確認する。
  describe('a launch whose record was lost (#10136 R25-1)', () => {
    /**
     * A record whose prompt points its agent at the brief filed under its own
     * key — a line every production launch block carries. Its block line
     * names the list it was built on, as a production block's findings
     * pointer does.
     *
     * 日本語
     * 自分のキーで保存された指示書（brief）をエージェントに読ませる行を含むプロンプトの記録。本番の起動ブロックはすべてこの行を持つ。
     * ブロックの行は、本番のブロックの指摘ポインタと同様に、作成の元になった一覧を名指しする。
     */
    function launched(round: number, chunk: number, digest = 'abc123'): string {
      const key = `reverse-audit--chunk-${chunk}--round-${round}--${digest}`;
      return record(
        round,
        chunk,
        `chunk ${chunk} round ${round} territory walk on list ${digest}\n` +
          `read_file(file_path="${briefPath(plan, key)}")`,
        digest,
      );
    }
    const narrow = (round: number) =>
      scheduleReverseAuditRound(plan, [14], round, process.env, diff, {
        deltaChunkIds: new Set([99]),
      });
    /**
     * Whether this filesystem keeps a file's birth time across an in-place
     * rewrite — what the clock reads through a reprint. Where it does not
     * (no birth time, or one that follows the change time), the module dates
     * a record from its last write, and the reprint test does not apply.
     *
     * 日本語
     * このファイルシステムが、ファイルをその場で書き直してもファイルの作成時刻（birth time）を保つかどうか。
     * 再印字（reprint）を通じて時計が読むのはこの値である。保たない場合（作成時刻がない、または変更時刻に追随する）は、
     * モジュールは記録の日時を最終書き込みから決めるので、再印字のテストは当てはまらない。
     *
     * 【補足】即時実行の関数式（IIFE）で、mtime が変わるまで最大 200ms 書き直しを繰り返し、birthtime が不変かを調べる。
     * 結果は後の it.skipIf(!keepsBirthTime) で使う。
     */
    const keepsBirthTime = (() => {
      const probe = mkdtempSync(join(tmpdir(), 'retirement-btime-'));
      try {
        const file = join(probe, 'record.txt');
        writeFileSync(file, 'a');
        const born = statSync(file).birthtimeMs;
        const until = Date.now() + 200;
        let st = statSync(file);
        while (st.mtimeMs === born && Date.now() < until) {
          writeFileSync(file, 'a');
          st = statSync(file);
        }
        return born > 0 && st.mtimeMs > born && st.birthtimeMs === born;
      } finally {
        rmSync(probe, { recursive: true, force: true });
      }
    })();
    /** Record in a transcript that its agent opened `path` right after its launch. （エージェントが起動直後に `path` を開いたことをトランスクリプトに書き加える。） */
    function openBrief(file: string, path: string): void {
      const [first, ...rest] = readFileSync(file, 'utf8').trimEnd().split('\n');
      const { agentId, agentName, sessionId } = JSON.parse(first) as {
        agentId: string;
        agentName: string;
        sessionId: string;
      };
      const base = { agentId, agentName, sessionId };
      const opened = [
        {
          ...base,
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: { name: 'read_file', args: { file_path: path } },
              },
            ],
          },
        },
        {
          ...base,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { output: 'a brief' },
                },
              },
            ],
          },
        },
      ].map((l) => JSON.stringify(l));
      writeFileSync(file, [first, ...opened, ...rest].join('\n') + '\n');
    }

    it('still ran: its yield counts, so a stale dry pair cannot price the chunk out', () => {
      // A record's write and its read are both best-effort, and a fail-open
      // build prints every chunk whatever the schedule said. Chunk 14's pair
      // was dry; round 3 ran anyway and yielded, and its record is gone.
      // 記録の書き込みも読み取りもベストエフォートであり、fail-open の作成はスケジュールが何と言おうと全チャンクを出力する。
      // チャンク 14 のペアは dry だったが、ラウンド 3 はそれでも実行されて指摘を出し、その記録は消えている。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14), YIELD);
      rmSync(recordFile(3, 14, 'abc123'));

      const r4 = narrow(4);
      expect(r4.due).toEqual([14]);
      expect(r4.narrowed).toEqual([]);
      expect(r4.converged).toBe(false);
      // Hot, not a cold check: the ordinary rule reads the lost round too,
      // and as the yield it filed, which explains its own heat.
      // 冷えた確認ではなく熱い扱い: 通常の規則も失われたラウンドを読み、それが提出した指摘として読む。それ自体が熱さの理由を説明する
      // （だから diagnostics も空）。
      expect(r4.coldChecks).toEqual([]);
      expect(r4.diagnostics).toEqual([]);
    });

    // 【補足】記録を失った起動が空振り（WHIFF）だった場合は unknown 扱いで監査継続になり、
    // diagnostics にその理由（記録と対応付かなかった）が 1 行出ることを検証する（#9206 の「黙って失敗しない」）。
    it('a lost launch that filed nothing is uncertified, and the diagnostics say why', () => {
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14), WHIFF);
      rmSync(recordFile(3, 14, 'abc123'));

      const r4 = narrow(4);
      expect(r4.due).toEqual([14]);
      expect(r4.narrowed).toEqual([]);
      expect(r4.diagnostics).toEqual([
        'chunk 14 — round 3: launch not paired with the record of its block',
      ]);
    });

    // 【補足】収束ペア（ラウンド 1・2）の一方の記録が消えても、その指摘はペアの一員として数え、絞り込みを止めることを検証する。
    it('a pair member whose record was lost is still a member of the pair', () => {
      transcript(launched(1, 14), YIELD);
      rmSync(recordFile(1, 14, 'abc123'));
      transcript(launched(2, 14), DRY);

      expect(narrow(3).narrowed).toEqual([]);
    });

    // 【補足】記録を失った指摘ありの起動（ラウンド 3）より後に、別のダイジェストで作られた dry の起動（ラウンド 4）があれば、
    // マージは済んでいるとみなし通常どおり絞り込めること（順序の規則は維持される）を検証する。
    it('an earlier launch whose record was lost does not hold a later dry launch — the order stands', () => {
      transcript(launched(1, 14), YIELD);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14, 'c3'), YIELD);
      rmSync(recordFile(3, 14, 'c3'));
      transcript(launched(4, 14, 'c4'), DRY);

      expect(narrow(5).narrowed).toEqual([{ chunkId: 14, dryRound: 4 }]);
    });

    // 【補足】上と同じ形だがラウンド 4 がラウンド 3 と同じダイジェスト d3 で作られている場合、記録が消えた起動の
    // ダイジェストでも「一覧のバイト列が同じ＝マージ未実行」の検査が働き、絞り込みを拒否することを検証する。
    it("a lost launch's findings digest still trips the list-bytes check", () => {
      transcript(launched(1, 14), YIELD);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14, 'd3'), YIELD);
      rmSync(recordFile(3, 14, 'd3'));
      transcript(launched(4, 14, 'd3'), DRY);

      expect(narrow(5).narrowed).toEqual([]);
    });

    it('a lost launch of the round being built is not history', () => {
      // A transcript of the round now being (re)built names that round; like
      // a record of it, it is not evidence about the territory yet.
      // 今まさに（再）作成中のラウンドを名指すトランスクリプトは、そのラウンドの記録と同様、まだテリトリーについての証拠ではない。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14, 'f3'), YIELD);
      rmSync(recordFile(3, 14, 'f3'));

      expect(narrow(3).narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
    });

    it('a launch that paired with one record still names the round whose record it lost', () => {
      // One agent handed chunks 13 and 14's round-3 blocks; chunk 14's record
      // is gone, so the launch pairs with chunk 13's alone — and still names
      // chunk 14's key through its brief.
      // 1 人のエージェントにチャンク 13 と 14 のラウンド 3 のブロックを渡した。チャンク 14 の記録は消えているので、
      // 起動はチャンク 13 の記録とだけ対応付くが、指示書を通じてチャンク 14 のキーも名指ししている。
      for (const c of [13, 14]) {
        transcript(launched(1, c), DRY);
        transcript(launched(2, c), DRY);
      }
      const both = `${launched(3, 13)}\n${launched(3, 14)}`;
      transcript(both, YIELD);
      rmSync(recordFile(3, 14, 'abc123'));

      expect(narrow(4).narrowed).toEqual([]);
    });

    it('a launch naming two blocks certifies neither, even when one record survived', () => {
      // The shortcut the pairing walk refuses — one agent handed several
      // blocks — must not turn back into a certificate because one of the
      // records is gone: the launch still names both keys.
      // 対応付けの走査が拒む近道（1 人のエージェントに複数ブロックを渡すこと）が、記録の 1 つが消えたからといって
      // 認証に戻ってはならない: 起動は依然として両方のキーを名指ししている。
      for (const c of [13, 14]) {
        transcript(launched(1, c), DRY);
        transcript(launched(2, c), DRY);
      }
      const both = `${launched(3, 13)}\n${launched(3, 14)}`;
      transcript(both, DRY);
      rmSync(recordFile(3, 14, 'abc123'));

      const r4 = scheduleReverseAuditRound(
        plan,
        [13, 14],
        4,
        process.env,
        diff,
        { deltaChunkIds: new Set([99]) },
      );
      expect(r4.narrowed).toEqual([]);
      expect(r4.due).toEqual([13, 14]);
      expect(r4.diagnostics).toEqual([
        'chunk 13 — round 3: launch named several blocks',
        'chunk 14 — round 3: launch not paired with the record of its block',
      ]);
    });

    it('a delivery the orchestrator altered is a member too, beside the record that survived', () => {
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const prompt = launched(3, 14);
      // Altered mid-line, so the launch no longer delivers the record's
      // lines — the brief line it carries survives.
      // 行の途中を書き換えたので、起動は記録の行をそのまま配送していないが、含まれる指示書の行は残っている。
      // 【補足】取りまとめ役がプロンプトを書き換えて配送した起動も、指示書の行からブロックを特定してメンバーに数えることを検証する。
      transcript(
        prompt.replace(
          'round 3 territory walk',
          'round 3 (retyped) territory walk',
        ),
        YIELD,
      );
      transcript(prompt, DRY);

      expect(narrow(4).narrowed).toEqual([]);
    });

    it('a cold check whose record was lost keeps a retired chunk hot — no narrowing needed', () => {
      // The ordinary rule reads the same history. A retired chunk's round-4
      // cold check yielded and lost its record; reading the record set as
      // the rounds that ran skipped the chunk at round 5 and converged.
      // 通常の規則も同じ履歴を読む。引退済みチャンクのラウンド 4 の冷えた確認が指摘を出し、記録を失った。
      // 記録の集合を「実行されたラウンド」として読むと、ラウンド 5 でチャンクを飛ばして収束してしまっていた。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(4, 14), YIELD);
      rmSync(recordFile(4, 14, 'abc123'));

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([14]);
      expect(r5.skipped).toEqual([]);
      expect(r5.converged).toBe(false);
    });

    it('a lost launch that yielded outranks the dry sibling of its round', () => {
      // Round 4's cold check was built twice: the d1 build returned dry, the
      // d2 rebuild yielded and lost its record. Read as `unknown`, the yield
      // folded into the dry receipt beside it and the chunk retired over it.
      // ラウンド 4 の冷えた確認は 2 回作られた: d1 の作成は dry を返し、d2 の再作成は指摘を出して記録を失った。
      // `unknown` として読むと、その指摘は隣の dry 受領文に畳み込まれ、チャンクは指摘を無視して引退してしまっていた。
      // 【補足】同じラウンド内の結果のマージでは yielded が dry より優先されるべきことを検証している。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(4, 14, 'd1'), DRY);
      transcript(launched(4, 14, 'd2'), YIELD);
      rmSync(recordFile(4, 14, 'd2'));

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([14]);
      expect(r5.converged).toBe(false);
    });

    it("a dead attempt's late transcript names a fenced record, not a lost one", () => {
      // The retry re-captured the plan and the dead attempt's round-3 agent
      // finished after that: its record is older than the plan, fenced out
      // as the dead attempt's, and its transcript must not read as a launch
      // of this attempt whose record went missing.
      // 再試行（retry）が計画を取り直し、失敗した試行のラウンド 3 のエージェントはその後に終わった: その記録は計画より古いので
      // 失敗した試行のものとして柵で除外され、そのトランスクリプトを「記録を失った今回の試行の起動」として読んではならない。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14, 'dead01'), YIELD);
      const dead = new Date(2019, 0, 1);
      utimesSync(recordFile(3, 14, 'dead01'), dead, dead);

      expect(narrow(4).narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
    });

    it('a launch naming a second block still proves heat: its yield outranks a dry relaunch of its record', () => {
      // Chunk 13's round-4 cold check went out in a block shared with chunk
      // 14, whose record is gone, and yielded; chunk 13's block was then
      // relaunched alone and returned dry. The shared launch certifies
      // nothing, but its yield still joins chunk 13's round.
      // チャンク 13 のラウンド 4 の冷えた確認は、チャンク 14（記録は消えた）と共有するブロックで送られて指摘を出し、
      // その後チャンク 13 のブロックが単独で再起動されて dry を返した。共有の起動は何も認証しないが、
      // その指摘はチャンク 13 のラウンドに加わる。
      for (const c of [13, 14]) {
        transcript(launched(1, c), DRY);
        transcript(launched(2, c), DRY);
      }
      const shared = `${launched(4, 13)}\n${launched(4, 14)}`;
      transcript(shared, YIELD);
      rmSync(recordFile(4, 14, 'abc123'));
      transcript(launched(4, 13), DRY);

      const r5 = scheduleReverseAuditRound(plan, [13], 5, process.env, diff);
      expect(r5.due).toEqual([13]);
      expect(r5.converged).toBe(false);
    });

    it('a launch that matched several records still proves heat: its yield outranks a dry relaunch of its record', () => {
      // Chunks 14 and 15's round-4 cold checks went out to one agent, which
      // pairs with both records and yielded; chunk 14's block was then
      // relaunched alone and returned dry.
      // チャンク 14 と 15 のラウンド 4 の冷えた確認は 1 人のエージェントに送られ、両方の記録と対応付いて指摘を出した。
      // その後チャンク 14 のブロックが単独で再起動されて dry を返した。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const r14 = record(4, 14, 'chunk 14 round 4 territory walk');
      const r15 = record(4, 15, 'chunk 15 round 4 territory walk');
      transcript(`${r14}\n${r15}`, YIELD);
      transcript(r14, DRY);

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([14]);
      expect(r5.converged).toBe(false);
    });

    it("a launch that names another block's brief but not its own certifies nothing", () => {
      // The launch delivered chunk 14's round-3 record — one written without
      // a brief line, so its own key goes unnamed — and points at chunk 13's
      // brief besides. Pairing with one record is not enough: every key the
      // launch names must be one it paired with.
      // 起動はチャンク 14 のラウンド 3 の記録（指示書の行なしで書かれたので自分のキーは名指しされない）を配送し、
      // さらにチャンク 13 の指示書を指している。1 つの記録と対応付くだけでは不十分で、起動が名指しするすべてのキーが
      // 対応付いたものでなければならない。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const sibling = briefPath(
        plan,
        'reverse-audit--chunk-13--round-3--abc123',
      );
      transcript(
        `${record(3, 14, 'chunk 14 round 3 territory walk')}\n` +
          `read_file(file_path="${sibling}")`,
        DRY,
      );

      expect(narrow(4).narrowed).toEqual([]);
    });

    // 【補足】起動が別ラウンド（ラウンド 1）の指示書に言及しているだけなら、自分の記録（ラウンド 4）についての指摘は有効で、
    // 同じブロックの dry 再起動より優先されてチャンクが熱いまま残ることを検証する。
    it("a launch that merely mentions another round's brief still proves heat for its own record", () => {
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const first = briefPath(plan, 'reverse-audit--chunk-14--round-1--abc123');
      transcript(
        `${launched(4, 14, 'e4')}\nsee read_file(file_path="${first}")`,
        YIELD,
      );
      transcript(launched(4, 14, 'e4'), DRY);

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([14]);
      expect(r5.converged).toBe(false);
    });

    it("a lost launch's quotation guard never follows a pointer its delivery carries", () => {
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(4, 14, 'd1'), DRY);
      // A list the delivered text points at, carrying the very entry the
      // lost launch filed: read, it turned the filing into a quotation.
      // 配送されたテキストが指す一覧で、記録を失った起動が提出したまさにその項目を含むもの。これを読むと、提出が「引用」に変わってしまう。
      // 【補足】引用ガード（quotation guard）＝既に一覧にある指摘の再掲は新しい指摘と数えない仕組み。記録のない起動について、
      // 起動テキスト内のポインタ（改ざん可能）をたどって一覧を読むと、本物の指摘が引用扱いで消されるので、たどってはならない。
      const planted = writeFindingsFile(
        plan,
        'reverse-audit--round-4--feed99',
        YIELD,
      );
      transcript(
        `read_file(file_path="${planted ?? ''}")\n${launched(4, 14, 'd2')}`,
        YIELD,
      );
      rmSync(recordFile(4, 14, 'd2'));

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([14]);
    });

    it("a lost launch's quotation guard reads the list the CLI filed under its round and digest", () => {
      // Round 4's d2 rebuild went out on a list already carrying the entry
      // its lost launch returned: the return quotes that list and files
      // nothing, so the round folds dry on its d1 receipt and the retired
      // chunk skips round 5.
      // ラウンド 4 の d2 再作成は、記録を失った起動が返した項目を既に含む一覧で送られた: その戻り値は一覧を引用しているだけで
      // 何も提出していないので、ラウンドは d1 の受領文で dry に畳まれ、引退済みチャンクはラウンド 5 を飛ばす。
      // 【補足】CLI 自身がラウンドとダイジェストの名前で保存した一覧（writeFindingsFile）なら信頼して読める、という対比。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(4, 14, 'd1'), DRY);
      writeFindingsFile(plan, 'reverse-audit--round-4--d2', YIELD);
      transcript(launched(4, 14, 'd2'), YIELD);
      rmSync(recordFile(4, 14, 'd2'));

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([]);
    });

    // 【補足】計画のパスに空白を含め、配送時に指示書のパスが空白の位置で改行されても（with\nspace）、
    // そのパスからキーを特定してブロックを名指しできることを検証する。
    it('a brief path the delivery re-wrapped at one of its spaces still names its key', () => {
      plan = join(dir, 'with space.json');
      writeFileSync(plan, '{}');
      const old = new Date(2020, 0, 1);
      utimesSync(plan, old, old);
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(launched(3, 14).replace('with space', 'with\nspace'), YIELD);
      rmSync(recordFile(3, 14, 'abc123'));

      expect(narrow(4).narrowed).toEqual([]);
    });

    it.skipIf(process.platform === 'win32')(
      'a plan spelled through a symlinked directory names the same blocks',
      () => {
        // The round builds spelled the plan through a link to its directory,
        // and this schedule spells it through the real one. Chunk 14's
        // round-3 record is lost; chunk 15's delivery dropped its brief line
        // beside a dry relaunch; chunk 16's agent opened the brief its retyped
        // delivery no longer named. Each still names its block.
        // ラウンドの作成ではディレクトリへのシンボリックリンク経由で計画のパスを書き、このスケジュールでは実体のパスで書く。
        // チャンク 14 のラウンド 3 の記録は失われ、チャンク 15 の配送は dry の再起動の横で指示書の行を落とし、
        // チャンク 16 のエージェントは書き換えられた配送がもう名指ししていない指示書を開いた。それぞれ依然として自分のブロックを名指しする。
        // 【補足】Windows ではシンボリックリンク作成に権限が要るため it.skipIf で除外している。
        const real = join(dir, 'real');
        mkdirSync(real);
        symlinkSync(real, join(dir, 'link'));
        plan = join(dir, 'link', 'plan.json');
        writeFileSync(plan, '{}');
        const old = new Date(2020, 0, 1);
        utimesSync(plan, old, old);
        for (const c of [14, 15, 16]) {
          transcript(launched(1, c), DRY);
          transcript(launched(2, c), DRY);
        }
        transcript(launched(3, 14), YIELD);
        rmSync(recordFile(3, 14, 'abc123'));
        const fifteen = launched(3, 15);
        transcript(
          fifteen
            .split('\n')
            .filter((l) => !l.includes('.brief.md'))
            .join('\n'),
          YIELD,
        );
        transcript(fifteen, DRY);
        const brief = briefPath(
          plan,
          'reverse-audit--chunk-16--round-3--abc123',
        );
        transcript('chunk 16, round 3, retyped', YIELD, 1, brief);
        transcript(launched(3, 16), DRY);
        plan = join(real, 'plan.json');

        const r4 = scheduleReverseAuditRound(
          plan,
          [14, 15, 16],
          4,
          process.env,
          diff,
          { deltaChunkIds: new Set([99]) },
        );
        expect(r4.narrowed).toEqual([]);
        expect(r4.due).toEqual([14, 15, 16]);
      },
    );

    it('a plan spelled in another letter case names the same blocks', () => {
      // Round 3 was built with the plan's name in another case — the same
      // record dir on a case-insensitive filesystem — so every brief path it
      // printed spells that dir differently. Chunk 14's round-3 record is
      // lost; chunk 15's delivery dropped its brief line beside a dry
      // relaunch; chunk 16's agent opened the brief its retyped delivery no
      // longer named. Each still names its block.
      // ラウンド 3 は計画の名前を別の大文字小文字で書いて作られた（大文字小文字を区別しないファイルシステムでは同じ記録ディレクトリ）。
      // そのため出力された指示書のパスはすべてそのディレクトリを別の綴りで書いている。チャンク 14 のラウンド 3 の記録は失われ、
      // チャンク 15 の配送は dry の再起動の横で指示書の行を落とし、チャンク 16 のエージェントは書き換えられた配送がもう名指ししていない
      // 指示書を開いた。それぞれ依然として自分のブロックを名指しする。
      const brief = (c: number) =>
        briefPath(
          join(dir, 'PLAN.json'),
          `reverse-audit--chunk-${c}--round-3--abc123`,
        );
      const body = (c: number) =>
        `chunk ${c} round 3 territory walk on list abc123\n` +
        `read_file(file_path="${brief(c)}")`;
      for (const c of [14, 15, 16]) {
        transcript(launched(1, c), DRY);
        transcript(launched(2, c), DRY);
      }
      transcript(`reverse-audit ${body(14)}`, YIELD);
      const fifteen = record(3, 15, body(15));
      transcript(
        fifteen
          .split('\n')
          .filter((l) => !l.includes('.brief.md'))
          .join('\n'),
        YIELD,
      );
      transcript(fifteen, DRY);
      transcript('chunk 16, round 3, retyped', YIELD, 1, brief(16));
      transcript(record(3, 16, body(16)), DRY);

      const r4 = scheduleReverseAuditRound(
        plan,
        [14, 15, 16],
        4,
        process.env,
        diff,
        { deltaChunkIds: new Set([99]) },
      );
      expect(r4.narrowed).toEqual([]);
      expect(r4.due).toEqual([14, 15, 16]);
    });

    // 【補足】この計画の記録ディレクトリとは無関係なパス（/elsewhere/...）の指示書は何も名指ししない＝
    // 無関係な起動が絞り込みを妨げないこと（過剰に監査側へ倒れすぎないこと）を検証する。
    it("a brief path that never spells this plan's record dir names nothing here", () => {
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      transcript(
        'reverse-audit chunk 14 round 2 territory walk, elsewhere\n' +
          'read_file(file_path="/elsewhere/prompts/reverse-audit--chunk-14--round-2--abc123.brief.md")',
        YIELD,
      );

      expect(narrow(3).narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
    });

    it('a delivery that lost its brief line is still a member, beside the record that survived', () => {
      // The brief line was dropped on the way, so the launch names no key and
      // pairs with nothing; the block was relaunched verbatim and came back
      // dry. Every other line of the block arrived.
      // 指示書の行が途中で落ちたので、起動はキーを名指しせず何とも対応付かない。ブロックはそのまま再起動されて dry で戻った。
      // ブロックの他の行はすべて届いている。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const prompt = launched(3, 14);
      transcript(
        prompt
          .split('\n')
          .filter((l) => !l.includes('.brief.md'))
          .join('\n'),
        YIELD,
      );
      transcript(prompt, DRY);

      expect(narrow(4).narrowed).toEqual([]);
    });

    it('a launch handed a second block whose brief line was lost certifies neither', () => {
      // One agent took chunks 13 and 14's round-3 blocks, and chunk 14's brief
      // line was dropped on the way: the launch pairs with chunk 13's record
      // alone and names only its key, yet it delivered the rest of chunk
      // 14's block.
      // 1 人のエージェントがチャンク 13 と 14 のラウンド 3 のブロックを受け取り、チャンク 14 の指示書の行が途中で落ちた:
      // 起動はチャンク 13 の記録とだけ対応付き、そのキーだけを名指しするが、チャンク 14 のブロックの残りも配送している。
      for (const c of [13, 14]) {
        transcript(launched(1, c), DRY);
        transcript(launched(2, c), DRY);
      }
      const second = launched(3, 14)
        .split('\n')
        .filter((l) => !l.includes('.brief.md'))
        .join('\n');
      transcript(`${launched(3, 13)}\n${second}`, DRY);

      const r4 = scheduleReverseAuditRound(
        plan,
        [13, 14],
        4,
        process.env,
        diff,
        { deltaChunkIds: new Set([99]) },
      );
      expect(r4.narrowed).toEqual([]);
      expect(r4.due).toEqual([13, 14]);
    });

    it('a block launched again inside a later wave holds the narrowing, its record lost or not', () => {
      // Round 3 was built after the pair merged. Then round-2 blocks went out
      // again inside round 3's wave and yielded — chunk 14's pairing with its
      // own round-2 record, chunk 15's naming a record that is gone — while
      // round 3's blocks came back dry. Those yields were written after round
      // 3 was built, so its list cannot hold them. Chunk 17's round 3 was
      // rebuilt a day after its stale yield returned, and its first build
      // still predates that yield. Chunk 16 is the control.
      // ラウンド 3 はペアのマージ後に作られた。その後ラウンド 2 のブロックがラウンド 3 のウェーブ中に再び送られて指摘を出した
      // （チャンク 14 は自分のラウンド 2 の記録と対応付き、チャンク 15 は消えた記録を名指し）一方、ラウンド 3 のブロックは dry で戻った。
      // これらの指摘はラウンド 3 の作成後に書かれたので、その一覧には入り得ない。チャンク 17 のラウンド 3 は古い指摘が戻った翌日に
      // 再作成されたが、最初の作成は依然としてその指摘より前。チャンク 16 は対照群。
      // 【補足】stamp() で記録・トランスクリプトの mtime を日単位で並べ、「指摘が書かれた時刻」と「最新起動の最初の記録の作成時刻」の
      // 前後関係で絞り込みが決まることを検証している。
      const stamp = (file: string, day: number) =>
        utimesSync(file, new Date(2021, 0, day), new Date(2021, 0, day));
      const agents = join(dir, 'subagents', 'S1');
      for (const c of [14, 15, 16, 17]) {
        transcript(launched(1, c, 'd1'), DRY);
        transcript(launched(2, c, 'd1'), DRY);
        stamp(recordFile(1, c, 'd1'), 1);
        stamp(recordFile(2, c, 'd1'), 1);
      }
      for (const f of readdirSync(agents)) stamp(join(agents, f), 2);
      for (const c of [14, 15, 16, 17]) {
        transcript(launched(3, c, 'd3'), DRY);
        stamp(recordFile(3, c, 'd3'), 3);
      }
      transcript(launched(2, 14, 'd1'), YIELD);
      transcript(launched(2, 15, 'd1'), YIELD);
      rmSync(recordFile(2, 15, 'd1'));
      stamp(transcript(launched(2, 17, 'd1'), YIELD), 4);
      transcript(launched(3, 17, 'd3b'), DRY);
      stamp(recordFile(3, 17, 'd3b'), 5);

      const r4 = scheduleReverseAuditRound(
        plan,
        [14, 15, 16, 17],
        4,
        process.env,
        diff,
        { deltaChunkIds: new Set([99]) },
      );
      expect(r4.narrowed).toEqual([{ chunkId: 16, dryRound: 3 }]);
      expect(r4.due).toEqual([14, 15, 17]);
    });

    it('a shared block launched again inside a later wave holds the narrowing even when it filed nothing', () => {
      // Chunks 13 and 14's round-2 blocks went out again together inside
      // round 3's wave and came back bare: the launch certifies neither
      // record, and it returned after round 3 was built.
      // チャンク 13 と 14 のラウンド 2 のブロックがラウンド 3 のウェーブ中に一緒に再送され、何も持たずに戻った:
      // その起動はどちらの記録も認証せず、しかもラウンド 3 の作成後に戻った。
      const stamp = (file: string, day: number) =>
        utimesSync(file, new Date(2021, 0, day), new Date(2021, 0, day));
      for (const c of [13, 14]) {
        stamp(transcript(launched(1, c, 'd1'), DRY), 2);
        stamp(transcript(launched(2, c, 'd1'), DRY), 2);
        stamp(recordFile(1, c, 'd1'), 1);
        stamp(recordFile(2, c, 'd1'), 1);
      }
      for (const c of [13, 14]) {
        transcript(launched(3, c, 'd3'), DRY);
        stamp(recordFile(3, c, 'd3'), 3);
      }
      transcript(`${launched(2, 13, 'd1')}\n${launched(2, 14, 'd1')}`, WHIFF);

      const r4 = scheduleReverseAuditRound(
        plan,
        [13, 14],
        4,
        process.env,
        diff,
        { deltaChunkIds: new Set([99]) },
      );
      expect(r4.narrowed).toEqual([]);
      expect(r4.due).toEqual([13, 14]);
    });

    it.skipIf(!keepsBirthTime)(
      "a reprint of the dry launch's block keeps the clock of its first build",
      () => {
        // Round 3's block was built, a round-2 block then went out again
        // inside its wave and yielded, and round 3's block was repaired —
        // reprinted under the same key — before its launch returned dry. The
        // reprint rewrites the record, not the build the dry launch was made
        // from. Days count from now, so every stamp falls after the births.
        // ラウンド 3 のブロックが作られ、その後ラウンド 2 のブロックがそのウェーブ中に再送されて指摘を出し、ラウンド 3 のブロックは
        // dry で戻る前に修復（同じキーで再印字）された。再印字が書き換えるのは記録であって、dry の起動の元になった作成ではない。
        // 日付は現在時刻から数えるので、すべてのスタンプは作成時刻（birth）より後になる。
        // 【補足】そのため記録の日時は mtime ではなく birthtime（最初の作成）で判断する必要がある。
        const now = Date.now();
        const day = (n: number) => new Date(now + n * 86_400_000);
        transcript(launched(1, 14, 'd1'), DRY);
        transcript(launched(2, 14, 'd1'), DRY);
        launched(3, 14, 'd3');
        utimesSync(transcript(launched(2, 14, 'd1'), YIELD), day(1), day(1));
        const dry = transcript(launched(3, 14, 'd3'), DRY);
        utimesSync(recordFile(3, 14, 'd3'), day(2), day(2));
        utimesSync(dry, day(3), day(3));

        expect(narrow(4).narrowed).toEqual([]);
      },
    );

    it("a record a dead attempt left under the same key dates from this attempt's rewrite", () => {
      // A CI retry re-captured the plan after the dead attempt wrote these
      // records and rebuilt them unchanged, so their birth predates the plan
      // and their build is this attempt's write. The pair's yield returned
      // before round 3 was rebuilt — the ordinary merge order. Days count
      // from now, so the plan postdates every birth.
      // CI の再試行は、失敗した試行がこれらの記録を書いた後に計画を取り直し、変更なしで作り直した。そのため作成時刻（birth）は計画より古く、
      // 作成はこの試行の書き込みである。ペアの指摘はラウンド 3 の再作成より前に戻った（通常のマージ順序）。
      // 日付は現在時刻から数えるので、計画はすべての作成時刻より新しい。
      // 【補足】birthtime が計画より古い記録は、前の試行の残骸として mtime（今回の書き直し）で日付を決めることを検証する。
      const now = Date.now();
      const at = (day: number) => new Date(now + day * 86_400_000);
      const stamp = (file: string, day: number) =>
        utimesSync(file, at(day), at(day));
      const pair = [
        transcript(launched(1, 14), YIELD),
        transcript(launched(2, 14), DRY),
      ];
      const third = transcript(launched(3, 14, 'd3'), DRY);
      stamp(plan, 1);
      stamp(recordFile(1, 14, 'abc123'), 2);
      stamp(recordFile(2, 14, 'abc123'), 2);
      for (const file of pair) stamp(file, 3);
      stamp(recordFile(3, 14, 'd3'), 4);
      stamp(third, 5);

      expect(narrow(4).narrowed).toEqual([{ chunkId: 14, dryRound: 3 }]);
    });

    for (const { how, spoil } of [
      { how: 'was lost', spoil: (file: string) => rmSync(file) },
      {
        how: 'was left empty by a partial write',
        spoil: (file: string) => writeFileSync(file, ''),
      },
      {
        how: 'was cut off inside its brief line',
        spoil: (file: string) => {
          const text = readFileSync(file, 'utf8');
          writeFileSync(file, text.slice(0, text.indexOf('.brief.md') - 4));
        },
      },
    ]) {
      it(`a carried block whose record ${how} is named by the brief its agent opened`, () => {
        // One agent took chunk 13's round-3 block and, beside it, chunk 14's —
        // whose brief line was dropped and whose record cannot pair. The launch
        // pairs with chunk 13's record alone and walked the diff; its agent also
        // opened chunk 14's brief, so it certifies neither block.
        // 1 人のエージェントがチャンク 13 のラウンド 3 のブロックと、その横にチャンク 14 のものを受け取った。後者は指示書の行が落ち、
        // 記録も対応付けられない。起動はチャンク 13 の記録とだけ対応付き差分を読んだが、エージェントはチャンク 14 の指示書も開いたので、
        // どちらのブロックも認証しない。
        // 【補足】for...of で記録の壊れ方 3 種（削除・空・指示書行の途中で切断）を同じテスト本体に流すパラメータ化テスト。
        for (const c of [13, 14]) {
          transcript(launched(1, c), DRY);
          transcript(launched(2, c), DRY);
        }
        const carried = launched(3, 14)
          .split('\n')
          .filter((l) => !l.includes('.brief.md'))
          .join('\n');
        spoil(recordFile(3, 14, 'abc123'));
        openBrief(
          transcript(`${launched(3, 13)}\n${carried}`, DRY),
          briefPath(plan, 'reverse-audit--chunk-14--round-3--abc123'),
        );

        const r4 = scheduleReverseAuditRound(
          plan,
          [13, 14],
          4,
          process.env,
          diff,
          { deltaChunkIds: new Set([99]) },
        );
        expect(r4.narrowed).toEqual([]);
        expect(r4.due).toEqual([13, 14]);
      });
    }

    it("an agent that paired with its record and opened a sibling's brief still certifies its own", () => {
      // Opening a brief is not running its block: the launch delivered chunk
      // 14's round-3 block, and its agent also read chunk 13's brief — a block
      // with its own record and its own dry launch.
      // 指示書を開くことはそのブロックを実行することではない: 起動はチャンク 14 のラウンド 3 のブロックを配送し、
      // エージェントはチャンク 13 の指示書も読んだ。チャンク 13 には自分の記録と自分の dry 起動がある。
      for (const c of [13, 14]) {
        transcript(launched(1, c), DRY);
        transcript(launched(2, c), DRY);
      }
      transcript(launched(3, 13), DRY);
      openBrief(
        transcript(launched(3, 14), DRY),
        briefPath(plan, 'reverse-audit--chunk-13--round-3--abc123'),
      );

      const r4 = scheduleReverseAuditRound(
        plan,
        [13, 14],
        4,
        process.env,
        diff,
        { deltaChunkIds: new Set([99]) },
      );
      expect(r4.narrowed).toEqual([
        { chunkId: 13, dryRound: 3 },
        { chunkId: 14, dryRound: 3 },
      ]);
    });

    // 【補足】指示書のパスがファイル名だけ（basename）に書き換えられた冷えた確認でも、指摘ありならそのブロックの指摘として数え、
    // 引退済みチャンクを熱いまま（ラウンド 5 で対象）にすることを検証する。
    it('a cold check whose brief path was re-spelled keeps a retired chunk hot', () => {
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const prompt = launched(4, 14);
      const brief = briefPath(plan, 'reverse-audit--chunk-14--round-4--abc123');
      transcript(prompt.replace(brief, basename(brief)), YIELD);
      transcript(prompt, DRY);

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([14]);
      expect(r5.converged).toBe(false);
    });

    it('an agent that opened its brief names its block, whatever its delivery lost', () => {
      // The delivery lost everything that spells the role — the brief line
      // included — and retyped the block's own line; the agent opened the
      // brief anyway, and the harness recorded it.
      // 配送はロールを示すもの（指示書の行を含む）をすべて失い、ブロック自身の行も書き換えられたが、
      // エージェントはそれでも指示書を開き、ハーネスがそれを記録した。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      const brief = briefPath(plan, 'reverse-audit--chunk-14--round-3--abc123');
      transcript('chunk 14, round 3, retyped', YIELD, 1, brief);
      transcript(launched(3, 14), DRY);

      expect(narrow(4).narrowed).toEqual([]);
    });

    it("a launch that paired with its record is not read against a rebuild's record differing in the brief line alone", () => {
      // A rules-corrected rebuild on an empty list keeps every launch line
      // but the brief path, which the digest keys. Each honest launch pairs
      // with its own record and certifies it; read against the other record
      // too, each would name two blocks and the cold check would certify
      // nothing.
      // 空の一覧に対する規則修正後の再作成は、指示書のパス（ダイジェストがキーになる）以外の起動行をすべて保つ。
      // 正直な各起動は自分の記録と対応付いてそれを認証する。もう一方の記録とも照合すると、各起動が 2 つのブロックを名指しすることになり、
      // 冷えた確認は何も認証しなくなる。
      transcript(launched(1, 14), DRY);
      transcript(launched(2, 14), DRY);
      for (const digest of ['aa0001', 'aa0002']) {
        const key = `reverse-audit--chunk-14--round-4--${digest}`;
        const body =
          'chunk 14 round 4 territory walk\n' +
          `read_file(file_path="${briefPath(plan, key)}")`;
        transcript(record(4, 14, body, digest), DRY);
      }

      const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff);
      expect(r5.due).toEqual([]);
    });
  });

  it('a dry relaunch beside its own round’s uncertified return does not narrow (#10136 R20-2)', () => {
    // The witness shape. One round-1 record, two transcripts — the mandated
    // relaunch: the first return files a finding the quotation guard
    // refuses (so it classifies `unknown` while the orchestrator merges the
    // finding anyway), the second is a substantive dry receipt built
    // against the SAME list. `mergeOutcomes` folds `['unknown', 'dry']` to
    // `'dry'`, and the narrowing used to read only round-level folds, so
    // nothing looked at the sibling and the chunk was priced out of the
    // wave over a live finding.
    // 証人の形。ラウンド 1 の記録 1 件に、トランスクリプト 2 件（規則で義務付けられた再起動）。最初の戻り値は引用ガードが拒む指摘を
    // 提出し（そのため取りまとめ役はその指摘をマージするのに、分類は `unknown`）、2 件目は同じ一覧に対して作られた中身のある dry 受領文。
    // `mergeOutcomes` は `['unknown', 'dry']` を `'dry'` に畳み、絞り込みはラウンド単位の畳み込みしか読んでいなかったので、
    // 誰も隣のメンバーを見ず、生きている指摘があるのにチャンクがウェーブから外されていた。
    const L1 =
      '- **File:** src/pay.ts:42 — the double charge — [unverified]\n' +
      '- **Severity:** Suggestion\n';
    const QUOTED_FILING =
      'Already covered by the confirmed list, not re-reporting:\n\n' +
      '- **File:** src/pay.ts:42 — the double charge\n' +
      '- **Severity:** Suggestion\n';
    const f1 = writeFindingsFile(plan, 'reverse-audit--round-1--d1', L1);
    const built = record(
      1,
      14,
      'chunk 14 round 1 territory walk\n' +
        `read_file(file_path="${f1 ?? ''}")`,
      'd1',
    );
    transcript(built, QUOTED_FILING);
    transcript(built, DRY);

    const r3 = scheduleReverseAuditRound(plan, [14], 3, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r3.due).toEqual([14]);
    expect(r3.narrowed).toEqual([]);
    expect(r3.converged).toBe(false);
  });

  it('a dry receipt beside its round’s uncertified rebuild does not narrow (#10136 R20-2)', () => {
    // The other shape the module's docblock names: a same-round REBUILD is
    // a second record, under a corrected list — so the two members carry
    // different digests and the same entries, tag state apart. The rebuild
    // never returned, and a record no transcript certifies is an
    // uncertified member of the round, not an absent one.
    // モジュールの docblock が挙げるもう 1 つの形: 同じラウンドの再作成（REBUILD）は修正された一覧の下での 2 件目の記録なので、
    // 2 つのメンバーはタグの状態を除いて同じ項目を持ち、ダイジェストが異なる。再作成は戻らなかった。どのトランスクリプトも認証しない記録は、
    // ラウンドに「いない」メンバーではなく「認証されていない」メンバーである。
    const L1 =
      '- **File:** src/pay.ts:42 — the double charge — [unverified]\n' +
      '- **Severity:** Suggestion\n';
    const L2 =
      '- **File:** src/pay.ts:42 — the double charge\n' +
      '- **Severity:** Suggestion\n';
    const f1 = writeFindingsFile(plan, 'reverse-audit--round-1--d1', L1);
    const f2 = writeFindingsFile(plan, 'reverse-audit--round-1--d2', L2);
    transcript(
      record(
        1,
        14,
        'chunk 14 round 1 territory walk a\n' +
          `read_file(file_path="${f1 ?? ''}")`,
        'd1',
      ),
      DRY,
    );
    record(
      1,
      14,
      'chunk 14 round 1 territory walk b\n' +
        `read_file(file_path="${f2 ?? ''}")`,
      'd2',
    );

    const r3 = scheduleReverseAuditRound(plan, [14], 3, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r3.due).toEqual([14]);
    expect(r3.narrowed).toEqual([]);
    expect(r3.converged).toBe(false);
  });

  it('an uncertified sibling blocks whatever list it was built against (#10136 R20-2)', () => {
    // The launch bar asks NO question about the two members' lists, and
    // this is the case that says why. A finding an auditor files is merged before
    // the NEXT round begins, so a filing by any member of THIS round
    // post-dates every list this round was built against — the newer of
    // the two included. Within one launch "the dry member saw a different
    // list" means nothing, and reading it as freshness priced the chunk out
    // of the wave over a live finding.
    // 起動の基準は 2 つのメンバーの一覧について何も問わない。このケースがその理由を示す。監査担当が提出した指摘は「次の」ラウンドの
    // 開始前にマージされるので、「この」ラウンドのどのメンバーの提出も、このラウンドが作られた元のすべての一覧（新しい方も含む）より後になる。
    // 1 つの起動の中では「dry のメンバーは別の一覧を見た」ことに意味はなく、それを新しさと読むと、生きている指摘があるのに
    // チャンクをウェーブから外してしまっていた。
    const L1 =
      '- **File:** src/pay.ts:42 — the double charge — [unverified]\n' +
      '- **Severity:** Suggestion\n';
    // A genuinely NEWER list: another chunk's finding merged between the
    // round's two builds, so the two members' digests differ.
    // 本当に「新しい」一覧: ラウンドの 2 回の作成の間に別チャンクの指摘がマージされたので、2 メンバーのダイジェストは異なる。
    const L2 =
      '- **File:** src/pay.ts:42 — the double charge\n' +
      '- **Severity:** Suggestion\n' +
      '- **File:** src/other.ts:7 — an unrelated finding\n' +
      '- **Severity:** Suggestion\n';
    const f1 = writeFindingsFile(plan, 'reverse-audit--round-1--d1', L1);
    const f2 = writeFindingsFile(plan, 'reverse-audit--round-1--d2', L2);
    // The certified member is the one built against the NEWER list.
    // 認証されたメンバーは新しい方の一覧に対して作られたもの。
    transcript(
      record(
        1,
        14,
        'chunk 14 round 1 territory walk b\n' +
          `read_file(file_path="${f2 ?? ''}")`,
        'd2',
      ),
      DRY,
    );
    // The sibling: an earlier build of the same round, never returned.
    // 隣のメンバー: 同じラウンドの先の作成で、戻らなかったもの。
    record(
      1,
      14,
      'chunk 14 round 1 territory walk a\n' +
        `read_file(file_path="${f1 ?? ''}")`,
      'd1',
    );

    const r3 = scheduleReverseAuditRound(plan, [14], 3, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r3.due).toEqual([14]);
    expect(r3.narrowed).toEqual([]);
    expect(r3.converged).toBe(false);
  });

  it('an uncertified sibling with no readable list blocks too (#10136 R20-2)', () => {
    // The prompt-fallback sibling: its record points at no findings file,
    // so nothing about it can be compared even in principle. Same ruling —
    // the bar is the launch, not the lists.
    // プロンプトへのフォールバックの隣のメンバー: その記録はどの指摘ファイルも指さないので、原理的にも何も比較できない。
    // 判定は同じ。基準は起動であって一覧ではない。
    const L1 =
      '- **File:** src/pay.ts:42 — the double charge — [unverified]\n' +
      '- **Severity:** Suggestion\n';
    const f1 = writeFindingsFile(plan, 'reverse-audit--round-1--d1', L1);
    transcript(
      record(
        1,
        14,
        'chunk 14 round 1 territory walk a\n' +
          `read_file(file_path="${f1 ?? ''}")`,
        'd1',
      ),
      DRY,
    );
    record(1, 14, 'chunk 14 round 1 territory walk b', 'd2');

    const r3 = scheduleReverseAuditRound(plan, [14], 3, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r3.due).toEqual([14]);
    expect(r3.narrowed).toEqual([]);
    expect(r3.converged).toBe(false);
  });

  it('a lone dry round still narrows — the launch bar rules on siblings only (#10136 R20-2)', () => {
    // The control: one record, one transcript, one substantive dry receipt.
    // No sibling, nothing stale, and the non-delta chunk leaves the wave on
    // its single dry audit exactly as the posture intends.
    // 対照群: 記録 1 件、トランスクリプト 1 件、中身のある dry 受領文 1 件。隣のメンバーも古いものもなく、
    // delta 以外のチャンクは姿勢の意図どおり 1 回の dry 監査でウェーブを離れる（全チャンクが離れたので converged も true）。
    const L1 =
      '- **File:** src/pay.ts:42 — the double charge\n' +
      '- **Severity:** Suggestion\n';
    const f1 = writeFindingsFile(plan, 'reverse-audit--round-1--d1', L1);
    transcript(
      record(
        1,
        14,
        'chunk 14 round 1 territory walk\n' +
          `read_file(file_path="${f1 ?? ''}")`,
        'd1',
      ),
      DRY,
    );

    const r3 = scheduleReverseAuditRound(plan, [14], 3, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r3.due).toEqual([]);
    expect(r3.narrowed).toEqual([{ chunkId: 14, dryRound: 1 }]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】引退（retired）と絞り込み（narrowed）の違いを検証する: delta チャンク 13 は通常の引退規則で偶数ラウンドに冷えた確認を受け、
  // delta 以外のチャンク 14 は外れたまま冷えた確認でも戻らない。
  it('a retired DELTA chunk still cold-checks; a narrowed one never does', () => {
    dryTwice([13, 14]);
    const narrowing = { deltaChunkIds: new Set([13]) };
    const r3 = scheduleReverseAuditRound(
      plan,
      [13, 14],
      3,
      process.env,
      diff,
      narrowing,
    );
    expect(r3.due).toEqual([]);
    expect(r3.skipped).toEqual([
      { chunkId: 13, dryRounds: [1, 2], nextColdCheck: 4 },
    ]);
    expect(r3.narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
    // Every chunk left the wave — the audit has converged, and the narrowed
    // chunk's exit is the posture's own ruling, disclosed, not a gap.
    // すべてのチャンクがウェーブを離れた: 監査は収束しており、外されたチャンクの離脱は姿勢自身の判断として開示されたもので、抜け漏れではない。
    expect(r3.converged).toBe(true);

    const r4 = scheduleReverseAuditRound(
      plan,
      [13, 14],
      4,
      process.env,
      diff,
      narrowing,
    );
    // The even round: the retired delta chunk takes its cold check; the
    // narrowed chunk stays out.
    // 偶数ラウンド: 引退済みの delta チャンクは冷えた確認を受け、外されたチャンクは外れたまま。
    expect(r4.due).toEqual([13]);
    expect(r4.coldChecks).toEqual([13]);
    expect(r4.narrowed).toEqual([{ chunkId: 14, dryRound: 2 }]);
  });

  // 【補足】絞り込みの文脈を渡さなければ narrowed は常に空で、従来の引退規則（3 チャンクとも引退して skipped）だけが働くことを検証する。
  it('without a narrowing context the schedule is what it always was', () => {
    dryTwice([13, 14, 15]);
    const r3 = schedule(3);
    expect(r3.due).toEqual([]);
    expect(r3.narrowed).toEqual([]);
    expect(r3.skipped).toHaveLength(3);
  });

  it('a disclosure cannot BE the receipt — but cannot BLOCK a real one either', () => {
    // Two directions, one rule: the receipt is judged with its
    // `Budget gap:` lines stripped. A return whose only substance is its
    // disclosures must not retire the chunk still owing the work (the
    // admission doubling as the receipt). And a receipt substantive
    // without them — a proven territory walk that found nothing new —
    // must still retire, or a reverse auditor whose ceiling is routinely
    // met (its brief orders the whole findings list read) makes
    // convergence impossible and runs every budgeted loop to the round
    // cap. The gap is coverage's to report and Step 3D's to rule on.
    // 2 つの方向、1 つの規則: 受領文は `Budget gap:`（予算の不足の開示）行を取り除いて判定する。中身が開示だけの戻り値は、
    // まだ作業の残っているチャンクを引退させてはならない（不足の告白が受領文を兼ねてしまう）。一方、開示なしでも中身のある受領文
    // （テリトリーを実際に見直し、新しい問題はなかった）は引退させなければならない。そうしないと、上限に日常的に達する逆監査担当
    // （指示書が指摘一覧全体を読むよう命じる）がいる限り収束が不可能になり、予算のあるループはすべてラウンド上限まで回ってしまう。
    // 不足の報告はカバレッジの役目で、その裁定はステップ 3D の役目である。
    const ONLY_GAPS =
      'No new issues found —\n' +
      'Budget gap: the reconnect state machine walk\n' +
      'Budget gap: the two remaining changed-export call-site traces';
    const DRY_WITH_GAP =
      DRY + '\nBudget gap: second-order callers outside this chunk';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY_WITH_GAP);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY_WITH_GAP);
    transcript(record(1, 14, 'chunk 14 round 1 territory walk'), ONLY_GAPS);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk'), ONLY_GAPS);
    record(1, 15, 'chunk 15 round 1 territory walk');
    record(2, 15, 'chunk 15 round 2 territory walk');

    const r3 = schedule(3);
    // 13 retires on its substantive-without-gaps receipts; 14's
    // gaps-as-receipt returns keep it due.
    // 13 は不足を除いても中身のある受領文で引退する。14 は不足の開示を受領文代わりにした戻り値なので対象のまま。
    expect(r3.due).toEqual([14, 15]);
    expect(r3.skipped).toEqual([
      { chunkId: 13, dryRounds: [1, 2], nextColdCheck: 4 },
    ]);
    expect(r3.converged).toBe(false);
  });

  it('an inline disclosure cannot lend the receipt its substance', () => {
    // A one-line return puts the disclosure AFTER the receipt separator,
    // where the line-based strip cannot see it — and the clause capture
    // would absorb the gap text and pass the substance check on it. The
    // clause is cut at the inline marker first: with nothing before the
    // disclosure, the receipt is bare and the chunk stays due. A zh
    // disclosure counts the same — the receipt regex accepts zh receipts,
    // so the guard must too.
    // 1 行の戻り値では開示が受領文の区切り（ダッシュ）の「後」に来るので、行単位の除去では見えない。しかも節の取り込みが不足の文言を
    // 吸収して中身の検査を通ってしまう。そこで先にインラインの目印で節を切る: 開示の前に何もなければ受領文は中身がなく、チャンクは対象のまま。
    // 中国語（zh）の開示も同じ扱い。受領文の正規表現が zh の受領文を受け付けるので、ガードも同様でなければならない。
    const INLINE = 'No new issues found — Budget gap: the remaining traces';
    const INLINE_ZH = '未发现新问题——预算缺口：其余调用点追踪';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), INLINE);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), INLINE);
    transcript(record(1, 14, 'chunk 14 round 1 territory walk'), INLINE_ZH);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk'), INLINE_ZH);
    record(1, 15, 'chunk 15 round 1 territory walk');
    record(2, 15, 'chunk 15 round 2 territory walk');

    const r3 = schedule(3);
    expect(r3.due).toEqual([13, 14, 15]);
    expect(r3.skipped).toEqual([]);
  });

  // 【補足】引退の基本規則: 2 回連続 dry のチャンクは奇数ラウンド（3）で飛ばされ、偶数ラウンド（4）で冷えた確認として対象に戻ることを検証する。
  it('a chunk twice dry retires on the odd round and cold-checks on the even one', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY);
    // 14 and 15 stay hot: records with no transcript certify nothing.
    // 14 と 15 は熱いまま: トランスクリプトのない記録は何も認証しない。
    record(1, 14, 'chunk 14 round 1 territory walk');
    record(2, 14, 'chunk 14 round 2 territory walk');
    record(1, 15, 'chunk 15 round 1 territory walk');
    record(2, 15, 'chunk 15 round 2 territory walk');

    const r3 = schedule(3);
    expect(r3.due).toEqual([14, 15]);
    expect(r3.coldChecks).toEqual([]);
    expect(r3.converged).toBe(false);
    expect(r3.skipped).toEqual([
      { chunkId: 13, dryRounds: [1, 2], nextColdCheck: 4 },
    ]);

    const r4 = schedule(4);
    expect(r4.due).toEqual([13, 14, 15]);
    expect(r4.coldChecks).toEqual([13]);
    expect(r4.skipped).toEqual([]);
  });

  it('a bare receipt is not dry — the substance floor rejects it', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    // The stock sixteen-character sentence, with the tool calls to look
    // believable: the floor still reads it as `unknown`, not `dry`.
    // 決まり文句の 16 文字の文に、それらしく見えるツール呼び出しを添えたもの: 最低基準（substance floor）はそれでも `dry` ではなく `unknown` と読む。
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), WHIFF);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  // 【補足】ツール呼び出し 0 回（calls=0）、つまり差分を一度も開いていない戻り値は、文面が立派でも dry と認証しないことを検証する。
  it('a return that never opened the diff is not dry, however substantive it sounds', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY, 0);

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('successful calls that never touched the diff are not dry — the two guards are independent', () => {
    // Every other transcript here reads the diff, so `successfulToolCalls`
    // and `diffToolCalls` move in lockstep and the classifier's two guards
    // are exercised only together. An auditor that reads only its own brief
    // clears the first guard but not the second: the receipt must still
    // read `unknown`, so the chunk stays under audit.
    // ここの他のトランスクリプトはすべて差分を読むので、`successfulToolCalls` と `diffToolCalls` は連動し、分類器の 2 つのガードは
    // 一緒にしか試されない。自分の指示書だけを読む監査担当は 1 つ目のガードは通るが 2 つ目は通らない: 受領文は依然 `unknown` と読まれ、
    // チャンクは監査下に残らなければならない。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      DRY,
      1,
      join(dir, 'brief.md'),
    );

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  // 【補足】直近 2 回のうち 1 回でも指摘（yielded）があれば引退しないことを検証する。
  it('a finding outranks a dry receipt — yielded history keeps the chunk hot', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), YIELD);

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('one launch matching several records certifies none — the guard is records per transcript', () => {
    // The shortcut's real shape is ONE agent handed the whole round's
    // blocks. Its single transcript verbatim-contains every record, so it
    // is each record's unique match — counting transcripts per record
    // would credit every chunk the same receipt and retire the round
    // whole. Matching several records, it must certify none.
    // 近道の実際の形は、ラウンドの全ブロックを 1 人のエージェントに渡すこと。その 1 件のトランスクリプトはすべての記録をそのまま含むので、
    // 各記録にとって唯一の一致になる。記録ごとにトランスクリプトを数えると、全チャンクに同じ受領文を与えてラウンドを丸ごと引退させてしまう。
    // 複数の記録に一致するなら、何も認証してはならない。
    // 【補足】ガードの単位は「トランスクリプトあたりの記録数」（単射性: 1 トランスクリプトは高々 1 記録にしか対応しない）。
    const r1 = [13, 14].map((c) => record(1, c, `chunk ${c} round 1 walk`));
    const r2 = [13, 14].map((c) => record(2, c, `chunk ${c} round 2 walk`));
    transcript(r1.join('\n\n'), DRY);
    transcript(r2.join('\n\n'), DRY);

    const r3 = schedule(3, [13, 14]);
    expect(r3.due).toEqual([13, 14]);
    expect(r3.skipped).toEqual([]);
    expect(r3.converged).toBe(false);
  });

  it('several honest transcripts for ONE record all certify it — the relaunch merge', () => {
    // SKILL mandates relaunching a whiffing auditor once within the round,
    // with the same block verbatim: two transcripts, one record. Both must
    // count — the whiff reads `unknown`, the substantive receipt `dry`,
    // and the merge takes the dry.
    // SKILL は、空振りした監査担当をラウンド内で同じブロックそのままで 1 回再起動するよう義務付けている: トランスクリプト 2 件、記録 1 件。
    // 両方を数えなければならない: 空振りは `unknown`、中身のある受領文は `dry` と読み、マージは dry を採る。
    const p1 = record(1, 13, 'chunk 13 round 1 territory walk');
    transcript(p1, WHIFF, 0);
    transcript(p1, DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】同じ記録に一致するトランスクリプトのどれか 1 つでも指摘を出していれば、dry の再起動があってもマージ結果は yielded になることを検証する。
  it('a yield in ANY matching transcript outranks the merge', () => {
    const p1 = record(1, 13, 'chunk 13 round 1 territory walk');
    transcript(p1, YIELD);
    transcript(p1, DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY);

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('staggered certificates share one parity — both cold-check on the even round', () => {
    // 13 earns its certificate off rounds 1,2; 14 a round later, off 2,3.
    // Per-chunk parity anchors would cold-check them on opposite rounds
    // forever; one global parity lines them up.
    // 13 はラウンド 1・2 で認証を得て、14 は 1 ラウンド遅れてラウンド 2・3 で得る。チャンクごとの偶奇を起点にすると、両者は永遠に
    // 逆のラウンドで冷えた確認を受けることになる（＝全チャンクが同時に休むラウンドが来ず収束しない）。全体で 1 つの偶奇にすれば揃う。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY);
    transcript(record(1, 14, 'chunk 14 round 1 territory walk'), YIELD);
    transcript(record(2, 14, 'chunk 14 round 2 territory walk'), DRY);
    transcript(record(3, 14, 'chunk 14 round 3 territory walk'), DRY);

    // Round 3: 13 retired (odd round → skipped); 14's certificate only
    // completes once its round-2 and round-3 audits are both in history.
    // ラウンド 3: 13 は引退（奇数ラウンドなので飛ばす）。14 の認証は、ラウンド 2 と 3 の監査が両方とも履歴に入って初めて完成する。
    expect(schedule(3, [13, 14]).due).toEqual([14]);
    // Round 4: both retired, both cold-checked together.
    // ラウンド 4: 両方とも引退済みで、一緒に冷えた確認を受ける。
    const r4 = schedule(4, [13, 14]);
    expect(r4.due).toEqual([13, 14]);
    expect(r4.coldChecks).toEqual([13, 14]);
  });

  // 【補足】全チャンクが引退して対象が 0 件なら converged=true（逆監査ループの終了条件）になることを検証する。
  it('all retired and none due is convergence', () => {
    dryTwice([13, 14]);
    const r3 = schedule(3, [13, 14]);
    expect(r3.due).toEqual([]);
    expect(r3.coldChecks).toEqual([]);
    expect(r3.converged).toBe(true);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13, 14]);
  });

  it('a yielding cold check puts the chunk back on the every-round schedule', () => {
    dryTwice([13]);
    // Round 3 skipped; round 4 is the cold check — and it yields.
    // ラウンド 3 は飛ばし、ラウンド 4 が冷えた確認で、そこで指摘が出る。→ ラウンド 5 では毎ラウンドのスケジュールに戻る。
    transcript(record(4, 13, 'chunk 13 round 4 territory walk'), YIELD);

    const r5 = schedule(5, [13]);
    expect(r5.due).toEqual([13]);
    expect(r5.coldChecks).toEqual([]);
    expect(r5.converged).toBe(false);
  });

  it('the records of the round being built are not history', () => {
    dryTwice([13]);
    // A rebuild of round 3 (a repaired delivery) writes a round-3 record
    // before the schedule is asked; it must not count as evidence.
    // ラウンド 3 の再作成（配送の修復）は、スケジュールを問い合わせる前にラウンド 3 の記録を書く。それを証拠に数えてはならない。
    record(3, 13, 'chunk 13 round 3 territory walk');
    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
  });

  it('transcripts older than the plan do not count', () => {
    const p1 = record(1, 13, 'chunk 13 round 1 territory walk');
    const p2 = record(2, 13, 'chunk 13 round 2 territory walk');
    transcript(p1, DRY);
    transcript(p2, DRY);
    // Age every transcript this test wrote to a fixed past (a previous
    // review in the same session), then move the fence past it. The
    // records keep their real mtimes and stay fresh, so only the
    // transcripts age out — unfenced, they would verbatim-match the
    // records and retire the chunk. Advancing the plan to a FUTURE
    // instant instead would fence the records out too, and `due` would
    // pass with zero records regardless of transcripts.
    // このテストが書いたすべてのトランスクリプトを固定の過去（同じセッションの前回のレビュー）に古くし、柵をその後ろに動かす。
    // 記録は本来の mtime のまま新しいので、古くなるのはトランスクリプトだけ。柵がなければ、それらは記録とそのまま一致してチャンクを引退させる。
    // 代わりに計画を「未来」の時刻に進めると記録まで柵の外に出てしまい、トランスクリプトに関係なく記録 0 件で `due` が通ってしまう
    // （テストが何も検証しなくなる）。
    const old = new Date(2021, 0, 1);
    for (const name of readdirSync(join(dir, 'subagents', 'S1'))) {
      utimesSync(join(dir, 'subagents', 'S1', name), old, old);
    }
    const fence = new Date(2022, 0, 1);
    utimesSync(plan, fence, fence);

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it("records older than the plan are a dead attempt's — the retry still retires", () => {
    // The CI retry re-runs the review at the SAME plan path and nothing
    // clears the record dir. The dead attempt's findings list is a prefix of
    // the retry's, so the retry's honest launch verbatim-contains BOTH
    // records for a (chunk, round) — unfenced, the injectivity guard counts
    // two records for one transcript and certifies neither, and the retry
    // never retires a chunk. Fenced by file mtime against the plan — the
    // same fence the transcripts and the budget files take — the dead
    // records read as absent and the honest pair certifies.
    // CI の再試行は「同じ」計画パスでレビューを再実行し、記録ディレクトリを消すものはない。失敗した試行の指摘一覧は再試行のものの先頭部分なので、
    // 再試行の正直な起動は（チャンク, ラウンド）について「両方の」記録をそのまま含む。柵がなければ、単射性のガードが 1 トランスクリプトに
    // 2 記録と数えてどちらも認証せず、再試行は決してチャンクを引退させない。計画に対するファイル mtime の柵（トランスクリプトと予算ファイルにも
    // 使う同じ柵）で区切れば、失敗した試行の記録は存在しないものと読まれ、正直なペアが認証される。
    const fresh: string[] = [];
    for (const r of [1, 2]) {
      record(r, 13, `chunk 13 round ${r} territory walk`, 'dead01');
      fresh.push(
        record(
          r,
          13,
          `chunk 13 round ${r} territory walk\nwith the retry's grown findings list`,
        ),
      );
    }
    transcript(fresh[0], DRY);
    transcript(fresh[1], DRY);
    // Both attempts' records fresh: ambiguous, so nothing certifies — the
    // exact shape the probe measured (`two attempts, twice dry → due: [13]`).
    // 両方の試行の記録が新しい: 曖昧なので何も認証されない。調査（probe）で測定されたまさにその形（`2 回の試行、2 回 dry → due: [13]`）。
    expect(schedule(3, [13]).due).toEqual([13]);

    // Backdate the dead attempt's records past the plan's mtime: fenced out,
    // the retry's own pair is each transcript's unique match, and it retires.
    // 失敗した試行の記録を計画の mtime より前に戻す: 柵の外に出るので、再試行自身のペアが各トランスクリプトの唯一の一致となり、引退する。
    const dead = new Date(2019, 0, 1);
    utimesSync(recordFile(1, 13, 'dead01'), dead, dead);
    utimesSync(recordFile(2, 13, 'dead01'), dead, dead);
    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('an honest short English receipt is dry — structure, not a length floor', () => {
    // 78 characters, the probe that stayed hot under the old 120-char floor:
    // the phrase, the dash, and a clause naming what was re-walked.
    // 78 文字。旧来の 120 文字の最低長では熱いままだった調査例: 決まり文句、ダッシュ、そして何を見直したかを名指しする節。
    // 【補足】受領文の判定は長さではなく構造（決まり文句＋区切り＋テリトリーを名指す節）で行う、という仕様を検証する。
    const receipt =
      'No issues found — re-walked the retry cap and both changed ' +
      "exports' call sites.";
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('a receipt whose phrase is bolded is dry — emphasis is not a sentence break', () => {
    // Auditors bold the phrase in the same **File:** / **Severity:** idiom
    // the pipeline writes in; the old separator class refused the closing
    // marks, so the most idiomatic shape never retired — on the unfixed
    // class this receipt reads `unknown` and the chunk stays due.
    // 監査担当はパイプラインが書く **File:** / **Severity:** と同じ流儀で決まり文句を太字にする。旧来の区切り文字クラスは閉じの記号を
    // 拒んだので、最も慣用的な形が決して引退しなかった。修正前のクラスではこの受領文は `unknown` と読まれ、チャンクは対象のままになる。
    const receipt =
      '**No issues found** — re-walked the retry cap and both changed ' +
      "exports' call sites.";
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】レビュー出力が中国語の場合の受領文（「未发现新问题」＝新しい問題は見つからなかった）でも、太字なら英語と同様に dry と認めることを検証する。
  it('a bolded Chinese phrase is dry, exactly like the English one', () => {
    const receipt =
      '**未发现新问题** —— 重新走查了重连状态机与两个已改导出的全部调用点,' +
      '每个疑点都已在确认清单中。';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('a parenthesised scope between phrase and separator is dry', () => {
    // The filler admits parentheses beside words: a scope label is not a
    // sentence break, and the clause after the separator still names the
    // territory.
    // 埋め草（filler）部分は単語の横の丸括弧を許す: 範囲を示すラベルは文の切れ目ではなく、区切りの後の節は依然としてテリトリーを名指ししている。
    const receipt =
      'No new issues found (chunk 13) — re-walked the retry cap and both ' +
      "changed exports' call sites.";
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('a Chinese receipt with a named territory is dry', () => {
    // The other probe: auditors narrate in the review's output language, and
    // the old English-only phrase left a zh receipt `unknown` at any length.
    // もう 1 つの調査例: 監査担当はレビューの出力言語で語るが、旧来の英語だけの決まり文句では zh の受領文はどんな長さでも `unknown` だった。
    const receipt =
      '未发现新问题——重新走查了重连状态机与两个已改导出的全部调用点,' +
      '每个疑点都已在确认清单中。';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】中国語の決まり文句だけ（「未发现问题。」＝問題は見つからなかった）の中身のない応答は、英語の WHIFF と同様に dry ではないことを検証する。
  it('the bare zh stock sentence is not dry, exactly like the English one', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      '未发现问题。',
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('a receipt whose clause names nothing is not dry', () => {
    // The structure is phrase, separator, then a clause that NAMES what was
    // examined — "all good." clears a separator but names no territory.
    // 構造は「決まり文句、区切り、そして調べたものを名指しする節」。"all good." は区切りは満たすが、テリトリーを何も名指ししていない。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      'No new issues found — all good.',
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('a launch without the builder’s role marker certifies nothing', () => {
    // The real builder never emits a reverse-audit launch without the role
    // id in it, and the scheduler drops marker-less transcripts before the
    // pairing walk. A hand-built record whose body lacks it can only lose
    // matches — and a lost match fails toward auditing.
    // 本物の作成側はロール ID を含まない逆監査の起動を決して出力せず、スケジューラーは目印のないトランスクリプトを対応付けの走査の前に捨てる。
    // 本文に目印のない手作りの記録は一致を失うだけで、一致を失えば監査側に倒れる。
    // 【補足】ここでは record() を使わず recordPrompt() を直接呼んで、`reverse-audit` の目印を付けずに記録している。
    for (const r of [1, 2]) {
      const bare = `chunk 13 round ${r} bare body`;
      recordPrompt(plan, `reverse-audit--chunk-13--round-${r}--abc123`, bare);
      transcript(bare, DRY);
    }

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('an echoed file line is not a yield — and its prose lead is not the form (#9213)', () => {
    // The cumulative list rides in the launch prompt, and an auditor
    // explaining "already covered" can quote an entry's **File:** line
    // into its return. A quotation is not a report: a filed finding
    // carries the full block, severity included, and only the pair reads
    // as `yielded`. The echo's leading prose is not the receipt FORM
    // either — an admission riding that same line-before-the-receipt
    // shape retired a chunk on the probe (#9213) — so the return reads
    // `unknown`, DIAGNOSED: a yield suppresses its diagnostic, and this
    // one names the bar, proving the echo reached the form, not the
    // filing check.
    // 累積の一覧は起動プロンプトに含まれており、「既に対応済み」と説明する監査担当は、項目の **File:** 行を戻り値に引用することがある。
    // 引用は報告ではない: 提出された指摘は重大度（severity）を含むブロック全体を持ち、その組だけが `yielded` と読まれる。
    // 引用の前置きの文章も受領文の「形式」ではない。同じ「受領文の前に 1 行」という形に乗った告白が、調査でチャンクを引退させた（#9213）。
    // そのため戻り値は `unknown` と読まれ、診断される: 指摘があれば診断は抑制されるが、ここでは落ちた基準を名指ししており、
    // 引用が提出の検査ではなく形式の検査まで到達したことを証明している。
    const echo =
      'The cumulative list already covers **File:** src/pay.ts:42 — not ' +
      're-reporting it.\n\n' +
      DRY;
    for (const r of [1, 2]) {
      const built = record(r, 13, `chunk 13 round ${r} territory`);
      transcript(built, echo);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not matched; round 2: receipt not matched',
    ]);
  });

  it.each([
    [
      'a passive no+noun admission (no regressions were verified)',
      'No issues found — re-walked the reconnect path; no regressions ' +
        'were verified.',
      'receipt clause contradicts the phrase',
    ],
    [
      'the incapacity compound 未来得及',
      '未发现问题——走查了解析器，未来得及检查生成的文件。',
      'receipt clause contradicts the phrase',
    ],
    [
      'a limiter before the walk verb (没有回归，只走查了X)',
      '未发现问题——没有回归，只走查了解析器与调用点。',
      'receipt clause contradicts the phrase',
    ],
    [
      'an un-examined admission (unexamined)',
      'No issues found — re-walked the scheduler; the fallback path ' +
        'went unexamined.',
      'receipt clause contradicts the phrase',
    ],
    [
      'a no+verb admission (no verification)',
      'No issues found — I did no verification of the parser or its callers.',
      'receipt clause contradicts the phrase',
    ],
    [
      'a strip-dead noun in the passive seat (no issues were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a strip-dead noun with an adverb between (no issues at all were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues at all were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a strip-dead noun, findings (no findings were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no findings were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a strip-dead noun, gaps (no gaps are verified outstanding)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no gaps are verified outstanding.',
      'receipt clause restates the all-clear',
    ],
    [
      'a strip-dead noun in a filler-seat clause (there were no issues verified)',
      'No issues found — there were no issues verified this round across ' +
        'the reconnect state machine and its call sites.',
      'receipt clause restates the all-clear',
    ],
    [
      'a passive head with a non-walk participle (no issues were checked)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were checked.',
      'receipt clause restates the all-clear',
    ],
    [
      'a get-passive head with a non-walk participle (no issues got checked)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues got checked.',
      'receipt clause restates the all-clear',
    ],
    [
      'a passive head with a non-walk participle (no issues were confirmed)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were confirmed.',
      'receipt clause restates the all-clear',
    ],
    [
      'a hyphenated walk verb in the passive seat (no issues were re-verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were re-verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a passive seat across a no-break space (no issues NBSP were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues\u00A0were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a passive seat across an ideographic space (no issues U+3000 were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues\u3000were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a passive seat across a parenthetical (no issues, however, were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues, however, were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a passive seat across parens (no issues (all 12) were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues (all 12) were verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a prefixed one-token participle in the passive seat (no issues were reverified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were reverified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a prefixed one-token participle in the passive seat (no issues were retraced)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were retraced.',
      'receipt clause restates the all-clear',
    ],
    [
      'a blanket-found pardon with an admission spliced after (nothing was verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues were found because nothing was verified.',
      'receipt clause restates the all-clear',
    ],
    [
      'a headless reduced passive (no issues checked)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues checked.',
      'receipt clause restates the all-clear',
    ],
    [
      'a dash-split passive (no issues — were verified)',
      'No issues found — re-walked the reconnect state machine and its ' +
        'call sites; no issues — were verified across every call site.',
      'receipt clause restates the all-clear',
    ],
  ])(
    'an admission stays marked, however the absence-of-problems phrasing tempts an exception: %s (#9272)',
    (_label, leaked, failure) => {
      // The fleet-family fixtures restate the receipt's core in the
      // clause — the passive/reduced/spliced family three shipped guard
      // shapes failed to close — and fall to the restatement bar by FORM
      // (`receipt clause restates the all-clear`), no lookahead, no
      // enumeration. The marker fixtures carry no core, so the bare
      // marker list itself contradicts them (`…contradicts the phrase`).
      // The expected bar rides with each tuple.
      // 群れ（fleet）系の例は受領文の核心を節の中で言い直している（受動態・縮約・継ぎ足しの系統で、出荷済みの 3 つのガード形状が
      // 塞げなかったもの）。それらは先読みも列挙もなく、「形式」によって言い直しの基準（`receipt clause restates the all-clear`）で落ちる。
      // 目印系の例は核心を持たないので、目印の一覧そのものがそれらと矛盾する（`…contradicts the phrase`）。
      // 期待される基準は各タプルに添えてある。
      // 【補足】it.each は表（タプルの配列）の各行を同じテスト本体に流すパラメータ化テスト。%s にはタプルの 1 要素目（ラベル）が入る。
      // 各タプルは [ラベル, 監査担当の戻り値, 期待される CertificationFailure] で、「問題なし」の体裁で検査不足を告白する応答を
      // dry と誤認しないこと（#9272）を、diagnostics の文言まで含めて検証する。
      transcript(record(1, 13, 'chunk 13 round 1 territory walk'), leaked);
      transcript(record(2, 13, 'chunk 13 round 2 territory walk'), leaked);

      const r3 = schedule(3, [13]);
      expect(r3.due).toEqual([13]);
      expect(r3.skipped).toEqual([]);
      expect(r3.diagnostics).toEqual([
        `chunk 13 — round 1: ${failure}; round 2: ${failure}`,
      ]);
    },
  );

  it('an honest absence-of-problems receipt stays under audit — the accepted residue (#9272)', () => {
    // `verified no regressions` is honest audit prose, and it reads
    // `unknown` anyway: the exception that would spare it licenses
    // admissions no regex enumeration closes (executed, two rounds
    // running). The chunk simply stays under audit — the failure
    // direction this module declares.
    // `verified no regressions` は正直な監査の文章だが、それでも `unknown` と読まれる: これを救う例外を作ると、どんな正規表現の列挙でも
    // 塞げない告白を許してしまう（実際に 2 ラウンド続けて起きた）。チャンクは単に監査下に残る。このモジュールが宣言する失敗の方向である。
    // 【補足】つまり「正直な受領文が引退できない」という残余（accepted residue）は、安全側の代償として意図的に受け入れている。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No issues found — verified no regressions in the reconnect path ' +
          'and re-walked its call sites.',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause contradicts the phrase; round 2: receipt clause contradicts the phrase',
    ]);
  });

  it('an echo in a walk verb\u2019s object seat restates the all-clear — the form refuses it (#9272)', () => {
    // The object-seat restatement reads as the all-clear the walk
    // produced — and it is refused anyway: no regex tells `verified no
    // issues in X` from an admission wearing the same words, so the form
    // forbids the restatement outright (the brief now mandates the
    // clause never restates the all-clear). Fails toward audit — the
    // declared direction — and stays out of the enumeration trap the
    // last three guard shapes fell into (#9272 rounds 4-6).
    // 目的語の位置での言い直しは、見直しが生んだ「問題なし」と読める。それでも拒否する: `verified no issues in X` と、同じ言葉をまとった
    // 告白を見分けられる正規表現はないので、形式が言い直しを全面的に禁じる（指示書は今では、節が「問題なし」を決して言い直さないよう義務付けている）。
    // 監査側（宣言された方向）に倒れ、直近 3 つのガード形状が陥った列挙の罠（#9272 ラウンド 4〜6）を避ける。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No issues found — re-walked the scheduler and verified no ' +
          'issues in it or its callers.',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause restates the all-clear; round 2: receipt clause restates the all-clear',
    ]);
  });

  it('a lead filler carrying walk vocabulary still retires — the lead never restates (#9272)', () => {
    // `No issues found after verification — …` puts the walk in the
    // receipt's own filler: the lead strip removes the phrase core, the
    // residue carries no marker, and the clause narrates without
    // restating — the honest shape the form keeps retiring.
    // `No issues found after verification — …` は見直しを受領文自身の埋め草部分に置く: 先頭の除去が決まり文句の核心を取り除き、
    // 残りに目印はなく、節は言い直さずに見直しを語っている。形式が引退させ続ける正直な形である。
    const receipt =
      'No issues found after verification — re-walked the parser and both ' +
      'of its call sites.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
  });

  it('a Chinese receipt separated by a full-width colon is dry', () => {
    // U+FF1A is the standard zh separator; the receipt's separator class
    // admits a colon in either width. Probed on the unfixed class: the
    // byte-identical receipt with an ASCII colon retired while this one
    // read `unknown` and re-audited every round.
    // U+FF1A（全角コロン）は中国語の標準的な区切り。受領文の区切り文字クラスは半角・全角どちらのコロンも認める。修正前のクラスで調べたところ、
    // ASCII のコロンを使ったバイト単位で同一の受領文は引退したのに、こちらは `unknown` と読まれて毎ラウンド再監査されていた。
    const receipt =
      '未发现问题：重新走查了重连状态机与两个已改导出的全部调用点,' +
      '每个疑点都已在确认清单中。';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('an English receipt separated by a period is dry (#9206)', () => {
    // One of the two shapes that never retired on the run the issue
    // reports: the phrase, a full stop, then the clause naming the walk.
    // The clause is the substance; the stop only has to open it.
    // この issue が報告した実行で決して引退しなかった 2 つの形の 1 つ: 決まり文句、ピリオド、そして見直しを名指しする節。
    // 中身は節であり、ピリオドはそれを始めさえすればよい。
    const receipt =
      'No new issues were found. Re-walked the retry cap and both changed ' +
      "exports' call sites; every gap I checked was already in the list.";
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
  });

  it('a Chinese receipt separated by a full-width comma is dry (#9206)', () => {
    // The other shape: the most natural zh phrasing, comma-led clause.
    // もう 1 つの形: 最も自然な中国語の言い回しで、読点（全角カンマ）から始まる節。
    const receipt =
      '未发现新问题，重新走查了重连状态机与两个已改导出的全部调用点，' +
      '每个疑点都已在确认清单中。';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
  });

  it.each([
    [
      'an ASCII comma',
      'No new issues were found, re-walked the retry cap and both changed ' +
        "exports' call sites; every gap I checked was already confirmed.",
    ],
    [
      'an ASCII semicolon',
      'No new issues found; re-walked the retry cap and both changed ' +
        "exports' call sites.",
    ],
    [
      'a full-width period',
      '未发现问题。重新走查了重连状态机与两个已改导出的全部调用点,' +
        '每个疑点都已在确认清单中。',
    ],
    [
      'a full-width semicolon',
      '未发现新问题；重新走查了重连状态机与两个已改导出的全部调用点，' +
        '每个疑点都已在确认清单中。',
    ],
  ])(
    'a receipt separated by %s is dry, like the period and full-width comma (#9206)',
    (_label, receipt) => {
      // The widened class admits six new separators; the suite must pin
      // every one it admits. Dropping any of these four from the class
      // reads such receipts `unknown` again — chunks silently never
      // retire, the exact #9206 failure mode, and no test fails.
      // 広げた文字クラスは新たに 6 つの区切りを認める。テスト群は認めるものすべてを固定しなければならない。この 4 つのどれかをクラスから
      // 落とすと、そうした受領文は再び `unknown` と読まれ、チャンクは黙って決して引退しなくなる（まさに #9206 の失敗の仕方）のに、どのテストも落ちない。
      transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
      transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

      const r3 = schedule(3, [13]);
      expect(r3.due).toEqual([]);
      expect(r3.converged).toBe(true);
    },
  );

  it('a hedged receipt is not dry — a clause that CONTRADICTS the phrase proves no walk (#9206)', () => {
    // The widening admitted sentence punctuation; the substance floor
    // measures length and objects, never polarity — so an auditor that
    // admitted it never checked still cleared the floor and retired the
    // chunk. Probed pre-guard: the receipt read `dry` and the chunk
    // retired; under the pre-widening class both reads were `unknown`.
    // 拡張は文の句読点を認めたが、中身の最低基準が測るのは長さと目的語だけで、肯定・否定の向き（polarity）は測らない。そのため確認しなかったと
    // 認めた監査担当でも最低基準を通ってチャンクを引退させてしまった。ガード導入前に調べたところ、受領文は `dry` と読まれてチャンクは引退した。
    // 拡張前のクラスではどちらも `unknown` だった。
    const hedged =
      'No new issues were found, but I could not open the generated files ' +
      'and did not check them.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), hedged);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), hedged);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  // 【補足】ダッシュ区切りでも「but … did not check」のような留保（hedge）があれば dry にしないこと（区切りの経路によらず極性ガードが効く）を検証する。
  it('a dash-led hedge is not dry either — the polarity guard covers every separator path (#9206)', () => {
    const hedged =
      'No new issues were found — but the generated files would not open ' +
      'and I did not check them.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), hedged);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), hedged);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  // 【補足】中国語の留保付き受領文（「但是我未能打开…没有检查」＝しかし開けず確認していない）も英語と同様に dry にしないことを検証する。
  it('a Chinese hedged receipt is not dry, exactly like the English one (#9206)', () => {
    const hedged = '未发现新问题，但是我未能打开生成的文件，没有检查它们。';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), hedged);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), hedged);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it.each([
    [
      'a trailing though with a listed marker in the clause',
      'No new issues were found. I could not open the generated files, ' +
        'though.',
    ],
    [
      'a hedge led by Yet',
      'No new issues were found. Yet I could not open the generated files ' +
        'and did not check them.',
    ],
    [
      'a hedge led by unfortunately',
      'No new issues were found; unfortunately the generated files would ' +
        'not open and I did not check them.',
    ],
    [
      'a Chinese hedge with 只是 and listed markers (未能/没有)',
      '未发现新问题，只是我未能打开生成的文件，没有检查它们。',
    ],
    [
      'a comma-led incapacity admission carrying listed markers',
      'No new issues were found, I could not open the generated files and ' +
        'did not check them.',
    ],
    [
      'a hedge riding inside the phrase filler',
      'No new issues found but only skimmed. Re-walked the reconnect state ' +
        'machine.',
    ],
  ])('a hedge is refused wherever it sits: %s (#9213)', (_label, hedged) => {
    // The polarity guard used to enumerate contrast WORDS over unbounded
    // prose: any hedge not on the list (though, Yet, unfortunately, 只是)
    // retired the chunk on the clause that admitted it was not checked,
    // and a hedge inside the phrase's filler (…found but only skimmed.)
    // never reached the clause-only test at all. The contrast list is
    // gone now (#9259): the marker test runs over the match's own prefix
    // plus the clause, so the hedge's POSITION no longer matters — a
    // listed marker in any seat refuses, and every miss fails toward
    // RETIREMENT, the direction this module declares impossible.
    // 極性ガードは以前、際限のない文章に対して逆接の「単語」を列挙していた: 一覧にない留保（though、Yet、unfortunately、只是）は、
    // 確認しなかったと認める節のままチャンクを引退させ、決まり文句の埋め草の中の留保（…found but only skimmed.）は節だけの検査に届きもしなかった。
    // 逆接の一覧は今はない（#9259）: 目印の検査は一致部分自身の前置き＋節に対して走るので、留保の「位置」はもう関係ない。
    // 一覧の目印がどこにあっても拒否し、見逃しはすべて「引退」側（このモジュールが不可能と宣言する方向）に倒れることになる
    // （【補足】だからこそ見逃しを防ぐ網羅的なテストが必要）。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), hedged);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), hedged);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it.each([
    [
      'an incapacity admission carrying a listed marker (unable)',
      'No issues found — I was unable to open the generated files.',
    ],
    [
      'an omission admission carrying a listed marker (failed)',
      'No issues found — I failed to check them.',
    ],
    [
      'an omission admission carrying a listed marker (skipped)',
      'No issues found — I skipped the generated files.',
    ],
    [
      'an omission admission carrying a listed marker (unchecked)',
      'No issues found — left them unchecked.',
    ],
    [
      'a Chinese bare-不 incapacity admission',
      '未发现问题——打不开生成的文件。',
    ],
    ['a Chinese omission verb (跳过)', '未发现问题——跳过了生成的文件。'],
    [
      'a marker riding inside a phrase echo the strip removes',
      'No issues found — no issues, left them unchecked.',
    ],
    [
      'a clause whose substance is only echoed phrases',
      'No issues found — no issues found, no issues found, no issues ' +
        'found.',
    ],
    [
      'a hedge BEFORE the phrase on the same line',
      'I could not check everything, but no new issues — re-walked the ' +
        "retry cap and both changed exports' call sites.",
    ],
    [
      'a filler hedge the lead marker test catches (dash path)',
      'No issues found though only skimmed — re-walked the retry cap and ' +
        "both changed exports' call sites.",
    ],
    [
      'a filler hedge the lead marker test catches (anchored path)',
      'No new issues found though only skimmed. Re-walked the retry cap ' +
        "and both changed exports' call sites.",
    ],
  ])('an executed leak family is refused: %s (#9213)', (_label, leaked) => {
    // The six leak families executed against the real scheduler (#9213
    // on #9206): incapacity/omission admissions the marker list names,
    // zh bare-不 and 跳过, a marker lost to the saturation strip, phrase
    // echoes lending the floor their substance, a hedge BEFORE the
    // phrase the guard never saw, and filler hedges the lead marker
    // test catches on both separator paths (#9259 — the labels used to
    // cite the removed contrast list). Every one read dry twice
    // and retired the chunk — the direction this module declares
    // impossible.
    // 実際のスケジューラーに対して実行した 6 つの漏れの系統（#9206 に対する #9213）: 目印一覧が名指す能力不足・省略の告白、
    // 中国語の「不」単独と「跳过」（飛ばした）、飽和除去で失われた目印、最低基準に中身を貸す決まり文句の繰り返し、ガードが見なかった
    // 決まり文句「より前」の留保、そして先頭の目印検査が両方の区切り経路で捕える埋め草の留保（#9259 — ラベルは以前、削除された逆接一覧を引いていた）。
    // どれも 2 回 dry と読まれてチャンクを引退させた。このモジュールが不可能と宣言する方向である。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), leaked);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), leaked);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it.each([
    [
      // The residue names a walk (`re-walking`) so the refusal comes ONLY
      // from the marker surviving the strip: under the greedy filler-tail
      // strip the marker is swallowed, the walk gate and floor pass, and
      // this case reads dry — the mutation this fixture pins (#9259).
      // 残りの部分は見直し（`re-walking`）を名指すので、拒否は目印が除去を生き延びることから「だけ」来る: 貪欲な埋め草末尾の除去では
      // 目印が飲み込まれ、見直しの関門と最低基準を通ってこのケースは dry と読まれる。この例が固定する変異（mutation）である（#9259）。
      'a listed marker the phrase-strip used to swallow (skipped)',
      'No issues found — no issues found but I skipped the generated ' +
        'files after re-walking the parser.',
    ],
    [
      'an admission on the line BEFORE the receipt (en)',
      'I did not check the generated files.\n' +
        'No issues found — re-walked the retry cap and both changed ' +
        "exports' call sites.",
    ],
    [
      'an admission on the line BEFORE the receipt (zh)',
      '没有检查生成的文件。\n未发现问题——重新走查了重连状态机。',
    ],
    [
      'a self-admission the quoted-span exemption used to blank',
      'No issues found — I "could not open" the generated files.',
    ],
    [
      'a synonym the marker list does not name (overlooked)',
      'No issues found — overlooked the generated files.',
    ],
    [
      'a synonym the marker list does not name (without checking)',
      'No issues found — without checking the generated files.',
    ],
    [
      'a zh synonym the marker list does not name (忽略)',
      '未发现问题——忽略了生成的文件。',
    ],
    [
      'a minus-led hedge before the phrase',
      'Minus the generated files, no issues found — re-walked the retry cap.',
    ],
  ])('a hedge the form closes is refused: %s (#9213)', (_label, leaked) => {
    // The four entrance families executed at the round-4 commit (#9213 on
    // #9206): the greedy phrase strip swallowing its OWN listed marker,
    // an admission outside the receipt line, a quoted self-admission, and
    // synonym vocabulary no marker list closes. The form closes the class
    // where the list cannot: the receipt stands ALONE or reads `unknown`,
    // and the clause names a WALK or reads `unknown` — every miss fails
    // toward audit, the only direction the module header declares.
    // ラウンド 4 のコミットで実行した 4 つの入口の系統（#9206 に対する #9213）: 貪欲な決まり文句の除去が自分の一覧の目印を飲み込む、
    // 受領文の行の外の告白、引用された自己告白、どの目印一覧でも塞げない同義語。形式は一覧では塞げない種類を塞ぐ: 受領文は「単独で」立つか
    // `unknown` と読まれ、節は「見直し」を名指すか `unknown` と読まれる。見逃しはすべて監査側（モジュール冒頭が宣言する唯一の方向）に倒れる。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), leaked);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), leaked);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it('prose on EITHER side of the receipt line is refused alike (#9213)', () => {
    // The clause capture used to run to the END of the return: prose
    // AFTER the receipt line contradicted the phrase while identical
    // prose BEFORE it passed — an executed asymmetry under the line-scope
    // claim the comments stated (#9213). The form reads both sides
    // alike: the receipt stands alone, or the return is not the receipt
    // — named for the side it fell at.
    // 節の取り込みは以前、戻り値の「末尾」まで走った: 受領文の行の「後」の文章は決まり文句と矛盾するとされ、同じ文章が「前」にあると通った。
    // コメントが述べていた行単位の主張の下で実際に起きた非対称性（#9213）。形式は両側を同じに読む: 受領文は単独で立つか、戻り値は受領文ではない。
    // 落ちた側に応じて名前が付く（後なら receipt not alone、前なら receipt not matched）。
    const receiptLine =
      'No new issues found — re-walked the reconnect flow and both ' +
      "changed exports' call sites.";
    const trailing =
      'The list already covered the timer path, so I did not re-report it.';
    transcript(
      record(1, 13, 'chunk 13 round 1 territory walk'),
      receiptLine + '\n' + trailing,
    );
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      receiptLine + '\n' + trailing,
    );
    transcript(
      record(1, 14, 'chunk 14 round 1 territory walk'),
      trailing + '\n' + receiptLine,
    );
    transcript(
      record(2, 14, 'chunk 14 round 2 territory walk'),
      trailing + '\n' + receiptLine,
    );

    const r3 = schedule(3, [13, 14]);
    expect(r3.due).toEqual([13, 14]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not alone; round 2: receipt not alone',
      'chunk 14 — round 1: receipt not matched; round 2: receipt not matched',
    ]);
  });

  it('a clause that names no walk is not dry — the walk gate (#9213)', () => {
    // A clause can clear the substance floor on length and still name no
    // WALK — a conclusion, not a walk — and the unbounded hedge class
    // (`overlooked`, `missed`, 忽略…) rides exactly such clauses. The
    // gate's misses fail toward audit: a walk verb the vocabulary does
    // not name reads `unknown`, never `dry`.
    // 節は長さで中身の最低基準を通っても、「見直し」を何も名指さないことがある（結論であって見直しではない）。際限のない留保の種類
    // （`overlooked`、`missed`、忽略…）はまさにそうした節に乗る。関門の見逃しは監査側に倒れる: 語彙にない見直しの動詞は `dry` ではなく `unknown` と読まれる。
    const noWalk = 'No issues found — the territory is clean.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), noWalk);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), noWalk);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it('layer receipts above the receipt do not break the form (#9213)', () => {
    // A modeled-system diff receipts each walked layer on its own line
    // ABOVE the no-issues line; the form strips those with audit-layers'
    // own matcher, so the receipt still stands alone and retires.
    // モデル化されたシステムの差分では、見直した各レイヤーの受領文を「問題なし」行の「上」にそれぞれ 1 行で書く。形式はそれらを
    // audit-layers.ts 自身の照合器で取り除くので、受領文は依然として単独で立ち、引退する。
    const ret =
      'Layer walked: token-layer — comment tokens and globs examined.\n' +
      'Layer walked: state-propagation — unset and alias paths examined.\n' +
      'No issues found — re-walked the guard state model and both ' +
      "changed exports' call sites.";
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), ret);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), ret);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('a layer label fused onto the receipt line certifies nothing (#9213)', () => {
    // The line-anchored strip only sees OWN-line labels, so a fused one
    // rode the clause: the label's own "walked" passed the walk test and
    // its length the substance floor, certifying a receipt the identical
    // two-line form (above) refuses. The clause is cut at the inline
    // marker, exactly as at an inline `Budget gap:`.
    // 行に固定した除去は「自分の行」のラベルしか見ないので、受領文の行に連結されたラベルは節に乗ってしまった: ラベル自身の "walked" が
    // 見直しの検査を、その長さが最低基準を通り、上の同一内容の 2 行形式なら拒否される受領文を認証していた。節はインラインの目印で切る
    // （インラインの `Budget gap:` とまったく同じ）。
    const fused = 'No issues found — Layer walked: lexing';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), fused);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), fused);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
    // The cut leaves an empty clause, and an empty clause names no walk.
    // 切った後の節は空で、空の節は見直しを名指さない。
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause names no walk; ' +
        'round 2: receipt clause names no walk',
    ]);
  });

  it('a quoted layer line is never stripped — fence and blockquote stay, and fail the form (#9259)', () => {
    // The strip is fence- and blockquote-aware: a QUOTED `Layer walked:`
    // line is prose the return carries, not a receipt the form strips, so
    // the return refuses — the safe direction. A plain line filter would
    // strip these too and let the non-receipt certify; that regression is
    // what these two shapes pin. Chunk 13 fences the layer line above the
    // receipt (no receipt at the anchor); chunk 14 blockquotes it below
    // (prose after the receipt's line).
    // 除去はコードフェンス（```）と引用ブロック（>）を認識する: 「引用された」`Layer walked:` 行は戻り値が運ぶ文章であって形式が除去する
    // 受領文ではないので、戻り値は拒否される（安全な方向）。単純な行フィルターならこれらも除去してしまい、受領文でないものが認証される。
    // その退行（regression）をこの 2 つの形が固定する。チャンク 13 は受領文の上のレイヤー行をフェンスで囲み（先頭に受領文がない）、
    // チャンク 14 は下で引用ブロックにする（受領文の行の後の文章）。
    const fenced =
      '```\nLayer walked: lexing\n```\n' +
      'No issues found — re-walked the parser and the retry cap call sites.';
    const blockquoted =
      'No issues found — re-walked the parser and the retry cap call sites.\n' +
      '> Layer walked: lexing';
    for (const r of [1, 2]) {
      transcript(record(r, 13, `chunk 13 round ${r} territory walk`), fenced);
      transcript(
        record(r, 14, `chunk 14 round ${r} territory walk`),
        blockquoted,
      );
    }

    const r3 = schedule(3, [13, 14]);
    expect(r3.due).toEqual([13, 14]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not matched; round 2: receipt not matched',
      'chunk 14 — round 1: receipt not alone; round 2: receipt not alone',
    ]);
  });

  it('a receipt split across two lines is not dry — the matcher is line-bound (#9213)', () => {
    // Every whitespace element in the matcher used to be `\s`, which
    // matches `\n`: the matcher itself spanned lines and pulled the
    // clause in from a LATER line, so the receipt-is-its-line form
    // refused nothing. Each shape below reads `unknown` — the dangling
    // separator leaves prose after the receipt's (empty) line, and a
    // break before the separator is no receipt at all.
    // 照合器の空白要素は以前すべて `\s` で、これは `\n` にも一致する: 照合器自体が行をまたいで「後の」行から節を引き込んだので、
    // 「受領文はその 1 行」という形式は何も拒否していなかった。下の各形は `unknown` と読まれる: ぶら下がった区切りは受領文の（空の）行の後に
    // 文章を残し、区切りの前の改行はそもそも受領文ではない。
    // 【補足】各タプルは [戻り値, 期待される CertificationFailure]。チャンク 13〜16 に 1 形ずつ割り当てて diagnostics を一括で比較する。
    const shapes: Array<[string, string]> = [
      // Dangling em dash at the end of line 1.
      // 1 行目の末尾にぶら下がった全角ダッシュ（em dash）。
      [
        'No issues found —\nre-walked the parser and the retry cap call sites',
        'receipt not alone',
      ],
      // Break before the separator.
      // 区切りの前での改行。
      [
        'No issues found\n— re-walked the parser and the retry cap call sites',
        'receipt not matched',
      ],
      // Blank line after the dangling separator.
      // ぶら下がった区切りの後の空行。
      [
        'No issues found —\n\nre-walked the parser and the retry cap call sites',
        'receipt not alone',
      ],
      // ASCII hyphen dangling — "stands alone" asks for a space, not `\n`.
      // ぶら下がった ASCII のハイフン。「単独で立つ」には `\n` ではなく空白が必要。
      [
        'No issues found -\nre-walked the parser and the retry cap call sites',
        'receipt not matched',
      ],
    ];
    shapes.forEach(([ret], i) => {
      const chunk = 13 + i;
      transcript(
        record(1, chunk, `chunk ${chunk} round 1 territory walk`),
        ret,
      );
      transcript(
        record(2, chunk, `chunk ${chunk} round 2 territory walk`),
        ret,
      );
    });

    const r3 = schedule(
      3,
      shapes.map((_, i) => 13 + i),
    );
    expect(r3.due).toEqual([13, 14, 15, 16]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual(
      shapes.map(
        ([, failure], i) =>
          `chunk ${13 + i} — round 1: ${failure}; round 2: ${failure}`,
      ),
    );
  });

  it('an innocuous "but" does not block retirement — only a hedge does (#9213)', () => {
    // The clause-contrast refusal used to reject ANY occurrence of a
    // contrast word, so the commonest honest connective — "already in the
    // list, still re-verified, BUT I checked again" — regressed from dry
    // to unknown and blocked retirement on exactly the budgeted runs the
    // optimization exists for. A contrast word without a negation or
    // incapacity marker in its scope contradicts nothing.
    // 節の逆接による拒否は以前、逆接の単語が「どこにでも」現れれば拒んでいたので、最もよくある正直な接続（「既に一覧にあり、再確認済み、
    // でももう一度確認した（BUT I checked again）」）が dry から unknown に退行し、まさにこの最適化が狙う予算付きの実行で引退を妨げた。
    // 否定や能力不足の目印を範囲内に持たない逆接の単語は、何とも矛盾しない。
    const receipt =
      'No new issues were found — re-walked the retry cap and both changed ' +
      "exports' call sites; the list already covered them, but I " +
      're-verified the readers.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】中国語の無害な逆接「不过」（でも）も、否定の目印を伴わなければ受領文の引退を妨げないことを検証する。
  it('an innocuous 不过 does not block the Chinese receipt either (#9213)', () => {
    const receipt =
      '未发现新问题——重新走查了重连状态机与两个已改导出的全部调用点，' +
      '清单已覆盖它们，不过我又核对了一遍。';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('a nested phrase occurrence inside the clause does not truncate it (#9213)', () => {
    // The clause naming the walk naturally repeats the brief's saturated
    // vocabulary plus a colon or dash (`no gaps:`, `no issues —`); the
    // unanchored matcher tried FIRST found the nested occurrence and
    // refused the truncated clause, defeating the widening's purpose on
    // exactly the receipts it was added to admit. The anchored matcher
    // must take the lead.
    // 見直しを名指す節は、指示書の飽和した語彙＋コロンやダッシュ（`no gaps:`、`no issues —`）を自然に繰り返す。先に試していた
    // 固定されない照合器は入れ子の出現を見つけて切り詰めた節を拒否し、拡張がまさに認めるために追加した受領文で拡張の目的を損なっていた。
    // 先頭に固定した照合器が先に判定しなければならない。
    for (const receipt of [
      'No new issues were found. All six layers walked; every gap already ' +
        'on the list.',
      'No new issues were found. Re-walked the scheduler: all of it cold.',
    ]) {
      transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
      transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

      const r3 = schedule(3, [13]);
      expect(r3.due).toEqual([]);
      expect(r3.converged).toBe(true);
    }
  });

  it('a budget-gap line parted by a blank line does not block the receipt (#9213)', () => {
    // Stripping the disclosure line leaves a leading blank when it sat a
    // paragraph above the receipt; the anchored matcher's ^ must not die
    // on strip's own leftover whitespace.
    // 開示行が受領文の 1 段落上にあった場合、それを除去すると先頭に空行が残る。先頭固定の照合器の ^ が、除去自身が残した空白で失敗してはならない。
    const receipt =
      'Budget gap: walked the parser only\n\n' +
      'No new issues found. Re-walked the reconnect state machine.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('quoting the stock phrase to NEGATE it is not a receipt (#9206)', () => {
    // A return that names the phrase inside a negation matched mid-text
    // once the stops widened: the quoted phrase opened a clause out of
    // the negation's own tail, and the chunk retired on the sentence
    // that said it was not checked. Sentence-punctuation separators open
    // a clause only when the phrase LEADS the return — a quotation is
    // never the lead.
    // 否定の中で決まり文句を名指す戻り値は、区切りが広がると文の途中で一致した: 引用された決まり文句が否定の末尾から節を開き、
    // 確認しなかったと述べる文でチャンクが引退した。文の句読点による区切りは、決まり文句が戻り値の「先頭」にあるときだけ節を開く。
    // 引用は決して先頭ではない。
    const quoted =
      'I cannot write "No new issues were found." I could not open the ' +
      'generated files and did not check them.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), quoted);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), quoted);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it('a quoted phrase with a marker-free walk clause is refused ONLY by the anchor (#9259)', () => {
    // The clause after the quoted phrase names a walk and dodges every
    // marker, so no other bar can refuse this return: an unanchored
    // sentence-punctuation separator would open a clause out of the
    // quotation and retire the chunk — the mutation this pins. (The
    // sibling above carries `not` in its clause, so it falls at the
    // polarity bar no matter where the anchor sits.)
    // 引用された決まり文句の後の節は見直しを名指し、どの目印もかわすので、他の基準ではこの戻り値を拒否できない: 先頭に固定しない
    // 文の句読点による区切りなら、引用から節を開いてチャンクを引退させてしまう。それがこのテストが固定する変異である。
    // （上の兄弟テストは節に `not` を含むので、固定の位置に関係なく極性の基準で落ちる。）
    const quoted =
      'I cannot write "No new issues were found." I re-walked the ' +
      'parser and its call sites this round.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), quoted);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), quoted);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not matched; round 2: receipt not matched',
    ]);
  });

  it('a hedged clause carrying a code span is refused by polarity, not saved by the object (#9259)', () => {
    // The object escape hatch lives inside the substance floor, BELOW the
    // polarity bar: a clause that contradicts the phrase is refused
    // whatever it names. Reordering those checks retires this shape with
    // no other red test — the mutation this pins.
    // 目的語による抜け道（コードスパンなどの名指しされた対象）は中身の最低基準の中にあり、極性の基準より「下」にある: 決まり文句と
    // 矛盾する節は、何を名指していても拒否される。これらの検査の順序を入れ替えると、他のテストが一つも赤くならずにこの形が引退してしまう。
    // それがこのテストが固定する変異である。
    const hedged =
      'No new issues found; I could not open `gen/output.ts` and left ' +
      'it unchecked.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), hedged);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), hedged);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause contradicts the phrase; round 2: receipt clause contradicts the phrase',
    ]);
  });

  it('a transcript that never reads the diff reads "no read of the diff", even with territory baked (#9259)', () => {
    // Crosses the two adjacent bars: the record bakes a diff window (so
    // territory is non-empty) and the transcript's only successful call
    // reads the brief instead. The `diffToolCalls === 0` bar must answer
    // first — swapped, this shape mislabels as a range-overlap mismatch
    // and sends the operator hunting the wrong mismatch.
    // 隣接する 2 つの基準を交差させる: 記録は差分の読み取り範囲を焼き込み（テリトリーは空でない）、トランスクリプトの唯一の成功した呼び出しは
    // 代わりに指示書を読む。`diffToolCalls === 0` の基準が先に答えなければならない。入れ替えるとこの形は範囲の重なりの不一致と誤って
    // ラベル付けされ、運用者は間違った不一致を探すことになる。
    // 【補足】「焼き込み（bake）」＝作成側がプロンプトに read_file(offset, limit) 行を書き込み、そのチャンクが読むべき差分の行範囲を指定すること。
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} walk — ` +
          `read_file(file_path="${diff}", offset=1000, limit=200)`,
      );
      transcript(built, DRY, 1, join(dir, 'brief.md'), 0, 50);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: no read of the diff; round 2: no read of the diff',
    ]);
  });

  it('a yield suppresses the diagnostic for the chunk it explains (#9259)', () => {
    // The certifiable gate requires the last two outcomes to be free of
    // yields: round 1 reads `unknown`, round 2 yields, and the round-3
    // schedule stays silent — the yield already explains the chunk's
    // heat. Dropping the gate emits the round-1 failure here and no other
    // test notices — the mutation this pins.
    // 認証可能かの関門は、直近 2 回の結果に指摘がないことを要求する: ラウンド 1 は `unknown`、ラウンド 2 は指摘を出し、ラウンド 3 の
    // スケジュールは何も出さない（指摘が既にチャンクの熱さを説明している）。関門を外すとここでラウンド 1 の失敗が出力されるのに、
    // 他のテストは気付かない。それがこのテストが固定する変異である。
    transcript(
      record(1, 13, 'chunk 13 round 1 territory walk'),
      'Walked the territory carefully and studied every edge case in it.',
    );
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), YIELD);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([]);
  });

  it('the bare stock sentence stays unknown through the widened class (#9206)', () => {
    // The widening admits the stop; the substance floor still refuses the
    // clause. `No issues found.` opens an EMPTY clause, and a receipt with
    // nothing after it proves no walk whatever separator let it through.
    // 拡張はピリオドを認めるが、中身の最低基準は依然としてその節を拒否する。`No issues found.` は「空の」節を開き、後に何もない受領文は、
    // どの区切りで通ったにせよ見直しを何も証明しない。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), WHIFF);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), WHIFF);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it('diagnoses a twice-audited chunk no transcript certified (#9206)', () => {
    // The silent half of the reported loop: records on disk, launches that
    // match none of them (an undelivered build, a paraphrase), and rounds
    // that re-audited without a word. The schedule now names the bar.
    // 報告されたループの「黙った」半分: ディスク上に記録はあるが、どれとも一致しない起動（配送されなかった作成、言い換え）があり、
    // ラウンドは一言もなく再監査していた。今ではスケジュールが落ちた基準を名指しする。
    record(1, 13, 'chunk 13 round 1 territory walk');
    record(2, 13, 'chunk 13 round 2 territory walk');

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: no matching transcript; round 2: no matching transcript',
    ]);
  });

  it('diagnoses a matched transcript whose receipt fell at a named bar (#9206)', () => {
    // The launch pairs, the agent opened the territory — but the return
    // carries no structural receipt at all. The diagnostic says WHICH bar,
    // so the reader is not left with `unknown` and a destroyed record dir.
    // 起動は対応付き、エージェントはテリトリーを開いた。しかし戻り値には構造化された受領文がまったくない。診断は「どの」基準かを述べるので、
    // 読者の手元に `unknown` と破棄された記録ディレクトリだけが残ることはない。
    const noReceipt =
      'Walked the territory carefully and studied every edge case in it.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), noReceipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), noReceipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not matched; round 2: receipt not matched',
    ]);
  });

  it('diagnoses per round — a dry round beside a failed one names only the failure (#9206)', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    record(2, 13, 'chunk 13 round 2 territory walk'); // undelivered （配送されなかった）

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 2: no matching transcript',
    ]);
  });

  // 【補足】指摘を出したチャンクは熱い理由が明らかなので diagnostics を出さないこと（ノイズを避ける）を検証する。
  it('does not diagnose a yielded chunk — a yield explains its own heat (#9206)', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), YIELD);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([]);
  });

  it('diagnoses a launch that never read the diff (#9206)', () => {
    // A successful call ELSEWHERE (the brief) clears the tool-call bar
    // but not the diff-read bar; the diagnostic must name the second one
    // — a rename or a swap of the two bars would otherwise send the
    // reader hunting the wrong mismatch.
    // 「別の場所」（指示書）での成功した呼び出しはツール呼び出しの基準は満たすが、差分読み取りの基準は満たさない。診断は 2 つ目を
    // 名指ししなければならない。そうでなければ、名前の変更や 2 つの基準の入れ替えで、読者は間違った不一致を探すことになる。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        DRY,
        1,
        join(dir, 'brief.md'),
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: no read of the diff; round 2: no read of the diff',
    ]);
  });

  it('diagnoses a diff read that missed the baked territory (#9206)', () => {
    // The record bakes the chunk's window; the auditor read elsewhere in
    // the file. The territory bar names the miss.
    // 記録はチャンクの読み取り範囲（1000 行目から 200 行）を焼き込み、監査担当はファイルの別の場所（0 行目から 50 行）を読んだ。
    // テリトリーの基準がその外れを名指しする。
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} walk — ` +
          `read_file(file_path="${diff}", offset=1000, limit=200)`,
      );
      transcript(built, DRY, 1, diff, 0, 50);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: territory read missing; round 2: territory read missing',
    ]);
  });

  it('diagnoses a transcript with no successful tool calls (#9259)', () => {
    // The whiff shape — prose and nothing else — falls at the very first
    // bar, and the diagnostic names it instead of collapsing into a
    // downstream refusal.
    // 空振りの形（文章だけで他に何もない）は最初の基準で落ち、診断は下流の拒否に紛れずにそれを名指しする。
    for (const r of [1, 2]) {
      transcript(record(r, 13, `chunk 13 round ${r} territory walk`), DRY, 0);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: no successful tool calls; round 2: no successful tool calls',
    ]);
  });

  it('diagnoses a receipt whose clause names no walk (#9206)', () => {
    // The receipt matches and every tool-call bar clears — but the clause
    // after the separator carries neither a walk verb nor a named object,
    // so the walk gate is the bar that fell, and the diagnostic says so.
    // 受領文は一致し、ツール呼び出しの基準もすべて通る。しかし区切りの後の節は見直しの動詞も名指しされた対象も持たないので、
    // 落ちたのは見直しの関門であり、診断はそう述べる。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No new issues found — all good.',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause names no walk; round 2: receipt clause names no walk',
    ]);
  });

  it('diagnoses a clause that names a walk but stays under the substance floor (#9259)', () => {
    // `walked lexing` clears the walk gate on its verb and then falls at
    // the floor (13 flattened characters, no object) — pinning the
    // floor's own refusal, which the walk-gate fixture above cannot reach.
    // `walked lexing` は動詞で見直しの関門を通り、その後最低基準で落ちる（平坦化して 13 文字、対象なし）。
    // 上の見直しの関門のテストでは届かない、最低基準自身の拒否を固定する。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No issues found — walked lexing',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause too thin; round 2: receipt clause too thin',
    ]);
  });

  it('diagnoses a lead-side hedge as the lead contradicting the phrase (#9259)', () => {
    // The hedge rides the receipt's own filler, before the clause: the
    // lead is the bar that fell, and the name says so — distinct from a
    // clause-side admission.
    // 留保は節の前、受領文自身の埋め草に乗っている: 落ちた基準は先頭（lead）であり、名前もそう述べる。節側の告白とは区別される。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No issues found but only skimmed. Re-walked the parser.',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt lead contradicts the phrase; round 2: receipt lead contradicts the phrase',
    ]);
  });

  // 【補足】節側の告白（but skipped …）は lead ではなく clause の矛盾として診断されることを検証する（上のテストとの対）。
  it('diagnoses a clause-side admission as the clause contradicting the phrase (#9259)', () => {
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No issues found — re-walked the parser but skipped the generated files',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause contradicts the phrase; round 2: receipt clause contradicts the phrase',
    ]);
  });

  it('diagnoses an ambiguous launch — one transcript matching several records (#9206)', () => {
    // Two same-round records (a repair rebuild), ONE transcript handed
    // both blocks: it certifies neither, and the diagnostic names the
    // ambiguity instead of leaving an unexplained `unknown`.
    // 同じラウンドの記録が 2 件（修復のための再作成）あり、1 件のトランスクリプトに両方のブロックが渡された: どちらも認証せず、
    // 診断は説明のない `unknown` のままにせず曖昧さを名指しする。
    for (const r of [1, 2]) {
      const a = record(r, 13, `chunk 13 round ${r} walk`, 'aaa111');
      const b = record(
        r,
        13,
        `chunk 13 round ${r} rules-corrected rebuild walk`,
        'fff999',
      );
      transcript([a, b].join('\n\n'), DRY);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: launch matched multiple records; round 2: launch matched multiple records',
    ]);
  });

  it("parroting the brief's own example receipt is not dry", () => {
    // Every reverse auditor is handed this exact sentence as the model
    // answer; a clause that echoes it names nothing the agent examined
    // itself, whatever its length.
    // すべての逆監査担当にはこの文がそのまま模範解答として渡される。それをオウム返しする節は、長さに関係なく、
    // エージェント自身が調べたものを何も名指ししていない。
    // 【補足】REVERSE_AUDIT_EXAMPLE_RECEIPT は agent-briefs.ts で定義された指示書の受領文の例。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      `${REVERSE_AUDIT_EXAMPLE_RECEIPT}.`,
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('a case-shifted echo of the example receipt is not dry either (#9213)', () => {
    // The example clause starts lowercase because it continues the model
    // receipt mid-sentence; the widened sentence-punctuation separators
    // let a parroting auditor open it as a NEW sentence — capitalized —
    // and the case-sensitive compare never saw it. No honest clause
    // contains the model clause verbatim in any casing.
    // 例の節は模範の受領文の文中から続くので小文字で始まる。広げた文の句読点による区切りは、オウム返しする監査担当がそれを
    // 「新しい」文（先頭大文字）として始めることを許し、大文字小文字を区別する比較はそれを見逃した。正直な節が模範の節を
    // 大文字小文字を問わずそのまま含むことはない。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      'No issues found. Re-walked the reconnect state machine and the ' +
        "two changed exports' call sites; every gap I checked was " +
        'already in the list',
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it("a doubled stock sentence is not dry — the parrot bar refuses the brief's own example (#9213)", () => {
    // The stock sentence pasted twice: the doubled clause RESTATES the
    // all-clear core twice over, so the restatement bar is the bar that
    // falls (#9272 — an earlier form credited the parrot bar, and before
    // that the substance floor; the form's refusal lands earlier now).
    // 決まり文句を 2 回貼り付けたもの: 2 倍にした節は「問題なし」の核心を 2 度言い直すので、落ちるのは言い直しの基準
    // （#9272 — 以前の形式ではオウム返しの基準が、その前は中身の最低基準が拒否していた。今は形式の拒否がより早く働く）。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      'No issues found. Re-walked the reconnect state machine and the ' +
        "two changed exports' call sites; every gap I checked was " +
        'already in the list. No issues found. Re-walked the reconnect ' +
        "state machine and the two changed exports' call sites; every " +
        'gap I checked was already in the list',
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('an echo cannot lend the floor its substance — the restatement bar refuses it first (#9272)', () => {
    // The clause carries a walk verb, but every flat character past it is
    // an echoed all-clear — a restatement, which the form refuses before
    // any floor measurement runs (the strip-measure ordering this test
    // once pinned is unreachable now: no clause with a core in it
    // survives the restatement bar to be measured).
    // 節は見直しの動詞を持つが、その後の平坦な文字はすべて「問題なし」の繰り返し、つまり言い直しであり、形式は最低基準の測定の前に拒否する
    // （このテストがかつて固定していた「除去してから測る」順序は今では到達不能: 核心を含む節で言い直しの基準を生き延びて測定されるものはない）。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        'No issues found — re-walked, no issues found, no issues found.',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause restates the all-clear; round 2: receipt clause restates the all-clear',
    ]);
  });

  it('a Chinese clause of four ideographs clears the substance floor (#9259)', () => {
    // The CJK floor branch (>= 4 ideographs) — every prior zh dry fixture
    // used a ~30-char clause that the 20-char branch would have passed
    // anyway, leaving this branch pinned by nothing.
    // CJK（漢字）用の最低基準の分岐（表意文字 4 文字以上）。これまでの zh の dry の例はどれも約 30 文字の節で、20 文字の分岐でも通ってしまうため、
    // この分岐を固定するものが何もなかった。
    // 【補足】「走查解析」＝「解析（パーサー）を見直した」の 4 文字。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        '未发现问题——走查解析',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
  });

  it('a Chinese clause of three ideographs stays under the floor (#9259)', () => {
    // One ideograph short of the CJK branch and far under 20 flattened
    // characters, with a walk verb carrying it past the walk gate — the
    // floor is the bar that falls.
    // CJK の分岐に 1 文字足りず、平坦化した 20 文字にも遠く及ばない。見直しの動詞（走查）があるので見直しの関門は通り、落ちるのは最低基準。
    for (const r of [1, 2]) {
      transcript(
        record(r, 13, `chunk 13 round ${r} territory walk`),
        '未发现问题——走查了',
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt clause too thin; round 2: receipt clause too thin',
    ]);
  });

  it('a quoted marker inside the clause contradicts the phrase (#9213)', () => {
    // The polarity domain used to exempt quoted spans — and a
    // self-admission wrapped in quotes — `I "could not open" the
    // generated files` — blanked to nothing and retired the chunk
    // (#9213). The exemption is gone: a quoted marker contradicts the phrase exactly
    // as a bare one, and an honest clause quoting a marker-carrying
    // label pays the refusal — the direction every failure here fails.
    // 極性の判定範囲は以前、引用部分を除外していた。そのため引用符で包んだ自己告白（`I "could not open" the generated files`）は
    // 空になってチャンクを引退させた（#9213）。除外は廃止された: 引用された目印も裸の目印とまったく同様に決まり文句と矛盾し、
    // 目印を含むラベルを引用する正直な節は拒否という代償を払う。ここでのすべての失敗が倒れる方向である。
    const receipt =
      'No issues found — the "could not reproduce" note was already ' +
      "known; re-walked the retry cap and both changed exports' call " +
      'sites.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  // 【補足】閉じていないバッククォート 1 個は「名指しされた対象」（コードスパン）とみなさないことを検証する。
  it('a stray backtick is not a named object — only an enclosed span is', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      'No new issues found — all good. `',
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('an enclosed code span still names an object', () => {
    // Short enough that ONLY the span shortcut can clear it.
    // 十分短いので、これを通せるのはコードスパンの近道「だけ」。
    const receipt = 'No issues found — `retry-cap`.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】スラッシュを含む接続詞「and/or」をファイルパス（名指しされた対象）と誤認しないことを検証する。
  it('the conjunction "and/or" is not a path', () => {
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk'),
      'No issues found — and/or cases.',
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('a real path still names an object — dotted extension, one slash', () => {
    // Short enough that ONLY the path shortcut can clear it.
    // 十分短いので、これを通せるのはパスの近道「だけ」。
    const receipt = 'No issues found — checked src/pay.ts.';
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), receipt);
    transcript(record(2, 13, 'chunk 13 round 2 territory walk'), receipt);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('a diff read outside the baked territory is not dry', () => {
    // The record bakes the chunk's read; the transcript's only diff read
    // is elsewhere in the file. The receipt reads `unknown` whatever it
    // says — an auditor that never opened the territory has no claim on
    // it, and no other stage re-asks the question.
    // 記録はチャンクの読み取りを焼き込み、トランスクリプトの唯一の差分読み取りはファイルの別の場所。受領文は何を言おうと `unknown` と読まれる:
    // テリトリーを開かなかった監査担当にはそれについて主張する資格がなく、他のどの段階もこの問いを問い直さない。
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} walk — ` +
          `read_file(file_path="${diff}", offset=1000, limit=200)`,
      );
      transcript(built, DRY, 1, diff, 0, 50);
    }

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('an overlapping read of the baked territory still retires', () => {
    // Overlap is the bar, not containment: the second audit pages the
    // territory, and its half-read still lands inside.
    // 基準は包含ではなく重なり: 2 回目の監査はテリトリーをページ送りで読み、その半分の読み取り（1100 行目から 50 行）も範囲内に入る。
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} walk — ` +
          `read_file(file_path="${diff}", offset=1000, limit=200)`,
      );
      transcript(
        built,
        DRY,
        1,
        diff,
        r === 1 ? 1000 : 1100,
        r === 1 ? 200 : 50,
      );
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('findings prose quoting a read window cannot widen the territory', () => {
    // The record is the FOLDED launch prompt — the cumulative findings
    // list rides inside it, verbatim. Prose quoting ANY `offset=N,
    // limit=M` pair (a read_file call under discussion; this PR's own
    // review threads do) used to inject the range into the territory, and
    // any-overlap-with-any-range passes: an auditor whose only diff read
    // was lines 1-50 retired a chunk whose territory is 1001-1200 the
    // moment a finding quoted `offset=0, limit=50`. Only the read aimed
    // at the diff is territory.
    // 記録は「折り畳んだ」起動プロンプトで、累積の指摘一覧がそのまま中に入っている。任意の `offset=N, limit=M` の組を引用する文章
    // （議論中の read_file 呼び出し。この PR 自身のレビュースレッドでも起きる）は以前、その範囲をテリトリーに注入し、「どれかの範囲と少しでも
    // 重なれば合格」となった: 差分の読み取りが 1〜50 行目だけの監査担当が、指摘が `offset=0, limit=50` を引用した途端に、テリトリーが
    // 1001〜1200 行目のチャンクを引退させた。テリトリーは差分を対象とする読み取りだけである。
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} walk\n` +
          '## Already confirmed — do not re-report these\n' +
          'the earlier read used read_file(offset=0, limit=50)\n' +
          `read_file(file_path="${diff}", offset=1000, limit=200)`,
      );
      transcript(built, DRY, 1, diff, 0, 50);
    }

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('the real baked read still retires beside noisy findings', () => {
    // The positive control for the bound scan: the same findings noise,
    // and the auditor opens the territory itself.
    // 範囲を限定した走査に対する陽性の対照: 同じ指摘のノイズがあり、監査担当はテリトリーそのものを開く。
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} walk\n` +
          '## Already confirmed — do not re-report these\n' +
          'the earlier read used read_file(offset=0, limit=50)\n' +
          `read_file(file_path="${diff}", offset=1000, limit=200)`,
      );
      transcript(built, DRY, 1, diff, 1000, 200);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  it('quoting a WHOLE cumulative-list entry is not a yield', () => {
    // The cumulative list rides in the launch prompt as full blocks —
    // File AND Severity — and an auditor justifying "already covered"
    // can quote one whole. A file line appearing verbatim in its own
    // launch prompt marks the quotation — the filing check refuses it;
    // the FORM then refuses the return's prose lead (#9213).
    // 累積の一覧は起動プロンプトに完全なブロック（File と Severity）として入っており、「既に対応済み」と正当化する監査担当はその 1 件を
    // 丸ごと引用することがある。自分の起動プロンプトにそのまま現れるファイル行は引用の印になり、提出の検査はそれを拒む。
    // その後、形式が戻り値の前置きの文章を拒否する（#9213）。
    const quoted =
      'The list already carries this entry, so it is not re-reported:\n' +
      '- **File:** src/pay.ts:42\n' +
      '- **Severity:** Suggestion\n\n' +
      DRY;
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} territory\n**File:** src/pay.ts:42`,
      );
      transcript(built, quoted);
    }

    const r3 = schedule(3, [13]);
    // Not a yield — the entry is on the list — but not the receipt FORM
    // either: the quotation's prose leads the return, and prose before
    // the phrase is the executed leak family the form closes (#9213).
    // The diagnostic proves the echo reached the form, not the filing
    // check: a yield suppresses its diagnostic.
    // 指摘ではない（項目は一覧にある）が、受領文の「形式」でもない: 引用の文章が戻り値の先頭にあり、決まり文句の前の文章は、形式が塞ぐ
    // 実際に起きた漏れの系統である（#9213）。診断は、引用が提出の検査ではなく形式まで到達したことを証明する（指摘なら診断は抑制される）。
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not matched; round 2: receipt not matched',
    ]);
  });

  it('an auditor that SKIPPED the findings read cannot retire the chunk', () => {
    // The comparison against known findings IS the audit's method, and the
    // brief instructs the read. Two dry receipts from auditors that skipped
    // it would retire the chunk on a comparison nobody made. The fixture
    // builder models the compliant read automatically, so this one writes
    // its transcripts by hand, minus the read.
    // 既知の指摘との比較こそが監査の方法であり、指示書はその読み取りを命じている。それを飛ばした監査担当からの dry 受領文 2 件は、
    // 誰も行っていない比較に基づいてチャンクを引退させてしまう。テスト用の作成ヘルパー（transcript()）は規則どおりの読み取りを自動で模倣するので、
    // このテストはその読み取りを除いたトランスクリプトを手で書く。
    for (const r of [1, 2]) {
      const findingsFile = writeFindingsFile(
        plan,
        `reverse-audit--round-${r}--skip99`,
        '- **File:** src/pay.ts:42 — the double charge\n' +
          '- **Severity:** Suggestion\n',
      );
      const built = record(
        r,
        13,
        `chunk 13 round ${r} territory\n` +
          `read_file(file_path="${findingsFile}")`,
      );
      const id = `aud-skip-${r}`;
      const base = {
        agentId: id,
        agentName: 'general-purpose',
        sessionId: 'S1',
      };
      writeFileSync(
        join(dir, 'subagents', 'S1', `agent-${id}.jsonl`),
        [
          JSON.stringify({
            ...base,
            type: 'user',
            message: { role: 'user', parts: [{ text: built }] },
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
                    args: { file_path: diff, offset: 0, limit: 100 },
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
                    response: { output: 'diff bytes' },
                  },
                },
              ],
            },
          }),
          JSON.stringify({
            ...base,
            type: 'assistant',
            message: { role: 'model', parts: [{ text: DRY }] },
          }),
        ].join('\n') + '\n',
      );
    }

    const r3 = schedule(3, [13]);
    // The receipts do not classify, both rounds read `unknown`, and the
    // chunk stays hot.
    // 受領文は分類されず、両ラウンドとも `unknown` と読まれ、チャンクは熱いまま。
    expect(r3.due).toEqual([13]);
  });

  /** A transcript whose FINAL text is followed by more tool traffic — the
   *  died-mid-flight shape: `returned: false`, narration only.
   *
   *  日本語
   *  「最後の」テキストの後にさらにツールのやり取りが続くトランスクリプト。実行途中で落ちた形で、`returned: false`（戻らなかった）、
   *  テキストは途中経過の語りだけ。 */
  function deadTranscript(launchPrompt: string, narration: string): void {
    const id = `aud-dead-${++seq}`;
    const base = {
      agentId: id,
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    const call = JSON.stringify({
      ...base,
      type: 'assistant',
      message: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'read_file',
              args: { file_path: diff, offset: 0, limit: 100 },
            },
          },
        ],
      },
    });
    const result = JSON.stringify({
      ...base,
      type: 'tool_result',
      message: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'read_file',
              response: { output: 'diff bytes' },
            },
          },
        ],
      },
    });
    writeFileSync(
      join(dir, 'subagents', 'S1', `agent-${id}.jsonl`),
      [
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', parts: [{ text: launchPrompt }] },
        }),
        call,
        result,
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: narration }] },
        }),
        // The traffic AFTER the text is what makes it narration: the agent
        // went on working and the process died mid-walk.
        // テキストの「後」のやり取りがそれを途中経過の語りにする: エージェントは作業を続け、プロセスは見直しの途中で落ちた。
        call,
        result,
      ].join('\n') + '\n',
    );
  }

  it('a died-mid-flight narration carrying a receipt shape classifies nothing', () => {
    // `finalText` keeps the last non-empty assistant text, narration
    // included — an auditor that printed a receipt-shaped progress line and
    // was killed mid-walk must not read `dry`. Two such corpses would
    // retire the chunk on an audit that never finished.
    // `finalText` は語りも含めて最後の空でないアシスタントのテキストを保持する。受領文の形の進捗行を出力して見直しの途中で
    // 強制終了された監査担当を `dry` と読んではならない。そうした「遺体」が 2 つあると、終わらなかった監査でチャンクが引退してしまう。
    deadTranscript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    deadTranscript(record(2, 13, 'chunk 13 round 2 territory walk'), DRY);

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.converged).toBe(false);
  });

  it('a filed YIELD survives a skipped findings read — the bar gates dry only', () => {
    // The findings-read bar exists so a no-issues receipt cannot certify a
    // comparison nobody made. Applied BEFORE classification it also
    // suppressed filed findings: round 2's yielder skipped the list read,
    // its yield vanished, the compliant dry sibling carried the round, and
    // the chunk retired WITH a live finding on it.
    // 指摘一覧を読んだかの基準は、誰も行っていない比較を「問題なし」の受領文が認証できないようにするためにある。それを分類の「前」に
    // 適用すると、提出された指摘まで抑え込んでしまった: ラウンド 2 で指摘を出した監査担当は一覧の読み取りを飛ばしており、その指摘は消え、
    // 規則どおりの dry の兄弟がラウンドを決め、チャンクは生きている指摘を抱えたまま引退した。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    const findingsFile = writeFindingsFile(
      plan,
      'reverse-audit--round-2--yield7',
      '- **File:** src/pay.ts:42 — the double charge\n' +
        '- **Severity:** Suggestion\n',
    );
    const built = record(
      2,
      13,
      `chunk 13 round 2 territory walk\n` +
        `read_file(file_path="${findingsFile}")`,
    );
    // The yielder, by hand: territory read, NO findings read, a new finding.
    // 指摘を出す監査担当を手で書く: テリトリーは読み、指摘一覧は読まず、新しい指摘を 1 件出す。
    const id = `aud-yielder-${++seq}`;
    const base = {
      agentId: id,
      agentName: 'general-purpose',
      sessionId: 'S1',
    };
    writeFileSync(
      join(dir, 'subagents', 'S1', `agent-${id}.jsonl`),
      [
        JSON.stringify({
          ...base,
          type: 'user',
          message: { role: 'user', parts: [{ text: built }] },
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
                  args: { file_path: diff, offset: 0, limit: 100 },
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
                  response: { output: 'diff bytes' },
                },
              },
            ],
          },
        }),
        JSON.stringify({
          ...base,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: YIELD }] },
        }),
      ].join('\n') + '\n',
    );
    // The compliant dry sibling for the same record (the helper models the
    // findings read automatically).
    // 同じ記録に対する規則どおりの dry の兄弟（ヘルパーは指摘一覧の読み取りを自動で模倣する）。
    transcript(built, DRY);

    const r3 = schedule(3, [13]);
    // yielded outranks dry: round 2 is hot and the chunk stays due.
    // yielded は dry より優先: ラウンド 2 は熱く、チャンクは対象のまま。
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });

  it('quoting a WHOLE entry from the findings FILE is not a yield (post-#8597 shape)', () => {
    // Since #8597 the cumulative list rides a digest-named `.findings.md`
    // file the launch prompt points at, not the prompt itself. The echo
    // guard must read the list back from that file: quoting the whole
    // entry the auditor was told not to re-report is not a yield — and
    // the form refuses the return's prose lead, like the prompt twin.
    // #8597 以降、累積の一覧はプロンプト自体ではなく、起動プロンプトが指すダイジェスト名の `.findings.md` ファイルに入っている。
    // 引用ガードはそのファイルから一覧を読み戻さなければならない: 再報告しないよう言われた項目を丸ごと引用することは指摘ではない。
    // そして形式は、プロンプト側の双子と同様に戻り値の前置きの文章を拒否する。
    const quoted =
      'The list already carries this entry, so it is not re-reported:\n' +
      '- **File:** src/pay.ts:42\n' +
      '- **Severity:** Suggestion\n\n' +
      DRY;
    for (const r of [1, 2]) {
      const findingsFile = writeFindingsFile(
        plan,
        `reverse-audit--round-${r}--abc123`,
        '- **File:** src/pay.ts:42 — the double charge\n' +
          '- **Severity:** Suggestion\n',
      );
      const built = record(
        r,
        13,
        `chunk 13 round ${r} territory\n` +
          `read_file(file_path="${findingsFile}")`,
      );
      transcript(built, quoted);
    }

    const r3 = schedule(3, [13]);
    // The echo guard reads the list back from the findings file — the
    // quotation is not a filing — and the form refuses the prose lead
    // exactly like the prompt-side twin (#9213).
    // 引用ガードは指摘ファイルから一覧を読み戻し（引用は提出ではない）、形式はプロンプト側の双子とまったく同じく前置きの文章を拒否する（#9213）。
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
    expect(r3.diagnostics).toEqual([
      'chunk 13 — round 1: receipt not matched; round 2: receipt not matched',
    ]);
  });

  it('a MISSING findings file fails toward auditing — the quotation reads as a yield', () => {
    // The pointer is there but the list is gone (a cleaned-up record dir):
    // the guard falls back to the prompt, no entry matches, and the quoted
    // block keeps the chunk hot — the module's failure direction.
    // ポインタはあるが一覧が消えている（片付けられた記録ディレクトリ）: ガードはプロンプトにフォールバックし、どの項目とも一致せず、
    // 引用ブロックはチャンクを熱いままにする。モジュールの失敗の方向である。
    const quoted =
      'The list already carries this entry, so it is not re-reported:\n' +
      '- **File:** src/pay.ts:42\n' +
      '- **Severity:** Suggestion\n\n' +
      DRY;
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} territory\n` +
          `read_file(file_path="${join(dir, 'gone.findings.md')}")`,
      );
      transcript(built, quoted);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.converged).toBe(false);
  });

  it('a pointer outside the record dir is not followed — degrades to the prompt', () => {
    // The echo guard reads the pointer the record carries, confined to this
    // plan's record dir. A prompt whose `.findings.md` path escapes it
    // (here: a list sitting outside, with the quoted entry in it) must NOT
    // be read — the guard falls back to the prompt, no entry matches, and
    // the quotation keeps the chunk hot rather than reading an arbitrary path.
    // 引用ガードは記録が持つポインタを、この計画の記録ディレクトリ内に限定して読む。`.findings.md` のパスがそこから逃げ出すプロンプト
    // （ここでは外に置いた、引用された項目を含む一覧）は読んでは「ならない」: ガードはプロンプトにフォールバックし、どの項目とも一致せず、
    // 任意のパスを読む代わりに引用がチャンクを熱いままにする。
    // 【補足】ディレクトリ外への参照を拒むのは、パストラバーサル（path traversal）的な細工で引用ガードを騙されないためのセキュリティ上の制約。
    const outside = join(dir, 'outside.findings.md');
    writeFileSync(
      outside,
      '- **File:** src/pay.ts:42 — the double charge\n' +
        '- **Severity:** Suggestion\n',
    );
    const quoted =
      'The list already carries this entry, so it is not re-reported:\n' +
      '- **File:** src/pay.ts:42\n' +
      '- **Severity:** Suggestion\n\n' +
      DRY;
    for (const r of [1, 2]) {
      const built = record(
        r,
        13,
        `chunk 13 round ${r} territory\n` + `read_file(file_path="${outside}")`,
      );
      transcript(built, quoted);
    }

    const r3 = schedule(3, [13]);
    expect(r3.due).toEqual([13]);
    expect(r3.converged).toBe(false);
  });

  it('a missing findings file is not cross-contaminated between chunks of a round', () => {
    // Every chunk of a round points at the SAME (chunk-free) findings file.
    // When it is missing, each record must fall back to its OWN prompt as the
    // echo-guard corpus — not to a sibling chunk's prompt cached under the
    // shared pointer. Here chunk 13's prompt carries a `**File:**` line that
    // chunk 14 quotes; if chunk 14 were handed chunk 13's prompt, the quote
    // would match and chunk 14 would wrongly skip-to-dry.
    // ラウンドの全チャンクは「同じ」（チャンクを含まない名前の）指摘ファイルを指す。それが無い場合、各記録は引用ガードの資料として
    // 「自分の」プロンプトにフォールバックしなければならず、共有ポインタの下にキャッシュされた兄弟チャンクのプロンプトであってはならない。
    // ここでチャンク 13 のプロンプトは `**File:**` 行を持ち、チャンク 14 はそれを引用する。チャンク 14 にチャンク 13 のプロンプトが渡されると、
    // 引用が一致してチャンク 14 は誤って dry 扱いになってしまう。
    const missing = join(promptRecordDir(plan), 'gone.findings.md');
    const quoted =
      'The list already carries this entry, so it is not re-reported:\n' +
      '- **File:** src/pay.ts:42\n' +
      '- **Severity:** Suggestion\n\n' +
      DRY;
    for (const r of [1, 2]) {
      const b13 = record(
        r,
        13,
        `chunk 13 round ${r} territory\n**File:** src/pay.ts:42\n` +
          `read_file(file_path="${missing}")`,
      );
      const b14 = record(
        r,
        14,
        `chunk 14 round ${r} territory\n` + `read_file(file_path="${missing}")`,
      );
      transcript(b13, DRY);
      transcript(b14, quoted);
    }

    const r3 = schedule(3, [13, 14]);
    // Chunk 13 (clean DRY) may retire; chunk 14 must stay hot — its quotation
    // matches nothing in its OWN prompt, so it reads as a yield, not an echo.
    // チャンク 13（きれいな DRY）は引退してよい。チャンク 14 は熱いままでなければならない。その引用は「自分の」プロンプトのどれとも一致しないので、
    // 引用ではなく指摘として読まれる。
    expect(r3.due).toContain(14);
  });

  it('a cold check nobody certified puts the chunk back on the every-round schedule', () => {
    dryTwice([13]);
    // Round 4 is the cold check — built, but the launch left no certified
    // transcript. The round still belongs to the history with an empty
    // outcome set, so the two-most-recent-dry rule breaks and the chunk
    // is hot again — a refactor skipping empty rounds would retire it
    // forever over a cold check that produced no evidence.
    // ラウンド 4 は冷えた確認で、作成はされたが起動は認証されたトランスクリプトを残さなかった。そのラウンドも結果が空の集合として履歴に属するので、
    // 「直近 2 回が dry」の規則が崩れ、チャンクは再び熱くなる。空のラウンドを飛ばすようなリファクタリングをすると、証拠を何も生まなかった
    // 冷えた確認を挟んで永遠に引退させてしまう。
    record(4, 13, 'chunk 13 round 4 territory walk');

    const r5 = schedule(5, [13]);
    expect(r5.due).toEqual([13]);
    expect(r5.coldChecks).toEqual([]);
    expect(r5.converged).toBe(false);
  });

  it('a chunk with no audit history stays due when its neighbour retires', () => {
    dryTwice([13]);
    // 16 entered the loop mid-capture (or its records were lost): no
    // history at all. Retirement needs TWO certificates, and nothing is
    // not one — the chunk stays hot while 13 skips.
    // 16 は取得の途中でループに加わった（または記録が失われた）: 履歴がまったくない。引退には認証が「2 つ」必要で、何もないことは
    // 認証ではない。13 が飛ばされる間も、このチャンクは熱いまま。
    const r3 = schedule(3, [13, 16]);
    expect(r3.due).toEqual([16]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
    expect(r3.converged).toBe(false);
  });

  it('two live records for ONE (chunk, round): any yield keeps it hot', () => {
    // A --chunk repair re-records the same (chunk, round) under a new
    // findings digest; both records stay live. The bodies are disjoint so
    // each transcript certifies exactly its own record, and the merge
    // must carry BOTH outcomes — one yield proves the territory hot
    // whichever order the filesystem returns the records in.
    // --chunk による修復は同じ（チャンク, ラウンド）を新しい指摘ダイジェストで記録し直し、両方の記録が有効なまま残る。本文は互いに重ならないので
    // 各トランスクリプトはちょうど自分の記録だけを認証し、マージは「両方の」結果を持ち越さなければならない。ファイルシステムが記録を
    // どの順で返しても、1 つの指摘があればテリトリーは熱いと証明される。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk', 'aaa111'),
      YIELD,
    );
    transcript(
      record(2, 13, 'chunk 13 round 2 rules-corrected rebuild walk', 'fff999'),
      DRY,
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('the same-round pair still outranks retirement with the digest order flipped', () => {
    // The twin of the test above with the digests swapped: the two
    // arrangements flip the filesystem's record order, so a
    // last-record-wins overwrite cannot pass both.
    // 上のテストの双子で、ダイジェストを入れ替えたもの: 2 つの配置でファイルシステム上の記録の順序が逆になるので、「最後の記録が勝つ」上書き実装では
    // 両方を通すことはできない。
    transcript(record(1, 13, 'chunk 13 round 1 territory walk'), DRY);
    transcript(
      record(2, 13, 'chunk 13 round 2 territory walk', 'fff999'),
      YIELD,
    );
    transcript(
      record(2, 13, 'chunk 13 round 2 rules-corrected rebuild walk', 'aaa111'),
      DRY,
    );

    expect(schedule(3, [13]).due).toEqual([13]);
  });

  it('an empty chunk list is not convergence', () => {
    // Unreachable through the command (`runAllChunks` refuses a chunkless
    // plan first), but the function is exported and convergence is an exit-5
    // termination rule: it must not be reachable from nothing.
    // コマンド経由では到達しない（`runAllChunks` がチャンクのない計画を先に拒否する）が、関数は export されており、収束は終了コード 5 の
    // 終了規則である: 何もないところから到達できてはならない。
    // 【補足】空配列に対して「全員引退＝収束」と判定する空真（vacuous truth）を防ぐテスト。
    const r3 = schedule(3, []);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(false);
  });
});

// 【補足】再開（resume）された実行が、中断された前回の試行（別セッション S0）の監査履歴も読むことを検証するグループ。
// run-ledger.ts の appendRunSession()/recordResume() で「どのセッションがこの計画の試行だったか」と再開の印を台帳に書き、
// subagents/S0 と subagents/S1 の両方にトランスクリプトを置く。前回の指摘は recover-findings 経由でしか今回の一覧に入らないため、
// セッションをまたぐ指摘があると絞り込みを止める、という規則（#10136）も確認する。
describe('scheduleReverseAuditRound — a resumed run reads the prior attempt', () => {
  let dir: string;
  let plan: string;
  let diff: string;
  let seq = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'retirement-resume-'));
    plan = join(dir, 'plan.json');
    writeFileSync(plan, '{}');
    const old = new Date(2020, 0, 1);
    utimesSync(plan, old, old);
    diff = join(dir, 'diff.txt');
    process.env['QWEN_CODE_PROJECT_DIR'] = dir;
    process.env['QWEN_CODE_SESSION_ID'] = 'S1';
    mkdirSync(join(dir, 'subagents', 'S1'), { recursive: true });
    mkdirSync(join(dir, 'subagents', 'S0'), { recursive: true });
  });

  afterEach(() => {
    delete process.env['QWEN_CODE_PROJECT_DIR'];
    delete process.env['QWEN_CODE_SESSION_ID'];
    rmSync(dir, { recursive: true, force: true });
  });

  function record(
    round: number,
    chunk: number,
    body: string,
    digest = 'abc123',
  ): string {
    const prompt = `reverse-audit ${body}`;
    recordPrompt(
      plan,
      `reverse-audit--chunk-${chunk}--round-${round}--${digest}`,
      prompt,
    );
    return prompt;
  }

  /**
   * A transcript (a dry receipt by default), written into the named session's
   * dir and stamped with `stamp` (the session, unless a test wants none).
   *
   * 日本語
   * トランスクリプト（既定は dry 受領文）を、指定したセッションのディレクトリに書き、`stamp` を刻む（テストが「なし」を望まない限りそのセッション）。
   *
   * 【補足】stamp は各 JSONL 行の sessionId。'' を渡すとセッションの刻印がないトランスクリプトを表現できる。
   */
  function transcriptIn(
    session: string,
    launchPrompt: string,
    finalText: string = DRY,
    stamp: string = session,
  ): void {
    const id = `aud-${++seq}`;
    const base = {
      agentId: id,
      agentName: 'general-purpose',
      sessionId: stamp,
    };
    const lines = [
      JSON.stringify({
        ...base,
        type: 'user',
        message: { role: 'user', parts: [{ text: launchPrompt }] },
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
                args: { file_path: diff, offset: 0, limit: 100 },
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
                response: { output: 'diff bytes' },
              },
            },
          ],
        },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        message: { role: 'model', parts: [{ text: finalText }] },
      }),
    ];
    const f = join(dir, 'subagents', session, `agent-${id}.jsonl`);
    writeFileSync(f, lines.join('\n') + '\n');
    // Backdated below the ledger fixture's prior-window close: a CI stall
    // after ledger() would otherwise fence these out via the until clamp.
    // 台帳の前例（ledger）の前回の時間窓が閉じた時刻より前に日時を戻す: そうしないと ledger() の後に CI が止まった場合、
    // until による上限でこれらが柵の外に出てしまう。
    const past = new Date(Date.now() - 10_000);
    utimesSync(f, past, past);
  }

  function ledger(...ids: string[]): void {
    const d = promptRecordDir(plan);
    mkdirSync(d, { recursive: true });
    // Written by the real writer: it stamps the plan mtime each entry is
    // keyed on, and the resume marker is what authorizes reading prior
    // evidence at all. The current attempt is stamped last, since each
    // attempt's window closes when the next one opened.
    // 本物の書き込み関数で書く: 各項目のキーになる計画の mtime を刻み、再開の印（resume marker）こそが過去の証拠を読むことを
    // そもそも許可するもの。各試行の時間窓は次の試行が開いた時点で閉じるので、現在の試行は最後に刻む。
    // 【補足】ledger(...ids) は「試行したセッション ID の列（最後が現在）」を台帳に登録し、再開済みとして記録するヘルパー。
    const nowMs = Date.now();
    ids.forEach((id, i) =>
      appendRunSession(
        plan,
        { QWEN_CODE_SESSION_ID: id },
        i === ids.length - 1 ? nowMs + 1500 : nowMs,
      ),
    );
    recordResume(plan, process.env, nowMs + 1500);
  }

  it('reads the prior attempt before this session has launched anything', () => {
    // The scheduler runs BEFORE the first launch of a resumed run, so the
    // harness has not created `subagents/<current>` yet — the exact shape
    // `currentDirOptional` exists for.
    // スケジューラーは再開した実行の最初の起動「より前」に走るので、ハーネスはまだ `subagents/<current>` を作っていない。
    // `currentDirOptional` がまさに対応するための形である。
    ledger('S0', 'S1');
    for (const r of [1, 2]) {
      transcriptIn('S0', record(r, 13, `chunk 13 round ${r} territory walk`));
    }
    rmSync(join(dir, 'subagents', 'S1'), { recursive: true, force: true });
    const r3 = scheduleReverseAuditRound(plan, [13], 3, process.env, diff);
    expect(r3.due).toEqual([]);
    expect(r3.converged).toBe(true);
  });

  // 【補足】中断された試行（S0）が得た dry 受領文 2 回分で、再開後の実行でもチャンクが引退することを検証する。
  it('retires a chunk on dry receipts the interrupted attempt earned', () => {
    ledger('S0', 'S1');
    for (const r of [1, 2]) {
      transcriptIn('S0', record(r, 13, `chunk 13 round ${r} territory walk`));
    }
    const r3 = scheduleReverseAuditRound(plan, [13], 3, process.env, diff);
    expect(r3.due).toEqual([]);
    expect(r3.skipped.map((s) => s.chunkId)).toEqual([13]);
    expect(r3.converged).toBe(true);
  });

  it('a yield from the interrupted attempt holds the narrowing — only recovery could have merged it (#10136)', () => {
    // The live orchestrator merges the returns it receives; a resumed one
    // receives the prior attempt's only through `recover-findings`, whose bar
    // is stricter than the yield scan's. So a yield filed in another session
    // is not proven merged into the list the resumed session's dry launch was
    // built on. Chunk 13 is the control: its yield and its dry round ran in
    // the same attempt.
    // 実行中の取りまとめ役は受け取った戻り値をマージするが、再開した取りまとめ役が前回の試行の戻り値を受け取るのは `recover-findings` 経由だけで、
    // その基準は指摘の走査より厳しい。そのため別セッションで提出された指摘が、再開後のセッションの dry 起動の元になった一覧にマージされたとは
    // 証明されない。チャンク 13 は対照群で、その指摘と dry のラウンドは同じ試行で実行された。
    ledger('S0', 'S1');
    for (const c of [13, 14]) {
      transcriptIn('S0', record(1, c, `chunk ${c} round 1 territory walk`));
      transcriptIn('S0', record(2, c, `chunk ${c} round 2 territory walk`));
      transcriptIn(
        'S0',
        record(3, c, `chunk ${c} round 3 territory walk`, 'ab03'),
        YIELD,
      );
    }
    transcriptIn(
      'S0',
      record(4, 13, 'chunk 13 round 4 territory walk', 'ab04'),
    );
    transcriptIn(
      'S1',
      record(4, 14, 'chunk 14 round 4 territory walk', 'ab04'),
    );

    const r5 = scheduleReverseAuditRound(plan, [13, 14], 5, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r5.narrowed).toEqual([{ chunkId: 13, dryRound: 4 }]);
    expect(r5.due).toEqual([14]);
  });

  it('one stamped session must cover every dry receipt of the launch and every return that was not dry (#10136)', () => {
    // Chunk 13 is the control: the whole account ran in S0. Chunk 14's latest
    // launch holds dry receipts from S0 AND a rebuild in S1 — a union of the
    // two would let S0's yield pass though the S1 member was built on a list
    // only recovery could have fed. Chunk 15's non-dry return is a bare
    // receipt, not a yield: an `unknown` may carry a filing the quotation
    // guard refused, and across a resume it merges only if recovery carried
    // it. Chunk 16's transcripts carry no session stamp at all, so nothing
    // shows the live merge covered them.
    // チャンク 13 は対照群で、すべて S0 で実行された。チャンク 14 の最新の起動は S0 の dry 受領文「と」S1 での再作成を持つ。
    // 両者の和集合を取ると、S1 のメンバーは recovery しか供給できなかった一覧で作られたのに、S0 の指摘が通ってしまう。
    // チャンク 15 の dry でない戻り値は指摘ではなく中身のない受領文: `unknown` は引用ガードが拒んだ提出を含み得て、再開をまたぐと
    // recovery が運んだ場合にしかマージされない。チャンク 16 のトランスクリプトにはセッションの刻印がまったくないので、実行中のマージが
    // それを含んだことを示すものは何もない。
    ledger('S0', 'S1');
    for (const c of [13, 14, 15, 16]) {
      const stamp = c === 16 ? '' : 'S0';
      transcriptIn(
        'S0',
        record(1, c, `chunk ${c} round 1 territory walk`),
        DRY,
        stamp,
      );
      transcriptIn(
        'S0',
        record(2, c, `chunk ${c} round 2 territory walk`),
        DRY,
        stamp,
      );
      transcriptIn(
        'S0',
        record(3, c, `chunk ${c} round 3 territory walk`, 'ab03'),
        c === 15 ? WHIFF : YIELD,
        stamp,
      );
    }
    transcriptIn(
      'S0',
      record(4, 13, 'chunk 13 round 4 territory walk', 'ab04'),
    );
    transcriptIn(
      'S0',
      record(4, 14, 'chunk 14 round 4 territory walk a', 'ab04'),
    );
    transcriptIn(
      'S1',
      record(4, 14, 'chunk 14 round 4 territory walk b', 'ab14'),
    );
    transcriptIn(
      'S1',
      record(4, 15, 'chunk 15 round 4 territory walk', 'ab04'),
    );
    transcriptIn(
      'S1',
      record(4, 16, 'chunk 16 round 4 territory walk', 'ab04'),
      DRY,
      '',
    );

    const r5 = scheduleReverseAuditRound(
      plan,
      [13, 14, 15, 16],
      5,
      process.env,
      diff,
      { deltaChunkIds: new Set([99]) },
    );
    expect(r5.narrowed).toEqual([{ chunkId: 13, dryRound: 4 }]);
  });

  it('a launch that matched several records still holds the narrowing across a resume (#10136)', () => {
    // One S0 agent handed two chunks' round-3 blocks certifies neither, and
    // recovery refuses it the same way, so whatever it filed never reaches
    // a resumed run's list. Its return is bare — a yield would hold the
    // chunk as heat on its own — and its session rides as a return that was
    // not dry.
    // 2 つのチャンクのラウンド 3 のブロックを渡された S0 の 1 人のエージェントはどちらも認証せず、recovery も同じように拒むので、
    // それが提出したものは再開した実行の一覧に決して届かない。その戻り値は中身がなく（指摘ならそれだけでチャンクを熱く保つ）、
    // そのセッションは dry でない戻り値として持ち越される。
    ledger('S0', 'S1');
    for (const c of [14, 15]) {
      transcriptIn('S0', record(1, c, `chunk ${c} round 1 territory walk`));
      transcriptIn('S0', record(2, c, `chunk ${c} round 2 territory walk`));
    }
    const both =
      record(3, 14, 'chunk 14 round 3 territory walk', 'ab03') +
      '\n' +
      record(3, 15, 'chunk 15 round 3 territory walk', 'ab03');
    transcriptIn('S0', both, WHIFF);
    transcriptIn(
      'S1',
      record(4, 14, 'chunk 14 round 4 territory walk', 'ab04'),
    );

    const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r5.narrowed).toEqual([]);
  });

  it("a lost record's launch keeps its session — a resumed dry launch cannot pass it (#10136 R25-1)", () => {
    // Chunk 14's round-3 yield ran in S0 and its record is gone; S1 resumed
    // and ran round 4 dry. The lost launch still names its round through its
    // brief, and it carries S0 into the resume rule.
    // チャンク 14 のラウンド 3 の指摘は S0 で実行されて記録は消えており、S1 が再開してラウンド 4 を dry で実行した。
    // 記録を失った起動も指示書を通じて自分のラウンドを名指しし、S0 を再開の規則に持ち込む。
    ledger('S0', 'S1');
    const key = (r: number, digest: string) =>
      `reverse-audit--chunk-14--round-${r}--${digest}`;
    const launched = (r: number, digest = 'abc123') =>
      record(
        r,
        14,
        `chunk 14 round ${r} territory walk\n` +
          `read_file(file_path="${briefPath(plan, key(r, digest))}")`,
        digest,
      );
    transcriptIn('S0', launched(1));
    transcriptIn('S0', launched(2));
    transcriptIn('S0', launched(3, 'e3'), YIELD);
    rmSync(
      join(promptRecordDir(plan), `${encodeURIComponent(key(3, 'e3'))}.txt`),
    );
    transcriptIn('S1', launched(4, 'e4'));

    const r5 = scheduleReverseAuditRound(plan, [14], 5, process.env, diff, {
      deltaChunkIds: new Set([99]),
    });
    expect(r5.narrowed).toEqual([]);
  });

  // 【補足】台帳に前回のセッションが記録されていなければ（再開の許可がない）、他セッション S0 のトランスクリプトは読まず、
  // チャンクは熱いままになることを検証する（無関係なセッションの証拠で引退させない）。
  it('keeps every chunk hot when no ledger names the prior session', () => {
    for (const r of [1, 2]) {
      transcriptIn('S0', record(r, 13, `chunk 13 round ${r} territory walk`));
    }
    const r3 = scheduleReverseAuditRound(plan, [13], 3, process.env, diff);
    expect(r3.due).toEqual([13]);
    expect(r3.skipped).toEqual([]);
  });
});
