/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./capture-local.ts（`qwen review capture-local`）のうち、
// 「可視性オラクル（visibility oracle）」の検証に絞ったテスト。可視性オラクルとは
// ./lib/local-anchor.ts の invisibleTrackedPaths() のことで、`git ls-files -v` を使って
// `--assume-unchanged` / `--skip-worktree` ビットが立った追跡ファイルを列挙する。
// これらのビットが立ったファイルは `git diff` に変更が出ないため、レビューされていない
// バイト列を「レビュー済み」と認証（certify）してしまう危険がある。capture-local は
// このオラクルを diff 取得・ハッシュと同じタイミングで複数回サンプリングし、どれか 1 回でも
// ビットが見えたり列挙に失敗したりしたら、確定停止（stop.json）とアンカー付きキャッシュ候補の
// 書き出しを差し控える（withhold）。ここではその「サンプリング規律」を、モックで呼び出し順に
// 結果を台本化（script）して検証する。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isLedgerOnlyCandidate,
  isolateHostGitConfig,
} from './lib/test-utils.js';

// 【補足】標準エラーへの出力を stderrLines に溜めるモック。可視性ビットを検出したときの
// 警告文（'--assume-unchanged/--skip-worktree' を含む）をテストで確認するために使う。
const stderrLines: string[] = [];
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn((line: string) => {
    stderrLines.push(line);
  }),
  writeStderrLineSafe: vi.fn(),
}));

// The oracle is mocked PER SAMPLE — the real one answers what `ls-files -v`
// says at call time, and a bit set-then-cleared inside the capture window
// cannot be scripted against real git from outside the handler. Everything
// else in the module stays real.
//
// 日本語
// オラクルはサンプルごと（PER SAMPLE）にモックする — 本物は呼び出し時点で `ls-files -v` が
// 返す内容を答えるので、キャプチャの時間窓の中で立ててすぐ消したビットを、ハンドラーの外から
// 本物の git に対して台本化することはできない。モジュールのそれ以外の部分は本物のまま使う。
// 【補足】invisibleScript[i] が i 回目の呼び出しの戻り値（配列＝ビット付きパス、null＝列挙失敗）。
// 台本が尽きた（undefined）ら本物の invisibleTrackedPaths() にフォールバックする。
// importOriginal で元のモジュールを取得し、スプレッド（...real）で他のエクスポートは本物を残す。
const invisibleScript: Array<string[] | null> = [];
let invisibleCalls = 0;
vi.mock('./lib/local-anchor.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./lib/local-anchor.js')>();
  return {
    ...real,
    invisibleTrackedPaths: (repoRoot: string): string[] | null => {
      const scripted = invisibleScript[invisibleCalls];
      invisibleCalls += 1;
      return scripted !== undefined
        ? scripted
        : real.invisibleTrackedPaths(repoRoot);
    },
  };
});

import { captureLocalCommand } from './capture-local.js';

let repo: string;
let cwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function write(rel: string, content: string): void {
  const abs = join(repo, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

// 【補足】`--untracked` 付きで capture-local のハンドラーを直接呼び、書き出されたプラン
// レポート（plan.json）を読み戻して返すヘルパー。
function capture(): Record<string, unknown> {
  const out = join(repo, 'plan.json');
  (captureLocalCommand.handler as (argv: unknown) => void)({
    out,
    target: 'local',
    untracked: true,
  });
  return JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>;
}

let savedIdentity: string | undefined;

beforeEach(() => {
  // A candidate anchors only under a published identity (without one it
  // carries the findings ledger alone), and this suite's control arm asserts
  // an anchored candidate IS written — so the fixture publishes one, as every real
  // round has. Without it the arm passes for the wrong reason and the
  // withhold arms stop discriminating.
  // 日本語
  // 候補がアンカーを持つのは公開された識別情報（identity）があるときだけで（無ければ指摘台帳
  // だけを運ぶ）、このスイートの対照群（control arm）は「アンカー付き候補が書かれる」ことを
  // 検証する — だから、実際のすべてのラウンドと同様に、フィクスチャが識別情報を公開する。
  // これが無いと対照群は間違った理由で合格し、差し控え（withhold）側のテストが区別の役に
  // 立たなくなる。
  // 【補足】以下、一時ディレクトリに git リポジトリを作り（フック無効・署名無効・ホストの
  // git 設定から隔離）、src/a.ts を 1 コミットした「クリーンな作業ツリー」を用意する。
  savedIdentity = process.env['QWEN_CODE_MODEL_IDENTITY'];
  process.env['QWEN_CODE_MODEL_IDENTITY'] = 'fixture-model@1a2b3c4d';
  stderrLines.length = 0;
  invisibleScript.length = 0;
  invisibleCalls = 0;
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-loc-vis-')));
  cwd = process.cwd();
  process.chdir(repo);
  gitIsolation = isolateHostGitConfig();
  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(repo, '.no-such-hooks'));
  write('.gitignore', '.qwen/\nplan.json\n');
  write('src/a.ts', 'export const v = 0;\n');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'base');
});

afterEach(() => {
  if (savedIdentity === undefined) {
    delete process.env['QWEN_CODE_MODEL_IDENTITY'];
  } else {
    process.env['QWEN_CODE_MODEL_IDENTITY'] = savedIdentity;
  }
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

describe('capture-local — visibility oracle rides the sampling discipline', () => {
  // 【補足】最初のサンプルだけがビットを見た場合でも、確定停止（stop.json）とキャッシュ候補の
  // 両方を差し控え、標準エラーに警告を出すことを検証する。
  it('withholds stop and candidate when only an EARLY sample saw the bit', () => {
    // R15-1: sampled once, after the capture loop, the oracle read clean
    // when a bit set through every diff pass was cleared just before the
    // one query — the diffs were blind to the edit the bit hid, the hashes
    // held still, and the candidate certified bytes no pass ever showed.
    // The oracle now brackets the loop like the diffs and hashes do: a bit
    // visible at ANY sample point withholds. Scripted: sample 0 (before the
    // first capture) sees the bit; every later sample is clean — exactly
    // the shape the single post-loop query certified.
    // 日本語
    // R15-1: キャプチャループの後に 1 回だけサンプリングしていた頃は、すべての diff パスの間
    // 立っていたビットが、その 1 回の問い合わせの直前に消されると、オラクルはクリーンと答えた —
    // diff はビットが隠した編集を見られず、ハッシュは動かず、候補はどのパスも見せなかった
    // バイト列を認証してしまった。今はオラクルも diff やハッシュと同じくループを前後から
    // 挟み込む: どのサンプル時点でもビットが見えれば差し控える。台本: サンプル 0（最初の
    // キャプチャの前）がビットを見て、以降のサンプルはすべてクリーン — まさに、ループ後 1 回
    // だけの問い合わせが認証してしまっていた形である。
    invisibleScript.push(['src/a.ts'], [], [], []);

    const plan = capture();
    // Four samples, exactly — 0 before the first capture, 1-2 in the loop,
    // 3 after. The scripted mock consumes by CALL ORDER, so without this
    // pin a deleted sample 0 merely shifts the script and the dirty sample
    // still lands somewhere: the sandboxed verifier's mutation matrix
    // proved the guard unpinned (M6 survived) and this line red under it.
    // 日本語
    // サンプルはちょうど 4 回 — 最初のキャプチャ前に 0、ループ内で 1〜2、ループ後に 3。
    // 台本化したモックは呼び出し順で値を消費するので、この固定が無いと、サンプル 0 を
    // 削除しても台本がずれるだけで、汚れたサンプルはどこかに当たってしまう: サンドボックス化
    // された検証器のミューテーション行列（mutation matrix）が、ガードが固定されていない
    // （ミュータント M6 が生き残った）ことと、この行がそのミュータントで赤になることを示した。
    expect(invisibleCalls).toBe(4);
    expect(plan['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
    // A clean tree has no chunks: the round ends without a verdict, so the
    // ledger-only candidate is not published and the stable path is empty.
    // 日本語
    // クリーンなツリーにはチャンクが無い: ラウンドは判定（verdict）なしで終わるので、
    // 台帳のみ候補は公開されず、固定パス（候補ファイルの置き場所）は空のままである。
    expect(plan['cacheCandidatePath']).toBeUndefined();
    expect(
      existsSync(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(false);
    expect(stderrLines.join('\n')).toContain(
      '--assume-unchanged/--skip-worktree',
    );
  });

  it('withholds when any single sample fails to enumerate', () => {
    // A failed enumeration is indistinguishable from a hidden bit — the
    // same fail-closed lean as one unhashable path, at every sample point.
    // 日本語
    // 列挙の失敗は、隠されたビットと区別がつかない — ハッシュできないパスが 1 つあるときと
    // 同じフェイルクローズ（fail-closed）寄りの扱いを、すべてのサンプル時点で適用する。
    // 【補足】台本の 2 番目（ループ内の 1 回目）に null（列挙失敗）を入れている。
    invisibleScript.push([], null, [], []);

    const plan = capture();
    expect(plan['nothingToReview']).toBeUndefined();
    // A clean tree has no chunks: the round ends without a verdict, so the
    // ledger-only candidate is not published and the stable path is empty.
    // 日本語
    // クリーンなツリーにはチャンクが無い: ラウンドは判定なしで終わるので、
    // 台帳のみ候補は公開されず、固定パスは空のままである。
    expect(plan['cacheCandidatePath']).toBeUndefined();
    expect(
      existsSync(
        join(repo, '.qwen/tmp/qwen-review-local-cache-candidate.json'),
      ),
    ).toBe(false);
  });

  // 【補足】対照群: 全サンプルがクリーンなら、従来どおり「clean-tree（変更なし）」で確定停止し、
  // アンカー付きのキャッシュ候補が書かれる。上 2 つのテストが「差し控えた」ことの意味を
  // 裏付けるために必要（常に差し控えるバグでも上 2 つは合格してしまうため）。
  it('control: all samples clean still decides the clean tree', () => {
    invisibleScript.push([], [], [], []);

    const plan = capture();
    expect(plan['nothingToReview']).toEqual({ reason: 'clean-tree' });
    // An ANCHORED candidate: a ledger-only one exists too, so existence
    // alone no longer tells this arm from the withhold arms above.
    // 日本語
    // アンカー付き（ANCHORED）の候補であること: 台帳のみ候補も存在しうるので、ファイルの
    // 存在だけでは、この群と上の差し控え群をもはや区別できない。
    const candidate = join(
      repo,
      '.qwen/tmp/qwen-review-local-cache-candidate.json',
    );
    expect(existsSync(candidate)).toBe(true);
    expect(isLedgerOnlyCandidate(candidate)).toBe(false);
  });
});
