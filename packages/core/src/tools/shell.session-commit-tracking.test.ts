/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Witness tests for issue #12460. `permissions/destructive-commands.ts` has
 * carried a session-commit registry (`registerSessionCommit` /
 * `isAmendOfSessionCommit` / `clearSessionCommits`) since the amend guard
 * landed, but nothing in production called `registerSessionCommit`: the
 * "commit was made by the agent in this session" exemption was unreachable
 * and Auto mode blocked *every* `git commit --amend`.
 *
 * Since #13570 the guard no longer reads the registry — every amend asks for
 * approval — so these rows now pin the *writer*: which commits the shell tool
 * attributes to this session. That attribution still drives the Co-authored-by
 * trailer and the git notes, and the registry stays a published export, so a
 * wrong registration is still a real defect even though it no longer lifts a
 * block.
 *
 * The rows cross the wiring layer, not the primitive (calling
 * `registerSessionCommit` directly was green before the fix): a real
 * `git commit` runs through `ShellToolInvocation.execute()` in a real temp
 * repo, then the registry is asked whether that HEAD was recorded. The fake
 * `ShellExecutionService` really runs commands via `spawnSync`, so
 * `getGitHeadBeforeCommand` / `getGitHead` see genuine HEADs, not stubbed SHAs.
 *
 * 日本語
 * issue #12460 の証人テスト（witness tests: 不具合が直ったことを実地で示すテスト）。
 * `permissions/destructive-commands.ts` は amend ガードが入ったときからセッション内コミットのレジストリ
 * （`registerSessionCommit` / `isAmendOfSessionCommit` / `clearSessionCommits`）を持っていたが、
 * 本番コードのどこからも `registerSessionCommit` が呼ばれていなかった。そのため「このセッションで
 * エージェントが作ったコミットなら免除」という例外には到達できず、Auto モードは*すべての*
 * `git commit --amend` をブロックしていた。
 *
 * #13570 以降、ガードはこのレジストリを読まなくなった（amend は毎回承認を求める）。そこでこれらのテストは
 * 今では*書き込み側*、つまり「シェルツールがどのコミットをこのセッションのものとして帰属させるか」を固定している。
 * この帰属は今も Co-authored-by トレーラーと git notes を決めており、レジストリも公開された export のままなので、
 * ブロック解除にはもう使われなくても、誤った登録は依然として本物の不具合である。
 *
 * テストはプリミティブ単体ではなく配線（wiring）層を通す（`registerSessionCommit` を直接呼ぶテストは
 * 修正前から成功していた）: 本物の一時リポジトリで本物の `git commit` を `ShellToolInvocation.execute()`
 * 経由で実行し、その後、その HEAD が記録されたかをレジストリに問い合わせる。偽の `ShellExecutionService` は
 * 実際に `spawnSync` でコマンドを実行するので、`getGitHeadBeforeCommand` / `getGitHead` が見るのは
 * スタブの SHA ではなく本物の HEAD である。
 *
 * 【補足】このファイルの役割: ShellTool（./shell.ts）が「このセッションで作られたコミット」を正しく判定して
 * レジストリに登録するかを、多様なコマンドの綴り（cd 連鎖、別リポジトリ、git -C、bash -c、失敗するコミット、
 * Ctrl+B でのバックグラウンド昇格など）で網羅的に検証する。
 * 判定の基本: 実行前の HEAD と実行後の HEAD を比べ、コマンドが「このリポジトリでのコミット」と静的に
 * 確定でき、かつ HEAD が実際に動いた場合だけ登録する。誤って登録すると、他人（ユーザー）のコミットに
 * Co-authored-by: Qwen-Coder が付くなどの帰属ミスにつながる。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Config } from '../config/config.js';
import { ApprovalMode, deriveApprovalModeConfig } from '../config/config.js';
import {
  getShellAbortReasonKind,
  isSignalTermination,
  type ShellExecutionConfig,
  type ShellExecutionResult,
  type ShellExecuteOptions,
} from '../services/shellExecutionService.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { ShellTool, ShellToolInvocation } from './shell.js';
import { ToolNames } from './tool-names.js';
import { evaluateAutoMode } from '../permissions/autoMode.js';
import {
  clearSessionCommits,
  isAmendOfSessionCommit,
} from '../permissions/destructive-commands.js';

// Runs the command for real in the requested cwd, shaped like
// `ShellExecutionService.execute`'s result: a seam only so the test does not
// need a loadable node-pty; no git state is faked.
// 要求された cwd で実際にコマンドを実行し、`ShellExecutionService.execute` の結果と同じ形で返す。
// これはテストが読み込み可能な node-pty を必要としないための差し替え口（seam）にすぎず、git の状態は何も偽装しない。
// 【補足】vi.hoisted() で作るのは、vi.mock() のファクトリがファイル先頭へ巻き上げられて先に実行されるため。
// 普通の const だとファクトリ実行時にまだ初期化されていない。
const realExecute = vi.hoisted(() => vi.fn());

// Spread the real module and override only the executor: a re-implemented
// `isSignalTermination` / `getShellAbortReasonKind` (twelve lines of
// `shell.test.ts`) drifts, since production reads `kind` as an *own* property
// in a try/catch so a prototype-only or throwing `kind` cannot reach the
// background branch, which a copy from memory misses. Still PTY-free:
// `utils/getPty.ts` imports only `./errors.js` at module level and loads
// `@lydell/node-pty` lazily inside `loadPty()`.
// 本物のモジュールを展開（spread）し、実行部分だけを上書きする: `isSignalTermination` /
// `getShellAbortReasonKind` を自前で作り直す（`shell.test.ts` の 12 行分）と本物からずれていく。本番コードは
// `kind` を try/catch の中で*自身の*プロパティとして読むので、プロトタイプにしか無い `kind` や例外を投げる
// `kind` がバックグラウンドの分岐に到達することは無いが、記憶から書き写したコピーはそれを見落とす。
// それでも PTY は不要: `utils/getPty.ts` はモジュールのトップレベルでは `./errors.js` しか import せず、
// `@lydell/node-pty` は `loadPty()` の中で遅延読み込みされる。
// 【補足】importOriginal() で本物のモジュールを取得し、ShellExecutionService だけを差し替える部分モック。
vi.mock('../services/shellExecutionService.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/shellExecutionService.js')
  >()),
  ShellExecutionService: { execute: realExecute },
}));

const AMEND_COMMAND = 'git commit --amend --no-edit';
const USER_PROMPT = 'please amend that commit';
const COMMIT_FEATURE = 'git add feature.txt && git commit -m "feature"';
// 【補足】initRepo() のオプション型。Partial<Record<K, string>> は「キー K がすべて省略可能な string」の
// オブジェクト型（Java でいえば全フィールドが null 可の設定クラス）。
type RepoOpts = Partial<
  Record<'email' | 'name' | 'seed' | 'subject' | 'config', string>
>;

// The fake executor spawns `/bin/bash -c`, absent on Windows: `spawnSync`
// would ENOENT, no commit would land, and the exemption rows would fail for
// reasons unrelated to the code under test. Gated like the repo's other
// real-bash suites (packages/cli/src/commands/review/drive.test.ts).
// 偽の実行部は `/bin/bash -c` を起動するが、Windows にはそれが無い: `spawnSync` が ENOENT になり、
// コミットが作られず、免除のテストが検証対象のコードとは無関係な理由で失敗してしまう。リポジトリ内の
// 他の本物の bash を使うスイート（packages/cli/src/commands/review/drive.test.ts）と同様にゲートしている。
describe.skipIf(process.platform === 'win32')(
  'ShellTool session commit tracking (issue #12460)',
  () => {
    let repoDir: string;
    let shellTool: ShellTool;
    let mockConfig: Config;
    let mockAbortSignal: AbortSignal;
    // true: the fake executor resolves the handle `promoted: true` (Ctrl+B)
    // and reports the settle via `postPromote.onSettle`; the command still
    // really runs.
    // true のとき: 偽の実行部はハンドルを `promoted: true`（Ctrl+B でバックグラウンドへ昇格）として解決し、
    // 終了（settle）を `postPromote.onSettle` で報告する。コマンド自体は実際に実行される。
    let simulatePromote = false;
    // true: the settle is captured in `firePromoteSettle` for the row to fire,
    // the shape of a real Ctrl+B promote of a still-running command and the
    // only one reaching registration via `promoteArtifacts.onSettleWired`
    // rather than the `settleQueued` drain.
    // true のとき: settle は `firePromoteSettle` に保存され、テスト側が任意のタイミングで発火させる。
    // これはまだ実行中のコマンドを本当に Ctrl+B で昇格した場合の形で、`settleQueued` の排出（drain）ではなく
    // `promoteArtifacts.onSettleWired` 経由で登録に到達する唯一のケースである。
    let deferPromoteSettle = false;
    let firePromoteSettle: (() => void) | null = null;
    // Temp dirs a row creates (other repos, a copied `git.exe`); removed in
    // `afterEach`.
    // 各テストが作る一時ディレクトリ（別リポジトリ、コピーした `git.exe` など）。`afterEach` で削除する。
    let tempDirs: string[];

    /**
     * Whether the shell tool registered this repository's HEAD. The guard no
     * longer reads the registry (#13570: every amend asks), so these rows
     * assert what the tool writes, not a verdict.
     *
     * 日本語
     * シェルツールがこのリポジトリの HEAD を登録したかどうか。ガードはもうレジストリを読まない
     * （#13570: amend は毎回確認を求める）ので、これらのテストが検証するのは判定結果ではなく、ツールが書き込んだ内容である。
     */
    function isHeadRegistered(): boolean {
      return isAmendOfSessionCommit(repoDir);
    }

    /** Runs `git <args>` bypassing ShellTool; returns trimmed stdout. （ShellTool を経由せずに `git <args>` を実行し、前後の空白を除いた標準出力を返す） */
    function rawGit(args: string, cwd = repoDir): string {
      return execSync(`git ${args}`, { cwd, encoding: 'utf-8' }).trim();
    }

    function headSha(cwd = repoDir): string {
      return rawGit('rev-parse HEAD', cwd);
    }

    function lastLog(format: string, cwd = repoDir): string {
      return rawGit(`log -1 --pretty=${format}`, cwd);
    }

    /** Writes `file` in `dir` and commits it outside the shell tool. （`dir` に `file` を書き、シェルツールの外でコミットする＝「ユーザーのコミット」の再現） */
    function rawCommit(
      file: string,
      text: string,
      subject: string,
      dir = repoDir,
    ) {
      fs.writeFileSync(path.join(dir, file), text);
      rawGit(`add ${file}`, dir);
      rawGit(`commit -q -m "${subject}"`, dir);
    }

    /** `git init`, `config` if given, repo-local identity, one seed commit. （`git init`、指定があれば `config`、リポジトリローカルの身元設定、最初のコミット 1 つを行う） */
    function initRepo(dir: string, opts: RepoOpts = {}): string {
      const { seed = 'seed\n', subject = 'initial commit' } = opts;
      rawGit('init -q --initial-branch=main', dir);
      if (opts.config) rawGit(`config ${opts.config}`, dir);
      rawGit(`config user.email ${opts.email ?? 'agent@example.com'}`, dir);
      rawGit(`config user.name ${opts.name ?? 'Agent'}`, dir);
      rawGit('config commit.gpgsign false', dir);
      rawCommit('seed.txt', seed, subject, dir);
      return dir;
    }

    /** An initialized repository with no commit yet (unborn HEAD). （初期化済みだがまだコミットが無いリポジトリ＝HEAD が未生成の状態） */
    function initUnbornRepo(): void {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.mkdirSync(repoDir, { recursive: true });
      rawGit('init -q --initial-branch=main', repoDir);
      rawGit('config user.email agent@example.com');
      rawGit('config user.name Agent');
      rawGit('config commit.gpgsign false');
    }

    /** A temp dir that is not a repository; removed in `afterEach`. （リポジトリではない一時ディレクトリ。`afterEach` で削除される） */
    function makeScratchDir(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    }

    // A second real repo so rows can pin that a commit landing *there* is
    // never registered against `repoDir`.
    // 2 つ目の本物のリポジトリ。*そちら*に作られたコミットが `repoDir` のものとして登録されないことを検証するため。
    function makeOtherRepo(): string {
      return initRepo(makeScratchDir('qwen-12514-other-'), {
        email: 'other@example.com',
        name: 'Other',
        seed: 'other seed\n',
        subject: 'other seed',
      });
    }

    /** Writes `feature.txt`, staging it when `stage`; returns the HEAD before. （`feature.txt` を書き、`stage` なら git add もする。コミット前の HEAD を返す） */
    function writeFeature(stage = false): string {
      fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'work\n');
      if (stage) rawGit('add feature.txt');
      return headSha();
    }

    async function runShellCommand(command: string) {
      const invocation = shellTool.build({ command, is_background: false });
      return invocation.execute(mockAbortSignal);
    }

    // Load-bearing check: the run took the Ctrl+B handoff, not the plain
    // foreground path (which registers anyway); a deferred run shows no
    // settle, i.e. it took the deferred branch, not the queued drain.
    // 要となる確認: 実行が通常のフォアグラウンド経路（そちらでもどのみち登録される）ではなく、Ctrl+B の
    // 引き継ぎ経路を通ったこと。遅延させた実行では settle が見えない、つまりキュー排出ではなく遅延の分岐を通ったことを示す。
    // 【補足】出力の文言（'Status: running' または 'promoted to background as'）で、どの経路を通ったかを判別している。
    async function runPromoted(command: string, deferSettle = false) {
      simulatePromote = true;
      deferPromoteSettle = deferSettle;
      const result = await runShellCommand(command);
      expect(result.llmContent).toContain(
        deferSettle ? 'Status: running' : 'promoted to background as',
      );
      return result;
    }

    /** HEAD moved off `preHead` onto the `feature` commit. （HEAD が `preHead` から `feature` コミットへ移動したことを確認する） */
    function expectFeatureHead(preHead: string): void {
      expect(headSha()).not.toBe(preHead);
      expect(lastLog('%s')).toBe('feature');
    }

    /** Subject + trailer assertions shared by the loose-spelling rows. （さまざまな綴りのテストで共通の、件名とトレーラーの検証） */
    function expectFeatureCommitLanded(preHead: string): void {
      expectFeatureHead(preHead);
      // Trailer alignment (#12514 constraint): for the spellings driven here,
      // a commit that earns the amend exemption also earns the Co-authored-by
      // trailer. Alignment between the two walks, not an invariant: a commit
      // inside a `bash -c` wrapper registers while the rewriter is a
      // deliberate no-op (`findAttributableCommitSegment`), and a `cd` behind
      // a noise keyword suppresses both (the never-executing-branch row).
      // トレーラーとの整合（#12514 の制約）: ここで扱う綴りでは、amend 免除を得るコミットは Co-authored-by
      // トレーラーも得る。ただしこれは 2 つの走査処理の間の整合であって不変条件ではない: `bash -c` ラッパー内の
      // コミットは登録される一方で書き換え処理は意図的に何もしない（`findAttributableCommitSegment`）し、
      // ノイズのキーワードの後ろにある `cd` は両方を抑止する（「決して実行されない分岐」のテスト参照）。
      // 【補足】トレーラーは ShellTool がコミットコマンドを書き換えて付与する（getGitCoAuthor().commit が true のため）。
      expect(lastLog('%B')).toContain(
        'Co-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>',
      );
    }

    // Runs `command` (staging `feature.txt` first when `stage`); the commit
    // must land and the follow-up amend of it be exempt.
    // `command` を実行する（`stage` なら事前に `feature.txt` をステージする）。コミットが作られ、
    // そのコミットへの後続の amend が免除対象になる（＝HEAD が登録される）ことを確認する。
    async function expectRegisters(command: string, stage = true) {
      const preHead = writeFeature(stage);
      await runShellCommand(command);
      expectFeatureCommitLanded(preHead);
      expect(isHeadRegistered()).toBe(true);
    }

    /** A commit with nothing staged: HEAD must not move, nothing registers. （何もステージされていないコミット: HEAD は動かず、何も登録されない） */
    // 【補足】失敗したコミットの後に HEAD（=ユーザーの既存コミット）を登録してしまうと、ユーザーのコミットを
    // エージェントのものと誤認する。run を差し替えられるのは、Ctrl+B 昇格経路でも同じことを確かめるため。
    async function expectFailedCommitBlocked(
      command: string,
      run: (command: string) => Promise<unknown> = runShellCommand,
    ) {
      const preHead = headSha();
      await run(command);
      expect(headSha()).toBe(preHead);
      expect(isHeadRegistered()).toBe(false);
    }

    // `cd <other> && git commit` is `hasCommit` but not attributable in our
    // cwd: the commit lands in the other repo and our registry stays empty.
    // `cd <other> && git commit` は「コミットを含む（hasCommit）」が、こちらの cwd に帰属するものではない:
    // コミットは別リポジトリに作られ、こちらのレジストリは空のままになる。
    async function expectOtherRepoCommitBlocked(
      run: (command: string) => Promise<unknown>,
    ) {
      const otherDir = makeOtherRepo();
      fs.writeFileSync(path.join(otherDir, 'work.txt'), 'work\n');
      const repoHeadBefore = headSha();
      await run(
        `cd ${otherDir} && git add work.txt && git commit -m "other work"`,
      );
      // The commit really landed — in the OTHER repository.
      // コミットは実際に作られた — ただし*別の*リポジトリに。
      expect(lastLog('%s', otherDir)).toBe('other work');
      expect(headSha()).toBe(repoHeadBefore);
      expect(isHeadRegistered()).toBe(false);
    }

    // Registers a commit through the shell tool, so later steps start from a
    // populated registry (an empty one makes "not registered" pass for the
    // wrong reason).
    // シェルツール経由でコミットを登録し、後続の手順が「登録済みのレジストリ」から始まるようにする
    // （空のレジストリだと「登録されていない」の検証が間違った理由で通ってしまう）。
    async function commitAndAssertRegistered(): Promise<void> {
      writeFeature();
      await runShellCommand(COMMIT_FEATURE);
      expect(isHeadRegistered()).toBe(true);
    }

    /** A real Config over `repoDir` in `mode`, trusted unless told not to. （`repoDir` を対象とし承認モード `mode` の本物の Config。指定しない限り「信頼済みフォルダ」とする） */
    // 【補足】ここだけ偽 Config ではなく makeFakeConfig() で作る本物寄りの Config を使う。
    // Auto モードの権限判定（evaluateAutoMode）まで通すテストで必要になる。
    function realConfigIn(mode: ApprovalMode, trusted = true): Config {
      const config = makeFakeConfig({
        targetDir: repoDir,
        cwd: repoDir,
        approvalMode: mode,
      });
      if (trusted) vi.spyOn(config, 'isTrustedFolder').mockReturnValue(true);
      return config;
    }

    // 【補足】各テストの準備:
    //   1. モック・セッションコミットのレジストリ・CommitAttributionService（シングルトン）を初期化
    //   2. ホストの git 設定（フックなど）の影響を遮断
    //   3. realExecute に「bash -c で本当に実行する」実装を設定（Ctrl+B 昇格の模擬も含む）
    //   4. 一時リポジトリを作り、ShellTool 用の偽 Config を用意（Co-authored-by 付与は有効）
    beforeEach(() => {
      vi.clearAllMocks();
      clearSessionCommits();
      CommitAttributionService.resetInstance();
      simulatePromote = false;
      deferPromoteSettle = false;
      firePromoteSettle = null;
      tempDirs = [];
      // Real repos and commits: a machine-wide hook manager (`core.hooksPath`
      // in host/system gitconfig — husky, lefthook, pre-commit) would run the
      // host's pre-commit hook in the temp repo, fail on the host's linters
      // and error every row in `beforeEach`. Same scrub as
      // `memory/team-memory-sync.test.ts`; it also covers the fake executor's
      // env-less `spawnSync`. The asserted identity is repo-local and survives.
      // 本物のリポジトリと本物のコミットを使う: マシン全体のフック管理（ホストやシステムの gitconfig の
      // `core.hooksPath` — husky、lefthook、pre-commit）があると、一時リポジトリでホストの pre-commit フックが走り、
      // ホストのリンターで失敗して、すべてのテストが `beforeEach` でエラーになる。`memory/team-memory-sync.test.ts`
      // と同じ遮断方法で、偽の実行部の env 指定なしの `spawnSync` にも効く。検証対象の身元はリポジトリローカルなので残る。
      // 【補足】vi.stubEnv で設定した環境変数は vi.unstubAllEnvs()（afterEach）で元に戻る。
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');

      realExecute.mockImplementation(
        async (
          commandToExecute: string,
          cwd: string,
          onOutputEvent: (event: { type: 'data'; chunk: string }) => void,
          _signal: AbortSignal,
          _usePty: boolean,
          _config: ShellExecutionConfig,
          options?: ShellExecuteOptions,
        ) => {
          const spawned = spawnSync('/bin/bash', ['-c', commandToExecute], {
            cwd,
            encoding: 'utf-8',
            timeout: 30000,
          });
          const output = `${spawned.stdout ?? ''}${spawned.stderr ?? ''}`;
          if (output.length > 0) {
            onOutputEvent({ type: 'data', chunk: output });
          }
          const result: ShellExecutionResult = {
            rawOutput: Buffer.from(output),
            output,
            exitCode: spawned.status,
            signal: null,
            error: null,
            aborted: false,
            pid: 4242,
            executionMethod: 'child_process',
          };
          if (simulatePromote) {
            // Ctrl+B shape: the handle resolves `promoted: true` and the child
            // stays with the caller. spawnSync already finished it, so settling
            // now models a child exiting before `handlePromotedForeground`
            // finishes wiring: it lands in `settleQueued` and drains
            // synchronously, keeping the witness deterministic. Deferred, the
            // child outlives `execute()` and registration goes via
            // `onSettleWired`.
            // Ctrl+B の形: ハンドルは `promoted: true` で解決し、子プロセスは呼び出し側に残る。spawnSync で
            // 既に終わっているので、ここで settle するのは「`handlePromotedForeground` が配線を終える前に
            // 子プロセスが終了した」状況の再現になる: settle は `settleQueued` に入って同期的に排出されるので、
            // 証人テストは決定的（deterministic）に保たれる。遅延させた場合は、子プロセスが `execute()` より
            // 長生きし、登録は `onSettleWired` 経由で行われる。
            const settle = () =>
              options?.postPromote?.onSettle?.({
                exitCode: spawned.status,
                signal: null,
                endTime: Date.now(),
              });
            if (deferPromoteSettle) firePromoteSettle = settle;
            else settle();
            return {
              pid: 4242,
              result: Promise.resolve({ ...result, promoted: true }),
            };
          }
          return { pid: 4242, result: Promise.resolve(result) };
        },
      );

      repoDir = initRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-12460-')));

      mockConfig = {
        getCoreTools: vi.fn().mockReturnValue([]),
        getPermissionsAllow: vi.fn().mockReturnValue([]),
        getPermissionsAsk: vi.fn().mockReturnValue([]),
        getPermissionsDeny: vi.fn().mockReturnValue([]),
        getDebugMode: vi.fn().mockReturnValue(false),
        getTargetDir: vi.fn().mockReturnValue(repoDir),
        getSessionId: vi.fn().mockReturnValue('test-session'),
        getWorkspaceContext: vi
          .fn()
          .mockReturnValue(createMockWorkspaceContext(repoDir)),
        storage: {
          getUserSkillsDirs: vi.fn().mockReturnValue([]),
          getProjectTempDir: vi.fn().mockReturnValue(repoDir),
          getProjectDir: vi.fn().mockReturnValue(repoDir),
        },
        getTruncateToolOutputThreshold: vi.fn().mockReturnValue(0),
        getTruncateToolOutputLines: vi.fn().mockReturnValue(0),
        isTruncateToolOutputThresholdExplicit: vi.fn().mockReturnValue(false),
        getPermissionManager: vi.fn().mockReturnValue(undefined),
        getLlmClient: vi.fn(),
        getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
        isInteractive: vi.fn().mockReturnValue(true),
        getGitCoAuthor: vi.fn().mockReturnValue({
          commit: true,
          pr: true,
          name: 'Qwen-Coder',
          email: 'qwen-coder@alibabacloud.com',
        }),
        getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
        getShellDefaultTimeoutMs: vi.fn().mockReturnValue(undefined),
        getShellHeartbeatIntervalMs: vi.fn().mockReturnValue(undefined),
        getBackgroundShellRegistry: vi.fn().mockReturnValue({
          register: vi.fn(),
          get: vi.fn(),
          getAll: vi.fn().mockReturnValue([]),
          cancel: vi.fn(),
          complete: vi.fn(),
          fail: vi.fn(),
        }),
      } as unknown as Config;

      shellTool = new ShellTool(mockConfig);
      mockAbortSignal = new AbortController().signal;
    });

    // 【補足】後始末: 環境変数の差し替えを戻し、レジストリとシングルトンを初期化し、一時リポジトリを削除する。
    // レジストリはモジュール内のグローバル状態なので、消さないと次のテストに登録が漏れてしまう。
    afterEach(() => {
      vi.unstubAllEnvs();
      clearSessionCommits();
      CommitAttributionService.resetInstance();
      for (const dir of [repoDir, ...tempDirs]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('registers a commit the shell tool really landed', async () => {
      // Sanity: the registry starts empty, so the assertions below observe a
      // registration this command performed rather than a leftover.
      // 健全性チェック: レジストリは空から始まるので、以下の検証が観察するのは前のテストの残りではなく、
      // このコマンドが行った登録である。
      expect(isHeadRegistered()).toBe(false);

      const preHead = writeFeature();
      await runShellCommand(COMMIT_FEATURE);

      // The commit must genuinely land, or the test would be observing a
      // stubbed HEAD rather than real git state.
      // コミットは本当に作られていなければならない。そうでないと、このテストは本物の git の状態ではなく
      // スタブの HEAD を観察していることになる。
      expect(realExecute).toHaveBeenCalled();
      expectFeatureHead(preHead);

      // Witness for #12460: the agent's own commit is registered. Pre-fix
      // `registerSessionCommit` had no production caller at all.
      // #12460 の証人: エージェント自身のコミットが登録される。修正前は `registerSessionCommit` を
      // 呼ぶ本番コードが一つも無かった。
      expect(isHeadRegistered()).toBe(true);
    });

    it('registers a commit spelled behind shell control-flow keywords (issue #12514)', async () => {
      // #12514-B: `splitCommands` has no shell grammar, so `if true; then git
      // commit -m "x"; fi` yields `then git commit -m "x"`, whose tokens[0] is
      // `then`: the strict recogniser (`program === 'git'` at tokens[0]) never
      // fires, so the commit went unregistered. Pre-fix that cost the agent an
      // amend of its own commit, blocked with the false reason "the target
      // commit was not made by the agent in this session".
      // #12514-B: `splitCommands` はシェルの文法を持たないので、`if true; then git commit -m "x"; fi` からは
      // `then git commit -m "x"` という断片ができ、その tokens[0] は `then` になる。厳密な認識処理
      // （tokens[0] で `program === 'git'`）は発火せず、コミットは登録されなかった。修正前は、そのせいで
      // エージェントは自分のコミットの amend を「対象のコミットはこのセッションでエージェントが作ったものではない」
      // という誤った理由でブロックされていた。
      await expectRegisters('if true; then git commit -m "feature"; fi');
    });

    it('registers a commit spelled with an absolute git binary path (issue #12514)', async () => {
      // #12514-B: tokens[0] === '/usr/bin/git' defeats the strict recogniser
      // and no keyword skipping helps; the program must be matched on its
      // basename (`getCommandRoot` convention). Resolved so the row does not
      // depend on where git lives on the runner.
      // #12514-B: tokens[0] === '/usr/bin/git' は厳密な認識処理をすり抜け、キーワードの読み飛ばしでも救えない。
      // プログラムはベース名で照合する必要がある（`getCommandRoot` の慣例）。実行環境のどこに git があるかに
      // 依存しないよう、実際のパスを解決して使う。
      const gitPath = execSync('command -v git', { encoding: 'utf-8' }).trim();
      expect(path.isAbsolute(gitPath)).toBe(true);
      await expectRegisters(`${gitPath} commit -m "feature"`);
    });

    it('registers a commit spelled with a leading `time` keyword (issue #12514)', async () => {
      // #12514-B: `time git commit` is a single segment (no control operator),
      // so this exercises the noise-keyword skip without splitCommands.
      // #12514-B: `time git commit` は（制御演算子が無いので）単一の断片であり、splitCommands を介さずに
      // ノイズキーワードの読み飛ばしを試すことになる。
      await expectRegisters('time git commit -m "feature"');
    });

    it('registers a commit spelled with a Windows `.exe` git path (issue #12514)', async () => {
      // #12514-B: `"C:\Program Files\Git\cmd\git.exe" commit` is what Windows
      // sessions produce; recognition is purely textual (no `process.platform`
      // branch), so a copy of git at `<tmp>/git.exe` runs the row here. Without
      // the suffix strip `programBasename` yields `git.exe`, no loose `git`
      // branch fires and the commit lands unregistered; `GIT_AMEND_PATTERN`
      // never matches a `.exe` amend, so the block fires on exactly this mix
      // (absolute `.exe` commit, then a bare `git commit --amend`).
      // #12514-B: `"C:\Program Files\Git\cmd\git.exe" commit` は Windows のセッションが生成する形である。
      // 認識は純粋にテキストで行う（`process.platform` による分岐は無い）ので、`<tmp>/git.exe` に git をコピーすれば
      // ここ（Linux/macOS）でもこのケースを実行できる。接尾辞の除去が無いと `programBasename` は `git.exe` を返し、
      // 緩い `git` 判定の分岐が発火せず、コミットは登録されないまま作られる。`GIT_AMEND_PATTERN` は `.exe` の
      // amend に決して一致しないので、ブロックが発火するのはまさにこの組み合わせ（絶対パスの `.exe` でコミットし、
      // その後素の `git commit --amend`）のときである。
      const gitPath = execSync('command -v git', { encoding: 'utf-8' }).trim();
      const exePath = path.join(makeScratchDir('qwen-12514-exe-'), 'git.exe');
      fs.copyFileSync(fs.realpathSync(gitPath), exePath);
      fs.chmodSync(exePath, 0o755);
      await expectRegisters(`${exePath} commit -m "feature"`);
    });

    it('does not register when a loosely-spelled commit never landed', async () => {
      // Fail-closed pin for the loose recogniser: the spelling is recognised
      // (so preHead is captured), but nothing is staged, the commit fails,
      // HEAD never moves, and nothing may register.
      // 緩い認識処理の「安全側に倒す（fail-closed）」ことの固定: 綴りは認識される（ので preHead は取得される）が、
      // 何もステージされていないためコミットは失敗し、HEAD は動かず、何も登録されてはならない。
      await expectFailedCommitBlocked(
        'if true; then git commit -m "nothing staged"; fi',
      );
    });

    it('does not register a foreground commit that a `cd` segment lands in another repository', async () => {
      // Regression pin: the loose recogniser must keep the cwd-shift guard.
      // 回帰の固定: 緩い認識処理でも、cwd の移動（cwd-shift）に対するガードを維持しなければならない。
      await expectOtherRepoCommitBlocked(runShellCommand);
    });

    it('does not certify an absolute `cd` whose target carries an env-var reference', async () => {
      // R1-1: containment is decided on the literal text, so `/repo/$ESCAPE`
      // sits lexically under `cwd` while bash lands wherever `$ESCAPE`
      // expands to. Certifying it would splice our trailer onto a commit in
      // the other repository — the corruption the cwd-shift latch exists to
      // prevent. The guard must therefore run before the absolute branch.
      // R1-1: 包含関係はリテラルの文字列で判定するので、`/repo/$ESCAPE` は字面上は `cwd` の配下にあるが、
      // bash は `$ESCAPE` の展開先（ここでは `../別リポジトリ`）へ移動する。これを認めてしまうと、別リポジトリの
      // コミットにこちらのトレーラーを継ぎ足すことになる — cwd 移動のラッチ（latch: 一度立つと戻らないフラグ）が
      // 防ぐために存在する破損そのものである。したがって、このガードは絶対パスの分岐より前に実行しなければならない。
      const otherDir = makeOtherRepo();
      fs.writeFileSync(path.join(otherDir, 'work.txt'), 'work\n');
      const repoHeadBefore = headSha();
      const escape = path.relative(repoDir, otherDir);

      await runShellCommand(
        `ESCAPE=${escape} && cd ${repoDir}/$ESCAPE && git add work.txt && git commit -m "escaped work"`,
      );

      // The commit really landed — in the OTHER repository, untouched.
      // コミットは実際に作られた — *別の*リポジトリに、手を加えられずに。
      expect(lastLog('%s', otherDir)).toBe('escaped work');
      expect(headSha()).toBe(repoHeadBefore);
      expect(lastLog('%B', otherDir)).not.toContain(
        'Co-authored-by: Qwen-Coder',
      );
      expect(isHeadRegistered()).toBe(false);
    });

    it('registers a commit after an absolute `cd` into the same repo root (issue #12514)', async () => {
      // #12514-A: `cdTargetMayChangeRepo` returns true for ANY target starting
      // with '/', with no reference to the shell cwd. So the
      // product-recommended spelling `cd /abs/path/to/this/repo && git commit`
      // latched `cwdShifted`, `attributableInCwd` went false,
      // `trackSessionCommit` never ran and `sessionCommitShas` stayed empty —
      // which is why the agent's own next `git commit --amend` was hard-blocked
      // by the guard (reported by bainmariehk, 2026-10-07).
      // #12514-A: `cdTargetMayChangeRepo` は、シェルの cwd を一切参照せずに '/' で始まる*あらゆる*移動先に true を返していた。
      // そのため製品が推奨する綴り `cd /abs/path/to/this/repo && git commit` でも `cwdShifted` が立ち、
      // `attributableInCwd` が false になり、`trackSessionCommit` が実行されず `sessionCommitShas` は空のままだった —
      // これが、エージェント自身の次の `git commit --amend` がガードにより強制ブロックされた理由である
      // （bainmariehk 氏の報告、2026-10-07）。
      await expectRegisters(`cd ${repoDir} && ${COMMIT_FEATURE}`, false);
    });

    it('registers a commit after an absolute `cd` into a subdirectory of the same repo (issue #12514)', async () => {
      // #12514-A, subdirectory arm: an absolute target inside the cwd tree must
      // count as in-repo, not only an exact-equal path. `git` resolves the
      // toplevel from any subdirectory, so the commit still lands in our repo
      // and must still be registered (and carry the trailer).
      // #12514-A のサブディレクトリ版: cwd のツリー内にある絶対パスの移動先は、完全一致のパスだけでなく
      // 「同じリポジトリ内」として扱わなければならない。`git` はどのサブディレクトリからでもトップレベルを
      // 解決するので、コミットはやはりこちらのリポジトリに作られ、登録されなければならない（トレーラーも付く）。
      const subDir = path.join(repoDir, 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      const preHead = headSha();
      fs.writeFileSync(path.join(subDir, 'feature.txt'), 'work\n');
      await runShellCommand(
        `cd ${subDir} && git add feature.txt && git commit -m "feature"`,
      );
      expectFeatureCommitLanded(preHead);
      expect(isHeadRegistered()).toBe(true);
    });

    it('keeps the cwd-shift latch for an absolute `cd` into a sibling directory that shares the repo path prefix (issue #12514)', async () => {
      // Guards the obvious wrong fix: a bare `target.startsWith(cwd)` without a
      // separator boundary. `<repo>-sibling` shares the repo path as a *string*
      // prefix but is a different repository, so admitting it would stamp our
      // trailer onto a foreign repo's commit — the corruption `cwdShifted`
      // exists to prevent.
      // ありがちな誤った修正を防ぐ: 区切り文字の境界を見ない素の `target.startsWith(cwd)`。`<repo>-sibling` は
      // リポジトリのパスを*文字列として*接頭辞に持つが別のリポジトリなので、これを認めると他所のリポジトリの
      // コミットにこちらのトレーラーを押してしまう — `cwdShifted` が防ぐために存在する破損である。
      // 【補足】例: /tmp/qwen-12460-abc と /tmp/qwen-12460-abc-sibling。前者で startsWith すると後者も一致してしまう。
      const siblingDir = `${repoDir}-sibling`;
      tempDirs.push(siblingDir);
      fs.mkdirSync(siblingDir, { recursive: true });
      initRepo(siblingDir, { subject: 'sibling seed' });
      fs.writeFileSync(path.join(siblingDir, 'work.txt'), 'sibling work\n');
      const repoHeadBefore = headSha();

      await runShellCommand(
        `cd ${siblingDir} && git add work.txt && git commit -m "sibling work"`,
      );

      // The commit really landed — in the SIBLING repository.
      // コミットは実際に作られた — *兄弟（sibling）*リポジトリに。
      expect(lastLog('%s', siblingDir)).toBe('sibling work');
      expect(headSha()).toBe(repoHeadBefore);
      expect(lastLog('%B', siblingDir)).not.toContain(
        'Co-authored-by: Qwen-Coder',
      );
      expect(isHeadRegistered()).toBe(false);
    });

    // R1-11: `COMMIT_RECOGNITION_LEADING_NOISE` feeds the one helper both
    // recognisers call, so a row per token pins registration and the trailer
    // rewrite at once. Each token leads the segment carrying `git commit`
    // (after a `git add` segment), the only position where it is
    // load-bearing. `for`, `fi`, `done` and `}` are absent: a closer is always
    // followed by `;`, a newline or an operator (all split by `splitCommands`)
    // and `for` needs `name [in words]` first, so none can lead a
    // commit-bearing segment in valid shell; they stay in the set as the
    // structural pairs of `if`/`do`/`{`.
    // R1-11: `COMMIT_RECOGNITION_LEADING_NOISE` は 2 つの認識処理（登録とトレーラー書き換え）が共通で呼ぶ
    // 1 つのヘルパーに供給されるので、トークンごとに 1 行のテストで登録とトレーラーの書き換えを同時に固定できる。
    // 各トークンは（`git add` の断片の後の）`git commit` を含む断片の先頭に置く。そこが唯一、そのトークンが
    // 意味を持つ位置だからである。`for`・`fi`・`done`・`}` はここに無い: 閉じ側のトークンの後には必ず `;`・改行・
    // 演算子（いずれも `splitCommands` で分割される）が続き、`for` は先に `name [in words]` が必要なので、
    // 正しいシェル構文ではいずれもコミットを含む断片の先頭に来られない。それらは `if`/`do`/`{` と対になる
    // 構造上の相方として集合に残っている。
    // 【補足】it.each の各行は [トークン, 実行する断片]。'%s' にトークンが入りテスト名になる。
    it.each([
      ['if', 'if git commit -m "feature"; then echo ok; fi'],
      [
        'elif',
        'if false; then echo no; elif git commit -m "feature"; then echo ok; fi',
      ],
      ['else', 'if false; then echo no; else git commit -m "feature"; fi'],
      ['while', 'while git commit -m "feature"; do break; done'],
      ['until', 'until git commit -m "feature"; do break; done'],
      ['do', 'for i in 1; do git commit -m "feature"; done'],
      ['{', '{ git commit -m "feature"; }'],
      // `!` inverts the exit status, so this chain exits non-zero even
      // though the commit lands; registration is not exit-code gated.
      // `!` は終了ステータスを反転するので、コミットが作られてもこの連鎖は非ゼロで終了する。
      // 登録は終了コードでは判定しない（HEAD が動いたかで判定する）。
      ['!', '! git commit -m "feature"'],
    ])(
      'registers a commit whose segment leads with the noise token `%s` (issue #12514)',
      (_token, segment) =>
        expectRegisters(`git add feature.txt && ${segment}`, false),
    );

    it('gives the trailer to a later in-cwd commit after a redirected `git -C <other> commit`', async () => {
      // R1-16(b): `gitCommitContext` latches its cwd-shift only on a NON-commit
      // `git -C …` (the `else if (changesCwd && !hasCommit)` arm), so it calls
      // the second commit attributable and registers it. The trailer walk must
      // not latch where registration does not, or the commit earns the
      // exemption while carrying no provenance marker at all.
      // R1-16(b): `gitCommitContext` は、コミット*ではない* `git -C …` のときだけ cwd 移動のラッチを立てる
      // （`else if (changesCwd && !hasCommit)` の分岐）。そのため 2 つ目のコミットは帰属可能と判定され登録される。
      // トレーラーの走査も、登録が立てない場所でラッチを立ててはならない。さもないと、そのコミットは免除を得る一方で
      // 出所を示す印（トレーラー）をまったく持たないことになる。
      // 【補足】git -C <dir> は「<dir> で実行したかのように git を動かす」オプションで、後続コマンドの cwd は変えない。
      const otherDir = makeOtherRepo();
      fs.writeFileSync(path.join(otherDir, 'work.txt'), 'other work\n');
      rawGit('add work.txt', otherDir);

      await expectRegisters(
        `git -C ${otherDir} commit -m "other work" && ${COMMIT_FEATURE}`,
        false,
      );
      // The redirected commit (OTHER repo) must not carry our trailer: that
      // wrong-repo stamping is why the latch exists, and why the fix is "don't
      // latch on a commit segment", not "don't latch at all".
      // 向け先を変えたコミット（*別の*リポジトリ）にこちらのトレーラーが付いてはならない: その誤ったリポジトリへの
      // 押印こそラッチが存在する理由であり、修正が「一切ラッチしない」ではなく「コミットの断片ではラッチしない」
      // である理由でもある。
      expect(lastLog('%B', otherDir)).not.toContain(
        'Co-authored-by: Qwen-Coder',
      );
    });

    it('keeps recognition conservative when a `cd` hides behind a keyword in a branch that never runs', async () => {
      // R1-17: `skipCommitRecognitionNoise` runs BEFORE the cd latch, so `then
      // cd <other>` reaches `cdTargetMayChangeRepo` and suppresses recognition
      // although the branch never runs and the commit lands here. Pre-#12514
      // the `tokens[0]`-only walk saw `then`, ignored the `cd`, and registered
      // and spliced the trailer, so this row is red at the merge base.
      //
      // Conservative half of a trade-off not resolvable statically:
      // `splitCommands` evaluates nothing, so false- and true-branch `cd`s give
      // identical segments, and any loosening that recovers this row re-admits
      // stamping our trailer onto a commit in a DIFFERENT repository
      // (`if true; then cd <other>; fi && git commit`). Pinned so loosening is
      // a deliberate, reviewed act.
      // R1-17: `skipCommitRecognitionNoise` は cd のラッチより*前*に実行されるので、`then cd <other>` が
      // `cdTargetMayChangeRepo` に到達し、その分岐は決して実行されずコミットはこちらに作られるにもかかわらず、
      // 認識を抑止する。#12514 以前は `tokens[0]` だけを見る走査が `then` を見て `cd` を無視し、登録とトレーラーの
      // 継ぎ足しを行っていたので、このテストはマージベースでは失敗（赤）になる。
      //
      // 静的には解決できないトレードオフの、保守的な側である: `splitCommands` は何も評価しないので、偽の分岐の
      // `cd` と真の分岐の `cd` は同じ断片になる。このテストを通すように緩めると、*別の*リポジトリのコミットに
      // こちらのトレーラーを押すケース（`if true; then cd <other>; fi && git commit`）を再び許してしまう。
      // 緩めるのが意図的でレビューを経た行為になるよう、ここで固定している。
      const otherDir = makeOtherRepo();
      const preHead = writeFeature();

      await runShellCommand(
        `if false; then cd ${otherDir}; fi && ${COMMIT_FEATURE}`,
      );

      // The commit landed in OUR repository (the branch never ran)…
      // コミットは*こちらの*リポジトリに作られた（分岐は実行されなかった）…
      expectFeatureHead(preHead);
      // …with no trailer, and recognition stays off, so the amend is blocked.
      // That false block is accepted because the alternative is wrong-repo
      // stamping; the other repository must stay untouched either way.
      // …ただしトレーラーは無く、認識もオフのままなので amend はブロックされる。この誤ったブロックは
      // 許容する。代わりに起きるのが誤ったリポジトリへの押印だからである。いずれにせよ別リポジトリは無傷でなければならない。
      expect(lastLog('%B')).not.toContain('Co-authored-by: Qwen-Coder');
      expect(isHeadRegistered()).toBe(false);
      expect(lastLog('%s', otherDir)).toBe('other seed');
    });

    it('registers a commit landed by a Ctrl+B-promoted foreground command once it settles (issue #12514)', async () => {
      // #12514-A.3: `handlePromotedForeground` returns before the
      // attribution/registration block in `execute()`, so a commit landed by
      // a promoted command used to earn no exemption — unlike
      // `executeBackground`, which refuses `git commit` outright.
      // #12514-A.3: `handlePromotedForeground` は `execute()` 内の帰属・登録処理より前に return するので、
      // 昇格（Ctrl+B）したコマンドが作ったコミットは以前は免除を得られなかった — `git commit` を最初から
      // 拒否する `executeBackground`（is_background: true の経路）とは事情が異なる。
      // 【補足】Ctrl+B はユーザーが実行中のフォアグラウンドコマンドをバックグラウンドへ移す操作。
      const preHead = writeFeature();
      await runPromoted(COMMIT_FEATURE);
      expectFeatureHead(preHead);
      // Witness assertion: registration happened at settle, so the follow-up
      // amend of the agent's own commit is exempt.
      // 証人の検証: 登録は settle（子プロセスの終了確定）時に行われたので、エージェント自身のコミットへの後続 amend は免除される。
      expect(isHeadRegistered()).toBe(true);
    });

    it('does not register a promoted command whose commit lands in another repository', async () => {
      // Regression pin for the promoted-path gate: it must not be the bare
      // `hasCommit` flag. A promoted `cd /elsewhere && git commit` carries no
      // preHead capture, so nothing may register — as on the foreground path.
      // 昇格経路の判定条件についての回帰の固定: それが素の `hasCommit` フラグであってはならない。昇格された
      // `cd /elsewhere && git commit` は preHead を取得しないので、何も登録してはならない — フォアグラウンド経路と同様に。
      await expectOtherRepoCommitBlocked((command) => runPromoted(command));
    });

    it('does not register a promoted command whose commit never landed', async () => {
      // The promoted-path analogue of regression ②: registration at settle
      // still requires HEAD movement against the captured preHead, so a
      // failed `git commit` (nothing staged) registers nothing.
      // 回帰②の昇格経路版: settle 時の登録でも、取得した preHead からの HEAD の移動が必要なので、
      // 失敗した `git commit`（何もステージされていない）は何も登録しない。
      await expectFailedCommitBlocked('git commit -m "nothing staged"', (c) =>
        runPromoted(c),
      );
    });

    it('registers a promoted commit whose settle arrives after execute() returned (issue #12514)', async () => {
      // The rows above settle before the handle resolves (queued drain), so
      // none reaches the wired handler. A real Ctrl+B promote of a running
      // command registers only via `promoteArtifacts.onSettleWired`; moving
      // `registerPromotedCommit()` into the drain would keep them all green
      // while losing registration for every promoted commit in production.
      // 上のテストはハンドルが解決する前に settle する（キューの排出）ので、配線済みハンドラには到達しない。
      // 実行中のコマンドを本当に Ctrl+B で昇格した場合は `promoteArtifacts.onSettleWired` 経由でしか登録されない。
      // `registerPromotedCommit()` を排出側へ移しても上のテストはすべて成功のままだが、本番では昇格した
      // コミットすべての登録が失われる。それを検出するためのテスト。
      // 【補足】手順: 1) settle を保留したまま昇格 2) コミットはディスクにあるが未登録を確認
      // 3) firePromoteSettle() で終了を通知 4) 登録されるのを待つ。
      const preHead = writeFeature();

      const result = await runPromoted(COMMIT_FEATURE, true);

      expect(result.llmContent).toContain('promoted to background as');
      // The commit is on disk but the child still runs and registration is
      // settle-only, so no exemption yet: today's behaviour (R1-9 asks whether
      // it should be), and what makes the post-settle assertion causal.
      // コミットはディスク上にあるが子プロセスはまだ実行中で、登録は settle 時のみなので、まだ免除は無い:
      // これが現在の挙動であり（そうあるべきかは R1-9 で問われている）、settle 後の検証を因果的なものにしている
      // （＝登録が settle によって起きたと言える）。
      expect(headSha()).not.toBe(preHead);
      expect(isHeadRegistered()).toBe(false);

      // 【補足】`!` は非 null アサーション（TypeScript に「null ではない」と伝える。実行時の検査は無い）。
      firePromoteSettle!();
      // `onSettleWired` starts registration asynchronously, so wait for the
      // registry to reflect it instead of sleeping a fixed guess.
      // `onSettleWired` は登録を非同期で開始するので、当て推量の固定時間だけ待つのではなく、
      // レジストリに反映されるまで待つ（vi.waitFor は条件が満たされるまで再試行する）。
      await vi.waitFor(() => expect(isHeadRegistered()).toBe(true));
    });

    it('registers a promoted initial commit in a repository with an unborn HEAD (issue #12514-D)', async () => {
      // An empty repository gives both a failed `rev-parse HEAD` and an
      // unborn branch the same null SHA. The promoted path used to skip
      // registration for both, so the next amend of the agent's root commit
      // was falsely blocked. Capture must distinguish "verified repo with no
      // HEAD" from "probe failed", and lineage must expect a null predecessor.
      // 空のリポジトリでは、`rev-parse HEAD` の失敗も未生成のブランチも、同じ null の SHA になる。昇格経路は
      // 以前、どちらの場合も登録を飛ばしていたので、エージェントのルートコミット（最初のコミット）への次の amend が
      // 誤ってブロックされていた。取得処理は「HEAD が無いと確認できたリポジトリ」と「調査の失敗」を区別しなければならず、
      // 系譜（lineage）の確認は直前の HEAD が null であることを想定しなければならない。
      initUnbornRepo();
      fs.writeFileSync(path.join(repoDir, 'initial.txt'), 'initial\n');

      await runPromoted(
        'git add initial.txt && git commit -m "initial feature"',
      );

      expect(lastLog('%s')).toBe('initial feature');
      expect(isHeadRegistered()).toBe(true);
    });

    // 【補足】上のテストの裏返し: 実行前の HEAD 調査（`git rev-parse --verify HEAD`）がシグナルで強制終了された場合、
    // それを「HEAD 未生成」と取り違えてはならない。取り違えると、人間が作った既存のルートコミットを
    // エージェントのものとして登録しかねない。
    // 仕掛け: PATH の先頭に git の代役（shim）を置き、`rev-parse --verify HEAD` のときだけ自分自身を SIGTERM で殺し、
    // それ以外は本物の git に exec で処理を渡す。
    it('does not register an existing root commit when the pre-spawn HEAD probe is terminated', async () => {
      initUnbornRepo();
      rawCommit('human.txt', 'human\n', 'human root');
      const humanSha = headSha();
      const gitPath = execSync('command -v git', { encoding: 'utf-8' }).trim();
      const probeBinDir = makeScratchDir('qwen-12514-probe-');
      const probeGitPath = path.join(probeBinDir, 'git');
      fs.writeFileSync(
        probeGitPath,
        '#!/bin/sh\n' +
          'if [ "$1" = rev-parse ] && [ "$2" = --verify ] && [ "$3" = HEAD ]; then\n' +
          '  kill -TERM "$$"\n' +
          'fi\n' +
          `exec ${JSON.stringify(gitPath)} "$@"\n`,
      );
      fs.chmodSync(probeGitPath, 0o755);
      vi.stubEnv(
        'PATH',
        `${probeBinDir}${path.delimiter}${process.env['PATH']}`,
      );
      // Load-bearing: this row's closing assertions also hold when the shim is
      // bypassed (the lineage check then rejects on a non-null predecessor), so
      // pin that the interception is live before relying on it.
      // 要となる確認: このテストの最後の検証は shim が迂回された場合にも成り立ってしまう（その場合は系譜の確認が
      // 非 null の直前 HEAD を理由に拒否する）ので、それに頼る前に、横取り（interception）が実際に効いていることを確認しておく。
      expect(() => rawGit('rev-parse --verify HEAD')).toThrow();

      await runPromoted('git commit -m "nothing staged"', true);
      firePromoteSettle!();
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(headSha()).toBe(humanSha);
      expect(isHeadRegistered()).toBe(false);
    });

    it('does not adopt a commit somebody else landed while a promoted child ran (issue #12514)', async () => {
      // The promoted window is the child's whole lifetime, which #12523's
      // accepted foreground window does not cover: at settle the newest
      // `commit:` reflog entry can be one the user (or a hook, or a parallel
      // worktree session) landed after ours. Difference-from-`preHead` alone
      // adopts it, lifting the deterministic block on rewriting a commit the
      // shell tool never made while ours loses its exemption. Registration
      // must prove lineage: the entry creating HEAD moved it *from* preHead.
      // 昇格された期間は子プロセスの生存期間全体であり、#12523 で受け入れたフォアグラウンドの期間はそれをカバーしない:
      // settle の時点で最新の `commit:` reflog エントリは、こちらのコミットの後にユーザー（あるいはフック、並行する
      // worktree のセッション）が作ったものかもしれない。「`preHead` と異なる」だけで判定するとそれを採用してしまい、
      // シェルツールが作っていないコミットの書き換えに対する決定的なブロックが外れる一方、こちらのコミットは免除を失う。
      // 登録は系譜を証明しなければならない: HEAD を作ったエントリが、HEAD を preHead *から*動かしたこと。
      // 【補足】reflog は HEAD の移動履歴。`git log -g` で「どの SHA からどの SHA へ動いたか」を確認できる。
      const preHead = writeFeature();
      await runPromoted(COMMIT_FEATURE, true);
      const agentSha = headSha();
      expect(agentSha).not.toBe(preHead);

      // A foreign commit lands in the same repository while the promoted
      // child is still running.
      // 昇格された子プロセスがまだ実行中の間に、同じリポジトリへ外部のコミットが作られる。
      rawCommit('foreign.txt', 'not the agent\n', 'foreign');
      const foreignSha = headSha();
      expect(foreignSha).not.toBe(agentSha);

      firePromoteSettle!();
      // The settle probe is one `git log -g` (2 s timeout, ~10 ms healthy);
      // registering nothing leaves no observable to wait on, so give it room,
      // then assert fail-closed: HEAD is the foreign commit, never adopted.
      // settle 時の調査は `git log -g` 1 回（タイムアウト 2 秒、正常なら約 10ms）。何も登録しない場合は待つべき
      // 観測対象が無いので、少し猶予を与えてから安全側（fail-closed）であることを検証する: HEAD は外部のコミットで、決して採用されない。
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(headSha()).toBe(foreignSha);
      expect(isHeadRegistered()).toBe(false);
    });

    it('does not resurrect a promoted exemption across a session-commit registry clear', async () => {
      // R1-7: promoted registration fires when the child exits, arbitrarily
      // after the promote. `Config.setApprovalMode` clears the registry on
      // every real transition so exemptions do not cross it; a later settle
      // must not write one back. The clear itself models the boundary (its
      // only effect on this registry). The generation counter, not
      // `Config.getApprovalModeRevision()`, is the staleness signal: the
      // revision also moves on the AUTO → PLAN → AUTO excursion the clear is
      // gated off, and dropping a registration there would falsely block the
      // agent's own commit.
      // R1-7: 昇格経路の登録は子プロセスの終了時、つまり昇格から任意の時間が経った後に発火する。
      // `Config.setApprovalMode` は実際のモード遷移のたびにレジストリを消去し、免除が遷移をまたがないようにしている。
      // 後から来た settle がそれを書き戻してはならない。ここでは消去そのものが境界を模擬している（このレジストリへの
      // 唯一の影響がそれなので）。古さの判定に使うのは `Config.getApprovalModeRevision()` ではなく世代カウンタである:
      // リビジョンは消去が行われない AUTO → PLAN → AUTO の往復でも進むので、そこで登録を捨てるとエージェント自身の
      // コミットを誤ってブロックしてしまう。
      const preHead = writeFeature();
      await runPromoted(COMMIT_FEATURE, true);
      expect(headSha()).not.toBe(preHead);

      // The boundary: the registry is cleared while the promoted child still
      // counts as running, i.e. before `onSettleWired` can fire.
      // 境界: 昇格された子プロセスがまだ実行中とみなされている間、つまり `onSettleWired` が発火し得る前にレジストリを消去する。
      clearSessionCommits();
      expect(isHeadRegistered()).toBe(false);

      firePromoteSettle!();
      // Nothing observable appears when registration is correctly skipped, so
      // give the settle-time probe room and then assert the fail-closed
      // outcome (same pattern as the foreign-commit row).
      // 登録が正しく飛ばされた場合は何も観測できないので、settle 時の調査に猶予を与えてから安全側の結果を検証する
      // （外部コミットのテストと同じパターン）。
      await new Promise((resolve) => setTimeout(resolve, 500));
      // The commit is still on disk and untouched; only the exemption may not
      // come back. The control for the no-boundary path is the deferred-settle
      // row above, which still registers.
      // コミットはディスク上に手つかずのまま残っている。戻ってきてはならないのは免除だけである。境界が無い場合の
      // 対照実験は、上の「settle を遅延させる」テストで、そちらは今も登録される。
      expect(headSha()).not.toBe(preHead);
      expect(isHeadRegistered()).toBe(false);
    });

    it('does not register a commit the shell tool did not make', async () => {
      // Regression ①: a commit created outside the shell tool (a user commit,
      // or one from another session) must not be exempted.
      // 回帰①: シェルツールの外で作られたコミット（ユーザーのコミットや、別セッションのコミット）は免除してはならない。
      rawCommit('human.txt', 'human\n', 'human commit');

      expect(isHeadRegistered()).toBe(false);
    });

    it('does not register HEAD when the commit failed and HEAD did not move', async () => {
      // Regression ②: `git commit` with nothing staged exits non-zero and
      // leaves HEAD where it was. Registering that HEAD would exempt an amend
      // of a commit the agent never made.
      // 回帰②: 何もステージされていない `git commit` は非ゼロで終了し、HEAD は元の場所に残る。
      // その HEAD を登録すると、エージェントが作っていないコミットへの amend を免除してしまう。
      await expectFailedCommitBlocked('git commit -m "nothing staged"');
    });

    it('does not register a HEAD that a pull moved when the commit never landed', async () => {
      // Regression ⑤, the fail-open half of ②: HEAD moved, but `git pull`
      // fast-forwarded onto somebody else's commit and the `git commit`
      // segment then failed with nothing staged. Registering that HEAD would
      // exempt an amend of a commit the agent never authored, handing a
      // history rewrite from the deterministic Auto-mode block to the
      // non-deterministic classifier. The chain does reach the call site:
      // `gitCommitContext` latches `cwdShifted` only on cd/pushd/popd or a
      // cwd-shifting git flag (not `git pull`), so `attributableInCwd` stays
      // true, and the site is gated on sandbox/attributability only, with no
      // exit-code condition.
      // 回帰⑤、②の「危険側に開く（fail-open）」半分: HEAD は動いたが、それは `git pull` が他人のコミットへ
      // fast-forward したためで、その後の `git commit` の断片は何もステージされておらず失敗した。その HEAD を登録すると、
      // エージェントが書いていないコミットへの amend を免除し、履歴の書き換えを Auto モードの決定的なブロックから
      // 非決定的な分類器（LLM classifier）の判断へ委ねてしまう。この連鎖は実際に呼び出し箇所へ到達する:
      // `gitCommitContext` が `cwdShifted` を立てるのは cd/pushd/popd か cwd を変える git フラグのときだけで
      // （`git pull` は該当しない）、`attributableInCwd` は true のままであり、呼び出し箇所の条件はサンドボックスと
      // 帰属可能性だけで、終了コードの条件は無いからである。
      // 【補足】手順: 1) upstream リポジトリに 2 つ目のコミットを作る 2) 作業リポジトリを upstream の 1 つ前に合わせる
      // 3) `git pull && git commit` を実行（pull は成功、commit は失敗）4) HEAD は upstream の作者のコミット → 未登録であるべき。
      const upstreamDir = initRepo(makeScratchDir('qwen-12460-upstream-'), {
        email: 'upstream@example.com',
        name: '"Upstream Author"',
      });
      rawCommit(
        'upstream.txt',
        'upstream work\n',
        'upstream work',
        upstreamDir,
      );
      const upstreamHead = headSha(upstreamDir);

      // Put the working repo on upstream's history one commit behind, so the
      // pull is a genuine fast-forward, not an unrelated-history merge.
      // 作業リポジトリを upstream の履歴の 1 コミット手前に置き、pull が無関係な履歴のマージではなく
      // 本物の fast-forward になるようにする。
      rawGit(`fetch -q ${upstreamDir} main`);
      rawGit('reset -q --hard FETCH_HEAD');
      rawGit('reset -q --hard HEAD~1');
      rawGit(`remote add upstream ${upstreamDir}`);

      const preHead = headSha();
      // The pull succeeds and moves HEAD; the commit then exits non-zero
      // because nothing is staged, so the whole chain's exit code is 1.
      // pull は成功して HEAD を動かす。その後 commit は何もステージされていないので非ゼロで終了し、連鎖全体の終了コードは 1 になる。
      await runShellCommand(
        'git pull -q upstream main && git commit -m "agent work"',
      );

      const postHead = headSha();
      // HEAD really moved, onto the upstream author's commit, so a criterion
      // based on HEAD movement alone cannot tell this apart from a commit the
      // agent landed itself.
      // HEAD は実際に upstream の作者のコミットへ動いたので、HEAD の移動だけに基づく判定基準では、
      // エージェント自身が作ったコミットと区別できない。
      expect(postHead).not.toBe(preHead);
      expect(postHead).toBe(upstreamHead);
      expect(lastLog('%ae')).toBe('upstream@example.com');
      expect(lastLog('%s')).toBe('upstream work');

      // Witness assertion: the agent did not produce this HEAD, so the amend
      // must stay blocked.
      // 証人の検証: この HEAD はエージェントが作ったものではないので、amend はブロックされたままでなければならない。
      expect(isHeadRegistered()).toBe(false);
    });

    // Branch `other` gets a tip unlike `main`'s; the chain then lands the
    // feature commit and `tail` moves HEAD onto that tip. Landing anywhere
    // but the pre-command HEAD matters: otherwise `head.sha !== preHead` alone
    // rejects the registration and the reflog verb goes untested.
    // ブランチ `other` には `main` とは異なる先端（tip）コミットを作る。その後、連鎖が feature コミットを作り、
    // `tail` が HEAD をその先端へ動かす。コマンド前の HEAD 以外の場所に着地することが重要: そうでないと
    // `head.sha !== preHead` だけで登録が拒否され、reflog の動詞（commit/checkout/reset など）の判定が検証されない。
    async function expectTrailingMoveBlocked(tail: string) {
      const seedHead = headSha();
      rawGit('checkout -q -b other');
      rawCommit('other.txt', 'other\n', 'other work');
      const otherHead = headSha();
      rawGit('checkout -q main');
      expect(headSha()).toBe(seedHead);
      writeFeature();

      await runShellCommand(`${COMMIT_FEATURE} && ${tail}`);

      // The commit landed, but the chain left HEAD on `other`'s tip — a
      // different SHA from preHead, so only the reflog verb can reject it.
      // コミットは作られたが、連鎖は HEAD を `other` の先端に残した — preHead とは別の SHA なので、
      // これを拒否できるのは reflog の動詞だけである。
      expect(headSha()).toBe(otherHead);
      expect(headSha()).not.toBe(seedHead);
      expect(isHeadRegistered()).toBe(false);
    }

    it('does not register when a later segment checked HEAD out away from the commit', async () => {
      // Regression ⑥, the trailing half of ⑤: the commit lands, then a later
      // segment moves HEAD onto a commit the agent never created, so the
      // newest reflog entry is that move and nothing registers (exempting it
      // would rewrite somebody else's commit). Both halves are needed: a
      // criterion that also accepted `checkout` / `reset` entries, or rejected
      // only `pull`, passes ⑤ and fails here.
      // 回帰⑥、⑤の「後続側」の半分: コミットは作られるが、その後の断片が HEAD をエージェントの作っていない
      // コミットへ動かすので、最新の reflog エントリはその移動になり、何も登録されない（免除すると他人のコミットを
      // 書き換えることになる）。両方の半分が必要: `checkout` / `reset` のエントリも受け入れる判定基準や、
      // `pull` だけを拒否する判定基準は、⑤ は通ってもここで失敗する。
      await expectTrailingMoveBlocked('git checkout -q other');
    });

    it('does not register when a later segment reset HEAD off the commit', async () => {
      // Regression ⑦ — same shape as ⑥ with `reset` instead of `checkout`,
      // so neither verb is special-cased by accident.
      // 回帰⑦ — ⑥ と同じ形で、`checkout` の代わりに `reset` を使う。どちらかの動詞だけがうっかり特別扱いされないように。
      await expectTrailingMoveBlocked('git reset -q --hard other');
    });

    it('registers the commit when a later segment makes the chain exit non-zero', async () => {
      // Regression ⑧ pins the *absence* of an exit-code gate at the call site.
      // `trackSessionCommit`'s docblock argues for it (`git commit -m x &&
      // npm test` can land the commit, then fail) and `:4199-4201` cites it
      // for why ⑤ reaches the code, but every other registering row exits 0,
      // so adding the gate fails nothing. Gating on the commit's own outcome
      // was proposed twice on this PR, so it is the likeliest "hardening", and
      // it would pass on a green suite while reintroducing #12460's false
      // block for exactly the shape the docblock endorses.
      //
      // The trailing `&& false` makes the chain exit 1 while the newest HEAD
      // reflog entry stays a `commit:` verb (the term under test); a trailing
      // `git checkout` / `git reset` would also exit non-zero but collide with
      // ⑥/⑦ and mute the verb mutants.
      // 回帰⑧ は、呼び出し箇所に終了コードによる条件が*無い*ことを固定する。`trackSessionCommit` の docblock は
      // その理由を述べ（`git commit -m x && npm test` はコミットを作った後に失敗し得る）、`:4199-4201` は ⑤ がコードに
      // 到達する理由としてそれを挙げているが、他に登録するテストはすべて終了コード 0 なので、条件を追加しても何も失敗しない。
      // コミット自体の結果で判定するという案はこの PR で 2 度提案されたので、最もありがちな「堅牢化」であり、
      // テストが全部成功したまま、docblock が推奨するまさにその形で #12460 の誤ったブロックを再導入してしまう。
      //
      // 末尾の `&& false` は、最新の HEAD reflog エントリを `commit:` の動詞（検証対象の項）に保ったまま、連鎖を
      // 終了コード 1 にする。末尾を `git checkout` / `git reset` にしても非ゼロ終了になるが、⑥/⑦ と衝突し、
      // 動詞に関する変異（mutant: わざと壊した実装）を検出できなくなる。
      const preHead = writeFeature();

      await runShellCommand(`${COMMIT_FEATURE} && false`);

      expect(headSha()).not.toBe(preHead);
      expect(rawGit('log -g -1 --format=%gs')).toMatch(/^commit\b/);
      expect(isHeadRegistered()).toBe(true);
    });

    it('registers nothing when the reflog cannot answer', async () => {
      // Regression ⑨, the fail-closed branch itself: `getGitHeadOrigin`
      // resolves `null` when git cannot say what put HEAD there, and
      // `trackSessionCommit` registers nothing. Every other repo has a readable
      // HEAD reflog, so no other row reaches it. The plausible refactor
      // (falling back to `getGitHead(cwd)` on `null` so a reflogs-off repo
      // keeps the exemption) keeps them all green while degrading the
      // criterion to HEAD movement, re-opening the fail-open ⑤/⑥/⑦ prevent: a
      // `git pull` onto a human commit would register as the agent's.
      //
      // `core.logAllRefUpdates=false` must precede the seed commit: git creates
      // `.git/logs/HEAD` on the first logged ref update, and a repo that has
      // one keeps answering the probe, so the row would pass via
      // `head.sha !== preHead` instead. Hence rebuilding the `beforeEach` repo
      // at the same path (helpers and config still point at it). Measured on
      // real git: `.git/logs/HEAD` never appears and `git log -g -1
      // --format='%H%n%gs' HEAD` exits 0 with EMPTY stdout, so the exit taken
      // is `!sha || !subject`, not `error`: a fallback only at the `error`
      // exit never runs here and does not model the refactor.
      // 回帰⑨、安全側（fail-closed）の分岐そのもの: `getGitHeadOrigin` は、何が HEAD をそこへ置いたかを git が
      // 答えられないとき `null` を返し、`trackSessionCommit` は何も登録しない。他のリポジトリはすべて HEAD の reflog が
      // 読めるので、他のテストはここに到達しない。ありそうなリファクタリング（reflog が無効なリポジトリでも免除を
      // 保てるよう、`null` のとき `getGitHead(cwd)` にフォールバックする）は、他のテストをすべて成功のままにしつつ
      // 判定基準を HEAD の移動へと劣化させ、⑤/⑥/⑦ が防ぐ fail-open を再び開いてしまう: 人間のコミットへの
      // `git pull` がエージェントのものとして登録される。
      //
      // `core.logAllRefUpdates=false` は最初のコミットより前に設定しなければならない: git は最初に記録される ref 更新で
      // `.git/logs/HEAD` を作り、それを持つリポジトリは調査に答え続けるので、このテストは代わりに
      // `head.sha !== preHead` によって通ってしまう。そのため `beforeEach` のリポジトリを同じパスに作り直している
      // （ヘルパーや設定は引き続きそこを指す）。実際の git で計測した結果: `.git/logs/HEAD` は現れず、
      // `git log -g -1 --format='%H%n%gs' HEAD` は終了コード 0 で*空の*標準出力を返す。したがって通る出口は
      // `error` ではなく `!sha || !subject` であり、`error` の出口にだけフォールバックを入れてもここでは実行されず、
      // そのリファクタリングを模擬したことにならない。
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.mkdirSync(repoDir, { recursive: true });
      initRepo(repoDir, { config: 'core.logAllRefUpdates false' });
      expect(fs.existsSync(path.join(repoDir, '.git', 'logs', 'HEAD'))).toBe(
        false,
      );

      const preHead = writeFeature();
      await runShellCommand(COMMIT_FEATURE);

      // The commit genuinely landed and HEAD moved, so a movement-only
      // criterion would register it. Only the unanswerable reflog stops it,
      // and the cost is a blocked amend rather than a lifted block.
      // コミットは本当に作られ HEAD も動いたので、移動だけの判定基準なら登録してしまう。それを止めるのは
      // 答えられない reflog だけであり、その代償は「ブロックが外れる」ではなく「amend がブロックされる」ことである。
      expect(headSha()).not.toBe(preHead);
      expect(isHeadRegistered()).toBe(false);
    });

    it('registers the rewritten HEAD after an amend, so amend-of-amend stays attributed', async () => {
      // Regression ③: an amend replaces HEAD, so the new SHA has to be
      // registered too — otherwise the second amend in a row is blocked.
      // 回帰③: amend は HEAD を置き換えるので、新しい SHA も登録しなければならない — さもないと連続 2 回目の amend がブロックされる。
      await commitAndAssertRegistered();

      fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'work v2\n');
      const preAmendHead = headSha();
      await runShellCommand(`git add feature.txt && ${AMEND_COMMAND}`);

      // The amend rewrote HEAD, so the registry has to be read against a new
      // SHA that the original commit never registered.
      // amend は HEAD を書き換えたので、レジストリは元のコミットが登録しなかった新しい SHA で照会されることになる。
      expectFeatureHead(preAmendHead);
      expect(isHeadRegistered()).toBe(true);
    });

    it('reports an amend reached through an absolute `cd` to the attribution range', async () => {
      // R1-4: `isAmendCommit` now takes `cwd`, so `cd <abs repo> && git commit
      // --amend` must be recognised as an amend. If it is not, the note's diff
      // range flips from `${preHead}..${postHead}` (the amend delta) to
      // `${postHead}~1..${postHead}`, which silently reports the amended
      // commit's parent's files as AI-authored. Asserted on the flag handed to
      // attribution because that is the only consumer of the verdict.
      // R1-4: `isAmendCommit` は今は `cwd` を受け取るので、`cd <絶対パスのリポジトリ> && git commit --amend` は
      // amend として認識されなければならない。認識されないと、notes の差分範囲が `${preHead}..${postHead}`
      // （amend による差分）から `${postHead}~1..${postHead}` に変わり、amend されたコミットの親との差分にある
      // ファイルを黙って AI が書いたものとして報告してしまう。帰属処理に渡されるフラグで検証するのは、
      // それがこの判定の唯一の利用者だからである。
      // 【補足】private メソッド attachCommitAttribution を prototype 経由で spy し、第 3 引数 isAmend が true かを見る。
      await commitAndAssertRegistered();
      fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'work v2\n');
      const amendSpy = vi.spyOn(
        ShellToolInvocation.prototype as unknown as {
          attachCommitAttribution: (
            cwd: string,
            preHead: string | null,
            isAmend: boolean,
          ) => Promise<string | null>;
        },
        'attachCommitAttribution',
      );

      await runShellCommand(
        `cd ${repoDir} && git add feature.txt && ${AMEND_COMMAND}`,
      );

      expect(amendSpy).toHaveBeenCalledTimes(1);
      expect(amendSpy.mock.calls[0]![2]).toBe(true);
    });

    it.each([
      [
        'control-flow keywords',
        () => 'if true; then git commit --amend --no-edit; fi',
      ],
      [
        'absolute git path',
        () =>
          `${execSync('command -v git', { encoding: 'utf-8' }).trim()} commit --amend --no-edit`,
      ],
      ['leading time keyword', () => 'time git commit --amend --no-edit'],
    ])(
      'uses the amend delta in the attribution note for an amend spelled with %s (issue #12514)',
      async (_label, buildCommand) => {
        // #12514-C: `isAmendCommit` was the one recogniser that still required
        // `tokens[0] === 'git'`. A loose-spelled amend therefore reached
        // attribution classified as a fresh commit, so the note diffed
        // `postHead~1..postHead` instead of `preHead..postHead`. The extra file
        // below makes that observable: it landed in the pre-amend commit but
        // was untouched by the amend, so only the wrong range includes it.
        // #12514-C: `isAmendCommit` は、`tokens[0] === 'git'` をまだ要求していた唯一の認識処理だった。そのため
        // 緩い綴りの amend は新規コミットと分類されたまま帰属処理に届き、notes は `preHead..postHead` ではなく
        // `postHead~1..postHead` の差分を取っていた。下の追加ファイルがそれを観測可能にする: そのファイルは
        // amend 前のコミットで作られ amend では触られていないので、誤った範囲にだけ含まれる。
        // 【補足】recordEdit() で「AI が first.txt を編集した」と CommitAttributionService に記録し、
        // amend 後に refs/notes/ai-attribution の git notes に first.txt だけが載ることを確認する。
        rawCommit('first.txt', 'first version\n', 'add first');
        rawCommit('second.txt', 'second version\n', 'add second');
        fs.writeFileSync(path.join(repoDir, 'first.txt'), 'first amended\n');
        rawGit('add first.txt');
        CommitAttributionService.getInstance().recordEdit(
          path.join(repoDir, 'first.txt'),
          'first version\n',
          'first amended\n',
        );

        await runShellCommand(buildCommand());

        const note = JSON.parse(
          rawGit('notes --ref=refs/notes/ai-attribution show HEAD'),
        );
        expect(Object.keys(note.files)).toEqual(['first.txt']);
      },
    );

    it('registers the commit even when gitCoAuthor.commit attribution is disabled', async () => {
      // Regression ④: session tracking is deliberately independent of the
      // commit-attribution toggle. A user who turned attribution off must not
      // lose the amend exemption.
      // 回帰④: セッションの追跡は、コミット帰属の切り替え設定（gitCoAuthor.commit）から意図的に独立している。
      // 帰属をオフにしたユーザーが amend の免除を失ってはならない。
      (mockConfig.getGitCoAuthor as ReturnType<typeof vi.fn>).mockReturnValue({
        commit: false,
        pr: false,
        name: 'Qwen-Coder',
        email: 'qwen-coder@alibabacloud.com',
      });

      // The amend exemption works, because session tracking does not consult
      // the toggle...
      // セッションの追跡はこの設定を参照しないので、amend の免除は機能する…
      await commitAndAssertRegistered();
      // ...and the toggle really took effect: no Co-authored-by trailer.
      // …そして設定は本当に効いている: Co-authored-by トレーラーは付いていない。
      expect(lastLog('%B')).not.toContain('Co-authored-by');
    });

    it('clears the registry on a mode switch so the amend is blocked again', async () => {
      // Fail-closed witness for the `clearSessionCommits()` contract ("Called
      // on session end or mode switch"): exemptions earned under one approval
      // mode must not carry across a mode boundary.
      // `clearSessionCommits()` の契約（「セッション終了時またはモード切替時に呼ばれる」）の安全側の証人:
      // ある承認モードで得た免除は、モードの境界を越えて持ち越してはならない。
      await commitAndAssertRegistered();

      // Constructed already in DEFAULT (rather than switching into it) so the
      // registry is not cleared before the transition under test.
      // （DEFAULT へ切り替えるのではなく）最初から DEFAULT で構築し、検証対象の遷移より前にレジストリが消去されないようにする。
      const realConfig = realConfigIn(ApprovalMode.DEFAULT);
      expect(realConfig.getApprovalMode()).toBe(ApprovalMode.DEFAULT);

      realConfig.setApprovalMode(ApprovalMode.AUTO);
      expect(realConfig.getApprovalMode()).toBe(ApprovalMode.AUTO);

      // Same repo, commit and command, but the mode switched, so the registry
      // was cleared and this HEAD is no longer attributed to the session.
      // 同じリポジトリ・コミット・コマンドだが、モードが切り替わったのでレジストリは消去され、この HEAD はもう
      // セッションに帰属しない。
      expect(isHeadRegistered()).toBe(false);
    });

    it('keeps the exemption when the approval mode is re-set to its current value', async () => {
      // Guard against over-clearing: several callers re-set the mode they are
      // already in, and wiping the registry there would silently take the
      // amend exemption away mid-session.
      // 消しすぎの防止: 既に設定されているモードを再設定する呼び出し元がいくつもあり、そこでレジストリを消すと、
      // セッションの途中で amend の免除が黙って失われてしまう。
      await commitAndAssertRegistered();

      const realConfig = realConfigIn(ApprovalMode.DEFAULT, false);
      const currentMode = realConfig.getApprovalMode();
      expect(currentMode).toBe(ApprovalMode.DEFAULT);

      realConfig.setApprovalMode(currentMode);

      expect(isHeadRegistered()).toBe(true);
    });

    it('asks for an amend when the call passes no directory, even with HEAD registered', async () => {
      // `PermissionCheckContext.cwd` is only set when a call passes
      // `directory`, so this is the shape a plain shell call has. The old
      // exemption resolved its repository from that cwd and fell back to
      // `process.cwd()` — in a process hosting several sessions (ACP, daemon)
      // or worktrees, one repo's registry could exempt another repo's amend.
      // The guard no longer reads the registry at all (#13570), so registering
      // HEAD must not change the verdict here.
      // `PermissionCheckContext.cwd` は呼び出しが `directory` を渡したときだけ設定されるので、これは素のシェル呼び出しの
      // 形である。以前の免除はリポジトリをその cwd から解決し、無ければ `process.cwd()` にフォールバックしていた —
      // 複数のセッション（ACP、デーモン）や worktree を抱えるプロセスでは、あるリポジトリのレジストリが別のリポジトリの
      // amend を免除しかねなかった。ガードはもうレジストリを一切読まない（#13570）ので、HEAD を登録してもここでの判定は変わってはならない。
      // 【補足】evaluateAutoMode（../permissions/autoMode.ts）は Auto モードでのツール呼び出し許可判定。
      // 結果は「fallback 経由・理由 safety_check・人間の判断が必要」＝ユーザーに確認を求める、となるべき。
      await commitAndAssertRegistered();

      const realConfig = realConfigIn(ApprovalMode.AUTO);
      expect(realConfig.getTargetDir()).toBe(repoDir);

      const decision = await evaluateAutoMode({
        // No `cwd` on the context — this is the shape a plain shell call has.
        // コンテキストに `cwd` は無い — これが素のシェル呼び出しの形である。
        ctx: { toolName: ToolNames.SHELL, command: AMEND_COMMAND },
        pmForcedAsk: false,
        toolParams: {},
        messages: [{ role: 'user', parts: [{ text: USER_PROMPT }] }],
        config: realConfig,
        signal: new AbortController().signal,
        // Keep the LLM classifier out of it; the assertion is about L5.2.5.
        // LLM の分類器は関与させない。この検証は L5.2.5（決定的な安全チェックの層）についてのもの。
        skipClassifierReason: 'total_denial',
      });

      expect(decision.via).toBe('fallback');
      if (decision.via === 'fallback') {
        expect(decision.reason).toBe('safety_check');
        expect(decision.requiresHumanDecision).toBe(true);
      }
    });

    it('keeps production abort/signal helpers behind the executor-only mock', () => {
      // The seam replaces `execute` only (so no node-pty dependency).
      // Production reads `kind` as an *own* property in a try/catch so a
      // prototype-only or throwing `kind` cannot take the promote branch; a
      // hand-rolled `'kind' in reason` copy returns 'background' below. This
      // row keeps such a copy from coming back.
      // 差し替え口は `execute` だけを置き換える（node-pty に依存しないように）。本番コードは `kind` を try/catch の中で
      // *自身の*プロパティとして読むので、プロトタイプにしか無い `kind` や例外を投げる `kind` は昇格の分岐に入れない。
      // 手書きの `'kind' in reason` によるコピーだと下の例で 'background' を返してしまう。このテストは
      // そうしたコピーが再び持ち込まれるのを防ぐ。
      // 【補足】Object.create({ kind: 'background' }) は kind をプロトタイプにだけ持つオブジェクトを作る。
      expect(
        getShellAbortReasonKind(Object.create({ kind: 'background' })),
      ).toBe('cancel');
      expect(isSignalTermination(0)).toBe(false);
      expect(isSignalTermination('SIGTERM')).toBe(true);
    });

    it('keeps the exemption across a PLAN round trip', async () => {
      // `enter_plan_mode` is model-callable from AUTO and `exit_plan_mode`
      // restores it: two real transitions ending where they began. PLAN
      // cannot commit, so the excursion cannot add an exemption; clearing on
      // it only cost the agent a false "not made by the agent in this session"
      // block on its own commit, inescapable inside AUTO. Both legs are
      // excluded, or the return leg alone still wipes it.
      // `enter_plan_mode` は AUTO からモデルが呼び出せ、`exit_plan_mode` が元に戻す: 始めた場所で終わる 2 回の
      // 実際の遷移である。PLAN ではコミットできないので、この往復で免除が増えることはない。ここで消去しても、
      // エージェントが自分のコミットに対して「このセッションでエージェントが作ったものではない」という誤ったブロックを
      // 受けるだけで、AUTO の中ではそれを回避できなかった。往路と復路の両方を除外する必要がある。さもないと復路だけでも消去されてしまう。
      await commitAndAssertRegistered();

      const realConfig = realConfigIn(ApprovalMode.AUTO);
      expect(realConfig.getApprovalMode()).toBe(ApprovalMode.AUTO);

      realConfig.setApprovalMode(ApprovalMode.PLAN);
      expect(realConfig.getApprovalMode()).toBe(ApprovalMode.PLAN);
      realConfig.setApprovalMode(ApprovalMode.AUTO);
      expect(realConfig.getApprovalMode()).toBe(ApprovalMode.AUTO);

      expect(isHeadRegistered()).toBe(true);
    });

    it('keeps the root registry when a derived overlay changes its own mode', async () => {
      // `deriveApprovalModeConfig` installs an own `setApprovalMode` that
      // delegates to the prototype method, so a subagent's child-local
      // transition cleared the *root* registry, against the design, and the
      // root hard-blocked an amend of its own minutes-old commit with a false
      // reason. Fail-closed (a wrong block, not a lifted one), but still wrong.
      // `deriveApprovalModeConfig` は、プロトタイプのメソッドに委譲する独自の `setApprovalMode` を設置する。
      // そのためサブエージェントの子だけに閉じたモード遷移が、設計に反して*ルート*のレジストリを消去し、ルートは
      // 数分前に作った自分のコミットへの amend を誤った理由で強制ブロックしていた。安全側（ブロックが外れたのではなく
      // 誤ったブロック）ではあるが、それでも誤りである。
      // 【補足】overlay（オーバーレイ）は、親 Config を土台に承認モードだけを上書きしたサブエージェント用の Config。
      await commitAndAssertRegistered();

      const realConfig = realConfigIn(ApprovalMode.AUTO);
      const overlay = deriveApprovalModeConfig(
        realConfig,
        realConfig.getApprovalMode(),
      );
      overlay.config.setApprovalMode(ApprovalMode.AUTO_EDIT);

      // The transition really happened, and it stayed child-local.
      // 遷移は実際に起き、かつ子だけに閉じたままだった。
      expect(overlay.config.getApprovalMode()).toBe(ApprovalMode.AUTO_EDIT);
      expect(realConfig.getApprovalMode()).toBe(ApprovalMode.AUTO);

      expect(isHeadRegistered()).toBe(true);
    });
  },
);
