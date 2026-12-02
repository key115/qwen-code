/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/review` でレビュー対象コードを実行する前に、PR の「信頼度」（prTrust）と
// 必要な「実行クラス」（executionClass）を分類する。
// - trusted-shared-kernel: 強化コンテナ（ホストとカーネルを共有）で実行してよい
// - hardware-isolated: microVM 等のハードウェア隔離が必須
// 外部（フォーク）PR、信頼度不明、変更ファイル一覧の欠落・不完全、高リスクなパス（依存マニフェスト、CI 設定、
// ビルドスクリプト、実行可能ファイル等）の変更、運用者の強制スイッチのいずれかがあれば hardware-isolated に昇格する（fail-closed）。
// 主な利用元: lib/sandboxed-exec.ts（sandboxVerdict / refuseHostExecutionPhase / describeExecutionBoundary。
// 同ファイルは本モジュールの関数・型を再エクスポートしている）、その再エクスポート経由で
// review/build-test.ts・review/test-delta.ts・review/test-efficacy.ts（trustInputFromPlan で計画ファイルから入力を作る）。
// 分類は `/verify-pr` の段階的 microVM 分類と揃えている。

import { readFileSync } from 'node:fs';
import { isFileSourcedEnvKey } from '../../../config/environment.js';

// 【補足】PR の信頼度。local-owner = ローカル差分（PR なし）、collaborator = 同一リポジトリのメンバー等、
// external = フォークや外部の作者、unknown = 判定できない（安全側に倒して隔離対象になる）。
export type ReviewPrTrust =
  | 'local-owner'
  | 'collaborator'
  | 'external'
  | 'unknown';

export type ReviewExecutionClass =
  | 'trusted-shared-kernel'
  | 'hardware-isolated';

/**
 * How a report describes an execution that had no trust context to classify
 * (e.g. a host `tmux` drive under `off`/`auto`, or a phase that was refused
 * before a plan was consulted). Distinct from `hardware-isolated`, which is a
 * real classification that forbids shared-kernel execution.
 *
 * 日本語
 * 分類に使える信頼度の文脈がなかった実行（例: `off`/`auto` の下でのホスト `tmux` による drive や、
 * 計画を参照する前に拒否されたフェーズ）を、レポートでどう記述するか。`hardware-isolated` とは異なる。
 * あちらは共有カーネルでの実行を禁じる実際の分類である。
 */
export type ReviewBoundaryExecutionClass =
  | ReviewExecutionClass
  | 'unclassified';

// 【補足】実際に使った（または拒否した）実行バックエンド。レポートの executionBoundary.backend に記録される。
export type ReviewSandboxBackend =
  | 'direct'
  | 'container'
  | 'firecracker'
  | 'vfkit'
  | 'provider-vm'
  | 'refused';

// 【補足】実行後の後始末（コンテナや VM の削除）の結果。sandboxed-exec.ts の reapContainer() などが返す。
export type ReviewTeardownStatus =
  | 'clean'
  | 'partial'
  | 'failed'
  | 'not-applicable';

// 【補足】変更ファイル 1 件。mode は git のファイルモード（100755 = 実行可能、120000 = シンボリックリンク、
// 160000 = サブモジュール）、binary はバイナリファイルか。
export interface ReviewChangedFile {
  path: string;
  renameFrom?: string;
  mode?: string;
  binary?: boolean;
}

export interface ReviewTrustInput {
  /** True for local-diff / file-path reviews with no PR target. （PR 対象のないローカル差分・ファイルパス指定のレビューなら true。） */
  isLocal?: boolean;
  /** True when the PR head lives in a fork repository. （PR の head がフォークリポジトリにある場合 true。） */
  isCrossRepository?: boolean;
  /** GitHub author_association value (e.g. OWNER, MEMBER, COLLABORATOR, NONE). （GitHub の author_association の値。作者とリポジトリの関係を表す。） */
  authorAssociation?: string;
  /**
   * Files touched by the diff. For non-local PR reviews, omitting this list
   * fails closed to `hardware-isolated` so mandatory escalations cannot be
   * bypassed by missing metadata.
   *
   * 日本語
   * 差分が触れるファイル。ローカルでない PR レビューでこの一覧が省略された場合は `hardware-isolated` に倒し
   * （fail-closed）、メタデータの欠落で必須の昇格を回避できないようにする。
   */
  changedFiles?: ReviewChangedFile[];
  /**
   * True when `changedFiles` is known to be incomplete (e.g. an incremental
   * delta-narrowed round or a plan whose file list disagrees with `diffStat.files`).
   * Forces fail-closed escalation to `hardware-isolated`.
   *
   * 日本語
   * `changedFiles` が不完全だと分かっている場合 true（例: 差分を絞り込んだインクリメンタルなラウンドや、
   * ファイル一覧が `diffStat.files` と一致しない計画）。`hardware-isolated` への昇格を強制する。
   */
  partialFileList?: boolean;
  /** Explicit override; also read from operator env `QWEN_REVIEW_FORCE_HARDWARE`. （明示的な強制指定。運用者の環境変数 `QWEN_REVIEW_FORCE_HARDWARE` からも読む。） */
  forceHardware?: boolean;
}

// 【補足】classifyReviewTrust() の結果。escalationReasons が 1 件でもあれば hardware-isolated になる。
export interface ReviewTrustClassification {
  prTrust: ReviewPrTrust;
  executionClass: ReviewExecutionClass;
  escalationReasons: string[];
  /**
   * Non-empty when an operator opt-in downgraded an otherwise-escalated
   * external PR to the shared-kernel tier because every changed path is
   * provably non-executable content. Disclosed, never silent.
   *
   * 日本語
   * 本来なら昇格される外部 PR を、変更パスがすべて実行されない内容だと証明できるため、運用者の明示的な許可
   * （opt-in）により共有カーネルの段階に格下げした場合に空でなくなる。黙って行わず、必ず開示する。
   */
  downgradeReasons?: string[];
}

// 【補足】レポートに埋め込む実行境界の記録（sandboxed-exec.ts の describeExecutionBoundary() が作る）。
export interface ReviewExecutionBoundary {
  policy: 'off' | 'auto' | 'required' | 'tiered';
  prTrust: ReviewPrTrust;
  executionClass: ReviewBoundaryExecutionClass;
  backend: ReviewSandboxBackend;
  escalationReasons: string[];
  downgradeReasons?: string[];
  teardownStatus?: ReviewTeardownStatus;
  note?: string;
}

// 【補足】author_association の分類。TRUSTED は isCrossRepository が明示的に false（フォークでないと判明）の
// ときだけ collaborator、EXTERNAL は external。どちらにも当てはまらない値や、フォーク判定が不明な TRUSTED は unknown になる。
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const EXTERNAL_ASSOCIATIONS = new Set([
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'NONE',
  'MANNEQUIN',
]);
const TRUTHY_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);

// 【補足】変更パスがこれらに一致すると hardware-isolated への昇格理由になる規則の一覧:
// - dependency-manifest: package.json・各種ロックファイル・.npmrc・pom.xml・Cargo.toml・go.mod 等
//   （インストール時に任意のスクリプトを実行させ得る）
// - ci-or-agent-config: .github/workflows、.github/actions、.husky、.qwen、.claude、.gitmodules、.gitattributes
// - build-or-sandbox-tooling: scripts/ 配下、Dockerfile、Makefile、各種ビルドツールの設定ファイル、tsconfig 等
// - executable-extension: .sh / .py / .exe など実行可能な拡張子
const ESCALATION_RULES: ReadonlyArray<{
  reason: string;
  matches: (normalizedPath: string) => boolean;
}> = [
  {
    reason: 'dependency-manifest',
    matches: (p) =>
      /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.yarnrc(?:\.ya?ml)?|\.pnpmfile\.mjs|pom\.xml|mvnw(?:\.cmd)?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|requirements[^/]*\.txt|setup\.py|Gemfile(?:\.lock)?|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradlew(?:\.bat)?)$/i.test(
        p,
      ) || /(?:^|\/)(?:patches|\.mvn)\//i.test(p),
  },
  {
    reason: 'ci-or-agent-config',
    matches: (p) =>
      /(?:^|\/)(?:\.github\/(?:workflows|actions)\/|\.husky\/|\.qwen\/|\.claude\/)/i.test(
        p,
      ) || /(?:^|\/)(?:\.gitmodules|\.gitattributes)$/i.test(p),
  },
  {
    reason: 'build-or-sandbox-tooling',
    matches: (p) =>
      /(?:^|\/)scripts\//i.test(p) ||
      /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|docker-compose[^/]*\.ya?ml|(?:GNU)?Makefile|[^/]+\.mk|justfile|Taskfile\.ya?ml|turbo\.json|build\.[cm]?[jt]s|(?:esbuild|vite|vitest|babel|webpack|rollup|jest|playwright|postcss|tailwind|next|prettier|eslint)\.config\.[^/]+|tsconfig[^/]*\.json|\.eslintrc(?:\.[^/]+)?|\.prettierrc\.(?:js|cjs|mjs))$/i.test(
        p,
      ),
  },
  {
    reason: 'executable-extension',
    matches: (p) =>
      /\.(?:sh|bash|zsh|py|rb|pl|ps1|bat|cmd|exe|dll|so|dylib)$/i.test(p),
  },
];

// 【補足】パスの正規化: バックスラッシュを '/' に、連続する '/' を 1 つに、先頭の './' や '/' を除去する。
// 例: `.\scripts\a.sh` → `scripts/a.sh`（Windows 形式のパスでも規則に一致させるため）。
function normalizePath(p: string): string {
  return p
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^(?:\.\/|\/)+/, '');
}

// 【補足】`..` のパス要素（親ディレクトリへの移動）を含むか。含めば不審なパスとして昇格理由にする。
function hasPathTraversalSegment(normalizedPath: string): boolean {
  return normalizedPath.split('/').some((seg) => seg === '..');
}

/**
 * Operator emergency switch that forces `hardware-isolated` regardless of PR
 * trust or policy. File-sourced values from repository `.env` files are ignored.
 *
 * 日本語
 * PR の信頼度や方針にかかわらず `hardware-isolated` を強制する、運用者向けの緊急スイッチ。
 * リポジトリの `.env` ファイル由来の値は無視する。
 */
export function forceHardwareRequested(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): boolean {
  if (fileSourced('QWEN_REVIEW_FORCE_HARDWARE')) return false;
  const raw = env['QWEN_REVIEW_FORCE_HARDWARE']?.trim().toLowerCase();
  return Boolean(raw && TRUTHY_ENV_VALUES.has(raw));
}

const CONTENT_ALLOWLIST_ROOT_FILES = new Set([
  'readme.md',
  'changelog.md',
  'contributing.md',
  'license.md',
  'license',
]);

/**
 * Narrow content allowlist for the operator opt-in that lets an external PR
 * run in the hardened shared-kernel container: only Markdown under `docs/`
 * and the root prose files `README.md` / `CHANGELOG.md` / `CONTRIBUTING.md` /
 * `LICENSE.md`, plus the extensionless `LICENSE` (this repo's license file has
 * no extension; the other three root prose files are accepted only with
 * `.md`). Deliberately excludes data formats that a toolchain might parse or
 * execute (json/yaml/svg/images). Executable/symlink/submodule git modes and
 * binary flags are enforced separately by `detectReviewMandatoryEscalations`,
 * not by this path predicate.
 *
 * 日本語
 * 外部 PR を強化された共有カーネルのコンテナで実行することを運用者が許可（opt-in）する場合に使う、狭い内容の許可リスト。
 * 対象は `docs/` 配下の Markdown と、ルートの文章ファイル `README.md` / `CHANGELOG.md` / `CONTRIBUTING.md` /
 * `LICENSE.md`、および拡張子なしの `LICENSE` だけ（このリポジトリのライセンスファイルは拡張子がなく、他の 3 つの
 * ルートの文章ファイルは `.md` 付きのみ受け付ける）。ツールチェーンが解析・実行し得るデータ形式
 * （json/yaml/svg/画像）は意図的に除外する。実行可能・シンボリックリンク・サブモジュールの git モードやバイナリの
 * フラグは、このパス述語ではなく `detectReviewMandatoryEscalations` が別途検査する。
 */
export function isReviewContentAllowlistedPath(rawPath: string): boolean {
  const p = normalizePath(rawPath).toLowerCase();
  if (!p || hasPathTraversalSegment(p)) return false;
  if (p.startsWith('docs/') && p.endsWith('.md')) return true;
  return !p.includes('/') && CONTENT_ALLOWLIST_ROOT_FILES.has(p);
}

/**
 * Operator opt-in (default off) permitting the external content-allowlist
 * downgrade. File-sourced values — repository `.env` AND home-level
 * `~/.qwen/.env` — are ignored, so neither a reviewed repo nor a home dotfile
 * can silently grant the shared-kernel tier; operators must use the shell /
 * runner environment — there is no user-settings route for this key.
 *
 * 日本語
 * 外部 PR の内容許可リストによる格下げを認める、運用者の opt-in（既定はオフ）。ファイル由来の値（リポジトリの
 * `.env` も、ホームの `~/.qwen/.env` も）は無視するので、レビュー対象リポジトリもホームの dotfile も共有カーネルの
 * 段階を黙って許可できない。運用者はシェルやランナーの環境変数を使う必要があり、このキーをユーザー設定で
 * 指定する経路はない。
 */
export function externalContentContainerRequested(
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): boolean {
  if (fileSourced('QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER')) return false;
  const raw = env['QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER']
    ?.trim()
    .toLowerCase();
  return Boolean(raw && TRUTHY_ENV_VALUES.has(raw));
}

/**
 * Detects mandatory escalation triggers across changed files (aligned with
 * `/verify-pr` tiered microVM classification). Checks both `path` and
 * `renameFrom` so renames cannot bypass escalation.
 *
 * 日本語
 * 変更ファイル全体から、必須の昇格のきっかけを検出する（`/verify-pr` の段階的 microVM 分類に合わせている）。
 * `path` と `renameFrom` の両方を検査するので、名前変更で昇格を回避することはできない。
 * 【補足】戻り値は `理由:パス` 形式の文字列（例: `dependency-manifest:package.json`）を重複なく整列したもの。
 */
export function detectReviewMandatoryEscalations(
  files: readonly ReviewChangedFile[],
): string[] {
  const reasons = new Set<string>();
  for (const file of files) {
    if (file.mode === '100755') {
      reasons.add(`executable-mode:${normalizePath(file.path)}`);
    } else if (file.mode === '120000') {
      reasons.add(`symlink-entry:${normalizePath(file.path)}`);
    } else if (file.mode === '160000') {
      reasons.add(`submodule-entry:${normalizePath(file.path)}`);
    }
    if (file.binary) {
      reasons.add(`binary-file:${normalizePath(file.path)}`);
    }
    const candidates = file.renameFrom
      ? [file.path, file.renameFrom]
      : [file.path];
    for (const rawPath of candidates) {
      const normalized = normalizePath(rawPath);
      if (!normalized) continue;
      if (hasPathTraversalSegment(normalized)) {
        reasons.add(`suspicious-path-traversal:${normalized}`);
      }
      for (const rule of ESCALATION_RULES) {
        if (rule.matches(normalized)) {
          reasons.add(`${rule.reason}:${normalized}`);
        }
      }
    }
  }
  return [...reasons].sort();
}

/**
 * Classifies a `/review` execution into `prTrust` and `executionClass`.
 *
 * Fail-closed by construction: any external/fork PR, unknown association,
 * missing changed-file list on a PR, mandatory high-risk path hit, or operator
 * force switch resolves to `hardware-isolated` — except an external PR whose
 * complete diff is provably non-executable content and the operator has opted
 * in via `QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER`, which is downgraded to
 * `trusted-shared-kernel` and disclosed in `downgradeReasons`.
 *
 * 日本語
 * `/review` の実行を `prTrust` と `executionClass` に分類する。
 *
 * 構造上 fail-closed である。外部・フォークの PR、不明な関係、PR での変更ファイル一覧の欠落、必須の高リスクパスへの
 * 該当、運用者の強制スイッチのいずれかがあれば `hardware-isolated` になる。例外は、差分全体が実行されない内容だと
 * 証明でき、運用者が `QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER` で opt-in した外部 PR で、これは
 * `trusted-shared-kernel` に格下げされ `downgradeReasons` で開示される。
 * 【補足】処理の流れ: 1) prTrust の決定 2) 強制スイッチ・信頼度・ファイル一覧の不完全・高リスクパスから昇格理由を集める
 * 3) 条件を満たせば作者に関する昇格理由だけを外して格下げ 4) 昇格理由が残っていれば hardware-isolated。
 */
export function classifyReviewTrust(
  input: ReviewTrustInput = {},
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): ReviewTrustClassification {
  const escalationReasons: string[] = [];
  const forceHardware =
    input.forceHardware === true || forceHardwareRequested(env, fileSourced);

  let prTrust: ReviewPrTrust;
  if (input.isLocal === true) {
    prTrust = 'local-owner';
  } else if (input.isCrossRepository === true) {
    prTrust = 'external';
  } else {
    const assoc = input.authorAssociation?.trim().toUpperCase();
    if (
      input.isCrossRepository === false &&
      assoc &&
      TRUSTED_ASSOCIATIONS.has(assoc)
    ) {
      prTrust = 'collaborator';
    } else if (assoc && EXTERNAL_ASSOCIATIONS.has(assoc)) {
      prTrust = 'external';
    } else {
      prTrust = 'unknown';
    }
  }

  if (forceHardware) {
    // A routine CI container outage is forced hardware isolation too, but it
    // is not an operator decision; the cause key keeps the boundary honest
    // (R1-6). File-sourced causes are ignored like the switch itself.
    // CI の定常的なコンテナ障害でも強制的にハードウェア隔離になるが、それは運用者の判断ではない。原因を示すキーで
    // 境界の記録を正確に保つ（R1-6）。ファイル由来の原因はスイッチ自体と同様に無視する。
    const cause = fileSourced('QWEN_REVIEW_FORCE_HARDWARE_CAUSE')
      ? undefined
      : env['QWEN_REVIEW_FORCE_HARDWARE_CAUSE']?.trim().toLowerCase();
    escalationReasons.push(
      cause === 'container-unavailable'
        ? 'container-tier-unavailable'
        : 'operator-force-hardware',
    );
  }
  if (prTrust === 'external') {
    escalationReasons.push(
      input.isCrossRepository === true
        ? 'cross-repository-pr'
        : 'external-author',
    );
  } else if (prTrust === 'unknown') {
    escalationReasons.push('unknown-pr-trust');
  }

  if (input.partialFileList === true) {
    escalationReasons.push('changed-files-incomplete');
  }

  if (input.changedFiles === undefined) {
    if (!input.isLocal) {
      escalationReasons.push('changed-files-unavailable');
    }
  } else {
    escalationReasons.push(
      ...detectReviewMandatoryEscalations(input.changedFiles),
    );
  }

  // Operator opt-in downgrade: an external PR whose complete diff touches
  // only provably non-executable content may use the hardened shared-kernel
  // container. Any mandatory escalation that still fires (e.g. a `scripts/`
  // segment inside an allowlisted directory) keeps the PR hardware-isolated
  // and suppresses the downgrade disclosure; the downgrade removes only the
  // author-identity escalation and is disclosed separately.
  // 運用者の opt-in による格下げ: 差分全体が実行されないと証明できる内容にしか触れない外部 PR は、強化された
  // 共有カーネルのコンテナを使ってよい。それでも発火する必須の昇格（例: 許可されたディレクトリ内の `scripts/` 要素）が
  // あれば PR はハードウェア隔離のままで、格下げの開示も出さない。格下げで外すのは作者の身元に関する昇格だけで、別途開示する。
  const downgradeReasons: string[] = [];
  if (
    prTrust === 'external' &&
    !forceHardware &&
    input.partialFileList !== true &&
    input.changedFiles !== undefined &&
    // An empty diff is zero evidence, not provably-non-executable content;
    // keep it fail-closed instead of a vacuous every() grant (round-9 #5).
    // 空の差分は証拠がゼロなだけで、実行されない内容の証明ではない。空配列の every() が無条件に true になって
    // 許可してしまうのを避け、fail-closed のままにする（round-9 #5）。
    input.changedFiles.length > 0 &&
    externalContentContainerRequested(env, fileSourced) &&
    detectReviewMandatoryEscalations(input.changedFiles).length === 0 &&
    input.changedFiles.every(
      (f) => !f.renameFrom && isReviewContentAllowlistedPath(f.path),
    )
  ) {
    for (const reason of ['cross-repository-pr', 'external-author']) {
      const idx = escalationReasons.indexOf(reason);
      if (idx >= 0) escalationReasons.splice(idx, 1);
    }
    downgradeReasons.push('external-content-allowlist');
  }

  const executionClass: ReviewExecutionClass =
    escalationReasons.length > 0
      ? 'hardware-isolated'
      : 'trusted-shared-kernel';

  return {
    prTrust,
    executionClass,
    escalationReasons: [...new Set(escalationReasons)],
    ...(downgradeReasons.length > 0 ? { downgradeReasons } : {}),
  };
}

// 【補足】計画ファイル（fetch-pr / capture-local が書く JSON）のうち、信頼度の判定に使うフィールドの形。
// JSON は信頼できない入力なので、すべて unknown として受け、下で型を一つずつ確かめる。
interface PlanTrustShape {
  prNumber?: unknown;
  ownerRepo?: unknown;
  headRefName?: unknown;
  isCrossRepository?: unknown;
  authorAssociation?: unknown;
  diffPath?: unknown;
  collapsedFromUpstream?: unknown;
  baseFetchFailed?: unknown;
  incremental?: unknown;
  diffStat?: {
    files?: unknown;
  };
  files?: Array<{
    path?: unknown;
    renameFrom?: unknown;
    mode?: unknown;
    binary?: unknown;
  }>;
}

/**
 * Extracts `ReviewTrustInput` from a `fetch-pr` or `capture-local` plan file.
 * Returns fail-closed `{ isLocal: false }` if the file cannot be read, parsed,
 * or lacks a valid plan shape.
 *
 * 日本語
 * `fetch-pr` または `capture-local` の計画ファイルから `ReviewTrustInput` を取り出す。
 * ファイルを読めない、解析できない、または有効な計画の形をしていない場合は、fail-closed の `{ isLocal: false }` を返す
 * （変更ファイル一覧がないので classifyReviewTrust() で hardware-isolated になる）。
 * 【補足】PR らしさ（prNumber・isCrossRepository・authorAssociation・ownerRepo・headRefName のいずれか）がなければ
 * ローカルレビューとみなす（ただし files が配列でない、または不正な項目を含む場合は isLocal: false に倒す）。PR の場合、インクリメンタルな絞り込み・差分ファイルの欠落・upstream への集約・
 * ベース取得失敗・件数の不一致のいずれかがあれば partialFileList を立てる。
 */
export function trustInputFromPlan(planPath: string): ReviewTrustInput {
  try {
    const parsed: unknown = JSON.parse(readFileSync(planPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { isLocal: false };
    }
    const raw = parsed as PlanTrustShape;
    const hasPrNumber =
      (typeof raw.prNumber === 'string' && raw.prNumber.trim().length > 0) ||
      (typeof raw.prNumber === 'number' &&
        Number.isSafeInteger(raw.prNumber) &&
        raw.prNumber > 0);
    const isPr =
      hasPrNumber ||
      raw.isCrossRepository !== undefined ||
      raw.authorAssociation !== undefined ||
      raw.ownerRepo !== undefined ||
      raw.headRefName !== undefined;
    const changedFiles: ReviewChangedFile[] | undefined = Array.isArray(
      raw.files,
    )
      ? raw.files
          .filter(
            (
              f,
            ): f is {
              path: string;
              renameFrom?: unknown;
              mode?: unknown;
              binary?: unknown;
            } => typeof f?.path === 'string' && f.path.length > 0,
          )
          .map((f) => ({
            path: f.path,
            ...(typeof f.renameFrom === 'string' && f.renameFrom.length > 0
              ? { renameFrom: f.renameFrom }
              : {}),
            ...(typeof f.mode === 'string' && f.mode.trim().length > 0
              ? { mode: f.mode.trim() }
              : {}),
            ...(typeof f.binary === 'boolean' ? { binary: f.binary } : {}),
          }))
      : undefined;

    const hasMalformedFileEntry =
      Array.isArray(raw.files) &&
      changedFiles !== undefined &&
      changedFiles.length !== raw.files.length;

    if (!isPr) {
      if (changedFiles === undefined || hasMalformedFileEntry) {
        return {
          isLocal: false,
          ...(hasMalformedFileEntry ? { partialFileList: true } : {}),
        };
      }
      return {
        isLocal: true,
        changedFiles,
      };
    }

    const incrementalNarrowed =
      raw.incremental !== undefined &&
      raw.incremental !== null &&
      (typeof raw.incremental !== 'object' ||
        (raw.incremental as { effective?: unknown }).effective !== false);
    const advertisedFiles =
      raw.diffStat &&
      typeof raw.diffStat === 'object' &&
      typeof raw.diffStat.files === 'number' &&
      Number.isFinite(raw.diffStat.files) &&
      raw.diffStat.files >= 0
        ? raw.diffStat.files
        : undefined;
    const diffMissing =
      raw.diffPath === null &&
      (advertisedFiles === undefined || advertisedFiles > 0);
    const partialFileList =
      hasMalformedFileEntry ||
      incrementalNarrowed ||
      diffMissing ||
      raw.collapsedFromUpstream === true ||
      raw.baseFetchFailed === true ||
      (advertisedFiles !== undefined &&
        changedFiles !== undefined &&
        changedFiles.length !== advertisedFiles);

    return {
      isLocal: false,
      ...(typeof raw.isCrossRepository === 'boolean'
        ? { isCrossRepository: raw.isCrossRepository }
        : {}),
      ...(typeof raw.authorAssociation === 'string' &&
      raw.authorAssociation.trim().length > 0
        ? { authorAssociation: raw.authorAssociation.trim() }
        : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      ...(partialFileList ? { partialFileList: true } : {}),
    };
  } catch {
    return { isLocal: false };
  }
}
