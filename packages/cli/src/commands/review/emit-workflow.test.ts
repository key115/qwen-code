/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: emit-workflow.ts（`qwen review emit-workflow` サブコマンド）の単体テスト。
// このコマンドはレビュー担当エージェント群（roster）のプロンプトを 1 本のワークフロースクリプトに焼き込み、
// オーケストレーター LLM が Workflow ツールを 1 回呼ぶだけで並列レビューを起動できるようにする。
// 検証の観点は大きく 4 つ:
// 1. 焼き込む担当者一覧が lib/roster.ts の requiredAgents() と一致し、プロンプトが手動起動（agent-prompt.ts の buildLaunch()）と同一か。
// 2. 計画のサイズ欠落やキー不一致など、拒否すべき計画を書き込み前に拒否するか。
// 3. スクリプトの保存先（生成ワークフロー用ルート配下・セッション別）、シンボリックリンク対策、一時ファイル後始末、--batch/--rules の扱い。
// 4. 共有ワークツリーに残った変更（residue）の証拠を、手動起動と同じ形で指示書に入れ、警告を出すか。
// 実ファイルシステム（mkdtemp の一時ディレクトリ）と実 git を使う統合寄りのテストが多い。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Storage } from '@qwen-code/qwen-code-core';
import yargs from 'yargs';

// 【補足】vi.hoisted() で作ったオブジェクトは vi.mock() のファクトリから参照できる。
// buildLaunchOverride に関数を入れたテストだけ buildLaunch の戻り値を差し替え、null なら本物を呼ぶ。
const mocks = vi.hoisted(() => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  buildLaunchOverride: null as
    | null
    | (() => {
        key: string;
        prompt: string;
      }),
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: mocks.writeStdoutLine,
  writeStderrLine: mocks.writeStderrLine,
}));
// Delegation mock: every case runs the REAL builder unless it stands in a
// return of its own. The one shape no plan can produce — a key disagreeing
// with the roster — is how the CLI-internal mismatch guard is pinned below.
// 処理を委譲するモック。
// 独自の戻り値を設定した場合を除き、各ケースで本物のビルダーを実行する。
// 担当者一覧とキーが食い違う状態だけは実際の計画から作れないので、下で CLI 内部の不一致検査を試す際に使う。
vi.mock('./agent-prompt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-prompt.js')>();
  return {
    ...actual,
    buildLaunch: (...args: Parameters<typeof actual.buildLaunch>) =>
      mocks.buildLaunchOverride
        ? mocks.buildLaunchOverride()
        : actual.buildLaunch(...args),
  };
});
import {
  buildFanOutRoster,
  emitWorkflowCommand,
  fanOutBlocker,
} from './emit-workflow.js';
import { buildLaunch } from './agent-prompt.js';
import {
  briefPath,
  readRecordedPrompts,
  recordPrompt,
} from './lib/prompt-record.js';
import { createWorkflowBatch } from './lib/workflow-batch.js';
import { RESIDUE_PATH_CAP, worktreeResidue } from './lib/worktree.js';
import { isolateHostGitConfig } from './lib/test-utils.js';
import { requiredAgents, type RosterPlan } from './lib/roster.js';
import {
  GeneratedWorkflowDirUnavailableError,
  reviewWorkflowsDir,
  reviewWorkflowScriptPath,
} from './lib/paths.js';
import type { PlanReport } from './lib/report.js';
import { buildReviewWorkflowScript } from './workflow-script.js';

// 【補足】トップレベルの beforeEach は全 describe の各テスト前に走る。モックの呼び出し履歴と差し替えを毎回リセットする。
beforeEach(() => {
  mocks.writeStdoutLine.mockClear();
  mocks.writeStderrLine.mockClear();
  mocks.buildLaunchOverride = null;
});

/**
 * A small local review: uncommitted changes, no PR, no worktree, under both
 * Step 3A thresholds (srcDiffLines <= 500, diffLines <= 3200).
 */
// 小規模なローカルレビュー。
// 未コミットの変更があり、PR と専用ワークツリーはなく、ステップ 3A の 2 つのしきい値（srcDiffLines が 500 以下、diffLines が 3200 以下）の両方に収まる。
// 【補足】over で任意のフィールドを上書きできるテスト用の計画（plan report）ファクトリ。
// `as unknown as PlanReport` は二段階の型アサーションで、テストに不要なフィールドを省いた
// オブジェクトを型チェックを迂回して PlanReport として扱う（Java の強制キャストに近いが実行時検査はない）。
function localPlan(over: Record<string, unknown> = {}): PlanReport {
  return {
    diffPathAbsolute: '/abs/.qwen/tmp/qwen-review-local-diff.txt',
    diffLines: 240,
    diffChars: 8000,
    srcDiffLines: 180,
    testDiffLines: 60,
    docsDiffLines: 0,
    generatedDiffLines: 0,
    untrackedFiles: [],
    effort: 'high',
    chunks: [
      {
        id: 1,
        startLine: 1,
        endLine: 240,
        lines: 240,
        chars: 8000,
        maxLineChars: 120,
        oversized: false,
        files: [{ path: 'src/a.ts', newStart: 1, newEnd: 200 }],
      },
    ],
    files: [
      {
        path: 'src/a.ts',
        kind: 'source',
        heavy: false,
        addedLines: 150,
        removedLines: 30,
        fileLines: 400,
      },
    ],
    budget: { toolCalls: 40 },
    ...over,
  } as unknown as PlanReport;
}

// 【補足】buildFanOutRoster() が返す担当者一覧（キーとプロンプト）の内容を検証するグループ。
// 各テストは一時ディレクトリに plan.json を置き、指示書（brief）やプロンプト記録がその隣に書かれる。
describe('emit-workflow — the roster it bakes into the script', () => {
  let dir: string;
  let planPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'emit-wf-'));
    planPath = join(dir, 'plan.json');
    writeFileSync(planPath, JSON.stringify(localPlan()), 'utf8');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Routing through `requiredAgents` is what makes the fan-out and the gate
  // that checks it read one list. A roster this command shortened would be a
  // dimension nobody reviewed, reported as a complete review.
  // requiredAgents を経由することで、担当者の起動と確認処理が同じ一覧を使う。
  // このコマンドで一覧を縮めると、レビューしていない観点があっても完了と報告されてしまう。
  it('emits exactly the agents the plan requires, under the keys coverage looks up', () => {
    const plan = localPlan();
    const agents = buildFanOutRoster(plan, planPath);
    expect(agents.map((a) => a.key)).toEqual(
      requiredAgents(plan as unknown as RosterPlan).map((r) => r.key),
    );
    expect(agents.length).toBeGreaterThan(1);
  });

  // 【補足】reviewProfile が指定された計画（ここではドキュメントのナビゲーション確認 'docs-nav'）では、
  // 通常の多人数構成ではなくその専用担当 1 人だけになり、プロンプト記録も残ることを確認する。
  it('emits only the focused navigation reviewer for a profiled plan', () => {
    const plan = localPlan({ reviewProfile: 'docs-nav' });
    writeFileSync(planPath, JSON.stringify(plan));
    const agents = buildFanOutRoster(plan, planPath);
    expect(agents.map((agent) => agent.key)).toEqual(['docs-nav']);
    expect(readRecordedPrompts(planPath).get('docs-nav')).toBe(
      agents[0].prompt,
    );
  });

  // Byte-parity with the hand-launched path is structural — both go through
  // `buildLaunch` — and this pins it so a future refactor that gives this
  // command its own builder fails here rather than in a review whose delivery
  // check reads "the prompt was rewritten".
  // 手動起動とこの経路はどちらも buildLaunch を通すため、出力がバイト単位で一致する。
  // この性質をここで確認し、将来このコマンドが独自のビルダーを使ったとき、実際のレビューで「プロンプトが書き換えられた」と判定される前に気付けるようにする。
  it('emits the same prompt the hand-launched roster would', () => {
    const plan = localPlan();
    const agents = buildFanOutRoster(plan, planPath);
    for (const req of requiredAgents(plan as unknown as RosterPlan)) {
      const { key, prompt } = buildLaunch(
        plan,
        planPath,
        { role: req.role as never, file: req.file },
        undefined,
      );
      expect(agents.find((a) => a.key === key)?.prompt).toBe(prompt);
    }
  });

  it('threads the project rules into every brief, like --roster does', () => {
    const plan = localPlan();
    const rules = 'RULE: never call it a nit — MARKER-8f3a';
    const agents = buildFanOutRoster(plan, planPath, rules);
    // Agent 7 runs deterministic build and test commands, not a review, so
    // its brief carries no rules; every reviewing role's does.
    // 担当者 7 が行うのは決められたビルドとテストで、コードレビューではない。
    // その指示書にはレビュールールを付けず、実際にレビューする全担当者の指示書に付ける。
    const reviewing = agents.filter((a) => a.key !== '7');
    expect(reviewing.length).toBeGreaterThan(1);
    for (const a of reviewing) {
      // The rules live in the brief the agent reads, not in the launch line.
      // レビュールールが入るのは、エージェントが読む指示書であり、起動時の 1 行ではない。
      expect(readFileSync(briefPath(planPath, a.key), 'utf8')).toContain(
        'MARKER-8f3a',
      );
    }
  });

  // `check-coverage` compares each launch against what the CLI recorded
  // handing out. Without a record, a launched agent reads as one that never
  // ran — the whole roster would come back as unlaunched.
  // check-coverage は起動指示と、CLI が渡したと記録した指示を照合する。
  // 記録がない起動は未実行と判定され、担当者一覧の全員が未起動に見えてしまう。
  it('records every prompt it hands out, so the coverage gate can match them', () => {
    const agents = buildFanOutRoster(localPlan(), planPath);
    const recorded = readRecordedPrompts(planPath);
    for (const a of agents) {
      expect(recorded.get(a.key)).toBe(a.prompt);
    }
  });

  it('carries the effort the plan recorded, not a caller argument', () => {
    // A medium plan drops the three adversarial personas. The roster reads
    // `plan.effort`, so this command cannot be asked for a different set.
    // medium の計画では 3 つの対抗的な観点の担当を外す。
    // 担当者一覧は plan.effort を読むので、このコマンドから別の構成を要求できない。
    const high = buildFanOutRoster(localPlan(), planPath);
    const medium = buildFanOutRoster(localPlan({ effort: 'medium' }), planPath);
    expect(high.length).toBeGreaterThan(medium.length);
    expect(medium.map((a) => a.key)).not.toContain('6a');
  });

  it('builds a diff-only review too, not just a local one', () => {
    // `diff-only` (cross-repo lightweight) has no tree, so its roster drops
    // 1c and 7.
    // diff-only（別リポジトリの軽量モード）にはツリーがないため、担当者 1c と 7 を一覧から外す。
    const diffOnly = localPlan({ untrackedFiles: undefined });
    const agents = buildFanOutRoster(diffOnly, planPath);
    expect(agents.map((a) => a.key)).not.toContain('7');
    expect(agents.map((a) => a.key)).not.toContain('1c');
    expect(agents.length).toBeGreaterThan(1);
  });
});

// 【補足】fanOutBlocker() / buildFanOutRoster() が受け入れる計画と拒否する計画の境界を検証するグループ。
describe('emit-workflow — what it refuses', () => {
  let dir: string;
  let planPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'emit-wf-'));
    planPath = join(dir, 'plan.json');
    writeFileSync(planPath, JSON.stringify(localPlan()), 'utf8');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】差分がステップ 3A のしきい値を超える大規模計画では、差分を領域（chunk）ごとに分けて担当させる。
  // その場合も拒否せず、chunk 担当と差分全体を見る担当の両方を buildLaunch() と同じプロンプトで出すことを確認する。
  it('emits every territory and whole-diff agent with the same prompts', () => {
    const territory = localPlan({ srcDiffLines: 2000, diffLines: 6000 });
    expect(fanOutBlocker(territory as unknown as RosterPlan)).toBeNull();
    const roster = buildFanOutRoster(territory, planPath);
    const required = requiredAgents(territory as unknown as RosterPlan);
    expect(required.some((req) => req.role === 'chunk')).toBe(true);
    expect(roster.map((a) => a.key)).toEqual(required.map((req) => req.key));
    for (const req of required) {
      expect(roster.find((a) => a.key === req.key)?.prompt).toBe(
        buildLaunch(
          territory,
          planPath,
          req.role === 'chunk'
            ? { chunk: req.chunk }
            : { role: req.role, file: req.file },
        ).prompt,
      );
    }
  });

  // A plan whose sizes failed to arrive is not a small review — its topology
  // is UNKNOWABLE, and `isTerritoryFanOut`'s missing-to-zero coercion would
  // bake the guess that it is 3A into the script.
  // サイズが取得できなかった計画は小規模と判定できず、必要なレビュー構成は不明である。
  // isTerritoryFanOut の欠落値を 0 にする変換に任せると、ステップ 3A だという推測をスクリプトに書き込んでしまう。
  it('refuses an unsized plan — unknowable topology is not 3A', () => {
    for (const unsized of [
      localPlan({ srcDiffLines: null, diffLines: null }),
      localPlan({ srcDiffLines: undefined }),
      localPlan({ diffLines: Number.NaN }),
    ]) {
      expect(fanOutBlocker(unsized as unknown as RosterPlan)).toMatch(
        /no usable diff size/,
      );
      expect(() => buildFanOutRoster(unsized, planPath)).toThrow(
        /no usable diff size/,
      );
    }
    expect(readRecordedPrompts(planPath).size).toBe(0);
  });

  // The roster key is what `check-coverage` looks up and what the brief was
  // written under. `requiredAgents` and `buildLaunch` derive it the same way,
  // so a mismatch is a contradiction inside the CLI that no plan can produce
  // — the guard is pinned directly, with the builder stood in for. Left
  // uncaught, every delivery check downstream reads "brief never reached an
  // agent" on a run that did everything right.
  // 担当者キーは check-coverage の照合先であり、同じキーの下に指示書を書く。
  // requiredAgents と buildLaunch は同じ方法でキーを作るので、不一致は計画の値では生じない CLI 内部の矛盾である。
  // ビルダーを差し替えてこの検査を直接確かめる。
  // 見逃すと正しく実行したのに、後の全照合で「指示書がエージェントに届かなかった」となる。
  it('refuses a roster key the builder did not build under', () => {
    mocks.buildLaunchOverride = () => ({ key: 'WRONG-KEY', prompt: 'PROMPT' });
    expect(() => buildFanOutRoster(localPlan(), planPath)).toThrow(
      /built "WRONG-KEY" where the roster requires/,
    );
    // The mismatched prompt was never recorded as handed out.
    // 一致しなかった起動指示を、配布済みとして記録しない。
    expect(readRecordedPrompts(planPath).size).toBe(0);
  });

  // 【補足】しきい値ちょうど（500 行 / 3200 行）は「以下」なので受け入れる、という境界値テスト。
  it('accepts a plan exactly at the 3A thresholds', () => {
    expect(
      fanOutBlocker(
        localPlan({
          srcDiffLines: 500,
          diffLines: 3200,
        }) as unknown as RosterPlan,
      ),
    ).toBeNull();
  });

  // A worktree is not a refusal: `agent({workingDir})` exists and the
  // generated script passes it.
  // ワークツリーがあること自体は拒否理由にならない。
  // agent({workingDir}) を使え、生成スクリプトもこれを渡す。
  it('emits a worktree review rather than refusing it', () => {
    const agents = buildFanOutRoster(
      localPlan({ worktreePath: '.qwen/tmp/review-pr-42' }),
      planPath,
    );
    expect(agents.length).toBeGreaterThan(1);
  });
});

// 【補足】ハンドラー経由でスクリプトを実際に書き出し、保存先・内容・安全対策を検証するグループ。
// vi.stubEnv() で Harness（Qwen Code 本体）が渡す環境変数を偽装し、テスト後に unstubAllEnvs() で戻す。
describe('emit-workflow — where it writes', () => {
  let dir: string;
  let projectDir: string;

  beforeEach(() => {
    // Canonicalized so both sides of every comparison spell paths alike:
    // `reviewWorkflowScriptPath` realpaths an EXISTING plan before hashing,
    // and a fixture planted before the plan exists would otherwise digest
    // the aliased tmpdir spelling while the handler digests the canonical
    // one — on hosts whose tmpdir resolves through a symlink (macOS's
    // /var -> /private/var) that is one script name on each side.
    // 各比較でパスが同じ表記になるよう正規化する。
    // reviewWorkflowScriptPath は存在する計画を realpath で解決してからハッシュする。
    // 計画作成前にフィクスチャを用意すると、一時ディレクトリがシンボリックリンクの環境（macOS の /var と /private/var など）では、テストは別名を、ハンドラーは正規のパスをハッシュして異なるスクリプト名になる。
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'emit-wf-')));
    projectDir = join(dir, 'project-dir');
    // The harness exports both for every review subcommand; the session id
    // carries a dot on purpose, because the harness's directory names do not.
    // Harness はレビューの各サブコマンドに両方の値を公開する。
    // Harness のディレクトリ名と異なるよう、セッション ID には意図的にドットを含める。
    vi.stubEnv('QWEN_CODE_PROJECT_DIR', projectDir);
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'sess.1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function run(plan: string): void {
    (emitWorkflowCommand.handler as (a: unknown) => void)({ plan });
  }

  // 【補足】標準出力モックに渡された行から最後の `scriptPath: ...` を取り出すヘルパー。
  // `.at(-1)` は配列の末尾要素、`line!` は非 null アサーション（直前の expect で存在を確認済み）。
  function emittedScriptPath(): string {
    const line = mocks.writeStdoutLine.mock.calls
      .map(([value]) => String(value))
      .filter((value) => value.startsWith('scriptPath: '))
      .at(-1);
    expect(line).toBeDefined();
    return line!.slice('scriptPath: '.length);
  }

  // Not a preference: `Workflow({scriptPath})` loads through
  // `readWorkflowFileSecurely`, which accepts the saved-workflow directories
  // and the generated-scripts root and nothing else. A script beside the
  // plan is a script the tool will not open; a script in a saved directory
  // is a slash command.
  // Workflow({scriptPath}) の読み込み先は readWorkflowFileSecurely が許可する保存済みワークフローのディレクトリと、生成スクリプトのルートだけである。
  // 計画の隣に書いても開けず、保存済み用ディレクトリに置くとスラッシュコマンドになってしまう。
  it('writes the script under the generated-scripts root, per session', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    run(plan);

    const scriptPath = emittedScriptPath();
    // The readable sanitized prefix, plus a digest of the RAW session id —
    // sanitizing is lossy, and the digest is what keeps two sessions whose
    // ids flatten identically apart (see the collision case below).
    // 読みやすいよう整形した接頭辞に、元のセッション ID のダイジェストを付ける。
    // 整形で情報が失われるため、整形結果が同じ 2 セッションをダイジェストで区別する。
    // 後の衝突例を参照。
    const sessionDigest = createHash('sha256')
      .update('sess.1')
      .digest('hex')
      .slice(0, 8);
    expect(dirname(scriptPath)).toBe(
      join(
        projectDir,
        'workflows',
        'generated',
        'review',
        `sess_1-${sessionDigest}`,
      ),
    );
    expect(existsSync(scriptPath)).toBe(true);
    const script = readFileSync(scriptPath, 'utf8');
    expect(script).toContain('export const meta');
    expect(script).toContain('const AGENTS = [');
    expect(script).toContain('parallel(');
    // The one line the skill will parse to build its single Workflow call;
    // it must carry the absolute path, or the dispatch has nothing to load.
    // スキルが 1 回の Workflow 呼び出しを作るために解析する行。
    // 絶対パスがなければ起動側が読み込む対象を特定できない。
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      `scriptPath: ${resolve(scriptPath)}`,
    );
  });

  // The other stdout line is the dispatch contract the orchestrator acts
  // on: how many agents, ONE Workflow call, no hand-built agent calls.
  // Unpinned, the count or the instruction could drift without notice.
  // もう 1 本の標準出力は、担当人数と、手作業で各担当者を起動せず 1 回の Workflow 呼び出しで行うことを取りまとめ役に伝える。
  // ここで検証しないと数や指示が知られずに変わりうる。
  it('prints the dispatch guidance beside the path', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    run(plan);
    const count = requiredAgents(localPlan() as unknown as RosterPlan).length;
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      `${count} agents required. The fan-out is a workflow: make ONE ` +
        'Workflow call with the scriptPath below and no `args`, and do not ' +
        'build agent calls by hand for this step.',
    );
  });

  // The writer's directory and the loader's trusted root are computed by two
  // packages from two inputs. Pin them together through core's own function:
  // a project dir exported by the harness is `storage.getProjectDir()`, and
  // the loader trusts `storage.getGeneratedWorkflowsDir()` under it.
  // 書き込み先と読み込み側が信頼するルートは、別々のパッケージが別々の入力から算出する。
  // core 自身の関数で両者の対応を確認する。
  // Harness が公開するプロジェクトディレクトリは storage.getProjectDir() で、読み込み側はその下の storage.getGeneratedWorkflowsDir() を信頼する。
  it('lands inside the root the Workflow loader trusts', () => {
    const home = join(dir, 'home');
    vi.stubEnv('QWEN_HOME', join(home, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    const storage = new Storage(join(dir, 'workspace'));
    const env = {
      QWEN_CODE_PROJECT_DIR: storage.getProjectDir(),
      QWEN_CODE_SESSION_ID: 'sess',
    };
    const root = storage.getGeneratedWorkflowsDir();
    expect(reviewWorkflowsDir(env).startsWith(root + sep)).toBe(true);
    expect(
      reviewWorkflowScriptPath('/tmp/p.json', 'script', env).startsWith(root),
    ).toBe(true);
  });

  it('refuses to build anything when the harness exported no project dir', () => {
    vi.stubEnv('QWEN_CODE_PROJECT_DIR', '');
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    expect(() => run(plan)).toThrow(GeneratedWorkflowDirUnavailableError);
    // Decided before anything was written: a roster whose briefs and records
    // exist for a script that has nowhere to go would read to the coverage
    // gate as a launched fan-out that returned nothing.
    // 書き込みの前に判定する。
    // スクリプトの保存先がないのに指示書と記録だけが存在すると、確認時には全担当者を起動したが誰からも返答がなかったように見える。
    expect(readRecordedPrompts(plan).size).toBe(0);
    expect(existsSync(join(projectDir))).toBe(false);
  });

  // A blocked plan writes nothing at all — including the session directory:
  // creating it before the blocker check left every refusal an empty tree a
  // later sweep would find.
  // 拒否した計画ではセッションディレクトリも作らない。
  // 拒否条件より前に作成すると、後の掃除処理が見つける空ディレクトリを毎回残してしまう。
  it('creates no directory for a plan it refuses', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify(localPlan({ srcDiffLines: null })),
      'utf8',
    );
    expect(() => run(plan)).toThrow(/no usable diff size/);
    expect(existsSync(projectDir)).toBe(false);
  });

  // 【補足】セッション ID が空なら 'no-session' という固定名のディレクトリを使うことを確認する。
  it('falls back to a fixed subdirectory when there is no session id', () => {
    vi.stubEnv('QWEN_CODE_SESSION_ID', '');
    expect(reviewWorkflowsDir()).toBe(
      join(projectDir, 'workflows', 'generated', 'review', 'no-session'),
    );
  });

  // `sanitizeFilenameComponent` is lossy — `sess.1` and `sess_1` both flatten
  // to `sess_1` — so the raw-id digest is what keeps two concurrent sessions
  // apart. Without it they would select the same script target for the same
  // plan, and the later atomic rename would hand one session's roster, rules,
  // and worktree pin to the other.
  // sanitizeFilenameComponent は元に戻せない変換で、sess.1 と sess_1 はどちらも sess_1 になる。
  // 元の ID のダイジェストで並行セッションを区別しないと、同じ計画について同じ保存先を選び、後のアトミックな名前変更で別のセッションの担当者構成、ルール、ワークツリー指定が渡ってしまう。
  it('keeps sessions that sanitize identically in separate directories', () => {
    const envFor = (session: string): NodeJS.ProcessEnv => ({
      QWEN_CODE_PROJECT_DIR: projectDir,
      QWEN_CODE_SESSION_ID: session,
    });
    const a = reviewWorkflowsDir(envFor('sess.1'));
    const b = reviewWorkflowsDir(envFor('sess_1'));
    expect(a).not.toBe(b);
    // The readable prefix survives on both.
    // どちらの名前にも読みやすい接頭辞が残る。
    expect(basename(a).startsWith('sess_1-')).toBe(true);
    expect(basename(b).startsWith('sess_1-')).toBe(true);
    // ...and the same plan cannot overwrite across the collision.
    // 同じ計画でも、この衝突で相手のセッションのファイルを上書きしない。
    const plan = join(dir, 'plan.json');
    expect(reviewWorkflowScriptPath(plan, 'script', envFor('sess.1'))).not.toBe(
      reviewWorkflowScriptPath(plan, 'script', envFor('sess_1')),
    );
  });

  // Nothing large may travel through the model: `args` is inline-only and the
  // sandbox cannot read files, so a roster passed as args is a roster the
  // model has to retype — the failure this command exists to remove.
  // 大きなデータをモデルに中継させない。
  // args はインラインでしか渡せず、サンドボックスはファイルを読めない。
  // 担当者一覧を args に載せるとモデルがすべて書き直す必要があり、このコマンドでなくしたかった問題が戻ってしまう。
  it('carries every recorded prompt inside the script itself', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    run(plan);

    const script = readFileSync(emittedScriptPath(), 'utf8');
    const recorded = readRecordedPrompts(plan);
    expect(recorded.size).toBeGreaterThan(1);
    for (const prompt of recorded.values()) {
      // The prompt is inside the file as a JSON string literal, so compare
      // against its serialized form rather than the raw text.
      // プロンプトは JSON 文字列リテラルとしてファイルに格納するので、生のテキストでなくシリアライズした形式と比較する。
      expect(script).toContain(JSON.stringify(prompt));
    }
  });

  // 【補足】計画の worktreePath がスクリプト内の WORKING_DIR 定数として焼き込まれることを確認する。
  // 生成スクリプトはこれを agent({workingDir}) に渡し、各担当者をレビュー用ワークツリーで動かす。
  it('bakes the worktree pin from the plan', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify(localPlan({ worktreePath: '.qwen/tmp/review-pr-42' })),
      'utf8',
    );
    run(plan);
    expect(readFileSync(emittedScriptPath(), 'utf8')).toContain(
      'const WORKING_DIR = ".qwen/tmp/review-pr-42";',
    );
  });

  // 【補足】保存先にシンボリックリンクが仕込まれていても、一時ファイル＋rename でリンク自体を置き換え、
  // リンク先（victim.js）の内容を上書きしないことを確認する（リンク経由の任意ファイル上書き対策）。
  it('replaces a symlinked script entry without writing through it', () => {
    const victim = join(dir, 'victim.js');
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    run(plan);
    const scriptPath = emittedScriptPath();
    rmSync(scriptPath);
    writeFileSync(victim, 'keep me', 'utf8');
    symlinkSync(victim, scriptPath);

    run(plan);
    expect(readFileSync(victim, 'utf8')).toBe('keep me');
    expect(lstatSync(scriptPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(scriptPath, 'utf8')).toContain('export const meta');
  });

  // The writer shares the loader's canonical-containment policy: a symlinked
  // root or session directory would carry the script — embedding every review
  // prompt — outside the trusted root and print a scriptPath the loader then
  // refuses. The refusal must land before ANY write: briefs and prompt
  // records are the delivery evidence, and evidence for a script that went
  // nowhere safe would read to the coverage gate as a launched fan-out.
  // 書き込み側も読み込み側と同じく、正規化後のパスが信頼ルート内にあることを求める。
  // 全レビュー指示を含むスクリプトをルート外に書けば、その scriptPath を表示しても読み込み側が拒否する。
  // 指示書やプロンプトの記録は配布の証拠になるため、安全な保存先に到達できなかったのに起動済みと読まれないよう、すべての書き込みより前に拒否する。
  it('refuses a symlinked session directory before writing anything', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    const external = join(dir, 'external');
    mkdirSync(external, { recursive: true });
    const sessionDir = reviewWorkflowsDir();
    mkdirSync(dirname(sessionDir), { recursive: true });
    symlinkSync(external, sessionDir);

    expect(() => run(plan)).toThrow(/symlinked/);
    expect(readdirSync(external)).toEqual([]);
    expect(readRecordedPrompts(plan).size).toBe(0);
  });

  it('refuses a symlinked generated root before writing anything', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    const external = join(dir, 'external');
    mkdirSync(external, { recursive: true });
    const root = join(projectDir, 'workflows', 'generated');
    mkdirSync(dirname(root), { recursive: true });
    symlinkSync(external, root);

    expect(() => run(plan)).toThrow(/symlinked/);
    expect(readdirSync(external)).toEqual([]);
    expect(readRecordedPrompts(plan).size).toBe(0);
  });

  // The loop's middle component: dropped by a refactor, `lstatSync` on the
  // absent session directory ENOENTs THROUGH the link, the loop breaks, and
  // `mkdirSync` follows it — a stray session directory lands outside the
  // trusted root before the canonical-containment check throws. Refused, but
  // no longer before writing.
  // 検査ループの中間の要素（review サブディレクトリ）を確かめる。
  // リファクタリングでこれが抜けると、まだ存在しないセッションディレクトリへの lstatSync がリンクを経由して ENOENT になり、ループが終わってしまう。
  // その後 mkdirSync がリンクをたどり、正規化パスの包含検査が例外を投げる前に、信頼ルートの外へ余計なセッションディレクトリが作られる。
  // 拒否はされるが、もはや「書き込み前」の拒否ではなくなる。
  it('refuses a symlinked review subdirectory before writing anything', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    const external = join(dir, 'external');
    mkdirSync(external, { recursive: true });
    const reviewDir = join(projectDir, 'workflows', 'generated', 'review');
    mkdirSync(dirname(reviewDir), { recursive: true });
    symlinkSync(external, reviewDir);

    expect(() => run(plan)).toThrow(/symlinked/);
    expect(readdirSync(external)).toEqual([]);
    expect(readRecordedPrompts(plan).size).toBe(0);
  });

  it('leaves no temp file behind, on success or on a failed write', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    run(plan);
    const scriptDir = dirname(emittedScriptPath());
    const tempFiles = () =>
      readdirSync(scriptDir).filter((n) => n.endsWith('.tmp'));
    expect(tempFiles()).toEqual([]);

    // The failed-write half: the rename throws AFTER the temp file exists,
    // the case the finally cleanup exists for. A non-empty directory at the
    // target makes renameSync throw on every platform.
    // 書き込み失敗の検証。
    // すでに一時ファイルがある段階で rename が例外を送出するため、finally の後始末が必要になる。
    // 移動先に空でないディレクトリを置くと、どのプラットフォームでも renameSync が失敗する。
    const scriptPath = emittedScriptPath();
    rmSync(scriptPath);
    mkdirSync(scriptPath);
    writeFileSync(join(scriptPath, 'blocker'), 'keep me out', 'utf8');
    expect(() => run(plan)).toThrow();
    expect(tempFiles()).toEqual([]);
  });

  // 【補足】スクリプト名は内容のハッシュを含むため、担当者構成が変わると別ファイルになり、
  // 以前のスクリプトは上書きされない。同じ内容で再実行すると同じパスに戻ることも確認する。
  it('keeps earlier script content when the required roster changes', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    run(plan);
    const firstPath = emittedScriptPath();
    const firstScript = readFileSync(firstPath, 'utf8');
    writeFileSync(
      plan,
      JSON.stringify(localPlan({ effort: 'medium' })),
      'utf8',
    );
    run(plan);
    const secondPath = emittedScriptPath();
    expect(secondPath).not.toBe(firstPath);
    expect(readFileSync(firstPath, 'utf8')).toBe(firstScript);
    expect(readFileSync(secondPath, 'utf8')).not.toBe(firstScript);
    run(plan);
    expect(emittedScriptPath()).toBe(secondPath);
  });

  // 【補足】プロンプトだけ、ワークツリーだけが違うスクリプトもすべて別パスになる（識別子にどちらも含まれる）ことを確認する。
  it('includes both prompts and the worktree pin in the script identity', () => {
    const plan = join(dir, 'plan.json');
    const first = buildReviewWorkflowScript(
      [{ key: '1a', prompt: 'first' }],
      '/tree-a',
    );
    const changedPrompt = buildReviewWorkflowScript(
      [{ key: '1a', prompt: 'second' }],
      '/tree-a',
    );
    const changedTree = buildReviewWorkflowScript(
      [{ key: '1a', prompt: 'first' }],
      '/tree-b',
    );
    const paths = [first, changedPrompt, changedTree].map((script) =>
      reviewWorkflowScriptPath(plan, script),
    );
    expect(new Set(paths).size).toBe(3);
  });

  it('names a script per plan, so concurrent reviews do not overwrite each other', () => {
    const a = join(dir, 'plan-a.json');
    const b = join(dir, 'plan-b.json');
    expect(reviewWorkflowScriptPath(a, 'script')).not.toBe(
      reviewWorkflowScriptPath(b, 'script'),
    );
    // A relative spelling of the same plan is the same script.
    // 同じ計画を相対パスで表しても同じスクリプトになる。
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(reviewWorkflowScriptPath('plan-a.json', 'script')).toBe(
        reviewWorkflowScriptPath(a, 'script'),
      );
    } finally {
      process.chdir(cwd);
    }
  });

  // The identity must survive canonical spellings of one file: on macOS the
  // same existing plan is `/var/...` and `/private/var/...` at once, and the
  // loader canonicalizes with realpath before it checks containment. A link
  // is the platform-neutral shape of that same divergence.
  // 同じファイルの別表記でも識別情報を維持する。
  // macOS では /var/... と /private/var/... が同じ既存の計画を指し、読み込み側はルート内かの検査前に realpath で正規化する。
  // リンクを使って同じ表記差を環境を問わず確認する。
  it('names an existing plan one script however the path is spelled', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    const alias = join(dir, 'alias.json');
    symlinkSync(plan, alias);
    expect(reviewWorkflowScriptPath(alias, 'script')).toBe(
      reviewWorkflowScriptPath(plan, 'script'),
    );
  });

  // Every sibling review subcommand pins its cannot-read-the-plan guard at
  // handler level; this one is the same guard for this command's entry point.
  // 隣接するレビューサブコマンドは計画を読めない場合の検査をハンドラー単位で確かめている。
  // このコマンドの入り口でも同じ検査を行う。
  it('refuses an unreadable plan path before writing anything', () => {
    const plan = join(dir, 'missing-plan.json');
    expect(() => run(plan)).toThrow(/cannot read the plan/);
    expect(readRecordedPrompts(plan).size).toBe(0);
    expect(existsSync(reviewWorkflowsDir())).toBe(false);
  });

  // 【補足】--rules のファイルが読めない場合も、記録やディレクトリを作る前に失敗することを確認する。
  it('refuses an unreadable rules path before writing anything', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    expect(() =>
      (emitWorkflowCommand.handler as (a: unknown) => void)({
        plan,
        rules: join(dir, 'missing-rules.md'),
      }),
    ).toThrow(/cannot read the rules/);
    expect(readRecordedPrompts(plan).size).toBe(0);
    expect(existsSync(reviewWorkflowsDir())).toBe(false);
  });

  // 【補足】ここからは実際の yargs パーサーにコマンドを登録して解析させる。exitProcess(false) で
  // yargs がプロセスを終了させないようにし、parseAsync() の Promise の reject として例外を受け取る。
  // バッチのマニフェストにはルールが記録済みなので、--rules との併用は矛盾として拒否される。
  it('rejects --rules with --batch before building or writing anything', async () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    await expect(async () =>
      yargs([
        'emit-workflow',
        '--plan',
        plan,
        '--batch',
        join(dir, 'batch.json'),
        '--rules',
        join(dir, 'rules.md'),
      ])
        .command(emitWorkflowCommand)
        .exitProcess(false)
        .parseAsync(),
    ).rejects.toThrow(/--rules cannot be combined with --batch/);
    expect(readRecordedPrompts(plan).size).toBe(0);
    expect(existsSync(reviewWorkflowsDir())).toBe(false);
  });

  // 【補足】--batch で選んだマニフェスト（lib/workflow-batch.ts の createWorkflowBatch() で作成）だけを結合し、
  // 記録済みプロンプトを一字一句そのまま（バッククォート・バックスラッシュ・${...} を含めて）使うことを確認する。
  // buildLaunchOverride で例外を投げるようにして、バッチ経路ではプロンプトを再生成しないことも保証している。
  // 選ばれていない過去の記録（HISTORICAL-PROMPT）は含まれず、マニフェストを変えると別スクリプトになる。
  it('combines exactly the selected manifests with verbatim prompts and the plan worktree', async () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(
      plan,
      JSON.stringify(localPlan({ worktreePath: '/review-tree' })),
      'utf8',
    );
    const agents = [
      {
        key: 'verify--round-1--abc',
        prompt: 'verify `quoted` \\ "finding"\nverbatim',
      },
      { key: 'reverse-audit--round-2', prompt: 'audit next wave ${literal}' },
    ];
    recordPrompt(plan, 'reverse-audit--round-1', 'HISTORICAL-PROMPT');
    const manifests = agents.map((agent, i) => {
      recordPrompt(plan, agent.key, agent.prompt);
      const manifest = join(dir, `wave-${i}.json`);
      writeFileSync(
        manifest,
        JSON.stringify(createWorkflowBatch(plan, [agent.key])),
      );
      return manifest;
    });
    mocks.buildLaunchOverride = () => {
      throw new Error('a selected batch must never rebuild its prompts');
    };
    await yargs(['emit-workflow', '--plan', plan, '--batch', ...manifests])
      .command(emitWorkflowCommand)
      .exitProcess(false)
      .parseAsync();
    const script = readFileSync(emittedScriptPath(), 'utf8');
    expect(script).toBe(buildReviewWorkflowScript(agents, '/review-tree'));
    expect(script).not.toContain('HISTORICAL-PROMPT');
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('2 agents required.'),
    );
    const firstPath = emittedScriptPath();
    await yargs(['emit-workflow', '--plan', plan, '--batch', manifests[1]])
      .command(emitWorkflowCommand)
      .exitProcess(false)
      .parseAsync();
    expect(emittedScriptPath()).not.toBe(firstPath);
    expect(readFileSync(firstPath, 'utf8')).toBe(script);
    expect(readFileSync(emittedScriptPath(), 'utf8')).toBe(
      buildReviewWorkflowScript([agents[1]], '/review-tree'),
    );
  });

  it('emits a one-agent workflow for a fix-audit manifest, with no worktree pin', async () => {
    // Step 6B dispatches the fix auditor through the same machinery as
    // every other recorded wave: one manifest, one foreground workflow.
    // Its plan is a local/file one, which carries no `worktreePath`, so
    // the child must not be pinned to a review tree — the audit reads the
    // working tree the fix was applied in.
    // ステップ 6B は他の記録対象の担当グループと同じく、1 つのマニフェストとフォアグラウンドのワークフローで修正監査を起動する。
    // ローカルまたはファイル単位の計画には worktreePath がないので、子の作業先を専用ワークツリーに固定せず、修正を適用した作業ツリーを読む。
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    const key = 'fix-audit--9dace1f6b360';
    const prompt = 'You are review agent `fix-audit`\nverbatim';
    recordPrompt(plan, key, prompt);
    const manifest = join(dir, 'fix-audit.json');
    writeFileSync(manifest, JSON.stringify(createWorkflowBatch(plan, [key])));
    mocks.buildLaunchOverride = () => {
      throw new Error('a selected batch must never rebuild its prompts');
    };
    await yargs(['emit-workflow', '--plan', plan, '--batch', manifest])
      .command(emitWorkflowCommand)
      .exitProcess(false)
      .parseAsync();
    expect(readFileSync(emittedScriptPath(), 'utf8')).toBe(
      buildReviewWorkflowScript([{ key, prompt }], undefined),
    );
    expect(mocks.writeStdoutLine).toHaveBeenCalledWith(
      expect.stringContaining('1 agents required.'),
    );
  });

  // 【補足】マニフェスト作成後にプロンプト記録が空に書き換えられた場合、記録の不整合として拒否し、
  // ディレクトリも標準出力も作らないことを確認する（古い・改変された指示で担当者を起動しないため）。
  it('rejects empty batch records before writing a workflow', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    recordPrompt(plan, 'verify--round-1', 'prompt');
    const manifest = join(dir, 'wave.json');
    writeFileSync(
      manifest,
      JSON.stringify(createWorkflowBatch(plan, ['verify--round-1'])),
    );
    recordPrompt(plan, 'verify--round-1', '');
    expect(() =>
      (emitWorkflowCommand.handler as (a: unknown) => void)({
        plan,
        batch: [manifest],
      }),
    ).toThrow(/missing, stale or changed prompt/);
    expect(existsSync(reviewWorkflowsDir())).toBe(false);
    expect(mocks.writeStdoutLine).not.toHaveBeenCalled();
  });

  // 【補足】値なしの --batch を「未指定」と誤解して初期構成を出してしまわないことを確認する。
  it('rejects --batch without a manifest instead of emitting the initial roster', async () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    await expect(async () =>
      yargs(['emit-workflow', '--plan', plan, '--batch'])
        .command(emitWorkflowCommand)
        .exitProcess(false)
        .parseAsync(),
    ).rejects.toThrow();
    expect(readRecordedPrompts(plan).size).toBe(0);
    expect(existsSync(reviewWorkflowsDir())).toBe(false);
  });

  // 【補足】ハンドラー経由でも --rules の内容がレビュー担当全員の指示書に入ることを確認する（上の buildFanOutRoster 直呼びの版の補完）。
  it('threads --rules through the handler into every reviewing brief', () => {
    const plan = join(dir, 'plan.json');
    writeFileSync(plan, JSON.stringify(localPlan()), 'utf8');
    const rulesPath = join(dir, 'rules.md');
    writeFileSync(
      rulesPath,
      'RULE: every brief must carry this — MARKER-rules-7c1e',
      'utf8',
    );

    (emitWorkflowCommand.handler as (a: unknown) => void)({
      plan,
      rules: rulesPath,
    });

    expect(existsSync(emittedScriptPath())).toBe(true);
    const keys = [...readRecordedPrompts(plan).keys()];
    // Agent 7 runs deterministic build and test commands, not a review, so
    // its brief carries no rules; every reviewing role's does.
    // 担当者 7 が行うのは決められたビルドとテストで、コードレビューではない。
    // その指示書にはレビュールールを付けず、実際にレビューする全担当者の指示書に付ける。
    const reviewing = keys.filter((key) => key !== '7');
    expect(reviewing.length).toBeGreaterThan(1);
    for (const key of reviewing) {
      expect(readFileSync(briefPath(plan, key), 'utf8')).toContain(
        'MARKER-rules-7c1e',
      );
    }
  });
});

describe('emit-workflow — residue parity with the hand-launched path', () => {
  // The live #9207 shape: a shared review worktree carrying a modified file
  // and a probe no commit contains. A REAL linked worktree, because the
  // probe's identity gate fails closed for anything else — a bare repo
  // fixture could not measure the healthy path.
  // #9207 で実際に生じた状態。
  // 共有のレビュー用ワークツリーに変更済みファイルと、どのコミットにもない検査用ファイルがある。
  // 正規のリンクされたワークツリー以外では識別検査が拒否するため、ベアリポジトリのフィクスチャでは正常な測定経路を検証できない。
  let repo: string;
  let tree: string;
  let headSha: string;
  let dir: string;
  let planPath: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

  // 【補足】isolateHostGitConfig() は開発者の ~/.gitconfig 等の影響を受けないよう git の設定を隔離する
  // テスト用ヘルパー（lib/test-utils.ts）。本物の git リポジトリとリンクされたワークツリーを作り、
  // そのワークツリーで a.ts を変更し、未追跡の検査用ファイルを置いて「汚れた」状態にする。
  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = mkdtempSync(join(tmpdir(), 'emit-wf-residue-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repo });
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'head'], { cwd: repo });
    // Every worktree-mode fetch records the fetched head sha in the plan,
    // and the residue probe fails closed without a usable one — so the
    // fixture anchors like a real plan.
    // ワークツリーを使う取得はすべて先端 SHA を計画に記録し、有効な SHA がないと残留変更の検査は成功扱いにしない。
    // テストも実際の計画と同じように基準点を設定する。
    headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    tree = join(repo, '.qwen', 'tmp', 'review-wt');
    mkdirSync(dirname(tree), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--detach', '-q', tree, 'HEAD'], {
      cwd: repo,
    });
    writeFileSync(join(tree, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(tree, '__probe__.test.ts'), 'it("x", () => {});');

    dir = mkdtempSync(join(tmpdir(), 'emit-wf-'));
    planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify(localPlan({ worktreePath: tree, fetchedSha: headSha })),
      'utf8',
    );
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  // The hand-launched path probes the worktree and threads what it finds
  // into every build; this command goes through the same `buildLaunch`, so
  // a dirty tree must change both sides identically. Compared on the
  // BRIEFS, not the launch prompts: the residue block is evidence for the
  // agent reading the brief, and the launch prompt only points at it — a
  // prompt-level comparison passes with the block silently dropped.
  // 手動起動はワークツリーを検査し、その結果をすべての起動準備に渡す。
  // このコマンドも buildLaunch を使うので、同じ変更が残っていれば同じ結果になる必要がある。
  // 比較するのは起動プロンプトでなく指示書。
  // 残留変更の証拠は実際に読む指示書に入り、起動プロンプトは指示書を指すだけなので、プロンプトだけを比べると証拠が消えても分からない。
  it('bakes the same residue evidence the hand-launched roster would', () => {
    const plan = localPlan({ worktreePath: tree, fetchedSha: headSha });
    const residue = worktreeResidue(tree, RESIDUE_PATH_CAP, headSha);
    expect(residue.paths.length).toBeGreaterThan(0);

    const agents = buildFanOutRoster(plan, planPath);
    const workflowBriefs = new Map(
      agents.map((a) => [
        a.key,
        readFileSync(briefPath(planPath, a.key), 'utf8'),
      ]),
    );

    for (const req of requiredAgents(plan as unknown as RosterPlan)) {
      // The rebuild the hand-launched path does: `agent-prompt`'s handler
      // probes the tree and threads the result into every build.
      // 手動起動側の再構築。
      // agent-prompt のハンドラーはツリーを検査し、その結果をすべての起動準備に渡す。
      buildLaunch(
        plan,
        planPath,
        req.role === 'chunk'
          ? { chunk: req.chunk }
          : { role: req.role as never, file: req.file },
        undefined,
        residue,
      );
      expect(workflowBriefs.get(req.key)).toBe(
        readFileSync(briefPath(planPath, req.key), 'utf8'),
      );
    }
    // The fixture IS dirty, so the paragraph must actually be present — a
    // clean tree would let the byte comparison pass vacuously.
    // フィクスチャには実際に変更が残っているので、その説明段落が必要。
    // クリーンなツリー同士なら、該当段落がなくてもバイト比較が通ってしまう。
    for (const brief of workflowBriefs.values()) {
      expect(brief).toContain(
        'These paths differ from the commit under review',
      );
    }
  });

  // The orchestrator's only notice that the tree it is about to dispatch
  // against is not the commit the plan says it is. The hand-launched path
  // prints it; this command owes the same.
  // これから担当者に渡すツリーが計画のコミットと異なることを、取りまとめ役に知らせる唯一の表示。
  // 手動起動と同様、このコマンドでも表示する。
  it('warns on stderr like the hand-launched path, naming the dirty paths', () => {
    buildFanOutRoster(
      localPlan({ worktreePath: tree, fetchedSha: headSha }),
      planPath,
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'the review worktree carries changes its commit does not',
      ),
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('a.ts'),
    );
  });

  // 【補足】ワークツリーでないパスを渡すと残留変更を測定できない（unmeasured）。その場合も
  // 「クリーン」とはみなさず警告を出すことを確認する（検査失敗を成功扱いにしない fail closed の考え方）。
  it('warns that an unmeasured tree is not a clean one', () => {
    buildFanOutRoster(
      localPlan({
        worktreePath: join(dir, 'not-a-worktree'),
        fetchedSha: headSha,
      }),
      planPath,
    );
    expect(mocks.writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'could not measure whether the review worktree is clean',
      ),
    );
  });

  // The two warnings above name the unhealthy states only — the healthy
  // run, the common case, is silence. A regression that warned on every
  // worktree review would pass both of them and fail here.
  // 上の 2 つの警告は問題がある場合だけに出し、通常の正常な実行では出さない。
  // 全ワークツリーに警告する実装でも上のテストだけなら通るので、ここで検出する。
  it('stays silent on a measured-clean worktree', () => {
    const cleanTree = join(repo, '.qwen', 'tmp', 'review-wt-clean');
    mkdirSync(dirname(cleanTree), { recursive: true });
    execFileSync(
      'git',
      ['worktree', 'add', '--detach', '-q', cleanTree, 'HEAD'],
      { cwd: repo },
    );
    // The fixture must be measured-clean, or the silence proves nothing:
    // an unmeasured tree warns, and a probe that never ran is silent too.
    // 変更なしと実際に測定した状態をフィクスチャで作る。
    // 未測定なら警告対象だが、検査自体を呼ばなかった場合も何も出力されず、出力がないことだけでは確認にならない。
    const residue = worktreeResidue(cleanTree, RESIDUE_PATH_CAP, headSha);
    expect(residue.paths).toEqual([]);
    expect(residue.unmeasured).toBeUndefined();

    buildFanOutRoster(
      localPlan({ worktreePath: cleanTree, fetchedSha: headSha }),
      planPath,
    );
    expect(mocks.writeStderrLine).not.toHaveBeenCalled();
  });
});
