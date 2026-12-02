/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The one property that matters here is precedence: the candidate's anchor
// fields must win every key collision, because the ledger half is
// model-written and a mis-copied anchor is exactly the defect that moved this
// merge out of prose. The rest is boundary manners: refuse loudly on inputs
// that would write a cache no next round could trust.
//
// 日本語
// ここで本当に重要な性質は 1 つだけ、優先順位（precedence）である。候補（candidate）の
// アンカー項目はキーの衝突をすべて制さなければならない。台帳（ledger）側はモデルが書いた
// ものであり、アンカーの書き写しミスこそ、このマージを散文（プロンプトの指示）から
// コードへ移した理由の欠陥だからだ。残りは境界での作法で、次のラウンドが信用できない
// キャッシュを書いてしまうような入力は、はっきりと（エラーで）拒否する。
//
// 【補足】このファイルの役割: ./cache-commit.ts（`qwen review cache-commit` サブコマンド）の
// 単体テスト。yargs を経由せず cacheCommitCommand.handler を直接呼び、一時ディレクトリに
// 置いた候補 JSON と台帳 JSON から `.qwen/review-cache/` 相当のキャッシュが正しく作られるか、
// または不正入力で例外を投げ、キャッシュファイルを一切残さないかを検証する。
// 主な観点: (1) 候補優先のマージ、(2) 制御文字（C0/C1/Cf/行区切り）の拒否、
// (3) target と --out の束縛、(4) --state-id によるラウンド束縛、(5) シンボリックリンク対策、
// (6) lastModelId（認証者のモデル識別子）が無い候補は「台帳のみ」で昇格すること。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】vi.mock() のファクトリはモジュール読み込み時（import より先）に巻き上げ（hoist）て
// 実行されるため、ファクトリ内で参照する配列は vi.hoisted() で同じく先に作っておく必要がある。
// 標準出力への書き込みを stdoutLines に溜め、成功メッセージ（"Committed review cache…" や
// 「台帳のみ」の説明）をテストから検査できるようにするモック。
const { stdoutLines } = vi.hoisted(() => ({ stdoutLines: [] as string[] }));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn((line: string) => {
    stdoutLines.push(line);
  }),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

import yargs, { type Argv } from 'yargs';
import { cacheCommitCommand } from './cache-commit.js';

let dir: string;

beforeEach(() => {
  stdoutLines.length = 0;
  // `realpathSync`, like every sibling fixture here: the handler refuses to
  // write through a symlinked parent (`assertUnredirectedParent`), and
  // `tmpdir()` IS a symlink on macOS (`/var/folders/…` →
  // `/private/var/folders/…`). Without the wrap every success-path test here
  // fails on a developer's Mac while CI stays green on its real-path TMPDIR.
  // 日本語
  // 他の兄弟テストのフィクスチャと同様に `realpathSync` で包む。ハンドラーはシンボリック
  // リンクを含む親ディレクトリ越しの書き込みを拒否する（`assertUnredirectedParent`）が、
  // macOS では `tmpdir()` 自体がシンボリックリンク（`/var/folders/…` →
  // `/private/var/folders/…`）である。これが無いと、実パスの TMPDIR を使う CI は緑のままなのに、
  // 開発者の Mac では成功系テストがすべて失敗する。
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'cache-commit-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// 【補足】yargs の引数解析を通さずハンドラーを直接呼ぶヘルパー。argv のキーは
// ハンドラー側の camelCase 名（candidate / ledger / out / stateId）で渡す。
function run(argv: Record<string, unknown>): void {
  (cacheCommitCommand.handler as (argv: unknown) => void)(argv);
}

function seed(candidate: unknown, ledger: unknown): Record<string, string> {
  const candidatePath = join(dir, 'candidate.json');
  const ledgerPath = join(dir, 'ledger.json');
  // Every real candidate carries the identity that certified the round — both
  // captures record it — so a fixture that omits it is testing something else
  // and gets the default. A test about the field itself passes its own (or
  // `undefined`, which JSON drops, to leave the key out).
  // 日本語
  // 実際の候補は、そのラウンドを認証した識別子（identity）を必ず持っている（どちらの
  // キャプチャも記録する）。よってそれを省いたフィクスチャは別の事柄を検証しているとみなし、
  // 既定値を補う。この項目そのものを扱うテストは、自前の値を渡す（あるいはキーを無くすために
  // `undefined` を渡す。JSON.stringify は undefined の値を持つキーを出力しない）。
  // 【補足】seed() は候補と台帳を一時ディレクトリに書き出し、handler に渡す argv
  // （candidate / ledger / out のパス）を返す。out の既定は `cache/pr-7.json`。
  const withModel =
    candidate !== null &&
    typeof candidate === 'object' &&
    !('lastModelId' in candidate)
      ? { ...candidate, lastModelId: 'candidate-model@aaaaaaaa' }
      : candidate;
  writeFileSync(candidatePath, JSON.stringify(withModel));
  writeFileSync(ledgerPath, JSON.stringify(ledger));
  return {
    candidate: candidatePath,
    ledger: ledgerPath,
    out: join(dir, 'cache/pr-7.json'),
  };
}

describe('cache-commit', () => {
  // 【補足】中核の性質: 候補と台帳の両方に lastCommitSha / lastModelId がある場合、
  // 候補側の値が残ること。台帳側の round などの所有項目はそのまま採用される。
  it('merges candidate + ledger, candidate winning every collision', () => {
    const argv = seed(
      {
        v: 1,
        target: 'pr-7',
        lastCommitSha: 'real-sha',
        lastModelId: 'm1',
        fileVerdicts: { 'a.ts': { base: 'b', head: 'h' } },
      },
      {
        // The bare token an orchestrator could type. The candidate's
        // provider-qualified one must win it, like every other anchor field.
        // 日本語
        // オーケストレーター（モデル）が手で打ち込みうる素のトークン。他のアンカー項目と
        // 同じく、候補側のプロバイダー修飾付きの値がこれに勝たなければならない。
        lastModelId: 'bare-name',
        round: 2,
        verdict: 'Approve',
        findings: [],
        findingsCount: 0,
        lastCommitSha: 'forged-sha', // the collision that must lose （負けなければならない衝突）
      },
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['lastCommitSha']).toBe('real-sha');
    // The candidate's, not the bare token the ledger carried.
    // 台帳が持っていた素のトークンではなく、候補側の値。
    expect(cache['lastModelId']).toBe('m1');
    expect(cache['round']).toBe(2);
    expect(cache['fileVerdicts']).toEqual({ 'a.ts': { base: 'b', head: 'h' } });
    expect(typeof cache['lastReviewDate']).toBe('string');
  });

  it('carries `source` across the promotion, so a file review keeps its anchor', () => {
    // `safeTarget` is not injective, so the next round's anchor gate compares
    // the SOURCE path rather than the token — and this allowlist is what
    // decides whether it survives. Dropped, every file-path review lost its
    // anchor permanently: the promoted cache carried no `source`, the gate
    // refused it as "an unrecorded path", and every later round degraded to a
    // full review. The hand-merge this command replaced spread the whole
    // candidate, so the mechanical allowlist is precisely what lost it.
    // 日本語
    // `safeTarget` は単射（injective）ではない（`src/foo.ts` と `src_foo.ts` が同じトークンに
    // なる）ため、次ラウンドのアンカーゲートはトークンではなくソース（SOURCE）パスを比較する。
    // そして、それが生き残るかどうかを決めるのがこの許可リスト（allowlist）だった。落とされると、
    // ファイルパス指定のレビューはすべてアンカーを永久に失った。昇格したキャッシュは `source`
    // を持たず、ゲートはそれを「記録されていないパス」として拒否し、以後のラウンドはすべて
    // フルレビューに格下げされた。このコマンドが置き換えた手作業マージは候補全体を
    // スプレッドしていたので、機械的な許可リストこそがそれを失わせた原因だった。
    // 【補足】現在の実装は許可リストではなく「候補のキーは全部運ぶ」方式に反転している
    // （後述の 'carries a candidate field nobody enumerated' テスト参照）。
    const argv = seed(
      {
        v: 1,
        target: 'src_foo.ts',
        source: 'src/foo.ts',
        headSha: 'h',
        files: {},
        stateId: 's',
      },
      { round: 1, verdict: 'Comment', findings: [] },
    );
    argv['out'] = join(dir, 'cache/src_foo.ts.json');
    run({ ...argv, stateId: 's' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['source']).toBe('src/foo.ts');
  });

  it('refuses the whole class — C1, Cf and the line separators', () => {
    // The intake sweep and `inertText` share one class now, because two
    // sweeps of the same idea drifted twice: a value that passes here is
    // persisted raw at a deterministic in-repo path AND printed back through
    // that escaper on a refusal, so a gap in either is a forged line.
    // 日本語
    // 取り込み時の走査（intake sweep）と `inertText` は、今は 1 つの文字クラスを共有している。
    // 同じ考えの走査が 2 つあると 2 度もずれたからだ。ここを通過した値は、リポジトリ内の
    // 決まったパスに生のまま保存され、さらに拒否時にはそのエスケープ処理を通して表示し直される。
    // よってどちらかに穴があれば、偽造された行（ターミナル上の偽表示）になる。
    // 【補足】\u2028 は行区切り（LINE SEPARATOR）、\u202e は右から左への上書き（RLO、
    // 表示順を反転させる Cf 文字）、\u200b はゼロ幅スペース（Cf）。いずれも拒否されるべき。
    for (const bad of ['\u2028', '\u202e', '\u200b']) {
      const argv = seed(
        { v: 1, target: 'pr-7', lastModelId: `m${bad}x` },
        { round: 1 },
      );
      expect(() => run(argv)).toThrow(/carries control/);
      expect(existsSync(argv['out'])).toBe(false);
    }
  });

  it('refuses C1 control characters, not just C0 and DEL', () => {
    // The cache sits at a deterministic in-repo path this command's own
    // threat model calls tamperable, and the next round prints these values
    // on a refusal through escapers that share a C0-only blind spot — so
    // U+009B (8-bit CSI) reaches the operator's terminal intact.
    // 日本語
    // キャッシュはリポジトリ内の決まったパスにあり、このコマンド自身の脅威モデルが
    // 「改ざん可能」と呼ぶ場所である。次のラウンドは拒否時にこれらの値を、C0 だけを見る
    // という共通の盲点を持ったエスケープ処理を通して表示する。そのため U+009B（8 ビット CSI。
    // ESC [ と同じ働きをする端末制御シーケンスの開始文字）がそのまま運用者の端末に届いてしまう。
    const argv = seed(
      { v: 1, target: 'pr-7', lastModelId: 'm\u009b[31m' },
      { round: 1 },
    );
    expect(() => run(argv)).toThrow(/carries control/);
    expect(existsSync(argv['out'])).toBe(false);
  });

  // 【補足】JSON 配列（オブジェクトでない）や存在しないファイルを、どの入力（候補/台帳）が
  // 悪いのかを名指しするエラーで拒否することを検証する。
  it('refuses unreadable or non-object inputs by name', () => {
    const argv = seed({ v: 1 }, { lastModelId: 'm' });
    writeFileSync(argv['candidate'], '[1,2]');
    expect(() => run(argv)).toThrow(/not a JSON object/);
    expect(() =>
      run({ ...argv, candidate: join(dir, 'missing.json') }),
    ).toThrow(/cannot read the cache candidate/);
  });

  // 【補足】PR 用候補（lastCommitSha / fileVerdicts）だけでなく、ローカル用候補
  // （headSha / files / stateId）でも同じマージ処理が動くこと。ローカルでは --state-id が必須。
  it('works for a LOCAL candidate too — the merge is shape-agnostic', () => {
    const argv = seed(
      {
        v: 1,
        target: 'local',
        headSha: 'h',
        files: { 'a.ts': 'x' },
        stateId: 's',
      },
      { round: 1, verdict: 'Comment', findings: [] },
    );
    argv['out'] = join(dir, 'cache/local.json');
    run({ ...argv, stateId: 's' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['stateId']).toBe('s');
    expect(cache['lastModelId']).toBe('candidate-model@aaaaaaaa');
  });

  it('refuses a candidate whose target does not match --out', () => {
    // pr-7's candidate committed to pr-8.json erases pr-8's ledger under
    // pr-7's anchor.
    // 日本語
    // pr-7 の候補を pr-8.json にコミットすると、pr-7 のアンカーのもとで pr-8 の台帳を消してしまう。
    const argv = seed(
      { v: 1, target: 'pr-7' },
      { lastModelId: 'm1', round: 1 },
    );
    expect(() => run({ ...argv, out: join(dir, 'cache/pr-8.json') })).toThrow(
      /refusing to promote across targets/,
    );
  });

  it('a candidate cannot smuggle ledger-owned fields, and a ledger cannot backdate the stamp', () => {
    const argv = seed(
      {
        v: 1,
        target: 'pr-7',
        lastCommitSha: 'real-sha',
        // Tampered candidate keys OUTSIDE the anchor allowlist: must be
        // ignored, or a wrong candidate erases unresolved review state.
        // 日本語
        // アンカーの許可リスト外にある、改ざんされた候補キー。無視されなければならない。
        // さもないと誤った候補が未解決のレビュー状態（指摘一覧など）を消してしまう。
        // 【補足】round / verdict / findings は台帳が所有する項目（cache-commit.ts の
        // LEDGER_FIELDS）なので、候補側の値は採用されない。
        round: 99,
        verdict: 'Approve',
        findings: [],
        lastModelId: 'candidate-model@aaaaaaaa',
      },
      {
        lastModelId: 'm1',
        round: 2,
        verdict: 'Request changes',
        findings: [{ id: 'R1-1' }],
        lastReviewDate: '1999-01-01T00:00:00Z', // must not survive （生き残ってはならない。昇格時刻で上書きされる）
      },
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['round']).toBe(2);
    expect(cache['verdict']).toBe('Request changes');
    expect(cache['findings']).toEqual([{ id: 'R1-1' }]);
    expect(cache['lastModelId']).toBe('candidate-model@aaaaaaaa');
    expect(cache['lastCommitSha']).toBe('real-sha');
    expect(cache['lastReviewDate']).not.toBe('1999-01-01T00:00:00Z');
  });

  it('an allowlist key present only in the LEDGER is scrubbed from the merge', () => {
    // The delete branch: a ledger smuggling `fileVerdicts` (an anchor field
    // the candidate does not carry) must not have it survive into the cache.
    // 日本語
    // 削除側の分岐: 台帳が `fileVerdicts`（候補が持っていないアンカー項目）を紛れ込ませても、
    // それがキャッシュに残ってはならない。
    const argv = seed(
      { v: 1, target: 'pr-7' },
      {
        lastModelId: 'm1',
        round: 1,
        fileVerdicts: { 'a.ts': { base: 'x', head: 'y' } },
      },
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect('fileVerdicts' in cache).toBe(false);
  });

  // 【補足】候補が所有するアンカー項目（v / target / headSha / files / stateId）が、
  // 欠けたり変形したりせずにキャッシュへ運ばれることを確認する。
  it('every candidate-owned anchor field survives the merge intact', () => {
    const argv = seed(
      {
        v: 1,
        target: 'local',
        headSha: 'h1',
        files: { 'a.ts': '100644:x' },
        stateId: 's1',
      },
      { lastModelId: 'm1', round: 3, verdict: 'Approve', findings: [] },
    );
    argv['out'] = join(dir, 'cache/local.json');
    run({ ...argv, stateId: 's1' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['v']).toBe(1);
    expect(cache['target']).toBe('local');
    expect(cache['headSha']).toBe('h1');
    expect(cache['files']).toEqual({ 'a.ts': '100644:x' });
    expect(cache['stateId']).toBe('s1');
  });

  // 【補足】target に `/` を含む（平坦化されていない）候補は、--out との照合に失敗し、
  // 「平坦化されたリポジトリ相対パス（FLATTENED repo-relative path）」という契約を
  // エラーメッセージで示して拒否されること。
  it('a slashed target names the flattened-token contract in its refusal', () => {
    const argv = seed({ v: 1, target: 'src/foo.ts' }, { lastModelId: 'm1' });
    expect(() =>
      run({ ...argv, out: join(dir, 'cache/src_foo.ts.json') }),
    ).toThrow(/FLATTENED repo-relative path/);
  });

  it('refuses control characters in the candidate\u2019s model id and its scalar anchor fields', () => {
    // The command's stated posture: refuse at the writing end, where a human
    // is present, rather than escaping at every reader. Policing one field of
    // a tampered candidate is policing none — the next round hands
    // lastCommitSha to git as an argument.
    // 日本語
    // このコマンドが掲げる姿勢: すべての読み手でエスケープするのではなく、人間がいる
    // 書き込み側で拒否する。改ざんされた候補の 1 項目だけを取り締まるのは、何も取り締まって
    // いないのと同じだ — 次のラウンドは lastCommitSha を引数として git に渡すのだから。
    // 【補足】0x1b は ESC。`ESC[31m`（赤文字）や `ESC[2J`（画面消去）は ANSI エスケープ
    // シーケンスで、端末表示を偽装できる。
    const esc = String.fromCharCode(0x1b);
    const bad1 = seed({ v: 1, target: 'pr-7', lastModelId: `m${esc}[31m` }, {});
    expect(() => run(bad1)).toThrow(/lastModelId. carries control/);
    expect(existsSync(bad1['out'])).toBe(false);
    const bad2 = seed(
      { v: 1, target: 'pr-7', lastCommitSha: `abc${esc}[2J` },
      {},
    );
    expect(() => run(bad2)).toThrow(/lastCommitSha. carries control/);
    expect(existsSync(bad2['out'])).toBe(false);
  });

  // 【補足】拒否（例外）時に、中途半端なキャッシュファイルが残らないこと。
  // 次ラウンドがそれを読んで誤った判断をするのを防ぐ。
  it('every refusal leaves NO cache file behind', () => {
    const argv = seed({ v: 1, target: 'pr-7' }, { lastModelId: 'm1' });
    expect(() => run({ ...argv, out: join(dir, 'cache/pr-8.json') })).toThrow();
    expect(existsSync(join(dir, 'cache/pr-8.json'))).toBe(false);
  });

  // 【補足】まだ 1 コミットも無いリポジトリ（unborn HEAD）では headSha が null になる。
  // null は「キーが無い」とは別の意味を持つので、キーごと保持されることを検証する。
  it('preserves an explicitly-null candidate field (unborn HEAD)', () => {
    const argv = seed(
      { v: 1, target: 'local', headSha: null, files: {}, stateId: 's' },
      { lastModelId: 'm1' },
    );
    argv['out'] = join(dir, 'cache/local.json');
    run({ ...argv, stateId: 's' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect('headSha' in cache).toBe(true);
    expect(cache['headSha']).toBeNull();
  });

  // 【補足】PR 用候補の mergeBaseSha（マージベースのコミット）と、マップ型の fileVerdicts
  // （ファイルごとの base/head blob ペア）がそのまま運ばれることを検証する。
  it('carries mergeBaseSha and map-valued anchor fields through the merge', () => {
    const argv = seed(
      {
        v: 1,
        target: 'pr-7',
        lastCommitSha: 'head-sha',
        mergeBaseSha: 'base-sha',
        fileVerdicts: { 'a.ts': { base: '100644 b', head: '100644 h' } },
      },
      { lastModelId: 'm1', round: 1 },
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['mergeBaseSha']).toBe('base-sha');
    expect(cache['fileVerdicts']).toEqual({
      'a.ts': { base: '100644 b', head: '100644 h' },
    });
  });

  it.skipIf(process.platform === 'win32')(
    'replaces a planted symlink instead of writing through it',
    () => {
      // The cache path is deterministic and inside the repo: a contributor
      // branch can commit a symlink there, and a maintainer's review would
      // otherwise clobber the link's target with merged-cache JSON.
      // 日本語
      // キャッシュのパスは決まっていてリポジトリ内にある。コントリビューターのブランチが
      // そこにシンボリックリンクをコミットできるので、対策が無ければメンテナーのレビューが
      // リンク先のファイルをマージ済みキャッシュの JSON で上書き破壊してしまう。
      // 【補足】Windows ではシンボリックリンク作成に権限が要るため it.skipIf で除外している。
      // 期待値: リンク先（victim.txt）は元のまま、--out の位置にはリンクでない通常ファイルができる。
      const victim = join(dir, 'victim.txt');
      writeFileSync(victim, 'ORIGINAL');
      const argv = seed({ v: 1, target: 'pr-7' }, { lastModelId: 'm1' });
      mkdirSync(join(dir, 'cache'), { recursive: true });
      symlinkSync(victim, argv['out']);
      run(argv);
      expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL');
      expect(lstatSync(argv['out']).isSymbolicLink()).toBe(false);
      expect(
        JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
          string,
          unknown
        >,
      ).toMatchObject({ target: 'pr-7' });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses when a symlink sits at the cache DIRECTORY, not just the file',
    () => {
      // `noFollow` guards the final element only; planting the link one
      // layer up needs no guess at the file name (`local.json` is fixed)
      // and lands the merged cache in the attacker's directory.
      // 日本語
      // `noFollow`（リンクを辿らない書き込み）が守るのは最後の要素（ファイル）だけである。
      // 1 階層上（ディレクトリ）にリンクを仕込めばファイル名を推測する必要すらなく
      // （`local.json` は固定名）、マージ済みキャッシュが攻撃者のディレクトリに置かれてしまう。
      const elsewhere = join(dir, 'elsewhere');
      mkdirSync(elsewhere, { recursive: true });
      symlinkSync(elsewhere, join(dir, 'cache'));
      const argv = seed({ v: 1, target: 'pr-7' }, { lastModelId: 'm1' });
      expect(() => run(argv)).toThrow(/resolves to .* Refusing/s);
      expect(existsSync(join(elsewhere, 'pr-7.json'))).toBe(false);
    },
  );

  // 【補足】キーはあるが値が空文字・数値・null の lastModelId は、どのキャプチャも書かない
  // 壊れた形なので拒否する（キー自体が無い場合は「台帳のみ」昇格になる点と区別）。
  it('refuses an EMPTY or non-string lastModelId — no capture writes one', () => {
    for (const bad of ['', 7, null]) {
      const argv = seed({ v: 1, target: 'pr-7', lastModelId: bad }, {});
      expect(() => run(argv)).toThrow(/empty or non-string `lastModelId`/);
      expect(existsSync(argv['out'])).toBe(false);
    }
  });

  it('promotes an unanchorable local round as its ledger, and says why (#12657)', () => {
    // The capture's shape when it could not anchor its round at all (the
    // tree moved mid-capture, a visibility bit, a path dropped out while on
    // disk): subject fields, a `ledger-` state id, and the reason.
    // 日本語
    // ラウンドをまったくアンカーできなかったときのキャプチャの形（キャプチャ中にツリーが
    // 動いた、可視性ビットがあった、ディスク上にあるのにパスが脱落した、など）: 主題（subject）
    // 項目、`ledger-` で始まる state id、そして理由（ledgerOnly）。
    // 【補足】期待値: 台帳の指摘（findings）は保存されるが、ledgerOnly と stateId はキャッシュに
    // 残らず、成功メッセージに「the findings ledger only: <理由>」が含まれる。
    const argv = seed(
      {
        v: 1,
        target: 'local',
        stateId: 'ledger-abc',
        ledgerOnly:
          'the working tree changed while the capture was being hashed',
        lastModelId: undefined,
      },
      { round: 3, findings: [{ id: 'R3-1', severity: 'Critical' }] },
    );
    argv['out'] = join(dir, 'cache/local.json');
    run({ ...argv, stateId: 'ledger-abc' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['findings']).toEqual([{ id: 'R3-1', severity: 'Critical' }]);
    expect('ledgerOnly' in cache).toBe(false);
    expect('stateId' in cache).toBe(false);
    expect(stdoutLines.join('\n')).toContain(
      'the findings ledger only: the working tree changed',
    );
  });

  it('promotes the LEDGER alone from a candidate with no identity (R24-1)', () => {
    // A capture under a runtime that published no identity omits the key.
    // A local or file round posts no marker, so this promotion is the ONLY
    // place its findings ledger survives: refusing it made round N+1 re-file
    // round N's open Criticals under fresh ids. What must NOT survive is the
    // anchor — no certifier, no `files`/`headSha`/`stateId` for a reader that
    // does not re-check the identity to honour.
    // 日本語
    // 識別情報を公開しないランタイムでのキャプチャは、そのキーを省略する。ローカルや
    // ファイル指定のラウンドはマーカー（PR へのコメント）を投稿しないので、この昇格が
    // そのラウンドの指摘台帳が生き残る唯一の場所である: これを拒否していたため、ラウンド N+1 が
    // ラウンド N の未解決 Critical を新しい ID で再登録してしまっていた。生き残ってはならないのは
    // アンカーのほう — 認証者がいない以上、識別情報を再確認しない読み手が信用してしまうような
    // `files`/`headSha`/`stateId` は残さない。
    // 【補足】期待値: キャッシュのキーは主題（v / target）と台帳項目＋lastReviewDate だけ。
    const argv = seed(
      {
        v: 1,
        target: 'local',
        headSha: 'h',
        files: { 'a.ts': '100644:abc' },
        stateId: 's',
        untracked: true,
        lastModelId: undefined,
      },
      {
        round: 2,
        verdict: 'Request changes',
        findingsCount: 1,
        findings: [{ id: 'R1-1', severity: 'Critical', status: 'open' }],
      },
    );
    argv['out'] = join(dir, 'cache/local.json');
    run({ ...argv, stateId: 's' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['findings']).toEqual([
      { id: 'R1-1', severity: 'Critical', status: 'open' },
    ]);
    expect(cache['round']).toBe(2);
    expect(cache['target']).toBe('local');
    expect(Object.keys(cache).sort()).toEqual(
      [
        'findings',
        'findingsCount',
        'lastReviewDate',
        'round',
        'target',
        'v',
        'verdict',
      ].sort(),
    );
    expect(stdoutLines.join('\n')).toContain('the findings ledger only');
    // Still bound to THIS round's candidate: an uncertified promotion is no
    // licence to skip the concurrency check.
    // 依然としてこのラウンドの候補に束縛されている: 未認証の昇格だからといって、
    // 並行実行チェック（stateId の照合）を省略してよいことにはならない。
    expect(() => run({ ...argv, stateId: 'other' })).toThrow(/stateId/);
  });

  it('carries a candidate field nobody enumerated — the recurring bug', () => {
    // Three fields were forgotten from the old allowlist in three rounds —
    // `lastModelId`, `source`, `untracked` — each silently: the promoted
    // cache simply lacked it, the gate that read it saw `undefined` and fell
    // open. The rule is inverted now, so a field the capture invents travels
    // without anyone editing this command.
    // 日本語
    // 旧来の許可リストからは 3 ラウンドで 3 つの項目 — `lastModelId`、`source`、`untracked` —
    // が漏れ、いずれも黙って起きた: 昇格したキャッシュにその項目がただ無く、それを読む
    // ゲートは `undefined` を見て開いてしまった（fail open）。今はルールを反転させたので、
    // キャプチャが新たに作った項目は、このコマンドを誰も編集しなくても運ばれる。
    const argv = seed(
      {
        v: 1,
        target: 'pr-7',
        lastModelId: 'm@1',
        untracked: true,
        somethingNewNobodyListed: 'x',
      },
      { round: 1 },
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['untracked']).toBe(true);
    expect(cache['somethingNewNobodyListed']).toBe('x');
  });

  it('drops a ledger key outside the contract, anchor-shaped or not', () => {
    // The ledger contributes only the names it owns. An anchor name this
    // candidate does not carry is neither a ledger field nor a candidate key,
    // so spreading the ledger whole would have let it write anchor state.
    // 日本語
    // 台帳が寄与するのは自分が所有する名前だけ。この候補が持たないアンカー名は、台帳項目でも
    // 候補のキーでもないので、台帳を丸ごと展開していたらアンカー状態を書けてしまっていた。
    const argv = seed(
      { v: 1, target: 'pr-7', lastModelId: 'm@1' },
      { round: 1, fileVerdicts: { 'a.ts': { base: 'x', head: 'y' } }, junk: 1 },
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect('fileVerdicts' in cache).toBe(false);
    expect('junk' in cache).toBe(false);
    expect(cache['round']).toBe(1);
  });

  it('sweeps the verdicts map — keys and nested values — not just top-level scalars', () => {
    // The map's keys are file paths, and git permits almost any byte in one;
    // a tampered candidate at the deterministic in-repo path is the threat
    // the sweep exists for, and its map is where the strings are.
    // 日本語
    // マップのキーはファイルパスであり、git はパスにほぼ任意のバイトを許す。リポジトリ内の
    // 決まったパスにある改ざん済み候補こそ、この走査が想定する脅威であり、文字列が
    // 集まっているのはそのマップの中である。
    // 【補足】キー側（byKey）と入れ子の値側（byValue）の両方に C1 の CSI を入れて検証する。
    const csi = '\u009b';
    const byKey = seed(
      {
        v: 1,
        target: 'pr-7',
        fileVerdicts: { [`a${csi}.ts`]: { base: 'b', head: 'h' } },
      },
      { round: 1 },
    );
    expect(() => run(byKey)).toThrow(/carries control/);
    expect(existsSync(byKey['out'])).toBe(false);
    const byValue = seed(
      {
        v: 1,
        target: 'pr-7',
        fileVerdicts: { 'a.ts': { base: `b${csi}`, head: 'h' } },
      },
      { round: 1 },
    );
    expect(() => run(byValue)).toThrow(/carries control/);
    expect(existsSync(byValue['out'])).toBe(false);
  });

  it('sweeps the LEDGER strings that survive the merge', () => {
    // The ledger half is model prose, persisted at the same path and read
    // back by the same readers; the sweep runs over what is persisted, so it
    // cannot be scoped to one side by accident.
    // 日本語
    // 台帳側はモデルが書いた文章で、同じパスに保存され、同じ読み手に読み戻される。走査は
    // 永続化されるものに対して行うので、うっかり片側だけに限定されることはありえない。
    // 【補足】2 つ目のケースでは、エラーメッセージが `cache.findings[0].title` のように
    // 問題の位置をドット区切りで名指しすることも検証している。
    const verdict = seed(
      { v: 1, target: 'pr-7' },
      { round: 1, verdict: 'Approve\u2028Committed', findings: [] },
    );
    expect(() => run(verdict)).toThrow(/carries control/);
    expect(existsSync(verdict['out'])).toBe(false);
    const nested = seed(
      { v: 1, target: 'pr-7' },
      { round: 1, findings: [{ id: 'R1-1', title: 'x\u202ey' }] },
    );
    expect(() => run(nested)).toThrow(/cache\.findings\[0\]\.title/);
    expect(existsSync(nested['out'])).toBe(false);
  });

  // 【補足】キー名に ESC を含む候補は拒否され、しかもエラーメッセージ自体に生の ESC が
  // 含まれない（エラー表示が端末制御の入口にならない）ことを検証する。
  it('a control-charactered KEY is refused, and the refusal does not echo the raw byte', () => {
    const esc = String.fromCharCode(0x1b);
    const argv = seed(
      { v: 1, target: 'pr-7', [`evil${esc}key`]: 'clean' },
      { round: 1 },
    );
    let message = '';
    try {
      run(argv);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/carries control/);
    expect(message).not.toContain(esc);
    expect(existsSync(argv['out'])).toBe(false);
  });

  it('prints the --out path inert on the success line', () => {
    // The one print site in a file that escapes every other untrusted
    // string: the path comes off the plan an orchestrator is told to use.
    // 日本語
    // 他の信頼できない文字列はすべてエスケープしているファイルの中で、唯一の表示箇所。
    // このパスは、オーケストレーターが使うよう指示されたプランから来るものである。
    // 【補足】ディレクトリ名に C1 の CSI を含む --out でも書き込みは成功し、
    // 成功行（"Committed review cache…"）には生の CSI が出ないこと（inertText で無害化）。
    const argv = seed({ v: 1, target: 'pr-7' }, { round: 1 });
    argv['out'] = join(dir, 'ca\u009bhe', 'pr-7.json');
    run(argv);
    const line = stdoutLines.find((l) =>
      l.startsWith('Committed review cache'),
    );
    expect(line).toBeDefined();
    expect(line).not.toContain('\u009b');
    expect(existsSync(argv['out'])).toBe(true);
  });

  it('writes NO anchor from a candidate with no lastModelId key, whatever the ledger says', () => {
    // `seed()` injects a default into every keyless fixture, so this one
    // writes the file itself. A keyless candidate — a runtime that published
    // no identity, or a capture that predates the field — promotes the
    // ledger alone (R24-1). The bare token a ledger could carry must not
    // stand in for the missing certifier, and the anchor must not travel
    // without one: a reader that skips the identity check would honour it.
    // 日本語
    // `seed()` はキーの無いフィクスチャすべてに既定値を注入するので、このテストはファイルを
    // 自分で書く。キーの無い候補 — 識別情報を公開しないランタイム、あるいはこの項目より
    // 古いキャプチャ — は台帳だけを昇格する（R24-1）。台帳が持ちうる素のトークンが、
    // 欠けている認証者の代わりになってはならず、アンカーも認証者なしで運ばれてはならない:
    // 識別情報チェックを省く読み手がそれを信用してしまうからだ。
    const argv = seed({ v: 1, target: 'pr-7' }, { round: 1 });
    writeFileSync(
      argv['candidate'],
      JSON.stringify({ v: 1, target: 'pr-7', lastCommitSha: 'sha' }),
    );
    writeFileSync(
      argv['ledger'],
      JSON.stringify({ round: 1, lastModelId: 'bare-name' }),
    );
    run(argv);
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect('lastModelId' in cache).toBe(false);
    expect('lastCommitSha' in cache).toBe(false);
    expect(cache['round']).toBe(1);
  });

  it('reads the model off the CANDIDATE, never the ledger', () => {
    // A weak candidate beside a ledger that carries the field: the bare
    // token an orchestrator could type must not stand in for the identity
    // the capture failed to record.
    // 日本語
    // 弱い候補（lastModelId が空）の隣に、その項目を持つ台帳がある場合: オーケストレーターが
    // 打ち込みうる素のトークンが、キャプチャが記録し損ねた識別情報の代わりになってはならない。
    const argv = seed(
      { v: 1, target: 'pr-7', lastModelId: '' },
      { lastModelId: 'm1', round: 1 },
    );
    expect(() => run(argv)).toThrow(/lastModelId/);
    expect(existsSync(argv['out'])).toBe(false);
  });

  // 【補足】JSON として妥当でもオブジェクトでない値（null・数値・文字列）を、候補側・台帳側の
  // どちらに置いても「not a JSON object」で拒否すること。
  it('refuses a JSON null or primitive on either side by name', () => {
    for (const raw of ['null', '42', '"str"']) {
      const candidate = seed({ v: 1, target: 'pr-7' }, { round: 1 });
      writeFileSync(candidate['candidate'], raw);
      expect(() => run(candidate)).toThrow(/not a JSON object/);
      const ledger = seed({ v: 1, target: 'pr-7' }, { round: 1 });
      writeFileSync(ledger['ledger'], raw);
      expect(() => run(ledger)).toThrow(/not a JSON object/);
    }
  });

  it('binds the promotion to the plan\u2019s stateId when --state-id is passed', () => {
    // The orchestrator's CHECK and this command's read were two reads of one
    // stable path; a concurrent same-target round overwrote the file between
    // them. The comparison now happens on the bytes the command promotes.
    // 日本語
    // オーケストレーターの確認（CHECK）とこのコマンドの読み込みは、同じ固定パスに対する
    // 2 回の読み取りだった。その間に、同じ target の並行ラウンドがファイルを上書きしていた
    // （TOCTOU: 確認時と使用時のずれ）。今は比較を、このコマンドが昇格するバイト列そのものに
    // 対して行う。
    const argv = seed(
      { v: 1, target: 'local', headSha: 'h', files: {}, stateId: 's1' },
      { round: 1, verdict: 'Comment', findings: [] },
    );
    argv['out'] = join(dir, 'cache/local.json');
    expect(() => run({ ...argv, stateId: 's2' })).toThrow(
      /is not the one the plan published/,
    );
    expect(existsSync(argv['out'])).toBe(false);
    run({ ...argv, stateId: 's1' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['stateId']).toBe('s1');
  });

  it('spells the flag --state-id on the command line and stateId in the handler', () => {
    // The handler is driven directly above; this pins the one seam it
    // bypasses — yargs' hyphen-to-camel mapping — so a renamed option cannot
    // ship green.
    // 日本語
    // 上のテスト群はハンドラーを直接駆動している。このテストは、それが迂回する唯一の継ぎ目 —
    // yargs によるハイフン→camelCase の変換 — を固定し、オプション名を変えても緑のまま
    // 出荷されることがないようにする。
    // 【補足】builder に空の yargs インスタンスを渡し、parseSync で実際の CLI 文字列を解析する。
    const parsed = (cacheCommitCommand.builder as (y: Argv) => Argv)(
      yargs([]),
    ).parseSync([
      '--candidate',
      'c.json',
      '--ledger',
      'l.json',
      '--out',
      'o.json',
      '--state-id',
      's1',
    ]);
    expect(parsed['stateId']).toBe('s1');
  });

  it('refuses a local promotion WITHOUT --state-id — decided by --out, not the candidate', () => {
    // The flag is not optional for the flow that needs it: a local round
    // takes no lease, and an omitted flag is the unchecked promotion R24-2
    // is about. Which flow it is comes from `--out`, whose spelling the
    // cache's naming contract has just been checked against — NOT from the
    // candidate file, which this command's header calls tamperable: a
    // stripped `stateId` there must not read as "a PR round" and promote
    // unbound.
    // 日本語
    // このフラグは、それを必要とするフローでは省略不可である: ローカルラウンドはリース
    // （worktree の排他ロック）を取らず、フラグの省略こそ R24-2 が問題にしている未チェックの
    // 昇格だ。どのフローかは `--out` から判断する。その綴りは直前にキャッシュの命名規約と
    // 照合済みだからだ — 候補ファイルからは判断しない。このコマンドのヘッダーが「改ざん可能」と
    // 呼ぶものであり、そこから `stateId` を取り除いただけで「PR ラウンド」と読まれ、束縛なしで
    // 昇格されてはならない。
    // 【補足】stateId を持つ候補（withField）と取り除いた候補（stripped）の両方で拒否されること。
    const withField = seed(
      { v: 1, target: 'local', headSha: 'h', files: {}, stateId: 's1' },
      { round: 1, verdict: 'Comment', findings: [] },
    );
    withField['out'] = join(dir, 'cache/local.json');
    expect(() => run(withField)).toThrow(/pass .--state-id/);
    expect(existsSync(withField['out'])).toBe(false);

    const stripped = seed(
      { v: 1, target: 'local', headSha: 'h', files: {} },
      { round: 1, verdict: 'Comment', findings: [] },
    );
    stripped['out'] = join(dir, 'cache/local.json');
    expect(() => run(stripped)).toThrow(/pass .--state-id/);
    expect(existsSync(stripped['out'])).toBe(false);
  });

  it('keeps a file review local even when its token spells a PR target', () => {
    // The file form's token is a flattened source path and the token space
    // reserves nothing: a repo-root file named `pr-7` unwraps to exactly
    // the PR spelling. Reading the flow off the unwrapped token would send
    // that review down the PR branch — `--state-id` refused, then promoted
    // unbound — which is the conflation the `file-<token>-<digest>` name
    // exists to prevent.
    // 日本語
    // ファイル形式のトークンは平坦化したソースパスであり、トークン空間には予約語が無い:
    // リポジトリ直下の `pr-7` というファイルは、展開するとちょうど PR の綴りになる。展開後の
    // トークンからフローを読むと、そのレビューは PR 側の分岐に送られ — `--state-id` を拒否され、
    // その後束縛なしで昇格される — これは `file-<token>-<digest>` という名前が防ぐために
    // 存在する取り違えである。
    // 【補足】digest は source パスの SHA-256 先頭 8 桁。capture-local.ts のキャッシュ名生成と同じ規則。
    const argv = seed(
      {
        v: 1,
        target: 'pr-7',
        source: 'pr-7',
        headSha: 'h',
        files: {},
        stateId: 's1',
      },
      { round: 1, verdict: 'Comment', findings: [] },
    );
    const digest = createHash('sha256')
      .update('pr-7')
      .digest('hex')
      .slice(0, 8);
    argv['out'] = join(dir, `cache/file-pr-7-${digest}.json`);
    // The flag is REQUIRED here, not rejected…
    // ここではフラグは拒否されるのではなく必須である…
    expect(() => run(argv)).toThrow(/pass .--state-id/);
    expect(existsSync(argv['out'])).toBe(false);
    // …and it binds, exactly as it does for any other file review.
    // …そして他のファイルレビューとまったく同じように束縛する。
    expect(() => run({ ...argv, stateId: 's2' })).toThrow(
      /is not the one the plan published/,
    );
    run({ ...argv, stateId: 's1' });
    const cache = JSON.parse(readFileSync(argv['out'], 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cache['stateId']).toBe('s1');
  });

  it('refuses --state-id on a PR promotion, and says which flow owns it', () => {
    // The other direction of the same binding: a PR round holds the
    // worktree lease and publishes no `cacheCandidateStateId`, so a flag
    // here is an orchestrator error — and reporting it as a stateId
    // MISMATCH would tell the operator about a concurrent round that never
    // happened, and lose the PR cache write to a phantom.
    // 日本語
    // 同じ束縛の逆方向: PR ラウンドは worktree のリースを保持し、`cacheCandidateStateId` を
    // 公開しない。よってここでのフラグはオーケストレーターの誤りである — それを stateId の
    // 「不一致」と報告すると、起きてもいない並行ラウンドについて運用者に伝え、幻のために
    // PR キャッシュの書き込みを失うことになる。
    const argv = seed(
      { v: 1, target: 'pr-7', lastCommitSha: 'h', fileVerdicts: {} },
      { round: 1 },
    );
    expect(() => run({ ...argv, stateId: 's1' })).toThrow(/drop .--state-id/);
    expect(existsSync(argv['out'])).toBe(false);
  });

  it('a PR candidate, which carries no stateId, commits without --state-id', () => {
    // Absent is the normal state there: the PR flow's lease already excludes
    // the concurrent run the flag guards against.
    // 日本語
    // PR では（stateId が）無いのが通常の状態である: PR フローのリースが、このフラグが
    // 防ごうとする並行実行をすでに排除しているからだ。
    const argv = seed(
      { v: 1, target: 'pr-7', lastCommitSha: 'h', fileVerdicts: {} },
      { round: 1 },
    );
    run(argv);
    expect(existsSync(argv['out'])).toBe(true);
  });

  it('refuses to promote a file candidate into another source path\u2019s cache', () => {
    // `src/foo.ts` and `src_foo.ts` flatten to one token; the digest in the
    // file-form name is the only thing that tells the two caches apart.
    // 日本語
    // `src/foo.ts` と `src_foo.ts` は同じトークンに平坦化される。ファイル形式の名前に含まれる
    // ダイジェストだけが、2 つのキャッシュを区別する手がかりである。
    // 【補足】ここでは digest を意図的に `00000000`（source の実ハッシュと一致しない値）にして、
    // 「別のソースパス」として拒否されることを確認している。
    const argv = seed(
      {
        v: 1,
        target: 'src_foo.ts',
        source: 'src/foo.ts',
        headSha: 'h',
        files: {},
        stateId: 's',
      },
      { round: 1 },
    );
    argv['out'] = join(dir, 'cache/file-src_foo.ts-00000000.json');
    expect(() => run({ ...argv, stateId: 's' })).toThrow(
      /different source path/,
    );
    expect(existsSync(argv['out'])).toBe(false);
  });
});
