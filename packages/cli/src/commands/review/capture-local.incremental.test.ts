/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The local review-fix loop, end to end against real git: round 1 captures
// full and writes a content-anchor candidate; the candidate promoted to a
// cache scopes round 2 to what changed since — same model, same HEAD — with
// one import hop of dependents; and every gate (model, HEAD, malformed cache)
// degrades to the FULL capture with the reason said out loud, never to a skip.
//
// 日本語
// ローカルの「レビュー → 修正」ループを、本物の git に対して端から端まで検証する: ラウンド 1 は
// フルにキャプチャし、コンテンツアンカー（content-anchor）の候補を書く。その候補をキャッシュに
// 昇格させると、ラウンド 2 はそれ以降に変わったもの — 同じモデル・同じ HEAD の場合 — に、
// import を 1 段たどった依存ファイル（dependents）を加えた範囲へ絞り込まれる。そしてどの
// ゲート（モデル、HEAD、壊れたキャッシュ）も、スキップではなくフルキャプチャへ格下げし、
// その理由をはっきり表明する。
//
// 【補足】このファイルの役割: ./capture-local.ts のインクリメンタル（incremental）
// スコープ化を、一時ディレクトリに作った本物の git リポジトリで検証する統合テスト。
// 典型的な流れ: seedDirtyTree() で 3 ファイル（変更・呼び出し元・無関係）を汚す →
// capture() でラウンド 1 → promoteCandidate() で候補をキャッシュに昇格（Step 8 の代用）→
// ファイルを修正 → capture({ cache, model }) でラウンド 2 → plan.incremental.scope の
// deltaFiles（差分ファイル）/ interaction（import 経由の相互作用ファイル）を確認する。
// 用語: 「アンカー」= 前ラウンドがレビューしたツリーの識別情報（ファイルごとのモード:blob:属性）、
// 「確定停止（stop）」= 'clean-tree' / 'unchanged-since-last-round' などで「レビュー不要」と
// 決めること、「台帳のみ候補」= アンカーを持たず指摘（findings）だけを運ぶ候補。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  existsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stateIdOf } from './lib/local-anchor.js';
import { cacheCommitCommand } from './cache-commit.js';
import { captureLocalCommand } from './capture-local.js';
import { buildChunkAgentPrompt } from './agent-prompt.js';
import {
  isLedgerOnlyCandidate,
  isolateHostGitConfig,
} from './lib/test-utils.js';
import type { IncrementalScope } from './lib/report.js';

// The refusal contract is "every reason is said out loud" and SKILL.md
// branches on specific stderr strings — so stderr is part of the interface
// under test, recorded here rather than left to flow to the real terminal.
// 日本語
// 拒否の契約は「理由はすべてはっきり表明する」であり、SKILL.md は標準エラーの特定の文字列で
// 分岐する — よって標準エラーはテスト対象のインターフェースの一部であり、本物の端末に
// 流さずにここで記録する。
const stderrLines: string[] = [];
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn((line: string) => {
    stderrLines.push(line);
  }),
  writeStderrLineSafe: vi.fn(),
}));

// Spy-mode interception (as in local-anchor.test.ts): every fs call still
// delegates to the real implementation, but the absence-walk probes can be
// counted.
// 日本語
// スパイモードでの差し込み（local-anchor.test.ts と同様）: fs の呼び出しはすべて本物の実装に
// 委譲されるが、不在確認の探索（absence-walk）のプローブ回数を数えられるようにする。
// 【補足】`{ spy: true }` は実装を置き換えずに全エクスポートを vi.fn 相当のスパイで包む指定。
vi.mock('node:fs', { spy: true });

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

let savedIdentity: string | undefined;

beforeEach(() => {
  // A candidate anchors only under a published identity (without one it
  // promotes as the findings ledger alone), so the fixtures publish one;
  // `capture` overrides it per test through its `model` argument.
  // 日本語
  // 候補がアンカーを持つのは識別情報（identity）が公開されているときだけ（無ければ指摘台帳
  // だけとして昇格する）なので、フィクスチャはそれを公開する。`capture` はテストごとに
  // `model` 引数でそれを上書きする。
  savedIdentity = process.env['QWEN_CODE_MODEL_IDENTITY'];
  process.env['QWEN_CODE_MODEL_IDENTITY'] = 'fixture-model@1a2b3c4d';
  stderrLines.length = 0;
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-loc-inc-')));
  cwd = process.cwd();
  process.chdir(repo);
  gitIsolation = isolateHostGitConfig();
  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(repo, '.no-such-hooks'));
});

afterEach(() => {
  if (savedIdentity === undefined)
    delete process.env['QWEN_CODE_MODEL_IDENTITY'];
  else process.env['QWEN_CODE_MODEL_IDENTITY'] = savedIdentity;
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

// 【補足】フィクスチャの 3 ファイル: CHANGED（ラウンド 2 で修正する）、CALLER（CHANGED を
// import する＝相互作用ファイルになる）、BYSTANDER（無関係＝絞り込みで外れる）。
const CHANGED = 'src/changed.ts';
const CALLER = 'src/caller.ts';
const BYSTANDER = 'src/bystander.ts';

/** Commit a baseline, then dirty all three files — round 1's working state. （基準をコミットした後、3 ファイルすべてを汚す — ラウンド 1 の作業状態。） */
function seedDirtyTree(): void {
  // Real repos gitignore `.qwen/` (Step 8 checks exactly that); the fixture
  // must too, or the cache file and the plan output masquerade as untracked
  // review scope.
  // 日本語
  // 実際のリポジトリは `.qwen/` を gitignore している（Step 8 はまさにそれを確認する）。
  // フィクスチャも同様にしないと、キャッシュファイルやプラン出力が未追跡のレビュー対象に
  // 紛れ込んでしまう。
  write('.gitignore', '.qwen/\nplan.json\n');
  write(CHANGED, 'export const v = 0;\n');
  write(CALLER, "import { v } from './changed.js';\nexport const c = v;\n");
  write(BYSTANDER, 'export const b = 0;\n');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'base');
  write(CHANGED, 'export const v = 1;\n');
  write(CALLER, "import { v } from './changed.js';\nexport const c = v + 1;\n");
  write(BYSTANDER, 'export const b = 1;\n');
}

type Plan = Record<string, unknown> & {
  chunks: Array<{ id: number }>;
  files: Array<{ path: string }>;
  incremental?: { scope?: IncrementalScope };
  cacheCandidatePath: string;
  cacheCandidateStateId: string;
  diffPath: string;
};

function capture(extra: Record<string, unknown> = {}): Plan {
  const out = join(repo, 'plan.json');
  // The identity is the RUNTIME's, not a flag: `capture-local` reads
  // `QWEN_CODE_MODEL_IDENTITY` the way the child shell publishes it. Tests
  // name a model the same way they always did; the harness puts it where the
  // command actually looks.
  // 日本語
  // 識別情報はフラグではなくランタイムのもの: `capture-local` は、子シェルが公開するのと
  // 同じ形で `QWEN_CODE_MODEL_IDENTITY` を読む。テストは従来どおりモデル名を指定し、
  // ハーネスがそれをコマンドが実際に見る場所（環境変数）に置く。
  // 【補足】`const { model, ...argv } = extra` は分割代入＋残余（rest）構文。model だけを
  // 取り出し、残りのプロパティを argv にまとめる。
  const { model, ...argv } = extra as { model?: string };
  const prev = process.env['QWEN_CODE_MODEL_IDENTITY'];
  if (model !== undefined) process.env['QWEN_CODE_MODEL_IDENTITY'] = model;
  try {
    (captureLocalCommand.handler as (argv: unknown) => void)({
      out,
      target: 'local',
      untracked: true,
      ...argv,
    });
  } finally {
    if (prev === undefined) delete process.env['QWEN_CODE_MODEL_IDENTITY'];
    else process.env['QWEN_CODE_MODEL_IDENTITY'] = prev;
  }
  return JSON.parse(readFileSync(out, 'utf8')) as Plan;
}

/** What Step 8 does on a clean high-effort end: candidate + ledger → cache. （Step 8 が high effort で正常終了したときに行うこと: 候補＋台帳 → キャッシュ。） */
// 【補足】本物の cache-commit を通さず、候補 JSON に lastModelId を付けて
// `.qwen/review-cache/local.json` に直接書く簡易版。戻り値はキャッシュのパス。
function promoteCandidate(plan: Plan, model: string): string {
  const candidate = JSON.parse(
    readFileSync(plan.cacheCandidatePath, 'utf8'),
  ) as Record<string, unknown>;
  const cachePath = join(repo, '.qwen/review-cache/local.json');
  mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
  writeFileSync(
    cachePath,
    JSON.stringify({ ...candidate, lastModelId: model }),
  );
  return cachePath;
}

/** Append an open Critical to a promoted cache's ledger. （昇格済みキャッシュの台帳に、未解決の Critical 指摘を追加する。） */
function recordOpenCritical(cachePath: string): void {
  const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
    string,
    unknown
  >;
  cache['findings'] = [
    {
      id: 'R1-1',
      severity: 'Critical',
      status: 'open',
      file: CHANGED,
      line: 1,
      title: 'blocker',
    },
  ];
  writeFileSync(cachePath, JSON.stringify(cache));
}

describe('capture-local — incremental local rounds', () => {
  // 【補足】ラウンド 1（キャッシュなし）はインクリメンタルにならず、キャプチャした全ファイルを
  // 含む候補（files と headSha）を書くこと。
  it('round 1 writes a candidate covering every captured file', () => {
    seedDirtyTree();
    const plan = capture();
    expect(plan.incremental).toBeUndefined();
    // R17-4: the plan carries the written candidate's own stateId so Step 8
    // can tell this round's candidate from a concurrent run's overwrite —
    // the path alone cannot (stable per target, no lease).
    // 日本語
    // R17-4: プランは書き込んだ候補自身の stateId を運ぶ。これにより Step 8 は、このラウンドの
    // 候補と、並行実行による上書きとを見分けられる — パスだけでは区別できない（target ごとに
    // 固定で、リースも無い）。
    const published = JSON.parse(
      readFileSync(plan.cacheCandidatePath, 'utf8'),
    ) as { stateId: string };
    expect(plan['cacheCandidateStateId']).toBe(published.stateId);
    const candidate = JSON.parse(
      readFileSync(plan.cacheCandidatePath, 'utf8'),
    ) as { files: Record<string, string>; headSha: string | null };
    expect(Object.keys(candidate.files).sort()).toEqual([
      BYSTANDER,
      CALLER,
      CHANGED,
    ]);
    expect(candidate.headSha).toBe(git('rev-parse', 'HEAD'));
  });

  // 【補足】中核のシナリオ: ラウンド 2 は「変更ファイル＋それを import するファイル」に絞り込まれ、
  // 無関係なファイルは diff から外れる。フルの diff は fullDiffPath に別途保存される。
  it('round 2 scopes to the changed file plus its importer; the bystander is out', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');

    write(CHANGED, 'export const v = 2;\n'); // the fix （修正を入れる）
    const plan = capture({ cache: cachePath, model: 'model-a' });

    expect(plan.incremental).toBeDefined();
    expect(plan.incremental!.scope!.deltaFiles).toEqual([CHANGED]);
    expect(plan.incremental!.scope!.interaction).toEqual([
      { path: CALLER, importsChanged: [CHANGED] },
    ]);
    expect(plan.incremental!.scope!.contextFileCount).toBe(1);
    expect(plan.files.map((f) => f.path).sort()).toEqual([CALLER, CHANGED]);

    const diff = readFileSync(join(repo, plan.diffPath), 'utf8');
    expect(diff).toContain('+export const v = 2;');
    expect(diff).toContain('caller.ts');
    expect(diff).not.toContain('bystander');
    // The full capture is preserved beside the scoped one.
    // フルのキャプチャは、絞り込んだものの横に保存されている。
    expect(
      readFileSync(plan.incremental!.scope!.fullDiffPath!, 'utf8'),
    ).toContain('bystander');
  });

  it('records the identity of the SLICE it wrote, not of the full capture', () => {
    // Here the command holds two diff texts at once — the full capture and
    // the slice — and only the slice is what lands at `diffPathAbsolute`, and
    // the coverage reader re-hashes that path and nothing else. An identity
    // over the full capture type-checks, passes every un-sliced fixture, and
    // reports drift on every incrementally-scoped round of a plan nothing
    // touched.
    // 日本語
    // ここでコマンドは 2 つの diff テキスト — フルキャプチャとスライス — を同時に持つ。
    // `diffPathAbsolute` に置かれるのはスライスだけで、カバレッジの読み手はそのパスだけを
    // 再ハッシュする。フルキャプチャに対する識別子でも型チェックは通り、スライスしない
    // フィクスチャはすべて合格するが、インクリメンタルに絞り込んだラウンドでは、誰も
    // 触っていないプランについて毎回「ずれ（drift）」を報告してしまう。
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    // Not ASCII, so the writer's decoding is pinned too: the reader decodes
    // the file as utf8, and any other decoding here agrees only on ASCII.
    // 日本語
    // ASCII でない文字にして、書き手側のデコード方法も固定する: 読み手はファイルを utf8 で
    // デコードし、他のデコード方法とは ASCII の範囲でしか一致しないからだ。
    write(CHANGED, 'export const v = "变更 é";\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });

    const sha = (text: string): string =>
      createHash('sha256').update(text, 'utf8').digest('hex');
    const slice = readFileSync(join(repo, plan.diffPath), 'utf8');
    const full = readFileSync(plan.incremental!.scope!.fullDiffPath!, 'utf8');
    // The slice genuinely dropped a section, or this pins nothing.
    // スライスが本当にセクションを落としていること。そうでなければこのテストは何も固定しない。
    expect(full).toContain('bystander');
    expect(slice).not.toContain('bystander');

    const recorded = (plan['selection'] as { sourceArtifactSha256: string })
      .sourceArtifactSha256;
    expect(recorded).toBe(sha(slice));
    expect(recorded).not.toBe(sha(full));
  });

  it('an attribute flip re-reviews the file — including with NO worktree change', () => {
    // What a round READS is the rendering. `binary` turns a file's section
    // into "Binary files … differ", so a round can end clean having read no
    // content of it; drop the attribute and the same bytes are text nobody
    // has reviewed. Mode and blob cannot see that.
    //
    // The rendering attributes ride each file's IDENTITY now, asked of `git
    // check-attr` rather than re-derived from the attribute sources — so a
    // flip moves that one file and the round stays incremental, instead of
    // refusing the whole anchor. The second half is why it cannot be derived
    // by hand: `.git/info/attributes` is not in the worktree, so nothing
    // about the tree changes at all.
    //
    // 日本語
    // ラウンドが「読む」のは描画結果（rendering）である。`binary` 属性はファイルのセクションを
    // 「Binary files … differ」に変えるので、ラウンドはその中身を一切読まずにクリーンに
    // 終われてしまう。属性を外すと、同じバイト列が誰もレビューしていないテキストになる。
    // モードと blob ではそれが見えない。
    //
    // 描画に関わる属性は今は各ファイルの識別子（IDENTITY）に含まれ、属性の定義元から再導出
    // するのではなく `git check-attr` に問い合わせる — そのため属性が切り替わると、その
    // 1 ファイルだけが動き、アンカー全体を拒否するのではなくラウンドはインクリメンタルの
    // ままになる。後半のケースが、手で導出できない理由を示す: `.git/info/attributes` は
    // 作業ツリーに無いので、ツリーについては何ひとつ変わらない。
    // 【補足】ファイルの識別子の形は `<mode>:<blob>:<属性>`（後述の古い形式は `<mode>:<blob>`）。
    seedDirtyTree();
    write('.gitattributes', `${CHANGED} binary\n`);
    const cachePath = promoteCandidate(capture(), 'model-a');

    // (a) a tracked attributes file changes.
    // (a) 追跡されている属性ファイル（.gitattributes）が変わる。
    write('.gitattributes', '\n');
    const viaWorktree = capture({ cache: cachePath, model: 'model-a' });
    expect(viaWorktree.incremental).toBeDefined();
    expect(viaWorktree.incremental!.scope!.deltaFiles).toContain(CHANGED);

    // (b) the same KIND of flip through `.git/info/attributes`, which is not
    // in the worktree at all — no file identity derived from the tree could
    // ever cover it, and nothing about the tree moves. This is why the
    // attributes are asked of git rather than read from the sources.
    // 日本語
    // (b) 同じ種類の切り替えを、作業ツリーにまったく無い `.git/info/attributes` 経由で行う —
    // ツリーから導出したファイル識別子ではこれを決して捉えられず、ツリーについては何も
    // 動かない。これこそ、属性を定義元から読むのではなく git に問い合わせる理由である。
    write('.gitattributes', '\n');
    const cache2 = promoteCandidate(capture(), 'model-a');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(
      join(repo, '.git', 'info', 'attributes'),
      `${CHANGED} binary\n`,
    );
    const viaInfo = capture({ cache: cache2, model: 'model-a' });
    expect(viaInfo.incremental).toBeDefined();
    expect(viaInfo.incremental!.scope!.deltaFiles).toContain(CHANGED);
  });

  it('a cache from before the rendering attributes re-reviews everything', () => {
    // Identities written by an older CLI carry no attribute component, so
    // every one of them compares unequal and every file re-enters scope. The
    // round still runs — it is a wider scope, not a refusal — and nothing is
    // skipped on a comparison that could not be made.
    // 日本語
    // 古い CLI が書いた識別子には属性の要素が無いので、どれも比較で不一致となり、全ファイルが
    // 再びスコープに入る。ラウンドは実行される — 拒否ではなく範囲が広がるだけ — そして
    // 比較できなかったものについて何かをスキップすることはない。
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      files: Record<string, string>;
      headSha: string | null;
      stateId: string;
    };
    // Strip the attribute half back to the old `<mode>:<blob>` shape.
    // 属性の部分を取り除き、古い `<mode>:<blob>` の形に戻す。
    for (const [path, id] of Object.entries(cache.files)) {
      const parts = id.split(':');
      cache.files[path] = parts.slice(0, 2).join(':');
    }
    // …and re-stamp `stateId`, or the integrity gate refuses first and this
    // test would pass for the wrong reason.
    // 日本語
    // …そして `stateId` を付け直す。そうしないと整合性ゲートが先に拒否し、このテストは
    // 間違った理由で合格してしまう。
    // 【補足】stateIdOf()（./lib/local-anchor.ts）は headSha と files から state id を計算する。
    cache.stateId = stateIdOf(cache.headSha, cache.files);
    writeFileSync(cachePath, JSON.stringify(cache));
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental!.scope!.deltaFiles.sort()).toEqual(
      [BYSTANDER, CALLER, CHANGED].sort(),
    );
  });

  it('a pending DELETION lets the loop converge instead of re-arming for ever', () => {
    // `UNHASHABLE` never equals itself, deliberately — state that could not
    // be captured is re-reviewed rather than certified. But the "nothing
    // changed, stop" decision used to key on that same list, which made the
    // stop unreachable for any change set holding a deletion: round N+1
    // re-hashed the section to UNHASHABLE, announced "1 changed file(s)" over
    // a byte-identical diff, and re-armed itself for N+2 until HEAD moved.
    // 日本語
    // `UNHASHABLE`（ハッシュ不能を表す番兵値）は意図的に自分自身とも等しくならない —
    // キャプチャできなかった状態は、認証するのではなく再レビューするためだ。しかし
    // 「何も変わっていないので停止」の判定がかつてその同じリストを基準にしていたため、
    // 削除を含む変更集合では停止に到達できなかった: ラウンド N+1 はそのセクションを
    // UNHASHABLE として再ハッシュし、バイト単位で同一の diff について「1 changed file(s)」と
    // 告知し、HEAD が動くまで N+2 に向けて自分を再起動し続けた。
    // 【補足】削除されたファイルはディスク上に無いのでハッシュできない（UNHASHABLE）。
    seedDirtyTree();
    rmSync(join(repo, CHANGED));
    const cachePath = promoteCandidate(capture(), 'model-a');

    // Nothing moves between the rounds.
    // ラウンド間では何も動かさない。
    stderrLines.length = 0;
    const plan = capture({ cache: cachePath, model: 'model-a' });
    // The round says what is true, and the two halves match: no CONTENT
    // moved, and the unhashable path is still in scope. The bare
    // "nothing to re-review" sentence must NOT appear — SKILL.md stops the
    // orchestrator on exactly that string, so printing it beside a plan that
    // carries chunks stops the round over live scope.
    // 日本語
    // ラウンドは事実を述べ、その 2 つの側面は一致する: 内容（CONTENT）は動いておらず、
    // ハッシュ不能なパスは依然としてスコープ内にある。素の「nothing to re-review」という文は
    // 出てはならない — SKILL.md はまさにその文字列でオーケストレーターを止めるので、
    // チャンクを持つプランの横にそれを表示すると、生きたスコープがあるのにラウンドが止まる。
    expect(stderrLines.join('\n')).toContain('No content changes since');
    expect(stderrLines.join('\n')).toContain('could not be hashed');
    expect(stderrLines.join('\n')).toContain('Their sections are in scope');
    expect(stderrLines.join('\n')).not.toContain('nothing to re-review');
    expect(stderrLines.join('\n')).not.toContain('changed file(s)');
    expect((plan.chunks as unknown[]).length).toBeGreaterThan(0);
    // The deletion is still not CERTIFIED — the scope keeps the wider list on
    // purpose, so an unreadable path is re-reviewed rather than skipped. Both
    // facts are true at once, and separating them is the fix: the stop reads
    // what MOVED, the scope reads what could not be ruled out.
    // 日本語
    // 削除は依然として認証（CERTIFIED）されていない — スコープは意図的に広いほうのリストを
    // 保つので、読めないパスはスキップされず再レビューされる。両方の事実が同時に成り立ち、
    // それらを分けることが修正の中身である: 停止判定は「動いたもの」を読み、スコープは
    // 「除外しきれなかったもの」を読む。
    expect(plan.incremental!.scope!.deltaFiles).toContain(CHANGED);

    // With something genuinely new beside it, the round runs and the count a
    // human reads names the unreadable path apart from the real change.
    // 日本語
    // 本当に新しいものが横にあれば、ラウンドは実行され、人間が読む件数表示は、読めない
    // パスを実際の変更とは別に名指しする（'unreadable path(s)'）。
    write('src/other.ts', 'export const o = 1;\n');
    stderrLines.length = 0;
    const next = capture({ cache: cachePath, model: 'model-a' });
    expect(next.incremental!.scope!.deltaFiles).toContain('src/other.ts');
    expect(stderrLines.join('\n')).toContain('unreadable path(s)');
  });

  it('a config-side diff driver moves the identity, like the attribute does', () => {
    // `check-attr` answers attribute VALUES, and `diff=<driver>` is only a
    // NAME: the behaviour lives in git config. `diff.<driver>.binary` flips a
    // section between readable hunks and "Binary files … differ" while the
    // attribute value, the mode and the blob all stand still — so the
    // identity compared equal and the newly-readable section was sliced out,
    // the loop certifying content the previous round had only seen as a
    // marker.
    // 日本語
    // `check-attr` が答えるのは属性の「値」で、`diff=<driver>` は「名前」にすぎない: 振る舞いは
    // git config 側にある。`diff.<driver>.binary` は、属性値・モード・blob がすべて静止した
    // まま、セクションを読める hunk と「Binary files … differ」の間で切り替える — そのため
    // 識別子は等しいと比較され、新たに読めるようになったセクションは切り落とされ、ループは
    // 前のラウンドがマーカーとしてしか見ていなかった内容を認証してしまっていた。
    seedDirtyTree();
    write('.gitattributes', `${CHANGED} diff=mydrv\n`);
    git('config', 'diff.mydrv.binary', 'true');
    const cachePath = promoteCandidate(capture(), 'model-a');

    // Only the CONFIG changes: no file in the tree moves, and `check-attr`'s
    // answer is identical before and after.
    // 日本語
    // 変わるのは設定（CONFIG）だけ: ツリーのファイルは何も動かず、`check-attr` の答えも
    // 前後で同一である。
    git('config', 'diff.mydrv.binary', 'false');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental!.scope!.deltaFiles).toContain(CHANGED);
  });

  // 【補足】以下 4 つはゲートの基本: 同一状態なら差分 0・チャンク 0。モデルが異なる、HEAD が
  // 動いた、キャッシュが壊れている／モデル識別情報が無い場合は、インクリメンタルを使わず
  // フルキャプチャに格下げする（スキップはしない）。
  it('an identical state under the same model and HEAD yields 0 chunks and says so', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental!.scope!.deltaFiles).toEqual([]);
    expect(plan.chunks).toEqual([]);
  });

  it('a different model degrades to the full capture', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    write(CHANGED, 'export const v = 2;\n');
    const plan = capture({ cache: cachePath, model: 'model-b' });
    expect(plan.incremental).toBeUndefined();
    expect(plan.files.map((f) => f.path).sort()).toEqual([
      BYSTANDER,
      CALLER,
      CHANGED,
    ]);
  });

  it('a moved HEAD degrades to the full capture', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'user committed the changes');
    write(CHANGED, 'export const v = 2;\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental).toBeUndefined();
  });

  it('a malformed cache and a missing --model both degrade to the full capture', () => {
    seedDirtyTree();
    const cachePath = join(repo, '.qwen/review-cache/local.json');
    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    writeFileSync(cachePath, 'not json');
    expect(
      capture({ cache: cachePath, model: 'm' }).incremental,
    ).toBeUndefined();

    const good = promoteCandidate(capture(), 'model-a');
    expect(capture({ cache: good }).incremental).toBeUndefined();
  });

  it('the block the REAL brief renderer reads — not merely the shape', () => {
    // The finding this pins: the local flow wrote the block flat while both
    // consumers (`incrementalScopeOf` here, `incrementalInteractionPaths` in
    // the roster) key on `incremental.scope`. Every shape assertion above
    // stayed green, the diff WAS sliced, and the round looked incremental
    // everywhere — while no chunk brief carried the frame, so each widened
    // file was re-reviewed from scratch. Only driving the real renderer sees
    // it, so this test does.
    // 日本語
    // このテストが固定する指摘: ローカルのフローはブロックを平坦（flat）に書いていたが、
    // 2 つの利用側（ここの `incrementalScopeOf` と、ロスターの `incrementalInteractionPaths`）は
    // どちらも `incremental.scope` をキーにしていた。上の形のアサーションはすべて緑のままで、
    // diff は実際にスライスされ、ラウンドはどこから見てもインクリメンタルに見えた — それなのに
    // どのチャンクのブリーフ（エージェントへの指示文）もその枠組みを運ばず、範囲を広げた
    // ファイルは毎回ゼロから再レビューされていた。本物のレンダラーを動かさないとそれは
    // 見えないので、このテストはそうする。
    // 【補足】buildChunkAgentPrompt()（./agent-prompt.ts）はチャンクごとのレビュー
    // エージェント用プロンプトを生成する関数。'INCREMENTAL' の枠と CALLER の名前が入ることを確認。
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    write(CHANGED, 'export const v = 2;\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental!.scope!.deltaFiles).toEqual([CHANGED]);

    const briefs = (plan.chunks as Array<{ id: number }>).map((c) =>
      buildChunkAgentPrompt(plan as never, c.id),
    );
    expect(briefs.length).toBeGreaterThan(0);
    expect(briefs.some((b) => b.includes('INCREMENTAL'))).toBe(true);
    // …and the seam itself: the importer's brief must name what it imports
    // that changed, or the agent has no reason to look at the interaction
    // rather than re-read the file.
    // 日本語
    // …そして継ぎ目そのもの: import する側のブリーフは、import しているもののうち何が変わったかを
    // 名指ししなければならない。さもないとエージェントには、ファイルを読み直すのではなく
    // 相互作用を見る理由が無い。
    expect(briefs.some((b) => b.includes(CALLER))).toBe(true);
  });

  // 【補足】前ラウンド以降に新規作成された未追跡ファイルは、差分（delta）として扱われること。
  it('a brand-new untracked file since the last round is delta, not skipped', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    write('src/new-untracked.ts', 'export const n = 1;\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental!.scope!.deltaFiles).toEqual([
      'src/new-untracked.ts',
    ]);
    const diff = readFileSync(join(repo, plan.diffPath), 'utf8');
    expect(diff).toContain('new-untracked');
    expect(diff).not.toContain('bystander');
  });
});

describe('capture-local — round-2 regressions from the stop work', () => {
  it('does not call a tracked, unmodified FILE review a clean-tree stop', () => {
    // An empty diff is not a decided round for a file target: SKILL.md's
    // no-diff branch owes it a whole-file review. Marked decided, the round
    // turned from "Review did not complete" — which it was before the stop
    // existed — into a PASSING gate over a file nobody read.
    // 日本語
    // ファイル指定のレビューでは、空の diff は「決着済みのラウンド」ではない: SKILL.md の
    // 差分なし分岐は、そのファイル全体のレビューを行う義務を負う。決着済みと印を付けると、
    // ラウンドは（停止機能ができる前の）「Review did not complete」から、誰も読んでいない
    // ファイルに対する「合格ゲート」に変わってしまっていた。
    // 【補足】capture({ file }) は `/review <ファイルパス>` 相当（--file オプション）。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');

    const plan = capture({ file: CHANGED });
    expect(plan.chunks.length).toBe(0);
    expect(plan['nothingToReview']).toBeUndefined();
  });

  it('does not tell a FILE review of an unchanged file that the tree is clean', () => {
    // The field gate excludes file reviews; the prose channel beside it did
    // not, so stderr still said "the working tree is clean … do not run the
    // review agents" over a capture that was pathspec-scoped — 0 chunks says
    // nothing about the tree (the bystanders here are dirty), and an
    // orchestrator that stops on prose left the user-named file unread. The
    // no-diff branch owes this shape a whole-file review.
    // 日本語
    // フィールド（nothingToReview）のゲートはファイルレビューを除外していたが、その横の
    // 文章チャンネルは除外しておらず、パス指定で範囲を絞ったキャプチャなのに標準エラーは
    // 「the working tree is clean … do not run the review agents」と言っていた — 0 チャンクは
    // ツリーについて何も語らず（ここでは無関係ファイルは汚れている）、文章で止まる
    // オーケストレーターは、ユーザーが名指ししたファイルを読まずに終わった。差分なし分岐は
    // この形に対してファイル全体のレビューを行う義務を負う。
    seedDirtyTree();
    git('add', CHANGED);
    git('commit', '-q', '--no-verify', '-m', 'commit only the reviewed file');

    stderrLines.length = 0;
    const plan = capture({ file: CHANGED });
    expect(plan['nothingToReview']).toBeUndefined();
    const err = stderrLines.join('\n');
    expect(err).not.toContain('the working tree is clean');
    expect(err).toContain('whole-file review');
  });

  it('stamps the stop sidecar with the run that asked for it', () => {
    // The sidecar decides `completed`, while its NAME is the flattened
    // target token — which is not injective, so a concurrent review whose
    // path flattens alike writes the same file and would decide the other
    // run's completion. The epoch fence separates EARLIER runs, not
    // concurrent ones; only a nonce does.
    // 日本語
    // サイドカー（stop.json）は `completed`（完了扱い）を決めるが、その名前は平坦化した
    // target トークンである — これは単射ではないので、パスが同じ形に平坦化される並行
    // レビューが同じファイルを書き、相手の実行の完了を決めてしまいうる。エポックによる
    // 柵（fence）が区別するのは「以前の」実行であって並行実行ではない。それができるのは
    // ノンス（nonce: 1 回限りの値。ここでは QWEN_REVIEW_RUN_ID）だけである。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');
    const prev = process.env['QWEN_REVIEW_RUN_ID'];
    process.env['QWEN_REVIEW_RUN_ID'] = 'run-abc';
    try {
      capture();
    } finally {
      if (prev === undefined) delete process.env['QWEN_REVIEW_RUN_ID'];
      else process.env['QWEN_REVIEW_RUN_ID'] = prev;
    }
    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['runId']).toBe('run-abc');
  });

  it('stamps the fence’s binding fields — null hash when no cache was seen', () => {
    // A first clean-tree stop saw no cache: null is the stampable value,
    // and the compose fence fails closed on a cache file appearing since.
    // 日本語
    // 最初の clean-tree 停止はキャッシュを見ていない: null が刻印すべき値であり、compose の柵は、
    // それ以降にキャッシュファイルが現れたらフェイルクローズする。
    // 【補足】findingsHash は停止判定時に読んだキャッシュ（台帳）の SHA-256。compose 処理が
    // 再計算して一致を確かめる。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');
    const plan = capture();
    expect(plan['nothingToReview']).toEqual({ reason: 'clean-tree' });
    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['cachePath']).toBe(plan['cachePath']);
    expect(sidecar['findingsHash']).toBeNull();
  });

  it('stamps the cache a cached stop saw — the ledger’s content hash', () => {
    // The compose grant re-hashes the cache the plan names and refuses on
    // any departure, so a ledger edited between capture and compose fails
    // closed like a foreign stamp.
    // 日本語
    // compose の許可（grant）は、プランが名指しするキャッシュを再ハッシュし、少しでも違えば
    // 拒否する。よってキャプチャと compose の間に編集された台帳は、他人の刻印と同様に
    // フェイルクローズする。
    // 【補足】未解決 Critical を持つキャッシュで同じ状態をキャプチャすると
    // 'unchanged-since-last-round'（前ラウンドから変化なし）で停止する。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    recordOpenCritical(cachePath);
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second['nothingToReview']).toEqual({
      reason: 'unchanged-since-last-round',
    });
    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['cachePath']).toBe(second['cachePath']);
    expect(sidecar['findingsHash']).toBe(
      createHash('sha256').update(readFileSync(cachePath)).digest('hex'),
    );
  });

  it('binds the ledger the stop DECIDED from — a file-form --cache outside the canonical dir', () => {
    // The stop decision reads the `--cache`-resolved ledger; the stamp and
    // the plan's published `cachePath` must name that same file. Stamping
    // the canonical `.qwen/review-cache/…` path while the decision
    // consulted a caller-named file had the fence verify a baseline the
    // stop never saw — an ENOENT null hash over a nonexistent canonical
    // file, an empty grant baseline, and an exit 0 over the open Critical
    // the stop had just consumed.
    // 日本語
    // 停止判定は `--cache` で解決した台帳を読む。刻印とプランが公開する `cachePath` は、
    // その同じファイルを名指ししなければならない。判定は呼び出し側が指定したファイルを
    // 参照したのに、正規の `.qwen/review-cache/…` パスを刻印していたため、柵は停止判定が
    // 見ていない基準を検証していた — 存在しない正規ファイルに対する ENOENT の null
    // ハッシュ、空の許可基準、そして停止判定が直前に消費した未解決 Critical があるのに
    // 終了コード 0。
    seedDirtyTree();
    const canonical = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    // Outside the repo entirely, so the hand-named copy is not a new
    // untracked file that would itself defeat the unchanged stop.
    // 日本語
    // リポジトリの完全に外に置く。そうすれば手で名付けたコピーが新しい未追跡ファイルとなって、
    // それ自体が「変化なし」停止を妨げることはない。
    const outside = join(repo, '..', `hand-named-ledger-${Date.now()}.json`);
    writeFileSync(outside, readFileSync(canonical));
    rmSync(canonical);
    recordOpenCritical(outside);
    const second = capture({ cache: outside, model: 'model-a' });
    expect(second['nothingToReview']).toEqual({
      reason: 'unchanged-since-last-round',
    });
    // ONE resolved value for every consumer: plan, sidecar, and hash.
    // すべての利用側（プラン、サイドカー、ハッシュ）に対して、解決済みの値は 1 つだけ。
    expect(second['cachePath']).toBe(outside);
    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['cachePath']).toBe(outside);
    expect(sidecar['findingsHash']).toBe(
      createHash('sha256').update(readFileSync(outside)).digest('hex'),
    );
  });

  it('hashes the DECISION-time ledger bytes, not a second read at stamp time', async () => {
    // A ledger edit landing in the decision→stamp window (a concurrent
    // round's Step-8 rewrite of the shared file) must not be baked into
    // the stamp: the stamp and the decision are projections of ONE read.
    // The spy makes every cache read AFTER the first return bytes with the
    // blocker dropped — with the fix the stamp still hashes the
    // decision-time bytes; without it the stamp followed the second read.
    // 日本語
    // 判定→刻印の時間窓に入った台帳の編集（並行ラウンドの Step 8 による共有ファイルの
    // 書き直し）が、刻印に焼き込まれてはならない: 刻印と判定は「1 回の読み取り」の 2 つの
    // 投影である。スパイは、最初の読み取り以降のキャッシュ読み取りすべてに、ブロッカー
    // （Critical 指摘）を取り除いたバイト列を返させる — 修正があれば刻印は判定時のバイト列を
    // ハッシュし続け、修正が無ければ刻印は 2 回目の読み取りに従ってしまっていた。
    // 【補足】vi.importActual で本物の readFileSync を取得し、スパイの中から呼ぶ。
    const { readFileSync: realRead } =
      await vi.importActual<typeof import('node:fs')>('node:fs');
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    recordOpenCritical(cachePath);
    const original = realRead(cachePath) as Buffer;
    const expected = createHash('sha256').update(original).digest('hex');
    const mutatedCache = JSON.parse(original.toString('utf8')) as Record<
      string,
      unknown
    >;
    mutatedCache['findings'] = [];
    const mutated = Buffer.from(JSON.stringify(mutatedCache));
    let cacheReads = 0;
    vi.mocked(readFileSync).mockImplementation(((
      path: unknown,
      opts: unknown,
    ) => {
      if (path === cachePath) {
        cacheReads++;
        if (cacheReads > 1) {
          return typeof opts === 'string' ? mutated.toString('utf8') : mutated;
        }
      }
      return realRead(
        path as Parameters<typeof realRead>[0],
        opts as Parameters<typeof realRead>[1],
      );
    }) as typeof readFileSync);
    try {
      const second = capture({ cache: cachePath, model: 'model-a' });
      expect(second['nothingToReview']).toEqual({
        reason: 'unchanged-since-last-round',
      });
    } finally {
      vi.mocked(readFileSync).mockRestore();
    }
    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['findingsHash']).toBe(expected);
  });

  it('stamps the scope-emptied split into the sidecar beside the hash', () => {
    // The `superseded` deduction reads membership off `supersededPaths`,
    // and the plan copy is model-editable after this write — only the
    // capture-stamped copy certifies the split, and the compose fence
    // refuses a plan whose split departs from it.
    // 日本語
    // `superseded`（置き換え済み）の推論は `supersededPaths` から所属を読み取るが、プラン側の
    // コピーはこの書き込みの後にモデルが編集できてしまう — 分割を認証するのはキャプチャが
    // 刻印したコピーだけであり、compose の柵は、それと分割が食い違うプランを拒否する。
    // 【補足】`git checkout -- .` で変更を全部捨てると、キャッシュにあったパスが消えて
    // スライスが空になる 'scope-emptied' 停止になる。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    recordOpenCritical(cachePath);
    git('checkout', '--', '.');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan['nothingToReview']).toEqual({ reason: 'scope-emptied' });
    const scope = (
      plan['incremental'] as { scope: { supersededPaths?: string[] } }
    ).scope;
    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['supersededPaths']).toEqual(scope.supersededPaths);
    expect((sidecar['supersededPaths'] as string[]).length).toBeGreaterThan(0);
  });

  it('unlinks a stale stop sidecar when a later capture proves the tree moved', () => {
    // An earlier round's sidecar at this stable name stays fence-valid
    // (same reason, same cache, same hash) after the tree moves on — a
    // hand-written stop plan could ride it. A capture that decides NO stop
    // removes it: absent is the truthful state.
    // 日本語
    // 以前のラウンドがこの固定名に書いたサイドカーは、ツリーが先に進んだ後も柵の検査を
    // 通ってしまう（理由・キャッシュ・ハッシュがすべて同じ）— 手書きの停止プランがそれに
    // 便乗できる。停止しないと判断したキャプチャはそれを削除する: 無いことが真実の状態である。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');
    const stopped = capture();
    expect(stopped['nothingToReview']).toEqual({ reason: 'clean-tree' });
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(true);
    // The tree moves; the next capture decides a real round.
    // ツリーが動く。次のキャプチャは実際のラウンドを行うと判断する。
    writeFileSync(join(repo, CHANGED), 'export const moved = 1;\n');
    const moved = capture();
    expect(moved['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
  });
});
describe('capture-local — promotion through the REAL cache-commit', () => {
  it("keeps a file review's anchor across the promotion", () => {
    // The unit tests either side of this seam both passed while the seam
    // itself was broken: `cache-commit`'s allowlist dropped `source`, and
    // this suite's own `promoteCandidate` helper spreads the whole candidate
    // instead of running the command — so the field survived in every test
    // and in no real round. Drive the actual command.
    // 日本語
    // この継ぎ目の両側の単体テストは、継ぎ目そのものが壊れていた間もどちらも合格していた:
    // `cache-commit` の許可リストは `source` を落とし、このスイート自身の `promoteCandidate`
    // ヘルパーはコマンドを実行せず候補全体をスプレッドする — そのため項目はすべてのテストで
    // 生き残り、実際のラウンドでは一度も生き残らなかった。本物のコマンドを動かす。
    // 【補足】ファイルレビューのラウンド 1 → 本物の cache-commit で昇格 → 修正 → ラウンド 2 が
    // そのファイルだけを差分としてインクリメンタルになることを確認する。
    seedDirtyTree();
    write('src/foo.ts', 'export const real = 1;\n');

    const first = capture({ file: 'src/foo.ts', model: 'model-a' });
    const ledgerPath = join(repo, '.qwen/tmp/ledger.json');
    writeFileSync(
      ledgerPath,
      JSON.stringify({ round: 1, verdict: 'Comment', findings: [] }),
    );
    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    // `--state-id` exactly as Step 8 passes it: off the plan, not off the
    // candidate file — the point of the flag is that the command re-reads
    // that file and a concurrent round may have replaced it since.
    // 日本語
    // `--state-id` は Step 8 が渡すのとまったく同じく、候補ファイルからではなくプランから
    // 取る — このフラグの要点は、コマンドがそのファイルを読み直し、その間に並行ラウンドが
    // 置き換えたかもしれない、という点にあるからだ。
    (cacheCommitCommand.handler as (argv: unknown) => void)({
      candidate: first.cacheCandidatePath,
      ledger: ledgerPath,
      out: first['cachePath'],
      stateId: first['cacheCandidateStateId'],
    });

    write('src/foo.ts', 'export const real = 2;\n');
    const second = capture({
      file: 'src/foo.ts',
      cache: join(repo, '.qwen/review-cache'),
      model: 'model-a',
    });
    expect(second.incremental?.scope?.deltaFiles).toEqual(['src/foo.ts']);
  });

  it('bootstraps on a checkout with no .qwen/review-cache yet (R26-2)', () => {
    // Step 1 passes the DIRECTORY on every high round, including the first
    // one on a fresh clone, where it does not exist. The plan published it
    // unchanged as `cachePath`, `cache-commit --out <that directory>` was
    // refused as a cross-target promotion, and nothing ever created it — so
    // no round on that checkout ever persisted an anchor or a ledger.
    // 日本語
    // Step 1 は high ラウンドのたびにディレクトリ（DIRECTORY）を渡す。新しく clone した
    // 直後の最初のラウンドも同じで、その時点ではディレクトリは存在しない。プランはそれを
    // そのまま `cachePath` として公開し、`cache-commit --out <そのディレクトリ>` は
    // target をまたぐ昇格として拒否され、誰もディレクトリを作らなかった — そのため、その
    // チェックアウトではどのラウンドもアンカーも台帳も永続化できなかった。
    // 【補足】ローカル全体（file=undefined）とファイル指定の両方でループして確認する。
    seedDirtyTree();
    write('src/foo.ts', 'export const real = 1;\n');
    const cacheDir = join(repo, '.qwen/review-cache');
    for (const file of [undefined, 'src/foo.ts']) {
      rmSync(cacheDir, { recursive: true, force: true });
      const first = capture({ file, cache: cacheDir, model: 'model-a' });
      expect(first['cachePath']).toMatch(/\.json$/);
      const ledgerPath = join(repo, '.qwen/tmp/ledger.json');
      writeFileSync(
        ledgerPath,
        JSON.stringify({ round: 1, verdict: 'Comment', findings: [] }),
      );
      (cacheCommitCommand.handler as (argv: unknown) => void)({
        candidate: first.cacheCandidatePath,
        ledger: ledgerPath,
        out: first['cachePath'],
        stateId: first['cacheCandidateStateId'],
      });
      stderrLines.length = 0;
      const second = capture({ file, cache: cacheDir, model: 'model-a' });
      // Nothing moved since the promotion: the anchor holds and scopes the
      // round to an empty delta instead of full-reviewing.
      // 日本語
      // 昇格以降は何も動いていない: アンカーは有効なままで、フルレビューではなく空の差分に
      // ラウンドを絞り込む。
      expect(stderrLines.join('\n')).not.toContain(
        'Incremental anchor not used',
      );
      expect(second.incremental?.scope?.deltaFiles).toEqual([]);
    }
    // A ledger-only cache (a round with no identity) is named as such, not
    // as "missing or unreadable" — the skill relays that line to the user.
    // 日本語
    // 台帳のみのキャッシュ（識別情報の無いラウンド）は「無い、または読めない」ではなく、
    // そのものとして名指しされる — スキルはその行をユーザーに伝えるからだ。
    writeFileSync(
      join(cacheDir, 'local.json'),
      JSON.stringify({ v: 1, target: 'local', round: 1, findings: [] }),
    );
    stderrLines.length = 0;
    capture({ cache: cacheDir, model: 'model-a' });
    expect(stderrLines.join('\n')).toContain(
      'the cache holds the findings ledger only',
    );
    // A caller-named cache FILE that does not exist yet stays that file —
    // only a non-`.json` name is read as the directory.
    // 日本語
    // 呼び出し側が指定した、まだ存在しないキャッシュファイル（FILE）は、そのファイルのまま
    // 扱われる — ディレクトリとして読まれるのは `.json` 以外の名前だけである。
    const named = join(repo, 'caches', 'local.json');
    expect(capture({ cache: named, model: 'model-a' })['cachePath']).toBe(
      named,
    );
  });
});

describe('capture-local — a narrower round cannot certify a wider one', () => {
  it('refuses the anchor when this round excludes untracked files', () => {
    // With `--no-untracked` the untracked block never runs and records no
    // `skipped` entries, so the skipped-content gate sees zero — while a
    // cached untracked path reads as VANISHED rather than out of scope. The
    // slice keeps nothing and the round stops decided over bytes it never
    // captured; the stop does not advance the cache, so every later narrow
    // round repeats it.
    // 日本語
    // `--no-untracked` では未追跡ファイルの処理ブロックがまったく走らず、`skipped` の
    // エントリも記録されないので、スキップ内容のゲートはゼロと見る — 一方で、キャッシュに
    // ある未追跡パスは「スコープ外」ではなく「消えた（VANISHED）」と読まれる。スライスは
    // 何も残さず、ラウンドは一度もキャプチャしていないバイト列について決着済みとして
    // 停止する。停止はキャッシュを進めないので、以後の狭いラウンドはすべてそれを繰り返す。
    // 【補足】期待値: アンカーを拒否し（incremental なし）、停止もせず、理由を表示する。
    seedDirtyTree();
    write('src/untracked.ts', 'export const u = 1;\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );

    const narrow = capture({
      cache: cachePath,
      model: 'model-a',
      untracked: false,
    });
    expect(narrow.incremental).toBeUndefined();
    expect(narrow['nothingToReview']).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('excludes untracked files');
  });
});

describe('capture-local — round-5 sibling gaps', () => {
  it('does not stop a FILE review whose anchored change was discarded', () => {
    // `scope-emptied` lacked the exclusion both sibling stops carry, so the
    // same tree decided differently depending on whether a cache existed:
    // with one it completed as a decided round, without one it routed to the
    // whole-file review SKILL.md owes a file target.
    // 日本語
    // `scope-emptied` には、兄弟の 2 つの停止が持つ除外条件（ファイルレビューは除く）が
    // 欠けていたため、同じツリーでもキャッシュの有無で判定が変わった: キャッシュがあれば
    // 決着済みラウンドとして完了し、無ければ SKILL.md がファイル対象に対して負う
    // ファイル全体のレビューに回された。
    seedDirtyTree();
    write('src/foo.ts', 'export const real = 1;\n');
    const first = capture({ file: 'src/foo.ts', model: 'model-a' });
    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    writeFileSync(
      first['cachePath'] as string,
      readFileSync(first.cacheCandidatePath, 'utf8'),
    );
    // Discard the reviewed change entirely; HEAD does not move. The file was
    // untracked, so discarding it removes it — the anchored path vanishes and
    // the slice keeps nothing.
    // 日本語
    // レビューした変更を完全に捨てる。HEAD は動かさない。ファイルは未追跡だったので、
    // 捨てるとファイルごと消える — アンカーされたパスが消え、スライスには何も残らない。
    rmSync(join(repo, 'src/foo.ts'));

    const second = capture({
      file: 'src/foo.ts',
      cache: join(repo, '.qwen/review-cache'),
      model: 'model-a',
    });
    expect(second['nothingToReview']).toBeUndefined();
  });
});

describe('capture-local — the cache namespace discriminates the subject', () => {
  it('gives a file review its own key, so colliding targets keep separate ledgers', () => {
    // The anchor gate's `source` check is the second layer, not the first: it
    // can only refuse a cache the round already opened, which leaves the
    // LEDGER — read and written by the orchestrator, not the gate — sharing
    // one file. `safeTarget` is not injective, so `src/foo.ts` and
    // `src_foo.ts` flattened to one key and erased each other's findings.
    // 日本語
    // アンカーゲートの `source` チェックは第一ではなく第二の防衛線である: それが拒否できるのは
    // ラウンドがすでに開いたキャッシュだけで、台帳 — ゲートではなくオーケストレーターが
    // 読み書きする — は 1 つのファイルを共有したままになる。`safeTarget` は単射ではないので、
    // `src/foo.ts` と `src_foo.ts` は 1 つのキーに平坦化され、互いの指摘を消し合っていた。
    // 【補足】対策としてファイルレビューのキャッシュ名は `file-<token>-<digest>.json` になる。
    seedDirtyTree();
    write('src_foo.ts', 'export const collide = 1;\n');
    write('src/foo.ts', 'export const real = 1;\n');

    const a = capture({ file: 'src/foo.ts', model: 'model-a' });
    const b = capture({ file: 'src_foo.ts', model: 'model-a' });
    expect(a['target']).toBe(b['target']); // the token still collides… （トークンは依然として衝突する…）
    expect(a['cachePath']).not.toBe(b['cachePath']); // …the cache key does not （…がキャッシュのキーは衝突しない）
  });

  it('keeps a root file named `local` out of the whole-tree cache', () => {
    // The token space reserves nothing: `safeTarget('local') === 'local'`, so
    // a root file by that name produced the whole-tree key byte for byte and
    // the two rounds served each other their ledgers.
    // 日本語
    // トークン空間には予約語が無い: `safeTarget('local') === 'local'` なので、その名前の
    // ルート直下ファイルは、作業ツリー全体用のキーとバイト単位で同じキーを生み、2 つの
    // ラウンドが互いの台帳を提供し合っていた。
    seedDirtyTree();
    write('local', 'not the whole tree\n');

    const wholeTree = capture({ model: 'model-a' });
    const rootFile = capture({ file: 'local', model: 'model-a' });
    expect(rootFile['target']).toBe(wholeTree['target']);
    expect(rootFile['cachePath']).not.toBe(wholeTree['cachePath']);
  });
});

describe('capture-local — the decided stops are machine-readable', () => {
  it('marks the unchanged-since-last-round stop in the plan', () => {
    // `compose-review` runs only in Step 6, and this stop fires in Step 1, so
    // no composed verdict exists — and `qwen review run` polls for exactly
    // that, reporting "Review did not complete" over a round whose own output
    // was decided. The signal is a field the CLI wrote, not a sentence the
    // model chose off stderr.
    // 日本語
    // `compose-review` は Step 6 でしか走らず、この停止は Step 1 で発動するので、compose 済みの
    // 判定は存在しない — そして `qwen review run` はまさにそれをポーリングしており、自身の
    // 出力が決着済みだったラウンドについて「Review did not complete」と報告していた。
    // シグナルは、モデルが標準エラーから選んだ文ではなく、CLI が書いたフィールド
    // （nothingToReview）である。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second.chunks.length).toBe(0);
    expect(second['nothingToReview']).toEqual({
      reason: 'unchanged-since-last-round',
    });
  });

  it('does NOT mark a capture that SKIPPED files — it read nothing, twice over', () => {
    // The safety half. An empty diff beside a non-empty skip list is not a
    // clean tree: that round could not read what it skipped, owes a "Not
    // reviewed" section, and must never reach the parent as complete —
    // exactly the failure this command exists to end, arriving through the
    // front door.
    // 日本語
    // 安全側の半分。空の diff の横に空でないスキップ一覧があるのはクリーンなツリーではない:
    // そのラウンドはスキップしたものを読めず、「Not reviewed」セクションを書く義務を負い、
    // 決して完了として親に届いてはならない — このコマンドがなくすために存在する失敗が、
    // 正面玄関から入ってくることになる。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');
    // A symlink to a DIRECTORY is skipped, not reviewed.
    // ディレクトリへのシンボリックリンクはレビューされずスキップされる。
    mkdirSync(join(repo, 'somedir'), { recursive: true });
    symlinkSync(join(repo, 'somedir'), join(repo, 'dirlink'));

    const plan = capture();
    expect((plan['skippedFiles'] as unknown[]).length).toBeGreaterThan(0);
    expect(plan['nothingToReview']).toBeUndefined();
  });

  it('marks the scope-emptied round, which neither other stop reaches', () => {
    // The third decided shape. A cached path that VANISHED — the change
    // discarded with `git checkout --` — is a change by design, so the
    // unchanged-since stop cannot fire; and the clean-tree stop is gated on
    // `!incremental`. The slice keeps nothing, so the plan carried
    // `chunks: []` with an `incremental` block and no field at all: neither
    // SKILL stop fired, `agent-prompt --roster` threw on the first
    // diff-reading role, and the parent reported "Review did not complete".
    // 日本語
    // 3 つ目の決着済みの形。消えた（VANISHED）キャッシュ上のパス — `git checkout --` で捨てた
    // 変更 — は設計上「変更」なので、unchanged-since 停止は発動できない。そして clean-tree
    // 停止は `!incremental`（インクリメンタルでないこと）が条件になっている。スライスには何も
    // 残らないので、プランは `incremental` ブロック付きで `chunks: []` を持ち、停止
    // フィールドは一切無かった: SKILL のどちらの停止も発動せず、`agent-prompt --roster` は
    // diff を読む最初の役割で例外を投げ、親は「Review did not complete」と報告した。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    // Discard every reviewed change; HEAD does not move.
    // レビューした変更をすべて捨てる。HEAD は動かさない。
    git('checkout', '--', '.');

    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.chunks.length).toBe(0);
    expect(plan['incremental']).toBeDefined();
    expect(plan['nothingToReview']).toEqual({ reason: 'scope-emptied' });
    // R17-2: the split key rides the plan. A discarded change leaves the
    // file PRESENT with the cited bytes gone, so presence cannot route the
    // SUPERSEDED split — the capture names the paths itself.
    // 日本語
    // R17-2: 分割のキー（supersededPaths）はプランに載る。捨てられた変更は、引用された
    // バイト列が消えた状態でファイルを「存在する」まま残すので、存在の有無では
    // SUPERSEDED（置き換え済み）の分割を振り分けられない — キャプチャ自身がパスを名指しする。
    // 【補足】superseded に入ったパスを引用する前ラウンドの指摘は「置き換え済み」として扱われる。
    const scope = (
      plan['incremental'] as { scope: { supersededPaths?: string[] } }
    ).scope;
    expect(scope.supersededPaths).toEqual(
      expect.arrayContaining([CHANGED, CALLER, BYSTANDER]),
    );
  });

  it('names a DELETED untracked cached path in supersededPaths the same way', () => {
    // The other half of the removed set: an UNTRACKED file the cached round
    // reviewed, deleted since. (A deleted TRACKED file is different on
    // purpose: its deletion is a live diff against HEAD, so it stays in the
    // slice as a change — only content that leaves every diff lands here.)
    // Same field, same split — the finding citing it is superseded whether
    // the file left the tree or only the change did.
    // 日本語
    // 取り除かれた集合のもう半分: キャッシュ上のラウンドがレビューし、その後削除された
    // 未追跡（UNTRACKED）ファイル。（削除された追跡ファイルは意図的に別扱い: その削除は HEAD に
    // 対する生きた diff なので、変更としてスライスに残る — ここに来るのは、すべての diff から
    // 消える内容だけである。）同じフィールド、同じ分割 — ファイルがツリーから消えたか、
    // 変更だけが消えたかにかかわらず、それを引用する指摘は置き換え済みとなる。
    seedDirtyTree();
    write('src/untracked.ts', 'export const u = 1;\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    git('checkout', '--', '.');
    rmSync(join(repo, 'src/untracked.ts'));

    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan['nothingToReview']).toEqual({ reason: 'scope-emptied' });
    const scope = (
      plan['incremental'] as { scope: { supersededPaths?: string[] } }
    ).scope;
    expect(scope.supersededPaths).toEqual(
      expect.arrayContaining(['src/untracked.ts', CHANGED]),
    );
  });

  it('refuses the anchor when a cached path is UNMEASURABLE, not gone', () => {
    // R19-3: `vanishedStillOnDisk` folded every lstat failure into
    // "genuinely gone", so a cached path under an unmeasurable ancestor
    // read as a deletion and the round ended at a DECIDED stop over bytes
    // no round captured. ENOTDIR stages it as root: the cached untracked
    // file's parent directory is replaced by a regular FILE — the cached
    // path can no longer be proven absent, and unmeasurable is
    // uncertifiable: the anchor refuses at the cost of a full round.
    // 日本語
    // R19-3: `vanishedStillOnDisk` は lstat の失敗をすべて「本当に無い」にまとめていたので、
    // 測定できない祖先ディレクトリの下にあるキャッシュ上のパスは削除と読まれ、ラウンドは
    // どのラウンドもキャプチャしていないバイト列について決着済みの停止で終わった。ここでは
    // ENOTDIR を root 権限なしで再現する: キャッシュ上の未追跡ファイルの親ディレクトリを
    // 通常ファイル（FILE）に置き換える — キャッシュ上のパスはもう「無い」と証明できず、
    // 測定不能は認証不能である: アンカーは 1 ラウンド分のフルレビューを代償に拒否する。
    seedDirtyTree();
    write('sub/u.ts', 'export const u = 1;\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    rmSync(join(repo, 'sub'), { recursive: true, force: true });
    write('sub', '// a regular file where the directory was\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second['incremental']).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('still on disk');
  });

  it('reads core.fileMode as a bool — a legacy false spelling still folds', () => {
    // R20-1: `config --get` echoes the STORED spelling, so `off`/`no`/`0`
    // failed a `!== 'false'` test and the exec fold was silently disabled —
    // an executable file whose edit is discarded in place then refused as
    // "dropped out while still on disk", every round, for ever.
    // 日本語
    // R20-1: `config --get` は「保存されている綴り」をそのまま返すので、`off`/`no`/`0` は
    // `!== 'false'` の判定に失敗し、実行ビットの畳み込み（exec fold）が黙って無効になって
    // いた — その場で編集を捨てた実行可能ファイルは、毎ラウンド永遠に「dropped out while
    // still on disk」として拒否された。
    // 【補足】core.fileMode=false は「実行ビットの変化を無視する」git 設定。
    seedDirtyTree();
    git('config', 'core.fileMode', 'off');
    execFileSync('chmod', ['+x', join(repo, CHANGED)]);
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    // The designed discarded-change shape, HEAD unmoved: the edit goes
    // back, and the exec bit the cache recorded is re-applied — `git diff
    // HEAD` stays empty under this knob (`git checkout --` resets the mode,
    // so the chmod comes after), and the path drops out of the capture with
    // the worktree reading 100755 against HEAD's 100644.
    // 日本語
    // 設計どおりの「変更を捨てた」形で、HEAD は動かない: 編集は元に戻り、キャッシュが記録した
    // 実行ビットが再び付けられる — この設定のもとでは `git diff HEAD` は空のまま
    // （`git checkout --` はモードをリセットするので chmod はその後に行う）で、パスは
    // キャプチャから外れ、作業ツリーは HEAD の 100644 に対して 100755 と読まれる。
    git('checkout', '--', CHANGED);
    execFileSync('chmod', ['+x', join(repo, CHANGED)]);

    stderrLines.length = 0;
    capture({ cache: cachePath, model: 'model-a' });
    expect(stderrLines.join('\n')).not.toContain('still on disk');
  });

  it('re-reviews a materialized symlink under core.symlinks=false — disclosed', () => {
    // R20-5: with the knob off git materializes a tracked symlink as a
    // regular file, so the worktree side reads `100644:<oid>:<attrs>`
    // against HEAD's `120000:<oid>` and the designed discarded-change shape
    // cannot be certified. A mode fold does not close it (the spellings
    // also differ in carrying attributes at all), and equalizing the
    // attributes would drop the rendering dimension for that path — so the
    // bounded over-review is the accepted answer, pinned here so a later
    // change cannot turn it into a silent certification.
    // 日本語
    // R20-5: この設定がオフだと、git は追跡中のシンボリックリンクを通常ファイルとして実体化
    // する。そのため作業ツリー側は HEAD の `120000:<oid>` に対して `100644:<oid>:<attrs>` と
    // 読まれ、設計どおりの「変更を捨てた」形を認証できない。モードの畳み込みでは塞げず
    // （綴りは属性を持つかどうかという点でも異なる）、属性を揃えるとそのパスの描画という
    // 次元が失われる — よって範囲の限られた過剰レビューが受け入れた答えであり、後の変更で
    // それが黙った認証に変わらないよう、ここで固定する。
    seedDirtyTree();
    symlinkSync('changed.ts', join(repo, 'src/link.ts'));
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'add symlink');
    rmSync(join(repo, 'src/link.ts'));
    symlinkSync('caller.ts', join(repo, 'src/link.ts'));
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    git('config', 'core.symlinks', 'false');
    rmSync(join(repo, 'src/link.ts'));
    writeFileSync(join(repo, 'src/link.ts'), 'changed.ts');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    // Refused, out loud, and NEVER decided: over-review, not certification.
    // はっきりと拒否し、決して決着済みにはしない: 認証ではなく過剰レビューを選ぶ。
    expect(stderrLines.join('\n')).toContain('still on disk');
    expect(second['nothingToReview']).toBeUndefined();
  });

  it('certifies a restored SUBMODULE pointer instead of refusing it for ever', () => {
    // R20-3: a gitlink is unhashable on both sides by design (a directory in
    // the worktree, type `commit` in the tree), so the both-UNHASHABLE
    // refusal fired every round once round 1 had touched a submodule — the
    // permanent wedge. But git measures submodules itself and the pinned
    // flags keep them in the capture, so a gitlink's ABSENCE from the diff
    // is git's own answer that the pointer did not move.
    // 日本語
    // R20-3: gitlink（サブモジュールの参照）は設計上、両側ともハッシュ不能である（作業ツリーでは
    // ディレクトリ、ツリーでは `commit` 型）。そのため、ラウンド 1 がサブモジュールに触れると、
    // 両側 UNHASHABLE による拒否が毎ラウンド発動した — 永久に動けなくなる状態（wedge）。
    // しかし git はサブモジュールを自分で測定し、固定したフラグがそれをキャプチャに含めるので、
    // diff に gitlink が「現れないこと」が、ポインターが動いていないという git 自身の答えである。
    // 【補足】このテストは 4 段階: (1) ダーティなポインターが不変なら収束、(2) サブモジュール内の
    // 編集では停止しない、(3) サブモジュール内の可視性ビットでも停止しない、(4) ポインターを
    // 戻せば認証できるが、測定不能（.git 削除）なら拒否する。
    seedDirtyTree();
    const sub = realpathSync(mkdtempSync(join(tmpdir(), 'review-sub-')));
    execFileSync('git', ['init', '-q', '--template=', '.'], { cwd: sub });
    execFileSync('git', ['config', 'user.email', 'a@b'], { cwd: sub });
    execFileSync('git', ['config', 'user.name', 'a'], { cwd: sub });
    writeFileSync(join(sub, 'm.ts'), 'export const m = 0;\n');
    execFileSync('git', ['add', '-A'], { cwd: sub });
    execFileSync('git', ['commit', '-q', '--no-verify', '-m', 'm0'], {
      cwd: sub,
    });
    git(
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      sub,
      'mod',
    );
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'add submodule');
    // Round 1 reviews a MOVED pointer, so the gitlink is in the population.
    // ラウンド 1 は動いた（MOVED）ポインターをレビューするので、gitlink は対象集合に含まれる。
    writeFileSync(join(sub, 'm.ts'), 'export const m = 1;\n');
    execFileSync('git', ['commit', '-q', '--no-verify', '-am', 'm1'], {
      cwd: sub,
    });
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'pull', '-q'], {
      cwd: join(repo, 'mod'),
    });
    const first = capture({ model: 'model-a' });
    const cachePath = promoteCandidate(first, 'model-a');
    // R22-1 first: the DIRTY pointer, unchanged, CONVERGES — the gitlink
    // records `160000:<oid>` instead of UNHASHABLE (which never equals
    // itself and wedged the unchanged-since stop for the change set's
    // lifetime).
    // 日本語
    // まず R22-1: ダーティなポインターが不変なら収束（CONVERGES）する — gitlink は
    // UNHASHABLE（自分自身とも等しくならず、変更集合が存在する間ずっと unchanged-since 停止を
    // 動けなくしていた）の代わりに `160000:<oid>` を記録する。
    const rerun = capture({ cache: cachePath, model: 'model-a' });
    expect(rerun['nothingToReview']).toEqual({
      reason: 'unchanged-since-last-round',
    });
    // …but the oid alone must never certify INTERNAL edits: dirty the
    // submodule's content (pointer unmoved) and the identity flips to
    // UNHASHABLE — no decided stop may fire over bytes `git diff` renders
    // only as `-dirty`.
    // 日本語
    // …しかし oid だけで内部（INTERNAL）の編集を認証してはならない: サブモジュールの中身を
    // 汚す（ポインターは不変）と識別子は UNHASHABLE に切り替わる — `git diff` が `-dirty`
    // としか描画しないバイト列について、決着済みの停止を発動させてはならない。
    writeFileSync(join(repo, 'mod/m.ts'), 'export const m = 2;\n');
    const dirtyRun = capture({ cache: cachePath, model: 'model-a' });
    expect(dirtyRun['nothingToReview']).toBeUndefined();
    writeFileSync(join(repo, 'mod/m.ts'), 'export const m = 1;\n');
    // …and a visibility bit INSIDE the submodule must break cleanliness the
    // same way: `status --porcelain` honours it, so without the interior
    // oracle the identity held still over an edit no round can see (the
    // fix-induced half of R22-1).
    // 日本語
    // …そしてサブモジュールの「内側」の可視性ビットも、同じようにクリーンさを崩さなければ
    // ならない: `status --porcelain` はそのビットに従うので、内部のオラクルが無いと、どの
    // ラウンドにも見えない編集の上で識別子が静止したままになる（R22-1 のうち、修正によって
    // 生じた半分）。
    writeFileSync(join(repo, 'mod/m.ts'), 'export const m = 3;\n');
    execFileSync('git', ['update-index', '--assume-unchanged', 'm.ts'], {
      cwd: join(repo, 'mod'),
    });
    const hiddenRun = capture({ cache: cachePath, model: 'model-a' });
    expect(hiddenRun['nothingToReview']).toBeUndefined();
    execFileSync('git', ['update-index', '--no-assume-unchanged', 'm.ts'], {
      cwd: join(repo, 'mod'),
    });
    writeFileSync(join(repo, 'mod/m.ts'), 'export const m = 1;\n');
    // The user restores the pointer: `git diff HEAD` goes quiet for it.
    // ユーザーがポインターを元に戻す: `git diff HEAD` はそれについて何も出さなくなる。
    git('submodule', 'update', '--recursive');
    git('checkout', '--', '.');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(stderrLines.join('\n')).not.toContain('still on disk');
    expect(second['incremental']).toBeDefined();

    // …and the certification is a MEASUREMENT, not the diff's silence: with
    // the submodule's gitdir pointer gone its HEAD cannot be read, `git
    // diff` shows nothing either way, and an unmeasurable pointer must
    // refuse — the R20-3 follow-up's odb-removal shape.
    // 日本語
    // …そして認証は diff の沈黙ではなく「測定」である: サブモジュールの gitdir を指す
    // ポインター（mod/.git）が無くなるとその HEAD は読めず、`git diff` はどちらにしても
    // 何も出さない。測定不能なポインターは拒否しなければならない — R20-3 の追加対応で扱った、
    // オブジェクトデータベース（odb）除去の形である。
    rmSync(join(repo, 'mod/.git'), { recursive: true, force: true });
    stderrLines.length = 0;
    capture({ cache: cachePath, model: 'model-a' });
    expect(stderrLines.join('\n')).toContain('still on disk');
    rmSync(sub, { recursive: true, force: true });
  });

  it('writes no anchor when a cached path dropped out while on disk', () => {
    // R23: the candidate write gated on treeHeldStill and the visibility
    // bits, never on the dropped-out set — so a refused-anchor round wrote
    // a candidate silently OMITTING the dropped path, Step 8 promoted the
    // omission, and two rounds later a scope-emptied stop certified bytes
    // no round read. The same uncertainty that refuses the anchor withholds
    // the anchor. The ledger-only candidate is still published (#12657): the
    // condition persists for as long as the ignore rule does, and a round's
    // new Criticals must not miss the cache for all of it.
    // 日本語
    // R23: 候補の書き込みは treeHeldStill と可視性ビットだけを条件にしており、脱落した
    // （dropped-out）集合は見ていなかった — そのため、アンカーを拒否したラウンドが、脱落した
    // パスを黙って省いた候補を書き、Step 8 がその欠落を昇格させ、2 ラウンド後には
    // scope-emptied 停止が、どのラウンドも読んでいないバイト列を認証した。アンカーを拒否する
    // のと同じ不確実性が、アンカーの書き込みを差し控えさせる。台帳のみ候補はそれでも公開される
    // （#12657）: この状態は ignore ルールがある限り続き、その間ずっとラウンドの新しい
    // Critical がキャッシュに載らないのは困るからだ。
    seedDirtyTree();
    write('deploy.sh', 'echo v1\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    // Visibility narrows without any flag moving: ignore the file, edit it.
    // 日本語
    // フラグを何も動かさずに可視性が狭まる: ファイルを ignore（.git/info/exclude）してから編集する。
    write('.git/info/exclude', 'deploy.sh\n');
    write('deploy.sh', 'echo v2\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second['incremental']).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('still on disk');
    expect(isLedgerOnlyCandidate(second['cacheCandidatePath'])).toBe(true);
    expect(
      JSON.parse(readFileSync(second['cacheCandidatePath'], 'utf8'))[
        'ledgerOnly'
      ],
    ).toBe('1 cached path(s) dropped out of this capture while still on disk');
    expect(stderrLines.join('\n')).toContain(
      'an anchor would record their absence as reviewed state',
    );
  });

  it('keeps a no-chunk FILE review\u2019s ledger when a bit elsewhere makes it ledger-only (#12657)', () => {
    // An unmodified tracked file has no chunks on every round and is still
    // reviewed whole, with a verdict — while the visibility oracle is
    // repo-wide, so a bit on ANY other path makes the round ledger-only.
    // The 0-chunk rule for plain local rounds must not reach it.
    // 日本語
    // 変更されていない追跡ファイルは毎ラウンドチャンクを持たないが、それでもファイル全体が
    // 判定付きでレビューされる — 一方で可視性オラクルはリポジトリ全体が対象なので、他の
    // どのパスにビットがあってもラウンドは台帳のみになる。通常のローカルラウンド向けの
    // 「0 チャンクなら候補を公開しない」規則が、これに及んではならない。
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/a.ts', 'export const a = 0;\n');
    write('src/b.ts', 'export const b = 0;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    git('update-index', '--assume-unchanged', 'src/b.ts');
    const plan = capture({ file: 'src/a.ts', model: 'model-a' });
    expect(plan.chunks).toEqual([]);
    expect(plan.cacheCandidatePath).toBeTruthy();
    expect(plan.cacheCandidateStateId).toMatch(/^ledger-/);
    expect(isLedgerOnlyCandidate(plan.cacheCandidatePath)).toBe(true);
  });

  it('re-anchors after a dropped-out path, and reviews it once visible again (#12657)', () => {
    // The dropped-out branch fires once: its ledger-only promotion leaves no
    // cached set for the path to drop out of, so the next round reviews in
    // full and anchors WITHOUT the hidden path. That must not certify it:
    // when the path is visible again it is new to the cache and in scope.
    // 日本語
    // 脱落分岐が発動するのは 1 回だけ: その台帳のみ昇格は、パスが脱落する元となる
    // キャッシュ集合を残さないので、次のラウンドはフルでレビューし、隠れたパスを「含まずに」
    // アンカーする。それがそのパスを認証してはならない: パスが再び見えるようになったとき、
    // それはキャッシュにとって新規であり、スコープに入る。
    // 【補足】promote は本物の cache-commit ハンドラーで昇格するローカルヘルパー。
    seedDirtyTree();
    write('deploy.sh', 'echo v1\n');
    const promote = (plan: Plan): void => {
      const ledger = join(repo, '.qwen/tmp/ledger.json');
      writeFileSync(ledger, JSON.stringify({ round: 1, findings: [] }));
      (cacheCommitCommand.handler as (argv: unknown) => void)({
        candidate: plan.cacheCandidatePath,
        ledger,
        out: plan['cachePath'],
        stateId: plan.cacheCandidateStateId,
      });
    };
    const cacheDir = join(repo, '.qwen/review-cache');
    promote(capture({ cache: cacheDir, model: 'model-a' }));
    write('.git/info/exclude', 'deploy.sh\n');
    write('deploy.sh', 'echo v2\n');
    const hidden = capture({ cache: cacheDir, model: 'model-a' });
    expect(isLedgerOnlyCandidate(hidden.cacheCandidatePath)).toBe(true);
    promote(hidden);
    const reanchored = capture({ cache: cacheDir, model: 'model-a' });
    expect(reanchored.incremental).toBeUndefined();
    expect(isLedgerOnlyCandidate(reanchored.cacheCandidatePath)).toBe(false);
    promote(reanchored);
    write('.git/info/exclude', '');
    const visible = capture({ cache: cacheDir, model: 'model-a' });
    expect(visible['nothingToReview']).toBeUndefined();
    expect(readFileSync(join(repo, visible.diffPath), 'utf8')).toContain(
      'echo v2',
    );
  });

  it('keeps a DIRECTORY subject out of the anchor — it has no bytes', () => {
    // R20-2: `qwen review <dir>` is a supported entrance, and the subject
    // was injected into the hashed population unconditionally — recorded as
    // UNHASHABLE, which never equals itself, so `changedSince` reported the
    // directory every round and the unchanged-since stop was unreachable
    // for that target for ever. Its FILES carry the bytes; the directory
    // carries none.
    // 日本語
    // R20-2: `qwen review <dir>` はサポートされた入口であり、主題（subject）はハッシュ対象の
    // 集合に無条件で注入されていた — UNHASHABLE として記録され、それは自分自身とも等しく
    // ならないので、`changedSince` は毎ラウンドそのディレクトリを報告し、その target では
    // unchanged-since 停止に永遠に到達できなかった。バイト列を持つのは中のファイル（FILES）で
    // あり、ディレクトリは何も持たない。
    seedDirtyTree();
    const plan = capture({ file: 'src', model: 'model-a' });
    const cand = JSON.parse(readFileSync(plan.cacheCandidatePath, 'utf8')) as {
      files: Record<string, string>;
    };
    expect(Object.keys(cand.files)).not.toContain('src');
    expect(Object.keys(cand.files)).toContain(CHANGED);
    // …and the round after it converges: no UNHASHABLE entry keeps the
    // symmetric difference non-empty. The cache goes to the path the plan
    // published — a FILE review is namespaced, not `local.json`.
    // 日本語
    // …そしてその次のラウンドは収束する: 対称差を空でなくし続ける UNHASHABLE のエントリは
    // 無い。キャッシュはプランが公開したパスに置く — ファイルレビューは `local.json` ではなく
    // 専用の名前空間を持つ。
    const cachePath = plan['cachePath'] as string;
    mkdirSync(dirname(join(repo, cachePath)), { recursive: true });
    writeFileSync(
      join(repo, cachePath),
      JSON.stringify({ ...cand, lastModelId: 'model-a' }),
    );
    stderrLines.length = 0;
    const second = capture({
      file: 'src',
      cache: join(repo, cachePath),
      model: 'model-a',
    });
    // A FILE target never stops decided at unchanged-since (R23 gave it the
    // exclusion both sibling stops carry — SKILL owes the shape a
    // whole-file review, cache or no cache), so convergence shows as the
    // ABSENCE of the wedge instead: no phantom directory in the delta, no
    // could-not-be-hashed misdiagnosis, an admitted anchor.
    // 日本語
    // ファイル対象は unchanged-since で決着済み停止になることは決してない（R23 で、兄弟の
    // 2 つの停止が持つ除外条件が与えられた — キャッシュの有無にかかわらず、SKILL はこの形に
    // ファイル全体のレビューを負う）。よって収束は、行き詰まり（wedge）が「無いこと」として
    // 現れる: 差分に幻のディレクトリが無い、「ハッシュできなかった」という誤診断が無い、
    // アンカーが受け入れられている。
    expect(second['nothingToReview']).toBeUndefined();
    expect(second['incremental']).toBeDefined();
    const scope2 = (
      second['incremental'] as { scope: { deltaFiles: string[] } }
    ).scope;
    expect(scope2.deltaFiles).not.toContain('src');
    expect(stderrLines.join('\n')).not.toContain('could not be hashed');
  });

  it('publishes the stop at a name the PARENT can predict', () => {
    // `--out` is the orchestrator's to choose — it must be, because the
    // CLI-derived target token does not exist yet at Step 1 — so a parent
    // polling the plan by name found nothing for every file review and
    // reported "Review did not complete" over a decided round. The sidecar is
    // named from the same target the parent derives.
    // 日本語
    // `--out` はオーケストレーターが選ぶものだ — そうでなければならない。CLI が導出する
    // target トークンは Step 1 の時点ではまだ存在しないからだ — そのため、プランを名前で
    // ポーリングしていた親は、ファイルレビューのたびに何も見つけられず、決着済みのラウンドに
    // ついて「Review did not complete」と報告していた。サイドカーは、親が導出するのと
    // 同じ target から名付ける（`.qwen/tmp/qwen-review-<target>-stop.json`）。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');

    // Deliberately NOT the name a parent could guess.
    // 意図的に、親が推測できる名前ではない出力先にする。
    const out = join(repo, 'somewhere-else.json');
    (captureLocalCommand.handler as (argv: unknown) => void)({
      out,
      target: 'local',
      untracked: true,
    });

    const sidecar = JSON.parse(
      readFileSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(sidecar['reason']).toBe('clean-tree');
  });

  it('marks a genuinely clean tree', () => {
    // `seedDirtyTree` commits a base and then dirties it; committing that
    // work leaves the tree clean, which is the shape this stop is about.
    // 日本語
    // `seedDirtyTree` は基準をコミットしてから汚す。その作業をコミットするとツリーは
    // クリーンになり、それがこの停止（clean-tree）の対象とする形である。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');

    const plan = capture();
    expect(plan.chunks.length).toBe(0);
    expect(plan['nothingToReview']).toEqual({ reason: 'clean-tree' });
  });

  it('withholds the clean-tree stop under --no-untracked, out loud', () => {
    // R15-2: the stop's claim is "nothing staged, nothing unstaged, nothing
    // untracked", and with `--no-untracked` the third clause is checked by
    // nobody — the untracked enumeration never runs and records no
    // `skipped` entries, so a tracked-clean tree with pending untracked
    // work passed every conjunct and `qwen review run` exited 0 decided
    // over files no round enumerated. SKILL.md's own recovery from an
    // oversized-untracked skip re-runs with exactly this flag. The anchor
    // gate has carried the exclusion since the candidate recorded
    // `untracked`; this pins the stop gate's copy, and the prose twin's.
    // 日本語
    // R15-2: この停止の主張は「ステージ済みなし、未ステージなし、未追跡なし」であり、
    // `--no-untracked` では 3 つ目の条件を誰も確認しない — 未追跡ファイルの列挙は走らず
    // `skipped` も記録されないので、追跡ファイルはクリーンだが未追跡の作業が残っている
    // ツリーがすべての条件を通過し、`qwen review run` はどのラウンドも列挙していない
    // ファイルについて決着済みとして終了コード 0 で終わった。SKILL.md 自身の、巨大な
    // 未追跡ファイルによるスキップからの回復手順は、まさにこのフラグで再実行する。
    // アンカーのゲートは候補が `untracked` を記録して以来この除外を持っている。このテストは
    // 停止ゲート側のコピーと、その文章側の双子を固定する。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');
    write('pending-work.ts', 'export const untrackedEdit = 1;\n');

    const plan = capture({ untracked: false });
    expect(plan.chunks.length).toBe(0);
    expect(plan['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
    const err = stderrLines.join('\n');
    expect(err).toContain(
      'untracked files were not enumerated (--no-untracked)',
    );
    expect(err).not.toContain('the working tree is clean');
    // The same flag on a genuinely clean tree is withheld too — the capture
    // cannot tell the two apart, and fail-closed is the direction every
    // sibling gate leans.
    // 日本語
    // 本当にクリーンなツリーでも同じフラグなら差し控える — キャプチャには 2 つを区別できず、
    // フェイルクローズはすべての兄弟ゲートが傾く方向である。
    stderrLines.length = 0;
    rmSync(join(repo, 'pending-work.ts'));
    const second = capture({ untracked: false });
    expect(second['nothingToReview']).toBeUndefined();
  });

  it('withholds BOTH incremental stops under --no-untracked, out loud', () => {
    // R16-1: the unchanged-since-last-round and scope-emptied stops lacked
    // the `--no-untracked` exclusion their sibling clean-tree stop carries.
    // The anchor gate's untracked clause only refuses a NARROWER round than
    // the cache, so two narrow rounds pass it and either stop decides
    // "nothing to review" over untracked content neither round enumerated:
    // round 1 promotes a candidate with `untracked: false`, new untracked
    // work appears, the tracked content stays byte-identical (or the change
    // is discarded), and the loop stops while the brand-new file is never
    // seen. Both stops follow the sibling: withheld, out loud.
    // 日本語
    // R16-1: unchanged-since-last-round と scope-emptied の停止には、兄弟の clean-tree 停止が
    // 持つ `--no-untracked` の除外が欠けていた。アンカーゲートの未追跡条件が拒否するのは
    // キャッシュより「狭い」ラウンドだけなので、狭いラウンド 2 つはそれを通過し、どちらの停止も
    // 両ラウンドとも列挙していない未追跡の内容について「レビュー対象なし」と決めてしまう:
    // ラウンド 1 が `untracked: false` の候補を昇格し、新しい未追跡の作業が現れ、追跡中の内容は
    // バイト単位で同一のまま（あるいは変更が捨てられ）、新規ファイルが一度も見られないまま
    // ループが止まる。両停止とも兄弟に倣う: はっきりと差し控える。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a', untracked: false }),
      'model-a',
    );
    // Brand-new untracked work, invisible to BOTH rounds.
    // 両ラウンドから見えない、真新しい未追跡の作業。
    write('pending-work.ts', 'export const untrackedEdit = 1;\n');

    // Arm 1: tracked content byte-identical — unchanged-since-last-round.
    // ケース 1: 追跡中の内容がバイト単位で同一 — unchanged-since-last-round の形。
    const unchanged = capture({
      cache: cachePath,
      model: 'model-a',
      untracked: false,
    });
    expect(unchanged.incremental).toBeDefined();
    expect(unchanged.chunks.length).toBe(0);
    expect(unchanged['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
    const err = stderrLines.join('\n');
    expect(err).toContain(
      'untracked files were not enumerated (--no-untracked)',
    );
    expect(err).toContain('NOT a decided nothing-to-review');

    // Arm 2: discard the tracked changes — scope-emptied.
    // ケース 2: 追跡中の変更を捨てる — scope-emptied の形。
    stderrLines.length = 0;
    git('checkout', '--', '.');
    const emptied = capture({
      cache: cachePath,
      model: 'model-a',
      untracked: false,
    });
    expect(emptied.incremental).toBeDefined();
    expect(emptied.chunks.length).toBe(0);
    expect(emptied['nothingToReview']).toBeUndefined();
    expect(stderrLines.join('\n')).toContain(
      'untracked files were not enumerated (--no-untracked)',
    );
  });
});

describe('capture-local — --cache takes the DIRECTORY', () => {
  it('resolves the cache from the target IT derived, not one the caller guessed', () => {
    // The name is `<target>.json`, and `target` is derived inside this
    // command — so a caller running BEFORE it has to predict, and predicting
    // is wrong for any non-canonical spelling. Through a symlinked
    // directory, the typed path flattens to `srclink_foo.ts` while the
    // command canonicalises to `src_foo.ts`: the prediction misses, the
    // cache is never passed, and the round silently loses both incremental
    // scoping and the findings ledger.
    // 日本語
    // 名前は `<target>.json` で、`target` はこのコマンドの内部で導出される — そのため、
    // コマンドより「前に」走る呼び出し側は予測するしかなく、正規形でない綴りでは予測は
    // 外れる。シンボリックリンクのディレクトリ経由だと、入力したパスは `srclink_foo.ts` に
    // 平坦化される一方、コマンドは `src_foo.ts` に正規化する: 予測は外れ、キャッシュは
    // 渡されず、ラウンドはインクリメンタル絞り込みと指摘台帳の両方を黙って失う。
    // 【補足】そこで `--cache` にはディレクトリを渡し、ファイル名はコマンド自身が解決する。
    seedDirtyTree();
    write('src/foo.ts', 'export const real = 1;\n');
    symlinkSync(join(repo, 'src'), join(repo, 'srclink'));

    // Round 1 through the SYMLINKED spelling.
    // ラウンド 1 はシンボリックリンク経由の綴りで行う。
    const first = capture({ file: 'srclink/foo.ts', model: 'model-a' });
    expect(first['target']).toBe('src_foo.ts');
    const cacheDir = join(repo, '.qwen/review-cache');
    mkdirSync(cacheDir, { recursive: true });
    // Written where the CAPTURE says this target's cache lives — the same
    // field the orchestrator reads. A file review's cache is namespaced by
    // source path, so a hand-spelled `<token>.json` is not it.
    // 日本語
    // キャプチャが「この target のキャッシュはここにある」と言う場所に書く — オーケストレーターが
    // 読むのと同じフィールドである。ファイルレビューのキャッシュはソースパスで名前空間が
    // 分けられているので、手で綴った `<token>.json` はそれではない。
    writeFileSync(
      first['cachePath'] as string,
      readFileSync(first.cacheCandidatePath, 'utf8'),
    );

    // Round 2 hands over the DIRECTORY and never names the file.
    // ラウンド 2 はディレクトリを渡し、ファイル名は一切指定しない。
    write('src/foo.ts', 'export const real = 2;\n');
    const second = capture({
      file: 'srclink/foo.ts',
      cache: cacheDir,
      model: 'model-a',
    });
    expect(second.incremental?.scope?.deltaFiles).toEqual(['src/foo.ts']);
  });

  // 【補足】この target のキャッシュを含まない（空の）ディレクトリを渡した場合は、
  // アンカー無し（インクリメンタルなし）として扱われること。
  it('reads a directory holding no cache for this target as no anchor', () => {
    seedDirtyTree();
    const cacheDir = join(repo, '.qwen/review-cache');
    mkdirSync(cacheDir, { recursive: true });
    expect(capture({ cache: cacheDir, model: 'model-a' }).incremental).toBe(
      undefined,
    );
  });
});

describe('capture-local — the cache key is the SOURCE path, not the token', () => {
  it('refuses a cache whose flattened token collides with another file', () => {
    // `safeTarget` is not injective: `src/foo.ts` and `src_foo.ts` both
    // flatten to `src_foo.ts`, and this PR keys the cache by that token. The
    // token gate alone passed each file the other's cache — scoping against a
    // state describing a different file, and erasing that file's anchor and
    // open findings on promotion.
    // 日本語
    // `safeTarget` は単射ではない: `src/foo.ts` と `src_foo.ts` はどちらも `src_foo.ts` に
    // 平坦化され、この PR はキャッシュをそのトークンで管理する。トークンのゲートだけでは、
    // 各ファイルに相手のキャッシュを渡してしまっていた — 別のファイルを表す状態に対して
    // 絞り込みを行い、昇格時にはそのファイルのアンカーと未解決の指摘を消してしまう。
    seedDirtyTree();
    write('src_foo.ts', 'export const collide = 1;\n');
    write('src/foo.ts', 'export const real = 1;\n');

    const first = capture({ file: 'src/foo.ts', model: 'model-a' });
    expect(first['target']).toBe('src_foo.ts');
    const candidate = JSON.parse(
      readFileSync(first.cacheCandidatePath, 'utf8'),
    ) as Record<string, unknown>;
    expect(candidate['source']).toBe('src/foo.ts');
    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    const cachePath = join(repo, '.qwen/review-cache/src_foo.ts.json');
    writeFileSync(cachePath, JSON.stringify(candidate));

    // The OTHER file, whose token is the same one.
    // トークンが同じになる、もう一方のファイル。
    const other = capture({
      file: 'src_foo.ts',
      cache: cachePath,
      model: 'model-a',
    });
    expect(other['target']).toBe('src_foo.ts');
    expect(other.incremental).toBeUndefined();
    // …and SAID, like every sibling gate's reason: a refactor relocating the
    // check into the reader (fail-quiet null) would surface "the cache is
    // missing or unreadable" — a false diagnosis for exactly this collision.
    // 日本語
    // …そして兄弟ゲートの理由と同様に「表明」される: このチェックを読み込み側に移す
    // リファクタリング（黙って null を返す）をすると「the cache is missing or unreadable」が
    // 出てしまう — まさにこの衝突に対する誤った診断である。
    expect(stderrLines.join('\n')).toContain('belongs to source path');

    // …and the file the cache actually belongs to still scopes.
    // …そしてキャッシュの本当の持ち主であるファイルは、引き続き絞り込みができる。
    write('src/foo.ts', 'export const real = 2;\n');
    const same = capture({
      file: 'src/foo.ts',
      cache: cachePath,
      model: 'model-a',
    });
    expect(same.incremental).toBeDefined();
  });

  it('derives the source even when an explicit --target rides along on --file', () => {
    // The pre-fix `--target` describe documented this combination, and a
    // caller following it left `sourcePath` undefined: the cache fell out of
    // the digest namespace, the candidate recorded no `source`, and the
    // gate's source clause degraded to `undefined === undefined` and passed —
    // so the TOKEN-colliding pair below (which the target gate cannot tell
    // apart) shared one cache, and the second file erased the first's anchor
    // on promotion. The derivation wins now for EVERY `--file` capture: the
    // parent (`qwen review run`) pins its artifact names to it anyway.
    // 日本語
    // 修正前の `--target` の describe はこの組み合わせを文書化しており、それに従った呼び出し側は
    // `sourcePath` を undefined のままにしていた: キャッシュはダイジェスト付きの名前空間から
    // 外れ、候補は `source` を記録せず、ゲートのソース条件は `undefined === undefined` に
    // 退化して通過した — そのため、下にあるトークンが衝突するペア（target ゲートでは区別
    // できない）は 1 つのキャッシュを共有し、2 つ目のファイルが昇格時に 1 つ目のアンカーを
    // 消していた。今はすべての `--file` キャプチャで導出が優先される: 親（`qwen review run`）も
    // どのみち成果物の名前をそれに固定している。
    seedDirtyTree();
    write('src/a.ts', 'export const a = 1;\n');
    write('src_a.ts', 'export const collide = 1;\n');

    const first = capture({ file: 'src/a.ts', target: 't', model: 'model-a' });
    expect(first['target']).toBe('src_a.ts');
    const candidate = JSON.parse(
      readFileSync(first.cacheCandidatePath, 'utf8'),
    ) as Record<string, unknown>;
    expect(candidate['source']).toBe('src/a.ts');
    const cachePath = join(repo, first['cachePath'] as string);
    expect(cachePath).toContain('file-src_a.ts-');
    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    writeFileSync(cachePath, JSON.stringify(candidate));

    // The token-colliding OTHER file under the same explicit token must not
    // inherit it: the derived tokens agree, so the source gate is the only
    // layer that can tell the two subjects apart.
    // 日本語
    // 同じ明示トークンのもとで、トークンが衝突するもう一方のファイルがそれを引き継いでは
    // ならない: 導出したトークンは一致するので、2 つの主題を区別できるのはソースゲートだけである。
    write('src_a.ts', 'export const collide = 2;\n');
    stderrLines.length = 0;
    const second = capture({
      file: 'src_a.ts',
      target: 't',
      cache: cachePath,
      model: 'model-a',
    });
    expect(second.incremental).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('belongs to source path');
  });

  it('a hostile source path reaches stderr escaped, never raw', () => {
    // Mirrors the hostile-lastModelId pin: the refusal interpolates the
    // cache's recorded source through `display()`, so a crafted value cannot
    // forge warning lines or emit terminal escapes.
    // 日本語
    // 悪意ある lastModelId を固定したテストの鏡像: 拒否メッセージはキャッシュに記録された
    // source を `display()` 経由で埋め込むので、細工した値でも警告行を偽造したり、端末
    // エスケープを出力したりはできない。
    seedDirtyTree();
    write('src_foo.ts', 'export const collide = 1;\n');
    const cachePath = promoteCandidate(
      capture({ file: 'src_foo.ts', model: 'model-a' }),
      'model-a',
    );
    const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
      string,
      unknown
    >;
    cache['source'] = 'evil\nWARNING: forged line \u001b[31m';
    writeFileSync(cachePath, JSON.stringify(cache));
    stderrLines.length = 0;
    write('src/foo.ts', 'export const real = 1;\n');
    capture({ file: 'src/foo.ts', cache: cachePath, model: 'model-a' });
    const err = stderrLines.join('|');
    expect(err).not.toContain('\u001b'); // no raw ESC byte at the terminal （端末に生の ESC バイトが届かない）
    expect(err).toContain('\\n'); // the newline arrives as an escape, quoted （改行はエスケープされ引用された形で届く）
  });
});

// 【補足】「同じモデル」ゲート: キャッシュを認証したモデル（lastModelId）と今回のラウンドの
// モデル識別情報（QWEN_CODE_MODEL_IDENTITY）が一致するときだけアンカーを使う。識別情報は
// `モデル名@プロバイダー識別子` のようにプロバイダーで修飾された形（下の A / B）。
describe('capture-local — the local same-model gate', () => {
  const A = 'qwen3-max@aaaaaaaa';
  const B = 'qwen3-max@bbbbbbbb';

  it('records the PROVIDER-QUALIFIED identity in the candidate itself', () => {
    // Step 8 used to merge `lastModelId: "{{model}}"` in afterwards, and
    // `{{model}}` interpolates the BARE model id. The capture records what
    // the runtime published instead, so the token that gets compared is the
    // one that distinguishes two providers exposing one model name.
    // 日本語
    // かつて Step 8 は後から `lastModelId: "{{model}}"` をマージしており、`{{model}}` は素の
    // モデル ID に展開される。今はキャプチャがランタイムの公開した値を記録するので、比較される
    // トークンは、同じモデル名を公開する 2 つのプロバイダーを区別できるものになる。
    seedDirtyTree();
    const plan = capture({ model: A });
    const candidate = JSON.parse(
      readFileSync(plan.cacheCandidatePath, 'utf8'),
    ) as { lastModelId?: string };
    expect(candidate.lastModelId).toBe(A);
  });

  it('refuses an anchor another PROVIDER certified under the same name', () => {
    // The failure the bare comparison allowed: two provider configurations
    // exposing `qwen3-max` compared equal, so provider B honoured provider
    // A's anchor and scoped — and then certified — over code only A read.
    // 日本語
    // 素の比較が許していた失敗: `qwen3-max` を公開する 2 つのプロバイダー設定が等しいと
    // 比較され、プロバイダー B がプロバイダー A のアンカーを信用して絞り込み — そして
    // 認証した — のは、A しか読んでいないコードについてだった。
    seedDirtyTree();
    const round1 = capture({ model: A });
    const candidate = JSON.parse(
      readFileSync(round1.cacheCandidatePath, 'utf8'),
    ) as Record<string, unknown>;
    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    const cachePath = join(repo, '.qwen/review-cache/local.json');
    // Promoted verbatim — the candidate already carries who certified it.
    // そのまま昇格する — 候補はすでに誰が認証したか（lastModelId）を持っている。
    writeFileSync(cachePath, JSON.stringify(candidate));

    write(CHANGED, 'export const v = 2;\n');
    const other = capture({ cache: cachePath, model: B });
    expect(other.incremental).toBeUndefined();

    // …and the same provider still scopes.
    // …そして同じプロバイダーなら引き続き絞り込める。
    const same = capture({ cache: cachePath, model: A });
    expect(same.incremental?.scope?.deltaFiles).toEqual([CHANGED]);
  });

  it('names the fallback when the CACHED identity is empty too', () => {
    // `roundModelIdFrom` records `''` when the runtime published nothing —
    // reachable in normal operation, not an error state. The refusal must
    // print the fallback on the cached side as well; a blank certifier name
    // ("reviewed by , not …") reads as a recorded-but-different identity
    // when both sides are unrecorded.
    // 日本語
    // `roundModelIdFrom` は、ランタイムが何も公開しなかったとき `''` を記録する — これは
    // エラー状態ではなく通常運用で到達しうる。拒否メッセージはキャッシュ側にも代替表記を
    // 出さなければならない。認証者名が空（「reviewed by , not …」）だと、両側とも未記録
    // なのに「記録済みだが別の識別情報」と読めてしまう。
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), '');
    write(CHANGED, 'export const v = 2;\n');
    capture({ cache: cachePath, model: 'model-b' });
    expect(stderrLines.join('\n')).toContain(
      'reviewed by an unrecorded model, not model-b',
    );
  });

  it('treats a runtime that published NO identity as a mismatch', () => {
    // An unverifiable contract is a failed one: empty never matches, so the
    // round degrades to the full capture rather than honouring an anchor it
    // cannot attribute.
    // 日本語
    // 検証できない契約は失敗した契約である: 空は決して一致しないので、ラウンドは
    // 帰属を確かめられないアンカーを信用せず、フルキャプチャに格下げする。
    seedDirtyTree();
    const cachePath = promoteCandidate(capture({ model: A }), A);
    write(CHANGED, 'export const v = 2;\n');
    expect(
      capture({ cache: cachePath, model: '' }).incremental,
    ).toBeUndefined();
  });
});

describe('capture-local — a staged move across rounds', () => {
  it('keeps the rename section when only its deleted SOURCE is in scope', () => {
    // The capture's pinned flags include `--find-renames`, so a staged move
    // comes back as ONE section labelled with the NEW path — a comment here
    // once claimed otherwise on the strength of a measurement that did not
    // hold. `changedSince` reports the deleted SOURCE (its recorded identity
    // is UNHASHABLE, which never equals itself), so on the round after the
    // move the keep-set holds the source and no section is labelled with it.
    // Matching the new side alone cut the whole section: a zero-byte slice, a
    // plan with no chunks, `deltaFiles` naming a path no section carries, and
    // the "their sections are in scope" line printed over it. The stop
    // sentence cannot fire either, and the candidate re-records the same
    // state — so the cycle repeats until HEAD moves.
    // 日本語
    // キャプチャが固定するフラグには `--find-renames` が含まれるので、ステージ済みの移動は
    // 新しいパスでラベル付けされた「1 つの」セクションとして返る — ここのコメントはかつて、
    // 成り立たなかった測定を根拠に逆のことを主張していた。`changedSince` は削除された元
    // （SOURCE）を報告する（記録された識別子は UNHASHABLE で、自分自身とも等しくならない）。
    // よって移動の次のラウンドでは、残す集合（keep-set）は元のパスを持つが、それでラベル
    // 付けされたセクションは無い。新しい側だけで照合すると、セクション全体が切り落とされた:
    // 0 バイトのスライス、チャンクの無いプラン、どのセクションにも無いパスを挙げる
    // `deltaFiles`、そしてその上に表示される「their sections are in scope」の行。停止の文も
    // 発動できず、候補は同じ状態を再記録する — そのため HEAD が動くまでこの循環が続いた。
    // 【補足】期待値: 元パスが差分に入り、`rename from/to` を含むセクションがスライスに残る。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'round 1 work');
    git('mv', CHANGED, 'src/moved.ts');

    const round1 = capture();
    expect(round1.files.map((f) => f.path)).toContain('src/moved.ts');
    const cache = promoteCandidate(round1, 'model-a');

    // Round 2: nothing moved since round 1.
    // ラウンド 2: ラウンド 1 以降は何も動いていない。
    const round2 = capture({ cache, model: 'model-a' });
    const scope = round2.incremental?.scope;
    expect(scope).toBeDefined();
    // The source is what changed since the anchor…
    // アンカー以降に変わったのは移動元である…
    expect(scope!.deltaFiles).toContain(CHANGED);
    // …and the section it names is PUBLISHED, not sliced away.
    // …そしてそれを名指すセクションは切り落とされず、公開される。
    const sliced = readFileSync(join(repo, round2.diffPath), 'utf8');
    expect(sliced).toContain(`rename from ${CHANGED}`);
    expect(sliced).toContain('rename to src/moved.ts');
    expect(round2.chunks.length).toBeGreaterThan(0);
  });
});

// 【補足】ファイル識別子の健全性（バイトが同じでもモードやリンク先が違えば変更とみなす、
// `__proto__` のような特殊名でも壊れない等）と、ゲートが拒否するときに理由を必ず表示する
// 契約を検証するグループ。
describe('capture-local — identity soundness and refusal contract', () => {
  it.skipIf(process.platform === 'win32')(
    'an exec-bit flip alone is a change — bytes equal, mode not',
    () => {
      seedDirtyTree();
      const cachePath = promoteCandidate(capture(), 'model-a');
      execFileSync('chmod', ['+x', join(repo, CHANGED)]);
      const plan = capture({ cache: cachePath, model: 'model-a' });
      expect(plan.incremental!.scope!.deltaFiles).toEqual([CHANGED]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a retargeted symlink whose new target holds equal bytes is a change',
    () => {
      seedDirtyTree();
      write('src/t1.txt', 'same\n');
      write('src/t2.txt', 'same\n');
      execFileSync('ln', ['-s', 't1.txt', join(repo, 'src/link')]);
      const cachePath = promoteCandidate(capture(), 'model-a');
      rmSync(join(repo, 'src/link'));
      execFileSync('ln', ['-s', 't2.txt', join(repo, 'src/link')]);
      const plan = capture({ cache: cachePath, model: 'model-a' });
      expect(plan.incremental!.scope!.deltaFiles).toContain('src/link');
    },
  );

  // 【補足】`__proto__` は JS オブジェクトの特殊プロパティ名で、素朴に `obj[key] = v` で
  // 扱うとプロトタイプを書き換えてしまう。通常のファイルと同様に記録・比較できることを確認する。
  it('a file named __proto__ is tracked like any other', () => {
    seedDirtyTree();
    write('__proto__', 'p1\n');
    const round1 = capture();
    const candidate = JSON.parse(
      readFileSync(round1.cacheCandidatePath, 'utf8'),
    ) as { files: Record<string, string> };
    expect(Object.keys(candidate.files)).toContain('__proto__');
    const cachePath = promoteCandidate(round1, 'model-a');
    write('__proto__', 'p2\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental!.scope!.deltaFiles).toEqual(['__proto__']);
  });

  it('an untracked file DELETED since the cached round re-opens its importer', () => {
    seedDirtyTree();
    write('src/n.ts', 'export const n = 1;\n');
    write('src/c.ts', "import { n } from './n.js';\nexport const c2 = n;\n");
    const cachePath = promoteCandidate(capture(), 'model-a');
    rmSync(join(repo, 'src/n.ts'));
    const plan = capture({ cache: cachePath, model: 'model-a' });
    // n.ts has no diff section left, but its disappearance is a change: the
    // importer re-enters through the widening, and the round must NOT stop
    // as "no changes".
    // 日本語
    // n.ts にはもう diff セクションが残っていないが、その消失は変更である: import する側は
    // 範囲拡大（widening）を通じてスコープに戻り、ラウンドは「no changes」で停止しては
    // ならない。
    expect(plan.incremental!.scope!.deltaFiles).toEqual([]);
    expect(plan.incremental!.scope!.interaction.map((e) => e.path)).toContain(
      'src/c.ts',
    );
    expect(stderrLines.join('\n')).not.toContain('No changes since the last');
  });

  // 【補足】サイズ上限超過でスキップされたファイルがあると、インクリメンタルを拒否して
  // フルキャプチャにし、SKIPPED を表示する（読めなかったものを「変更なし」と言わない）。
  it('a skipped (oversized) file refuses the incremental path out loud', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    writeFileSync(join(repo, 'huge.bin'), Buffer.alloc(1_100_000, 7));
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental).toBeUndefined();
    expect(plan.files.map((f) => f.path).sort()).toEqual([
      BYSTANDER,
      CALLER,
      CHANGED,
    ]);
    const err = stderrLines.join('\n');
    expect(err).toContain('SKIPPED');
    expect(err).not.toContain('No changes since the last');
  });

  // 【補足】整合性ゲート: キャッシュの target が違う、または files を改ざんして stateId と
  // 合わなくなったキャッシュは拒否し、フルのプランを保ったまま理由を表示する。
  it('target and stateId integrity gates refuse, full plan preserved, reason out loud', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
      string,
      unknown
    >;
    writeFileSync(cachePath, JSON.stringify({ ...cache, target: 'other.ts' }));
    let plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('belongs to target');

    stderrLines.length = 0;
    const files = { ...(cache['files'] as Record<string, string>) };
    const k = Object.keys(files)[0];
    files[k] = '100644:0000000000000000000000000000000000000000';
    writeFileSync(cachePath, JSON.stringify({ ...cache, files }));
    plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental).toBeUndefined();
    expect(plan.files.length).toBe(3);
    expect(stderrLines.join('\n')).toContain('stateId does not match');
  });

  // 【補足】モデル不一致・HEAD の移動・壊れたキャッシュ、それぞれの拒否理由の文言が
  // そのまま標準エラーに出ること（SKILL.md がこれらの文字列で分岐するため文言自体が契約）。
  it('refusal reasons for model/HEAD/malformed gates reach stderr verbatim', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    capture({ cache: cachePath, model: 'model-b' });
    expect(stderrLines.join('\n')).toContain(
      'was reviewed by model-a, not model-b',
    );

    stderrLines.length = 0;
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'move head');
    write(CHANGED, 'export const v = 5;\n');
    capture({ cache: cachePath, model: 'model-a' });
    expect(stderrLines.join('\n')).toContain(
      'HEAD moved since the last local round',
    );

    stderrLines.length = 0;
    writeFileSync(cachePath, 'not json');
    capture({ cache: cachePath, model: 'model-a' });
    expect(stderrLines.join('\n')).toContain(
      'the cache is missing or unreadable',
    );
  });

  // 【補足】「前ラウンドから変化なし」と「作業ツリーがクリーン」は別の状態なので、
  // 標準エラーの文言も混同しないこと。
  it('the no-change stop and the clean-tree warning stay distinct on stderr', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    stderrLines.length = 0;
    capture({ cache: cachePath, model: 'model-a' });
    const err = stderrLines.join('\n');
    expect(err).toContain('No changes since the last local review round');
    expect(err).not.toContain('the working tree is clean');
  });

  it("a scoped round's candidate still covers EVERY captured file", () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    write(CHANGED, 'export const v = 2;\n');
    const round2 = capture({ cache: cachePath, model: 'model-a' });
    expect(round2.incremental).toBeDefined();
    // The candidate is built from the FULL capture before scoping: promote
    // a narrowed one and every scoped-out file reads as changed forever.
    // 日本語
    // 候補は絞り込みの「前」にフルキャプチャから作られる: 絞り込んだものを昇格すると、
    // 絞り込みで外れたファイルはすべて永遠に「変更あり」と読まれてしまう。
    const candidate = JSON.parse(
      readFileSync(round2.cacheCandidatePath, 'utf8'),
    ) as { files: Record<string, string> };
    expect(Object.keys(candidate.files).sort()).toEqual([
      BYSTANDER,
      CALLER,
      CHANGED,
    ]);
  });
});

describe('capture-local — round-2 findings', () => {
  it.skipIf(process.platform === 'win32')(
    'a chmod off the USER class alone matches git: the identity moves with old/new mode',
    () => {
      seedDirtyTree();
      // 0755 cached; 0655 keeps group/other bits but drops the user bit —
      // git prints old/new mode for exactly this, so the identity must move.
      // 日本語
      // キャッシュ時は 0755。0655 はグループ/その他のビットを保ったままユーザーの実行ビット
      // だけを落とす — git はまさにこれに対して old mode / new mode を表示するので、識別子も
      // 動かなければならない。
      execFileSync('chmod', ['0755', join(repo, CHANGED)]);
      const cachePath = promoteCandidate(capture(), 'model-a');
      execFileSync('chmod', ['0655', join(repo, CHANGED)]);
      const plan = capture({ cache: cachePath, model: 'model-a' });
      expect(plan.incremental!.scope!.deltaFiles).toEqual([CHANGED]);
    },
  );

  it('an unborn-HEAD cache validates and scopes — null headSha is a supported state', () => {
    // A brand-new repo: no commits, everything untracked.
    // 真新しいリポジトリ: コミットは無く、すべて未追跡。
    write('.gitignore', '.qwen/\nplan.json\n');
    write(CHANGED, 'export const v = 1;\n');
    const cachePath = promoteCandidate(capture(), 'model-a');
    expect(
      (JSON.parse(readFileSync(cachePath, 'utf8')) as { headSha: unknown })
        .headSha,
    ).toBeNull();
    write(CHANGED, 'export const v = 2;\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental).toBeDefined();
    expect(plan.incremental!.scope!.deltaFiles).toEqual([CHANGED]);
  });

  // 【補足】キャッシュに改行や ESC を含む lastModelId が仕込まれていても、モデル不一致の
  // 拒否メッセージには無害化（エスケープ）された形でしか出ないこと。
  it('a hostile lastModelId reaches stderr escaped, never raw', () => {
    seedDirtyTree();
    const cachePath = promoteCandidate(capture(), 'model-a');
    const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<
      string,
      unknown
    >;
    cache['lastModelId'] = 'evil\nWARNING: forged line \u001b[31m';
    writeFileSync(cachePath, JSON.stringify(cache));
    capture({ cache: cachePath, model: 'model-b' });
    const err = stderrLines.join('|');
    expect(err).not.toContain('\u001b'); // no raw ESC byte at the terminal （端末に生の ESC バイトが届かない）
    expect(err).toContain('\\n'); // the newline arrives as an escape, quoted （改行はエスケープされ引用された形で届く）
  });
});

describe('capture-local — round-3 findings', () => {
  it("excludes the review's own plumbing even from a SUBDIRECTORY cwd", () => {
    // ls-files returns repo-root-relative paths; the plumbing is written
    // relative to the invocation cwd. A root-anchored filter matched nothing
    // from a subdirectory, and the cache — rewritten every clean round —
    // then changed the state every round by construction.
    // 日本語
    // ls-files はリポジトリのルートからの相対パスを返すが、レビュー用の作業ファイル
    // （plumbing）は呼び出し時のカレントディレクトリからの相対で書かれる。ルート基準の
    // フィルターはサブディレクトリからだと何にも一致せず、毎回のクリーンなラウンドで
    // 書き直されるキャッシュが、構造上毎ラウンド状態を変えてしまっていた。
    write('.gitignore', 'nothing-ignored\n'); // .qwen deliberately NOT ignored （.qwen はあえて ignore しない）
    write(CHANGED, 'export const v = 1;\n');
    write('sub/keep.ts', 'export const k = 1;\n');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    // PLANT the plumbing at the SUBDIRECTORY path the review writes it to:
    // without these the assertion below passes over an empty set and proves
    // nothing (measured — it survived removing the cwd-aware prefixes).
    // 日本語
    // レビューが書き込むのと同じサブディレクトリのパスに作業ファイルを仕込む: これが無いと、
    // 下のアサーションは空集合の上で合格してしまい何も証明しない（実測済み — cwd を考慮する
    // 接頭辞を取り除いても合格した）。
    write('sub/.qwen/tmp/qwen-review-parse-args.json', '{}\n');
    write('sub/.qwen/review-cache/local.json', '{}\n');
    write('sub/.qwen/reviews/2026-01-01-local.md', '# report\n');
    const prev = process.cwd();
    process.chdir(join(repo, 'sub'));
    try {
      const out = join(repo, 'sub/plan.json');
      (captureLocalCommand.handler as (argv: unknown) => void)({
        out,
        target: 'local',
        untracked: true,
      });
      const plan = JSON.parse(readFileSync(out, 'utf8')) as Plan;
      const paths = plan.files.map((f) => f.path);
      expect(paths.some((p) => p.includes('.qwen/'))).toBe(false);
      expect(paths).toContain('sub/keep.ts');
    } finally {
      process.chdir(prev);
    }
  });

  // 【補足】.qwen/tmp だけでなく、キャッシュ（.qwen/review-cache）やレビュー報告
  // （.qwen/reviews）もレビュー対象から除外されること（gitignore されていない場合でも）。
  it('excludes .qwen/review-cache and .qwen/reviews, not just .qwen/tmp', () => {
    write('.gitignore', 'nothing-ignored\n');
    write(CHANGED, 'export const v = 1;\n');
    write('.qwen/review-cache/local.json', '{}\n');
    write('.qwen/reviews/2026-01-01-local.md', '# report\n');
    const out = join(repo, 'plan.json');
    (captureLocalCommand.handler as (argv: unknown) => void)({
      out,
      target: 'local',
      untracked: true,
    });
    const plan = JSON.parse(readFileSync(out, 'utf8')) as Plan;
    expect(
      plan.files.map((f) => f.path).some((p) => p.startsWith('.qwen/')),
    ).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'a symlink retargeted to non-UTF-8 bytes is a change — the raw-bytes identity',
    () => {
      seedDirtyTree();
      // Two targets that differ only in invalid-UTF-8 bytes: a lossy decode
      // collapses both to U+FFFD and the identity would hold still.
      // 日本語
      // 不正な UTF-8 バイトだけが異なる 2 つのリンク先: 損失のあるデコードでは両方とも U+FFFD
      // （置換文字）に潰れ、識別子が静止したままになってしまう。
      const linkPath = join(repo, 'src/link');
      // Buffer targets: `execFileSync`/`ln` re-encode a JS string as UTF-8
      // and never put the invalid bytes on disk — the shape this fix exists
      // for would go untested.
      // 日本語
      // リンク先は Buffer で渡す: `execFileSync`/`ln` は JS の文字列を UTF-8 に再エンコード
      // するので不正バイトがディスクに載らず、この修正が対象とする形がテストされなくなる。
      symlinkSync(Buffer.from([0xff, 0x2e, 0x74]), linkPath);
      const cachePath = promoteCandidate(capture(), 'model-a');
      rmSync(linkPath);
      symlinkSync(Buffer.from([0xfe, 0x2e, 0x74]), linkPath);
      const plan = capture({ cache: cachePath, model: 'model-a' });
      expect(plan.incremental!.scope!.deltaFiles).toContain('src/link');
    },
  );

  it('a null→string HEAD transition refuses like any other moved HEAD', () => {
    // Unborn HEAD at round 1 (cache records null), first commit before
    // round 2: the same worktree bytes now describe a different change.
    // 日本語
    // ラウンド 1 では HEAD が未作成（キャッシュは null を記録）、ラウンド 2 の前に最初の
    // コミット: 同じ作業ツリーのバイト列が、今は別の変更を表している。
    write('.gitignore', '.qwen/\nplan.json\n');
    write(CHANGED, 'export const v = 1;\n');
    const cachePath = promoteCandidate(capture(), 'model-a');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'first commit');
    write(CHANGED, 'export const v = 2;\n');
    const plan = capture({ cache: cachePath, model: 'model-a' });
    expect(plan.incremental).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('HEAD moved');
  });
});

describe('capture-local — an ignore rule between rounds is visibility, not deletion', () => {
  it('refuses the anchor for a cached path still on disk but dropped from the capture', () => {
    // An ignore rule added between rounds narrows the capture exactly like
    // `--no-untracked` — `ls-files --others --exclude-standard` stops
    // enumerating the path — while no flag changed, so the flag clause sees
    // nothing. The cached path then reads as "vanished": the slice keeps zero
    // sections and the scope-emptied stop fired over bytes no round
    // captured, repeating every round because a stop never advances the
    // cache. The only vanished-equals-change class is a path GONE from disk;
    // one that still exists is invisible content, and the round must fall
    // back to the full capture.
    // 日本語
    // ラウンド間に追加された ignore ルールは、`--no-untracked` とまったく同じようにキャプチャを
    // 狭める — `ls-files --others --exclude-standard` はそのパスを列挙しなくなる — のに、
    // フラグは何も変わっていないので、フラグ条件は何も見ない。するとキャッシュ上のパスは
    // 「消えた」と読まれる: スライスはセクションを 1 つも残さず、どのラウンドもキャプチャして
    // いないバイト列について scope-emptied 停止が発動し、停止はキャッシュを進めないので
    // それが毎ラウンド繰り返された。「消えた＝変更」と言える唯一の種類は、ディスクから「無く
    // なった」パスだけである。まだ存在するものは見えない内容であり、ラウンドはフル
    // キャプチャに戻らなければならない。
    seedDirtyTree();
    write('deploy.sh', '#!/bin/sh\necho v1\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );

    write('.git/info/exclude', 'deploy.sh\n');
    write('deploy.sh', '#!/bin/sh\necho v2, edited while invisible\n');

    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second.incremental).toBeUndefined();
    expect(second['nothingToReview']).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('still on disk');
  });
});

describe('capture-local — round-10 anchor shapes', () => {
  it('refuses the anchor when a vanished tracked path\u2019s bytes diverge from HEAD', () => {
    // R10-1: `git update-index --assume-unchanged` hides the edited tracked
    // file from `git diff HEAD` while `ls-tree HEAD` still names it, so the
    // guard\u2019s old name-membership check certified a divergence no round
    // ever read: the slice kept zero sections and the scope-emptied stop
    // fired DECIDED over those bytes, repeating every round. Certify by
    // BYTES instead \u2014 the path\u2019s worktree hash must equal its HEAD-tree
    // identity \u2014 and a hidden divergence refuses the anchor.
    // 日本語
    // R10-1: `git update-index --assume-unchanged` は編集された追跡ファイルを `git diff HEAD` から
    // 隠す一方、`ls-tree HEAD` は依然としてそれを名指しする。そのためガードの古い「名前が
    // 含まれるか」のチェックは、どのラウンドも読んでいない食い違いを認証してしまった:
    // スライスはセクションを 1 つも残さず、scope-emptied 停止がそのバイト列について決着済みで
    // 発動し、それが毎ラウンド繰り返された。代わりにバイト列（BYTES）で認証する — そのパスの
    // 作業ツリーのハッシュが HEAD ツリー上の識別子と等しくなければならない — そうすれば
    // 隠れた食い違いはアンカーを拒否する。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    git('update-index', '--assume-unchanged', CHANGED);
    write(CHANGED, 'export const v = 999; // hidden edit\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });

    expect(second.incremental).toBeUndefined();
    expect(second['nothingToReview']).not.toEqual({ reason: 'scope-emptied' });
    expect(stderrLines.join('\n')).toContain('still on disk');

    // Control: the designed discarded-change shape still certifies — bytes
    // equal HEAD — and reaches the scope-emptied stop.
    // 日本語
    // 対照: 設計どおりの「変更を捨てた」形は引き続き認証され — バイト列が HEAD と等しい —
    // scope-emptied 停止に到達する。
    git('update-index', '--no-assume-unchanged', CHANGED);
    git('checkout', '--', CHANGED, CALLER, BYSTANDER);
    const third = capture({ cache: cachePath, model: 'model-a' });
    expect(third['nothingToReview']).toEqual({ reason: 'scope-emptied' });
  });
});

describe('capture-local — round-12 stop shapes', () => {
  it('a hidden divergence (--assume-unchanged edit) suppresses the clean-tree stop', () => {
    // R11-5: the refusal proved a path diverges while invisible to the
    // capture (`git diff HEAD` honours the bit), and `hash-object` reads
    // through it — so the stop decided clean-tree while the date read the
    // hidden edit as "the blocker moved", and `--fail-on` exited 0 over a
    // standing Critical. A `vanishedStillOnDisk` refusal gets the same
    // standing as `treeHeldStill: false` for the stop decision: no field,
    // no sidecar, the not-clean warning shape.
    // 日本語
    // R11-5: 拒否処理は、パスがキャプチャから見えないまま食い違っていることを証明した
    // （`git diff HEAD` はビットに従う）。そして `hash-object` はビットを無視して読む — そのため、
    // 停止判定は clean-tree と決める一方、日付（の判定）は隠れた編集を「ブロッカーが動いた」と
    // 読み、`--fail-on` は残っている Critical があるのに終了コード 0 で終わった。
    // `vanishedStillOnDisk` による拒否は、停止判定において `treeHeldStill: false` と同じ扱いを
    // 受ける: フィールドなし、サイドカーなし、「クリーンではない」警告の形。
    seedDirtyTree();
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );
    recordOpenCritical(cachePath);
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'commit without the fix');
    git('update-index', '--assume-unchanged', CHANGED);
    write(CHANGED, 'export const v = 999; // hidden edit\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
    const err = stderrLines.join('\n');
    expect(err).toContain('still on disk');
    expect(err).not.toContain('the working tree is clean');
    expect(err).toContain('this is NOT a clean tree');
  });
});

describe('capture-local — round-13 findings: visibility bits and empty anchors', () => {
  it('a FILE review with no diff still anchors its subject (R13-2)', () => {
    // The no-diff shape promoted an EMPTY files map, and an
    // `--assume-unchanged` edit on the subject then hid from `git diff
    // HEAD`: `changedSince` over the empty maps certified the
    // "unchanged-since-last-round" stop over bytes no round ever read.
    // `hash-object` reads through the bit, so the subject enters the anchor
    // even without a diff section.
    // 日本語
    // 差分なしの形は空の files マップを昇格させており、その後、主題ファイルへの
    // `--assume-unchanged` 付きの編集は `git diff HEAD` から隠れた: 空のマップ同士に対する
    // `changedSince` は、どのラウンドも読んでいないバイト列について
    // 「unchanged-since-last-round」停止を認証してしまった。`hash-object` はビットを無視して
    // 読むので、主題は diff セクションが無くてもアンカーに入る。
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/foo.ts', 'export const v = 0;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');

    const first = capture({ file: 'src/foo.ts', model: 'model-a' });
    const candidate = JSON.parse(
      readFileSync(first.cacheCandidatePath, 'utf8'),
    ) as { files: Record<string, string> };
    expect(Object.keys(candidate.files)).toEqual(['src/foo.ts']);

    mkdirSync(join(repo, '.qwen/review-cache'), { recursive: true });
    writeFileSync(
      first['cachePath'] as string,
      readFileSync(first.cacheCandidatePath, 'utf8'),
    );

    git('update-index', '--assume-unchanged', 'src/foo.ts');
    write('src/foo.ts', 'export const v = 999; // hidden edit\n');

    stderrLines.length = 0;
    const second = capture({
      file: 'src/foo.ts',
      cache: join(repo, '.qwen/review-cache'),
      model: 'model-a',
    });
    // The hidden edit moved the subject's identity: re-reviewed, never
    // stopped over.
    // 日本語
    // 隠れた編集が主題の識別子を動かした: 再レビューされ、決して停止されない。
    expect(second['nothingToReview']).toBeUndefined();
    expect(second.incremental).toBeDefined();
    expect(second.incremental!.scope!.deltaFiles).toContain('src/foo.ts');
    expect(stderrLines.join('\n')).not.toContain('nothing to re-review');
  });

  it('a cache with an empty files map refuses the anchor (R13-2)', () => {
    // A no-diff whole-tree round promotes an empty files map, and
    // `changedSince` over two empty maps answers "unchanged" under ANY tree
    // state the capture cannot see — an anchor with no identities certifies
    // nothing, so the gate refuses it out loud.
    // 日本語
    // 差分なしの作業ツリー全体ラウンドは空の files マップを昇格させ、2 つの空マップに対する
    // `changedSince` は、キャプチャから見えない「どんな」ツリー状態でも「変化なし」と答える —
    // 識別子を 1 つも持たないアンカーは何も認証しないので、ゲートははっきりそれを拒否する。
    seedDirtyTree();
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'all committed');
    const first = capture({ model: 'model-a' });
    expect(first['nothingToReview']).toEqual({ reason: 'clean-tree' });
    const candidate = JSON.parse(
      readFileSync(first.cacheCandidatePath, 'utf8'),
    ) as { files: Record<string, string> };
    expect(Object.keys(candidate.files)).toEqual([]);
    const cachePath = promoteCandidate(first, 'model-a');

    git('update-index', '--assume-unchanged', BYSTANDER);
    write(BYSTANDER, 'export const b = 999; // hidden edit\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second.incremental).toBeUndefined();
    expect(second['nothingToReview']).toBeUndefined();
    const err = stderrLines.join('\n');
    expect(err).toContain('recorded no file identities');
    // The visibility guard withholds the clean-tree stop on the fallback
    // capture too, and names the bit.
    // 日本語
    // 可視性ガードは、フォールバックのキャプチャでも clean-tree 停止を差し控え、ビットを名指しする。
    expect(err).toContain('this is NOT a clean tree');
    expect(err).not.toContain('the working tree is clean');
  });

  it('a hidden edit OUTSIDE the cached paths suppresses the unchanged stop (R13-6)', () => {
    // The defence iterated `cache.files` keys only, so a hidden edit on a
    // path the cached round did NOT review (clean at cache time) was
    // enumerated by no gate: every comparison stood still and the round
    // stopped decided over bytes no round ever read.
    // 日本語
    // 防御処理は `cache.files` のキーだけを走査していたので、キャッシュ上のラウンドが
    // レビューしなかった（キャッシュ時点でクリーンだった）パスへの隠れた編集は、どのゲートにも
    // 列挙されなかった: すべての比較は静止したままで、ラウンドはどのラウンドも読んでいない
    // バイト列について決着済みとして停止した。
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/a.ts', 'export const a = 1;\n');
    write('src/b.ts', 'export const b = 1;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    write('src/a.ts', 'export const a = 2;\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );

    // The anchored file stands still (still dirty, byte-identical); b.ts
    // gets edited behind the bit.
    // 日本語
    // アンカーされたファイルは静止している（汚れたまま、バイト単位で同一）。b.ts はビットの
    // 陰で編集される。
    git('update-index', '--assume-unchanged', 'src/b.ts');
    write('src/b.ts', 'export const b = 999; // hidden edit\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
    const err = stderrLines.join('\n');
    expect(err).toContain('carry an --assume-unchanged or');
    expect(err).not.toContain('nothing to re-review');

    // Control: with the bit cleared (and the edit discarded) the stop fires.
    // 対照: ビットを消し（編集も捨て）れば停止が発動する。
    git('update-index', '--no-assume-unchanged', 'src/b.ts');
    git('checkout', '--', 'src/b.ts');
    const third = capture({ cache: cachePath, model: 'model-a' });
    expect(third['nothingToReview']).toEqual({
      reason: 'unchanged-since-last-round',
    });
  });

  it('a hidden edit suppresses the CLEAN-TREE stop — no cache involved (R13-6)', () => {
    // The clean-tree claim needs no cache, so neither did this entrance:
    // "nothing staged, nothing unstaged, nothing untracked" proves nothing
    // while a marked path may carry an edit `git diff` cannot see.
    // 日本語
    // clean-tree の主張にはキャッシュが要らないので、この入口にも要らなかった: 印の付いた
    // パスが `git diff` に見えない編集を持ちうる間は、「ステージ済みなし、未ステージなし、
    // 未追跡なし」は何も証明しない。
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/a.ts', 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    git('update-index', '--assume-unchanged', 'src/a.ts');
    write('src/a.ts', 'export const a = 999; // hidden edit\n');

    stderrLines.length = 0;
    const plan = capture();
    expect(plan['nothingToReview']).toBeUndefined();
    expect(
      existsSync(join(repo, '.qwen/tmp/qwen-review-local-stop.json')),
    ).toBe(false);
    const err = stderrLines.join('\n');
    expect(err).not.toContain('the working tree is clean');
    expect(err).toContain('this is NOT a clean tree');
    expect(err).toContain('--assume-unchanged/--skip-worktree');

    // Control: the genuinely clean tree still stops.
    // 対照: 本当にクリーンなツリーなら引き続き停止する。
    git('update-index', '--no-assume-unchanged', 'src/a.ts');
    git('checkout', '--', 'src/a.ts');
    const clean = capture();
    expect(clean['nothingToReview']).toEqual({ reason: 'clean-tree' });
  });

  it('a hidden edit suppresses the scope-emptied stop (R13-6)', () => {
    // The designed all-discarded shape, plus one path the cached round never
    // reviewed hiding an edit: the empty slice proves only what `git diff`
    // can see, so the stop is withheld and the refusal is said out loud.
    // 日本語
    // 設計どおりの「すべて捨てた」形に、キャッシュ上のラウンドがレビューしなかったパスが
    // 1 つ編集を隠している状態を加える: 空のスライスが証明するのは `git diff` に見える範囲
    // だけなので、停止は差し控えられ、拒否がはっきり表明される。
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/a.ts', 'export const a = 1;\n');
    write('src/extra.ts', 'export const e = 1;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    write('src/a.ts', 'export const a = 2;\n');
    const cachePath = promoteCandidate(
      capture({ model: 'model-a' }),
      'model-a',
    );

    git('checkout', '--', 'src/a.ts');
    git('update-index', '--assume-unchanged', 'src/extra.ts');
    write('src/extra.ts', 'export const e = 999; // hidden edit\n');

    stderrLines.length = 0;
    const second = capture({ cache: cachePath, model: 'model-a' });
    expect(second['nothingToReview']).toBeUndefined();
    expect(stderrLines.join('\n')).toContain('carry an --assume-unchanged or');

    // Control: without the bit the all-discarded shape still stops.
    // 対照: ビットが無ければ「すべて捨てた」形は引き続き停止する。
    git('update-index', '--no-assume-unchanged', 'src/extra.ts');
    git('checkout', '--', 'src/extra.ts');
    const third = capture({ cache: cachePath, model: 'model-a' });
    expect(third['nothingToReview']).toEqual({ reason: 'scope-emptied' });
  });
});

describe('capture-local — round-15 findings: the candidate under visibility bits', () => {
  it('a visibility bit writes no anchor — and the ledger still persists (R14-1, #12657)', () => {
    // The three decided stops are conditioned on the visibility bits, but
    // the candidate write was not: `hash-object` reads the worktree bytes
    // THROUGH a set bit while `git diff` cannot see them, so the candidate
    // recorded the identity of bytes the round's diff never showed.
    // Promoted, they became anchor state — and when the bit was cleared
    // between rounds keeping the bytes, every comparison found no change,
    // every visibility gate read clean, and the unchanged-since stop
    // certified them: the loop decided "nothing to re-review" over bytes no
    // round ever read. The same uncertainty that withholds a stop withholds
    // the anchor — while the findings ledger, which has nowhere else to
    // live, is still written and promoted.
    // 日本語
    // 3 つの決着済み停止は可視性ビットを条件にしていたが、候補の書き込みはそうでなかった:
    // `hash-object` はビットを無視して作業ツリーのバイト列を読む一方、`git diff` はそれを
    // 見られないので、候補はラウンドの diff が一度も見せなかったバイト列の識別子を記録した。
    // 昇格されるとそれはアンカー状態になり — ラウンド間でバイト列を保ったままビットを
    // 消すと、すべての比較は変化なしと判断し、すべての可視性ゲートはクリーンと読み、
    // unchanged-since 停止がそれを認証した: ループは、どのラウンドも読んでいないバイト列に
    // ついて「nothing to re-review」と決めた。停止を差し控えさせるのと同じ不確実性が
    // アンカーも差し控えさせる — 一方、他に置き場所の無い指摘台帳は引き続き書かれ、昇格される。
    // 【補足】流れ: (1) ステージ済み編集でアンカー付き候補 → (2) 同じファイルをビットの陰で
    // さらに編集すると台帳のみ候補 → (3) 本物の cache-commit で昇格し Critical が残る →
    // (4) ビットを消した次のラウンドはフルキャプチャで隠れていた編集がスコープに入る。
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/foo.ts', 'export const v = 0;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    // A staged edit — visible to `git diff HEAD`.
    // ステージ済みの編集 — `git diff HEAD` から見える。
    write('src/foo.ts', 'export const v = 1;\n');
    git('add', 'src/foo.ts');
    const plain = capture({ model: 'model-a' });
    expect(existsSync(plain.cacheCandidatePath)).toBe(true);
    expect(isLedgerOnlyCandidate(plain.cacheCandidatePath)).toBe(false);

    // A further edit hidden behind the bit on the SAME file: the diff still
    // shows the staged hunk alone, while the candidate hashes read through.
    // 日本語
    // 同じファイルへの、ビットの陰に隠れたさらなる編集: diff には依然としてステージ済みの
    // hunk だけが見え、一方で候補のハッシュはビットを無視して読む。
    git('update-index', '--assume-unchanged', 'src/foo.ts');
    write('src/foo.ts', 'export const v = 999; // hidden edit\n');
    stderrLines.length = 0;
    const hidden = capture({ model: 'model-a' });
    // No anchor — and the earlier round's anchored candidate at the same
    // stable name is replaced, not left for Step 8 to promote.
    // 日本語
    // アンカーなし — そして同じ固定名にある以前のラウンドのアンカー付き候補は置き換えられ、
    // Step 8 が昇格できる状態では残らない。
    expect(isLedgerOnlyCandidate(hidden.cacheCandidatePath)).toBe(true);
    const err = stderrLines.join('\n');
    expect(err).toContain('carry an --assume-unchanged or');
    expect(err).toContain('findings ledger only, no anchor');
    // The round itself still proceeds on the first capture — only the
    // anchor is withheld.
    // 日本語
    // ラウンド自体は最初のキャプチャで引き続き進む — 差し控えられるのはアンカーだけである。
    expect(hidden.chunks.length).toBeGreaterThan(0);

    // Promote it exactly as Step 8 does: the round's open Critical survives.
    // Step 8 とまったく同じように昇格する: ラウンドの未解決 Critical は生き残る。
    const ledgerPath = join(repo, '.qwen/tmp/ledger.json');
    const blocker = { id: 'R2-1', severity: 'Critical', status: 'open' };
    writeFileSync(
      ledgerPath,
      JSON.stringify({ round: 2, verdict: 'Comment', findings: [blocker] }),
    );
    (cacheCommitCommand.handler as (argv: unknown) => void)({
      candidate: hidden.cacheCandidatePath,
      ledger: ledgerPath,
      out: hidden['cachePath'],
      stateId: hidden['cacheCandidateStateId'],
    });
    const promoted = JSON.parse(
      readFileSync(String(hidden['cachePath']), 'utf8'),
    ) as Record<string, unknown>;
    expect(promoted['findings']).toEqual([blocker]);

    // The hole the withholding closes, end to end: no anchor was promoted,
    // so clearing the bit between rounds keeping the bytes cannot produce
    // an "unchanged since last round" stop over the hidden bytes — the next
    // round captures full and the now-visible edit is in scope.
    // 日本語
    // 差し控えが塞ぐ穴を端から端まで確認する: アンカーは昇格されていないので、ラウンド間で
    // バイト列を保ったままビットを消しても、隠れていたバイト列について「unchanged since last
    // round」停止は起こりえない — 次のラウンドはフルにキャプチャし、見えるようになった編集は
    // スコープに入る。
    git('update-index', '--no-assume-unchanged', 'src/foo.ts');
    stderrLines.length = 0;
    const next = capture({
      cache: join(repo, '.qwen/review-cache'),
      model: 'model-a',
    });
    expect(next['nothingToReview']).toBeUndefined();
    expect(next.incremental).toBeUndefined();
    expect(readFileSync(join(repo, next.diffPath), 'utf8')).toContain(
      'hidden edit',
    );
  });
});

describe('capture-local — a vanished subtree probes its missing chain once', () => {
  it('shares ancestor probes across vanished siblings, not one walk per path', () => {
    // A bulk deletion committed between rounds drops the whole subtree from
    // both the plan and the cache: every vanished path misses the round's
    // hashes and proves absence through the SAME missing ancestor chain.
    // Without the per-enumeration memo, every path re-walks the chain — one
    // statSync per missing ancestor per path, depth times siblings (R2-1).
    // 日本語
    // ラウンド間にコミットされた一括削除は、サブツリー全体をプランとキャッシュの両方から
    // 落とす: 消えたパスはどれもラウンドのハッシュに無く、同じ「存在しない祖先の連なり」を
    // 通じて不在を証明する。列挙ごとのメモ（memo）が無いと、パスごとに連なりを辿り直す —
    // パスごと・存在しない祖先ごとに statSync が 1 回、つまり深さ × 兄弟数の回数になる（R2-1）。
    // 【補足】ファイル冒頭の `vi.mock('node:fs', { spy: true })` により、statSync の呼び出し回数を
    // 数えて性能（I/O 回数）の退行を検出する。
    const siblingCount = 5;
    const chain = ['vendor', 'a', 'b', 'c'];
    write('.gitignore', '.qwen/\nplan.json\n');
    write('src/keep.ts', 'export const k = 0;\n');
    for (let i = 0; i < siblingCount; i++) {
      write(
        join('vendor', 'a', 'b', 'c', `f${i}.ts`),
        `export const f = ${i};\n`,
      );
    }
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    // Dirty every tracked file so round 1 captures them all.
    // ラウンド 1 がすべてをキャプチャするよう、追跡ファイルをすべて汚す。
    write('src/keep.ts', 'export const k = 1;\n');
    for (let i = 0; i < siblingCount; i++) {
      write(
        join('vendor', 'a', 'b', 'c', `f${i}.ts`),
        `export const f = ${i}; // edited\n`,
      );
    }
    const cachePath = promoteCandidate(capture(), 'model-a');

    // The bulk deletion, COMMITTED: HEAD moves, round 2 degrades to the full
    // capture — and still asks which cached paths vanished from the tree.
    // 日本語
    // 一括削除をコミットする: HEAD が動くのでラウンド 2 はフルキャプチャに格下げされる —
    // それでも、どのキャッシュ上のパスがツリーから消えたかは問い合わせる。
    rmSync(join(repo, 'vendor'), { recursive: true, force: true });
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'drop the vendor subtree');

    vi.mocked(statSync).mockClear();
    capture({ cache: cachePath, model: 'model-a' });
    const chainProbes = vi
      .mocked(statSync)
      .mock.calls.filter(([p]) => String(p).startsWith(join(repo, 'vendor')));
    // The walk was measured — at least one full chain under the deleted
    // subtree (a broken filter would answer 0 and fail here, not pass
    // vacuously below).
    // 日本語
    // 探索が実際に測定されたこと — 削除されたサブツリーの下で少なくとも 1 本の完全な
    // 連なり（壊れたフィルターなら 0 を返し、下で空虚に合格するのではなくここで失敗する）。
    expect(chainProbes.length).toBeGreaterThanOrEqual(chain.length);
    // Shared, not multiplied: one probe per missing ancestor, never depth
    // per vanished path. Without the memo this is siblingCount ×
    // chain.length (20); with it, exactly chain.length (4).
    // 日本語
    // 掛け算ではなく共有: 存在しない祖先ごとに 1 回のプローブで、消えたパスごとに深さ分ではない。
    // メモが無ければ siblingCount × chain.length（20 回）、あればちょうど chain.length（4 回）。
    // 【注意: 実装との差異】コメントは「ちょうど 4 回」と言うが、アサーションの上限は
    // chain.length + siblingCount（9 回）と緩い。【推測】各兄弟パス自身への 1 回ずつの
    // プローブを許容するための余裕で、メモ無しの 20 回とは区別できる。
    expect(chainProbes.length).toBeLessThanOrEqual(chain.length + siblingCount);
  });
});
