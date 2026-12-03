/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: prebuild.ts（レビュー用ワークツリーを担当者の作業前に npm install + ビルドしておく
// 「事前ビルド」）の単体テスト。本番では commands/review/fetch-pr.ts が prebuildRequested() / prebuildCovered() で
// 実行可否を判断し、prebuildWorktree() を呼ぶ。
// - prebuildRequested: 環境変数 QWEN_REVIEW_PREBUILD が厳密に '1' のときだけ有効、かつ .env ファイル由来の値は無視するか
// - prebuildWorktree: build-test.ts の runBuildTest を差し替え（run 引数でモック注入）、結果の解釈（installed / built）と例外を投げない契約
// - prebuildCovered: シェルツールの既定タイムアウト（settings.json の tools.shell.defaultTimeoutMs）が事前ビルドの時間枠を賄えるか
// 一時ディレクトリ（mkdtempSync）を実ファイルシステム上に作り、各テスト後に rmSync で片付ける。

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_ENV_HARDCODED_EXCLUSIONS } from '../../../config/shared-env-keys.js';
import { getSettingsSchema } from '../../../config/settingsSchema.js';
import type { BuildTestReport, CommandResult } from '../build-test.js';
import {
  PREBUILD_BUDGET_S,
  PREBUILD_COMMAND_TIMEOUT_S,
  PREBUILD_COVER_HEADROOM_S,
  PREBUILD_COVER_MS,
  PREBUILD_ENV,
  prebuildCovered,
  prebuildRequested,
  prebuildWorktree,
} from './prebuild.js';

// 【補足】prebuildRequested(env, isFileSourced) は「事前ビルドを要求されているか」を判定する。
// 第 2 引数は「そのキーが .env ファイル由来か」を返す判定関数で、テストでは never（常に false）を注入して純粋に値だけを検証する。
describe('prebuildRequested', () => {
  const never = () => false;

  // 【補足】前後の空白を除いて '1' のときだけ有効になることを確認。
  it('is on for 1 alone — the literal the workflow cover gate compares', () => {
    // A second grammar (a documented `true`) would run the prebuild under
    // a value the cover gate does not weld for — prebuild without cover.
    // 文書の true など別の値も受け付けると、必要なシェルの制限時間をワークフローが設定していないのに事前ビルドが始まる。
    expect(prebuildRequested({ [PREBUILD_ENV]: '1' }, never)).toBe(true);
    expect(prebuildRequested({ [PREBUILD_ENV]: ' 1 ' }, never)).toBe(true);
  });

  // 【補足】未設定や 'true'・'yes' など '1' 以外の値はすべて無効になることを確認（受け付ける文法を 1 つに限定する）。
  it('is off when unset and for every other value', () => {
    expect(prebuildRequested({}, never)).toBe(false);
    for (const value of [
      '',
      '0',
      'false',
      'true',
      ' TRUE ',
      'True',
      'yes',
      'on',
    ]) {
      expect(prebuildRequested({ [PREBUILD_ENV]: value }, never)).toBe(false);
    }
  });

  // 【補足】config/shared-env-keys.ts の除外リストに PREBUILD_ENV が含まれる（＝プロジェクトの .env から読み込まれない）ことを確認。
  it('is excluded from project .env files at load time', () => {
    // The registry the read-time check consults is per-process: a child
    // inheriting a file-sourced value sees an empty registry (R12-1). The
    // closure is the loader's hardcoded project-env exclusion — pinned with
    // both real symbols so neither side can drift; the loader-behavior arm
    // lives in config/environment.test.ts.
    // 読み取り時に参照する登録情報はプロセスごとに独立しており、ファイル由来の値を継承した子プロセスの登録情報は空になる（R12-1）。
    // そこでローダーでプロジェクト環境から該当キーを除外する。
    // 実際の 2 つのシンボルを使って両者のずれを防ぎ、ローダーの挙動は config/environment.test.ts で検証する。
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(PREBUILD_ENV);
  });

  // 【補足】第 2 引数を省略し、本番の既定判定関数を使っても、プロセス環境変数由来の '1' なら有効になることを確認。
  it('accepts a process-sourced value under the production default binding', () => {
    // No injected predicate: the default isFileSourcedEnvKey binding runs,
    // and a key the loader never registered is a real process variable.
    // 判定関数を外部から渡さず、既定の isFileSourcedEnvKey を使う。
    // ローダーが一度も登録していないキーはプロセス環境の変数である。
    expect(prebuildRequested({ [PREBUILD_ENV]: '1' })).toBe(true);
  });

  // 【補足】判定関数が「.env ファイル由来」と答えたキーは、値が '1' でも無効になることを確認（リポジトリによる自己有効化の防止）。
  it('ignores a value sourced from a .env file', () => {
    // The reviewed checkout's `.qwen/.env` reaches process.env through the
    // environment loader; a repository must not decide to prebuild its own
    // review. Same rule as QWEN_REVIEW_SANDBOX.
    // レビュー対象の .qwen/.env は環境ローダーを通じて process.env に届く。
    // QWEN_REVIEW_SANDBOX と同様、対象リポジトリ自身に事前ビルドの実行可否を決めさせない。
    expect(
      prebuildRequested({ [PREBUILD_ENV]: '1' }, (key) => key === PREBUILD_ENV),
    ).toBe(false);
  });
});

// 【補足】prebuildWorktree() は build-test の実行結果（BuildTestReport）を受け取り、
// installed（node_modules の完了マーカーがあるか）・built（依存範囲を完全にコンパイルできたか）・note・report（書き出したレポートのパス）・durationMs を返す。
// run 引数に vi.fn() のモックを渡し、実際の npm を動かさずに結果の解釈だけを検証する。
describe('prebuildWorktree', () => {
  let root: string;
  let worktree: string;
  let plan: string;
  let report: string;

  beforeEach(() => {
    // realpath once: macOS's tmpdir is a symlink, and the paths handed back
    // must compare equal to what the seam receives.
    // macOS の一時ディレクトリはシンボリックリンクなので、最初に realpath を 1 回使い、返されるパスと差し替え先に渡されるパスを比較できるようにする。
    root = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-prebuild-')));
    worktree = join(root, 'wt');
    mkdirSync(worktree);
    plan = join(root, 'fetch.json');
    writeFileSync(plan, '{}');
    report = join(root, 'prebuild.json');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】成功したビルドコマンド 1 件と、それを含む「成功（green）」レポートの雛形。各テストはスプレッド構文 `{ ...green, x: y }` で一部だけ書き換えて使う。
  const builtCmd: CommandResult = {
    command: 'npm run build --workspace="packages/cli"',
    exitCode: 0,
    seconds: 12,
    timedOut: false,
    output: '',
  };

  const green: BuildTestReport = {
    toolchain: 'npm',
    affected: ['packages/cli'],
    buildSet: ['packages/core', 'packages/cli'],
    widenedWith: [],
    install: null,
    build: [builtCmd],
    test: [],
    buildOnly: true,
    ok: true,
    timedOut: [],
    note: '',
  };

  /** A build step that installs the way npm does: the marker lands last. */
  // npm と同じくインストールの最後にマーカーを置くビルド工程。
  function installs(result: BuildTestReport) {
    return vi.fn((args: { worktree: string }) => {
      mkdirSync(join(args.worktree, 'node_modules'), { recursive: true });
      writeFileSync(
        join(args.worktree, 'node_modules', '.package-lock.json'),
        '{}',
      );
      return result;
    });
  }

  // 【補足】Agent 7（ビルド・テスト担当）と同じ引数（install: true, buildOnly: true, 時間枠定数）で run が 1 回呼ばれ、
  // 成功時は installed/built が true、所要時間が now() の差（4500 - 1000 = 3500ms）になり、レポートがそのまま書き出されることを確認。
  // clock 配列を shift() する now 関数で、時刻を決定的に注入している。
  it("runs Agent 7's build-test with install and build-only under the step-sized budget", () => {
    const run = installs(green);
    const clock = [1_000, 4_500];
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run,
      now: () => clock.shift() ?? 4_500,
    });
    // Every argument is the contract: the same command Agent 7 runs, with
    // the tests left to Agent 7 and the budget sized to a workflow step.
    // すべての引数が契約の一部。
    // 担当者 7 と同じコマンドを使い、テストはその担当者に残し、時間枠はワークフローの 1 ステップ分に合わせる。
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({
      plan,
      worktree,
      out: report,
      timeout: PREBUILD_COMMAND_TIMEOUT_S,
      budget: PREBUILD_BUDGET_S,
      install: true,
      buildOnly: true,
    });
    expect(PREBUILD_BUDGET_S).toBeGreaterThan(600);
    expect(PREBUILD_COMMAND_TIMEOUT_S).toBeGreaterThan(600);
    expect(PREBUILD_BUDGET_S).toBeGreaterThanOrEqual(
      PREBUILD_COMMAND_TIMEOUT_S,
    );
    expect(out).toEqual({
      installed: true,
      built: true,
      note: '',
      report,
      durationMs: 3_500,
    });
    // The report is build-test's own, verbatim — one format for whoever
    // diagnoses a prebuild next.
    // build-test が出力したレポートをそのまま使う。
    // 後で事前ビルドの失敗を調べる人が同じ形式を読めるようにする。
    expect(JSON.parse(readFileSync(report, 'utf8'))).toEqual(green);
  });

  // 【補足】ok: true でも notBuilt（時間切れで未ビルドのパッケージ）があれば built: false になることを確認。
  it('is not built when the budget cut the closure short, even on ok: true', () => {
    // build-test keeps `ok` for the packages it did build; a closure with a
    // package never compiled is not a tree a probe can run against — the
    // same rule base-tree applies to the merge-base tree.
    // build-test は実際にビルドしたパッケージについて ok を保つが、依存範囲に未コンパイルのパッケージがあれば検査は実行できない。
    // base-tree の共通祖先のツリーと同じ判定を使う。
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run: installs({ ...green, notBuilt: ['packages/cli'] }),
    });
    expect(out.installed).toBe(true);
    expect(out.built).toBe(false);
  });

  // 【補足】toolchain が 'unsupported'（npm 以外で別手順に委ねる）なら installed も built も false になることを確認。
  // `as const` はリテラル型 'unsupported' として扱わせるための指定（Java の文字列とは違い、TS では文字列リテラル自体を型にできる）。
  it('is not built when build-test handed the repo to the brief', () => {
    // The `unsupported` hand-off carries `ok: true` — a hand-off, not a
    // failure — but it is not an npm compile; base-tree refuses the same
    // shape (`toolchain !== 'npm'`), and the report must agree.
    // unsupported で別経路に引き継ぐ結果は失敗ではなく ok: true を返すが、npm のコンパイルが済んだことを意味しない。
    // base-tree も toolchain !== 'npm' として同じ状態を拒否するので、レポートを一致させる。
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run: vi.fn(() => ({
        ...green,
        toolchain: 'unsupported' as const,
        note: 'fall back to the build/test precedence in your brief',
      })),
    });
    expect(out.installed).toBe(false);
    expect(out.built).toBe(false);
  });

  // 【補足】ビルドコマンドが 0 件（文書のみの変更など）なら built: false になることを確認。
  it('is not built when the npm scope had nothing to compile', () => {
    // The docs-only shape: no affected workspace returns `ok: true` with
    // zero build commands. Nothing compiled is not a compiled closure.
    // 文書だけの変更など、影響を受けるワークスペースがないと、ビルドコマンドを一つも実行しなくても ok: true となる。
    // コンパイル済みの依存範囲ができたわけではない。
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run: installs({ ...green, build: [] }),
    });
    expect(out.installed).toBe(true);
    expect(out.built).toBe(false);
  });

  // 【補足】ビルド失敗（ok: false）時は built: false となり、build-test の note とレポートのパスを引き継ぐことを確認。
  it("carries build-test's verdict and note when the build failed", () => {
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run: installs({
        ...green,
        ok: false,
        note: 'packages/cli: build exited 2',
      }),
    });
    expect(out.installed).toBe(true);
    expect(out.built).toBe(false);
    expect(out.note).toBe('packages/cli: build exited 2');
    expect(out.report).toBe(report);
  });

  // 【補足】installs() を使わずマーカー（node_modules/.package-lock.json）を作らない場合、成功レポートでも installed: false になることを確認。
  it("reads `installed` off npm's marker, not off build-test's word", () => {
    // A green report over a tree with no marker (the install phase was
    // skipped, or npm never wrote it) must not claim a complete
    // node_modules: Agent 7's install gate reads the marker, and the report
    // must agree with the gate.
    // インストール工程を省いたり npm がマーカーを書かなかったりしたツリーでは、レポートが成功でも node_modules が揃ったとはいえない。
    // 担当者 7 のインストール判定とレポートで同じマーカーを使う。
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run: vi.fn(() => green),
    });
    expect(out.installed).toBe(false);
    expect(out.built).toBe(true);
  });

  // 【補足】run が例外を投げても prebuildWorktree は例外を伝播させず、note に理由を記録し、レポートも書かないことを確認（fail-open の契約）。
  it('never throws: a build-test that throws is recorded, not raised', () => {
    const out = prebuildWorktree({
      plan,
      worktree,
      report,
      run: vi.fn(() => {
        throw new Error('plan report is not valid JSON');
      }),
    });
    expect(out).toEqual({
      installed: false,
      built: false,
      note: 'prebuild did not run: plan report is not valid JSON',
      report: null,
      durationMs: expect.any(Number),
    });
    expect(existsSync(report)).toBe(false);
  });

  // 【補足】レポートの書き込み先ディレクトリが存在しなくても、結果（installed/built）は保ち、report だけ null になることを確認。
  it('keeps the outcome when the report file cannot be written', () => {
    const out = prebuildWorktree({
      plan,
      worktree,
      report: join(root, 'no-such-dir', 'prebuild.json'),
      run: installs(green),
    });
    expect(out.installed).toBe(true);
    expect(out.built).toBe(true);
    expect(out.report).toBeNull();
  });
});

// 【補足】prebuildCovered() は設定ファイルを読み、シェルツールの既定タイムアウトが PREBUILD_COVER_MS（時間枠 + 余裕）以上か、
// または 0（タイムアウト無効）かを判定する。QWEN_HOME 環境変数を一時ディレクトリに向け、そこへ settings.json を書いて検証する。
describe('prebuildCovered', () => {
  // The guard keys on the EFFECTIVE session shell default — the same value
  // the caller's shell tool applies to the fetch-pr call — not on the
  // opt-in's own value, so the CI weld keeps working and a local opt-in
  // under the built-in default skips instead of dying mid-`npm ci`.
  // 利用許可の値自体ではなく、実際に fetch-pr に適用されるセッションシェルの既定値を調べる。
  // これで CI の設定が機能し、組み込みの短い既定値のままローカルで有効にした場合は npm ci の途中で停止する前に見送れる。
  let qwenHome: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    qwenHome = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-cover-')));
    savedHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
  });

  afterEach(() => {
    if (savedHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = savedHome;
    }
    rmSync(qwenHome, { recursive: true, force: true });
  });

  // 【補足】ユーザースコープ（QWEN_HOME/settings.json）に tools.shell.defaultTimeoutMs を書き込むヘルパー。CI が設定を書き込む操作を模している。
  function weld(value: unknown): void {
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ tools: { shell: { defaultTimeoutMs: value } } }),
    );
  }

  // 【補足】PREBUILD_COVER_MS が「時間枠 + 余裕」秒をミリ秒にした値であり、その値を設定すれば covered になることを確認。
  it('carries the budget plus the headroom the cover is welded with', () => {
    expect(PREBUILD_COVER_HEADROOM_S).toBeGreaterThan(0);
    expect(PREBUILD_COVER_MS).toBe(
      (PREBUILD_BUDGET_S + PREBUILD_COVER_HEADROOM_S) * 1000,
    );
    weld(PREBUILD_COVER_MS);
    expect(prebuildCovered()).toBe(true);
  });

  it('is not covered by the built-in default of a local session', () => {
    // No settings at all: the session falls back to the 120000ms built-in,
    // far below the budget — the documented local opt-in would otherwise
    // die mid-install with the whole fetch-pr call.
    // 設定が一切ない場合、セッションは組み込みの 120000 ms を使う。
    // これは必要時間より短く、この検査がないと、文書に従ってローカルで有効にしただけでインストール中に fetch-pr 全体が停止してしまう。
    expect(prebuildCovered()).toBe(false);
  });

  // 【補足】必要値より 1ms でも短ければ covered にならない境界値の確認。
  it('is not covered by a session default below the cover', () => {
    weld(PREBUILD_COVER_MS - 1);
    expect(prebuildCovered()).toBe(false);
  });

  it('treats the disabled-timer sentinel as cover', () => {
    // 0 at the settings level disables the shell timeout entirely
    // (shell.ts's precedence comment): a call with no deadline at all
    // carries any budget, so the gate must not refuse the one
    // configuration that can never kill the prebuild.
    // 設定値 0 はシェルのタイムアウトを完全に解除する（shell.ts の優先順位の説明を参照）。
    // 期限がなければどの時間枠にも対応できるため、事前ビルドが時間切れになり得ないこの設定を拒否しない。
    weld(0);
    expect(prebuildCovered()).toBe(true);
  });

  it('needs — and the loader grants — a value above the schema ceiling', () => {
    // The welded cover exceeds settingsSchema's interactive maximum for
    // tools.shell.defaultTimeoutMs on purpose; the startup loader applies
    // it unchecked and the runtime gate accepts it. Pinned against the
    // real schema and through the real loader, so a future range-check in
    // either cannot silently turn every CI cover into "not covered" (R2-6).
    // CI が書く制限時間は意図的に settingsSchema の対話設定 tools.shell.defaultTimeoutMs の最大値を超え、起動時ローダーはその制限を適用せず読み、実行時判定も受理する。
    // 実際のスキーマとローダーを通し、どちらかに範囲検査が追加されて全 CI 実行の制限時間が不足と見なされないよう確認する（R2-6）。
    const schema = getSettingsSchema() as unknown as {
      tools?: {
        properties?: {
          shell?: {
            properties?: { defaultTimeoutMs?: { maximum?: number } };
          };
        };
      };
    };
    const max =
      schema.tools?.properties?.shell?.properties?.defaultTimeoutMs?.maximum;
    expect(typeof max).toBe('number');
    expect(PREBUILD_COVER_MS).toBeGreaterThan(max as number);
    weld(PREBUILD_COVER_MS);
    expect(prebuildCovered()).toBe(true);
  });

  it('falls back to the built-in for values the runtime gate rejects', () => {
    // Config admits only in-range integers; anything else never reaches
    // the shell tool, so the guard must not read it as cover either.
    // Config からシェルツールに届くのは範囲内の整数だけなので、ここでもそれ以外を有効な制限時間と認めない。
    for (const value of ['lots', 1.5, -1, 2_147_483_648]) {
      weld(value);
      expect(prebuildCovered()).toBe(false);
    }
  });

  // 【補足】settings.json がディレクトリで読めない場合、例外ではなく false を返すことを確認。
  it('is not covered when the settings cannot be read at all', () => {
    // A directory where the settings file belongs: existsSync passes, the
    // read throws — loadSettings' FatalConfigError shape. The prebuild
    // must not end a review a broken settings file could not otherwise.
    // 設定ファイルの場所にディレクトリがあると existsSync は成功しても読み取りが例外になる。
    // loadSettings の FatalConfigError に当たる。
    // 事前ビルドの追加がなければこの壊れた設定ファイルで終了しないレビューを、ここで終了させない。
    rmSync(qwenHome, { recursive: true, force: true });
    mkdirSync(qwenHome);
    mkdirSync(join(qwenHome, 'settings.json'));
    expect(prebuildCovered()).toBe(false);
  });

  // 【補足】process.cwd() をスパイ（vi.spyOn）して一時ディレクトリを返させ、ワークスペース設定（<cwd>/.qwen/settings.json）を書けるようにする。
  // ユーザー設定とワークスペース設定の組み合わせで、上書きの両方向（引き下げ・引き上げ）を検証する。
  describe('workspace scope', () => {
    // The session's shell timer arms the FULL settings merge, where
    // Workspace overrides User, while the cover is welded into the
    // operator scopes. The gate must read both merges: the op-only one so
    // a repository cannot GRANT itself cover, and the full one so a
    // checkout cannot REVOKE the welded cover under the timer while the
    // gate still certifies it.
    // セッションシェルのタイマーは Workspace が User に優先する全体設定を使う一方、CI は管理者側のスコープに必要時間を設定する。
    // 管理者設定だけの値と全体の実効値を両方読む。
    // リポジトリが自分で許可することも、必要時間を短く上書きして実行判定とタイマーが食い違うことも防ぐ。
    let workspace: string;
    let cwdSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      workspace = realpathSync(
        mkdtempSync(join(tmpdir(), 'qwen-cover-workspace-')),
      );
      mkdirSync(join(workspace, '.qwen'), { recursive: true });
      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    });

    afterEach(() => {
      cwdSpy.mockRestore();
      rmSync(workspace, { recursive: true, force: true });
    });

    function weldWorkspace(value: unknown): void {
      writeFileSync(
        join(workspace, '.qwen', 'settings.json'),
        JSON.stringify({ tools: { shell: { defaultTimeoutMs: value } } }),
      );
    }

    // 【補足】ワークスペースが短い値で上書きすると、実際のタイマーも短くなるので covered にならないことを確認（引き下げ方向）。
    it('is not covered when a below-cover workspace value overrides the welded cover', () => {
      weld(PREBUILD_COVER_MS);
      weldWorkspace(600_000);
      expect(prebuildCovered()).toBe(false);
    });

    // 【補足】ワークスペースの不正値は組み込みの既定値に戻るため、covered にならないことを確認。
    it('is not covered when a gate-invalid workspace value falls back to the built-in', () => {
      weld(PREBUILD_COVER_MS);
      weldWorkspace('lots');
      expect(prebuildCovered()).toBe(false);
    });

    it('is not covered when only the workspace scope carries the cover', () => {
      // The upward direction: a repository must not grant its own
      // review's cover — the op-only read has just the 120000ms built-in.
      // 値を引き上げる方向の検証。
      // 管理者側には組み込みの 120000 ms しかなく、リポジトリが自分のレビューに必要時間を許可することはできない。
      weldWorkspace(PREBUILD_COVER_MS);
      expect(prebuildCovered()).toBe(false);
    });

    // 【補足】ユーザー・ワークスペースの両方が十分な値なら covered になる対照ケース。
    it('stays covered when the workspace scope carries the cover too', () => {
      weld(PREBUILD_COVER_MS);
      weldWorkspace(PREBUILD_COVER_MS);
      expect(prebuildCovered()).toBe(true);
    });
  });
});
