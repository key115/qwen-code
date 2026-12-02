/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The TOCTOU withhold branch, in isolation: when the re-capture after hashing
// returns different bytes, the candidate must NOT be written and the refusal
// must be said out loud — the one uncertainty in the anchor module that used
// to fail open. The capture layer is mocked with a stateful fake so the two
// captures can disagree deterministically; everything downstream is real.
//
// 日本語
// TOCTOU（Time Of Check To Time Of Use: 確認時と使用時のずれ）による差し控え（withhold）
// 分岐を単独で検証する: ハッシュ計算の後の再キャプチャが異なるバイト列を返したら、候補は
// 書かれてはならず、その拒否ははっきり表明されなければならない — これはアンカー
// モジュールの中で、かつてフェイルオープン（fail open）していた唯一の不確実性である。
// キャプチャ層は状態を持つフェイク（stateful fake）でモックし、2 回のキャプチャが決定的に
// 食い違うようにする。下流はすべて本物を使う。
//
// 【補足】このファイルの役割: ./capture-local.ts が「diff 取得 → ハッシュ → 再取得 → 再ハッシュ」
// とサンプリングして作業ツリーの静止を確かめる仕組み（treeHeldStill）を、captureLocalDiff と
// hashWorktreeFiles の戻り値を台本化して検証する。ツリーが動いた場合は、アンカー付き候補の
// 代わりに「台帳のみ（ledger-only）」候補を書き、インクリメンタル絞り込みも clean-tree 停止も
// 行わないことが期待値。後半では台帳のみ候補の state id（`ledger-` 接頭辞）と
// ./cache-commit.ts の --state-id 束縛の相互作用も確認する。
// 【補足】ツリーの動きの具体例: エディタの自動保存（autosave）がキャプチャ中に書き込む、
// undo で元に戻す、など。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stderrLines: string[] = [];
/** What the handler's `catch` printed — the refusal line of a failed round. （ハンドラーの `catch` が出力したもの — 失敗したラウンドの拒否行。） */
const handlerErrors: string[] = [];
/** Runs on every stderr line — a seam to act mid-run, after a given line. （標準エラーの各行ごとに実行される — 特定の行の直後、実行の途中で介入するための継ぎ目。） */
let onStderr: ((line: string) => void) | undefined;
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn((line: string) => {
    stderrLines.push(line);
    onStderr?.(line);
  }),
  writeStderrLineSafe: vi.fn((line: string) => {
    handlerErrors.push(line);
  }),
}));

/** When set, the candidate's atomic write fails — a full disk, a refusal. （true のとき候補のアトミック書き込みを失敗させる — ディスク満杯や拒否を模擬。） */
let failCandidateWrite = false;
vi.mock(
  '@qwen-code/qwen-code-core/utils/atomicFileWrite.js',
  async (importOriginal) => {
    const real =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/atomicFileWrite.js')
      >();
    return {
      ...real,
      atomicWriteFileSync: vi.fn(
        (...args: Parameters<typeof real.atomicWriteFileSync>) => {
          if (failCandidateWrite && String(args[0]).includes('candidate')) {
            throw new Error('ENOSPC: no space left on device');
          }
          return real.atomicWriteFileSync(...args);
        },
      ),
    };
  },
);

// 【補足】captureLocalDiff() の各呼び出しが返す diff の台本。先頭から順に消費し、最後の 1 件は
// 繰り返し返す（それ以上動かない＝静止したツリー）。空なら 'fixture exhausted' で例外。
const captures: Array<{ diff: Buffer }> = [];
/**
 * Successive `hashWorktreeFiles` answers, when a test needs the passes to
 * disagree. Empty means "use the real one" — every other test in this file
 * hashes for real. A list shorter than the number of passes REPEATS its last
 * entry, which reads as "the tree stopped moving": a fixture says what it is
 * about and the guard's extra samples see a settled tree.
 *
 * 日本語
 * テストでハッシュパス同士を食い違わせたいときの、`hashWorktreeFiles` の連続した戻り値。
 * 空なら「本物を使う」— このファイルの他のテストはすべて本物でハッシュする。パスの回数より
 * 短いリストは最後の要素を繰り返す。これは「ツリーが動かなくなった」と読める: フィクスチャは
 * 自分が検証したいことだけを書き、ガードの追加サンプルは落ち着いたツリーを見る。
 * 【補足】値の形は { パス: 'モード:オブジェクトID' }（例 '100644:oid-Y'）。
 */
const hashPasses: Array<Record<string, string>> = [];
vi.mock('./lib/local-anchor.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/local-anchor.js')>();
  return {
    ...real,
    hashWorktreeFiles: (...args: Parameters<typeof real.hashWorktreeFiles>) =>
      hashPasses.length > 0
        ? ((hashPasses.length > 1
            ? hashPasses.shift()
            : hashPasses[0]) as Record<string, string>)
        : real.hashWorktreeFiles(...args),
  };
});
vi.mock('./lib/local-diff.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/local-diff.js')>();
  return {
    ...real,
    captureLocalDiff: vi.fn(() => {
      const next = captures.length > 1 ? captures.shift() : captures[0];
      if (!next) throw new Error('fixture exhausted');
      return {
        diff: next.diff,
        untracked: [],
        skipped: [],
        unbornHead: false,
        repoRoot: repo,
      };
    }),
  };
});

import { cacheCommitCommand } from './cache-commit.js';
import { captureLocalCommand } from './capture-local.js';
import {
  isLedgerOnlyCandidate,
  isolateHostGitConfig,
} from './lib/test-utils.js';

let repo: string;
let cwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

let savedIdentity: string | undefined;

beforeEach(() => {
  // A candidate anchors only under a published identity, so the fixtures
  // publish one.
  // 候補がアンカーを持つのは識別情報（identity）が公開されているときだけなので、
  // フィクスチャはそれを公開する。
  // 【補足】以下、台本とフラグを初期化し、一時ディレクトリに a.ts を 1 コミットした
  // git リポジトリを作る（ホストの git 設定からは isolateHostGitConfig で隔離）。
  failCandidateWrite = false;
  onStderr = undefined;
  savedIdentity = process.env['QWEN_CODE_MODEL_IDENTITY'];
  process.env['QWEN_CODE_MODEL_IDENTITY'] = 'fixture-model@1a2b3c4d';
  stderrLines.length = 0;
  handlerErrors.length = 0;
  captures.length = 0;
  hashPasses.length = 0;
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-toctou-')));
  cwd = process.cwd();
  process.chdir(repo);
  gitIsolation = isolateHostGitConfig();
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'base');
});

afterEach(() => {
  if (savedIdentity === undefined)
    delete process.env['QWEN_CODE_MODEL_IDENTITY'];
  else process.env['QWEN_CODE_MODEL_IDENTITY'] = savedIdentity;
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
  process.exitCode = undefined;
});

// 【補足】a.ts の 1 行を書き換える diff。キャプチャ結果の「正しい」値として使う。
const DIFF_A = Buffer.from(
  'diff --git a/a.ts b/a.ts\nindex 000..111 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;\n',
  'utf8',
);

function run(extra: Record<string, unknown> = {}): void {
  (captureLocalCommand.handler as (argv: unknown) => void)({
    out: join(repo, 'plan.json'),
    target: 'local',
    untracked: true,
    ...extra,
  });
}

/** Read the plan report `run()` just wrote. （`run()` が書いたばかりのプランレポートを読む。） */
function report(): { incremental?: unknown; diffPath: string } {
  return JSON.parse(readFileSync(join(repo, 'plan.json'), 'utf8')) as {
    incremental?: unknown;
    diffPath: string;
  };
}

describe('capture-local — TOCTOU anchor withholding', () => {
  // 【補足】1 回目と 2 回目のキャプチャが異なる（ハッシュ中にツリーが動いた）なら、
  // 台帳のみ候補になり、その旨が標準エラーに出ること。
  it('a tree that moved between capture and hash writes no anchor, out loud', () => {
    captures.push(
      { diff: DIFF_A },
      { diff: Buffer.from('changed mid-hash\n') },
    );
    run();
    expect(
      isLedgerOnlyCandidate(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(true);
    expect(stderrLines.join('\n')).toContain(
      'working tree changed while the capture was being hashed',
    );
  });

  it('a withhold REPLACES an earlier anchored candidate left at the stable path', () => {
    // The candidate path is stable per target: round A's candidate still
    // sits there when round B withholds, and round B's plan publishes
    // `cacheCandidatePath` — so Step 8 would promote round A's anchor merged
    // with round B's ledger. The ledger-only candidate must REPLACE it.
    // 日本語
    // 候補のパスは target ごとに固定である: ラウンド B が差し控えるとき、ラウンド A の候補は
    // まだそこにあり、ラウンド B のプランは `cacheCandidatePath` を公開する — すると Step 8 は
    // ラウンド A のアンカーをラウンド B の台帳とマージして昇格してしまう。台帳のみ候補は
    // それを置き換え（REPLACE）なければならない。
    captures.push({ diff: DIFF_A }, { diff: Buffer.from(DIFF_A) });
    run();
    expect(
      existsSync(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(true);
    expect(
      isLedgerOnlyCandidate(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(false);

    // Round B: the tree moves under the hash pass — the withhold path.
    // ラウンド B: ハッシュパスの最中にツリーが動く — 差し控えの経路。
    captures.push(
      { diff: DIFF_A },
      { diff: Buffer.from('changed mid-hash\n') },
    );
    run();
    expect(
      isLedgerOnlyCandidate(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(true);
  });

  it('a moved tree refuses THIS round\u2019s scoping too, not just the candidate', () => {
    // Withholding only the candidate protects the NEXT round and leaves this
    // one wrong: the scoping compares the very hashes the guard just proved
    // may not describe the capture under review. A file edited during the
    // hash pass and reverted before it is hashed reads as unchanged,
    // `changedSince` reports nothing, and its diff section is sliced out —
    // the round then says "nothing to re-review" over a capture no agent
    // read. Promote a real candidate first, so the anchor is otherwise
    // valid and the refusal can only come from the guard.
    // 日本語
    // 候補だけを差し控えるのは次のラウンドを守るだけで、このラウンドは誤ったままになる:
    // スコープ絞り込み（scoping）は、ガードが「レビュー対象のキャプチャを表していないかも
    // しれない」と証明したばかりのハッシュそのものを比較するからだ。ハッシュパスの間に
    // 編集され、ハッシュされる前に元に戻されたファイルは未変更と読まれ、`changedSince` は
    // 何も報告せず、その diff セクションは切り落とされる — そしてラウンドは、どの
    // エージェントも読んでいないキャプチャについて「再レビューするものは無い」と言ってしまう。
    // まず本物の候補を昇格させておき、アンカーがそれ以外の点では有効で、拒否がガード
    // からしか来ないようにする。
    // 【補足】ラウンド 1 の候補を cache.json として保存（=昇格の代わり）し、ラウンド 2 で
    // `--cache` に渡す。期待値: incremental ブロックが無く、フルの diff がレビュー対象になる。
    captures.push({ diff: DIFF_A }, { diff: Buffer.from(DIFF_A) });
    run({ model: 'model-a' });
    const cachePath = join(repo, 'cache.json');
    const promoted = JSON.parse(
      readFileSync(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
        'utf8',
      ),
    ) as Record<string, unknown>;
    writeFileSync(
      cachePath,
      JSON.stringify({ ...promoted, lastModelId: 'model-a' }),
    );

    // Round 2: same anchor, but the tree moves under the hash pass.
    // ラウンド 2: 同じアンカーだが、ハッシュパスの最中にツリーが動く。
    stderrLines.length = 0;
    captures.push(
      { diff: DIFF_A },
      { diff: Buffer.from('changed mid-hash\n') },
    );
    run({ model: 'model-a', cache: cachePath });

    expect(report().incremental).toBeUndefined();
    expect(stderrLines.join('\n')).toContain(
      'Incremental anchor not used — the working tree changed while the ' +
        'capture was being hashed',
    );
    // The full capture is what the plan reviews.
    // プランがレビューするのはフルのキャプチャである。
    expect(readFileSync(report().diffPath).equals(DIFF_A)).toBe(true);
  });

  it('does not call a MOVED tree clean, even with an empty capture', () => {
    // The two stops contradicted each other. A review starting on an empty
    // tree, with an autosave landing inside the capture window, withholds the
    // candidate and refuses the anchor — and then wrote `clean-tree` anyway,
    // because capture 0's diff is empty. stderr printed both lines back to
    // back, the round stopped on the second, and the just-written change went
    // unreviewed while the run was recorded as clean.
    // 日本語
    // 2 つの停止判定が互いに矛盾していた。空のツリーで始まったレビューで、キャプチャの
    // 時間窓の中に自動保存が入ると、候補を差し控え、アンカーも拒否する — なのに、
    // キャプチャ 0 の diff が空だという理由で、それでも `clean-tree` を書いていた。標準エラーには
    // 両方の行が続けて表示され、ラウンドは 2 つ目で停止し、書かれたばかりの変更は
    // レビューされないまま、実行は「クリーン」として記録された。
    // 【補足】台本: 1 回目は空 diff、2・3 回目は DIFF_A（途中で変更が現れた）。
    captures.push(
      { diff: Buffer.from('') },
      { diff: DIFF_A },
      { diff: DIFF_A },
    );
    run();
    const plan = JSON.parse(
      readFileSync(join(repo, 'plan.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(plan['nothingToReview']).toBeUndefined();
    const err = stderrLines.join('\n');
    expect(err).toContain(
      'working tree changed while the capture was being hashed',
    );
    // …and the PROSE must not contradict it either. The orchestrator branches
    // on these sentences, and the round printed "the working tree is clean"
    // right after the line above until this was gated too.
    // 日本語
    // …そして説明文（PROSE）もそれと矛盾してはならない。オーケストレーターはこれらの文で
    // 分岐する。これもゲートされるまで、ラウンドは上の行の直後に「the working tree is clean」と
    // 表示していた。
    expect(err).not.toContain('the working tree is clean');
    expect(err).toContain('this is NOT a clean tree');
  });

  it('catches a PHASE-ALIGNED write the pairwise guard let through', () => {
    // Two samples of each kind, compared pairwise, never tied a capture to
    // the hashes recorded beside it. Three timed writes defeat it: X→Y
    // before the hash pass, Y→X before the re-capture, X→Y after it. The two
    // captures agree (X, X) and the two hash passes agree (Y, Y), so
    // `treeHeldStill` is true — and the candidate certifies Y's identity for
    // a round that reviewed X. Promoted, the next round compares cache Y
    // against tree Y, finds no delta and says "No changes" over bytes no
    // round ever read.
    //
    // Interleaving a third sample of each kind means the write pattern has
    // to keep alternating; this one stops, and the third hash pass reads
    // what the captures did.
    //
    // 日本語
    // 各種類 2 サンプルずつを対で比較するやり方では、キャプチャとその横に記録したハッシュとを
    // 結び付けられていなかった。タイミングを合わせた 3 回の書き込みで突破できる: ハッシュ
    // パスの前に X→Y、再キャプチャの前に Y→X、その後に X→Y。2 回のキャプチャは一致し
    // （X, X）、2 回のハッシュパスも一致する（Y, Y）ので `treeHeldStill` は true になる — そして
    // 候補は X をレビューしたラウンドに対して Y の識別子を認証してしまう。昇格されると、
    // 次のラウンドはキャッシュ Y とツリー Y を比べて差分なしと判断し、どのラウンドも
    // 読んでいないバイト列について「変更なし」と言う。
    //
    // 各種類の 3 つ目のサンプルを交互に挟むと、書き込みパターンは交互に続けなければ
    // ならなくなる。この台本の書き込みはそこで止まるので、3 回目のハッシュパスは
    // キャプチャが見たもの（X）を読む。
    // 【補足】hashPasses の台本 Y, Y, X がその再現。3 回目の不一致で台帳のみ候補になる。
    captures.push(
      { diff: DIFF_A },
      { diff: Buffer.from(DIFF_A) },
      { diff: Buffer.from(DIFF_A) },
    );
    hashPasses.push(
      { 'a.ts': '100644:oid-Y' },
      { 'a.ts': '100644:oid-Y' },
      { 'a.ts': '100644:oid-X' },
    );
    run();
    expect(
      isLedgerOnlyCandidate(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(true);
    expect(stderrLines.join('\n')).toContain(
      'working tree changed while the capture was being hashed',
    );
  });

  it('catches a same-bytes revert that STRADDLES the hash pass', () => {
    // The hash pass sits BETWEEN the two diff snapshots, so a write that
    // straddles it is invisible to the diffs alone: capture B0 → autosave
    // writes B1 → the hashes read B1 → undo restores B0 → the re-capture
    // reads B0. Both diffs agree and the candidate certifies B1's identity
    // for a round that reviewed B0.
    //
    // The note here used to call that shape harmless and a
    // different-bytes revert the uncatchable one — backwards: a
    // different-bytes revert moves the endpoints and IS caught by the
    // diffs. Re-hashing after the re-capture is what sees this one.
    //
    // 日本語
    // ハッシュパスは 2 回の diff スナップショットの「間」にあるので、それをまたぐ書き込みは
    // diff だけでは見えない: キャプチャが B0 → 自動保存が B1 を書く → ハッシュが B1 を読む →
    // undo で B0 に戻る → 再キャプチャが B0 を読む。両方の diff は一致し、候補は B0 を
    // レビューしたラウンドに対して B1 の識別子を認証してしまう。
    //
    // ここの注記はかつて、この形を無害、異なるバイト列への巻き戻しのほうを検出不能と
    // 書いていた — 逆である: 異なるバイト列への巻き戻しは両端を動かすので diff で検出される。
    // この形を捉えるのは、再キャプチャの後の再ハッシュである。
    captures.push({ diff: DIFF_A }, { diff: Buffer.from(DIFF_A) });
    // The two diffs AGREE — that is the point. What disagrees is the pair of
    // hash passes that bracket the re-capture: the first read B1, the second
    // reads B0.
    // 日本語
    // 2 つの diff は一致する — それが要点だ。食い違うのは再キャプチャを前後から挟む
    // 2 回のハッシュパスで、1 回目は B1、2 回目は B0 を読む。
    hashPasses.push({ 'a.ts': '100644:oid-B1' }, { 'a.ts': '100644:oid-B0' });
    run();
    expect(
      isLedgerOnlyCandidate(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(true);
    expect(stderrLines.join('\n')).toContain(
      'working tree changed while the capture was being hashed',
    );
  });

  // 【補足】対照: 静止したツリーではアンカー付き候補が書かれ、「台帳のみ」の警告は出ない。
  it('a tree that held still writes the candidate and no warning', () => {
    captures.push({ diff: DIFF_A }, { diff: Buffer.from(DIFF_A) });
    run();
    expect(
      existsSync(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(true);
    expect(
      isLedgerOnlyCandidate(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(false);
    expect(stderrLines.join('\n')).not.toContain('findings ledger only');
  });
});

describe('capture-local — the unanchored candidate is announced with its own state id', () => {
  it('publishes the ledger-only candidate and replaces a stale file (#12657)', () => {
    // A local round's ledger has no other home, so the plan announces the
    // candidate — but it must be THIS round's ledger-only one, never an
    // earlier round's anchor left at the stable path, and its state id must
    // sit outside the anchored namespace so a concurrent anchored round's
    // file can never pass `--state-id` for it.
    // 日本語
    // ローカルラウンドの台帳には他に置き場所が無いので、プランは候補を告知する — ただし
    // それは「このラウンドの」台帳のみ候補でなければならず、固定パスに残った以前のラウンドの
    // アンカーであってはならない。またその state id はアンカー付きの名前空間の外になければ
    // ならず、並行するアンカー付きラウンドのファイルがその `--state-id` で通ることが決して
    // 無いようにする。
    const stale = join(
      repo,
      '.qwen/tmp/qwen-review-local-cache-candidate.json',
    );
    // PLANT an earlier round's candidate: without it the removal assertion
    // passes even when the removal itself is deleted.
    // 以前のラウンドの候補を仕込む: これが無いと、削除処理そのものを消しても
    // 削除のアサーションが合格してしまう。
    mkdirSync(join(repo, '.qwen/tmp'), { recursive: true });
    writeFileSync(
      stale,
      JSON.stringify({ v: 1, target: 'local', stale: true }),
    );
    captures.push({ diff: DIFF_A }, { diff: Buffer.from('moved mid-hash\n') });
    run();
    const plan = JSON.parse(
      readFileSync(join(repo, 'plan.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(plan['cacheCandidatePath']).toBeTruthy();
    expect(isLedgerOnlyCandidate(stale)).toBe(true);
    expect(String(plan['cacheCandidateStateId'])).toMatch(/^ledger-/);
    expect(
      (JSON.parse(readFileSync(stale, 'utf8')) as Record<string, unknown>)[
        'ledgerOnly'
      ],
    ).toBe('the working tree changed while the capture was being hashed');
    expect(
      (JSON.parse(readFileSync(stale, 'utf8')) as Record<string, unknown>)[
        'stateId'
      ],
    ).toBe(plan['cacheCandidateStateId']);
  });

  it.skipIf(process.platform === 'win32')(
    'a symlinked `.qwen/tmp` is refused before the withhold branch can remove through it',
    () => {
      // The removal side of the redirected-scratch-directory threat: a link
      // to a directory holding the deterministic candidate name, and a
      // withhold that would have deleted the VICTIM file. The round is
      // refused at the directory, before the capture — so the victim is
      // intact, no plan is written, and the removal guard below the write
      // is the second line, not the first.
      // 日本語
      // スクラッチディレクトリをリダイレクトする脅威の「削除」側: 決まった候補ファイル名を
      // 含むディレクトリへのリンクがあり、差し控え処理がその被害対象（VICTIM）ファイルを
      // 削除してしまうケース。ラウンドはキャプチャより前にディレクトリの時点で拒否される —
      // よって被害対象は無傷で、プランも書かれず、書き込みの下にある削除ガードは
      // 第一防衛線ではなく第二防衛線になる。
      const victim = realpathSync(mkdtempSync(join(tmpdir(), 'victim-')));
      const planted = join(victim, 'qwen-review-local-cache-candidate.json');
      writeFileSync(planted, 'ORIGINAL');
      mkdirSync(join(repo, '.qwen'), { recursive: true });
      symlinkSync(victim, join(repo, '.qwen/tmp'));
      try {
        captures.push(
          { diff: DIFF_A },
          { diff: Buffer.from('moved mid-hash\n') },
        );
        // The handler reports a refusal rather than throwing it: one line,
        // exit 1 — a runtime refusal, not the usage class.
        // ハンドラーは拒否を例外として投げずに報告する: 1 行で終了コード 1 — 使い方の誤りでは
        // なく、実行時の拒否である。
        expect(() => run()).not.toThrow();
        expect(process.exitCode).toBe(1);
        expect(handlerErrors.join('\n')).toMatch(
          /^capture-local: .*tmp is a symbolic link/s,
        );
        expect(readFileSync(planted, 'utf8')).toBe('ORIGINAL');
        expect(existsSync(join(repo, 'plan.json'))).toBe(false);
      } finally {
        rmSync(victim, { recursive: true, force: true });
      }
    },
  );

  // 【補足】アンカー付き候補が書かれた通常ケースでは、プランに cacheCandidatePath が載ること。
  it('announces the path when the candidate IS written', () => {
    captures.push({ diff: DIFF_A }, { diff: Buffer.from(DIFF_A) });
    run();
    const plan = JSON.parse(
      readFileSync(join(repo, 'plan.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(plan['cacheCandidatePath']).toContain('cache-candidate.json');
  });
});

describe('capture-local — the ledger-only candidate at its edges (#12657)', () => {
  const CANDIDATE = () =>
    join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json');
  const plan = () =>
    JSON.parse(readFileSync(join(repo, 'plan.json'), 'utf8')) as Record<
      string,
      unknown
    >;

  it('binds anchored and ledger-only rounds apart, in both directions', () => {
    // Same content, two rounds racing on the stable path: neither's plan may
    // promote the other's file, or an anchor rides a ledger nobody paired it
    // with (or a ledger-only round's verdict rides a foreign anchor).
    // 日本語
    // 同じ内容で、2 つのラウンドが固定パスを奪い合う: どちらのプランも相手のファイルを
    // 昇格してはならない。さもないと、誰も組み合わせていない台帳にアンカーが乗る（あるいは
    // 台帳のみラウンドの判定が他人のアンカーに乗る）。
    // 【補足】台帳のみラウンドの state id は `ledger-<アンカー付きの state id>` になる。
    // ./cache-commit.ts の handler を直接呼び、相手の id では両方向とも拒否されることを確認する。
    captures.push({ diff: DIFF_A }, { diff: Buffer.from(DIFF_A) });
    run();
    const anchoredId = String(plan()['cacheCandidateStateId']);
    const anchoredFile = readFileSync(CANDIDATE(), 'utf8');
    captures.push({ diff: DIFF_A }, { diff: Buffer.from('moved mid-hash\n') });
    run();
    const ledgerId = String(plan()['cacheCandidateStateId']);
    expect(ledgerId).toBe(`ledger-${anchoredId}`);

    const ledger = join(repo, '.qwen/tmp/ledger.json');
    writeFileSync(ledger, JSON.stringify({ round: 1, findings: [] }));
    const promote = (stateId: string) =>
      (cacheCommitCommand.handler as (argv: unknown) => void)({
        candidate: CANDIDATE(),
        ledger,
        out: join(repo, '.qwen/review-cache/local.json'),
        stateId,
      });
    // The ledger-only file is on disk: the anchored round's id is refused.
    // ディスク上にあるのは台帳のみファイル: アンカー付きラウンドの id は拒否される。
    expect(() => promote(anchoredId)).toThrow(/stateId/);
    // The anchored file is back: the ledger-only round's id is refused.
    // アンカー付きファイルを戻す: 台帳のみラウンドの id は拒否される。
    writeFileSync(CANDIDATE(), anchoredFile);
    expect(() => promote(ledgerId)).toThrow(/stateId/);
  });

  it('publishes no path for a ledger-only round with no chunks', () => {
    // SKILL.md's 0-chunk WARNING shapes end without a verdict. Published,
    // the path would let a Step 8 that ran anyway overwrite the previous
    // round's open Criticals with an empty ledger.
    // 日本語
    // SKILL.md の「0 チャンク」WARNING の形では、ラウンドは判定（verdict）なしで終わる。
    // パスを公開してしまうと、それでも実行された Step 8 が、前ラウンドの未解決 Critical を
    // 空の台帳で上書きできてしまう。
    captures.push({ diff: Buffer.alloc(0) }, { diff: Buffer.from(DIFF_A) });
    run();
    const p = plan();
    expect(p['chunks']).toEqual([]);
    expect('cacheCandidatePath' in p).toBe(false);
    expect('cacheCandidateStateId' in p).toBe(false);
    // …and the stable path holds nothing, said out loud.
    // …そして固定パスには何も無く、そのことがはっきり表明される。
    expect(existsSync(CANDIDATE())).toBe(false);
    expect(stderrLines.join('\n')).toContain(
      'the ledger-only cache candidate is not published',
    );
  });

  it('leaves a concurrent round\u2019s candidate alone when withdrawing its own', () => {
    // The withdrawal runs after the scoping work, so a same-target round can
    // write its own candidate at the stable path in between. Written right
    // after this round's reason line — between our write and our removal.
    // 日本語
    // 取り下げ（withdrawal）はスコープ処理の後に行われるので、その間に同じ target の
    // ラウンドが固定パスに自分の候補を書けてしまう。ここでは、このラウンドの理由行の直後 —
    // 自分の書き込みと自分の削除の間 — に書き込む。
    // 【補足】onStderr フック（ファイル冒頭のモック参照）を使い、特定の行が出た瞬間に
    // 「他のラウンドの候補」を書き込むことで、並行実行の競合を決定的に再現している。
    // 期待値: 自分の候補ではないファイルは削除されずに残る。
    const foreign = JSON.stringify({ v: 1, stateId: 'someone-else' });
    // Once: the 0-chunk WARNING later repeats the phrase, AFTER the
    // withdrawal, and a second write there would restore what a wrong
    // removal deleted.
    // 日本語
    // 1 回だけ書く: 0 チャンクの WARNING が取り下げの「後」に同じ文言を繰り返すので、そこで
    // 2 回目の書き込みをすると、誤った削除が消したものを復元してしまう（テストが誤って合格する）。
    let planted = false;
    onStderr = (line) => {
      if (!planted && line.includes('working tree changed')) {
        planted = true;
        writeFileSync(CANDIDATE(), foreign);
      }
    };
    captures.push({ diff: Buffer.alloc(0) }, { diff: Buffer.from(DIFF_A) });
    run();
    expect('cacheCandidatePath' in plan()).toBe(false);
    expect(readFileSync(CANDIDATE(), 'utf8')).toBe(foreign);
  });

  // 【補足】台帳のみ候補の書き込み自体が失敗（ENOSPC を模擬）した場合: プランにパスを
  // 公開せず、古い候補ファイルも削除し、「指摘台帳は永続化されない」と警告すること。
  it('a failed write publishes nothing, removes the stale file, and says the ledger is lost', () => {
    mkdirSync(join(repo, '.qwen/tmp'), { recursive: true });
    writeFileSync(CANDIDATE(), JSON.stringify({ v: 1, stale: true }));
    failCandidateWrite = true;
    captures.push({ diff: DIFF_A }, { diff: Buffer.from('moved mid-hash\n') });
    run();
    expect('cacheCandidatePath' in plan()).toBe(false);
    expect(existsSync(CANDIDATE())).toBe(false);
    const err = stderrLines.join('\n');
    expect(err).toContain('findings ledger will not persist');
    expect(err).not.toContain('findings ledger only, no anchor');
  });
});
