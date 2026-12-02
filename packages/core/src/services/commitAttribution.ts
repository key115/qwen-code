/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Commit Attribution Service
 *
 * Tracks character-level contribution ratios between AI and humans per file.
 * When a git commit is made, this data is combined with git diff analysis to
 * calculate real AI vs human contribution percentages, stored as git notes.
 *
 * Features:
 * - Character-level prefix/suffix diff algorithm
 * - Real AI/human contribution ratio via git diff
 * - Surface tracking (cli/ide/api/sdk)
 * - Prompt counting (since-last-commit window)
 * - Snapshot/restore for session persistence
 * - Generated file exclusion
 *
 * 日本語
 * コミット帰属（Commit Attribution）サービス
 *
 * ファイルごとに、AI と人間の文字単位の貢献比率を追跡する。git commit が行われると、
 * このデータを git diff の解析結果と組み合わせて、実際の AI と人間の貢献割合を計算し、
 * git notes として保存する。
 *
 * 機能:
 * - 文字単位の接頭辞／接尾辞（prefix/suffix）差分アルゴリズム
 * - git diff による実際の AI／人間の貢献比率
 * - 利用面（surface: cli/ide/api/sdk）の追跡
 * - プロンプト回数のカウント（前回コミット以降の範囲）
 * - セッション永続化のためのスナップショット／復元
 * - 自動生成ファイルの除外
 */

// 【補足】このファイルの役割: AI がツール（edit / write_file / notebook-edit / シェル経由の書き込み）で
// 変更した文字数をファイル単位で記録し、コミット時に git notes 用の JSON（CommitAttributionNote）を作る。
// - recordEdit(): packages/core/src/tools/edit.ts、write-file.ts、notebook-edit.ts、shell.ts から呼ばれる。
// - generateNotePayload() / validateAgainst() / matchCommittedFiles() など: shell.ts の
//   attachCommitAttribution()（git commit 検知後の処理）から使われる。
// - toSnapshot() / restoreFromSnapshot(): core/client.ts・config/config.ts でのセッション保存・再開時に使われる。
// - シングルトン（getInstance()）としてプロセス全体で 1 つの状態を共有する。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isGeneratedFile } from './generatedFiles.js';

const debugLogger = createDebugLogger('COMMIT_ATTRIBUTION');

/**
 * Strip the per-platform / per-encoding noise (leading UTF-8 BOM,
 * CRLF line endings) so two byte-different but semantically-identical
 * versions of the same content hash to the same value.
 *
 * Edit and WriteFile preserve the user's BOM/lineEnding choice when
 * writing back, so the on-disk bytes can include CRLF or a leading
 * U+FEFF even when AI's `recordEdit` was given LF-normalised content
 * with no BOM. Without this normalisation, a `git show <sha>:<rel>`
 * read of a BOM/CRLF file would always mismatch AI's recorded hash
 * and drop the entry on every commit. The hash is metadata (used for
 * divergence detection only); collapsing these visual differences is
 * the right comparison semantics.
 *
 * 日本語
 * プラットフォームやエンコーディング由来のノイズ（先頭の UTF-8 BOM、CRLF 改行）を取り除き、
 * バイト列は違うが意味的に同じ内容が同じハッシュ値になるようにする。
 *
 * Edit や WriteFile は書き戻す際にユーザーの BOM／改行コードの選択を保つため、AI の `recordEdit` に
 * BOM なし・LF 正規化済みの内容が渡されていても、ディスク上のバイト列には CRLF や先頭の U+FEFF が
 * 含まれ得る。この正規化が無いと、BOM／CRLF のファイルを `git show <sha>:<rel>` で読んだ結果が
 * 常に AI の記録したハッシュと食い違い、コミットのたびに記録が捨てられてしまう。
 * ハッシュはメタデータ（乖離検知にのみ使用）なので、こうした見た目上の違いを吸収するのが正しい比較方法である。
 */
function canonicaliseForHash(content: string): string {
  // Strip a single leading UTF-8 BOM (U+FEFF). writeTextFile's
  // BOM mode prepends BOM bytes to the on-disk file independently of
  // whether AI's input included the BOM character in its string.
  // 先頭の UTF-8 BOM（U+FEFF）を 1 つだけ取り除く。writeTextFile の BOM モードは、AI の入力文字列に
  // BOM 文字が含まれていたかどうかとは無関係に、ディスク上のファイルの先頭に BOM バイトを付ける。
  let normalised =
    content.length > 0 && content.charCodeAt(0) === 0xfeff
      ? content.slice(1)
      : content;
  // Normalise CRLF → LF. writeTextFile writes CRLF when the file's
  // detected line-ending is CRLF; AI's recordEdit input is typically
  // LF-normalised (Edit's `currentContent.replace(/\r\n/g, '\n')`
  // happens before recordEdit fires).
  // CRLF を LF に正規化する。writeTextFile はファイルの改行コードが CRLF と判定されれば CRLF で書くが、
  // AI の recordEdit への入力は通常 LF に正規化済み（Edit の `currentContent.replace(/\r\n/g, '\n')` は
  // recordEdit が呼ばれる前に行われる）。
  normalised = normalised.replace(/\r\n/g, '\n');
  return normalised;
}

// 【補足】正規化した内容の SHA-256（16 進文字列）。AI の最後の書き込み後の内容と現在の内容が
// 一致するか（＝外部で編集されていないか）を判定するために使う。
function computeContentHash(content: string): string {
  return createHash('sha256')
    .update(canonicaliseForHash(content))
    .digest('hex');
}

/**
 * Resolve symlinks on a path. On macOS in particular, `/var` is a
 * symlink to `/private/var`, so an absolute path captured via
 * `fs.realpathSync` (what edit.ts/write-file.ts records) and
 * `path.relative` against `git rev-parse --show-toplevel` (which may
 * report either form) won't line up unless we normalise both sides.
 *
 * For DELETED leaves (file no longer exists on disk), realpathSync
 * throws — but the parent directory is still resolvable. Canonicalise
 * the parent and rejoin the missing basename so a deleted file's
 * lookup still hits the canonical key recordEdit stored before the
 * file was removed. Without this, a `getFileAttribution(deletedPath)`
 * call after the file was deleted would fall back to the
 * non-canonical input and miss the canonical entry on macOS.
 *
 * 日本語
 * パスのシンボリックリンクを解決する。特に macOS では `/var` が `/private/var` へのシンボリックリンクなので、
 * `fs.realpathSync` で得た絶対パス（edit.ts / write-file.ts が記録するもの）と、
 * `git rev-parse --show-toplevel`（どちらの形式も返し得る）に対する `path.relative` は、
 * 両側を正規化しないと一致しない。
 *
 * *削除済み*の末端（ディスク上にもう存在しないファイル）では realpathSync が例外を投げるが、
 * 親ディレクトリはまだ解決できる。親を正規化し、存在しないファイル名を付け直すことで、削除済みファイルの
 * 検索でも、削除前に recordEdit が保存した正規化済みのキーに当たるようにする。これが無いと、
 * 削除後の `getFileAttribution(deletedPath)` 呼び出しは正規化されていない入力にフォールバックし、
 * macOS では正規化済みのエントリーを見つけられない。
 */
function realpathOrSelf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    try {
      const parent = path.dirname(p);
      const realParent = fs.realpathSync(parent);
      return path.join(realParent, path.basename(p));
    } catch {
      return p;
    }
  }
}

// ---------------------------------------------------------------------------
// Types
// 型定義
// ---------------------------------------------------------------------------

// 【補足】ファイル 1 つ分の AI 貢献の追跡状態（メモリ上で保持し、スナップショットにも保存される）。
export interface FileAttribution {
  /** Total characters contributed by AI (accumulated across edits) （AI が貢献した文字数の合計。複数回の編集にわたって累積） */
  aiContribution: number;
  /** Whether the file was created by AI （そのファイルを AI が新規作成したかどうか） */
  aiCreated: boolean;
  /**
   * SHA-256 of the file content immediately after AI's last write. Used
   * to detect out-of-band mutation (paste-replace via external editor,
   * `rm` + recreate, manual save) so AI's accumulated counter doesn't
   * silently get credited to subsequent human edits. recordEdit checks
   * this on every call (resets when the input `oldContent` doesn't
   * match), and `validateAgainst` re-verifies before a commit note is
   * generated to catch user edits that happened entirely outside the
   * Edit/Write tools.
   *
   * 日本語
   * AI の最後の書き込み直後のファイル内容の SHA-256。外部での変更（外部エディターでの貼り付け置換、
   * `rm` して再作成、手動保存）を検知し、AI の累積カウンターが後続の人間の編集に黙って計上されないようにする。
   * recordEdit は呼ばれるたびにこれを確認し（入力の `oldContent` が一致しなければリセット）、
   * `validateAgainst` はコミットノート生成前に再検証して、Edit/Write ツールの外だけで行われた
   * ユーザーの編集を捕捉する。
   */
  contentHash: string;
}

/**
 * Per-file attribution detail in the git notes payload.
 *
 * Field naming caveat: `aiChars` and `humanChars` look like literal
 * UTF-16/UTF-8 character counts, but they are NOT. Both are
 * heuristic diff-size proxies derived from `git diff --numstat`:
 * for text files the value is `(addedLines + deletedLines) × 40`
 * (the 40-char/line heuristic), and for binary files both sides
 * are reported as a flat `1024`. The per-file AI accumulator from
 * `recordEdit` is then clamped against this same line-based ceiling.
 *
 * Practical consequence: a commit adding 1000 one-character lines
 * and one adding 1000 thousand-character lines both report
 * `aiChars = 40000`; a 5 MB image change and a 1-byte binary tweak
 * both report `1024`. `percent` (and `summary.aiPercent`) is
 * largely insulated from this — both numerator and denominator use
 * the same heuristic — but consumers aggregating raw
 * `aiChars`/`humanChars` for compliance reporting will get
 * systematically biased numbers and should treat these fields as
 * "approximate change size in proxy-chars" rather than literal
 * char counts.
 *
 * 日本語
 * git notes ペイロード内の、ファイルごとの帰属の詳細。
 *
 * フィールド名の注意点: `aiChars` と `humanChars` は UTF-16/UTF-8 の文字数そのものに見えるが、そうでは*ない*。
 * どちらも `git diff --numstat` から導いた経験的な差分サイズの代理値（proxy）である:
 * テキストファイルでは `(追加行数 + 削除行数) × 40`（1 行 40 文字という経験則）、バイナリファイルでは
 * 両側とも一律 `1024` と報告される。さらに `recordEdit` によるファイルごとの AI 累積値は、
 * この行数ベースの上限で頭打ち（clamp）にされる。
 *
 * 実際の影響: 1 文字の行を 1000 行追加したコミットも、1000 文字の行を 1000 行追加したコミットも、
 * どちらも `aiChars = 40000` と報告される。5MB の画像変更も 1 バイトのバイナリ修正も、どちらも `1024`。
 * `percent`（と `summary.aiPercent`）は分子・分母が同じ経験則を使うのでこの影響をほぼ受けないが、
 * コンプライアンス報告のために生の `aiChars`/`humanChars` を集計する利用者は系統的に偏った数値を得ることになる。
 * これらのフィールドは文字数そのものではなく「代理文字数での概算変更量」として扱うべきである。
 */
export interface FileAttributionDetail {
  /** Heuristic diff-size proxy (NOT a literal char count — see interface doc). （経験的な差分サイズの代理値。文字数そのものではない — インターフェースの説明参照。） */
  aiChars: number;
  /** Heuristic diff-size proxy (NOT a literal char count — see interface doc). （経験的な差分サイズの代理値。文字数そのものではない — インターフェースの説明参照。） */
  humanChars: number;
  /**
   * AI share of the per-file diff, rounded to integer percent.
   * Robust against the heuristic in `aiChars`/`humanChars` because
   * both sides of the ratio use the same proxy; safe to aggregate.
   *
   * 日本語
   * ファイルごとの差分における AI の割合（整数パーセントに丸めたもの）。比率の両側が同じ代理値を使うため、
   * `aiChars`/`humanChars` の経験則に左右されにくく、集計しても安全。
   */
  percent: number;
  surface?: string;
}

/**
 * Full attribution payload stored as git notes JSON.
 *
 * Same `aiChars`/`humanChars` caveat as `FileAttributionDetail`:
 * those summed totals are sums of heuristic diff-size proxies, not
 * literal character counts. `aiPercent` (and per-file `percent`)
 * use the same proxy on both sides of the ratio, so the percentage
 * is the field consumers should rely on for cross-commit
 * aggregation; the raw chars values are useful for ordering
 * commits within the same payload but should not be summed across
 * unrelated commits as if they were byte counts.
 *
 * 日本語
 * git notes に JSON として保存される帰属情報の全体。
 *
 * `aiChars`/`humanChars` には `FileAttributionDetail` と同じ注意点がある: 合計値は経験的な差分サイズの
 * 代理値の和であり、文字数そのものではない。`aiPercent`（とファイルごとの `percent`）は比率の両側に
 * 同じ代理値を使うため、コミットをまたいで集計するなら利用者が頼るべきはパーセントのフィールドである。
 * 生の chars の値は同じペイロード内でコミットを並べる用途には使えるが、無関係なコミット間で
 * バイト数のように合計すべきではない。
 * 【補足】`version: 1` はリテラル型で、値 1 以外を代入できない（スキーマのバージョン識別用）。
 * `Record<string, X>` は「文字列キー → X」の辞書型（Java の Map<String, X> に相当する素のオブジェクト）。
 */
export interface CommitAttributionNote {
  version: 1;
  generator: string;
  files: Record<string, FileAttributionDetail>;
  summary: {
    /** AI share of the whole commit, rounded to integer percent. （コミット全体での AI の割合。整数パーセントに丸めたもの。） */
    aiPercent: number;
    /** Sum of per-file `aiChars` heuristic proxies (see FileAttributionDetail). （ファイルごとの `aiChars` 代理値の合計。FileAttributionDetail 参照。） */
    aiChars: number;
    /** Sum of per-file `humanChars` heuristic proxies (see FileAttributionDetail). （ファイルごとの `humanChars` 代理値の合計。FileAttributionDetail 参照。） */
    humanChars: number;
    totalFilesTouched: number;
    surfaces: string[];
  };
  surfaceBreakdown: Record<string, { aiChars: number; percent: number }>;
  /**
   * Sample of generated/vendored files that were excluded from
   * attribution. Capped at `MAX_EXCLUDED_GENERATED_SAMPLE` paths so a
   * commit churning thousands of `dist/` artifacts can't blow past the
   * 30 KB note budget and silently drop attribution for the real
   * source files in the same commit. Use `excludedGeneratedCount` for
   * the true total.
   *
   * 日本語
   * 帰属計算から除外された自動生成／ベンダー（vendored）ファイルのサンプル。
   * `MAX_EXCLUDED_GENERATED_SAMPLE` 件で打ち切るので、何千もの `dist/` 成果物を変更するコミットでも
   * 30KB のノート予算を超えて、同じコミット内の本物のソースファイルの帰属が黙って失われることはない。
   * 本当の総数は `excludedGeneratedCount` を使うこと。
   */
  excludedGenerated: string[];
  /** Total count of excluded files (≥ excludedGenerated.length). （除外されたファイルの総数。excludedGenerated.length 以上。） */
  excludedGeneratedCount: number;
  promptCount: number;
}

/**
 * Upper bound on the number of excluded-generated paths we serialize
 * into the git note. Keeps the JSON payload bounded for commits with
 * lots of generated artifacts.
 *
 * 日本語
 * git ノートにシリアライズする「除外された自動生成ファイル」パス数の上限。
 * 自動生成物の多いコミットでも JSON ペイロードの大きさを抑える。
 */
export const MAX_EXCLUDED_GENERATED_SAMPLE = 50;

/** Result of running git commands to get staged file info. （ステージ済みファイルの情報を得るために git コマンドを実行した結果。） */
// 【補足】files はリポジトリルートからの相対パス（'/' 区切り）、diffSizes は相対パス → 差分サイズの代理値、
// deletedFiles は削除されたファイルの相対パス集合。shell.ts 側で git diff の出力から組み立てられる。
export interface StagedFileInfo {
  files: string[];
  diffSizes: Map<string, number>;
  deletedFiles: Set<string>;
  /**
   * Git rename map from old repo-relative path to new repo-relative path.
   * Populated from `git diff --name-status --find-renames`. Used to move
   * pending attribution from the pre-rename absolute key to the post-rename
   * key before payload generation and cleanup.
   *
   * 日本語
   * 旧リポジトリ相対パス → 新リポジトリ相対パス の git リネーム対応表。
   * `git diff --name-status --find-renames` から作られる。ペイロード生成と後始末の前に、保留中の帰属情報を
   * リネーム前の絶対パスのキーからリネーム後のキーへ移すために使う。
   */
  renamedFiles: Map<string, string>;
  /**
   * Absolute path of the repository root (`git rev-parse --show-toplevel`).
   * Optional for backward compatibility with synthetic test inputs;
   * production callers should set it so file paths in `files` (which are
   * relative to the repo root) align with absolute paths tracked by the
   * attribution service. When absent, callers may fall back to the
   * configured target directory at the cost of zeroed-out attribution
   * for files outside that directory.
   *
   * 日本語
   * リポジトリルートの絶対パス（`git rev-parse --show-toplevel`）。
   * 合成したテスト入力との後方互換のためオプショナルにしているが、本番の呼び出し元は設定すべきである。
   * そうすれば `files` 内のパス（リポジトリルート相対）が、帰属サービスが追跡する絶対パスと揃う。
   * 無い場合、呼び出し元は設定済みの対象ディレクトリにフォールバックできるが、そのディレクトリ外の
   * ファイルの帰属は 0 になってしまう。
   */
  repoRoot?: string;
}

/**
 * On-disk schema version for AttributionSnapshot. Bump when the shape
 * changes incompatibly so restoreFromSnapshot can refuse / migrate
 * stale payloads instead of silently producing NaN counters or
 * mismatched key shapes.
 *
 * 日本語
 * AttributionSnapshot のディスク上のスキーマバージョン。形が互換性なく変わったら上げること。
 * そうすれば restoreFromSnapshot は古いペイロードを拒否／移行でき、NaN のカウンターや
 * 形の合わないキーを黙って生み出すことがない。
 */
export const ATTRIBUTION_SNAPSHOT_VERSION = 1;

/** Serializable snapshot for session persistence. （セッション永続化用のシリアライズ可能なスナップショット。） */
// 【補足】セッションの JSONL に保存され、`--resume` 等でセッションを再開するときに restoreFromSnapshot() で復元される。
export interface AttributionSnapshot {
  type: 'attribution-snapshot';
  /** Schema version; absent on pre-versioning snapshots, treated as 1. （スキーマバージョン。バージョン導入前のスナップショットには無く、1 として扱う。） */
  version?: number;
  surface: string;
  fileStates: Record<string, FileAttribution>;
  promptCount: number;
  promptCountAtLastCommit: number;
}

// ---------------------------------------------------------------------------
// Model name sanitization
// モデル名の無害化（サニタイズ）
// ---------------------------------------------------------------------------

// 【補足】git notes の generator 欄に内部的なモデル名（qwen-2.5-72b など）がそのまま残らないよう、
// これらのパターンに一致したら一律 'Qwen-Coder' に置き換える。
const INTERNAL_MODEL_PATTERNS = [
  /qwen[-_]?\d+(\.\d+)?[-_]?b?/i,
  /qwen[-_]?coder[-_]?\d*/i,
  /qwen[-_]?max/i,
  /qwen[-_]?plus/i,
  /qwen[-_]?turbo/i,
];

const SANITIZED_GENERATOR_NAME = 'Qwen-Coder';

function sanitizeModelName(name: string): string {
  for (const pattern of INTERNAL_MODEL_PATTERNS) {
    if (pattern.test(name)) {
      return SANITIZED_GENERATOR_NAME;
    }
  }
  return name;
}

// ---------------------------------------------------------------------------
// Utilities
// ユーティリティ
// ---------------------------------------------------------------------------

/**
 * Defensive coercions for restoring snapshot fields. A snapshot can
 * arrive with `undefined` / wrong-type fields if the on-disk JSON was
 * partially written or pre-dates the current schema; without coercion
 * they would flow through `Math.min(undefined, n) === NaN` into the
 * git-notes payload.
 *
 * 日本語
 * スナップショットのフィールドを復元する際の防御的な型変換。ディスク上の JSON が書きかけだったり
 * 現在のスキーマより古かったりすると、スナップショットのフィールドが `undefined` や誤った型で届くことがある。
 * 変換しないと `Math.min(undefined, n) === NaN` を経て git notes のペイロードに流れ込んでしまう。
 */
function sanitiseCount(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

function sanitiseAttribution(v: unknown): FileAttribution {
  const obj = (v ?? {}) as Partial<FileAttribution>;
  return {
    aiContribution: sanitiseCount(obj.aiContribution),
    aiCreated: typeof obj.aiCreated === 'boolean' ? obj.aiCreated : false,
    contentHash: typeof obj.contentHash === 'string' ? obj.contentHash : '',
  };
}

/**
 * Surface label embedded in the git-notes payload. Defaults to `'cli'`
 * for the qwen-code CLI; embedders (IDE extensions, SDK consumers) can
 * override by setting `QWEN_CODE_ENTRYPOINT` before construction so the
 * note records where the contribution was authored.
 *
 * 日本語
 * git notes のペイロードに埋め込む利用面（surface）のラベル。qwen-code CLI では既定値 `'cli'`。
 * 組み込み利用者（IDE 拡張、SDK 利用者）は、インスタンス生成前に `QWEN_CODE_ENTRYPOINT` を設定して上書きでき、
 * ノートに貢献がどこで行われたかが記録される。
 */
export function getClientSurface(): string {
  return process.env['QWEN_CODE_ENTRYPOINT'] ?? 'cli';
}

// ---------------------------------------------------------------------------
// Service
// サービス本体
// ---------------------------------------------------------------------------

// 【補足】帰属情報を保持するシングルトンクラス（Java の static getInstance() パターンと同じ）。
// 状態は fileAttributions（正規化済み絶対パス → FileAttribution）、surface、プロンプト回数の 3 つ。
export class CommitAttributionService {
  private static instance: CommitAttributionService | null = null;

  /** Per-file AI contribution tracking (keyed by absolute path) （ファイルごとの AI 貢献の追跡。キーは絶対パス） */
  private fileAttributions: Map<string, FileAttribution> = new Map();
  /** Client surface (cli, ide, api, sdk, etc.) （クライアントの利用面: cli, ide, api, sdk など） */
  private surface: string = getClientSurface();

  // -- Prompt counting --
  // -- プロンプト回数のカウント --
  // 【補足】promptCount は累計、promptCountAtLastCommit は直近のコミット時点の累計。差分が
  // 「前回コミット以降のプロンプト数」（"N-shotted" 表示用）になる。
  private promptCount: number = 0;
  private promptCountAtLastCommit: number = 0;

  private constructor() {}

  static getInstance(): CommitAttributionService {
    if (!CommitAttributionService.instance) {
      CommitAttributionService.instance = new CommitAttributionService();
    }
    return CommitAttributionService.instance;
  }

  /** Reset singleton for testing. （テスト用にシングルトンをリセットする。） */
  static resetInstance(): void {
    CommitAttributionService.instance = null;
  }

  // -----------------------------------------------------------------------
  // Recording
  // 記録（AI の編集を記録する処理）
  // -----------------------------------------------------------------------

  /**
   * Record an AI edit to a file.
   * Uses prefix/suffix matching for precise character-level contribution.
   *
   * `filePath` is canonicalised via `fs.realpathSync` before being used
   * as a key, so symlinked paths (e.g. `/var/...` ↔ `/private/var/...`
   * on macOS) collapse to the same entry instead of silently producing
   * two parallel records.
   *
   * Divergence detection: if a tracked entry's recorded `contentHash`
   * doesn't match the hash of the `oldContent` we received here, the
   * file was changed out-of-band between AI's last write and this
   * call (paste-replace via external editor, `git checkout`, manual
   * save, ...). Reset `aiContribution` and `aiCreated` to 0/false
   * before applying the new edit so prior AI work that the user
   * since overwrote isn't credited to the next commit.
   *
   * 日本語
   * ファイルへの AI の編集を 1 件記録する。
   * 接頭辞／接尾辞の一致を使い、文字単位で正確な貢献量を求める。
   *
   * `filePath` はキーとして使う前に `fs.realpathSync` で正規化されるので、シンボリックリンク経由のパス
   * （macOS の `/var/...` ↔ `/private/var/...` など）は同じエントリーにまとまり、並行する 2 つの記録が
   * 黙って生まれることはない。
   *
   * 乖離検知: 追跡中のエントリーに記録された `contentHash` が、ここで受け取った `oldContent` のハッシュと
   * 一致しない場合、AI の最後の書き込みからこの呼び出しまでの間にファイルが外部で変更された
   * （外部エディターでの貼り付け置換、`git checkout`、手動保存など）ことになる。新しい編集を適用する前に
   * `aiContribution` と `aiCreated` を 0/false にリセットし、ユーザーがその後上書きした過去の AI の作業が
   * 次のコミットに計上されないようにする。
   * 【補足】oldContent が null ＝ 新規作成。呼び出し元: tools/edit.ts、tools/write-file.ts、tools/notebook-edit.ts、tools/shell.ts。
   */
  recordEdit(
    filePath: string,
    oldContent: string | null,
    newContent: string,
  ): void {
    const key = realpathOrSelf(filePath);

    const existing = this.fileAttributions.get(key);
    const isNewFile = oldContent === null;

    let aiContribution = existing?.aiContribution ?? 0;
    let aiCreated = existing?.aiCreated ?? false;

    // Fresh-file lifetime: if we have a prior tracked state for this
    // path BUT the caller is reporting `oldContent === null` (the file
    // didn't exist on disk at edit time), the previous tracking was
    // for a since-deleted file at the same path — accumulating across
    // distinct file lifetimes would credit AI for chars from the old
    // file that no longer exist. Reset before counting the new
    // contribution. Common path: AI creates `foo.ts` → user / shell
    // `rm foo.ts` → AI re-creates `foo.ts` from scratch.
    // 新しいファイルの寿命: このパスに過去の追跡状態があるのに、呼び出し元が `oldContent === null`
    // （編集時にディスク上にファイルが無かった）と報告している場合、以前の追跡は同じパスにあった
    // 削除済みファイルのものである — 別々のファイルの寿命をまたいで累積すると、もう存在しない古いファイルの
    // 文字数を AI に計上してしまう。新しい貢献を数える前にリセットする。
    // よくある経路: AI が `foo.ts` を作成 → ユーザー／シェルが `rm foo.ts` → AI が `foo.ts` を一から作り直す。
    if (existing && isNewFile) {
      aiContribution = 0;
      aiCreated = false;
    }

    // Out-of-band mutation: if we have a prior tracked state AND the
    // input `oldContent` doesn't match the hash we recorded after
    // AI's last write, the file diverged out-of-band (paste-replace
    // via external editor, `git checkout`, manual save). Reset the
    // accumulator before applying the new edit.
    //
    // Skip when `existing.contentHash` is empty: that's a legacy
    // snapshot (pre-divergence-detection schema) where we never
    // recorded the post-write hash. Comparing an empty hash to the
    // actual file hash would always trip the reset and silently wipe
    // AI work that's still on disk.
    //
    // 日本語
    // 外部での変更: 過去の追跡状態があり、かつ入力の `oldContent` が AI の最後の書き込み後に記録した
    // ハッシュと一致しない場合、ファイルは外部で乖離している（外部エディターでの貼り付け置換、
    // `git checkout`、手動保存）。新しい編集を適用する前に累積値をリセットする。
    //
    // `existing.contentHash` が空のときはスキップする: それは書き込み後のハッシュを記録していなかった
    // 旧スキーマ（乖離検知導入前）のスナップショットである。空のハッシュと実際のファイルのハッシュを
    // 比べると必ずリセットが発動し、まだディスク上に残っている AI の作業を黙って消してしまう。
    if (existing && existing.contentHash && oldContent !== null) {
      const oldHash = computeContentHash(oldContent);
      if (existing.contentHash !== oldHash) {
        aiContribution = 0;
        aiCreated = false;
      }
    }

    const contribution = computeCharContribution(oldContent ?? '', newContent);
    aiContribution += contribution;
    if (isNewFile) aiCreated = true;

    this.fileAttributions.set(key, {
      aiContribution,
      aiCreated,
      contentHash: computeContentHash(newContent),
    });
  }

  /**
   * Re-hash each tracked file's content via a caller-supplied reader
   * and drop entries whose hash doesn't match what AI's last write
   * recorded. Catches the cases recordEdit's input-hash check can't
   * see — i.e. the user (or another tool) modified the file entirely
   * outside the Edit/Write tools, then committed it. Without this,
   * the AI's stale aiContribution would attach to the human-only
   * diff at commit time and credit AI for human work.
   *
   * `getContent(absPath)` returns the bytes the caller wants to
   * compare against, or `null` if the entry shouldn't be checked
   * (deletion, unreadable, file not in the relevant scope). Returning
   * `null` leaves the entry alone rather than dropping it.
   *
   * Production caller (`attachCommitAttribution`) passes a reader
   * that fetches the COMMITTED blob (`git show HEAD:<rel>`) for files
   * actually in the just-made commit, returning null for everything
   * else. The "committed blob" choice (rather than the live working
   * tree) is what makes a `git add AI's edit && extra unstaged edits
   * && git commit` flow correctly attribute the commit to AI even
   * though the working-tree file no longer matches AI's recorded
   * hash.
   *
   * 日本語
   * 追跡中の各ファイルの内容を、呼び出し元が渡す読み取り関数で再ハッシュし、AI の最後の書き込みで
   * 記録したハッシュと一致しないエントリーを捨てる。recordEdit の入力ハッシュ確認では見えないケース —
   * すなわちユーザー（や別のツール）が Edit/Write ツールの完全に外でファイルを変更し、そのままコミットした
   * 場合 — を捕捉する。これが無いと、AI の古い aiContribution がコミット時に人間だけの差分に付いてしまい、
   * 人間の作業を AI の功績にしてしまう。
   *
   * `getContent(absPath)` は比較対象のバイト列を返すか、そのエントリーを確認すべきでない場合
   * （削除、読み取り不可、対象範囲外のファイル）は `null` を返す。`null` を返すとエントリーは捨てられずに残る。
   *
   * 本番の呼び出し元（`attachCommitAttribution`）は、直前のコミットに実際に含まれるファイルについては
   * *コミット済みの blob*（`git show HEAD:<rel>`）を取得し、それ以外には null を返す読み取り関数を渡す。
   * 作業ツリーではなく「コミット済み blob」を選ぶことで、`git add（AI の編集）&& 未ステージの追加編集 &&
   * git commit` という流れでも、作業ツリーのファイルが AI の記録したハッシュともう一致しないにもかかわらず、
   * コミットを正しく AI に帰属できる。
   * 【補足】引数 getContent は関数型 `(absPath: string) => string | null`（Java の Function<String, String> に相当）。
   */
  validateAgainst(getContent: (absPath: string) => string | null): void {
    for (const [key, attr] of this.fileAttributions) {
      // Skip legacy entries that have no recorded post-write hash —
      // we can't tell stale from fresh, so leave them alone.
      // 書き込み後のハッシュを記録していない旧形式のエントリーはスキップ —
      // 古いか新しいか判別できないので、手を付けない。
      if (!attr.contentHash) continue;
      const current = getContent(key);
      if (current === null) continue; // not a divergence signal （乖離の兆候ではない）
      if (computeContentHash(current) !== attr.contentHash) {
        debugLogger.debug(
          `validateAgainst: dropping stale attribution for ${key} (hash diverged)`,
        );
        this.fileAttributions.delete(key);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Prompt counting
  // プロンプト回数のカウント
  // -----------------------------------------------------------------------

  incrementPromptCount(): void {
    this.promptCount++;
  }

  getPromptCount(): number {
    return this.promptCount;
  }

  /** Prompts since last commit (for "N-shotted" display). （前回コミット以降のプロンプト数。"N-shotted" 表示用。） */
  getPromptsSinceLastCommit(): number {
    return this.promptCount - this.promptCountAtLastCommit;
  }

  // -----------------------------------------------------------------------
  // Querying
  // 照会（状態を問い合わせる処理）
  // -----------------------------------------------------------------------

  // 【補足】内部状態を外から書き換えられないよう、Map も各値も複製して返す（防御的コピー）。
  getAttributions(): Map<string, FileAttribution> {
    const copy = new Map<string, FileAttribution>();
    for (const [k, v] of this.fileAttributions) {
      copy.set(k, { ...v });
    }
    return copy;
  }

  getFileAttribution(filePath: string): FileAttribution | undefined {
    // Canonicalise so callers don't have to know about the realpath
    // normalization happening inside `recordEdit`.
    // 呼び出し元が `recordEdit` 内部で行われる realpath 正規化を意識しなくて済むよう、ここでも正規化する。
    const attr = this.fileAttributions.get(realpathOrSelf(filePath));
    return attr ? { ...attr } : undefined;
  }

  hasAttributions(): boolean {
    return this.fileAttributions.size > 0;
  }

  getSurface(): string {
    return this.surface;
  }

  /**
   * Clear file attribution data. Called after commit (success or failure).
   *
   * 日本語
   * ファイルの帰属データを消去する。コミット後（成功・失敗いずれでも）に呼ばれる。
   * @param commitSucceeded If true, also updates the "at last commit"
   *   counters so getPromptsSinceLastCommit() resets to 0.
   *   （true なら「前回コミット時点」のカウンターも更新し、getPromptsSinceLastCommit() が 0 に戻るようにする。）
   */
  clearAttributions(commitSucceeded: boolean = true): void {
    if (commitSucceeded) {
      this.promptCountAtLastCommit = this.promptCount;
    }
    this.fileAttributions.clear();
  }

  /**
   * Clear attribution data for the specific files that just landed in
   * a commit, leaving entries for files the user *didn't* include
   * (partial commits, `git add A && git commit -m "..."`) intact so
   * they're still credited on a later commit. Snapshots prompt
   * counters since a commit did succeed.
   *
   * Inputs must already be canonical absolute paths. The caller
   * should resolve repo-relative diff entries against a canonical
   * (realpath'd) repo root rather than realpathing each leaf — at
   * cleanup time the leaf for a just-deleted file no longer exists,
   * so per-leaf `fs.realpathSync` would fail and fall back to a
   * non-canonical path that misses the stored canonical key.
   *
   * 日本語
   * 直前のコミットに入った特定のファイルの帰属データだけを消去し、ユーザーがコミットに*含めなかった*
   * ファイル（部分コミット、`git add A && git commit -m "..."`）のエントリーはそのまま残して、
   * 後のコミットで計上されるようにする。コミット自体は成功しているので、プロンプトカウンターも記録し直す。
   *
   * 入力はすでに正規化済みの絶対パスでなければならない。呼び出し元は、末端ごとに realpath するのではなく、
   * リポジトリ相対の差分エントリーを正規化済み（realpath 済み）のリポジトリルートに対して解決すべきである —
   * 後始末の時点では削除されたばかりのファイルの末端はもう存在しないので、末端ごとの `fs.realpathSync` は
   * 失敗し、保存済みの正規化キーに当たらない非正規パスにフォールバックしてしまう。
   */
  clearAttributedFiles(committedAbsolutePaths: Set<string>): void {
    this.promptCountAtLastCommit = this.promptCount;
    for (const p of committedAbsolutePaths) {
      this.fileAttributions.delete(p);
    }
  }

  /**
   * Snapshot the prompt counter as the new "last commit" without
   * clearing per-file attribution. Used when a commit landed but we
   * can't reliably determine which files were in it (multi-commit
   * chain we won't write a note for, attribution toggle off, diff
   * analysis failed). Wholesale-clearing in those branches would
   * silently wipe pending AI edits for *unrelated* files the user
   * didn't stage — a worse failure mode than the small risk of
   * stale per-file state for files that did just land.
   *
   * 日本語
   * ファイルごとの帰属は消さずに、プロンプトカウンターだけを新たな「前回コミット」として記録する。
   * コミットは行われたが、どのファイルが含まれていたか確実に判定できない場合（ノートを書かない複数コミットの
   * 連続、帰属機能がオフ、差分解析の失敗）に使う。これらの分岐で一括消去すると、ユーザーがステージしていない
   * *無関係な*ファイルへの保留中の AI 編集まで黙って消してしまう — それは、コミットされたばかりのファイルに
   * 古い状態が残る小さなリスクよりも悪い失敗である。
   */
  noteCommitWithoutClearing(): void {
    this.promptCountAtLastCommit = this.promptCount;
  }

  /**
   * Resolve a set of repo-relative file paths to the canonical absolute
   * keys actually stored in the attribution map. Used by cleanup to
   * partial-clear only the files that just landed in a commit.
   *
   * Matching by walking `fileAttributions` (instead of resolving each
   * relative path with `path.resolve` + `fs.realpathSync`) is the only
   * approach that handles all of: deleted files (where realpathSync
   * throws), intermediate-symlink directories (where path.resolve only
   * canonicalises the base), and renamed files (where the diff-time
   * relative path differs from the recordEdit-time absolute path —
   * still no match here, that's a rename-tracking concern handled
   * separately). Each tracked key is canonical (recordEdit ran it
   * through `realpathOrSelf`), so its computed relative form against
   * the canonical repo root is what generateNotePayload uses too.
   *
   * 日本語
   * リポジトリ相対のファイルパスの集合を、帰属マップに実際に保存されている正規化済み絶対パスのキーに変換する。
   * 後始末処理が、コミットに入ったファイルだけを部分的に消去するために使う。
   *
   * 各相対パスを `path.resolve` + `fs.realpathSync` で解決するのではなく `fileAttributions` を走査して
   * 照合する方式だけが、次のすべてに対応できる: 削除済みファイル（realpathSync が例外を投げる）、
   * 途中のディレクトリがシンボリックリンクの場合（path.resolve は基点しか正規化しない）、リネームされた
   * ファイル（差分時の相対パスが recordEdit 時の絶対パスと異なる — ここではやはり一致しないが、
   * それは別途扱うリネーム追跡の問題）。追跡中の各キーは正規化済み（recordEdit が `realpathOrSelf` を通した）
   * なので、正規化済みリポジトリルートに対して計算した相対形式は、generateNotePayload が使うものと同じになる。
   */
  matchCommittedFiles(
    relativeFiles: Iterable<string>,
    canonicalRepoRoot: string,
  ): Set<string> {
    const wanted = new Set(relativeFiles);
    const matched = new Set<string>();
    for (const key of this.fileAttributions.keys()) {
      const rel = path
        .relative(canonicalRepoRoot, key)
        .split(path.sep)
        .join('/');
      if (wanted.has(rel)) {
        matched.add(key);
      }
    }
    return matched;
  }

  /**
   * Move pending attribution across git renames before matching committed files.
   *
   * `recordEdit` stores attribution by canonical absolute path at edit time.
   * If the user later commits `git mv old.ts new.ts`, git reports the committed
   * file as `new.ts` while our map is still keyed by `old.ts`. Without moving
   * the key first, the note either misses the AI-authored rename entirely or
   * treats the old path as a deletion depending on diff settings.
   *
   * 日本語
   * コミット済みファイルとの照合の前に、git のリネームに合わせて保留中の帰属情報を移動する。
   *
   * `recordEdit` は編集時点の正規化済み絶対パスで帰属を保存する。その後ユーザーが `git mv old.ts new.ts` を
   * コミットすると、git はコミットされたファイルを `new.ts` と報告するが、マップのキーは `old.ts` のままである。
   * 先にキーを移さないと、ノートは AI が作ったリネームを完全に見落とすか、差分設定によっては旧パスを
   * 削除として扱ってしまう。
   */
  applyCommittedRenames(
    renamedFiles: ReadonlyMap<string, string>,
    canonicalRepoRoot: string,
  ): void {
    if (renamedFiles.size === 0) return;

    // Build the new-key path using POSIX semantics so the joined
    // string matches `git diff --name-only` output (which is always
    // forward-slash) and isn't subject to `path.win32.join`'s
    // backslash conversion. `realpathOrSelf` is what canonicalises
    // back to the platform's actual storage form: on Windows it
    // calls `fs.realpathSync` which accepts mixed slashes and returns
    // backslash form, matching what `recordEdit` stored.
    // 新しいキーのパスは POSIX の規則で組み立てる。こうすれば連結した文字列が `git diff --name-only` の出力
    // （常にスラッシュ区切り）と一致し、`path.win32.join` によるバックスラッシュ変換の影響を受けない。
    // プラットフォーム本来の保存形式へ正規化し直すのは `realpathOrSelf` の役目: Windows では
    // `fs.realpathSync` を呼び、混在したスラッシュを受け付けてバックスラッシュ形式を返すので、
    // `recordEdit` が保存したものと一致する。
    // 【補足】ループ中に Map を書き換えるため、`[...entries()]` で先に配列へコピーしてから走査している。
    const posixRepoRoot = canonicalRepoRoot.split(path.sep).join('/');
    for (const [key, attr] of [...this.fileAttributions.entries()]) {
      const rel = path
        .relative(canonicalRepoRoot, key)
        .split(path.sep)
        .join('/');
      const renamedRel = renamedFiles.get(rel);
      if (!renamedRel) continue;

      const renamedAbs = realpathOrSelf(
        path.posix.join(posixRepoRoot, renamedRel),
      );
      if (renamedAbs === key) continue;

      const existing = this.fileAttributions.get(renamedAbs);
      if (existing) {
        this.fileAttributions.set(renamedAbs, {
          aiContribution: existing.aiContribution + attr.aiContribution,
          aiCreated: existing.aiCreated || attr.aiCreated,
          // Prefer the destination hash: if AI edited after the rename,
          // that entry reflects the freshest post-write content.
          // 移動先のハッシュを優先する: リネーム後に AI が編集していれば、そのエントリーが最新の書き込み後の内容を反映している。
          contentHash: existing.contentHash || attr.contentHash,
        });
      } else {
        this.fileAttributions.set(renamedAbs, { ...attr });
      }
      this.fileAttributions.delete(key);
    }
  }

  // -----------------------------------------------------------------------
  // Snapshot / restore (session persistence)
  // スナップショット／復元（セッションの永続化）
  // -----------------------------------------------------------------------

  /** Serialize current state for session persistence. （セッション永続化のために現在の状態をシリアライズする。） */
  // 【補足】core/client.ts がセッション記録時に呼ぶ。
  toSnapshot(): AttributionSnapshot {
    const fileStates: Record<string, FileAttribution> = {};
    for (const [k, v] of this.fileAttributions) {
      fileStates[k] = { ...v };
    }
    return {
      type: 'attribution-snapshot',
      version: ATTRIBUTION_SNAPSHOT_VERSION,
      surface: this.surface,
      fileStates,
      promptCount: this.promptCount,
      promptCountAtLastCommit: this.promptCountAtLastCommit,
    };
  }

  /** Restore state from a persisted snapshot. （永続化されたスナップショットから状態を復元する。） */
  // 【補足】core/client.ts と config/config.ts のセッション再開処理から呼ばれる。
  // 検証の順序: 外枠の形 → バージョン → surface → カウンター → fileStates の各エントリー。
  restoreFromSnapshot(snapshot: AttributionSnapshot): void {
    // The resume-time caller (client.ts) passes `snapshot` as a
    // structural cast from `unknown`, so its TS-typed shape is only
    // a hint — the actual runtime value can be anything (corrupted
    // JSONL line, hand-edited session file, schema drift). Bail to
    // a clean reset on any envelope-level shape mismatch:
    //   - non-object / null / array
    //   - wrong `type` discriminator
    //   - non-numeric `version` (after the `version ?? 1` default)
    //   - non-object `fileStates`
    // Per-field coercion (sanitiseAttribution etc.) handles damage
    // INSIDE a structurally valid snapshot; this gate stops a
    // wholesale-wrong payload from polluting fileAttributions with
    // garbage keys before per-field validation can run.
    //
    // 日本語
    // 再開時の呼び出し元（client.ts）は `snapshot` を `unknown` からの構造的なキャストで渡すので、TS 上の型は
    // ヒントにすぎない — 実行時の値は何でもあり得る（壊れた JSONL 行、手で編集したセッションファイル、
    // スキーマのずれ）。外枠の形が合わなければ、きれいな初期状態にリセットして終える:
    //   - オブジェクトでない／null／配列
    //   - `type` の判別子が違う
    //   - （`version ?? 1` の既定値適用後に）`version` が数値でない
    //   - `fileStates` がオブジェクトでない
    // フィールド単位の変換（sanitiseAttribution など）は、構造的に正しいスナップショットの*内部*の損傷を扱う。
    // この関門は、フィールド単位の検証が走る前に、まるごと誤ったペイロードがゴミのキーで fileAttributions を
    // 汚すのを止める。
    // 【補足】`v is Record<string, unknown>` は型ガード（type predicate）。true を返すと、呼び出し後の
    // コード内で v がその型として扱われる（Java の instanceof 後の自動キャストに近い）。
    const isPlainObject = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    const looksLikeSnapshot =
      isPlainObject(snapshot) &&
      (snapshot as Record<string, unknown>)['type'] === 'attribution-snapshot';
    if (!looksLikeSnapshot) {
      this.fileAttributions.clear();
      this.surface = getClientSurface();
      this.promptCount = 0;
      this.promptCountAtLastCommit = 0;
      return;
    }
    // Future schema bumps land here. Treat absent `version` as 1
    // (the schema in production at the time this field was added) so
    // existing on-disk snapshots restore cleanly.
    // 将来のスキーマ変更はここで扱う。`version` が無い場合は 1（このフィールド追加時点で本番稼働していたスキーマ）
    // とみなし、既存のディスク上のスナップショットが問題なく復元できるようにする。
    const snapshotVersion = snapshot.version ?? 1;
    if (snapshotVersion !== ATTRIBUTION_SNAPSHOT_VERSION) {
      // Don't trust a stale shape — its fields may have moved or
      // changed semantics. Reset to a fresh state rather than
      // splice incompatible data.
      // 古い形は信用しない — フィールドが移動したり意味が変わったりしているかもしれない。
      // 互換性のないデータを継ぎ合わせるより、新しい状態にリセットする。
      this.fileAttributions.clear();
      this.surface = getClientSurface();
      this.promptCount = 0;
      this.promptCountAtLastCommit = 0;
      return;
    }

    // `surface` is embedded verbatim in the git-notes payload and used
    // as a Map/Record key downstream. A corrupted snapshot with a
    // non-string value (e.g. `{}`, `42`, `null`) would coerce into
    // strings like `[object Object]` and break the payload shape.
    // Fall back to the current client surface when the stored value
    // isn't a string.
    // `surface` は git notes のペイロードにそのまま埋め込まれ、下流では Map/Record のキーとして使われる。
    // 壊れたスナップショットで文字列以外の値（`{}`、`42`、`null` など）だと `[object Object]` のような
    // 文字列に変換され、ペイロードの形が崩れる。保存値が文字列でなければ現在のクライアントの surface にフォールバックする。
    this.surface =
      typeof snapshot.surface === 'string' && snapshot.surface.length > 0
        ? snapshot.surface
        : getClientSurface();
    // A corrupted or partially-written snapshot can leave numeric
    // counters as `undefined`; without coercion, downstream
    // `Math.min(undefined, n)` produces NaN that flows into the
    // git-notes payload. Coerce per-field with a typed default.
    // 壊れた、または書きかけのスナップショットでは数値カウンターが `undefined` のことがある。変換しないと
    // 下流の `Math.min(undefined, n)` が NaN を生み、git notes のペイロードに流れ込む。
    // フィールドごとに型に合った既定値で変換する。
    this.promptCount = sanitiseCount(snapshot.promptCount);
    this.promptCountAtLastCommit = sanitiseCount(
      snapshot.promptCountAtLastCommit,
    );
    // Enforce the invariant `atLastCommit <= total`: a corrupted /
    // partially-written snapshot with the inverse would surface a
    // negative `getPromptsSinceLastCommit()` and propagate as a
    // "(-3)-shotted" trailer into PR descriptions.
    // 不変条件 `atLastCommit <= total` を強制する: 逆転した壊れた／書きかけのスナップショットだと
    // `getPromptsSinceLastCommit()` が負になり、"(-3)-shotted" のようなトレーラーとして PR の説明文に広がってしまう。
    if (this.promptCountAtLastCommit > this.promptCount) {
      this.promptCountAtLastCommit = this.promptCount;
    }

    this.fileAttributions.clear();
    // Reject a corrupted `fileStates` (e.g. an array, a string, or
    // null) before iterating: `Object.entries(<array>)` would happily
    // produce `[index, value]` pairs and seed fileAttributions with
    // numeric-string keys.
    // 走査する前に壊れた `fileStates`（配列、文字列、null など）を弾く: `Object.entries(<配列>)` は
    // 平然と `[index, value]` の組を生成し、数字文字列のキーで fileAttributions を埋めてしまう。
    const fileStates = isPlainObject(snapshot.fileStates)
      ? snapshot.fileStates
      : {};
    for (const [k, v] of Object.entries(fileStates)) {
      // Re-canonicalise on restore so old snapshots (written before
      // recordEdit started running keys through realpath) end up
      // with the same shape as newly-recorded entries. If both the
      // symlinked and canonical forms were stored under separate
      // keys (e.g. a session straddling the canonicalisation fix),
      // collapsing them onto the same canonical key MUST merge their
      // attribution rather than overwrite — otherwise the second
      // entry to land wins and the AI's accumulated contribution from
      // the first form is silently dropped.
      // 復元時にも正規化し直し、古いスナップショット（recordEdit がキーを realpath に通すようになる前に
      // 書かれたもの）も新しく記録されたエントリーと同じ形にする。シンボリックリンク形式と正規化形式の両方が
      // 別々のキーで保存されていた場合（正規化修正をまたいだセッションなど）、同じ正規化キーにまとめる際は
      // 上書きではなく*必ず*帰属をマージする — さもないと後から来たエントリーが勝ち、最初の形式で累積した
      // AI の貢献が黙って失われる。
      const canonicalKey = realpathOrSelf(k);
      const incoming = sanitiseAttribution(v);
      const existing = this.fileAttributions.get(canonicalKey);
      if (existing) {
        // Sum aiContribution and OR aiCreated. Pick the
        // most-recently-recorded contentHash (incoming wins) so
        // post-restore divergence checks compare against the freshest
        // hash; an old form's stale hash would force unnecessary
        // resets on the next recordEdit.
        // aiContribution は合計し、aiCreated は OR を取る。contentHash は最も新しく記録されたもの
        // （incoming 側）を選び、復元後の乖離チェックが最新のハッシュと比較するようにする。古い形式の
        // 古いハッシュだと、次の recordEdit で不要なリセットを強いてしまう。
        this.fileAttributions.set(canonicalKey, {
          aiContribution: existing.aiContribution + incoming.aiContribution,
          aiCreated: existing.aiCreated || incoming.aiCreated,
          contentHash: incoming.contentHash || existing.contentHash,
        });
      } else {
        this.fileAttributions.set(canonicalKey, incoming);
      }
    }
  }

  // -----------------------------------------------------------------------
  // Payload generation
  // ペイロード生成
  // -----------------------------------------------------------------------

  /**
   * Generate the git notes JSON payload by combining tracked AI contributions
   * with staged file information from git.
   *
   * 日本語
   * 追跡している AI の貢献と、git から得たステージ済みファイル情報を組み合わせて、git notes 用の JSON
   * ペイロードを生成する。
   * 【補足】手順:
   *   1. generator 名をサニタイズ。
   *   2. 追跡中の絶対パスを、正規化したリポジトリルートからの相対パス（'/' 区切り）に変換した検索表を作る。
   *   3. コミット対象ファイルごとに: 自動生成ファイルは除外リストへ、追跡ありなら AI 分を差分サイズで頭打ちにし
   *      残りを人間分、追跡なし（削除含む）なら全量を人間分とする。
   *   4. 全体の割合と surface 別内訳を計算して返す。
   */
  generateNotePayload(
    stagedInfo: StagedFileInfo,
    baseDir: string,
    generatorName?: string,
  ): CommitAttributionNote {
    const generator = sanitizeModelName(
      generatorName ?? SANITIZED_GENERATOR_NAME,
    );

    const files: Record<string, FileAttributionDetail> = {};
    const excludedGenerated: string[] = [];
    let excludedGeneratedCount = 0;
    const surfaceCounts: Record<string, number> = {};
    let totalAiChars = 0;
    let totalHumanChars = 0;

    // Build lookup: relative path → tracked AI contribution. Keys in
    // `fileAttributions` are already canonical (recordEdit runs them
    // through realpath); we only need to canonicalise `baseDir`,
    // which comes from `git rev-parse --show-toplevel` and may be a
    // symlink (e.g. macOS `/var` → `/private/var`). Without that
    // canonicalisation `path.relative` would produce a `../...` key
    // that never matches the diff output. Normalize separators to
    // forward slashes so git paths line up on Windows.
    // 検索表を作る: 相対パス → 追跡中の AI 貢献。`fileAttributions` のキーはすでに正規化済み
    // （recordEdit が realpath に通している）なので、正規化が必要なのは `baseDir` だけ。これは
    // `git rev-parse --show-toplevel` から来ており、シンボリックリンクのことがある（macOS の `/var` → `/private/var` など）。
    // 正規化しないと `path.relative` が差分出力と決して一致しない `../...` 形式のキーを生成してしまう。
    // Windows でも git のパスと揃うよう、区切り文字をスラッシュに正規化する。
    const canonicalBase = realpathOrSelf(baseDir);
    const aiLookup = new Map<string, FileAttribution>();
    for (const [absPath, attr] of this.fileAttributions) {
      const rel = path
        .relative(canonicalBase, absPath)
        .split(path.sep)
        .join('/');
      aiLookup.set(rel, attr);
    }

    for (const relFile of stagedInfo.files) {
      if (isGeneratedFile(relFile)) {
        excludedGeneratedCount++;
        // Cap the sample so a commit churning thousands of `dist/`
        // artifacts can't blow past the 30 KB note budget.
        // サンプル数に上限を設け、何千もの `dist/` 成果物を変更するコミットでも 30KB のノート予算を超えないようにする。
        if (excludedGenerated.length < MAX_EXCLUDED_GENERATED_SAMPLE) {
          excludedGenerated.push(relFile);
        }
        continue;
      }

      const tracked = aiLookup.get(relFile);
      const diffSize = stagedInfo.diffSizes.get(relFile) ?? 0;
      const isDeleted = stagedInfo.deletedFiles.has(relFile);

      let aiChars: number;
      let humanChars: number;

      if (tracked) {
        // Clamp aiChars to diffSize so aiChars+humanChars stays
        // consistent with the committed change magnitude derived from
        // `git diff --numstat`. Without this, cases where
        // tracked.aiContribution exceeds the committed change size
        // can leave aiChars > diffSize: humanChars then snaps to 0
        // but aiChars stays large, inflating the per-file total
        // beyond what was committed.
        // aiChars を diffSize で頭打ちにし、aiChars+humanChars が `git diff --numstat` から導いた
        // コミット済み変更量と整合するようにする。これが無いと、tracked.aiContribution がコミット済みの
        // 変更量を超えるケースで aiChars > diffSize となり、humanChars は 0 に張り付くが aiChars は大きいままで、
        // ファイルごとの合計が実際にコミットされた量を超えて膨らんでしまう。
        aiChars = Math.min(tracked.aiContribution, diffSize);
        humanChars = Math.max(0, diffSize - aiChars);
      } else if (isDeleted) {
        // Deleted files with no AI tracking are attributed entirely to
        // the human. diffSize comes from `git diff --numstat` so empty
        // deletions legitimately have diffSize=0 — a magic fallback
        // would only inflate totals.
        // AI の追跡が無い削除済みファイルは、全量を人間に帰属させる。diffSize は `git diff --numstat` から
        // 来るので、空ファイルの削除は正当に diffSize=0 になる — 魔法の代替値を入れても合計を水増しするだけ。
        aiChars = 0;
        humanChars = diffSize;
      } else {
        aiChars = 0;
        humanChars = diffSize;
      }

      const total = aiChars + humanChars;
      const percent = total > 0 ? Math.round((aiChars / total) * 100) : 0;

      files[relFile] = { aiChars, humanChars, percent, surface: this.surface };
      totalAiChars += aiChars;
      totalHumanChars += humanChars;
      surfaceCounts[this.surface] =
        (surfaceCounts[this.surface] ?? 0) + aiChars;
    }

    const totalChars = totalAiChars + totalHumanChars;
    const aiPercent =
      totalChars > 0 ? Math.round((totalAiChars / totalChars) * 100) : 0;

    // Surface breakdown
    // 利用面（surface）ごとの内訳
    const surfaceBreakdown: Record<
      string,
      { aiChars: number; percent: number }
    > = {};
    for (const [surf, chars] of Object.entries(surfaceCounts)) {
      surfaceBreakdown[surf] = {
        aiChars: chars,
        percent: totalChars > 0 ? Math.round((chars / totalChars) * 100) : 0,
      };
    }

    return {
      version: 1,
      generator,
      files,
      summary: {
        aiPercent,
        aiChars: totalAiChars,
        humanChars: totalHumanChars,
        totalFilesTouched: Object.keys(files).length,
        surfaces: [this.surface],
      },
      surfaceBreakdown,
      excludedGenerated,
      excludedGeneratedCount,
      promptCount: this.getPromptsSinceLastCommit(),
    };
  }
}

// ---------------------------------------------------------------------------
// Character contribution calculation (Claude's prefix/suffix algorithm)
// 文字単位の貢献量の計算（Claude の接頭辞／接尾辞アルゴリズム）
// ---------------------------------------------------------------------------

/**
 * Compute the character contribution for a file modification.
 * Uses common prefix/suffix matching to find the actual changed region,
 * then returns the larger of the old/new changed lengths.
 *
 * 日本語
 * ファイル変更 1 回分の文字単位の貢献量を計算する。
 * 共通の接頭辞／接尾辞の一致から実際に変更された領域を見つけ、旧／新の変更部分の長さのうち大きい方を返す。
 * 【補足】例: old="abcXYZdef", new="abc12def" → 共通接頭辞 "abc"(3)・共通接尾辞 "def"(3)、
 * 変更部分は旧 "XYZ"(3) と新 "12"(2) なので 3 を返す。どちらかが空なら、もう一方の全長を返す。
 * 完全な diff（LCS）ではないため、離れた 2 か所を変更すると間の未変更部分も数えられる（近似値）。
 */
export function computeCharContribution(
  oldContent: string,
  newContent: string,
): number {
  if (oldContent === '' || newContent === '') {
    return oldContent === '' ? newContent.length : oldContent.length;
  }

  const minLen = Math.min(oldContent.length, newContent.length);
  let prefixEnd = 0;
  while (
    prefixEnd < minLen &&
    oldContent[prefixEnd] === newContent[prefixEnd]
  ) {
    prefixEnd++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixEnd &&
    oldContent[oldContent.length - 1 - suffixLen] ===
      newContent[newContent.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const oldChangedLen = oldContent.length - prefixEnd - suffixLen;
  const newChangedLen = newContent.length - prefixEnd - suffixLen;
  return Math.max(oldChangedLen, newChangedLen);
}
