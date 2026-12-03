#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Local preflight for a `/verify-pr` maintainer round.
 *
 * The CI lane supplies three things a workstation does not: the PR metadata
 * snapshot (`$QWEN_VERIFY_CONTEXT`), a clone holding both the base and the head
 * OID, and the artifact directory the publication step globs. Resolving them by
 * hand is the part of the local path that fails silently — a snapshot from the
 * wrong repository, `HEAD^1` mistaken for the base on a plain PR-head checkout,
 * or a directory named without the `-verify-` infix all produce a round whose
 * report is about another PR or is discarded outright.
 *
 * This script resolves those coordinates and checks the tree the round will
 * reuse; it does not checkout a worktree, build, or execute PR code. The tree
 * check exists because the round runs the head side of its A/B in the current
 * tree: prepare refuses a HEAD other than the PR head or any uncommitted
 * change, and never stashes for the maintainer. It cannot infer containment
 * from this host process: resolving the coordinates needs `gh`, and `gh` and
 * the boundary are mutually exclusive. The caller explicitly selects an
 * execution mode. A host or VM selection needs a preflight approval recorded
 * in the host-held snapshot; a container still uses the separate
 * `--require-isolation` mode inside the boundary before executing anything.
 *
 * Usage:
 *   node scripts/verify-pr-prepare.mjs <pr> --repo <owner>/<repo> --execution container|vm|host [--trust-pr-head | --approval <permalink>]
 *   node scripts/verify-pr-prepare.mjs --require-isolation [--artifact-dir <round-dir>]
 *
 * Options:
 *   --repo <owner>/<repo>  required for the coordinate path: never inferred
 *                          from `origin`, because a fork's `origin` resolves the
 *                          same PR number to an unrelated PR
 *   --require-isolation    check the process this runs in and exit 4 when no
 *                          boundary is detected; run it inside the boundary
 *   --artifact-dir <dir>   with --require-isolation, a pass writes boundary-gate.json
 *                          into the round's artifact directory — the record the
 *                          checker requires beside a mode:"container" declaration
 *
 * Exit codes:
 *   0  coordinates resolved, or the boundary check passed
 *   2  usage error
 *   3  metadata, OID, tree-state, or filesystem failure (incl. writing the gate record)
 *   4  --require-isolation found no boundary — do not run PR code here
 *
 * 日本語
 * `/verify-pr` をメンテナーがローカルで 1 ラウンド回すための事前準備（preflight）。
 *
 * CI レーンには用意されていてワークステーションにはないものが 3 つある: PR メタデータの
 * スナップショット（`$QWEN_VERIFY_CONTEXT`）、ベースとヘッドの両方の OID（コミット ID）を持つ
 * クローン、そして公開ステップが glob で探すアーティファクトディレクトリである。これらを手作業で
 * 用意するのはローカル手順の中で「黙って失敗する」部分だ。別リポジトリのスナップショット、
 * PR ヘッドを単にチェックアウトしただけの状態で `HEAD^1` をベースと取り違える、`-verify-` を含まない
 * ディレクトリ名、のいずれでも、別の PR についてのレポートになるか、レポートがまるごと破棄される。
 *
 * このスクリプトはそれらの座標（coordinates）を解決し、ラウンドが再利用する作業ツリーを検査する。
 * worktree のチェックアウト、ビルド、PR コードの実行は行わない。ツリー検査があるのは、ラウンドが
 * A/B 比較のヘッド側を現在のツリーで実行するためである。prepare は PR ヘッド以外の HEAD や
 * 未コミットの変更を拒否し、メンテナーの代わりに stash することもない。隔離されているかを
 * このホストプロセスから推測することはできない: 座標の解決には `gh` が必要で、`gh`（認証情報あり）と
 * 隔離境界（boundary）は両立しないからだ。実行モードは呼び出し側が明示的に選ぶ。ホストまたは VM を
 * 選ぶ場合は、ホストが保持するスナップショットに事前承認（preflight approval）を記録する必要がある。
 * コンテナの場合は、何かを実行する前に境界の内側で別途 `--require-isolation` モードを使う。
 *
 * 使い方 / オプション / 終了コード: 上の英語を参照。要点は次のとおり。
 *   --repo は必須で `origin` からは推測しない（フォークの origin だと同じ PR 番号が無関係な PR を指すため）
 *   --require-isolation は自プロセスの隔離を検査し、境界が見つからなければ終了コード 4
 *   --artifact-dir は --require-isolation と併用し、合格時に boundary-gate.json を書く
 *   終了コード 0: 成功 / 2: 使い方の誤り / 3: メタデータ・OID・ツリー状態・ファイル操作の失敗 /
 *   4: 隔離境界なし（ここで PR コードを実行してはいけない）
 *
 * 【補足】このスクリプトの 2 つの動作モード:
 *   A. 座標解決モード（`<pr> --repo ...`）: ホスト上で実行。gh で PR 情報を取得し、OID の存在と
 *      作業ツリーのクリーンさを検査、tmp/pr<n>-verify-<日時>/ と context.json を作る。
 *      vm/host 実行時は承認（--trust-pr-head または --approval）を検証して記録する。
 *   B. 隔離ゲートモード（`--require-isolation`）: コンテナ内で最初に実行し、認証情報が見えない
 *      隔離環境かどうかを判定する（requireBoundary()）。
 */

// 【補足】このファイルの役割: PR 検証（/verify-pr）の「信頼できない PR コードを安全に動かす」ための
// 前処理と安全ゲートをまとめた CLI。主な責務は (1) PR 座標の解決と context.json の作成、
// (2) PR の信頼度（作者権限・変更ファイル）から実行クラス（共有カーネル可 / ハードウェア隔離必須）を
// 分類、(3) git 設定（filter・partial clone・info/exclude 等）に潜む悪意あるコード実行経路の検出、
// (4) vm/host 実行の承認の検証、(5) コンテナ内での隔離チェック。
// 関連: scripts/verify-pr-check.mjs（checkBoundary）、scripts/verify-pr-watch-state.mjs（監視状態）、
// scripts/verify-pr-model-proxy.mjs（モデル用プロキシ）。多くの関数が export されテストから使われる。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isEntryPoint } from './lib/entry-point.js';
import { checkBoundary } from './verify-pr-check.mjs';
import {
  inFlightRegistration,
  readState as readWatchState,
  statePath as watchStatePath,
  withStateLock,
} from './verify-pr-watch-state.mjs';

// 【補足】主な定数:
//   OID: 40 桁 16 進の git コミット ID（SHA-1）
//   REPO: `owner/name` 形式のリポジトリ指定
//   EXECUTION_MODES: --execution に指定できる実行モード
//   APPROVAL_PERMALINK / APPROVAL_PREFIX: 承認コメントの URL 形式と、コメント本文内のマーカー
//   FIELDS: `gh pr view --json` で取得するフィールド一覧
//   HELP: --help で表示する英語の使い方（文字列リテラルなので訳さない）
const OID = /^[0-9a-f]{40}$/;
const REPO = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const EXECUTION_MODES = ['container', 'microvm', 'vm', 'host'];
const PERMISSIONS = ['admin', 'maintain', 'write'];
const APPROVAL_PERMALINK =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)#issuecomment-(\d+)$/;
const APPROVAL_PREFIX = '<!-- verify-pr-boundary-approval:';
const FIELDS = [
  'number',
  'title',
  'body',
  'author',
  'baseRefName',
  'baseRefOid',
  'headRefOid',
  'isCrossRepository',
  'commits',
].join(',');

const HELP = `Usage: node scripts/verify-pr-prepare.mjs <pr> --repo <owner>/<repo> [--execution container] [--context-out <path>] [--local-owner] [--sponsored]
       node scripts/verify-pr-prepare.mjs <pr> --repo <owner>/<repo> --execution microvm --context-out <path> [--local-owner] [--sponsored]
       node scripts/verify-pr-prepare.mjs <pr> --repo <owner>/<repo> --execution vm|host --round <n> --reason <text> --context-out <path> (--trust-pr-head | --approval <permalink> --state-root <trusted-dir>) [--attestation <text>] [--local-owner] [--sponsored]
       node scripts/verify-pr-prepare.mjs --require-isolation [--artifact-dir <round-dir>]

Resolves the coordinates a local /verify-pr round needs and writes the
metadata snapshot the round reads as $QWEN_VERIFY_CONTEXT:

  - fetches the PR snapshot with gh, from the repository you name
  - verifies the base and head OIDs exist in this clone
  - refuses a tree that is not a clean checkout of the PR head, so the round
    can reuse the current tree as the head side of the A/B; the gitignored
    install/build still needs a freshness check before it is reused
  - creates tmp/pr<n>-verify-<YYYYMMDD-HHMMSS>/ with an evidence/ subdirectory
    and a context.json holding repo, pr, baseRefOid and headRefOid
  - snapshots the PR's review threads and standing change requests beside
    the metadata, as the CI lane does; best-effort, so a failed fetch leaves
    no file and the round lists that review state as not covered
  - reports the isolation signals this process can observe

The coordinate path defaults to --execution container for compatibility with
old watch prompts; an omission never mints a host/VM approval. VM and host
must be selected explicitly with --round, --reason, --context-out and one of:
  --trust-pr-head   current maintainer explicitly approves this PR head locally (own, same-repository, or external fork; no public comment)
  --approval <url>  optional maintainer's marked issue-comment approval (alternative to --trust-pr-head)
The approval form also needs --state-root <absolute-trusted-dir> holding the
same in-flight head and round. VM additionally requires --attestation.
Approval verification runs before artifacts are created and writes
executionApproval into the host context; publish checks require its sha256.

The coordinate path runs on the host by construction: it needs gh, and gh and
the boundary are mutually exclusive. For container execution, run
--require-isolation inside the container as the round's first command. VM and
host never run that gate and have no boundary-gate.json.
Exit 4 means this process is not
isolated and must not execute PR code. A container marker alone does not pass:
the CLI's own Docker/Podman launcher mounts ~/.config/gcloud and the ADC file
and copies model API keys, so the check also requires the credential-free
attestation and refuses when a known credential signal is visible. The
built-in macOS sandbox (SANDBOX=sandbox-exec) never counts. With
--artifact-dir, a pass also writes boundary-gate.json there — the record the
checker requires alongside a mode:"container" declaration. The artifact tree
is PR-writable, so the record corroborates an operator who ran the gate; it
is not proof against a round that forges it.
`;

/** Returns `{owner, name}` for a GitHub repository slug, or null. （GitHub のリポジトリ指定 `owner/name` を `{owner, name}` に分解する。不正なら null） */
export function parseRepo(value) {
  const match = REPO.exec(String(value ?? '').trim());
  if (!match) return null;
  return { owner: match[1], name: match[2] };
}

/**
 * Returns the artifact directory name the publication step globs. The
 * `-verify-` infix is part of that contract, not decoration.
 *
 * 日本語
 * 公開ステップが glob で探すアーティファクトディレクトリ名を返す。`-verify-` という中間部分は
 * 見た目のためではなく、その取り決め（契約）の一部である。
 * 【補足】例: pr=123, 2026-12-03 09:05:07 → 'pr123-verify-20261203-090507'（ローカル時刻）。
 */
export function artifactDirName(pr, now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
  ].join('');
  const clock = [
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  return `pr${pr}-verify-${stamp}-${clock}`;
}

/**
 * The built-in macOS sandbox announces itself with this value while its
 * default `permissive-open` profile still lets the process read host files, so
 * it is not the credential-free boundary the round needs.
 *
 * 日本語
 * macOS 組み込みのサンドボックス（seatbelt）は環境変数 SANDBOX にこの値を設定して自分を名乗るが、
 * 既定の `permissive-open` プロファイルではプロセスがホストのファイルを読めてしまう。
 * そのため、ラウンドが必要とする「認証情報のない境界」とはみなさない。
 */
export const SEATBELT = 'sandbox-exec';

/**
 * Host-side emergency switch (outside PR-controlled input). When set to `1`,
 * every round is forced into `hardware-isolated`, disabling lightweight
 * trusted exceptions during incident response (§4.4).
 *
 * 日本語
 * ホスト側の緊急スイッチ（PR が制御できる入力の外にある）。`1` にすると全ラウンドが
 * `hardware-isolated`（ハードウェア隔離）に強制され、インシデント対応中は軽量な信頼済み例外が
 * 無効になる（§4.4）。
 * 【補足】§ 番号は verify-pr の設計ドキュメントの節番号【推測】。
 */
export const FORCE_HARDWARE_ENV = 'QWEN_VERIFY_FORCE_HARDWARE';

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const WRITE_PERMISSIONS = new Set(['write', 'maintain', 'admin']);
const NON_WRITE_PERMISSIONS = new Set(['read', 'triage', 'none']);

// 【補足】GITHUB_LOGIN: GitHub ユーザー名の形式。WRITE_/NON_WRITE_PERMISSIONS: リポジトリ権限を
// 「書き込みあり（協力者として信頼）」と「書き込みなし（外部扱い）」に分ける集合。
//
// 【補足】ESCALATION_RULES: 変更されたファイルパスがこれらに当てはまると、作者が信頼できても
// 必ずハードウェア隔離（hardware-isolated）で実行させるルール一覧。理由（reason）ごとの意図:
//   - dependency-manifest: package.json やロックファイル等。install 時に任意コードを実行できる
//   - maven-build: pom.xml / mvnw。ビルド時に任意コードを実行できる
//   - ci-workflow: GitHub Actions の定義
//   - verify-or-sandbox-script: この検証基盤自身やサンドボックス、git 属性、Dockerfile、各種ビルド設定
//   - agent-control-config: .qwen/ や .claude/（エージェントの挙動を変える設定）
//   - executable-or-binary: 実行ファイルやネイティブバイナリ、シェルスクリプト
// 各 test は正規化済みパスを受け取り true/false を返す関数（Java の Predicate<String> 相当）。
const ESCALATION_RULES = [
  {
    reason: 'dependency-manifest',
    test: (p) =>
      /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|npm-shrinkwrap\.json|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.[cm]?js|\.yarnrc(?:\.yml)?)$/i.test(
        p,
      ) || /^patches\//i.test(p),
  },
  {
    reason: 'maven-build',
    test: (p) =>
      /(?:^|\/)(?:pom\.xml|mvnw(?:\.cmd)?)$/i.test(p) ||
      /(?:^|\/)\.mvn\//i.test(p),
  },
  {
    reason: 'ci-workflow',
    test: (p) => /^\.github\/(?:workflows|actions)\//i.test(p),
  },
  {
    reason: 'verify-or-sandbox-script',
    test: (p) =>
      /^scripts\/(?:verify-pr-|sandbox|lib\/)/i.test(p) ||
      /^\.husky\//i.test(p) ||
      /(?:^|\/)(?:\.gitmodules|\.gitattributes|Dockerfile(?:\.[^/]+)?|docker-compose(?:\.[^/]+)?\.ya?ml|Makefile|esbuild\.config\.[cm]?js|eslint\.config\.[cm]?js|vitest\.config\.[cm]?[jt]s)$/i.test(
        p,
      ),
  },
  {
    reason: 'agent-control-config',
    test: (p) => /(?:^|\/)\.(?:qwen|claude)\//i.test(p),
  },
  {
    reason: 'executable-or-binary',
    test: (p) =>
      /\.(?:node|wasm|so|dylib|dll|exe|bin|sh|bash|zsh|ps1|bat|cmd)$/i.test(p),
  },
];

/**
 * Parses `git diff --raw --no-renames -z` output into changed paths plus
 * git-mode escalation sets (100755 executables, 120000 symlinks, 160000
 * submodules) and extensionless live files eligible for magic-byte sniffing.
 *
 * 日本語
 * `git diff --raw --no-renames -z` の出力を解析し、変更パスの一覧と、git のファイルモードに基づく
 * エスカレーション対象（100755 = 実行可能ファイル、120000 = シンボリックリンク、160000 = サブモジュール）、
 * さらにマジックバイト（ファイル先頭のバイト列）で判定する対象となる「拡張子なしで削除されていないファイル」を返す。
 *
 * 【補足】-z 指定時の出力は NUL（\0）区切りで「ヘッダー\0パス\0ヘッダー\0パス…」と並ぶ。
 * ヘッダーは `:旧モード 新モード 旧OID 新OID ステータス` の形式（例: `:100644 100755 abc... def... M`）。
 * 削除（ステータス D）はパス一覧には入れるが、もう存在しないのでモード判定はしない。
 */
export function parseRawDiffEntries(rawStdout) {
  const changedPaths = [];
  const executablePaths = [];
  const specialModePaths = [];
  const extensionlessLivePaths = [];
  if (typeof rawStdout !== 'string' || rawStdout.length === 0) {
    return {
      changedPaths,
      executablePaths,
      specialModePaths,
      extensionlessLivePaths,
    };
  }
  const tokens = rawStdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const header = tokens[i];
    const filePath = tokens[i + 1];
    if (!header.startsWith(':') || !filePath) continue;
    const parts = header.slice(1).split(' ');
    const newMode = parts[1] ?? '';
    const status = (parts[4] ?? '').charAt(0);
    changedPaths.push(filePath);
    if (status === 'D') continue;
    if (newMode === '100755') {
      executablePaths.push(filePath);
    } else if (newMode === '120000' || newMode === '160000') {
      specialModePaths.push(filePath);
    } else if (!/\.[^/]+$/.test(basename(filePath))) {
      extensionlessLivePaths.push(filePath);
    }
  }
  return {
    changedPaths,
    executablePaths,
    specialModePaths,
    extensionlessLivePaths,
  };
}

/**
 * Checks the first 4 bytes of a regular file without following symlinks for
 * shebang (`#!`), ELF (`\x7fELF`), Mach-O, or PE (`MZ`) executable headers.
 *
 * 日本語
 * 通常ファイルの先頭 4 バイトを（シンボリックリンクを辿らずに）読み、シバン（`#!`）、
 * ELF（`\x7fELF`, Linux の実行形式）、Mach-O（macOS）、PE（`MZ`, Windows）の実行形式ヘッダーかを調べる。
 * 【補足】O_NOFOLLOW により、リンク経由でリポジトリ外のファイルを読まされることを防ぐ。
 * 開けない場合は false（判定不能＝実行ファイルではない扱い）。拡張子のないスクリプト等を
 * 見逃さないために、main() から parseRawDiffEntries の extensionlessLivePaths に対して使われる【推測】。
 * 行末の `// #!` などは判定しているバイト列の意味を示す注記。
 */
export function hasExecutableMagic(filePath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(filePath, flags);
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(4);
    const n = readSync(fd, buf, 0, 4, 0);
    if (n >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return true; // #!
    if (n >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true; // MZ (PE)
    if (
      n >= 4 &&
      buf[0] === 0x7f &&
      buf[1] === 0x45 &&
      buf[2] === 0x4c &&
      buf[3] === 0x46
    ) {
      return true; // ELF
    }
    if (n >= 4) {
      const hex = buf.toString('hex');
      if (
        hex === 'feedface' ||
        hex === 'cefaedfe' ||
        hex === 'feedfacf' ||
        hex === 'cffaedfe' ||
        hex === 'cafebabe'
      ) {
        return true; // Mach-O / fat binary （Mach-O またはユニバーサルバイナリ）
      }
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

/**
 * Returns every mandatory high-assurance escalation trigger matched by the
 * changed file paths in `base..head` (§4.3). These triggers force
 * `hardware-isolated` regardless of author trust; their absence is NOT proof
 * that other changes are benign.
 *
 * 日本語
 * `base..head` で変更されたファイルパスのうち、必須の高保証エスカレーション条件（§4.3）に
 * 当てはまるものをすべて返す。これらは作者の信頼度に関係なく `hardware-isolated` を強制する。
 * 当てはまらないからといって、他の変更が無害だという証明にはならない。
 *
 * 【補足】戻り値は `{path, reason}` の配列。パスは `\` → `/`、先頭の `./` 除去で正規化してから判定する。
 * 1 パスにつき最初に一致したルールだけを採用し、ルールに一致しない場合に限り
 * git モード由来（シンボリックリンク/サブモジュール、実行ビット）で判定する。
 * 第 2 引数 `{...} = {}` は省略可能な分割代入引数（オプション引数オブジェクト）。
 */
export function detectMandatoryEscalations(
  changedPaths = [],
  { executablePaths = [], specialModePaths = [] } = {},
) {
  const normalizePath = (p) =>
    p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const execSet = new Set(
    executablePaths
      .filter((p) => typeof p === 'string')
      .map(normalizePath)
      .filter(Boolean),
  );
  const specialSet = new Set(
    specialModePaths
      .filter((p) => typeof p === 'string')
      .map(normalizePath)
      .filter(Boolean),
  );
  const hits = [];
  for (const raw of changedPaths) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizePath(raw);
    if (!normalized) continue;
    let matched = false;
    for (const rule of ESCALATION_RULES) {
      if (rule.test(normalized)) {
        hits.push({ path: normalized, reason: rule.reason });
        matched = true;
        break;
      }
    }
    if (!matched && specialSet.has(normalized)) {
      hits.push({ path: normalized, reason: 'symlink-or-submodule' });
    } else if (!matched && execSet.has(normalized)) {
      hits.push({ path: normalized, reason: 'executable-or-binary' });
    }
  }
  return hits;
}

/**
 * Classifies a round into `(prTrust, executionClass)` per §4.1–§4.4.
 * Fails closed to `hardware-isolated` on external/fork/unknown identity,
 * missing changed-file data, mandatory escalation paths, or the host-side
 * global hardware switch. `sponsored` authorizes execution budget only and
 * never lowers `executionClass`.
 *
 * 日本語
 * §4.1〜§4.4 に従ってラウンドを `(prTrust, executionClass)` に分類する。外部/フォーク/不明な作者、
 * 変更ファイル情報の欠落、必須エスカレーション対象のパス、ホスト側のハードウェア強制スイッチの
 * いずれかがあれば、フェイルクローズで `hardware-isolated` に倒す。`sponsored` は実行予算を
 * 認めるだけで、`executionClass` を下げることは決してない。
 *
 * 【補足】判定手順:
 *   1. prTrust を決める: フォーク → 'external'、ローカル所有者 → 'local-owner'、
 *      権限 write/maintain/admin → 'collaborator'、read/triage/none → 'external'、それ以外 → 'unknown'
 *   2. escalationReasons を集める（強制スイッチ、変更ファイル不明、ESCALATION_RULES 一致）
 *   3. prTrust が local-owner/collaborator かつ escalationReasons が空のときだけ
 *      'trusted-shared-kernel'（コンテナ等の共有カーネルで可）、それ以外は 'hardware-isolated'（VM 必須）
 */
export function classifyPrTrust({
  permission = null,
  isLocalOwner = false,
  isFork = null,
  changedPaths = null,
  executablePaths = [],
  specialModePaths = [],
  forceHardware = false,
  sponsored = false,
} = {}) {
  let prTrust;
  if (isFork === true) {
    prTrust = 'external';
  } else if (isLocalOwner === true) {
    prTrust = 'local-owner';
  } else if (typeof permission === 'string') {
    const perm = permission.trim().toLowerCase();
    if (WRITE_PERMISSIONS.has(perm)) {
      prTrust = 'collaborator';
    } else if (NON_WRITE_PERMISSIONS.has(perm)) {
      prTrust = 'external';
    } else {
      prTrust = 'unknown';
    }
  } else {
    prTrust = 'unknown';
  }

  const escalationReasons = [];
  if (forceHardware === true) {
    escalationReasons.push('global-hardware-only-switch');
  }
  if (!Array.isArray(changedPaths)) {
    escalationReasons.push('changed-files-unavailable');
  } else {
    for (const hit of detectMandatoryEscalations(changedPaths, {
      executablePaths,
      specialModePaths,
    })) {
      escalationReasons.push(`${hit.reason}:${hit.path}`);
    }
  }

  const eligibleForSharedKernel =
    (prTrust === 'local-owner' || prTrust === 'collaborator') &&
    escalationReasons.length === 0;
  const executionClass = eligibleForSharedKernel
    ? 'trusted-shared-kernel'
    : 'hardware-isolated';

  return {
    prTrust,
    executionClass,
    escalationReasons,
    sponsored: Boolean(sponsored),
  };
}

/**
 * Set this only after confirming the boundary mounts no host credentials. A
 * marker says a container exists; it cannot say the container is clean, and
 * the CLI's own Docker/Podman launcher mounts `~/.config/gcloud`, the ADC file
 * and every model API key it can see, so the two questions are separate.
 *
 * 日本語
 * 境界（コンテナ等）がホストの認証情報を一切マウントしていないと確認してから設定すること。
 * マーカーは「コンテナが存在する」ことは示せても、「コンテナがクリーンである」ことは示せない。
 * CLI 自身の Docker/Podman ランチャーは `~/.config/gcloud`、ADC ファイル（Google の
 * Application Default Credentials）、見えているすべてのモデル API キーをマウントするので、
 * 「コンテナ内か」と「認証情報がないか」は別々の問いになる。
 * 【補足】この名前の環境変数を運用者が設定することで「認証情報なし」を宣言（attest）する。
 */
export const CREDENTIAL_FREE_ATTESTATION = 'QWEN_VERIFY_CREDENTIAL_FREE';

// 【補足】CREDENTIAL_ENV: 値があれば「認証情報が見えている」とみなす環境変数名。
// CREDENTIAL_PATHS: [ホームからの相対パス, 表示用ラベル] の組。存在すれば認証情報ありとみなす。
// どちらも detectCredentialSignals() で使う。
const CREDENTIAL_ENV = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENAI_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_CLIENT_SECRET',
  'SSH_AUTH_SOCK',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'KUBECONFIG',
  // An arbitrary mount list can carry anything, so it cannot be attested to.
  // 任意のマウント一覧には何でも含められるので、「認証情報なし」を保証できない。
  'SANDBOX_MOUNTS',
];

const CREDENTIAL_PATHS = [
  ['.config/gcloud', '~/.config/gcloud'],
  ['.aws', '~/.aws'],
  ['.azure', '~/.azure'],
  ['.ssh', '~/.ssh'],
  ['.kube/config', '~/.kube/config'],
  ['.git-credentials', '~/.git-credentials'],
  ['.netrc', '~/.netrc'],
  ['.docker/config.json', '~/.docker/config.json'],
  // The persistent form of GH_TOKEN/GITHUB_TOKEN and a registry token.
  // GH_TOKEN/GITHUB_TOKEN をファイルに保存した形と、パッケージレジストリのトークン。
  ['.config/gh', '~/.config/gh'],
  ['.npmrc', '~/.npmrc'],
];

/**
 * Known credential signals. An empty list is not proof of a clean boundary —
 * it is what the process can see — which is why the gate also needs the
 * attestation below rather than treating the absence as a pass.
 *
 * 日本語
 * 既知の認証情報シグナルを返す。空の一覧はクリーンな境界の証明ではない（プロセスから
 * 見える範囲の話にすぎない）。だからゲートは「見つからない＝合格」とはせず、下の宣言
 * （attestation）も要求する。
 * 【補足】env / exists / home は既定値付き引数で、テストではモックを差し込める（依存性注入の代わり）。
 */
export function detectCredentialSignals(
  env = process.env,
  exists = existsSync,
  home = homedir(),
) {
  const signals = [];
  for (const name of CREDENTIAL_ENV) {
    if (env[name]) signals.push(name);
  }
  // An unresolvable home (null/empty) has no credential paths to scan; the
  // gate fails on it at the nonce write below. join(home, …) on a non-string
  // would throw, and on '' would scan the PR-writable CWD instead (R5-1).
  // ホームが解決できない（null/空）場合は調べるパスがない。ゲートはこの後の nonce 書き込みで失敗する。
  // 文字列でない値で join(home, …) すると例外になり、'' だと PR が書き込めるカレントディレクトリを
  // 代わりに調べてしまう（R5-1: レビュー指摘番号【推測】）。
  if (typeof home === 'string' && home !== '') {
    for (const [relative, label] of CREDENTIAL_PATHS) {
      if (exists(join(home, relative))) signals.push(label);
    }
  }
  return signals;
}

/**
 * Reports the isolation signals this process can observe. Only a
 * container-backed signal counts: a VM carries none of them, which is why the
 * caller decides what a missing signal means, and why the seatbelt flag is
 * reported separately rather than folded into `isolated`.
 *
 * 日本語
 * このプロセスから観測できる隔離シグナルを報告する。数えるのはコンテナ由来のシグナルだけである。
 * VM にはどれも存在しないので、シグナルがないことの意味は呼び出し側が判断する。同じ理由で、
 * seatbelt（macOS サンドボックス）のフラグは `isolated` に混ぜず別に報告する。
 */
export function detectIsolation(env = process.env, exists = existsSync) {
  const signals = [];
  // Observed markers are filesystem facts the process can check, not strings
  // an operator chooses. A self-chosen `container=<name>` is a DECLARATION;
  // on its own it cannot distinguish a boundary from a bare host, so the
  // gate and the checker treat it as insufficient for a container claim.
  // 「観測された（observed）」マーカーは、運用者が選んだ文字列ではなくプロセスが確認できる
  // ファイルシステム上の事実である。自分で付けた `container=<name>` は単なる「宣言」で、それだけでは
  // 境界と素のホストを区別できない。そのためゲートとチェッカーはコンテナの主張として不十分とみなす。
  // 【補足】/.dockerenv は Docker、/run/.containerenv は Podman がコンテナ内に作るファイル。
  const observed = [];
  if (env.container) signals.push(`container=${env.container}`);
  if (exists('/.dockerenv')) {
    signals.push('/.dockerenv');
    observed.push('/.dockerenv');
  }
  if (exists('/run/.containerenv')) {
    signals.push('/run/.containerenv');
    observed.push('/run/.containerenv');
  }
  // A boolean-looking value reads as "sandbox disabled"; the CLI's transport
  // writes a container name or `sandbox-exec`, neither of which is a marker.
  // 真偽値のような値は「サンドボックス無効」と読む。CLI の転送処理はコンテナ名か `sandbox-exec` を
  // 書き込むが、どちらも（観測された）マーカーではない。
  // 【補足】そのため SANDBOX=<コンテナ名> は signals には入るが observed には入らない。
  const sandbox = (env.SANDBOX ?? '').trim();
  const sandboxRuntime =
    sandbox &&
    !['false', 'true', '0', '1'].includes(sandbox) &&
    sandbox !== SEATBELT;
  if (sandboxRuntime) signals.push(`SANDBOX=${sandbox}`);
  return {
    isolated: signals.length > 0,
    signals,
    observed,
    sandboxRuntime: sandboxRuntime ? sandbox : null,
    seatbelt: sandbox === SEATBELT,
  };
}

/** Returns the normalized snapshot fields, or null when the shape is wrong. （スナップショットの必要フィールドを正規化して返す。形が不正なら null） */
// 【補足】`gh pr view --json` の結果（PR 番号、ベース/ヘッドの OID 等）を検証する。
// OID が 40 桁 16 進でない、PR 番号が正の整数でない、などの場合は null を返し、呼び出し側が失敗扱いにする。
export function validateContext(json) {
  if (!json || typeof json !== 'object') return null;
  const pr = json.number;
  const base = json.baseRefOid;
  const head = json.headRefOid;
  if (!Number.isInteger(pr) || pr <= 0) return null;
  if (typeof base !== 'string' || !OID.test(base)) return null;
  if (typeof head !== 'string' || !OID.test(head)) return null;
  return {
    pr,
    base,
    head,
    baseRefName: typeof json.baseRefName === 'string' ? json.baseRefName : '',
    title: typeof json.title === 'string' ? json.title : '',
  };
}

const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// The CI lane's verify job runs this query and reshapes it with jq into the
// same review-threads.json; a test runs both over the same pages.
// CI レーンの verify ジョブも同じクエリを実行し、jq で同じ review-threads.json の形に整形する。
// テストが同じページ群に対して両方（jq 版とこの JS 版）を実行し、結果の一致を確認している。
// 【補足】MAINTAINER_ASSOCIATIONS は PR 上の発言者がリポジトリの所有者/メンバー/協力者かを表す
// GitHub の authorAssociation 値。REVIEW_STATE_QUERY は GitHub GraphQL API のクエリ文字列で、
// レビュー、トップレベルコメント、レビュースレッド（ページング対応）を一度に取得する。
export const REVIEW_STATE_QUERY =
  'query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { latestOpinionatedReviews(first: 100) { nodes { state submittedAt url body author { login } authorAssociation commit { oid } } } comments(last: 100) { totalCount nodes { createdAt updatedAt url body author { login } authorAssociation isMinimized } } reviewThreads(first: 50, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { isResolved isOutdated path line originalLine comments(first: 50) { totalCount nodes { createdAt url body author { login } authorAssociation originalCommit { oid } pullRequestReview { url } } } } } } } }';

/**
 * Reshapes `gh api graphql --paginate --slurp` pages of REVIEW_STATE_QUERY into
 * the review state a round reads: every review thread, resolved ones included
 * (resolving is the author's claim, not a measurement), each reviewer's
 * standing CHANGES_REQUESTED review, and non-minimized top-level PR comments
 * from OWNER/MEMBER/COLLABORATOR reviewers (so top-level `[P1]` / `Critical`
 * reviews are visible without exposing untrusted commenter prose). Null when
 * the pages are not that query's answer.
 *
 * 日本語
 * `gh api graphql --paginate --slurp` で得た REVIEW_STATE_QUERY のページ群を、ラウンドが読む
 * レビュー状態に整形する。含めるもの: すべてのレビュースレッド（解決済みも含む。解決は作者の主張で
 * あって測定結果ではないため）、各レビュアーの現在有効な CHANGES_REQUESTED レビュー、
 * OWNER/MEMBER/COLLABORATOR による非表示化（minimize）されていないトップレベルの PR コメント
 * （トップレベルの `[P1]` / `Critical` レビューを見えるようにしつつ、信頼できないコメント投稿者の
 * 文章は出さないため）。ページがそのクエリの応答でなければ null。
 *
 * 【補足】処理の流れ:
 *   1. 各ページから pullRequest を取り出し、期待する形（配列・オブジェクト）かを厳密に検査
 *      （1 つでも崩れていれば null）
 *   2. threads はページングされるので全ページ分を flatMap で連結
 *   3. changeRequests / issueComments はページングされない部分なので先頭ページ（pulls[0]）から取る
 *   `...who(comment)` はスプレッド構文で、author/association をオブジェクトに展開して合成する。
 */
export function reviewState(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const isObject = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
  const isObjectOrNull = (value) => value == null || isObject(value);
  const pulls = pages.map((page) => page?.data?.repository?.pullRequest);
  if (
    pulls.some(
      (pull) =>
        !isObject(pull) ||
        !Array.isArray(pull?.reviewThreads?.nodes) ||
        !Array.isArray(pull?.latestOpinionatedReviews?.nodes) ||
        !Array.isArray(pull?.comments?.nodes) ||
        !pull.latestOpinionatedReviews.nodes.every(
          (review) =>
            isObject(review) &&
            isObjectOrNull(review.author) &&
            isObjectOrNull(review.commit),
        ) ||
        !pull.comments.nodes.every(
          (comment) => isObject(comment) && isObjectOrNull(comment.author),
        ) ||
        !pull.reviewThreads.nodes.every(
          (thread) =>
            isObject(thread) &&
            Array.isArray(thread.comments?.nodes) &&
            thread.comments.nodes.every(
              (comment) =>
                isObject(comment) &&
                isObjectOrNull(comment.author) &&
                isObjectOrNull(comment.originalCommit) &&
                isObjectOrNull(comment.pullRequestReview),
            ),
        ),
    )
  ) {
    return null;
  }
  const who = (node) => ({
    author: node.author?.login ?? null,
    association: node.authorAssociation ?? null,
  });
  return {
    threads: pulls
      .flatMap((pull) => pull.reviewThreads.nodes)
      .map((thread) => ({
        resolved: thread.isResolved ?? null,
        outdated: thread.isOutdated ?? null,
        path: thread.path ?? null,
        line: thread.line ?? null,
        originalLine: thread.originalLine ?? null,
        commentCount: thread.comments.totalCount ?? null,
        comments: thread.comments.nodes.map((comment) => ({
          ...who(comment),
          createdAt: comment.createdAt ?? null,
          url: comment.url ?? null,
          review: comment.pullRequestReview?.url ?? null,
          commit: comment.originalCommit?.oid ?? null,
          body: comment.body ?? null,
        })),
      })),
    changeRequests: pulls[0].latestOpinionatedReviews.nodes
      .filter((review) => review.state === 'CHANGES_REQUESTED')
      .map((review) => ({
        ...who(review),
        submittedAt: review.submittedAt ?? null,
        commit: review.commit?.oid ?? null,
        url: review.url ?? null,
        body: review.body ?? null,
      })),
    issueCommentCount: pulls[0].comments.totalCount ?? null,
    issueComments: pulls[0].comments.nodes
      .filter(
        (comment) =>
          !comment.isMinimized &&
          MAINTAINER_ASSOCIATIONS.has(comment.authorAssociation),
      )
      .map((comment) => ({
        ...who(comment),
        createdAt: comment.createdAt ?? null,
        updatedAt: comment.updatedAt ?? null,
        url: comment.url ?? null,
        body: comment.body ?? null,
      })),
  };
}

/** Drops C0/C1 control characters, which a terminal would interpret. （端末が解釈してしまう C0/C1 制御文字を取り除く） */
// 【補足】PR タイトルなど外部由来の文字列を端末に表示する前に使う。ESC などの制御文字を残すと
// エスケープシーケンスで画面表示を偽装される恐れがある。`[...str]` はコードポイント単位で分割する。
export function printable(text) {
  return [...String(text ?? '')]
    .filter((char) => {
      const code = char.codePointAt(0);
      return code > 0x1f && (code < 0x7f || code > 0x9f);
    })
    .join('');
}

/** Parses argv into options, or `{error}` for a usage failure. （argv をオプションに解析する。使い方の誤りなら `{error}` を返す） */
// 【補足】例外ではなく `{error}` を返す設計で、main() が終了コード 2 に変換する。
// 前半のループで個々のフラグを読み、後半で組み合わせを検証する:
//   - --help / --require-isolation のときは座標解決用オプションを受け付けない
//   - --execution 省略時は 'container'（古い監視プロンプトとの互換のため）
//   - container: 承認系オプション不可
//   - microvm: 承認系オプション不可、--context-out 必須（ホストの execution-record.json で証明される）
//   - vm / host: --trust-pr-head と --approval のどちらか一方のみ、--round・--reason・--context-out 必須、
//     --approval なら --state-root 必須、vm なら --attestation 必須（host では不可）
// `argv[(index += 1)]` は「インデックスを進めて次の要素を値として読む」書き方。
// `options.execution ??= 'container'` は null/undefined のときだけ代入する演算子。
export function parseArgs(argv) {
  const options = {
    pr: null,
    repo: null,
    requireIsolation: false,
    artifactDir: null,
    contextOut: null,
    execution: null,
    trustPrHead: false,
    approval: null,
    stateRoot: null,
    round: null,
    reason: null,
    attestation: null,
    localOwner: false,
    sponsored: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--require-isolation') {
      options.requireIsolation = true;
    } else if (arg === '--local-owner') {
      options.localOwner = true;
    } else if (arg === '--sponsored') {
      options.sponsored = true;
    } else if (arg === '--artifact-dir') {
      options.artifactDir = argv[(index += 1)] ?? null;
      if (!options.artifactDir) {
        return { error: '--artifact-dir needs <round-dir>' };
      }
    } else if (arg === '--context-out') {
      options.contextOut = argv[(index += 1)] ?? null;
      if (!options.contextOut) {
        return { error: '--context-out needs <host-snapshot-path>' };
      }
    } else if (arg === '--execution') {
      options.execution = argv[(index += 1)] ?? null;
      if (!options.execution) {
        return { error: '--execution needs container | microvm | vm | host' };
      }
    } else if (arg === '--trust-pr-head') {
      options.trustPrHead = true;
    } else if (arg === '--approval') {
      options.approval = argv[(index += 1)] ?? null;
      if (!options.approval) return { error: '--approval needs <permalink>' };
    } else if (arg === '--state-root') {
      options.stateRoot = argv[(index += 1)] ?? null;
      if (!options.stateRoot || !isAbsolute(options.stateRoot)) {
        return { error: '--state-root needs an absolute trusted directory' };
      }
    } else if (arg === '--round') {
      const value = argv[(index += 1)] ?? '';
      options.round = /^[1-9]\d*$/.test(value) ? Number(value) : null;
      if (!Number.isSafeInteger(options.round)) {
        return { error: '--round needs a positive integer' };
      }
    } else if (arg === '--reason') {
      options.reason = argv[(index += 1)] ?? null;
      if (!options.reason) return { error: '--reason needs non-empty text' };
    } else if (arg === '--attestation') {
      options.attestation = argv[(index += 1)] ?? null;
      if (!options.attestation) {
        return { error: '--attestation needs non-empty text' };
      }
    } else if (arg === '--repo') {
      options.repo = argv[(index += 1)] ?? null;
      if (!options.repo) return { error: '--repo needs <owner>/<repo>' };
    } else if (arg.startsWith('--repo=')) {
      options.repo = arg.slice('--repo='.length);
    } else if (/^\d+$/.test(arg) && options.pr === null) {
      options.pr = Number(arg);
    } else {
      return { error: `unexpected argument: ${arg}` };
    }
  }
  if (options.help || options.requireIsolation) {
    const coordinateOnly = [
      options.execution,
      options.approval,
      options.round,
      options.reason,
      options.attestation,
      options.contextOut,
      options.stateRoot,
    ].some((value) => value !== null);
    if (
      options.requireIsolation &&
      (coordinateOnly ||
        options.trustPrHead ||
        options.localOwner ||
        options.sponsored)
    ) {
      return {
        error:
          '--execution and approval options apply only to coordinate prepare, not --require-isolation',
      };
    }
    return options;
  }
  if (options.artifactDir !== null) {
    return { error: '--artifact-dir only applies with --require-isolation' };
  }
  options.execution ??= 'container';
  if (!EXECUTION_MODES.includes(options.execution)) {
    return { error: '--execution must be container | microvm | vm | host' };
  }
  const approvalOptions =
    options.trustPrHead ||
    options.approval !== null ||
    options.stateRoot !== null ||
    options.round !== null ||
    options.reason !== null ||
    options.attestation !== null;
  if (options.execution === 'container') {
    if (approvalOptions) {
      return {
        error: '--execution container does not take approval options',
      };
    }
  } else if (options.execution === 'microvm') {
    if (approvalOptions) {
      return {
        error:
          '--execution microvm does not take approval options (hardware-isolated microVMs are certified by host execution-record.json, not waivers)',
      };
    }
    if (!options.contextOut) {
      return { error: '--execution microvm needs --context-out' };
    }
  } else {
    if (options.trustPrHead === (options.approval !== null)) {
      return {
        error:
          '--execution vm | host needs exactly one of --trust-pr-head and --approval',
      };
    }
    if (options.trustPrHead && options.stateRoot !== null) {
      return { error: '--state-root applies only to --approval' };
    }
    if (options.approval !== null && options.stateRoot === null) {
      return {
        error:
          '--approval needs --state-root with a matching in-flight head and round',
      };
    }
    if (options.round === null || options.reason === null) {
      return { error: '--execution vm | host needs --round and --reason' };
    }
    if (!options.contextOut) {
      return { error: '--execution vm | host needs --context-out' };
    }
    if (options.execution === 'vm' && options.attestation === null) {
      return { error: '--execution vm needs --attestation' };
    }
    if (options.execution === 'host' && options.attestation !== null) {
      return { error: '--attestation applies only to --execution vm' };
    }
  }
  if (!Number.isInteger(options.pr) || options.pr <= 0) {
    return { error: 'a PR number is required' };
  }
  if (!parseRepo(options.repo)) {
    return { error: '--repo <owner>/<repo> is required' };
  }
  return options;
}

const GIT_SAFE_ENV_OVERRIDES = {
  // Never trigger partial-clone promisor lazy-fetch (which can execute
  // remote.*.uploadpack on the host) or honor PR-writable refs/replace/*.
  // パーシャルクローンの promisor による遅延フェッチ（lazy fetch。ホスト上で remote.*.uploadpack を
  // 実行し得る）を決して起こさず、PR が書き込める refs/replace/*（オブジェクト置換）にも従わない。
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
};

// 【補足】外部コマンドを同期実行する共通ヘルパー（spawnSync のラッパー）。git の場合は必ず
// GIT_SAFE_ENV_OVERRIDES を環境変数に上書きで加える。出力は utf8 文字列、既定の最大バッファは 32MB。
// 呼び出し側の options が後から展開されるので maxBuffer 等は上書きできる。
function run(command, args, options = {}) {
  const env =
    command === 'git'
      ? { ...(options.env ?? process.env), ...GIT_SAFE_ENV_OVERRIDES }
      : options.env;
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
    ...(env ? { env } : {}),
  });
}

/**
 * Best-effort collaborator permission lookup for trust classification (§4.2).
 * Never throws and never fails open: any lookup error returns permission: null,
 * which classifyPrTrust maps to prTrust="unknown" -> hardware-isolated.
 *
 * 日本語
 * 信頼度分類（§4.2）のために、PR 作者のコラボレーター権限をベストエフォートで調べる。
 * 例外は投げず、許可側に倒れることもない（fail open しない）: 取得に失敗したら permission: null を返し、
 * classifyPrTrust はそれを prTrust="unknown" → hardware-isolated に対応付ける。
 * 【補足】GitHub REST API `repos/{owner}/{repo}/collaborators/{login}/permission` を gh 経由で呼ぶ。
 * login はコマンド引数に埋め込むため、先に GITHUB_LOGIN の形式チェックで不正な値を弾く。
 */
function fetchAuthorPermission(owner, name, login) {
  if (typeof login !== 'string' || !GITHUB_LOGIN.test(login)) {
    return { permission: null, error: 'missing or invalid author login' };
  }
  const view = run('gh', [
    'api',
    `repos/${owner}/${name}/collaborators/${login}/permission`,
  ]);
  if (view.status !== 0) {
    const detail =
      (view.stderr || '').trim().split('\n')[0] ||
      view.error?.message ||
      `exit ${view.status}`;
    return { permission: null, error: `gh api permission failed: ${detail}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(view.stdout);
  } catch {
    return {
      permission: null,
      error: 'gh api permission returned non-JSON output',
    };
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    typeof parsed.permission === 'string'
  ) {
    return { permission: parsed.permission, error: null };
  }
  return {
    permission: null,
    error: 'gh api permission returned no permission field',
  };
}

/** `{state}` on success, `{error}` naming why the review state is unknown. （成功なら `{state}`、失敗ならレビュー状態が不明な理由を示す `{error}` を返す） */
// 【補足】REVIEW_STATE_QUERY を gh で全ページ取得し、reviewState() で整形する。
// main() から呼ばれ、失敗してもラウンドは止めずに「レビュー状態は未カバー」として扱う（ベストエフォート）。
function fetchReviewState(owner, name, pr) {
  const view = run(
    'gh',
    [
      'api',
      'graphql',
      '--paginate',
      '--slurp',
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${pr}`,
      '-f',
      `query=${REVIEW_STATE_QUERY}`,
    ],
    // Every thread's comment bodies, resolved ones included, arrive before
    // the filter: one busy PR's pages measured 790 KB, near spawnSync's 1 MB
    // default.
    // 全スレッドのコメント本文（解決済みも含む）がフィルター前に届く: 活発な PR では 1 回分の
    // ページ群が 790 KB に達し、spawnSync の既定値 1 MB に迫ったため上限を引き上げている。
    // 【注意: 実装との差異】run() 自体が既定 maxBuffer を 32 MB にしているので、ここでの比較対象は
    // 実際には 1 MB ではなく 32 MB（コメントは spawnSync 単体の既定値を指している）。
    { maxBuffer: 256 * 1024 * 1024 },
  );
  if (view.status !== 0) {
    const detail =
      (view.stderr || '').trim().split('\n')[0] ||
      view.error?.message ||
      `exit ${view.status}`;
    return { error: `gh api graphql failed: ${detail}` };
  }
  let pages;
  try {
    pages = JSON.parse(view.stdout);
  } catch {
    return { error: 'gh api graphql returned output that is not JSON' };
  }
  const state = reviewState(pages);
  return state
    ? { state }
    : { error: 'gh api graphql returned pages without review threads' };
}

// The tree under inspection is PR-controlled and can persist hostile git
// config in .git/config: fsmonitor, hooks and clean/smudge/process filters all
// execute on an ordinary `git status`. On the host these run as the maintainer,
// outside the boundary, so every git command disables the fixed vectors and
// empties every locally defined filter before reading the tree. The fixed
// vectors come LAST in every argument list: git applies the last `-c` for a
// key, so an enumerated entry must never be able to outrank them.
//
// 日本語
// 検査対象のツリーは PR の支配下にあり、.git/config に悪意ある git 設定を残せる: fsmonitor、
// フック（hooks）、clean/smudge/process フィルターは、どれも普通の `git status` で実行される。
// ホスト上ではこれらがメンテナー権限で境界の外で動くので、すべての git コマンドは、ツリーを読む前に
// 固定の攻撃経路を無効化し、ローカルに定義されたフィルターをすべて空にする。固定の経路は
// 引数リストの「最後」に置く: git は同じキーに対して最後の `-c` を採用するので、列挙した
// エントリーがそれらより優先されることがあってはならない。
// 【補足】各項目の意味: core.fsmonitor=false（ファイル監視フックを無効化）、
// core.hooksPath=/dev/null（フックを実行させない）、credential.helper=（認証ヘルパーを空に）、
// core.excludesFile=/dev/null（グローバルな除外設定で未追跡ファイルを隠させない）。
export const GIT_HARDENING = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'credential.helper=',
  '-c',
  'core.excludesFile=/dev/null',
];

// 【補足】git フィルター設定キー（`filter.<名前>.clean|smudge|process`）をバイト列のまま判定するための定数群。
// STRICT_UTF8 は不正な UTF-8 で例外を投げるデコーダー（fatal: true）。不正バイトを U+FFFD に
// 置換されると元のキーを -c で正確に指定できなくなるため、黙って置換させずに検出する。
const FILTER_NAME = /^filter\..*\.(clean|smudge|process)$/s;
const FILTER_PREFIX_BYTES = Buffer.from('filter.', 'ascii');
const FILTER_SUFFIX_BYTES = ['.clean', '.smudge', '.process'].map((suffix) =>
  Buffer.from(suffix, 'ascii'),
);
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

// 【補足】バイト列のキーが `filter.` で始まり `.clean` / `.smudge` / `.process` で終わるかを判定する。
// `+ 6` は「最短の接尾辞 `.clean` の 6 バイト」を最低限必要とする長さチェック。
function isRawFilterKey(rawKey) {
  if (
    rawKey.length < FILTER_PREFIX_BYTES.length + 6 ||
    !rawKey.subarray(0, FILTER_PREFIX_BYTES.length).equals(FILTER_PREFIX_BYTES)
  ) {
    return false;
  }
  return FILTER_SUFFIX_BYTES.some(
    (suffix) =>
      rawKey.length >= FILTER_PREFIX_BYTES.length + suffix.length &&
      rawKey.subarray(rawKey.length - suffix.length).equals(suffix),
  );
}

/**
 * A filter name git allows (e.g. `filter.a=b.clean` or raw non-UTF-8 bytes)
 * that `-c key=value` cannot safely represent: git splits `-c` at the FIRST
 * `=`, and Node argv cannot pass invalid UTF-8 bytes verbatim, leaving the
 * real filter armed. The gate refuses such names instead, with their own remedy.
 *
 * 日本語
 * git は許すが `-c key=value` では安全に表現できないフィルター名（例: `filter.a=b.clean` や
 * 生の非 UTF-8 バイト）を表すエラー。git は `-c` を「最初の」`=` で分割し、Node の argv は
 * 不正な UTF-8 バイトをそのまま渡せないため、本物のフィルターが有効なまま残ってしまう。
 * そこでゲートはこうした名前を拒否し、専用の対処法をメッセージで示す。
 * 【補足】`extends Error` は Java の例外クラス継承と同じ考え方。this.name で種類を判別できる。
 */
export class UnsafeFilterNameError extends Error {
  constructor(name, detail = "contains '='") {
    super(
      `filter name ${printable(name)} ${detail} and cannot be safely disabled with -c — remove the filter from the tree's git config, or re-clone, then re-run prepare`,
    );
    this.name = 'UnsafeFilterNameError';
  }
}

const CORE_WORKTREE_BYTES = Buffer.from('core.worktree', 'ascii');

/**
 * Read raw config key bytes from Git's own merged view (`--includes --list
 * --show-scope`), keeping only `local` and `worktree` scopes. Using Git's
 * merged evaluation prevents two split-scope bypasses: (1) an `[include]`
 * overriding `extensions.worktreeConfig = false` to hide `config.worktree`,
 * and (2) cross-scope `[includeIf "hasconfig:remote.*.url:..."]` conditions
 * that only fire when local and worktree scopes are loaded together.
 *
 * 日本語
 * git 自身のマージ済みビュー（`--includes --list --show-scope`）から生の設定キーのバイト列を読み、
 * `local` と `worktree` スコープのものだけを残す。git 自身のマージ評価を使うことで、スコープを
 * 分けて読んだ場合の 2 つの回避手口を防ぐ: (1) `[include]` で `extensions.worktreeConfig = false` を
 * 上書きして `config.worktree` を隠す手口、(2) local と worktree のスコープを一緒に読み込んだときだけ
 * 発火する、スコープをまたいだ `[includeIf "hasconfig:remote.*.url:..."]` 条件。
 *
 * 【補足】--null 指定時の出力は「スコープ\0キー\n値\0スコープ\0キー\n値\0…」の並び。
 * 各エントリーの最初の改行までがキー。戻り値は Buffer（バイト列）の配列。
 * 終了コード 1 は「設定が 1 件もない」、129 は古い git が --show-scope を知らないことを意味する。
 */
function readLocalAndWorktreeConfigKeys(root) {
  const prefix = root ? ['-C', root] : [];
  const spawnOpts = {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...GIT_SAFE_ENV_OVERRIDES },
  };
  const scoped = spawnSync(
    'git',
    [...prefix, 'config', '--includes', '--null', '--list', '--show-scope'],
    spawnOpts,
  );
  const keys = [];
  if (scoped.status === 0 && Buffer.isBuffer(scoped.stdout)) {
    const raw = scoped.stdout;
    let start = 0;
    while (start < raw.length) {
      const scopeEnd = raw.indexOf(0, start);
      if (scopeEnd === -1) break;
      const scope = raw.subarray(start, scopeEnd).toString('ascii');
      const entryStart = scopeEnd + 1;
      let entryEnd = raw.indexOf(0, entryStart);
      if (entryEnd === -1) entryEnd = raw.length;
      const entry = raw.subarray(entryStart, entryEnd);
      start = entryEnd + 1;
      if (entry.length === 0) continue;
      if (scope !== 'local' && scope !== 'worktree') continue;
      const nl = entry.indexOf(0x0a);
      keys.push(nl === -1 ? entry : entry.subarray(0, nl));
    }
    return keys;
  }
  if (scoped.status === 129) {
    // Older Git (< 2.26) lacks --show-scope: fall back to merged --list so
    // cross-scope includes remain visible (fail-closed over all visible keys).
    // 古い git（2.26 未満）には --show-scope がない: マージ済みの --list にフォールバックし、
    // スコープをまたぐ include も見えるようにする（見えるキー全体に対してフェイルクローズ）。
    // 【補足】この場合はグローバル/システム設定のキーも含まれるので、余分に無効化・拒否する方向に倒れる。
    const fallback = spawnSync(
      'git',
      [...prefix, 'config', '--includes', '--null', '--list'],
      spawnOpts,
    );
    if (fallback.status === 1) return keys;
    if (fallback.status !== 0 || !Buffer.isBuffer(fallback.stdout)) {
      throw new Error('could not enumerate local git config');
    }
    const raw = fallback.stdout;
    let start = 0;
    while (start < raw.length) {
      let end = raw.indexOf(0, start);
      if (end === -1) end = raw.length;
      const entry = raw.subarray(start, end);
      start = end + 1;
      if (entry.length === 0) continue;
      const nl = entry.indexOf(0x0a);
      keys.push(nl === -1 ? entry : entry.subarray(0, nl));
    }
    return keys;
  }
  if (scoped.status === 1) return keys;
  throw new Error('could not enumerate local git filters');
}

/**
 * Empty `-c` overrides for every locally defined filter command. The filter
 * name is attacker-chosen, so the override set has to be enumerated from Git's
 * own merged config view instead of hardcoded or split by scope. Raw-byte
 * framing avoids both UTF-8 locale regex skips on non-UTF-8 bytes and lossy
 * UTF-8 replacement to U+FFFD. Names with `=`, CR/LF, or non-UTF-8 bytes throw
 * UnsafeFilterNameError — no `-c` override can represent them.
 *
 * 日本語
 * ローカルに定義されたすべてのフィルターコマンドを空にする `-c` 上書き引数を返す。フィルター名は
 * 攻撃者が自由に決められるので、上書き対象はハードコードやスコープ別の読み取りではなく、git 自身の
 * マージ済み設定ビューから列挙しなければならない。生バイト単位で区切ることで、UTF-8 ロケールの
 * 正規表現が非 UTF-8 バイトを読み飛ばす問題と、U+FFFD への置換で情報が失われる問題の両方を避ける。
 * `=`、CR/LF、非 UTF-8 バイトを含む名前は UnsafeFilterNameError を投げる（どの `-c` でも表現できないため）。
 *
 * 【補足】例: .git/config に `[filter "evil"] clean = rm -rf ~` があれば
 * `['-c', 'filter.evil.clean=']` を返し、git 実行時にフィルターコマンドを空にする。
 * gitStatusArgs() や runGit() から、毎回の git 呼び出しの前に使われる。
 */
export function localFilterOverrides(root) {
  const seen = new Set();
  const overrides = [];
  for (const rawKey of readLocalAndWorktreeConfigKeys(root)) {
    if (!isRawFilterKey(rawKey)) continue;
    let name;
    try {
      name = STRICT_UTF8.decode(rawKey);
    } catch {
      throw new UnsafeFilterNameError(
        rawKey.toString('utf8'),
        'contains non-UTF-8 bytes',
      );
    }
    if (name.includes('=')) throw new UnsafeFilterNameError(name);
    if (!FILTER_NAME.test(name) || /[\r\n]/.test(name)) {
      throw new UnsafeFilterNameError(name, 'contains unsupported characters');
    }
    if (!seen.has(name)) {
      seen.add(name);
      overrides.push('-c', `${name}=`);
    }
  }
  return overrides;
}

// 【補足】local/worktree 設定に core.worktree（作業ツリーの場所を別ディレクトリへ向ける設定）が
// あるかを調べる。あると git が検査対象と違うディレクトリを見てしまうため、main() 側で拒否に使う【推測】。
function hasCustomWorktreeConfig(root = null) {
  return readLocalAndWorktreeConfigKeys(root).some((rawKey) =>
    rawKey.equals(CORE_WORKTREE_BYTES),
  );
}

/**
 * Probes whether the active `git` binary honours `--no-lazy-fetch` /
 * `GIT_NO_LAZY_FETCH=1` (introduced in git 2.45.0). Invokes `--version` so no
 * repository config or object database is touched.
 *
 * 日本語
 * 使用中の `git` バイナリが `--no-lazy-fetch` / `GIT_NO_LAZY_FETCH=1`（git 2.45.0 で導入）を
 * 理解するかを調べる。`--version` を呼ぶだけなので、リポジトリの設定やオブジェクトデータベースには触れない。
 * 【補足】知らないオプションだと git は非 0 で終了するので、終了コード 0 なら対応版と判断できる。
 */
export function gitSupportsNoLazyFetch() {
  return run('git', ['--no-lazy-fetch', '--version']).status === 0;
}

const EXTENSIONS_PARTIALCLONE_BYTES = Buffer.from(
  'extensions.partialclone',
  'ascii',
);
const REMOTE_PREFIX_BYTES = Buffer.from('remote.', 'ascii');
const PROMISOR_SUFFIX_BYTES = Buffer.from('.promisor', 'ascii');
const PARTIALCLONEFILTER_SUFFIX_BYTES = Buffer.from(
  '.partialclonefilter',
  'ascii',
);

// 【補足】パーシャルクローン（必要なオブジェクトを後から遅延取得するクローン）を示す設定キーの判定用。
// git の設定キーのセクション名・キー名は大文字小文字を区別しないため、バイト単位で
// 大文字（0x41〜0x5a）を小文字に変換して比較する asciiEqualsIgnoreCase を使う。
// isRawPromisorConfigKey は extensions.partialclone、remote.*.promisor、
// remote.*.partialclonefilter のいずれかなら true。
function asciiEqualsIgnoreCase(buf, expectedLower) {
  if (buf.length !== expectedLower.length) return false;
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    const low = b >= 0x41 && b <= 0x5a ? b + 32 : b;
    if (low !== expectedLower[i]) return false;
  }
  return true;
}

function isRawPromisorConfigKey(rawKey) {
  if (asciiEqualsIgnoreCase(rawKey, EXTENSIONS_PARTIALCLONE_BYTES)) {
    return true;
  }
  if (
    rawKey.length < REMOTE_PREFIX_BYTES.length + PROMISOR_SUFFIX_BYTES.length ||
    !asciiEqualsIgnoreCase(
      rawKey.subarray(0, REMOTE_PREFIX_BYTES.length),
      REMOTE_PREFIX_BYTES,
    )
  ) {
    return false;
  }
  const matchSuffix = (suffix) =>
    rawKey.length >= REMOTE_PREFIX_BYTES.length + suffix.length &&
    asciiEqualsIgnoreCase(
      rawKey.subarray(rawKey.length - suffix.length),
      suffix,
    );
  return (
    matchSuffix(PROMISOR_SUFFIX_BYTES) ||
    matchSuffix(PARTIALCLONEFILTER_SUFFIX_BYTES)
  );
}

/**
 * Checks whether the clone declares promisor / partial-clone state (config
 * keys across all included scopes or `.promisor` pack markers) without reading
 * git objects. Fails closed (returns true) when config enumeration fails.
 *
 * 日本語
 * クローンが promisor / パーシャルクローンの状態を宣言しているか（include を含む全スコープの設定キー、
 * または `.promisor` パックマーカー）を、git オブジェクトを読まずに確認する。設定の列挙に失敗した
 * 場合はフェイルクローズで true を返す。
 * 【補足】確認は 2 段階: (1) 設定キー、(2) <git-common-dir>/objects/pack/*.promisor ファイルの有無。
 */
export function hasPromisorCloneConfig(root = null) {
  const prefix = [...GIT_HARDENING, ...(root ? ['-C', root] : [])];
  const listed = run(
    'git',
    [...prefix, 'config', '--includes', '--null', '--list'],
    {
      encoding: null,
    },
  );
  if (listed.status !== 0 && listed.status !== 1) return true;
  if (listed.status === 0 && Buffer.isBuffer(listed.stdout)) {
    const raw = listed.stdout;
    let start = 0;
    while (start < raw.length) {
      let end = raw.indexOf(0, start);
      if (end === -1) end = raw.length;
      const entry = raw.subarray(start, end);
      start = end + 1;
      if (entry.length === 0) continue;
      const nl = entry.indexOf(0x0a);
      const rawKey = nl === -1 ? entry : entry.subarray(0, nl);
      if (isRawPromisorConfigKey(rawKey)) return true;
    }
  }
  const common = run('git', [...prefix, 'rev-parse', '--git-common-dir']);
  const commonDir = singleLineOutput(common);
  if (!commonDir) return true;
  const resolvedCommon = isAbsolute(commonDir)
    ? commonDir
    : resolve(root ?? process.cwd(), commonDir);
  const packDir = join(resolvedCommon, 'objects', 'pack');
  try {
    if (
      existsSync(packDir) &&
      readdirSync(packDir).some((entry) => entry.endsWith('.promisor'))
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

/**
 * On git < 2.45 (where `GIT_NO_LAZY_FETCH=1` is ignored), refuses partial /
 * promisor clones before any object-reading git call can trigger
 * `remote.*.uploadpack`. Ordinary non-promisor clones on Debian 12 (git 2.39)
 * continue to work.
 *
 * 日本語
 * git 2.45 未満（`GIT_NO_LAZY_FETCH=1` が無視される）では、オブジェクトを読む git 呼び出しが
 * `remote.*.uploadpack` を起動してしまう前に、パーシャル/promisor クローンを拒否する。
 * Debian 12（git 2.39）上の普通の非 promisor クローンは引き続き使える。
 * 【補足】戻り値: 問題なければ null、拒否すべきならエラーメッセージ文字列。
 * remote.*.uploadpack は PR 側が設定できる任意コマンドなので、遅延フェッチ＝ホストでの任意コード実行になり得る。
 */
export function promisorLazyFetchHardeningError(root = null) {
  if (gitSupportsNoLazyFetch()) return null;
  if (!hasPromisorCloneConfig(root)) return null;
  const verRes = run('git', ['--version']);
  const verLabel =
    singleLineOutput(verRes)?.replace(/^git version\s+/i, '') || 'unknown';
  return `git (${verLabel}) does not support --no-lazy-fetch (requires git >= 2.45), so promisor lazy-fetch cannot be disabled on this partial/promisor clone — upgrade to git >= 2.45 or re-clone as a full non-promisor repository, then re-run prepare`;
}

// 【補足】作業ツリーがクリーンかを調べる安全な `git status` の引数を組み立てる。
// 順序が重要: フィルター無効化 → GIT_HARDENING（最後の -c が勝つので固定経路を後ろに置く）→ サブコマンド。
// runGit() も同じ順序で任意の git コマンドを安全に実行するためのヘルパー。
export function gitStatusArgs(root) {
  return [
    ...localFilterOverrides(root),
    ...GIT_HARDENING,
    '-C',
    root,
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignore-submodules=dirty',
  ];
}

function runGit(args, root = null, options = {}) {
  const overrides = root ? localFilterOverrides(root) : localFilterOverrides();
  return run('git', [...overrides, ...GIT_HARDENING, ...args], options);
}

const MAX_INFO_EXCLUDE_BYTES = 1024 * 1024;

// 【補足】コマンド結果が成功かつ 1 行だけのときにその行を返す（末尾改行は除去）。複数行や空なら null。
// 想定外の出力を「正しい値」と誤認しないための厳しめの取り出し方。
function singleLineOutput(result) {
  if (result.status !== 0) return null;
  const trimmed = (result.stdout ?? '').replace(/\r?\n$/, '');
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Inspects git's info/exclude for active patterns and returns `{ path, hostile }`.
 * A fresh clone has only the commented default there; active patterns hide
 * untracked files from the clean-tree check, and unlike core.excludesFile no
 * `-c` can neutralize this file, so the gate refuses it instead of reading a
 * steered status.
 *
 * 日本語
 * git の info/exclude にアクティブなパターンがあるかを調べ、`{ path, hostile }` を返す。
 * 新しいクローンではそこにコメントアウトされた既定内容しかない。アクティブなパターンは
 * 未追跡ファイルをクリーンツリー検査から隠してしまい、core.excludesFile と違って `-c` では
 * このファイルを無効化できない。だからゲートは誘導された status を読む代わりに、これを拒否する。
 * 【補足】hostile=true なら呼び出し側がエラーにする。info ディレクトリや exclude ファイルが
 * シンボリックリンクなら例外を投げる（リンク先を読まされるのを防ぐ）。1MB 超も拒否。
 */
export function inspectInfoExclude(root) {
  const resolved = runGit(
    ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    root,
  );
  let commonDir = singleLineOutput(resolved);
  if (!commonDir || !isAbsolute(commonDir)) {
    // Older git (< 2.31) either exits non-zero or prints two lines
    // ("--path-format=absolute\n.git") with exit 0; retry without
    // --path-format and resolve relative output against root.
    // 古い git（2.31 未満）は非 0 で終了するか、終了コード 0 のまま 2 行
    // （"--path-format=absolute\n.git"）を出力する。--path-format なしで再試行し、
    // 相対パスの出力は root を基準に解決する。
    const fallback = runGit(
      ['-C', root, 'rev-parse', '--git-common-dir'],
      root,
    );
    const raw = singleLineOutput(fallback);
    if (!raw) {
      throw new Error(
        (fallback.stderr || resolved.stderr || '').trim() ||
          'could not resolve git common dir for info/exclude',
      );
    }
    commonDir = isAbsolute(raw) ? raw : resolve(root, raw);
  }
  const infoDir = join(commonDir, 'info');
  const path = join(infoDir, 'exclude');
  try {
    const dirStat = lstatSync(infoDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`${infoDir} must be a real directory`);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return { path, hostile: false };
    throw error;
  }
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { path, hostile: false };
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${path} must be a regular file`);
  }
  if (st.size > MAX_INFO_EXCLUDE_BYTES) {
    throw new Error(`${path} exceeds ${MAX_INFO_EXCLUDE_BYTES} bytes`);
  }
  const hostile = readFileSync(path, 'utf8')
    .split('\n')
    .some((rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (line.startsWith('#')) return false;
      // gitignore(5) treats only empty / trailing-ASCII-space-only lines as
      // blank and '#' only at column 0 as a comment; leading spaces, tabs or
      // non-ASCII whitespace before '#' (or a lone tab) are active patterns.
      // gitignore(5) では、空行または末尾が ASCII スペースだけの行のみが空行扱いで、'#' は 0 桁目に
      // あるときだけコメントになる。'#' の前に空白・タブ・非 ASCII 空白がある行（やタブだけの行）は
      // アクティブなパターンとして扱われる。
      return line.replace(/ +$/, '') !== '';
    });
  return { path, hostile };
}

export function hasHostileInfoExclude(root) {
  return inspectInfoExclude(root).hostile;
}

// 【補足】Husky v9（git フック管理ツール）が `npm install` 時に自動生成する `.husky/_/` の
// 正規の中身を定義する定数群。このディレクトリには `*` だけの .gitignore があり、一見すると
// 「自分自身を隠す悪意ある ignore」に見えるため、中身が正規の生成物と完全に一致する場合に限り
// 許可する（isBenignHuskyV9IgnoreDir）。
//   - HUSKY_V9_HOOK_SHIMS: 各フック名のシム（`h` を呼ぶだけの 2 行スクリプト、HUSKY_V9_SHIM_RE で検証）
//   - HUSKY_V9_STATIC_SHA256: `h` と `husky.sh` の既知の SHA-256 ハッシュ（改変されていないことの確認）
const HUSKY_V9_HOOK_SHIMS = new Set([
  'applypatch-msg',
  'commit-msg',
  'post-applypatch',
  'post-checkout',
  'post-commit',
  'post-merge',
  'post-rewrite',
  'pre-applypatch',
  'pre-auto-gc',
  'pre-commit',
  'pre-merge-commit',
  'pre-push',
  'pre-rebase',
  'prepare-commit-msg',
]);
const HUSKY_V9_GENERATED_FILES = new Set([
  '.gitignore',
  'h',
  'husky.sh',
  ...HUSKY_V9_HOOK_SHIMS,
]);
const HUSKY_V9_SHIM_RE =
  /^#!\/usr\/bin\/env sh\r?\n\. "\$\(dirname "\$0"\)\/h"\r?\n?$/;
const HUSKY_V9_STATIC_SHA256 = {
  h: new Set([
    '70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680',
  ]),
  'husky.sh': new Set([
    '21122903fca7209a13c991e5be68780636e28f1b8f0ae7ea07ed0065dfe37268',
  ]),
};

function splitNulBuffers(buf) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < buf.length) parts.push(buf.subarray(start));
  return parts;
}

// 【補足】splitNulBuffers は Buffer を NUL バイトで分割するヘルパー（`git ... -z` 出力用）。
// isBenignHuskyV9IgnoreDir は `.husky/_/` が Husky v9 の正規生成物だけで構成されているかを確認する:
//   1. `.husky` 配下のファイルが git で追跡されている（Husky を使うリポジトリである）
//   2. `.husky/_` が実ディレクトリで、`*` だけの .gitignore を含む
//   3. 全エントリーが既知の名前の 2KB 以下の通常ファイルで、内容がシムの形式または既知ハッシュと一致
// どれか 1 つでも外れたら false（＝怪しい ignore として扱う）。
function isBenignHuskyV9IgnoreDir(root) {
  const trackedHusky = runGit(
    ['-C', root, 'ls-files', '-z', '--', '.husky'],
    root,
  );
  if (trackedHusky.status !== 0 || !(trackedHusky.stdout ?? '').trim()) {
    return false;
  }
  const huskyDir = join(root, '.husky');
  const underscoreDir = join(huskyDir, '_');
  try {
    if (!lstatSync(huskyDir).isDirectory()) return false;
    if (!lstatSync(underscoreDir).isDirectory()) return false;
    const entries = readdirSync(underscoreDir);
    if (!entries.includes('.gitignore')) return false;
    for (const name of entries) {
      if (!HUSKY_V9_GENERATED_FILES.has(name)) return false;
      const entryPath = join(underscoreDir, name);
      const st = lstatSync(entryPath);
      if (!st.isFile() || st.size > 2048) return false;
      if (name === '.gitignore') {
        if (readFileSync(entryPath, 'utf8').trim() !== '*') return false;
      } else if (HUSKY_V9_HOOK_SHIMS.has(name)) {
        if (!HUSKY_V9_SHIM_RE.test(readFileSync(entryPath, 'utf8'))) {
          return false;
        }
      } else if (Object.hasOwn(HUSKY_V9_STATIC_SHA256, name)) {
        const normalized = readFileSync(entryPath, 'utf8').replace(
          /\r\n/g,
          '\n',
        );
        const digest = createHash('sha256')
          .update(normalized, 'utf8')
          .digest('hex');
        if (!HUSKY_V9_STATIC_SHA256[name].has(digest)) return false;
      } else {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses untracked worktree ignore files (such as a self-hiding `.gitignore`
 * containing `*`) that hide untracked entries from `git status` while still
 * allowing directories ignored by tracked `.gitignore` files (e.g. `node_modules/`,
 * `dist/`, `tmp/`) and Husky v9's exact generated `.husky/_/` shim directory.
 *
 * 日本語
 * 未追跡のワークツリー内 ignore ファイル（`*` だけを書いて自分自身も隠す `.gitignore` など）が
 * `git status` から未追跡エントリーを隠している場合に拒否する。一方で、追跡済みの `.gitignore` に
 * よって無視されるディレクトリ（`node_modules/`、`dist/`、`tmp/` など）と、Husky v9 が生成する
 * `.husky/_/` シムディレクトリそのもの（完全一致の場合）は許可する。
 * 【補足】戻り値: 問題なければ null、拒否すべきならエラーメッセージ。
 */
export function untrackedIgnoreSourceError(root) {
  const ignoredStatus = runGit(
    [
      '-C',
      root,
      'status',
      '--porcelain',
      '--ignored=matching',
      '--untracked-files=normal',
      '--ignore-submodules=dirty',
      '-z',
    ],
    root,
    { encoding: null },
  );
  if (ignoredStatus.status !== 0) {
    const detail =
      (ignoredStatus.stderr?.toString('utf8') || '').trim() ||
      `exit ${ignoredStatus.status}`;
    return `could not inspect ignored worktree entries: ${detail}`;
  }
  // 【補足】処理手順:
  //   1. `git status --ignored=matching -z` で「無視されている」エントリーを列挙
  //      （各レコードは `!! <パス>`。`!!` 以外の行＝未コミット変更があれば即エラー）
  //   2. `git check-ignore -v` で、各パスがどの ignore ファイルのどのルールで無視されたかを特定
  //   3. その ignore ファイル（source）が git で追跡されているかを `git ls-files` で確認
  //   4. 追跡されていない ignore ファイルが隠しているなら拒否（Husky v9 の正規生成物は例外）
  // 0x21 0x21 0x20 は ASCII の "!! "。
  const rawRecords = splitNulBuffers(ignoredStatus.stdout ?? Buffer.alloc(0));
  const ignoredPathBuffers = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  for (const recordBuf of rawRecords) {
    if (recordBuf.length === 0) continue;
    if (
      recordBuf.length < 4 ||
      recordBuf[0] !== 0x21 ||
      recordBuf[1] !== 0x21 ||
      recordBuf[2] !== 0x20
    ) {
      let label;
      try {
        label = printable(utf8.decode(recordBuf));
      } catch {
        label = '<non-utf8>';
      }
      return `working tree has uncommitted changes (${label}) — re-clone or run \`git clean -xfd\`, then re-run prepare`;
    }
    ignoredPathBuffers.push(recordBuf.subarray(3));
  }
  if (ignoredPathBuffers.length === 0) return null;

  // Prefix every path with `./` so leading `:` (e.g. `:tmp/.gitignore` or
  // `:(top)foo/`) cannot trigger git check-ignore pathspec magic, and pass
  // `-n` so every input path produces a 4-field record.
  // すべてのパスの先頭に `./` を付ける。これで先頭の `:`（例: `:tmp/.gitignore` や `:(top)foo/`）が
  // git check-ignore のパススペック・マジック（pathspec magic）として解釈されなくなる。
  // また `-n` を指定し、入力パスごとに必ず 4 フィールドのレコードが出力されるようにする。
  // 【補足】4 フィールド = ignore ファイル名、行番号、パターン、対象パス。一致しない場合は先頭が空になる。
  const dotSlash = Buffer.from('./');
  const nulByte = Buffer.from([0]);
  const checkInput = Buffer.concat(
    ignoredPathBuffers.flatMap((p) => [dotSlash, p, nulByte]),
  );
  const attribution = runGit(
    ['-C', root, 'check-ignore', '-v', '-n', '-z', '--stdin'],
    root,
    { encoding: null, input: checkInput },
  );
  if (attribution.status !== 0) {
    const detail =
      (attribution.stderr?.toString('utf8') || '').trim() ||
      `exit ${attribution.status}`;
    return `could not attribute ignored worktree entries to tracked ignore files: ${detail}`;
  }
  const rawFields = splitNulBuffers(attribution.stdout ?? Buffer.alloc(0));
  if (rawFields.length !== ignoredPathBuffers.length * 4) {
    return 'could not parse git check-ignore attribution for ignored worktree entries';
  }
  const sources = [];
  const seenSources = new Set();
  for (let i = 0; i < rawFields.length; i += 4) {
    if (rawFields[i].length === 0) {
      return 'ignored worktree entries have no tracked ignore source — re-clone or run `git clean -xfd`, then re-run prepare';
    }
    let source;
    try {
      source = utf8.decode(rawFields[i]);
    } catch {
      return 'untracked or non-UTF-8 ignore source hides worktree entries — re-clone or run `git clean -xfd`, then re-run prepare';
    }
    if (!seenSources.has(source)) {
      seenSources.add(source);
      sources.push(source);
    }
  }
  const trackedRes = runGit(
    ['--literal-pathspecs', '-C', root, 'ls-files', '-z', '--', ...sources],
    root,
  );
  if (trackedRes.status !== 0) {
    const detail =
      (trackedRes.stderr || '').trim() || `exit ${trackedRes.status}`;
    return `could not verify tracked status of ignore files: ${detail}`;
  }
  const trackedSet = new Set(
    (trackedRes.stdout ?? '').split('\0').filter(Boolean),
  );
  const untracked = sources.filter((src) => {
    if (trackedSet.has(src)) return false;
    if (src === '.husky/_/.gitignore' && isBenignHuskyV9IgnoreDir(root)) {
      return false;
    }
    return true;
  });
  if (untracked.length > 0) {
    const shown = untracked.slice(0, 5).map(printable).join(', ');
    return `untracked ignore files hide worktree entries (${shown}${untracked.length > 5 ? ', …' : ''}) — re-clone or run \`git clean -xfd\`, then re-run prepare`;
  }
  return null;
}

// 【補足】現在の作業ツリーが「PR ヘッドのクリーンなチェックアウト」であるかを検査する。
// ラウンドは A/B 比較のヘッド側をこのツリーでそのまま実行するので、ズレていると別のコードを
// 検証したことになる。問題があればエラーメッセージ（対処法付き）、なければ null を返す。
// 検査順:
//   1. HEAD が PR ヘッドの OID と一致するか
//   2. refs/replace/ が空か（コミットや差分を偽装できるため）
//   3. .git/info/exclude にアクティブなパターンがないか
//   4. `git status` で未コミット変更・未追跡ファイルがないか
//   5. 追跡されていない ignore ファイルが何かを隠していないか
//   6. インデックスに skip-worktree / assume-unchanged フラグ付きのエントリーがないか
function exactCheckoutError(root, context) {
  const treeHead = runGit(['-C', root, 'rev-parse', 'HEAD'], root);
  if (treeHead.status !== 0) return 'could not read HEAD in this clone';
  if (treeHead.stdout.trim() !== context.head) {
    return `current tree is at ${treeHead.stdout.trim()}, not PR head ${context.head} — run: git checkout ${context.head}, then re-run prepare`;
  }
  const replaceRefs = runGit(
    ['-C', root, 'for-each-ref', '--count=1', 'refs/replace/'],
    root,
  );
  if (replaceRefs.status !== 0) {
    return 'could not inspect refs/replace/ in this clone';
  }
  if (replaceRefs.stdout.trim() !== '') {
    return 'refs/replace/ entries are present in this clone and can forge commits or diffs — re-clone or clear refs/replace/, then re-run prepare';
  }
  // The ignore channel is steerable from the same PR-controlled .git:
  // core.excludesFile is neutralized by GIT_HARDENING, but .git/info/exclude
  // has no `-c` override, so active patterns there are refused outright
  // rather than read through.
  // ignore の経路も、同じく PR が支配する .git から操作できる: core.excludesFile は GIT_HARDENING で
  // 無効化されるが、.git/info/exclude には `-c` による上書き手段がない。そのため、そこにアクティブな
  // パターンがあれば、読み進めずにその場で拒否する。
  try {
    const exclude = inspectInfoExclude(root);
    if (exclude.hostile) {
      return `${exclude.path} carries local exclude patterns, which can hide untracked files from the clean-tree check — re-clone (a fresh clone has only the commented default), or clear the file, then re-run prepare`;
    }
  } catch (error) {
    return `could not inspect git info/exclude: ${error.message}`;
  }
  // Explicit mode: a maintainer's status.showUntrackedFiles=no would otherwise
  // hide the untracked files this check exists to refuse.
  // モードを明示する: そうしないと、メンテナーの status.showUntrackedFiles=no 設定によって、
  // この検査が拒否すべき未追跡ファイルが隠されてしまう。
  // 【補足】gitStatusArgs() で --untracked-files=normal を明示指定している点を指す。
  const dirty = run('git', gitStatusArgs(root));
  if (dirty.status !== 0) {
    const detail = (dirty.stderr || '').trim() || `exit ${dirty.status}`;
    return `could not read the working tree status: ${detail}`;
  }
  if (dirty.stdout.trim() !== '') {
    // Name the entries and a remedy that actually clears them: a plain
    // `git stash` leaves untracked files behind, so the advice would loop.
    // 該当エントリーと、本当に解消できる対処法を示す: 単なる `git stash` では未追跡ファイルが
    // 残るので、その助言に従っても同じエラーが繰り返されてしまう。
    const entries = dirty.stdout.trim().split('\n');
    const shown = entries.slice(0, 5).map(printable).join(', ');
    return `working tree has uncommitted changes (${shown}${entries.length > 5 ? ', …' : ''}) — commit them, or run \`git stash push --include-untracked\` (a plain \`git stash\` leaves untracked files behind), or remove them, then re-run prepare; this script never stashes for you`;
  }
  // An untracked worktree `.gitignore` (e.g. containing `*`) hides every
  // untracked file including itself from `git status` and `info/exclude`.
  // 追跡されていないワークツリー内の `.gitignore`（例: `*` を含むもの）は、自分自身を含むすべての
  // 未追跡ファイルを `git status` や `info/exclude` の検査から隠してしまう。
  const untrackedIgnore = untrackedIgnoreSourceError(root);
  if (untrackedIgnore) return untrackedIgnore;
  // git status trusts the index: skip-worktree / assume-unchanged entries
  // (a sparse checkout sets them en masse) hide tracked divergence from it,
  // so refuse anything that is not a plain cached 'H' entry.
  // git status はインデックスを信用する: skip-worktree / assume-unchanged が付いたエントリー
  // （スパースチェックアウトはこれを大量に設定する）は、追跡ファイルの差分を status から隠す。
  // そのため、通常のキャッシュ済みエントリー 'H' 以外はすべて拒否する。
  // 【補足】`git ls-files -v` は各行の先頭 1 文字でフラグを示す（H: 通常、S: skip-worktree、
  // 小文字: assume-unchanged など）。
  const flagged = runGit(['-C', root, 'ls-files', '-v'], root);
  if (flagged.status !== 0) {
    const detail = (flagged.stderr || '').trim() || `exit ${flagged.status}`;
    return `could not read the index flags: ${detail}`;
  }
  const opaque = flagged.stdout
    .split('\n')
    .filter((line) => line && !line.startsWith('H '));
  if (opaque.length > 0) {
    const shown = opaque.slice(0, 5).map(printable).join(', ');
    return `tracked entries hide their worktree state (${shown}${opaque.length > 5 ? ', …' : ''}) — re-clone without a sparse checkout, or clear the index flags, then re-run prepare`;
  }
  return null;
}

// 【補足】小さな出力ヘルパー: report は stdout に複数行を出力、fail は stderr にエラーを出して
// 終了コードを返す（main() で `return fail(3, '...')` のように使う）。
// ghJson は gh コマンドを実行して JSON をパースし、`{value}` か `{error}` を返す。
function report(lines) {
  process.stdout.write(`${lines.join('\n')}\n`);
}

function fail(code, message) {
  process.stderr.write(`verify-pr prepare: ${message}\n`);
  return code;
}

function ghJson(args, label) {
  const result = run('gh', args);
  if (result.status !== 0) {
    const detail =
      (result.stderr || '').trim().split('\n')[0] ||
      result.error?.message ||
      `exit ${result.status}`;
    return { error: `${label} failed: ${detail}` };
  }
  try {
    return { value: JSON.parse(result.stdout) };
  } catch {
    return { error: `${label} returned output that is not JSON` };
  }
}

// 【補足】承認コメントの投稿者が admin / maintain / write 権限を持つメンテナーかを確認する。
// fetchAuthorPermission（ベストエフォートで null 可）と違い、こちらは権限が足りなければ必ずエラーを返す。
function maintainerPermission(owner, name, login) {
  if (typeof login !== 'string' || login === '') {
    return { error: 'the GitHub response has no user login' };
  }
  const result = ghJson(
    [
      'api',
      `repos/${owner}/${name}/collaborators/${encodeURIComponent(login)}/permission`,
    ],
    `permission lookup for ${login}`,
  );
  if (result.error) return result;
  const permission = result.value?.permission;
  if (!PERMISSIONS.includes(permission)) {
    return {
      error: `${login} has ${JSON.stringify(permission)} on ${owner}/${name}, not admin | maintain | write`,
    };
  }
  return { permission };
}

// 【補足】パス比較用ヘルパー。macOS/Windows は通常ファイル名の大文字小文字を区別しないので小文字化して比べる。
// realPath はシンボリックリンクを解決した実パス。isSameOrWithin(root, candidate) は candidate が
// root 自身またはその配下かを判定する（`/a/b` と `/a/bc` を誤判定しないよう区切り文字 sep を付けて比較）。
const CASE_INSENSITIVE_FS =
  process.platform === 'darwin' || process.platform === 'win32';
const normalizeFsPath = (p) => (CASE_INSENSITIVE_FS ? p.toLowerCase() : p);
const realPath = (p) => realpathSync.native(p);
function isSameOrWithin(root, candidate) {
  const normRoot = normalizeFsPath(root);
  const normCandidate = normalizeFsPath(candidate);
  return (
    normCandidate === normRoot ||
    normCandidate.startsWith(normRoot.endsWith(sep) ? normRoot : normRoot + sep)
  );
}

// 【補足】--approval（コメント承認）を使うとき、監視状態（watch state）に「このヘッド・このラウンド」の
// 実行中登録（in-flight registration）が存在することを確認する。
// 目的: 古い承認コメントを使い回して何度も実行することを防ぐ（承認は特定の登録に紐付く）。
// --state-root は PR クローンの外にある信頼できるディレクトリでなければならない
// （クローン内だと PR が状態ファイルを偽造できるため）。
// 成功時は登録の registrationNonce（承認マーカーと照合する値）を返す。
function registeredRoundApproval(options, snapshot, owner, name, cloneRoot) {
  let stateRoot;
  try {
    stateRoot = realPath(options.stateRoot);
    const realClone = realPath(cloneRoot);
    if (isSameOrWithin(realClone, stateRoot)) {
      return {
        error: '--state-root must be a trusted directory outside the PR clone',
      };
    }
    const path = watchStatePath(stateRoot, snapshot.number);
    // A trusted root can hold a nested .qwen/tmp symlink back into the PR
    // clone; canonicalize the leaf's whole route before accepting the file.
    // 信頼できるルートの中に、PR クローンへ戻る .qwen/tmp のシンボリックリンクが入れ子で
    // 置かれている可能性がある。ファイルを受け入れる前に、末端までの経路全体を正規化（実パス化）する。
    const resolvedPath = realPath(path);
    if (isSameOrWithin(realClone, resolvedPath)) {
      return {
        error: '--state-root must be a trusted directory outside the PR clone',
      };
    }
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      return {
        error: `the watch registration must be a single-link regular file: ${path}`,
      };
    }
  } catch (error) {
    return {
      error: `could not read the watch registration: ${error.message}; a comment approval needs an actual head/round registration, not unregistered repeated execution`,
    };
  }
  let state;
  try {
    state = readWatchState(stateRoot, snapshot.number);
  } catch (error) {
    return { error: `could not read the watch registration: ${error.message}` };
  }
  const registration = inFlightRegistration(
    state,
    snapshot.headRefOid,
    options.round,
  );
  if (
    state?.pr !== snapshot.number ||
    typeof state?.repo !== 'string' ||
    state.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase() ||
    !registration
  ) {
    return {
      error: `--approval needs one in-flight registration for ${owner}/${name}#${snapshot.number} at head ${snapshot.headRefOid}, round ${options.round}; register before waiting, then use the matching fresh round instead of reusing a completed approval`,
    };
  }
  return {
    registrationNonce:
      typeof registration.registrationNonce === 'string'
        ? registration.registrationNonce
        : null,
  };
}

// Extract column-0 approval markers using a fail-closed rule rather than
// replicating CommonMark's full block/container grammar: an approval comment
// must not be preceded by any code-fence delimiter (``` / ~~~), GFM display
// math delimiter ($$), or raw HTML block/tag opener (including inside list
// items or blockquotes). Without preceding fences, math blocks, or HTML
// blocks, a column-0 single-line HTML comment is guaranteed by CommonMark
// 0.31.2 to be a top-level HTML comment, never text inside a fenced code
// block, indented code block, blockquote, list item, math block, or HTML block
// (types 1–7).
//
// 日本語
// 0 桁目にある承認マーカーを抽出する。CommonMark のブロック/コンテナ文法を完全に再現するのではなく、
// フェイルクローズの規則を使う: 承認コメントの前に、コードフェンスの区切り（``` / ~~~）、
// GFM の数式ブロック区切り（$$）、生の HTML ブロック/タグの開始（リスト項目や引用の中も含む）が
// 一切あってはならない。それらが前にない限り、0 桁目にある 1 行の HTML コメントは、CommonMark 0.31.2 に
// より、トップレベルの HTML コメントであることが保証される。つまりフェンス付きコードブロック、
// インデントコードブロック、引用、リスト項目、数式ブロック、HTML ブロック（タイプ 1〜7）の中の
// テキストになることは決してない。
//
// 【補足】目的: 誰かが承認マーカーを「コード例」や「引用」として貼っただけのコメントを、
// 本物の承認と誤認しないため。前述の要素が出た時点で走査を打ち切る（break）のがフェイルクローズの部分。
// マーカーの形式: `<!-- verify-pr-boundary-approval: {"mode":...,"head":...,"round":...,"registrationNonce":...} -->`
function directApprovalMarkers(body) {
  const markers = [];
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const match = /^<!-- verify-pr-boundary-approval: (\{[^\n]*\}) -->$/.exec(
      line,
    );
    if (match && !match[1].includes('-->')) {
      markers.push(match[1]);
      continue;
    }
    if (
      /`{3,}|~{3,}|\$\$/.test(line) ||
      /^(?:[ \t>*+-]|\d+[.)])*<(?:!|\?|[A-Za-z/])/.test(line)
    ) {
      break;
    }
  }
  return markers;
}

// 【補足】--approval <permalink> で指定された GitHub コメントを承認として検証する。手順:
//   1. URL がこのリポジトリ・この PR のコメントのパーマリンクか
//   2. 監視状態に一致する実行中登録があるか（registeredRoundApproval）
//   3. GitHub API でコメントを取得し、ID と所属 PR が一致するか
//   4. 本文に承認マーカーがちょうど 1 つ、直接の行として存在するか（directApprovalMarkers）
//   5. 登録に UUID 形式の registrationNonce があるか（古い形式の登録は不可）
//   6. マーカーの JSON が mode/head/round/registrationNonce の 4 キーだけで、今回の値と全部一致するか
//   7. 投稿者がメンテナー権限を持つか
// 全部通れば、context に記録する approval オブジェクトを返す。本文の SHA-256 も記録し、
// 後からコメントが編集されたことを検出できるようにしている。
function commentApproval(options, snapshot, owner, name, cloneRoot) {
  const match = APPROVAL_PERMALINK.exec(options.approval);
  if (
    !match ||
    match[1].toLowerCase() !== owner.toLowerCase() ||
    match[2].toLowerCase() !== name.toLowerCase() ||
    match[3] !== String(snapshot.number)
  ) {
    return {
      error: '--approval must be an issue-comment permalink on this PR',
    };
  }
  const commentId = Number(match[4]);
  if (!Number.isSafeInteger(commentId) || commentId <= 0) {
    return { error: '--approval has no valid numeric issue-comment id' };
  }
  const registered = registeredRoundApproval(
    options,
    snapshot,
    owner,
    name,
    cloneRoot,
  );
  if (registered.error) return registered;
  const response = ghJson(
    ['api', `repos/${owner}/${name}/issues/comments/${commentId}`],
    'approval comment lookup',
  );
  if (response.error) return response;
  const comment = response.value;
  if (comment?.id !== commentId) {
    return { error: 'the approval API returned a different issue-comment id' };
  }
  const issue =
    /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(
      comment?.issue_url ?? '',
    );
  if (
    !issue ||
    issue[1].toLowerCase() !== owner.toLowerCase() ||
    issue[2].toLowerCase() !== name.toLowerCase() ||
    issue[3] !== String(snapshot.number)
  ) {
    return { error: 'the approval comment does not belong to this PR' };
  }
  const body = comment?.body;
  const login = comment?.user?.login;
  if (typeof body !== 'string' || typeof login !== 'string' || !login) {
    return { error: 'the approval comment has no body or author login' };
  }
  const prefixCount = body.split(APPROVAL_PREFIX).length - 1;
  const markers = directApprovalMarkers(body);
  if (prefixCount !== 1 || markers.length !== 1) {
    return {
      error:
        'the approval comment needs exactly one well-formed verify-pr-boundary-approval marker as a direct full line outside quotes and code examples',
    };
  }
  let marker;
  try {
    marker = JSON.parse(markers[0]);
  } catch {
    return { error: 'the approval marker is not valid JSON' };
  }
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      registered.registrationNonce ?? '',
    )
  ) {
    return {
      error:
        'this legacy in-flight registration has no registrationNonce; release and restart it with the current watch-state helper, then obtain a fresh marked approval for that new registration instead of reusing an old approval marker',
    };
  }
  const markerKeys = Object.keys(marker ?? {}).sort();
  if (
    markerKeys.join(',') !== 'head,mode,registrationNonce,round' ||
    marker.mode !== options.execution ||
    marker.head !== snapshot.headRefOid ||
    marker.round !== options.round ||
    marker.registrationNonce !== registered.registrationNonce
  ) {
    return {
      error:
        'the approval marker must contain only mode, head, round and registrationNonce matching this execution, trusted head, round and current in-flight registration; a released, completed or other-state-root registration needs a fresh marked approval',
    };
  }
  const allowed = maintainerPermission(owner, name, login);
  if (allowed.error) return allowed;
  return {
    approval: {
      mode: options.execution === 'host' ? 'waived' : 'vm',
      source: 'comment',
      by: login,
      basis: 'maintainer-comment',
      permission: allowed.permission,
      approval: options.approval,
      comment: {
        id: commentId,
        bodySha256: createHash('sha256').update(body, 'utf8').digest('hex'),
      },
      head: snapshot.headRefOid,
      round: options.round,
      registrationNonce: registered.registrationNonce,
      reason: options.reason,
      ...(options.execution === 'vm'
        ? { attestation: options.attestation }
        : {}),
    },
  };
}

// 【補足】ここから下の 4 関数は「複数ファイルをまとめて安全に書き込み、失敗したら元に戻す」仕組み。
//   - singleLinkFileError: 書き込み先がシンボリックリンクや多重ハードリンクでないか確認
//     （リンク経由で別のファイルを上書きさせられる攻撃を防ぐ）。存在しなければ問題なし（null）。
//   - captureWriteRecord: 書き込み前に現在の内容（previous）と親ディレクトリの実パスを記録する
//   - writeRecordError: 書き込み直前に、親ディレクトリがすり替えられていないか再確認する
//   - commitWriteRecords: 記録順に書き込み（next が null なら削除）、途中で失敗したら
//     書き込み済み（touched）のものを逆順に previous の内容へ戻す（ロールバック）
function singleLinkFileError(path, label) {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return `could not inspect the ${label} path ${path}: ${error.message}`;
  }
  if (st.isSymbolicLink()) {
    return `refusing to write the ${label} through a symlink: ${path}`;
  }
  if (!st.isFile() || st.nlink !== 1) {
    return `refusing to write the ${label} through a non-single-link file: ${path}`;
  }
  return null;
}

function captureWriteRecord(path, label, next, expectedParent = null) {
  const record = {
    path,
    label,
    next,
    expectedParent,
    previous: null,
    touched: false,
  };
  const leafError = singleLinkFileError(path, label);
  if (leafError) return { error: leafError };
  try {
    record.parentReal = realPath(dirname(path));
  } catch (error) {
    return { error: `could not inspect the ${label} parent: ${error.message}` };
  }
  if (
    record.expectedParent !== null &&
    normalizeFsPath(record.parentReal) !==
      normalizeFsPath(record.expectedParent)
  ) {
    return {
      error: `refusing to write the ${label} through a redirected parent directory: ${path}`,
    };
  }
  try {
    const existing = lstatSync(path);
    if (existing.size > 16 * 1024 * 1024) {
      return {
        error: `could not preserve the ${label} at ${path}: file exceeds 16 MiB`,
      };
    }
    record.previous = readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return {
        error: `could not preserve the ${label} at ${path}: ${error.message}`,
      };
    }
  }
  return { record };
}

function writeRecordError(record) {
  const leafError = singleLinkFileError(record.path, record.label);
  if (leafError) return leafError;
  try {
    const parentReal = realPath(dirname(record.path));
    if (
      normalizeFsPath(parentReal) !== normalizeFsPath(record.parentReal) ||
      (record.expectedParent !== null &&
        normalizeFsPath(parentReal) !== normalizeFsPath(record.expectedParent))
    ) {
      return `refusing to write the ${record.label} through a redirected parent directory: ${record.path}`;
    }
  } catch (error) {
    return `could not inspect the ${record.label} parent: ${error.message}`;
  }
  return null;
}

function commitWriteRecords(records) {
  const rollback = (cause) => {
    const failures = [];
    for (const record of records.toReversed()) {
      if (!record.touched) continue;
      try {
        const pathError = writeRecordError(record);
        if (pathError) throw new Error(pathError);
        let current = null;
        try {
          current = readFileSync(record.path);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (current === null && record.previous === null) continue;
        if (
          current !== null &&
          record.previous !== null &&
          current.equals(record.previous)
        ) {
          continue;
        }
        if (record.previous === null) rmSync(record.path, { force: true });
        else writeFileSync(record.path, record.previous);
      } catch (error) {
        failures.push(`${record.label} ${record.path}: ${error.message}`);
      }
    }
    return {
      error: `${cause}${failures.length > 0 ? `; restore failed for ${failures.join('; ')}` : ''}`,
    };
  };
  for (const record of records) {
    const pathError = writeRecordError(record);
    if (pathError) return rollback(pathError);
    record.touched = true;
    try {
      if (record.next === null) rmSync(record.path, { force: true });
      else writeFileSync(record.path, record.next);
    } catch (error) {
      return rollback(
        `could not write the ${record.label} to ${record.path}: ${error.message}`,
      );
    }
  }
  return {};
}

// 【補足】--trust-pr-head（ローカルでのメンテナー自身による信頼宣言）の承認を作る。
// 公開コメントは不要だが、gh で認証中のユーザー（= 実行しているメンテナー）が admin/maintain/write
// 権限を持つことは必ず確認する。承認の根拠（basis）を次の 3 つに分類して記録する:
//   - 'own-pr': 自分の PR
//   - 'same-repository': 同じリポジトリのブランチからの PR（isCrossRepository === false）
//   - 'external-fork': 他人のフォークからの PR
// どれにも分類できない（スナップショットの情報が欠けている）場合はエラー。
// mode は host 実行なら 'waived'（隔離の免除）、vm 実行なら 'vm'。
function localTrustApproval(options, snapshot, owner, name) {
  const current = ghJson(['api', 'user'], 'current-user lookup');
  if (current.error) return current;
  const login = current.value?.login;
  if (typeof login !== 'string' || !login) {
    return { error: 'current-user lookup returned no login' };
  }
  const allowed = maintainerPermission(owner, name, login);
  if (allowed.error) return allowed;
  const authorLogin =
    typeof snapshot.author?.login === 'string' &&
    snapshot.author.login.trim() !== ''
      ? snapshot.author.login
      : null;
  const own = authorLogin !== null && authorLogin === login;
  const sameRepository = snapshot.isCrossRepository === false;
  const externalFork =
    snapshot.isCrossRepository === true &&
    authorLogin !== null &&
    authorLogin !== login;
  if (!own && !sameRepository && !externalFork) {
    if (snapshot.isCrossRepository !== true) {
      return {
        error:
          'PR snapshot did not report boolean isCrossRepository; cannot classify local-trust basis',
      };
    }
    return {
      error:
        'PR snapshot has no identified author login; cannot classify external-fork local-trust basis',
    };
  }
  const basis = own
    ? 'own-pr'
    : sameRepository
      ? 'same-repository'
      : 'external-fork';
  return {
    approval: {
      mode: options.execution === 'host' ? 'waived' : 'vm',
      source: 'local-trust',
      by: login,
      basis,
      permission: allowed.permission,
      head: snapshot.headRefOid,
      round: options.round,
      reason: options.reason,
      ...(options.execution === 'vm'
        ? { attestation: options.attestation }
        : {}),
    },
  };
}

// 【補足】vm/host 実行の承認を解決する入口。--trust-pr-head ならローカル承認、そうでなければコメント承認を作り、
// 最後に scripts/verify-pr-check.mjs の checkBoundary() で、後段の公開チェックと同じ基準で妥当性を検証する
// （prepare が通したのに公開時に弾かれる、というズレを防ぐ）。
function resolveExecutionApproval(options, snapshot, owner, name, cloneRoot) {
  const result = options.trustPrHead
    ? localTrustApproval(options, snapshot, owner, name)
    : commentApproval(options, snapshot, owner, name, cloneRoot);
  if (result.error) return result;
  const { errors } = checkBoundary(JSON.stringify(result.approval), null, {
    coordinates: { owner, repo: name, number: snapshot.number },
  });
  if (errors.length > 0) return { error: errors.join('; ') };
  return result;
}

// 【補足】CLI のメイン処理（座標解決モード）。戻り値は終了コード。大まかな流れ:
//   1. 引数解析。--help / --require-isolation ならそちらへ分岐
//   2. git 作業ツリーの安全確認（core.worktree のすり替え、promisor クローン、フィルター設定）
//   3. `gh pr view` で PR スナップショットを取得・検証し、ベース/ヘッド OID がクローンにあるか確認
//   4. 作業ツリーが PR ヘッドのクリーンなチェックアウトか確認（exactCheckoutError）
//   5. vm/host 実行なら承認を解決
//   6. tmp/ のシンボリックリンク確認後、tmp/verify-context/ とアーティファクトディレクトリを作成
//   7. 変更ファイルと作者権限から信頼度を分類（classifyPrTrust）
//   8. レビュー状態を取得（ネットワーク処理はここまで）
//   9. 監視状態のロック下で、承認登録とツリーを再確認してから context.json 等を書き込む
function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    process.stderr.write(`verify-pr prepare: ${options.error}\n\n${HELP}`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.requireIsolation) return requireBoundary(options.artifactDir);

  const { owner, name } = parseRepo(options.repo);
  const slug = `${owner}/${name}`;

  // Check inside-worktree + core.worktree BEFORE resolving --show-toplevel so
  // a hostile core.worktree pointing to a clean nested decoy repository cannot
  // redirect `root` away from the actual PR clone before inspection.
  // --show-toplevel で root を解決する「前に」、作業ツリー内にいるかと core.worktree を確認する。
  // こうしないと、クリーンな入れ子の囮（おとり）リポジトリを指す悪意ある core.worktree によって、
  // 検査前に `root` が本物の PR クローンから逸らされてしまう。
  // 【補足】この段階ではまだ root が分からないので cwd 基準（引数 null）で確認し、
  // root 確定後に同じ確認を root 基準でもう一度行っている。
  const probeGitDir = run('git', [...GIT_HARDENING, 'rev-parse', '--git-dir']);
  if (probeGitDir.status !== 0) {
    return fail(3, 'not inside a git worktree — run this from the clone');
  }
  try {
    if (hasCustomWorktreeConfig(null)) {
      return fail(
        3,
        'git config sets core.worktree, which redirects the working tree root — re-clone or clear core.worktree, then re-run prepare',
      );
    }
    const prePromisorError = promisorLazyFetchHardeningError(null);
    if (prePromisorError) return fail(3, prePromisorError);
  } catch (error) {
    return fail(3, error.message);
  }
  let toplevel;
  try {
    toplevel = runGit(['rev-parse', '--show-toplevel']);
  } catch (error) {
    return fail(3, error.message);
  }
  const root = singleLineOutput(toplevel);
  if (!root) {
    return fail(3, 'not inside a git worktree — run this from the clone');
  }
  try {
    if (!isSameOrWithin(realPath(root), realPath(process.cwd()))) {
      return fail(
        3,
        `git working tree root ${root} does not contain the current directory — re-clone or clear core.worktree, then re-run prepare`,
      );
    }
  } catch (error) {
    return fail(
      3,
      `could not validate git working tree root ${root}: ${error.message}`,
    );
  }
  let rootFilterOverrides;
  try {
    if (hasCustomWorktreeConfig(root)) {
      return fail(
        3,
        'git config sets core.worktree, which redirects the working tree root — re-clone or clear core.worktree, then re-run prepare',
      );
    }
    const rootPromisorError = promisorLazyFetchHardeningError(root);
    if (rootPromisorError) return fail(3, rootPromisorError);
    rootFilterOverrides = localFilterOverrides(root);
  } catch (error) {
    return fail(3, error.message);
  }
  // 【補足】以降の git 呼び出しは、root 基準で計算済みのフィルター無効化＋GIT_HARDENING を必ず付ける。
  const runGitRoot = (args) =>
    run('git', [...rootFilterOverrides, ...GIT_HARDENING, '-C', root, ...args]);

  const view = run('gh', [
    'pr',
    'view',
    String(options.pr),
    '--repo',
    slug,
    '--json',
    FIELDS,
  ]);
  if (view.status !== 0) {
    const detail =
      (view.stderr || '').trim() ||
      view.error?.message ||
      `exit ${view.status}`;
    return fail(3, `gh pr view failed: ${detail}`);
  }
  let snapshot;
  try {
    snapshot = JSON.parse(view.stdout);
  } catch {
    return fail(3, 'gh pr view returned output that is not JSON');
  }
  const context = validateContext(snapshot);
  if (!context) {
    return fail(
      3,
      'gh returned a snapshot without a numeric PR and two 40-character OIDs',
    );
  }

  // 【補足】ベースとヘッドのコミットがこのクローンに存在するか `git cat-file -e` で確認する。
  // なければ取得用の `git fetch` コマンドを案内して終了する（自動では fetch しない）。
  const probes = [
    ['base', context.base, context.baseRefName || context.base],
    ['head', context.head, `pull/${context.pr}/head`],
  ];
  for (const [label, oid, ref] of probes) {
    if (runGitRoot(['cat-file', '-e', `${oid}^{commit}`]).status !== 0) {
      return fail(
        3,
        `${label} ${oid} is not in this clone — run: git fetch https://github.com/${slug}.git ${ref}`,
      );
    }
  }

  // The round runs the head side of its A/B in this tree, so a HEAD other
  // than the PR head or an uncommitted change would measure code the report
  // does not name. Checked before the artifact directory exists, so a refusal
  // leaves nothing behind. The same hardened check runs again after the last
  // network response, immediately before authority writes.
  // ラウンドは A/B のヘッド側をこのツリーで実行するので、PR ヘッド以外の HEAD や未コミットの変更が
  // あると、レポートに書かれていないコードを測ることになる。アーティファクトディレクトリを作る前に
  // 確認するので、拒否された場合は何も残らない。同じ強化済みの確認を、最後のネットワーク応答の後、
  // 権威あるファイルを書き込む直前にもう一度実行する。
  let initialTreeError;
  try {
    initialTreeError = exactCheckoutError(root, context);
  } catch (error) {
    return fail(3, error.message);
  }
  if (initialTreeError) return fail(3, initialTreeError);

  let executionApproval = null;
  if (options.execution === 'vm' || options.execution === 'host') {
    const approved = resolveExecutionApproval(
      options,
      snapshot,
      owner,
      name,
      root,
    );
    if (approved.error) {
      return fail(3, `execution approval: ${approved.error}`);
    }
    executionApproval = approved.approval;
  }

  const contextDir = join(root, 'tmp', 'verify-context');
  const contextPath = join(contextDir, `pr${context.pr}.json`);
  const artifacts = join(root, 'tmp', artifactDirName(context.pr));
  let artifactCanonical = null;
  // The tmp/ container is PR-controlled: a PR-committed symlink there would
  // redirect every mkdir/write below before any leaf guard runs (R5-1). Refuse
  // it before anything is created. A fresh clone has no tmp/ — that is fine.
  // tmp/ ディレクトリは PR の支配下にある: PR がそこにシンボリックリンクをコミットしていると、
  // 個々のファイルの防御が働く前に、以下のすべての mkdir/書き込みが別の場所へ向けられてしまう（R5-1）。
  // 何かを作る前に拒否する。新しいクローンには tmp/ がないが、それは問題ない。
  const tmpDir = join(root, 'tmp');
  try {
    if (lstatSync(tmpDir).isSymbolicLink()) {
      return fail(
        3,
        `refusing to write the host snapshot through a symlink: ${tmpDir}`,
      );
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      return fail(3, `could not inspect ${tmpDir}: ${error.message}`);
    }
  }
  try {
    mkdirSync(contextDir, { recursive: true });
    // Recursive, so a retry within the same second lands in the directory this
    // script just made instead of failing on it.
    // recursive 指定なので、同じ秒内の再実行ではこのスクリプトが直前に作ったディレクトリをそのまま
    // 使い、失敗しない（ディレクトリ名は秒単位のタイムスタンプのため）。
    mkdirSync(artifacts, { recursive: true });
  } catch (error) {
    return fail(3, `could not create the artifact directory: ${error.message}`);
  }
  // 【補足】作成したアーティファクトディレクトリが、実ディレクトリかつ「tmp/ の実パス直下」に
  // あることを確認する（途中のリンクで別の場所へ逸らされていないことの確認）。
  try {
    artifactCanonical = realPath(artifacts);
    if (
      !lstatSync(artifacts).isDirectory() ||
      lstatSync(artifacts).isSymbolicLink() ||
      normalizeFsPath(artifactCanonical) !==
        normalizeFsPath(join(realPath(tmpDir), basename(artifacts)))
    ) {
      return fail(
        3,
        `refusing to write through a non-directory or redirected artifact directory: ${artifacts}`,
      );
    }
  } catch (error) {
    return fail(
      3,
      `could not validate the artifact directory: ${error.message}`,
    );
  }
  try {
    mkdirSync(join(artifacts, 'evidence'), { recursive: true });
  } catch (error) {
    return fail(3, `could not create the artifact directory: ${error.message}`);
  }
  // Classify PR trust and mandatory hardware-isolation escalations host-side
  // before writing the digest-bound snapshot (§4.1–§4.4). Failure to read
  // permission or changed files fails closed to hardware-isolated.
  // Use `--raw --no-renames -z` (NUL-delimited, never C-quoted) so non-ASCII
  // filenames cannot bypass prefix rules via core.quotePath=true AND git file
  // modes (100755 executables, 120000 symlinks, 160000 submodules) are captured
  // in the same command. Extensionless 100644 files are also magic-sniffed
  // (4 bytes, O_NOFOLLOW) for shebang/ELF/Mach-O/PE headers.
  // 内容のハッシュ（digest）に紐付くスナップショットを書く前に、ホスト側で PR の信頼度と、必須の
  // ハードウェア隔離エスカレーションを分類する（§4.1〜§4.4）。権限や変更ファイルの読み取りに
  // 失敗した場合は、フェイルクローズで hardware-isolated に倒す。
  // `--raw --no-renames -z`（NUL 区切りで C 言語風のクォートをしない）を使うので、core.quotePath=true に
  // よって非 ASCII のファイル名がプレフィックス規則をすり抜けることがなく、さらに git のファイルモード
  // （100755 実行可能、120000 シンボリックリンク、160000 サブモジュール）も同じコマンドで取得できる。
  // 拡張子のない 100644 ファイルについても、シバン/ELF/Mach-O/PE ヘッダーがないか
  // マジックバイトを調べる（4 バイト、O_NOFOLLOW）。
  // 【補足】diff に失敗した場合 changedPaths は null のままで、classifyPrTrust が
  // 'changed-files-unavailable' として hardware-isolated に倒す。
  const diffRes = runGitRoot([
    'diff',
    '--raw',
    '--no-renames',
    '--ignore-submodules=none',
    '-z',
    `${context.base}..${context.head}`,
  ]);
  let changedPaths = null;
  let executablePaths = [];
  let specialModePaths = [];
  if (diffRes.status === 0) {
    const parsedDiff = parseRawDiffEntries(diffRes.stdout);
    changedPaths = parsedDiff.changedPaths;
    executablePaths = [...parsedDiff.executablePaths];
    specialModePaths = [...parsedDiff.specialModePaths];
    for (const rel of parsedDiff.extensionlessLivePaths) {
      if (hasExecutableMagic(join(root, rel))) {
        executablePaths.push(rel);
      }
    }
  }
  const authorPerm = fetchAuthorPermission(owner, name, snapshot.author?.login);
  const trust = classifyPrTrust({
    permission: authorPerm.permission,
    isLocalOwner: options.localOwner,
    isFork: snapshot.isCrossRepository === true ? true : null,
    changedPaths,
    executablePaths,
    specialModePaths,
    forceHardware: process.env[FORCE_HARDWARE_ENV] === '1',
    sponsored: options.sponsored,
  });
  const trustClassification = {
    ...trust,
    headRefOid: context.head,
    permission: authorPerm.permission,
    ...(authorPerm.error ? { permissionError: authorPerm.error } : {}),
  };

  // The host-held snapshot carries the slug too: the checker compares a
  // waiver's approval permalink against these coordinates, and gh's field
  // selector has no repo member, so it is added where the snapshot is
  // written, not to FIELDS.
  // ホストが保持するスナップショットにはリポジトリ名（slug）も含める: チェッカーは免除（waiver）の
  // 承認パーマリンクをこの座標と照合するが、gh のフィールド指定にはリポジトリを表すメンバーがないので、
  // FIELDS ではなくスナップショットを書き込むこの場所で追加する。
  // 【補足】contextBytes が context.json（$QWEN_VERIFY_CONTEXT）の内容になる。
  // JSON.stringify(値, null, 2) は 2 スペースでインデントした整形 JSON を作る。
  const contextBytes = `${JSON.stringify(
    {
      ...snapshot,
      repo: slug,
      trustClassification,
      ...(executionApproval ? { executionApproval } : {}),
    },
    null,
    2,
  )}\n`;

  // Network access never happens under the registration lock. The write
  // stage below rechecks the registration after these calls complete.
  // 登録用のロックを持ったままネットワークアクセスはしない。下の書き込み段階で、これらの呼び出しが
  // 終わった後に登録を再確認する。
  // 【補足】ロック中に遅い通信をすると、同じ監視状態を使う他のプロセスを長時間待たせてしまうため。
  const reviewPath = join(contextDir, `pr${context.pr}-review-threads.json`);
  const review = fetchReviewState(owner, name, context.pr);

  // 【補足】writeRound は実際の書き込み段階（関数として定義し、後で必要ならロック下で呼ぶ【推測】）。
  // 手順: (1) コメント承認なら登録が変わっていないか再確認、(2) ツリーを最終確認、
  // (3) 書き込み先パスがリンクでないか確認、(4) context.json やレビュー状態ファイルを書き込む。
  const writeRound = () => {
    if (executionApproval?.source === 'comment') {
      const current = registeredRoundApproval(
        options,
        snapshot,
        owner,
        name,
        root,
      );
      if (
        current.error ||
        current.registrationNonce !== executionApproval.registrationNonce
      ) {
        return fail(
          3,
          `execution approval: ${current.error ?? 'the in-flight registration changed while approval was being resolved; obtain a fresh marked approval for the current registration'}`,
        );
      }
    }

    // The review-state GraphQL response was the final network activity. A
    // checkout changed while that response was in flight must not supply an
    // execution approval or a host snapshot under the earlier clean-tree OK.
    // レビュー状態の GraphQL 応答が最後のネットワーク処理だった。その応答を待っている間に
    // チェックアウトが変わっていた場合、以前の「クリーン」判定のまま実行承認やホストスナップショットを
    // 書き出してはならない。
    // 【補足】TOCTOU（確認と使用の間のすり替え）対策としての再検査。
    const finalTreeError = exactCheckoutError(root, context);
    if (finalTreeError) return fail(3, finalTreeError);

    // The snapshot dir/file live in the PR-controlled tree: a symlink at
    // either path redirects the host-side write, and a hard link at the
    // snapshot path would truncate a file the round does not own.
    // スナップショットのディレクトリとファイルは PR が支配するツリーの中にある: どちらかのパスが
    // シンボリックリンクならホスト側の書き込みが別の場所へ向けられ、スナップショットのパスが
    // ハードリンクなら、このラウンドが所有しないファイルを切り詰めて（上書きして）しまう。
    for (const p of [contextDir, contextPath]) {
      let st;
      try {
        st = lstatSync(p);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          return fail(
            3,
            `could not inspect the snapshot path ${p}: ${error.message}`,
          );
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        return fail(
          3,
          `refusing to write the host snapshot through a symlink: ${p}`,
        );
      }
      if (p === contextPath && (!st.isFile() || st.nlink !== 1)) {
        return fail(
          3,
          `refusing to write the host snapshot through a non-single-link file: ${p}`,
        );
      }
    }
    // Structural fix (R5-1): the authoritative snapshot also goes to a host
    // destination outside the clone (--context-out). Validate its real parent
    // before preserving any bytes; a failed prepare must leave the prior
    // authority files untouched or restore them exactly.
    // 構造的な修正（R5-1）: 権威あるスナップショットは、クローンの外にあるホスト側の書き込み先
    // （--context-out）にも書く。何かのバイトを退避する前に、その実際の親ディレクトリを検証する。
    // prepare が失敗した場合は、以前の権威ファイルに手を付けないか、正確に元へ戻さなければならない。
    // 【補足】確認内容: (1) 出力先が PR クローンの中でないか（既存の祖先ディレクトリと作成後の親の
    // 両方を実パスで確認）、(2) コメント承認時は、監視状態ファイルやそのロックファイルを上書きしないか
    // （パス比較と dev/ino による同一ファイル判定の両方）。
    let reportedContextPath = contextPath;
    let outPath = null;
    let outParentCanonical = null;
    if (options.contextOut) {
      outPath = resolve(options.contextOut);
      const realRoot = realPath(root);
      if (isSameOrWithin(realRoot, outPath)) {
        return fail(
          3,
          `refusing to write the host snapshot inside the PR clone: ${outPath}`,
        );
      }
      try {
        const parent = dirname(outPath);
        let existingParent = parent;
        while (!existsSync(existingParent)) {
          const next = dirname(existingParent);
          if (next === existingParent) break;
          existingParent = next;
        }
        const realExisting = realPath(existingParent);
        if (isSameOrWithin(realRoot, realExisting)) {
          return fail(
            3,
            `refusing to write the host snapshot inside the PR clone: ${outPath}`,
          );
        }
        mkdirSync(parent, { recursive: true });
        const realParent = realPath(parent);
        if (isSameOrWithin(realRoot, realParent)) {
          return fail(
            3,
            `refusing to write the host snapshot inside the PR clone: ${outPath}`,
          );
        }
        outParentCanonical = realParent;
        if (executionApproval?.source === 'comment') {
          const statePath = watchStatePath(options.stateRoot, context.pr);
          const protectedPaths = [statePath, `${statePath}.lock`];
          const canonicalOut = normalizeFsPath(
            join(realParent, basename(outPath)),
          );
          for (const protectedPath of protectedPaths) {
            const canonicalProtected = normalizeFsPath(
              join(realPath(dirname(protectedPath)), basename(protectedPath)),
            );
            let sameFile = false;
            try {
              const outputStat = statSync(outPath);
              const protectedStat = statSync(protectedPath);
              sameFile =
                outputStat.dev === protectedStat.dev &&
                outputStat.ino === protectedStat.ino;
            } catch (error) {
              if (error.code !== 'ENOENT') throw error;
            }
            if (canonicalOut === canonicalProtected || sameFile) {
              return fail(
                3,
                `--context-out must not overwrite the live watch state or its lock: ${outPath}`,
              );
            }
          }
        }
      } catch (error) {
        return fail(
          3,
          `could not write the host snapshot to ${outPath}: ${error.message}`,
        );
      }
      reportedContextPath = outPath;
    }
    // 【補足】書き込むファイル一覧（planned）:
    //   - (--context-out 指定時) ホスト側のスナップショット … 先頭に追加
    //   - tmp/verify-context/pr<n>.json … ホストスナップショット（contextBytes）
    //   - <artifacts>/context.json … repo/pr/base/head だけの最小限の情報
    //   - <artifacts>/boundary.json … 実行承認（container 実行なら削除）
    //   - tmp/verify-context/pr<n>-review-threads.json … レビュー状態（取得失敗なら削除）
    // これらを captureWriteRecord で記録してから commitWriteRecords で一括書き込みする。
    const artifactContextPath = join(artifacts, 'context.json');
    const boundaryPath = join(artifacts, 'boundary.json');
    let contextDirCanonical;
    try {
      const tmpStat = lstatSync(tmpDir);
      if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) {
        return fail(
          3,
          `refusing to write through a redirected tmp container: ${tmpDir}`,
        );
      }
      contextDirCanonical = join(realPath(root), 'tmp', 'verify-context');
      if (
        normalizeFsPath(realPath(contextDir)) !==
        normalizeFsPath(contextDirCanonical)
      ) {
        return fail(
          3,
          `refusing to write through a redirected context directory: ${contextDir}`,
        );
      }
    } catch (error) {
      return fail(
        3,
        `could not validate the context directory ${contextDir}: ${error.message}`,
      );
    }
    try {
      const st = lstatSync(boundaryPath);
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        return fail(
          3,
          `refusing to write the execution approval through a non-single-link file: ${boundaryPath}`,
        );
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return fail(
          3,
          `could not inspect the execution approval path ${boundaryPath}: ${error.message}`,
        );
      }
    }
    const planned = [
      {
        path: contextPath,
        label: 'host snapshot',
        expectedParent: contextDirCanonical,
        next: contextBytes,
      },
      {
        path: artifactContextPath,
        label: 'artifact context',
        expectedParent: artifactCanonical,
        next: `${JSON.stringify({
          repo: slug,
          pr: context.pr,
          baseRefOid: context.base,
          headRefOid: context.head,
        })}\n`,
      },
      // A same-directory container retry must not retain an earlier host/VM
      // approval. Deleting it stays in this rollback group on later failure.
      // 同じディレクトリでコンテナ実行として再試行した場合、以前の host/VM 承認を残してはならない。
      // その削除も、後で失敗したときにはこのロールバックグループの一員として元に戻される。
      {
        path: boundaryPath,
        label: 'execution approval',
        expectedParent: artifactCanonical,
        next: executionApproval
          ? `${JSON.stringify(executionApproval, null, 2)}\n`
          : null,
      },
      // Best-effort, like the lane: a missing review file means "unknown", so
      // an earlier prepare's copy must not outlive a failed fetch. Its
      // replacement or removal participates in the same rollback group as the
      // authority files.
      // CI レーンと同じくベストエフォート: レビューファイルがないことは「不明」を意味するので、
      // 取得に失敗したのに以前の prepare が書いたコピーが残っていてはならない。その置き換えまたは
      // 削除も、権威ファイルと同じロールバックグループに含める。
      {
        path: reviewPath,
        label: 'review snapshot',
        expectedParent: contextDirCanonical,
        next: review.state
          ? `${JSON.stringify(review.state, null, 2)}\n`
          : null,
      },
    ];
    if (outPath) {
      planned.unshift({
        path: outPath,
        label: 'host snapshot',
        expectedParent: outParentCanonical,
        next: contextBytes,
      });
    }
    const records = [];
    for (const item of planned) {
      const { record, error } = captureWriteRecord(
        item.path,
        item.label,
        item.next,
        item.expectedParent,
      );
      if (error) return fail(3, error);
      records.push(record);
    }
    const { error } = commitWriteRecords(records);
    if (error) return fail(3, error);
    // The digest binds the snapshot's content for the checker
    // (--context-sha256): it is computed only after every write succeeded.
    // このハッシュ値（digest）はチェッカーのためにスナップショットの内容を固定する
    // （--context-sha256）。すべての書き込みが成功した後にだけ計算する。
    // 【補足】後段（verify-pr-check.mjs や verify-pr-vm-local.mjs）はこのハッシュでスナップショットが
    // 改ざんされていないことを確認する。
    const contextSha256 = createHash('sha256')
      .update(contextBytes, 'utf8')
      .digest('hex');
    return { contextSha256, reportedContextPath };
  };

  // 【補足】コメント承認の場合だけ監視状態のロック（withStateLock）の中で書き込みを行い、
  // 登録の確認と書き込みの間に他のプロセスが登録を変えられないようにする。
  // writeRound の戻り値は 3 種類: 成功時のオブジェクト、失敗時の終了コード（number、fail() の戻り値）、
  // ロック取得失敗時の `{locked: true}`（scripts/verify-pr-watch-state.mjs の withStateLock が返す）。
  let written;
  try {
    written =
      executionApproval?.source === 'comment'
        ? withStateLock(options.stateRoot, context.pr, writeRound)
        : writeRound();
  } catch (error) {
    return fail(3, `could not finish the prepare writes: ${error.message}`);
  }
  if (written.locked) {
    return fail(
      3,
      'execution approval: the watch-state lock is held by another invocation; while that holder may be active, retry shortly. If the holder is confirmed killed, verify the owner token in the .lock file beside the state JSON and manually remove only that stale .lock file — never the state JSON itself; do not treat the previous approval as current',
    );
  }
  if (typeof written === 'number') return written;
  const { contextSha256, reportedContextPath } = written;

  const isolation = detectIsolation();
  // The title comes from an untrusted fork, and a control character would reach
  // the maintainer's terminal from a tool whose job is to protect it.
  // タイトルは信頼できないフォークから来る。制御文字が含まれていると、メンテナーを守るはずの
  // ツールからメンテナーの端末に届いてしまう。
  // 【補足】ここからは結果の表示と、実行モードごとの「次にやること」の案内（文字列は英語のまま）。
  const title = printable(context.title).replace(/\s+/g, ' ').trim();
  report([
    'verify-pr prepare',
    `  repo       ${slug}`,
    `  pr         #${context.pr}${title ? ` ${title}` : ''}`,
    `  base       ${context.base}`,
    `  head       ${context.head}`,
    '  tree       at PR head, clean — reuse this tree; verify or refresh its install/build first',
    `  context    ${reportedContextPath}`,
    `  context-sha256  ${contextSha256}`,
    review.state
      ? `  review     ${reviewPath} (${review.state.threads.filter((thread) => !thread.resolved).length} of ${review.state.threads.length} threads unresolved, ${review.state.changeRequests.length} change requests)`
      : `  review     not written — ${printable(review.error)}; the round lists review findings as not covered`,
    `  artifacts  ${artifacts}`,
    `  execution  ${options.execution}${executionApproval ? ` (${executionApproval.source}, head ${executionApproval.head}, round ${executionApproval.round})` : ''}`,
    `  trust      ${trust.prTrust} -> ${trust.executionClass}${trust.escalationReasons.length > 0 ? ` (${trust.escalationReasons.slice(0, 3).join(', ')}${trust.escalationReasons.length > 3 ? ', …' : ''})` : ''}`,
    `  isolation  ${isolation.isolated ? isolation.signals.join(', ') : 'none detected'}`,
  ]);
  if (isolation.seatbelt) {
    report([
      '  seatbelt   SANDBOX=sandbox-exec (default profile allows host reads —',
      '             not a boundary)',
    ]);
  }
  if (options.execution === 'container') {
    report([
      '',
      `Next: build the round in ${artifacts}. This preflight ran on the host,`,
      'because resolving the coordinates needs `gh` and `gh` is mutually',
      'exclusive with the boundary. Before executing PR code, run inside the',
      "boundary — the container recipe's spelling (step 5), with the clone",
      'mounted at /work:',
      '',
      `  node /trusted-scripts/verify-pr-prepare.mjs --require-isolation --artifact-dir "/work/tmp/${basename(artifacts)}"`,
      '',
      'The path is the in-container one: the gate runs from the read-only',
      "/trusted-scripts mount, never the PR head's own copy of the script,",
      'and the record lands in the mounted artifact directory so it survives',
      'the container. For host or VM execution, keep the current head/round',
      'in-flight registration and re-run prepare BEFORE the battery with',
      '--execution host|vm and its applicable approval arguments; prepare writes',
      'boundary.json. Do not release a registration merely to change modes.',
      'Never hand-write a host/VM declaration after the battery. The container',
      'gate writes boundary-gate.json into the artifact directory; the checker',
      'requires that record alongside the container declaration.',
    ]);
  } else if (options.execution === 'microvm') {
    report([
      '',
      'Next: launch the hardware-isolated microVM round from the trusted checkout',
      'using the host snapshot above (no --require-isolation gate and no waiver):',
      '',
      `  node <trusted-clone>/scripts/verify-pr-vm-local.mjs ${context.pr} --repo ${slug} --pr-clone "${root}" --skip-prepare --context "${reportedContextPath}" --context-sha256 "${contextSha256}" --model <model-id> --upstream-url <url>`,
      '',
      'The host launcher writes execution-record.json and boundary.json',
      '(mode:"microvm") only after VM teardown and runs verify-pr-check.mjs.',
    ]);
  } else if (options.execution === 'vm') {
    report([
      '',
      `Next: run the round for this exact head in the attested VM. The`,
      `${executionApproval.source} approval is recorded for round ${executionApproval.round}.`,
      'A VM runs NO --require-isolation gate and has no boundary-gate.json;',
      'its validated executionApproval is already in boundary.json.',
    ]);
  } else {
    report([
      '',
      `Next: run the host round only for this exact head and round ${executionApproval.round}.`,
      `The explicit ${executionApproval.source} decision was validated before artifacts`,
      'were created. Keep that approval only for this round, and disclose the',
      'host waiver in the report; this preflight is not an execution sandbox.',
    ]);
  }
  return 0;
}

/**
 * The in-boundary check, and the only place its answer means anything: the
 * coordinate path necessarily runs on the host, so a gate there would fire
 * every round and teach the maintainer to ignore it.
 *
 * On a pass with `artifactDir`, writes `boundary-gate.json` there: the
 * record that the gate actually ran and exited 0, which the checker
 * requires alongside a `mode:"container"` declaration. The declaration is
 * a value a round can mint for itself; this record ties it to a gate run.
 * (The artifact tree is PR-writable, so the record corroborates against an
 * operator who skipped the gate — the incident's shape — not against PR
 * code that forges it; the CI publisher writes its own lane record.)
 *
 * 日本語
 * 境界の内側で行う検査であり、その結果に意味があるのはこの場所だけである: 座標解決の処理は必然的に
 * ホストで動くので、そこにゲートを置くと毎ラウンド発火してしまい、メンテナーが警告を無視する癖が付く。
 *
 * `artifactDir` 付きで合格した場合、そこに `boundary-gate.json` を書く。これは「ゲートが実際に
 * 実行されて終了コード 0 で終わった」記録で、チェッカーは `mode:"container"` 宣言と一緒にこれを要求する。
 * 宣言はラウンドが自分で作れる値にすぎないが、この記録が宣言をゲートの実行に結び付ける。
 * （アーティファクトツリーは PR から書き込めるので、この記録が裏付けになるのは、ゲートを飛ばした
 * 運用者（実際に起きたインシデントの形）に対してであって、記録を偽造する PR コードに対してではない。
 * CI の公開処理は自分のレーン用の記録を別に書く。）
 *
 * 【補足】戻り値は終了コード（0: 合格、3: ファイル操作などの失敗、4: 境界なし）。
 * options.env / options.exists / options.home はテスト用の差し替え口。
 */
export function requireBoundary(artifactDir = null, options = {}) {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  // Resolve home lazily and defensively: os.homedir() throws SystemError when
  // the UID has no passwd entry and HOME is unset (the arbitrary-UID container
  // shape --user <uid>:<gid> invites), and returns '' when HOME is set but
  // empty. Evaluating it in a default parameter let the throw escape as exit 1
  // before invalidateRecord could run, leaving a stale pass record behind;
  // both shapes must reach the gate's exit-3 refusal below (R5-1).
  // ホームディレクトリは遅延的かつ防御的に解決する: os.homedir() は、UID に passwd エントリーがなく
  // HOME も未設定のとき SystemError を投げ（`--user <uid>:<gid>` で任意 UID を指定したコンテナで
  // 起こりやすい形）、HOME が設定されていても空なら '' を返す。既定引数の中で評価していたときは、
  // その例外が invalidateRecord の実行前に終了コード 1 として漏れ出し、古い合格記録が残ってしまった。
  // どちらの形も、下にあるゲートの終了コード 3 による拒否に到達しなければならない（R5-1）。
  let home = options.home;
  if (home === undefined) {
    try {
      home = homedir();
    } catch {
      home = null;
    }
  }
  const recordPath = artifactDir
    ? join(artifactDir, 'boundary-gate.json')
    : null;
  // A failed re-run must not leave an earlier pass's record behind: the
  // checker would still accept the container declaration against evidence
  // that predates the refusal. Every non-pass exit invalidates the record.
  // 失敗した再実行が、以前の合格時の記録を残してはならない: 残っていると、チェッカーは拒否より前の
  // 証拠に基づいてコンテナ宣言を受け入れてしまう。合格以外のすべての終了で記録を無効化する。
  // 【注意: 実装との差異】実際には「境界外（isolated=false）」と「観測マーカーなし」で終了コード 4 を
  // 返す 2 つの経路は記録を消さない（下の R10-30 のコメントで説明されている意図的な例外）。
  // 記録を消すのは、認証情報の矛盾・nonce/記録の書き込み失敗のときだけ。
  const invalidateRecord = () => {
    if (!recordPath) return;
    try {
      rmSync(recordPath, { force: true });
    } catch {
      // Best-effort; the refusal exit is the contract.
      // ベストエフォート。守るべき約束は「拒否の終了コードを返すこと」の方である。
    }
  };
  const isolation = detectIsolation(env, exists);
  const credentials = detectCredentialSignals(env, exists, home);
  const attested = env[CREDENTIAL_FREE_ATTESTATION] === '1';

  // A refusal from OUTSIDE any boundary does not contradict a record minted
  // INSIDE one: a host-side sanity re-run must not destroy the in-container
  // gate record (R10-30). Only a refusal that contradicts the record — an
  // attested boundary leaking credentials, or a failed record write —
  // invalidates it (below).
  // どの境界の「外」から出た拒否も、境界の「内」で作られた記録とは矛盾しない: ホスト側で念のため
  // 再実行しただけで、コンテナ内のゲート記録を消してはならない（R10-30）。記録を無効化するのは、
  // 記録と矛盾する拒否（認証情報が漏れている宣言済み境界、または記録の書き込み失敗）だけである（下記）。
  if (!isolation.isolated) {
    const detail = isolation.seatbelt
      ? 'SANDBOX=sandbox-exec is the built-in macOS sandbox, whose default profile still reads host files'
      : 'no container marker was found';
    process.stderr.write(
      `verify-pr boundary: ${detail} — do not execute PR code in this process\n`,
    );
    return 4;
  }

  // A self-chosen `container=<name>` string — or an inherited `SANDBOX=`
  // string — is a declaration, not an observed boundary: on a bare host it
  // would mint a container claim with no isolation, and the checker refuses
  // every non-ci-lane record whose observed list is empty, so such a pass
  // could never be published anyway (R11-1). The gate needs an OBSERVED
  // filesystem marker; a launcher container always carries one. Host/VM
  // execution instead needs prepare's approved declaration before the battery.
  // 自分で選んだ `container=<name>` 文字列（または引き継がれた `SANDBOX=` 文字列）は宣言であって、
  // 観測された境界ではない: 素のホストでこれを認めると、隔離のないコンテナ主張ができてしまう。
  // しかもチェッカーは observed 一覧が空の ci-lane 以外の記録をすべて拒否するので、そうした合格は
  // どのみち公開できない（R11-1）。ゲートには「観測された」ファイルシステムマーカーが必要で、
  // ランチャーが起動したコンテナには必ずある。host/VM 実行の場合は代わりに、テスト一式（battery）の
  // 前に prepare による承認済みの宣言が必要になる。
  if (isolation.observed.length === 0) {
    process.stderr.write(
      `verify-pr boundary: only a declared marker (${isolation.signals.join(', ')}) — a self-chosen container= or SANDBOX= string is not an observed boundary; run inside a real container. For host/VM execution keep the delivered head/round registration, choose --execution host|vm explicitly, and rerun prepare with its approved approval arguments BEFORE the battery; never hand-write the declaration\n`,
    );
    return 4;
  }

  // 【補足】ここまで来たら観測マーカーのあるコンテナ内。さらに「認証情報なし」の宣言
  // （QWEN_VERIFY_CREDENTIAL_FREE=1）があり、かつ既知の認証情報シグナルが 1 つも見えないことを要求する。
  const refusals = [];
  if (!attested) {
    refusals.push(
      `${CREDENTIAL_FREE_ATTESTATION}=1 is not set: a marker says a container exists, not that it carries no host credentials`,
    );
  }
  if (credentials.length > 0) {
    refusals.push(
      `credential signals contradict a credential-free boundary: ${credentials.join(', ')}`,
    );
  }
  if (refusals.length > 0) {
    process.stderr.write(
      `verify-pr boundary: ${isolation.signals.join(', ')} but ${refusals.join('; ')} — do not execute PR code here\n`,
    );
    invalidateRecord();
    return 4;
  }
  if (artifactDir) {
    // A per-round nonce ties the declaration to execution inside THIS
    // container (R16-1). The plaintext is written to a container-local path
    // (the process home, NOT the shared artifact mount) so the round must
    // read it from inside the container and echo it into its raw harness
    // logs; the checker refuses mode:"container" unless a log line's sha256
    // matches the record. Only the HASH rides the gate record: a host
    // battery cannot recover the plaintext from the hash, so it cannot copy
    // it out of the PR-writable record into a forged log line. Like the
    // record itself, this corroborates an operator who ran the round in the
    // container — it is not proof against a round that forges both.
    // ラウンドごとの nonce が、宣言を「この」コンテナ内での実行に結び付ける（R16-1）。平文の nonce は
    // コンテナローカルなパス（共有されたアーティファクトのマウントではなく、プロセスのホーム）に書くので、
    // ラウンドはコンテナ内からそれを読み、生のハーネスログに出力しなければならない。チェッカーは、
    // ログのいずれかの行の sha256 が記録と一致しない限り mode:"container" を拒否する。ゲート記録に
    // 載せるのはハッシュだけ: ホスト上で動かしたテスト一式はハッシュから平文を復元できないので、
    // PR が書き込める記録から平文をコピーしてログ行を偽造することもできない。記録そのものと同じく、
    // これはコンテナ内でラウンドを実行した運用者の裏付けであって、両方を偽造するラウンドへの証明ではない。
    // 【補足】流れ: nonce を生成 → ~/.qwen-verify-nonce に平文を書く → boundary-gate.json には
    // nonceSha256 だけを書く → ラウンドがログに nonce を出力 → チェッカーがハッシュを照合。
    const nonce = randomBytes(16).toString('hex');
    const record = {
      gate: 'require-isolation',
      passed: true,
      at: new Date().toISOString(),
      signals: isolation.signals,
      // Observed filesystem markers, kept apart from the declared strings:
      // the checker requires one to back a container claim.
      // 観測されたファイルシステムマーカー。宣言された文字列（signals）とは分けて保持する:
      // チェッカーはコンテナの主張を裏付けるためにこれを 1 つ以上要求する。
      observed: isolation.observed,
      credentialFree: true,
      nonceSha256: createHash('sha256').update(nonce).digest('hex'),
    };
    // An unresolvable $HOME (no passwd entry for this UID with HOME unset, or
    // HOME set but empty) cannot host the container-local plaintext:
    // join('', …) would write it into the PR-writable CWD instead, and a
    // homedir() throw would escape as exit 1. Refuse with exit 3 and
    // invalidate any stale record before the pass line (R5-1).
    // 解決できない $HOME（この UID に passwd エントリーがなく HOME も未設定、または HOME が空）には、
    // コンテナローカルな平文を置けない: join('', …) だと代わりに PR が書き込めるカレントディレクトリに
    // 書いてしまい、homedir() の例外は終了コード 1 として漏れ出す。終了コード 3 で拒否し、
    // 合格メッセージを出す前に古い記録を無効化する（R5-1）。
    if (typeof home !== 'string' || home === '') {
      invalidateRecord();
      return fail(
        3,
        'could not resolve a container-local $HOME (no passwd entry for this UID and HOME unset or empty): the nonce plaintext cannot be written outside the PR-writable mount, so the round cannot declare mode:"container"',
      );
    }
    // The plaintext must exist somewhere the battery can read it, or the
    // record's hash binds a nonce nobody can echo and the round is silently
    // uncertifiable after the whole battery ran (R1-4). Fail the gate now,
    // before the pass line, naming $HOME. This refusal is reached only inside
    // the boundary (a host re-run exits 4 above), so invalidating the record
    // here does not contradict a record minted inside one.
    // 平文は、テスト一式が読める場所に必ず存在しなければならない。そうでないと、記録のハッシュは
    // 誰も出力できない nonce に結び付き、テスト一式を全部実行した後でラウンドが黙って認証不能になる
    // （R1-4）。$HOME を名指しして、合格メッセージの前の今の時点でゲートを失敗させる。この拒否に
    // 到達するのは境界の内側だけ（ホストでの再実行は上で終了コード 4 になる）なので、ここで記録を
    // 無効化しても、境界内で作られた記録と矛盾することはない。
    const noncePath = join(home, '.qwen-verify-nonce');
    try {
      writeFileSync(noncePath, `${nonce}\n`);
    } catch (error) {
      invalidateRecord();
      return fail(
        3,
        `could not write the container-local nonce to ${noncePath} ($HOME unwritable or absent): the round cannot declare mode:"container" without it: ${error.message}`,
      );
    }
    const tmp = `${recordPath}.${process.pid}.tmp`;
    // A filesystem failure here is the documented exit-3 path, not an
    // uncaught throw after the pass line: a driver keyed on exit 4 must
    // not proceed on a pass the record never landed.
    // ここでのファイルシステム障害は、合格メッセージの後に捕まらない例外として出るのではなく、
    // 文書化された終了コード 3 の経路にする: 終了コード 4 だけを見て判断するドライバーが、
    // 記録が書かれていない「合格」のまま先へ進んではならないため。
    // 【補足】一時ファイル（.<pid>.tmp）に書いてから rename することで、記録ファイルが中途半端な
    // 内容になる瞬間をなくしている（rename は同一ファイルシステム内でアトミック）。
    try {
      mkdirSync(artifactDir, { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
      renameSync(tmp, recordPath);
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Best-effort: force only covers ENOENT, and a cleanup failure
        // (ENOTDIR on a non-directory parent) must not mask the original.
        // ベストエフォート: force が無視するのは ENOENT だけで、後片付けの失敗（親がディレクトリで
        // ないときの ENOTDIR など）で元のエラーを覆い隠してはならない。
      }
      invalidateRecord();
      return fail(3, `could not write the gate record: ${error.message}`);
    }
  }
  report([
    `verify-pr boundary: ${isolation.signals.join(', ')}; credential-free per attestation, no known credential signal`,
  ]);
  return 0;
}

// 【補足】直接実行されたときだけ main() を動かす。main は同期関数なので戻り値をそのまま終了コードにする。
if (isEntryPoint(import.meta.url, process.argv[1])) {
  process.exitCode = main(process.argv.slice(2));
}
