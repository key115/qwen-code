/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Running the reviewed PR's own code behind a container boundary (#9556).
 *
 * A review executes the code it is reviewing. `build-test` runs the commands
 * the reviewed repository's `package.json` names — `npm ci` with its
 * `preinstall`/`postinstall` scripts, the build, the suite — and
 * `test-efficacy` runs that suite again once per baseline, control, mutant,
 * hunk probe and revert. Both did it as the invoking identity, in that
 * identity's environment: measured at the two call sites, the PR's code was
 * handed `process.env` entire, which on CI carries `OPENAI_API_KEY` and
 * `GH_TOKEN`. Reading them is one line in a `postinstall`, and it needs none
 * of the git-config machinery the review pipeline's threat findings are built
 * on.
 *
 * So the boundary goes around the EXECUTIONS, not around the review agent.
 * Wrapping the agent was tried first and is the wrong shape: its secrets do
 * not survive the container's env allowlist, its `timeout` reaps the host-side
 * client rather than the container, its CLI version stops matching the
 * runner's — and after all of it the mount is the whole checkout, so
 * `<repo>/.git` (the `filter.*`, `core.fsmonitor` and `refs/replace` surface)
 * stays writable anyway. Wrapping the commands costs none of that and closes
 * more.
 *
 * Three properties do the work, and each is a decision this module encodes
 * rather than a default it inherits:
 *
 * 1. **The mount is the review temp dir, not the tree the command runs in.**
 *    The dependency farm links OUT of each tree: `exposeDependencies` points
 *    every package in the probe tree's `node_modules` at the review
 *    worktree's copy (measured on a live CI review: 1 722 links). Mounting
 *    one tree would leave all of them dangling. Every tree the pipeline
 *    builds — the review worktree, `-probe`, `-base`, every `-scratch-*` —
 *    is a sibling under `.qwen/tmp`, so one mount covers both ends of every
 *    link while `<repo>/.git` stays outside it.
 * 2. **The environment is an allowlist**, not the inherited one. The PR's
 *    code gets the npm knobs the pipeline sets deliberately and nothing else.
 * 3. **The network is per command kind.** An install needs the registry; a
 *    build and a suite do not. `--network none` keeps loopback, so a suite
 *    that stands up a local fixture server still runs.
 *
 * 日本語
 * レビュー対象 PR 自身のコードを、コンテナの境界の内側で実行する（#9556）。
 *
 * レビューはレビュー対象のコードを実行する。`build-test` はレビュー対象リポジトリの `package.json` が
 * 指定するコマンド（`preinstall`/`postinstall` スクリプトを含む `npm ci`、ビルド、テストスイート）を実行し、
 * `test-efficacy` はベースライン・対照・ミュータント（mutant）・hunk プローブ・リバートのたびにスイートを再実行する。
 * どちらも呼び出したユーザーの権限・環境のまま実行していた。2 つの呼び出し箇所で実測したところ、PR のコードに
 * `process.env` がまるごと渡っており、CI ではそこに `OPENAI_API_KEY` や `GH_TOKEN` が含まれる。
 * これを読むのは `postinstall` に 1 行書くだけで済み、レビューパイプラインの脅威検出が前提にしている
 * git 設定の仕組みは何も必要ない。
 *
 * そこで境界はレビューエージェントではなく「実行（コマンド）」の周りに置く。最初はエージェントを包む方法を
 * 試したが形が合わなかった。エージェントの秘密情報はコンテナの環境変数許可リストを通らず、`timeout` は
 * コンテナではなくホスト側クライアントを終了させ、CLI のバージョンもランナーと合わなくなる。しかも結局
 * マウントはチェックアウト全体なので、`<repo>/.git`（`filter.*`、`core.fsmonitor`、`refs/replace` という攻撃面）は
 * 書き込み可能なままだった。コマンドを包めばこれらのコストはなく、より多くを塞げる。
 *
 * 3 つの性質が効いており、いずれも既定値に任せず、このモジュールが明示的に決めている:
 *
 * 1. **マウントするのはレビュー用一時ディレクトリであり、コマンドを実行するツリーではない。**
 *    依存関係ファーム（dependency farm）は各ツリーの外へリンクを張る。`exposeDependencies` はプローブ用ツリーの
 *    `node_modules` 内の各パッケージを、レビュー用ワークツリー側のコピーへ向ける（実際の CI レビューで 1,722 リンクを実測）。
 *    1 つのツリーだけをマウントするとそれらがすべて切れたリンクになる。パイプラインが作るツリー
 *    （レビュー用ワークツリー、`-probe`、`-base`、各 `-scratch-*`）はすべて `.qwen/tmp` 配下の兄弟なので、
 *    1 つのマウントで全リンクの両端をカバーしつつ、`<repo>/.git` はその外に置ける。
 * 2. **環境変数は継承ではなく許可リスト（allowlist）。** PR のコードには、パイプラインが意図して設定した
 *    npm 関連の設定だけを渡し、それ以外は渡さない。
 * 3. **ネットワークはコマンドの種類ごと。** インストールにはレジストリが必要だが、ビルドとテストには不要。
 *    `--network none` でもループバックは残るので、ローカルのフィクスチャサーバーを立てるテストも動く。
 *
 * 【補足】このファイルの役割（まとめ）: サンドボックス方針（off/auto/required/tiered）の決定、
 * コンテナランタイム（docker/podman）の検出、コマンドごとの実行方法（直接/コンテナ/microVM/拒否）の判定、
 * `docker run` の argv 組み立て、タイムアウト時のコンテナ後始末、レポートに埋め込む実行境界情報の生成を担う。
 * 信頼度分類は sandbox-trust.ts、ハードウェア隔離バックエンド選択は sandbox-backends.ts、
 * microVM との通信は guest-exec-bridge.ts にあり、ここから再エクスポートしている。
 * 主な利用元: review/build-test.ts、review/test-efficacy.ts、review/test-delta.ts、review/drive.ts、
 * review/ab-drive.ts、review/capture-tui.ts。
 */

import { spawnSync } from 'node:child_process';
import {
  CONTAINER_HOME,
  containerEnv,
  hasRootlessMarker,
  trustedProcessEnv,
} from '../../../utils/container-policy.js';
export {
  CONTAINER_HOME,
  containerEnv,
  hasRootlessMarker,
} from '../../../utils/container-policy.js';

import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { operatorReviewSettings } from './review-settings.js';
import { mountRootFor } from './worktree.js';
import { raiseNpmHeap } from './heap.js';
import { CUSTOM_SANDBOX_IMAGE_ENV_VAR } from '../../../utils/processUtils.js';
import { isFileSourcedEnvKey } from '../../../config/environment.js';
import { readPackageUpSync } from 'read-package-up';
import { CLI_VERSION } from '../../../generated/git-commit.js';
import {
  classifyReviewTrust,
  forceHardwareRequested,
  type ReviewBoundaryExecutionClass,
  type ReviewExecutionBoundary,
  type ReviewSandboxBackend,
  type ReviewTeardownStatus,
  type ReviewTrustInput,
} from './sandbox-trust.js';
import {
  requestedSandboxBackend,
  selectReviewSandboxBackend,
  type ReviewBackendProbe,
} from './sandbox-backends.js';
import { validateBridgeSocketEndpoint } from './guest-exec-bridge.js';

export type {
  ReviewBoundaryExecutionClass,
  ReviewExecutionBoundary,
  ReviewExecutionClass,
  ReviewPrTrust,
  ReviewSandboxBackend,
  ReviewTeardownStatus,
  ReviewTrustInput,
} from './sandbox-trust.js';
export {
  classifyReviewTrust,
  detectReviewMandatoryEscalations,
  forceHardwareRequested,
  trustInputFromPlan,
} from './sandbox-trust.js';
export {
  buildReviewBackendPlan,
  probeHostReviewBackends,
  requestedSandboxBackend,
  selectReviewSandboxBackend,
} from './sandbox-backends.js';
export {
  closeGuestSessionSync,
  executeViaGuestBridge,
  executeViaGuestBridgeSync,
  reapVmWorker,
  validateBridgeSocketEndpoint,
  type GuestExecRequest,
  type GuestExecResult,
  type GuestWorkspaceMode,
} from './guest-exec-bridge.js';

// Re-exported from its old home: `mountRootFor` moved into `worktree.ts` so
// the gates there — `untrustedGitfile`, `untrustedRepositoryFrom` and the
// residue probe's own location check — can DEFAULT to it instead of taking
// it as an argument every call site had to remember to pass. It stays
// importable from here because every one of this pipeline's commands
// already reaches it by this name, and the mount is still this module's
// subject.
// 以前の置き場所から再エクスポートしている。`mountRootFor` は `worktree.ts` に移り、そこにある検査
// （`untrustedGitfile`、`untrustedRepositoryFrom`、残留物プローブ自身の位置チェック）が、各呼び出し元に
// 引数として渡させる代わりに既定値として使えるようになった。このパイプラインの各コマンドはすでにこの名前で
// 参照しており、マウントは今もこのモジュールの主題なので、ここからも import できるようにしている。
export { mountRootFor };
// 【補足】コンテナランタイム（docker/podman）のクライアント CLI 自体に渡す環境変数。リポジトリの .env 由来の
// 値を除いた信頼できる環境（utils/container-policy.ts の trustedProcessEnv）だけを渡す。
export function runtimeClientEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return trustedProcessEnv(env, isFileSourcedEnvKey);
}

/**
 * Last resort only: the real default is the CLI's own `config.sandboxImageUri`
 * — see `cliSandboxImage`. This literal covers the case where the package
 * manifest cannot be found at all (an unusual install layout), so the argv
 * still names something that exists.
 *
 * Versioned rather than floating on `:latest`, and by tag rather than digest —
 * a digest would go stale in a file nobody updates, and the overrides exist
 * for anyone who needs reproducibility.
 *
 * 日本語
 * 最後の手段としてのみ使う。本当の既定値は CLI 自身の `config.sandboxImageUri`（`cliSandboxImage` 参照）。
 * このリテラルはパッケージのマニフェストがまったく見つからない場合（珍しいインストール配置）に備え、
 * argv が実在するイメージを指すようにするためのもの。
 * `:latest` に追従させずバージョンを固定し、ダイジェストではなくタグで指定する。ダイジェストは誰も更新しない
 * ファイルの中で古くなっていくし、再現性が必要な人のためには上書き手段が用意されている。
 */
const DEFAULT_IMAGE = `ghcr.io/qwenlm/qwen-code:${CLI_VERSION}`;

/** Container runtimes this module knows how to drive, in preference order. （このモジュールが扱えるコンテナランタイム。優先順。） */
// 【補足】`as const` で配列を読み取り専用のリテラル型 readonly ['docker', 'podman'] にし、
// `(typeof RUNTIMES)[number]` でその要素型 'docker' | 'podman' を取り出している（配列と型の二重定義を避ける定番の書き方）。
const RUNTIMES = ['docker', 'podman'] as const;
export type ContainerRuntime = (typeof RUNTIMES)[number];

/**
 * What the operator asked for.
 *
 * - `off` — run the PR's commands directly, as every review does today.
 * - `auto` — use a hardened container when one is available, run directly when not.
 * - `required` — refuse to run the PR's commands unsandboxed. The caller
 *   reports the affected evidence unavailable; it does not abandon the review.
 * - `tiered` — classify PR trust and high-risk changed files into
 *   `trusted-shared-kernel` (hardened container, no host fallback) vs
 *   `hardware-isolated` (firecracker / vfkit / provider-vm, fail-closed with
 *   no downgrade to container or host).
 *
 * 日本語
 * 運用者が求めた方針。
 * - `off` — PR のコマンドを直接実行する（現在のすべてのレビューと同じ）。
 * - `auto` — 強化されたコンテナが使えれば使い、使えなければ直接実行する。
 * - `required` — サンドボックスなしでは PR のコマンドを実行しない。呼び出し側は該当する証拠を
 *   「利用不可」として報告し、レビュー自体は中止しない。
 * - `tiered` — PR の信頼度と高リスクな変更ファイルから `trusted-shared-kernel`（強化コンテナ、ホストへの
 *   フォールバックなし）か `hardware-isolated`（firecracker / vfkit / provider-vm。コンテナやホストへ格下げせず
 *   失敗時は拒否＝fail-closed）に分類する。
 */
export type SandboxPolicy = 'off' | 'auto' | 'required' | 'tiered';

const POLICIES: readonly string[] = ['off', 'auto', 'required', 'tiered'];

/**
 * The policy for this run.
 *
 * `QWEN_REVIEW_SANDBOX` wins, so CI can require containment without depending
 * on a settings file the runner may not carry. Below it, `review.sandbox` is
 * read through {@link operatorReviewSettings}, which loads the operator scopes
 * ONLY — a repository must not be able to switch off the containment that
 * exists to contain it, and `.qwen/settings.json` is repository content the
 * review reads.
 *
 * The default is `off`: today every review runs the PR's code directly, and
 * turning that into a container by default would change what `npm ci` builds
 * (native modules against a different libc) on machines nobody asked. CI opts
 * in explicitly; a local operator opts in when they want it.
 *
 * 日本語
 * この実行での方針。
 *
 * `QWEN_REVIEW_SANDBOX` が優先されるので、CI はランナーが持っていないかもしれない設定ファイルに頼らずに
 * 隔離を必須にできる。その下で `review.sandbox` を {@link operatorReviewSettings} 経由で読む。これは
 * 運用者側のスコープだけを読み込む。リポジトリが自分を隔離するための仕組みを無効にできてはならず、
 * `.qwen/settings.json` はレビューが読むリポジトリの内容だからである。
 *
 * 既定は `off`。現在すべてのレビューは PR のコードを直接実行しており、既定でコンテナにすると、誰も
 * 求めていないマシンで `npm ci` がビルドするもの（別の libc に対するネイティブモジュール）が変わってしまう。
 * CI は明示的に有効化し、ローカルの運用者は必要なときに有効化する。
 */
export function sandboxPolicy(
  env: NodeJS.ProcessEnv = process.env,
  // Injected so a test can pin the settings half without a settings file on
  // disk deciding the outcome.
  // ディスク上の設定ファイルに結果を左右されずに、テストが設定側の値を固定できるよう注入可能にしている。
  settings: { sandbox?: string } = operatorReviewSettings(),
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): SandboxPolicy {
  // The env layer is READ, but it may only ever tighten, and only when the
  // value is a real process variable.
  //
  // Both halves are load-bearing, and the first cut had neither. `process.env`
  // is not the operator's alone: `loadEnvironment` walks up from cwd and
  // applies `<repo>/.qwen/.env` — repository content, from the very checkout
  // under review, admitted by default because folder trust starts off. Letting
  // that outrank the setting made the guarantee this module advertises
  // ("a repository cannot switch off the containment that exists to contain
  // it") true of `settings.json` and false in practice: `QWEN_REVIEW_SANDBOX=off`
  // in a committed `.env` disabled it. So a file-sourced value is ignored here,
  // and even a genuine process variable can only raise the policy, never lower
  // it — a CI workflow's `env:` block requiring containment still works, while
  // nothing reachable by the reviewed repository can take it away.
  //
  // 日本語
  // 環境変数の層も読むが、方針を「厳しくする」方向にしか働かせず、しかも実際のプロセス環境変数の場合に限る。
  // この 2 条件はどちらも欠かせず、最初の実装にはどちらもなかった。`process.env` は運用者だけのものではない。
  // `loadEnvironment` は cwd から上へたどって `<repo>/.qwen/.env` を適用する。これはレビュー対象のチェックアウト
  // そのものにあるリポジトリの内容で、フォルダー信頼（folder trust）が既定でオフなので既定で取り込まれる。
  // これを設定より優先させると、このモジュールがうたう保証（「リポジトリは自分を隔離する仕組みを無効化できない」）は
  // `settings.json` については真でも実際には偽になり、コミットされた `.env` の `QWEN_REVIEW_SANDBOX=off` で無効化できた。
  // そこでファイル由来の値はここでは無視し、本物のプロセス環境変数でも方針を上げることしかできず下げられない。
  // CI ワークフローの `env:` ブロックで隔離を必須にすることはでき、レビュー対象リポジトリから届く何物もそれを外せない。
  const raw = env['QWEN_REVIEW_SANDBOX']?.trim().toLowerCase();
  const fromEnv =
    raw && POLICIES.includes(raw) && !fileSourced('QWEN_REVIEW_SANDBOX')
      ? (raw as SandboxPolicy)
      : undefined;
  // Normalised the SAME way as the env value above. It was not, and the
  // asymmetry fell on the wrong side: `"Required"` — or a trailing space — in
  // settings.json matched no policy, resolved to `off`, and silently disabled
  // the containment the operator had just asked for. Settings is the
  // documented way to turn this on (the environment can only tighten), so the
  // unnormalised half was the half operators actually use.
  // 上の環境変数の値と「同じ方法で」正規化する。以前はそうしておらず、その非対称は悪い側に倒れていた。
  // settings.json の `"Required"`（あるいは末尾の空白）がどの方針にも一致せず `off` になり、運用者が求めたばかりの
  // 隔離を黙って無効にしていた。設定はこれを有効にする文書化された方法（環境変数は厳しくするだけ）なので、
  // 正規化されていなかった側こそ運用者が実際に使う側だった。
  // 【補足】strictest は POLICIES 配列内の位置（off < auto < required < tiered）が大きい方を「厳しい」とみなす。
  const setting = settings.sandbox?.trim().toLowerCase();
  const fromSettings =
    setting && POLICIES.includes(setting)
      ? (setting as SandboxPolicy)
      : undefined;
  const strictest = (a: SandboxPolicy, b: SandboxPolicy) =>
    POLICIES.indexOf(a) >= POLICIES.indexOf(b) ? a : b;
  if (fromEnv && fromSettings) return strictest(fromEnv, fromSettings);
  return fromEnv ?? fromSettings ?? 'off';
}

// 【補足】検出結果のメモ化（プロセス内キャッシュ）。undefined = 未検査、null = どのランタイムも応答しない。
let probed: ContainerRuntime | null | undefined;

/**
 * The first runtime whose daemon actually answers, or null.
 *
 * `<rt> info` rather than presence on `PATH`: a docker client with no
 * reachable daemon is the shape that otherwise fails deep inside the first
 * command, after an install has already burned minutes — the same reason
 * `qwen-autofix.yml` preflights the daemon before its sandboxed agent starts.
 *
 * 日本語
 * デーモンが実際に応答する最初のランタイム。なければ null。
 * `PATH` 上にあるかではなく `<rt> info` で確かめる。デーモンに到達できない docker クライアントは、
 * インストールで数分を費やした後、最初のコマンドの奥深くで失敗する形になるため。`qwen-autofix.yml` が
 * サンドボックス化したエージェントを起動する前にデーモンを事前確認しているのと同じ理由。
 */
export function containerRuntime(): ContainerRuntime | null {
  if (probed !== undefined) return probed;
  probed = firstAnsweringRuntime(daemonAnswers);
  return probed;
}

/**
 * The decision, separated from the memo and the spawn so it can be asked.
 *
 * Order is the whole content: `RUNTIMES` is tried in sequence and the first
 * one whose daemon answers wins, so a client installed but not running never
 * shadows one that is.
 *
 * 日本語
 * 判定ロジックを、メモ化とプロセス起動から切り離して単体で問えるようにしたもの。
 * 中身は順序がすべて。`RUNTIMES` を順に試し、デーモンが応答した最初のものを採用するので、
 * インストールされているが動いていないクライアントが、動いているものを隠すことはない。
 */
export function firstAnsweringRuntime(
  answers: (runtime: ContainerRuntime) => boolean,
): ContainerRuntime | null {
  for (const runtime of RUNTIMES) {
    if (answers(runtime)) return runtime;
  }
  return null;
}

/** `<rt> info` — a real round trip to the daemon, not presence on `PATH`. （`<rt> info` を実行し、`PATH` 上の有無ではなくデーモンとの実際の往復で確かめる。） */
function daemonAnswers(runtime: ContainerRuntime): boolean {
  const r = spawnSync(runtime, ['info'], {
    stdio: 'ignore',
    timeout: 30_000,
    env: runtimeClientEnv(),
  });
  return !r.error && r.status === 0;
}

/**
 * Whether the runtime maps container uids through a USER NAMESPACE.
 *
 * Rootless podman (its default install mode) and rootless docker run the whole
 * engine inside the invoking user's namespace: container uid 0 is the invoking
 * host user, and every other container uid lands on a host SUBUID around
 * 100000. So the `--user uid:gid` below, which is exactly right on a rootful
 * engine, is exactly wrong here — the container process becomes a stranger to
 * the host-created tree it is mounted on. `npm ci` cannot create `node_modules`
 * inside it (host uid owns it at mode 755, the container is "other"), so the
 * review reports an install failure with no evidence at all — strictly worse
 * than the direct path this feature replaced. And what the container DOES
 * create in the mount comes out subuid-owned, which the host sweeps cannot
 * remove: the cross-run residue `--user` is here to prevent.
 *
 * Dropping `--user` under rootless is not a weakening. The container's root IS
 * the invoking user on the host — the same uid `--user` was naming, reached the
 * way this engine reaches it — so the files land host-owned and sweepable, and
 * nothing gains a host privilege the operator did not already have.
 *
 * Unknown answers rootful, which keeps `--user`. The two failure directions are
 * not symmetric: guessing rootful on a rootless host breaks the run loudly,
 * while guessing rootless on a ROOTFUL one silently runs the reviewed code as
 * real uid 0 with this mount writable, and leaves root-owned residue behind.
 * A probe that cannot answer must not pick the silent one.
 *
 * 日本語
 * ランタイムがコンテナの uid をユーザー名前空間（user namespace）経由で対応付けているか。
 *
 * rootless の podman（既定のインストール形態）や rootless docker は、エンジン全体を呼び出しユーザーの名前空間内で
 * 動かす。コンテナの uid 0 はホストの呼び出しユーザーであり、それ以外の uid はホストの 100000 前後の SUBUID に
 * 対応する。そのため rootful エンジンではまさに正しい下記の `--user uid:gid` が、ここではまさに誤りになる。
 * コンテナのプロセスが、マウントされたホスト作成のツリーにとって他人になってしまう。`npm ci` はその中に
 * `node_modules` を作れず（ホスト uid がモード 755 で所有し、コンテナは "other"）、レビューは証拠のない
 * インストール失敗を報告する。これはこの機能が置き換えた直接実行より明らかに悪い。さらにコンテナが
 * マウント内に作ったものは subuid 所有になり、ホスト側の掃除で削除できない。これこそ `--user` で防ぎたい実行間の残留物である。
 *
 * rootless で `--user` を外しても弱体化ではない。コンテナの root はホスト上の呼び出しユーザーそのもの
 * （`--user` が指定していたのと同じ uid を、このエンジンなりの方法で指す）なので、ファイルはホスト所有で
 * 掃除可能になり、運用者がもともと持たない権限を得るものは何もない。
 *
 * 判定できない場合は rootful とみなし、`--user` を残す。2 つの失敗方向は対称ではない。rootless ホストで
 * rootful と推測すると実行は目に見えて失敗するが、rootful ホストで rootless と推測すると、レビュー対象コードを
 * このマウントが書き込み可能な状態で本物の uid 0 として黙って実行し、root 所有の残留物を残す。
 * 答えられないプローブが、黙って失敗する側を選んではならない。
 */
export function runtimeIsRootless(
  runtime: ContainerRuntime,
  read: (rt: ContainerRuntime) => string = cachedInfoDocument,
): boolean {
  return hasRootlessMarker(read(runtime));
}

/**
 * The runtime's `info` document, or an empty string if it could not be had.
 *
 * Empty is what makes the unknown case answer rootful WITHOUT a decision: an
 * empty document carries no marker, so the predicate above says false on its
 * own, and there is no second code path holding a literal that a mutant could
 * flip the other way. The direction matters — see `runtimeIsRootless`.
 *
 * 日本語
 * ランタイムの `info` ドキュメント。取得できなければ空文字列。
 * 空であることが、「判定できない場合は rootful」を判断なしに実現する。空のドキュメントにはマーカーがないので
 * 上の述語は自然に false を返し、ミュータント（mutant）で反転され得るリテラルを持つ第二の経路が存在しない。
 * この方向が重要な理由は `runtimeIsRootless` を参照。
 */
export function readInfoDocument(runtime: ContainerRuntime): string {
  try {
    const r = spawnSync(runtime, ['info', '--format', '{{json .}}'], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: runtimeClientEnv(),
    });
    if (r.error || r.status !== 0) return '';
    return String(r.stdout ?? '');
  } catch {
    return '';
  }
}

/** One `info` spawn per runtime per process, not one per command. （`info` の起動はコマンドごとではなく、ランタイムごと・プロセスごとに 1 回。） */
function cachedInfoDocument(runtime: ContainerRuntime): string {
  const cached = infoDocuments.get(runtime);
  if (cached !== undefined) return cached;
  const doc = readInfoDocument(runtime);
  infoDocuments.set(runtime, doc);
  return doc;
}

const infoDocuments = new Map<ContainerRuntime, string>();

/** What a caller must do with one command. （1 つのコマンドを呼び出し側がどう実行すべきか。） */
// 【補足】判別可能なユニオン型（discriminated union）。kind が 'direct'（ホストで直接、disclose は開示文）、
// 'container'（docker/podman）、'microvm'（firecracker/vfkit のブリッジ経由）、'refused'（実行拒否と理由）。
// 呼び出し元（build-test.ts など）は kind で分岐して実行方法を変える。
export type SandboxVerdict =
  | { kind: 'direct'; disclose?: string }
  | { kind: 'container'; runtime: ContainerRuntime }
  | {
      kind: 'microvm';
      backend: 'firecracker' | 'vfkit';
      socketPath: string;
      workerPidFile?: string;
    }
  | { kind: 'refused'; reason: string };

/**
 * Decide once, for this run, how the PR's commands are to be executed.
 *
 * `SANDBOX` set means this process is ALREADY inside the CLI's own sandbox
 * (`sandbox.ts` sets it to the seatbelt profile or the container name), so a
 * container here would be a container inside a container: the outer boundary
 * is the one the operator asked for, and this returns `direct`.
 *
 * 日本語
 * この実行について、PR のコマンドをどう実行するかを 1 回だけ決める。
 * `SANDBOX` が設定されていれば、このプロセスはすでに CLI 自身のサンドボックスの中にいる（`sandbox.ts` が
 * seatbelt プロファイル名かコンテナ名を設定する）ので、ここでコンテナを使うとコンテナの中のコンテナになる。
 * 外側の境界が運用者の求めたものであり、この関数は `direct` を返す。
 *
 * 【注意: 実装との差異】上の最後の段落は古い説明。関数本体の `NOTE:` コメントにあるとおり、現在の実装は
 * `SANDBOX` が設定されていても `direct` を返す近道をとらず、通常どおり方針とランタイム検出で判定する
 * （`SANDBOX` は開示文・拒否理由の文面を変えるだけ）。
 * 【補足】判定の流れ: 1) tiered または強制ハードウェア → 信頼度分類 + バックエンド選択（container/microvm/refused）
 * 2) off → direct（開示文付き） 3) ハードウェアバックエンドが明示指定 → microvm か refused
 * 4) ランタイムが応答 → container 5) required → refused 6) それ以外（auto）→ direct。
 */
export function sandboxVerdict(
  policy: SandboxPolicy = sandboxPolicy(),
  env: NodeJS.ProcessEnv = process.env,
  // Injected so a test's outcome does not depend on whether the machine
  // running it happens to have a daemon — this decides whether the reviewed
  // code is contained, and a test that answers differently on two machines
  // pins nothing.
  // テストの結果が、実行マシンにたまたまデーモンがあるかに左右されないよう注入可能にしている。これは
  // レビュー対象コードを隔離するかを決めるもので、マシンによって答えが変わるテストは何も保証しない。
  probe: () => ContainerRuntime | null = containerRuntime,
  trustContext?: ReviewTrustInput,
  hostProbe?: ReviewBackendProbe,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): SandboxVerdict {
  const forceHardware = forceHardwareRequested(env, fileSourced);
  const requestedBackend = requestedSandboxBackend(env, fileSourced);

  if (policy === 'tiered' || forceHardware) {
    const trust = classifyReviewTrust(trustContext, env, fileSourced);
    const selection = selectReviewSandboxBackend({
      executionClass: trust.executionClass,
      requestedBackend,
      containerRuntime: probe(),
      hostProbe,
    });
    if (selection.kind === 'container') {
      return { kind: 'container', runtime: selection.runtime };
    }
    if (selection.kind === 'hardware-bridge') {
      return {
        kind: 'microvm',
        backend: selection.backend,
        socketPath: selection.socketPath,
        ...(selection.workerPidFile
          ? { workerPidFile: selection.workerPidFile }
          : {}),
      };
    }
    const reasons =
      trust.escalationReasons.length > 0 ||
      (trust.downgradeReasons?.length ?? 0) > 0
        ? ` [${[...trust.escalationReasons, ...(trust.downgradeReasons ?? [])].join(', ')}]`
        : '';
    return {
      kind: 'refused',
      reason: `tiered sandbox (${trust.prTrust} -> ${trust.executionClass}${reasons}): ${selection.reason}`,
    };
  }

  // NOTE: `SANDBOX` being set is NOT a shortcut past the policy. The first cut
  // returned `direct` for it, reasoning that the outer boundary is the one the
  // operator asked for — which is wrong for the property this module is about.
  // The CLI's own sandbox constrains the filesystem and the network; it hands
  // the child `process.env` entire, secrets included, and stripping those is
  // half of what `required` promises. An already-sandboxed session that also
  // wants an env allowlist gets it the same way everyone else does: the probe
  // below finds a runtime or it does not, and `required` refuses if it does
  // not. The disclosure survives on the direct path, where it is useful.
  // 注意: `SANDBOX` が設定されていても方針を飛ばす近道にはならない。最初の実装はその場合に `direct` を返し、
  // 外側の境界が運用者の求めたものだと考えたが、このモジュールが扱う性質にとってそれは誤り。CLI 自身の
  // サンドボックスはファイルシステムとネットワークを制限するが、子プロセスには秘密情報を含む `process.env` を
  // まるごと渡す。それを取り除くことは `required` が約束する内容の半分である。すでにサンドボックス内の
  // セッションで環境変数の許可リストも必要なら、他と同じ方法で得る。下のプローブがランタイムを見つけるか
  // 見つけないかであり、見つからなければ `required` は拒否する。開示文は役に立つ直接実行の経路に残している。
  if (policy === 'off') {
    return {
      kind: 'direct',
      disclose:
        'the PR’s own build and test commands ran as you, in your environment — ' +
        'set review.sandbox to "auto", "required", or "tiered" to isolate them',
    };
  }

  if (
    requestedBackend === 'firecracker' ||
    requestedBackend === 'vfkit' ||
    requestedBackend === 'provider-vm'
  ) {
    const selection = selectReviewSandboxBackend({
      executionClass: 'hardware-isolated',
      requestedBackend,
      containerRuntime: probe(),
      hostProbe,
    });
    if (selection.kind === 'hardware-bridge') {
      return {
        kind: 'microvm',
        backend: selection.backend,
        socketPath: selection.socketPath,
        ...(selection.workerPidFile
          ? { workerPidFile: selection.workerPidFile }
          : {}),
      };
    }
    return {
      kind: 'refused',
      reason:
        selection.kind === 'container'
          ? `requested hardware backend "${requestedBackend}" cannot fall back to a shared-kernel container`
          : selection.reason,
    };
  }

  const runtime = probe();
  if (runtime) return { kind: 'container', runtime };
  if (policy === 'required') {
    return {
      kind: 'refused',
      reason:
        'review.sandbox is "required" and no container runtime answered ' +
        `(tried ${RUNTIMES.join(', ')})` +
        (env['SANDBOX']
          ? ' — this session is itself sandboxed, which constrains the ' +
            'filesystem but still hands the PR’s commands this process’s ' +
            'environment, so it does not satisfy "required"'
          : ''),
    };
  }
  return {
    kind: 'direct',
    disclose: env['SANDBOX']
      ? 'no container runtime answered; the PR’s commands ran inside this session’s own sandbox, which does not strip its environment'
      : 'no container runtime answered, so the PR’s commands ran directly',
  };
}

/**
 * The one place a `required` / `tiered` refusal becomes an outcome.
 *
 * `sandboxVerdict` can say `refused`, and the first cut left acting on it to
 * "the caller" — where no caller acted, so `required` ran the reviewed code
 * unsandboxed with the full environment and the policy meant nothing. It has
 * to be decided ONCE, at the top of a phase, before anything executes:
 *
 * - the two spawn sites cannot refuse usefully — by the time they are reached
 *   the phase has committed to producing a verdict, and a per-command refusal
 *   would read as a build failure rather than as absent evidence;
 * - one of them is not even on the path. When the toolchain cannot be scoped
 *   (a yarn/bun repo, no npm or pnpm lockfile — `unsupportedReport`), the
 *   pipeline hands the install/build/test to the AGENT's own shell, which
 *   never passes through `run()` at all. A gate at the spawn would leave that
 *   route wide open under the very policy that forbids it.
 *
 * Returns the reason when the phase must not execute the reviewed repository's
 * code, or null when it may.
 *
 * 日本語
 * `required` / `tiered` による拒否を実際の結果に変える唯一の場所。
 *
 * `sandboxVerdict` は `refused` を返せるが、最初の実装はそれへの対応を「呼び出し側」に任せ、実際には
 * どの呼び出し側も対応しなかった。そのため `required` でもレビュー対象コードをサンドボックスなし・全環境変数付きで
 * 実行しており、方針は意味をなしていなかった。これはフェーズの先頭で、何かを実行する前に「1 回」決める必要がある:
 *
 * - 2 つのプロセス起動箇所では有効に拒否できない。そこに到達した時点でフェーズは判定を出すことを確定しており、
 *   コマンド単位の拒否は「証拠がない」ではなく「ビルド失敗」と読まれてしまう。
 * - そのうち 1 つはそもそも経路上にない。ツールチェーンのスコープを決められない場合（yarn/bun のリポジトリで
 *   npm や pnpm のロックファイルがない — `unsupportedReport`）、パイプラインはインストール/ビルド/テストを
 *   エージェント自身のシェルに任せ、`run()` を一切通らない。起動箇所での検査では、それを禁じる方針の下で
 *   その経路が開いたままになる。
 *
 * フェーズがレビュー対象リポジトリのコードを実行してはならない場合はその理由を、実行してよい場合は null を返す。
 * 【補足】呼び出し元: review/build-test.ts、review/test-efficacy.ts、review/test-delta.ts のフェーズ開始時。
 */
export function refuseUnsandboxedPhase(
  // The tree this phase would execute in. Required, because "is a runtime
  // running" is the wrong question — see below.
  // このフェーズが実行するツリー。必須なのは「ランタイムが動いているか」が誤った問いだから（下記参照）。
  root: string,
  verdict?: SandboxVerdict,
  mountRoot: (cwd: string) => string | null = mountRootFor,
  policy: SandboxPolicy = sandboxPolicy(),
  trustContext?: ReviewTrustInput,
): string | null {
  const resolvedVerdict =
    verdict ??
    sandboxVerdict(policy, process.env, containerRuntime, trustContext);
  if (resolvedVerdict.kind === 'refused') return resolvedVerdict.reason;
  if (resolvedVerdict.kind === 'direct') return null;
  if (resolvedVerdict.kind === 'microvm') {
    // MicroVM bridge packs workspace files by content over UDS/vsock instead of
    // RW-mounting a host temp dir, so `.qwen/tmp` mountability is not required;
    // the bridge socket itself must remain a non-symlinked Unix socket.
    // microVM ブリッジはホストの一時ディレクトリを読み書き可能でマウントせず、ワークスペースのファイルを内容ごと
    // UDS/vsock で送るので、`.qwen/tmp` がマウント可能である必要はない。ただしブリッジのソケット自体は
    // シンボリックリンクでない Unix ソケットでなければならない。
    const check = validateBridgeSocketEndpoint(resolvedVerdict.socketPath);
    return check.ok
      ? null
      : `microVM bridge (${resolvedVerdict.backend}) unavailable: ${check.reason}`;
  }
  // Only `required` and `tiered` turn an unmountable tree into a refusal. Under
  // `auto` the contract is "contain it when that is possible" — a `/review` of
  // a local checkout has no layout to mount, and refusing there would take the
  // build/test and efficacy evidence away from every local review the moment a
  // daemon happened to be running. The first cut of this branch refused
  // regardless of policy and said "required" in a message `auto` could reach.
  // マウントできないツリーを拒否にするのは `required` と `tiered` だけ。`auto` の約束は「可能なら隔離する」で、
  // ローカルのチェックアウトに対する `/review` にはマウントできる配置がない。そこで拒否すると、たまたまデーモンが
  // 動いているだけで全ローカルレビューから build/test と efficacy の証拠が失われる。この分岐の最初の実装は方針に
  // かかわらず拒否し、`auto` でも届くメッセージで "required" と述べていた。
  if (policy !== 'required' && policy !== 'tiered') return null;
  // A runtime answering is not containment. The first cut asked only whether
  // one did, and every route the container cannot actually serve still ran the
  // reviewed code with the full environment under `required`: a `/review` of a
  // local checkout has no `.qwen/tmp` layout to mount, so `mountRootFor`
  // returns null, the command falls through to the direct spawn, and the
  // report is indistinguishable from a contained run. The question the policy
  // asks is whether THIS phase can be contained, and the mount is the half
  // that can fail while the runtime is healthy.
  // ランタイムが応答することは隔離ではない。最初の実装はそれだけを問い、コンテナが実際には扱えない経路は
  // `required` の下でも全環境変数付きでレビュー対象コードを実行していた。ローカルのチェックアウトに対する
  // `/review` にはマウントすべき `.qwen/tmp` の配置がないので `mountRootFor` は null を返し、コマンドは直接起動に
  // 落ち、レポートは隔離された実行と見分けがつかなかった。方針が問うのは「このフェーズを隔離できるか」であり、
  // ランタイムが健全でも失敗し得るのはマウントの側である。
  if (mountRoot(root) === null) {
    return (
      `review.sandbox is "${policy}" and this tree cannot be mounted: it is ` +
      `not under a review temp dir (${root}), which is the layout the ` +
      'container boundary is built on — a review of a local checkout has no ' +
      'such layout, so its commands cannot be contained'
    );
  }
  return null;
}

/**
 * Phase gate for review subcommands that execute reviewed code directly on the
 * host via tmux/bash (`drive`, `ab-drive`, `capture-tui`) and therefore cannot
 * provide a container or hardware-isolated boundary.
 *
 * Refuses fail-closed under `required`, `tiered`, or operator
 * `QWEN_REVIEW_FORCE_HARDWARE=1`. Returns `null` under `off`/`auto`.
 *
 * 日本語
 * tmux/bash でレビュー対象コードをホスト上で直接実行するため、コンテナやハードウェア隔離の境界を提供できない
 * レビューのサブコマンド（`drive`、`ab-drive`、`capture-tui`）向けのフェーズ検査。
 * `required`、`tiered`、または運用者の `QWEN_REVIEW_FORCE_HARDWARE=1` の下では拒否（fail-closed）する。
 * `off`/`auto` では `null` を返す。
 */
export function refuseHostExecutionPhase(
  opts: {
    policy?: SandboxPolicy;
    env?: NodeJS.ProcessEnv;
    trustContext?: ReviewTrustInput;
    fileSourced?: (key: string) => boolean;
  } = {},
): string | null {
  const env = opts.env ?? process.env;
  const fileSourced = opts.fileSourced ?? isFileSourcedEnvKey;
  const policy = opts.policy ?? sandboxPolicy(env, undefined, fileSourced);
  const forceHardware = forceHardwareRequested(env, fileSourced);
  if (policy !== 'required' && policy !== 'tiered' && !forceHardware) {
    return null;
  }
  const trigger = forceHardware
    ? 'QWEN_REVIEW_FORCE_HARDWARE=1'
    : `review.sandbox is "${policy}"`;
  let trustSuffix = '';
  if (opts.trustContext !== undefined) {
    const trust = classifyReviewTrust(opts.trustContext, env, fileSourced);
    const reasons =
      trust.escalationReasons.length > 0 ||
      (trust.downgradeReasons?.length ?? 0) > 0
        ? ` [${[...trust.escalationReasons, ...(trust.downgradeReasons ?? [])].join(', ')}]`
        : '';
    trustSuffix = ` (${trust.prTrust} -> ${trust.executionClass}${reasons})`;
  }
  return (
    `${trigger}${trustSuffix} and ` +
    'host tmux execution cannot provide an isolated sandbox boundary — refusing ' +
    'to run untrusted commands directly on the host'
  );
}

/**
 * Builds the structured `executionBoundary` record embedded into review
 * execution reports (`build-test`, `test-efficacy`, `test-delta`, `drive`,
 * `ab-drive`).
 *
 * 日本語
 * レビューの実行レポート（`build-test`、`test-efficacy`、`test-delta`、`drive`、`ab-drive`）に埋め込む、
 * 構造化された `executionBoundary` レコードを組み立てる。
 * 【補足】方針・PR 信頼度・実行クラス・使ったバックエンド・昇格理由などを記録し、レポートの読み手（人や LLM）が
 * 「どの境界でコードが実行されたか」を後から確認できるようにする。
 */
export function describeExecutionBoundary(opts: {
  policy?: SandboxPolicy;
  verdict?: SandboxVerdict;
  backend?: ReviewSandboxBackend;
  trustContext?: ReviewTrustInput;
  teardownStatus?: ReviewTeardownStatus;
  note?: string;
  env?: NodeJS.ProcessEnv;
  fileSourced?: (key: string) => boolean;
}): ReviewExecutionBoundary {
  const env = opts.env ?? process.env;
  const fileSourced = opts.fileSourced ?? isFileSourcedEnvKey;
  const policy = opts.policy ?? sandboxPolicy(env, undefined, fileSourced);
  // No trust context means this execution was never classified — saying
  // `unknown -> hardware-isolated` here would contradict a `direct` backend
  // and describe a rule that was never applied.
  // 信頼度の文脈がないのは、この実行が分類されなかったことを意味する。ここで `unknown -> hardware-isolated` と
  // 書くと `direct` バックエンドと矛盾し、適用されていない規則を記述することになる。
  const trust =
    opts.trustContext === undefined
      ? null
      : classifyReviewTrust(opts.trustContext, env, fileSourced);
  const executionClass: ReviewBoundaryExecutionClass =
    trust?.executionClass ?? 'unclassified';
  const backend: ReviewSandboxBackend =
    opts.backend ??
    (opts.verdict?.kind === 'container'
      ? 'container'
      : opts.verdict?.kind === 'microvm'
        ? opts.verdict.backend
        : opts.verdict?.kind === 'refused'
          ? 'refused'
          : 'direct');
  return {
    policy,
    prTrust: trust?.prTrust ?? 'unknown',
    executionClass,
    backend,
    escalationReasons: trust?.escalationReasons ?? [],
    ...(trust?.downgradeReasons?.length
      ? { downgradeReasons: trust.downgradeReasons }
      : {}),
    ...(opts.teardownStatus !== undefined
      ? { teardownStatus: opts.teardownStatus }
      : {}),
    ...(opts.note !== undefined ? { note: opts.note } : {}),
  };
}

/** Whether one command needs the network. （1 つのコマンドがネットワークを必要とするか。install のみネットワークを許可される。） */
export type CommandKind = 'install' | 'build' | 'test';

/**
 * Whether a hand-off report must become a refusal.
 *
 * The hand-off — `toolchain: "unsupported"`, which the brief reads as "install
 * and build it yourself" — is an execution that leaves this process for an
 * agent's own shell, contained by nothing here. Under `required` / `tiered`
 * that is the one route the phase gate cannot catch, because the gate passes
 * exactly when a runtime answered and the tree is mountable, which is when a
 * repo the adapters cannot scope still reaches the hand-off.
 *
 * A predicate, and exported, because the first attempt at this lived inline as
 * `!applicable` — the filtered adapter ARRAY, never falsy — and shipped as dead
 * code that no test could see.
 *
 * 日本語
 * 引き渡し（hand-off）のレポートを拒否に変えるべきか。
 *
 * 引き渡し（`toolchain: "unsupported"`。指示書はこれを「自分でインストールしてビルドせよ」と読む）は、
 * このプロセスを離れてエージェント自身のシェルで行われる実行で、ここでは何にも隔離されない。
 * `required` / `tiered` の下ではこれがフェーズ検査で捕まえられない唯一の経路である。フェーズ検査はランタイムが
 * 応答しツリーがマウント可能なときにちょうど通過し、アダプターがスコープを決められないリポジトリはそのときも
 * 引き渡しに到達するからである。
 *
 * 述語として切り出してエクスポートしているのは、最初の試みがインラインの `!applicable`（フィルター後のアダプター
 * 「配列」で、決して falsy にならない）として書かれ、どのテストからも見えないデッドコードとして出荷されたため。
 */
export function handOffRefused(
  toolchain: string,
  policy: SandboxPolicy = sandboxPolicy(),
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): boolean {
  return (
    toolchain === 'unsupported' &&
    (policy === 'required' ||
      policy === 'tiered' ||
      forceHardwareRequested(env, fileSourced))
  );
}

/**
 * The path a tree has INSIDE the container.
 *
 * The bind mount is created from the root's realpath, so a tree named by a
 * path that differs from its canonical spelling — `/var` against
 * `/private/var` on macOS is the everyday case — is present in the container
 * under the canonical name only. Handing `--workdir` the lexical spelling
 * then names a directory the container does not have, and every command
 * fails before it starts.
 *
 * Null when neither the tree NOR its parent can be canonicalised — a tree
 * whose directory went away under a cancelled run. Not the same question as
 * `mountRootFor`'s: that one decides whether a root can be mounted at all,
 * this one only spells a path that already lives under one.
 *
 * 日本語
 * コンテナ「内」でのツリーのパス。
 *
 * バインドマウントはルートの realpath から作られるので、正規の表記と異なるパスで指定されたツリー
 * （macOS の `/var` と `/private/var` が日常的な例）は、コンテナ内では正規名でしか存在しない。
 * 字面どおりの表記を `--workdir` に渡すとコンテナにないディレクトリを指し、すべてのコマンドが開始前に失敗する。
 *
 * ツリーもその親も正規化できない（キャンセルされた実行でディレクトリが消えた）場合は null。`mountRootFor` とは
 * 別の問いである。あちらはルートをマウントできるかを決め、こちらはすでにその配下にあるパスを表記するだけ。
 */
export function containerPathFor(cwd: string): string | null {
  const resolved = resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    // Not created yet — a probe tree named before it is built. Its PARENT is,
    // and the mount uses the parent's canonical spelling, so canonicalise that
    // and re-attach the leaf.
    // まだ作られていない（ビルド前に名前を決めたプローブ用ツリー）。親は存在し、マウントは親の正規表記を
    // 使うので、親を正規化して末尾の名前をつなぎ直す。
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return null;
    }
  }
}

export interface ContainerCommandOptions {
  /** Where the command runs — a tree under `tmpDir`. （コマンドを実行する場所。`tmpDir` 配下のツリー。） */
  cwd: string;
  /** The container's name, so a timeout can reach it — see `containerName`. （タイムアウト時に対象を特定できるようにするためのコンテナ名。`containerName` 参照。） */
  name: string;
  /** The review temp dir (`<repo>/.qwen/tmp`): the mount, and the farm's far end. （レビュー用一時ディレクトリ。マウント対象であり、依存関係ファームのリンク先でもある。） */
  tmpDir: string;
  kind: CommandKind;
  /**
   * The heap a build or an install gets — the number `declaredBuildHeapMb`
   * read from the root build script, never an inherited `NODE_OPTIONS`.
   * Ignored for a test.
   *
   * 日本語
   * ビルドやインストールに与えるヒープサイズ。ルートのビルドスクリプトから `declaredBuildHeapMb` が読んだ値で、
   * 継承した `NODE_OPTIONS` は決して使わない。テストでは無視する。
   */
  heapMb?: number;
  /**
   * The tree's own npm `node-options`, as npm inside the container computes
   * them (`npmNodeOptions`, asked in the environment `containerCommandEnv`
   * builds), which it hands a lifecycle script in place of `NODE_OPTIONS`.
   * Raised to `heapMb` with the rest kept, never replaced.
   *
   * 日本語
   * ツリー自身の npm `node-options`。コンテナ内の npm が計算するもの（`containerCommandEnv` が作る環境で問い合わせた
   * `npmNodeOptions`）で、npm はライフサイクルスクリプトに `NODE_OPTIONS` の代わりにこれを渡す。
   * 置き換えず、他のオプションを残したままヒープだけ `heapMb` まで引き上げる。
   */
  npmNodeOptions?: string;
  runtime: ContainerRuntime;
  image: string;
  /**
   * Whether `runtime` maps uids through a user namespace — see
   * `runtimeIsRootless`. Passed IN rather than probed here so the argv this
   * builds stays a pure function of its inputs, and so both call sites answer
   * the question once per review instead of once per command.
   *
   * 日本語
   * `runtime` が uid をユーザー名前空間で対応付けるか（`runtimeIsRootless` 参照）。ここで検査せず引数で受けるのは、
   * 組み立てる argv を入力だけで決まる純粋関数に保ち、2 つの呼び出し箇所がコマンドごとではなくレビューごとに
   * 1 回だけ判定すれば済むようにするため。
   */
  rootless: boolean;
}

/**
 * The argv that runs `command` in a container, for `spawnSync` WITHOUT a
 * shell — the command itself still reaches a shell, inside.
 *
 * 日本語
 * `command` をコンテナで実行する argv。`spawnSync` にはシェルなしで渡すが、コマンド自体はコンテナ内のシェルに届く。
 * 【注意: 実装との差異】この JSDoc は直後の `containerSeq` ではなく、下の `containerCommand()` の説明。
 * 【補足】containerSeq は同一プロセス内でコンテナ名を一意にするための連番。
 */
let containerSeq = 0;

/** A name no other run of this pipeline can collide with. （このパイプラインの他の実行と衝突しない名前。PID・時刻・連番から作る。） */
export function containerName(): string {
  return `qwen-review-${process.pid}-${Date.now().toString(36)}-${containerSeq++}`;
}

/**
 * Whether a boxed spawn left its container behind.
 *
 * `status === null` is exactly "the client did not exit normally", and it is
 * one condition rather than a list of causes on purpose: the first cut reaped
 * on `spawnTimedOut` alone, which is true for ETIMEDOUT and false for a
 * `maxBuffer` overflow — and a reviewed command writing 64 MB to stdout is a
 * postinstall away. The two call sites had drifted to different conditions,
 * which is how one of them came to miss a case the other caught.
 *
 * A normal exit needs no reaping: `--rm` has already fired. A client that
 * never spawned has no container, and the reap is a silent no-op.
 *
 * 日本語
 * コンテナ付きで起動したプロセスが、コンテナを残したままになっているか。
 *
 * `status === null` はまさに「クライアントが正常終了しなかった」を意味し、原因の列挙ではなく 1 つの条件に
 * しているのは意図的。最初の実装は `spawnTimedOut` だけで後始末しており、これは ETIMEDOUT では true だが
 * `maxBuffer` 超過では false になる。レビュー対象コマンドが stdout に 64MB 書くのは postinstall 1 つで可能だ。
 * 2 つの呼び出し箇所が別々の条件にずれていき、一方が他方の捕まえるケースを見逃すことになった。
 *
 * 正常終了なら後始末は不要（`--rm` がすでに動いている）。起動すらしなかったクライアントにはコンテナがなく、
 * 後始末は何もしない。
 */
export function boxedRunLeftContainer(status: number | null): boolean {
  return status === null;
}

/**
 * Kill a container the deadline could not.
 *
 * Best-effort by construction: this runs after a timeout has already cost the
 * phase its result, so a failure here must not become a second one. What it
 * must not do is nothing — see `containerCommand`'s `--name` comment for what
 * survives otherwise.
 *
 * 日本語
 * 期限で止められなかったコンテナを強制削除する。
 * 性質上ベストエフォート。これはタイムアウトですでにフェーズの結果が失われた後に動くので、ここでの失敗を
 * 二つ目の失敗にしてはならない。ただし何もしないことは許されない。そうしないと何が残るかは
 * `containerCommand` の `--name` に関するコメントを参照。
 */
export function killContainer(
  runtime: ContainerRuntime,
  name: string,
  spawn: typeof spawnSync = spawnSync,
): void {
  try {
    spawn(runtime, ['rm', '-f', name], {
      stdio: 'ignore',
      timeout: 30_000,
      env: runtimeClientEnv(),
    });
  } catch {
    // Nothing to add: the caller is already reporting the timeout.
    // 付け加えることはない。呼び出し側がすでにタイムアウトを報告している。
  }
}

/** Bounded PID ceiling for lightweight review containers (stops fork bombs while fitting concurrent Vitest/esbuild workers). （軽量なレビュー用コンテナの PID 数上限。フォーク爆弾を止めつつ、並行する Vitest/esbuild のワーカーは収まる値。） */
export const CONTAINER_PIDS_LIMIT = 512;

export interface ContainerReapResult {
  status: ReviewTeardownStatus;
  detail?: string;
}

/**
 * Kill a container the deadline could not, then verify via `inspect` that it
 * is no longer running. Returns a verifiable `ReviewTeardownStatus` so callers
 * can surface leaked containers instead of silently ignoring teardown failure.
 *
 * 日本語
 * 期限で止められなかったコンテナを強制削除し、`inspect` で動いていないことを確認する。検証可能な
 * `ReviewTeardownStatus` を返すので、呼び出し側は後始末の失敗を黙って無視せず、残ったコンテナを報告できる。
 * 【補足】判定: inspect が成功し Running=false → clean（Running=true や想定外の出力は failed）、
 * inspect の stderr が "no such container/object" → clean（削除済み）、
 * rm が失敗しておらず inspect が stderr なしで非 0 終了 → clean、それ以外（rm/inspect の起動失敗を含む）→ failed（詳細付き）。
 */
export function reapContainer(
  runtime: ContainerRuntime,
  name: string,
  spawn: typeof spawnSync = spawnSync,
): ContainerReapResult {
  let rmFailedDetail: string | undefined;
  try {
    const rm = spawn(runtime, ['rm', '-f', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 30_000,
      env: runtimeClientEnv(),
    });
    if (rm.error) {
      rmFailedDetail = `${runtime} rm -f ${name} error: ${rm.error.message}`;
    } else if (rm.status !== 0) {
      const rmErr = String(rm.stderr ?? '').trim();
      rmFailedDetail = `${runtime} rm -f ${name} exited ${String(rm.status)}${rmErr ? `: ${rmErr}` : ''}`;
    }
  } catch (err) {
    return {
      status: 'failed',
      detail: `failed to invoke ${runtime} rm -f ${name}: ${(err as Error).message}`,
    };
  }
  try {
    const inspect = spawn(
      runtime,
      ['inspect', '--format', '{{.State.Running}}', name],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        env: runtimeClientEnv(),
      },
    );
    if (inspect.error) {
      return {
        status: 'failed',
        detail: `could not verify teardown of ${name}: ${inspect.error.message}`,
      };
    }
    const stdout = String(inspect.stdout ?? '')
      .trim()
      .toLowerCase();
    const stderr = String(inspect.stderr ?? '').trim();
    if (inspect.status === 0) {
      if (stdout === 'false') return { status: 'clean' };
      return {
        status: 'failed',
        detail:
          stdout === 'true'
            ? `container ${name} is still running after ${runtime} rm -f`
            : `unexpected ${runtime} inspect output for ${name}: ${JSON.stringify(stdout)}`,
      };
    }
    if (/no such (?:container|object)/i.test(stderr)) {
      return { status: 'clean' };
    }
    if (!rmFailedDetail && stderr === '') {
      return { status: 'clean' };
    }
    return {
      status: 'failed',
      detail:
        `could not confirm removal of ${name} (inspect exited ${String(inspect.status)}` +
        `${stderr ? `: ${stderr}` : ''}` +
        `${rmFailedDetail ? `; ${rmFailedDetail}` : ''})`,
    };
  } catch (err) {
    return {
      status: 'failed',
      detail: `could not verify teardown of ${name}: ${(err as Error).message}`,
    };
  }
}

// 【補足】`docker run` / `podman run` の引数を組み立てる。主なオプション:
// --rm（終了時に削除）、--init（PID 1 にシグナルを中継する init を入れる）、--cap-drop=ALL（Linux ケーパビリティを全削除）、
// --security-opt=no-new-privileges（setuid 等による権限昇格を禁止）、--pids-limit、--name、--volume（tmpDir を同じパスでマウント）、
// --workdir、install 以外は --network none、--user（rootful 時）、--tmpfs（HOME）、--env（許可リストの環境変数）。
// 呼び出し元: review/build-test.ts、review/test-efficacy.ts。
export function containerCommand(
  command: string,
  opts: ContainerCommandOptions,
): { file: string; args: string[] } {
  const args = [
    'run',
    '--rm',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--pids-limit=${CONTAINER_PIDS_LIMIT}`,
    // A NAME, so the deadline has something to aim at. `--rm` fires only when
    // the container exits on its own, and a `spawnSync` timeout kills the
    // runtime CLIENT — measured on docker 29.1.3, an attached client forwards
    // the signal and waits rather than dying, and a workload whose own trap
    // ignores it keeps running with this mount writable, past the budget and
    // past the end of the review. On a persistent runner that is one orphan
    // per malicious review, holding the tree other agents are reading.
    // 期限が狙いをつけられるよう名前を付ける。`--rm` はコンテナが自分で終了したときしか働かず、`spawnSync` の
    // タイムアウトが終了させるのはランタイムの「クライアント」である。docker 29.1.3 で実測したところ、アタッチされた
    // クライアントはシグナルを転送して待ち続けて死なず、自前の trap でそれを無視するワークロードは、このマウントを
    // 書き込み可能なまま予算もレビューの終了も越えて動き続ける。永続的なランナーでは、悪意あるレビュー 1 件ごとに
    // 孤児コンテナが 1 つ残り、他のエージェントが読んでいるツリーを握り続けることになる。
    '--name',
    opts.name,
    // One ephemeral container per command, deliberately. A long-lived one per
    // phase would be cheaper by a few hundred milliseconds a run — against a
    // 540-second budget, one to two percent — and would re-introduce exactly
    // the cross-run state this pipeline has spent rounds closing: a tracked
    // file one run rewrote, an ignored plant a sweep honoured. `--rm` is
    // isolation by construction rather than by hygiene.
    // コマンドごとに使い捨てのコンテナを 1 つ使うのは意図的。フェーズごとに長寿命のコンテナを使えば 1 回あたり
    // 数百ミリ秒安くなる（540 秒の予算に対して 1〜2%）が、このパイプラインが何ラウンドもかけて塞いできた
    // 実行間の状態（ある実行が書き換えた追跡ファイル、掃除が尊重してしまった無視対象の仕込み）を再び持ち込む。
    // `--rm` は衛生管理ではなく構造による隔離である。
    '--volume',
    `${opts.tmpDir}:${opts.tmpDir}`,
    '--workdir',
    opts.cwd,
  ];
  if (opts.kind !== 'install') args.push('--network', 'none');
  // The container writes into a mount the HOST pipeline then has to clean up —
  // `node_modules` after an install timeout, the tree itself at `discardWorktree`,
  // the sweeps. The default image runs as root (`node:22-slim`, no `USER`), so
  // without this every one of those hits EACCES and the residue accumulates
  // across reviews: the cross-run-state class this pipeline has spent rounds
  // closing. `utils/sandbox.ts` maps the same pair for the same hazard on the
  // same image lineage, and honours the same opt-out.
  //
  // Known limit, stated rather than papered over: `--user` with a bare
  // uid:gid leaves that uid absent from the container's `/etc/passwd`, so a
  // tool that calls `getpwuid` (rather than reading `$HOME`) still sees an
  // unknown user. `utils/sandbox.ts` avoids that by starting as root and
  // `useradd`-ing the host's ids — machinery this does not need, because what
  // runs here is a shell command, not the CLI whose `os.userInfo()` requires
  // the entry. If a toolchain turns out to need it, that is the shape to copy.
  //
  // 日本語
  // コンテナはマウントに書き込み、それをホスト側のパイプラインが後で片付ける必要がある（インストールの
  // タイムアウト後の `node_modules`、`discardWorktree` でのツリー自体、各種の掃除）。既定のイメージは root で動く
  // （`node:22-slim`、`USER` なし）ので、これがないとそれらがすべて EACCES になり、残留物がレビューをまたいで
  // 蓄積する。このパイプラインが何ラウンドもかけて塞いできた実行間の状態の類である。`utils/sandbox.ts` も
  // 同系統のイメージで同じ危険に対して同じ uid:gid の組を対応付け、同じ無効化手段を尊重している。
  //
  // 既知の制限（ごまかさずに書いておく）: 素の uid:gid で `--user` を指定すると、その uid はコンテナの
  // `/etc/passwd` に存在しないので、（`$HOME` を読むのではなく）`getpwuid` を呼ぶツールは未知のユーザーと見る。
  // `utils/sandbox.ts` は root で起動してホストの ID を `useradd` することでこれを避けているが、ここで動くのは
  // シェルコマンドであり、`os.userInfo()` にエントリが必要な CLI ではないので、その仕組みは不要。
  // もしそれが必要なツールチェーンが見つかれば、その形を真似ればよい。
  // 【補足】`process.getuid?.()` は Windows では getuid が存在しないため、オプショナル呼び出しで undefined にしている。
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (
    uid !== undefined &&
    gid !== undefined &&
    // Rootless engines remap this uid to a host subuid, which is the one shape
    // where naming it is worse than not — see `runtimeIsRootless`.
    // rootless エンジンはこの uid をホストの subuid に対応付け直すので、指定する方が悪い唯一の形になる
    // （`runtimeIsRootless` 参照）。
    !opts.rootless &&
    // The opt-out is the operator's, not the repository's: a committed
    // `SANDBOX_SET_UID_GID=false` would put the container back to root and
    // leave root-owned residue the host cannot sweep.
    // 無効化の選択権は運用者のもので、リポジトリのものではない。コミットされた `SANDBOX_SET_UID_GID=false` が
    // コンテナを root に戻すと、ホストが掃除できない root 所有の残留物が残る。
    !(
      !isFileSourcedEnvKey('SANDBOX_SET_UID_GID') &&
      process.env['SANDBOX_SET_UID_GID']?.toLowerCase().trim() === 'false'
    )
  ) {
    args.push('--user', `${uid}:${gid}`);
  }
  // `mode=1777` so the mapped uid owns what it writes there: a tmpfs mounts
  // root-owned by default, and `--user` would then be unable to write its own
  // HOME — the very failure this HOME exists to prevent.
  // `mode=1777` にして、対応付けた uid が書いたものを自分で所有できるようにする。tmpfs は既定で root 所有で
  // マウントされるので、そのままだと `--user` は自分の HOME に書けない。この HOME はまさにその失敗を防ぐためにある。
  args.push('--tmpfs', `${CONTAINER_HOME}:rw,mode=1777`);
  // Before the image, or the runtime hands them to `sh -lc` as arguments.
  // イメージ名より前に置く。後ろに置くとランタイムはそれらを `sh -lc` への引数として渡してしまう。
  for (const entry of containerCommandEnv(opts)) args.push('--env', entry);
  // npm's own `node-options` — the mounted tree's `.npmrc` can set it, and npm
  // replaces `NODE_OPTIONS` with it — raised only where it sets less, keeping
  // its other options.
  // npm 自身の `node-options`（マウントされたツリーの `.npmrc` で設定でき、npm は `NODE_OPTIONS` をこれで置き換える）を、
  // 設定値が小さい場合にだけ引き上げ、他のオプションは残す。
  const npm =
    opts.kind === 'test' ||
    opts.heapMb === undefined ||
    opts.npmNodeOptions === undefined
      ? undefined
      : raiseNpmHeap(opts.npmNodeOptions, opts.heapMb);
  if (npm !== undefined) args.push('--env', `npm_config_node_options=${npm}`);
  args.push(opts.image, 'sh', '-lc', command);
  return { file: opts.runtime, args };
}

/**
 * The environment a review command's container gets, as `KEY=value` entries:
 * the `containerEnv` allowlist and, for a build or an install, the declared
 * heap — the channel the direct spawn raises (`buildRunEnv`). Nothing larger
 * can be inherited here: `containerEnv` passes no `NODE_OPTIONS`. The heap is
 * added here, not to `containerEnv`, which subagent workers share. Exported
 * because the host asks npm its `node-options` in this same environment
 * (`npmNodeOptions`).
 *
 * 日本語
 * レビューコマンドのコンテナに渡す環境変数（`KEY=value` 形式）。`containerEnv` の許可リストに加え、ビルドと
 * インストールでは宣言されたヒープ（直接起動の場合に `buildRunEnv` が引き上げるのと同じ経路）を渡す。
 * `containerEnv` は `NODE_OPTIONS` を渡さないので、これより大きな値が継承されることはない。ヒープは、サブエージェントの
 * ワーカーも共有する `containerEnv` ではなくここで追加する。ホストが同じ環境で npm に `node-options` を問い合わせる
 * （`npmNodeOptions`）ためにエクスポートしている。
 */
export function containerCommandEnv(
  opts: Pick<ContainerCommandOptions, 'tmpDir' | 'kind' | 'heapMb'>,
): string[] {
  const entries = containerEnv(join(opts.tmpDir, '.npm-cache'));
  if (opts.kind !== 'test' && opts.heapMb !== undefined) {
    entries.push(`NODE_OPTIONS=--max-old-space-size=${opts.heapMb}`);
  }
  return entries;
}

/**
 * Allowlisted environment map for microVM guest execution (same credential-free
 * allowlist as `containerCommandEnv`, with a guest-local cache path so no host
 * path leaks across the VM boundary).
 *
 * 日本語
 * microVM のゲスト実行用の許可リスト済み環境変数マップ（`containerCommandEnv` と同じ、認証情報を含まない許可リスト。
 * キャッシュパスはゲスト内のものにして、ホストのパスが VM の境界を越えて漏れないようにする）。
 * 【補足】`KEY=value` の配列を最初の '=' で分割してオブジェクトに変換している。
 */
export function guestCommandEnv(
  kind: CommandKind,
  heapMb?: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of containerCommandEnv({
    tmpDir: '/tmp/qwen-review-guest',
    kind,
    heapMb,
  })) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }
  return out;
}

/**
 * The image `qwen --sandbox` itself runs, read from the package manifest that
 * ships with this CLI (`config.sandboxImageUri`) — the same field
 * `sandboxConfig.ts` reads, so the two cannot drift.
 *
 * This is a correction, not a refinement. The first cut hardcoded
 * `ghcr.io/qwenlm/qwen-code/sandbox:latest` and its comment claimed that was
 * "the same image `qwen --sandbox` uses". It is not: the CLI's image is
 * `ghcr.io/qwenlm/qwen-code:<version>`, a different repository path and a
 * pinned tag, and the hardcoded name does not resolve at all — an anonymous
 * manifest request answers 403 where the real one answers 200. Every command
 * of an opted-in review therefore failed at image pull, which nineteen rounds
 * of argv-level review could not see because no container was ever started
 * from that argv.
 *
 * Read once and cached: this is on the per-command path.
 *
 * 日本語
 * `qwen --sandbox` 自身が実行するイメージ。この CLI とともに配布されるパッケージマニフェストの
 * `config.sandboxImageUri` から読む。`sandboxConfig.ts` が読むのと同じフィールドなので両者はずれない。
 *
 * これは改良ではなく修正である。最初の実装は `ghcr.io/qwenlm/qwen-code/sandbox:latest` を直書きし、コメントで
 * 「`qwen --sandbox` が使うのと同じイメージ」と主張していた。実際は違う。CLI のイメージは
 * `ghcr.io/qwenlm/qwen-code:<version>` で、リポジトリパスも違えばタグも固定されており、直書きした名前はそもそも
 * 解決できない（匿名のマニフェスト要求に、本物は 200 を返すのにそれは 403 を返す）。そのため有効化したレビューの
 * 全コマンドがイメージ取得で失敗していたが、その argv からコンテナが一度も起動されなかったため、19 ラウンドに
 * わたる argv レベルのレビューでは見えなかった。
 *
 * コマンドごとの経路上にあるので、1 回だけ読んでキャッシュする。
 */
function cliSandboxImage(): string | undefined {
  if (manifestImage !== undefined) return manifestImage ?? undefined;
  try {
    const found = readPackageUpSync({
      cwd: dirname(fileURLToPath(import.meta.url)),
    });
    const uri = (
      found?.packageJson as
        | { config?: { sandboxImageUri?: string } }
        | undefined
    )?.config?.sandboxImageUri;
    manifestImage = typeof uri === 'string' && uri.trim() ? uri.trim() : null;
  } catch {
    manifestImage = null;
  }
  return manifestImage ?? undefined;
}

// 【補足】マニフェストから読んだイメージのキャッシュ。undefined = 未読、null = 読めなかった/設定なし。
let manifestImage: string | null | undefined;

/**
 * The image the reviewed repository's commands run in.
 *
 * Defaults to the CLI's own sandbox image, which already carries a Node
 * toolchain — literally the same image `qwen --sandbox` resolves, read from
 * the same manifest field, so a repository that builds under one builds under
 * the other. That sentence was here before `cliSandboxImage` existed, when a
 * hardcoded name made it false; it is now a description of the code rather
 * than an intention about it.
 *
 * The parity is over the DEFAULT, not over every channel `--sandbox` reads.
 * An operator who set `QWEN_SANDBOX_IMAGE` in a user-level `~/.qwen/.env` or
 * in `settings.env` loses it here and falls back to that default: the loader
 * records every key it applies from a file without distinguishing the user's
 * own from the reviewed repository's, and this side cannot afford to guess
 * wrong about which one it is holding. Exporting it in the shell keeps
 * parity. Widening that would mean teaching the loader to carry the
 * home-scoped classification it already computes — a change to the loader,
 * not to this pick.
 *
 * `QWEN_REVIEW_SANDBOX_IMAGE` overrides it for a repository whose toolchain
 * needs more (a JDK, a Python, a specific Node major), which is the case this
 * default cannot cover and should not pretend to.
 *
 * 日本語
 * レビュー対象リポジトリのコマンドを実行するイメージ。
 *
 * 既定は CLI 自身のサンドボックスイメージで、すでに Node のツールチェーンを含む。`qwen --sandbox` が解決するのと
 * 文字どおり同じイメージを同じマニフェストのフィールドから読むので、一方でビルドできるリポジトリは他方でもビルドできる。
 * この文は `cliSandboxImage` ができる前からここにあり、当時は直書きの名前のせいで偽だった。今はコードについての
 * 意図ではなく、コードの説明になっている。
 *
 * 一致しているのは「既定値」であり、`--sandbox` が読むすべての経路ではない。ユーザーレベルの `~/.qwen/.env` や
 * `settings.env` で `QWEN_SANDBOX_IMAGE` を設定した運用者は、ここではそれを失って既定値に戻る。ローダーはファイルから
 * 適用したキーを、ユーザー自身のものかレビュー対象リポジトリのものか区別せずに記録しており、こちらはどちらを
 * 持っているかを誤って推測するわけにはいかない。シェルで export すれば一致は保たれる。これを広げるには、ローダーが
 * すでに計算しているホームスコープの分類を持ち運べるようにする必要があり、それはこの選択ではなくローダーへの変更になる。
 *
 * `QWEN_REVIEW_SANDBOX_IMAGE` は、ツールチェーンにより多くを必要とするリポジトリ（JDK、Python、特定の Node メジャー
 * バージョン）のための上書きで、これは既定値が扱えず、扱えるふりをすべきでないケースである。
 * 【補足】優先順位: QWEN_REVIEW_SANDBOX_IMAGE → QWEN_CODE_CUSTOM_SANDBOX_IMAGE（CUSTOM_SANDBOX_IMAGE_ENV_VAR）→
 * QWEN_SANDBOX_IMAGE → マニフェストの sandboxImageUri → DEFAULT_IMAGE。いずれもファイル（.env）由来の値は無視する。
 */
export function reviewSandboxImage(
  env: NodeJS.ProcessEnv = process.env,
  // Injected so a test can tell the manifest apart from the fallback. It
  // cannot otherwise: `DEFAULT_IMAGE`'s tag comes from `CLI_VERSION`, which is
  // generated from the same manifest version, so the two currently produce the
  // SAME string — deleting the manifest lookup falls through to a literal that
  // string-equals it and the suite stays green. That is the mechanism this
  // change exists to add, pinned by nothing until the two can be told apart.
  // テストがマニフェストとフォールバックを区別できるよう注入可能にしている。そうしないと区別できない。
  // `DEFAULT_IMAGE` のタグは同じマニフェストのバージョンから生成される `CLI_VERSION` から来るので、現状では両者が
  // 「同じ」文字列になる。マニフェスト参照を削除しても、それと文字列として等しいリテラルに落ちてテストは通ったままになる。
  // この変更が追加した仕組みそのものが、両者を区別できるまで何によっても固定されないことになる。
  manifest: () => string | undefined = cliSandboxImage,
): string {
  // File-sourced overrides are ignored for the same reason the policy ignores
  // them, and this one is sharper: the image IS the code the reviewed
  // repository's commands run inside, so a `.env` committed in that repository
  // naming its own image would be arbitrary execution wearing the containment's
  // name.
  // ファイル由来の上書きは、方針が無視するのと同じ理由で無視する。しかもこちらの方が深刻である。イメージは
  // レビュー対象リポジトリのコマンドが「その中で」動くコードそのものなので、そのリポジトリにコミットされた `.env` が
  // 自分のイメージを指定できれば、隔離の名を借りた任意コード実行になる。
  const pick = (key: string) =>
    isFileSourcedEnvKey(key) ? undefined : env[key]?.trim();
  return (
    pick('QWEN_REVIEW_SANDBOX_IMAGE') ||
    pick(CUSTOM_SANDBOX_IMAGE_ENV_VAR) ||
    // The operator's own sandbox image, if they configured one for
    // `qwen --sandbox`. Through `pick`, so a repository shipping it in its
    // `.qwen/.env` cannot choose the image its own code runs in.
    // 運用者が `qwen --sandbox` 用に設定した自身のサンドボックスイメージ（あれば）。`pick` を通すので、リポジトリが
    // `.qwen/.env` で配布しても、自分のコードが動くイメージを選べない。
    pick('QWEN_SANDBOX_IMAGE') ||
    manifest() ||
    DEFAULT_IMAGE
  );
}
