/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Parse a unified diff and partition it into review chunks.
//
// Why this exists: /review used to hand each review agent the diff *command*
// (`git diff main...HEAD`) and let the agent run it. At the time, Shell tool
// output used its 30 000-character trigger as the preview budget and split it
// head-1/5 / tail-4/5, so on a large PR every agent saw a few hundred lines off
// the top of the first file plus the tail of the last file, and nothing in
// between. Shell now keeps the 30 000-character trigger but returns an even
// smaller model preview. The rest of the diff is still replaced by a
// `[CONTENT TRUNCATED]` marker, so direct execution cannot provide complete
// review coverage regardless of the number of agents.
//
// Instead the diff is written to a file (`read_file` paginates by
// offset/limit and is exempt from the char cap) and partitioned here into
// contiguous line ranges. Each agent is handed one range and is accountable
// for it. The chunks tile the diff exactly, so the orchestrator can assert
// that every line was assigned to some agent.
//
// 日本語
// unified diff を解析し、レビュー用のチャンク（chunk）に分割する。
//
// このモジュールがある理由: 以前の /review は各レビューエージェントに差分の
// *コマンド*（`git diff main...HEAD`）を渡し、エージェント自身に実行させていた。
// 当時の Shell ツール出力は 30 000 文字のしきい値をプレビュー上限として使い、
// 先頭 1/5・末尾 4/5 に分けていたため、大きな PR では各エージェントが最初の
// ファイルの冒頭数百行と最後のファイルの末尾しか見られず、その間は何も見えなかった。
// 現在の Shell も 30 000 文字のしきい値は同じだが、モデルに返すプレビューはさらに
// 小さい。残りは `[CONTENT TRUNCATED]` マーカーに置き換わるので、エージェントを
// 何体増やしてもコマンドの直接実行では完全なレビュー網羅は得られない。
//
// そこで差分をファイルに書き出し（`read_file` は offset/limit でページ送りでき、
// 文字数上限の対象外）、ここで連続した行範囲に分割する。各エージェントは 1 つの
// 範囲を受け持ち、その範囲に責任を負う。チャンクは差分を隙間なく重複なく覆う
// （tile する）ので、オーケストレーター（orchestrator）は全行がどこかのエージェントに
// 割り当てられたことを検証できる。

// 【補足】このファイルの役割: /review コマンドの差分解析と分割計画の中核。
// - parseDiff(): unified diff をファイル単位（DiffFile）とハンク単位（DiffHunk）に解析する。
// - planChunks()/buildDiffPlan(): 行数・文字数の予算内でチャンク（DiffChunk）に分割した計画（DiffPlan）を作る。
// - sliceDiffByLines(): 取得済み差分からファイル節をバイト単位で切り出す。
// 主な呼び出し元: packages/cli/src/commands/review/plan-diff.ts（計画の生成）、
// fetch-pr.ts / capture-local.ts（差分取得後に buildDiffPlan を呼ぶ）、lib/anchors.ts・
// lib/narrow-diff.ts・lib/docs-nav-profile.ts（parseDiff の利用）、lib/coverage.ts と
// agent-prompt.ts（chunkIdsProblem の利用）。

import { unquoteCStylePath } from '@qwen-code/qwen-code-core';

/** A single `@@` hunk. All line numbers are 1-based and inclusive. （`@@` で始まる 1 つのハンク。行番号はすべて 1 始まりで両端を含む。） */
export interface DiffHunk {
  /** Range within the diff FILE (what `read_file` offset/limit addresses). （差分ファイル内での範囲。`read_file` の offset/limit が指す位置。） */
  diffStart: number;
  diffEnd: number;
  /** Range within the post-change ("+") side of the source file. （ソースファイルの変更後（"+" 側）での範囲。） */
  newStart: number;
  newEnd: number;
  /**
   * How many lines the hunk occupies on the new side. Zero for a pure deletion
   * (`@@ -3,4 +2,0 @@`): the range is then empty and no RIGHT-side inline
   * comment can be anchored inside it. GitHub answers such an anchor with a 422
   * that sinks the entire review.
   *
   * 日本語
   * 新しい側でハンクが占める行数。純粋な削除（`@@ -3,4 +2,0 @@`）では 0 になり、
   * 範囲は空なので RIGHT 側のインラインコメントをそこに付けられない。GitHub は
   * そのようなアンカーに 422 を返し、レビュー投稿全体が失敗する。
   */
  newCount: number;
}

/**
 * What kind of code a path holds.
 *
 * The distinction drives how much reviewer attention the file is worth. Across
 * the last 40 merged PRs in this repo the median diff is 41% test code and a
 * third of PRs are more than half tests, so a topology chosen from raw diff
 * size spends most of its reviewers on the least risky lines.
 *
 * 日本語
 * パスがどの種類のコードを持つか。
 *
 * この区別で、そのファイルにどれだけレビューの注意を割くかが決まる。このリポジトリで
 * 直近にマージされた 40 件の PR では差分の中央値の 41% がテストコードで、PR の 3 分の 1
 * は半分以上がテストだった。生の差分サイズだけでレビュー構成（topology）を決めると、
 * 最もリスクの低い行に大半のレビュアーを費やしてしまう。
 * 【補足】TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割を持つ（実行時は単なる文字列）。
 */
export type PathKind = 'source' | 'test' | 'generated' | 'docs';

// 【補足】テストファイルと判定するパスの正規表現（__tests__ 等のディレクトリ、*.test.ts、
// Go/Python/Ruby のテスト命名規約、Java 風の src/test/ など）。
const TEST_RE =
  /(^|\/)(__tests__|__snapshots__|__mocks__|tests?|spec|integration-tests|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|(^|\/)src\/test\//;

// 【補足】自動生成物と判定するパス（ロックファイル、スナップショット、minify 済みファイル、
// dist/build/vendor/node_modules 配下）。classifyPath() でテスト判定より先に評価される。
const GENERATED_RE =
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock(b)?|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock|NOTICES\.txt)$|\.snap$|\.min\.(js|css)$|(^|\/)(dist|build|vendor|node_modules)\//;

/**
 * Prose: a documentation file extension, either under a documentation
 * directory at any depth or at the repository root.
 *
 * Both halves matter. A bare directory match calls `website/src/App.tsx`
 * documentation, and it is executable code. A root-only match calls
 * `packages/cua-driver/docs/tool-output-format.md` source, and it is prose.
 *
 * Markdown *inside a source tree* stays `source`: this repo's bundled skill
 * prompts are `packages/core/src/skills/**\/SKILL.md`, and they are executable
 * behaviour. Only the topology gate cares — chunk agents cover every line
 * either way.
 *
 * 日本語
 * 文書（prose）: 文書用の拡張子を持ち、任意の深さの文書ディレクトリ配下にあるか、
 * リポジトリ直下にあるもの。
 *
 * 両方の条件が必要。ディレクトリだけで判定すると `website/src/App.tsx` まで文書扱いに
 * なるが、これは実行されるコードである。直下だけで判定すると
 * `packages/cua-driver/docs/tool-output-format.md` がソース扱いになるが、これは文書である。
 *
 * *ソースツリー内の* Markdown は `source` のままにする。このリポジトリに同梱される
 * スキルのプロンプトは `packages/core/src/skills/**\/SKILL.md` にあり、実行時の振る舞いを
 * 決めるからである。この区別を気にするのはレビュー構成のゲートだけで、チャンク担当の
 * エージェントはどちらにせよ全行を確認する。
 */
const DOCS_EXT = String.raw`\.(md|mdx|rst|txt|adoc)$`;
const DOCS_RE = new RegExp(
  `(^|/)(docs|doc|documentation|website)/.*${DOCS_EXT}` + `|^[^/]+${DOCS_EXT}`,
);

/**
 * Classify a repo-relative path. Order matters: a generated snapshot under a
 * `__snapshots__/` directory is generated, not a test worth reading.
 *
 * 日本語
 * リポジトリ相対パスを分類する。判定順序が重要で、`__snapshots__/` 配下の
 * 自動生成スナップショットは、読む価値のあるテストではなく生成物として扱う。
 */
export function classifyPath(path: string): PathKind {
  if (GENERATED_RE.test(path)) return 'generated';
  if (TEST_RE.test(path)) return 'test';
  if (DOCS_RE.test(path)) return 'docs';
  return 'source';
}

/**
 * The vocabulary of a wrapping type's name — a cache, proxy, decorator,
 * adapter, delegate, facade. The roster's Agent 1e gate keys on it
 * (`hasWrapperTypes`), so the signal is computed here, where the diff's lines
 * are already walking past.
 *
 * Case-insensitive SUBSTRING, not word-boundary: a wrapping type is usually
 * PascalCase (`CachedModelProvider`, `RetryDecorator`), and camelCase carries
 * no word boundary between the words, so `\bwrapper\b` would miss exactly the
 * names the gate exists for. Bare `cache` is deliberately out — too common an
 * ordinary identifier for the gate to stay a gate; `cached`/`caching` keep the
 * wrapping-type shapes (`CachedProvider`, `CachingLayer`).
 *
 * 日本語
 * 他の型を包む（wrapping）型の名前に使われる語彙 — cache、proxy、decorator、
 * adapter、delegate、facade。ロスター（roster）の Agent 1e のゲートはこれを手がかりにする
 * （`hasWrapperTypes`）ので、差分の各行をすでに走査しているここで信号を計算する。
 *
 * 単語境界ではなく大文字小文字を区別しない*部分一致*にする。ラッパー型はたいてい
 * PascalCase（`CachedModelProvider`、`RetryDecorator`）で、camelCase は単語の間に
 * 単語境界を持たないため、`\bwrapper\b` ではゲートが本来拾うべき名前をまさに見逃す。
 * 単独の `cache` はあえて外している。普通の識別子としてありふれすぎて、ゲートが
 * ゲートとして機能しなくなるためである。`cached`/`caching` はラッパー型らしい形
 * （`CachedProvider`、`CachingLayer`）を拾うために残す。
 */
export const WRAPPER_SIGNAL_RE =
  /(wrapper|proxy|decorator|adapter|delegate|facade|cached|caching)/i;

/** One file's section of the diff, from `diff --git` to the next one. （差分のうち 1 ファイル分の節。`diff --git` 行から次の `diff --git` 行の手前まで。） */
export interface DiffFile {
  /** New-side path, or the old path for a deletion. （新しい側のパス。削除の場合は古い側のパス。） */
  path: string;
  /**
   * Old-side path of a rename (`rename from` header) — absent otherwise.
   * The narrowing join keys a rename by BOTH paths: the two captures can
   * resolve the same move differently, and the new path alone does not say
   * whether they keyed the same change.
   *
   * 日本語
   * リネームの古い側のパス（`rename from` ヘッダー）。リネーム以外では存在しない。
   * 差分の絞り込み（narrowing）で照合する際はリネームを*両方の*パスで識別する。
   * 2 つの取得結果が同じ移動を異なる形で解決することがあり、新しいパスだけでは
   * 同じ変更を指しているか判断できないためである。
   * 【補足】`?:` はオプショナルプロパティ（存在しない場合は undefined）。
   */
  renameFrom?: string;
  /**
   * Security-relevant git file mode (`100755` executable, `120000` symlink,
   * `160000` submodule) observed in the section's diff header — absent for
   * ordinary `100644` files so non-special sections carry no extra field.
   *
   * 日本語
   * 差分ヘッダーで観測された、セキュリティ上意味のある git ファイルモード
   * （`100755` 実行可能、`120000` シンボリックリンク、`160000` サブモジュール）。
   * 通常の `100644` ファイルでは存在せず、特殊でない節に余分なフィールドを付けない。
   */
  mode?: '100755' | '120000' | '160000';
  kind: PathKind;
  /** Range within the diff FILE, covering header + all hunks. （差分ファイル内での範囲。ヘッダーと全ハンクを含む。） */
  diffStart: number;
  diffEnd: number;
  hunks: DiffHunk[];
  /**
   * New-side line ranges the PR actually **wrote** — the `+` lines, coalesced.
   *
   * Distinct from `hunks`, which also span the three context lines git prints
   * around every change. Telling a whole-file agent that a hunk's whole range
   * is "changed" would have it treat six untouched lines as new and report
   * defects that predate the PR. Anchor validation wants `hunks`; deciding
   * what is new wants this.
   *
   * 日本語
   * PR が実際に*書いた*新しい側の行範囲 — `+` 行を連続する範囲にまとめたもの。
   *
   * `hunks` とは別物である。`hunks` は git が各変更の前後に出力する 3 行の文脈行も
   * 含む。ファイル全体を見るエージェントにハンクの全範囲を「変更済み」と伝えると、
   * 触れていない 6 行を新規とみなし、PR 以前からある欠陥を指摘してしまう。
   * アンカーの検証には `hunks` を、何が新しいかの判断にはこちらを使う。
   */
  addedRanges: Array<{ start: number; end: number }>;
  addedLines: number;
  removedLines: number;
  /** True for `Binary files ... differ` sections (no hunks to review). （`Binary files ... differ` の節なら true。レビューするハンクはない。） */
  binary: boolean;
  /**
   * The path or an added line matched `WRAPPER_SIGNAL_RE` — the diff may add
   * or modify a wrapping type. A hint for the roster's 1e gate, not a verdict:
   * the gate fails safe, and the agent confirms (see `hasWrapperTypes`).
   *
   * 日本語
   * パスまたは追加行が `WRAPPER_SIGNAL_RE` に一致した — 差分がラッパー型を追加・変更
   * している可能性がある。ロスターの 1e ゲート向けのヒントであって判定ではない。
   * ゲートは安全側に倒れ、最終確認はエージェントが行う（`hasWrapperTypes` を参照）。
   */
  wrapperSignal: boolean;
}

/** A contiguous slice of the diff file assigned to exactly one agent. （ちょうど 1 体のエージェントに割り当てる、差分ファイルの連続した一部分。） */
export interface DiffChunk {
  /** 1-based, stable across a run. Used as the agent's coverage receipt id. （1 始まりで、1 回の実行中は変わらない。エージェントの網羅受領証（coverage receipt）の ID に使う。） */
  id: number;
  /** Range within the diff FILE, 1-based inclusive. （差分ファイル内での範囲。1 始まり・両端を含む。） */
  startLine: number;
  endLine: number;
  lines: number;
  /** Characters in the range. Above `READ_FILE_CHAR_CAP` one read truncates. （範囲内の文字数。`READ_FILE_CHAR_CAP` を超えると 1 回の読み取りでは切り詰められる。） */
  chars: number;
  /**
   * Longest single line in the range.
   *
   * Paging recovers a chunk that is merely long, because `read_file` takes a
   * line `offset`. It cannot recover a single *line* longer than the read cap:
   * every page starts at a line boundary, so the tail of that line is
   * unreachable. Such a chunk cannot honestly be receipted as fully reviewed.
   *
   * 日本語
   * 範囲内で最も長い 1 行の文字数。
   *
   * 単に長いだけのチャンクはページ送りで読み切れる（`read_file` は行単位の `offset` を
   * 受け取るため）。しかし読み取り上限より長い 1 *行*は読み切れない。どのページも
   * 行の境界から始まるので、その行の末尾には到達できない。そのようなチャンクを
   * 「すべてレビュー済み」と正直に受領することはできない。
   */
  maxLineChars: number;
  /**
   * True when this chunk is a single hunk that exceeds `maxChunkLines` or
   * `MAX_CHUNK_CHARS` and offered no safe interior boundary to split on. Such
   * a chunk stands alone: cutting it anywhere else would slice a function in
   * half, which is the failure mode chunking exists to prevent. An oversized
   * chunk may exceed one read's worth of characters, so its agent must page.
   *
   * 日本語
   * このチャンクが `maxChunkLines` または `MAX_CHUNK_CHARS` を超える単一ハンクで、
   * 内部に安全な分割境界がなかった場合に true。このようなチャンクは単独で扱う。
   * 他の場所で切ると関数を途中で分断してしまい、それこそチャンク分割が防ぎたい
   * 失敗だからである。サイズ超過のチャンクは 1 回の読み取り量を超え得るので、
   * 担当エージェントはページ送りして読む必要がある。
   */
  oversized: boolean;
  /** Which source files (and which of their lines) this chunk covers. （このチャンクがどのソースファイルの、どの行を覆うか。） */
  files: Array<{ path: string; newStart: number; newEnd: number }>;
}

/**
 * Why these chunk ids cannot key a review — or null when they can.
 *
 * One definition for everything keyed by `chunk-<id>`: coverage refuses a plan
 * whose ids it could never match (`readPlan`), and the prompt builder's batch
 * mode must refuse the SAME plan before writing a brief, record or block —
 * filtering there instead shrank the round, so `[13, "x", 15]` printed a
 * complete-looking two-auditor round with one territory silently gone.
 *
 * 日本語
 * これらのチャンク ID がレビューのキーとして使えない理由を返す。使えるなら null。
 *
 * `chunk-<id>` をキーにするものすべてに共通の定義。網羅確認（coverage）は一致させ
 * ようのない ID を持つ計画を拒否し（`readPlan`）、プロンプト生成のバッチモードも
 * ブリーフ・記録・ブロックを書く前に*同じ*計画を拒否しなければならない。以前は
 * そこで除外（フィルター）していたため一巡が縮み、`[13, "x", 15]` から、担当範囲が
 * 1 つ黙って消えたまま一見完全な 2 監査役（auditor）の一巡が出力されていた。
 * 【補足】引数が `readonly unknown[]` なのは、JSON から読んだ未検証の値をそのまま
 * 受けるため（unknown は any と違い、型を確認するまで操作できない）。
 */
export function chunkIdsProblem(ids: readonly unknown[]): string | null {
  if (ids.some((id) => !Number.isSafeInteger(id) || (id as number) < 1)) {
    return 'a chunk with no positive integer id';
  }
  if (new Set(ids).size !== ids.length) {
    return 'duplicate chunk ids';
  }
  return null;
}

// 【補足】buildDiffPlan() が返す差分計画全体。lib/report.ts がこれを元に計画レポートを組み立て、
// plan-diff.ts / capture-local.ts が stringifyPlanReport() で JSON として書き出す。
export interface DiffPlan {
  diffLines: number;
  diffChars: number;
  /**
   * Diff lines belonging to `source` files. This — not `diffLines` — is what
   * the review topology is chosen from: a change of 150 production lines that
   * ships 800 lines of new tests carries the review risk of a small change,
   * and deserves the many-lenses treatment rather than being carved into
   * territories where most territories are test code.
   *
   * 日本語
   * `source` ファイルに属する差分行数。レビュー構成を決めるのは `diffLines` ではなく
   * この値である。本番コード 150 行の変更に 800 行の新規テストが付いていても、
   * レビュー上のリスクは小さな変更と同じであり、大半がテストコードの担当範囲に
   * 細切れにするより、多数の観点（many-lenses）で見る扱いがふさわしい。
   */
  srcDiffLines: number;
  testDiffLines: number;
  generatedDiffLines: number;
  docsDiffLines: number;
  /**
   * Any file's path or added lines matched the wrapper vocabulary. Written
   * into the plan report so the roster's 1e gate reads one value everywhere;
   * only an explicit `false` keeps Agent 1e out of the roster (see
   * `hasWrapperTypes` — a plan an older CLI wrote carries no field, and an
   * absent signal must roster the check, not drop it).
   *
   * 日本語
   * いずれかのファイルのパスまたは追加行がラッパー語彙に一致した。計画レポートに
   * 書き込み、ロスターの 1e ゲートがどこでも同じ値を読むようにする。Agent 1e を
   * ロスターから外すのは明示的な `false` のときだけ（`hasWrapperTypes` を参照。古い
   * CLI が書いた計画にはこのフィールドがなく、信号がない場合はチェックを外さず
   * ロスターに入れなければならない）。
   */
  wrapperSignal: boolean;
  files: DiffFile[];
  chunks: DiffChunk[];
}

/** Default target size of a chunk, in diff lines. （チャンクの既定の目標サイズ（差分の行数）。） */
export const DEFAULT_MAX_CHUNK_LINES = 400;

/**
 * Hard ceiling on a chunk's size in characters.
 *
 * `read_file` truncates a single read at `truncateToolOutputThreshold`
 * (default 25 000 chars) and reports `isTruncated`. A chunk agent is told to
 * read its range in one call, so a chunk above that ceiling would come back
 * silently short — reintroducing, per-chunk, exactly the blind spot the plan
 * exists to remove. 400 lines of ordinary source stays near 16 000 chars, but
 * one minified or long-line file would blow past 25 000, so bound both.
 *
 * 日本語
 * チャンクの文字数の絶対上限。
 *
 * `read_file` は 1 回の読み取りを `truncateToolOutputThreshold`（既定 25 000 文字）で
 * 切り詰め、`isTruncated` を報告する。チャンク担当エージェントは自分の範囲を 1 回の
 * 呼び出しで読むよう指示されるので、この上限を超えるチャンクは黙って欠けた状態で
 * 返ってくる。計画が取り除くはずの死角を、チャンク単位で再び作ることになる。
 * 普通のソース 400 行なら 16 000 文字前後だが、minify 済みや長い行のファイルが 1 つ
 * あれば 25 000 を簡単に超えるので、行数と文字数の両方で制限する。
 * 【補足】`20_000` の `_` は数値区切り（numeric separator）で、Java の `20_000` と同じ。
 */
export const MAX_CHUNK_CHARS = 20_000;

/**
 * What one `read_file` call returns before it truncates and sets `isTruncated`
 * (`Config.getTruncateToolOutputThreshold()`, default 25 000).
 *
 * 日本語
 * `read_file` 1 回の呼び出しで、切り詰めて `isTruncated` を立てる前に返す文字数
 * （`Config.getTruncateToolOutputThreshold()`、既定 25 000）。
 */
export const READ_FILE_CHAR_CAP = 25_000;

// 【補足】ハンクヘッダー `@@ -旧開始,旧行数 +新開始,新行数 @@` の正規表現。行数は省略時 1。
// SPECIAL_MODE_* は実行権限・シンボリックリンク・サブモジュールのモードを拾うためのもの。
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SPECIAL_MODE_HEADER_RE =
  /^(?:(?:new|deleted) file mode|(?:new|old) mode) (100755|120000|160000)$/;
const SPECIAL_MODE_INDEX_RE =
  /^index [0-9a-f]+\.\.[0-9a-f]+ (100755|120000|160000)$/i;
const MODE_PRIORITY: Record<'100755' | '120000' | '160000', number> = {
  '100755': 1,
  '120000': 2,
  '160000': 3,
};

// 【補足】1 つの節で複数の特殊モードが現れた場合、MODE_PRIORITY が高い方（サブモジュール >
// シンボリックリンク > 実行可能）を残す。
function recordSpecialMode(
  cur: DiffFile,
  mode: '100755' | '120000' | '160000',
): void {
  if (!cur.mode || MODE_PRIORITY[mode] > MODE_PRIORITY[cur.mode]) {
    cur.mode = mode;
  }
}

/**
 * Unquote a diff path token.
 *
 * Unquoting must decode octal escapes as **bytes** and UTF-8-decode them
 * together: `\346\226\207` is one character (文), not three. Stripping the
 * backslashes instead yields `346226207`, and every downstream use of the path
 * — `git show`, the heaviness metrics, the filename an agent is told it is
 * reviewing — then refers to a file that does not exist.
 *
 * 日本語
 * 差分のパストークンの引用（クォート）を外す。
 *
 * 引用の解除では、8 進エスケープを**バイト**としてデコードし、まとめて UTF-8 として
 * 解釈しなければならない: `\346\226\207` は 3 文字ではなく 1 文字（文）である。代わりに
 * バックスラッシュを取り除くだけだと `346226207` になり、そのパスの下流での利用 —
 * `git show`、重さ（heaviness）の指標、エージェントに伝えるレビュー対象のファイル名 — が
 * すべて存在しないファイルを指すことになる。
 */
export function unquote(raw: string): string {
  // No trim: git keeps edge whitespace as part of the path (a path ending in a
  // space is emitted unquoted, with a TAB after it to delimit). Trimming here
  // would make the model resolve `x` while git operates on `x ` — the two
  // sides of every tree-grounded check then disagree.
  // 前後の空白は削らない。git は端の空白もパスの一部として扱う（空白で終わるパスは
  // 引用されずに出力され、区切りとして直後に TAB が付く）。ここで trim すると、
  // モデルは `x` を見て git は `x ` を操作することになり、ツリーに基づく検査の
  // 両側が食い違う。
  return unquoteCStylePath(raw);
}

/** Drop git's `a/` / `b/` decoration. `fetch-pr` pins those prefixes. （git が付ける `a/` / `b/` 接頭辞を外す。`fetch-pr` はこの接頭辞を固定している。） */
function stripPrefix(p: string): string {
  return p.startsWith('a/') || p.startsWith('b/') ? p.slice(2) : p;
}

/**
 * Cut at the first raw TAB — the `\t<timestamp>` suffix that `diff -u` /
 * `diff -ur` / svn captures carry on `---` / `+++` header tokens, and the
 * delimiter git itself appends after a path that ends in whitespace. git's own
 * header parser truncates at the tab and KEEPS everything before it (edge
 * spaces included), so this cuts only, never trims. A C-quoted token never
 * carries a raw tab (an embedded tab is escaped `\t` inside the quotes), so
 * the cut cannot land inside a quoted path.
 *
 * 日本語
 * 最初の生の TAB で切る。`diff -u` / `diff -ur` / svn で取得した差分は `---` / `+++`
 * ヘッダーのトークンに `\t<timestamp>` の接尾辞を持ち、git 自身も空白で終わるパスの
 * 後ろに区切りとして TAB を付ける。git のヘッダー解析も TAB で切り詰めてそれより前を
 * （端の空白も含めて）*保持する*ので、ここでも切るだけで trim はしない。C 形式で引用
 * されたトークンは生の TAB を含まない（埋め込まれた TAB は引用内で `\t` にエスケープ
 * される）ので、引用されたパスの途中で切れることはない。
 */
export function stripHeaderTimestamp(raw: string): string {
  const tab = raw.indexOf('\t');
  return tab >= 0 ? raw.slice(0, tab) : raw;
}

/** Unquote then de-prefix a `diff --git` / `---` / `+++` path token. （`diff --git` / `---` / `+++` のパストークンの引用を外し、続いて接頭辞を除く。【補足】実装では最初にタイムスタンプ部分も切る。） */
export function cleanPath(raw: string): string {
  return stripPrefix(unquote(stripHeaderTimestamp(raw)));
}

/** Read a C-quoted token starting at `i`; returns the token and the next index. （位置 `i` から始まる C 形式の引用トークンを読み、トークンと次の位置を返す。） */
function readQuoted(s: string, i: number): [string, number] | null {
  if (s[i] !== '"') return null;
  let j = i + 1;
  while (j < s.length) {
    if (s[j] === '\\') {
      j += 2;
      continue;
    }
    if (s[j] === '"') return [s.slice(i, j + 1), j + 1];
    j++;
  }
  return null;
}

/**
 * Split the two path tokens out of a `diff --git <old> <new>` line.
 *
 * Git separates them with a space and does **not** quote a path merely because
 * it contains one, so `diff --git a/my file b/my file` is genuinely ambiguous
 * to a greedy regex — which lands on `space.png` for `a/img with space.png`.
 * Usually the `---`/`+++` headers disambiguate, but a binary or mode-only
 * section has neither.
 *
 * For the overwhelmingly common case — no rename, pinned `a/`/`b/` prefixes —
 * both paths are the *same string*, so the split point is arithmetic rather
 * than guessed: `a/P b/P` has length `2·|P| + 5`.
 *
 * 日本語
 * `diff --git <old> <new>` 行から 2 つのパストークンを取り出す。
 *
 * git は 2 つを空白で区切るが、パスに空白が含まれるだけでは引用**しない**。そのため
 * `diff --git a/my file b/my file` は貪欲な正規表現にとって本当に曖昧で、
 * `a/img with space.png` に対しては `space.png` を拾ってしまう。通常は `---`/`+++`
 * ヘッダーで曖昧さを解消できるが、バイナリやモード変更だけの節にはどちらもない。
 *
 * 圧倒的に多いケース（リネームなし、`a/`/`b/` 接頭辞が固定）では両方のパスが*同じ
 * 文字列*なので、分割位置は推測でなく計算で決まる。`a/P b/P` の長さは `2·|P| + 5`。
 * 【補足】処理順: (1) 先頭が引用 → 引用トークンを読む、(2) 新しい側だけ引用、
 * (3) 長さの計算で old === new を確認、(4) 最後の ` b/` で分割するという推測。
 */
function splitHeaderPaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const first = readQuoted(rest, 0);
    if (!first || rest[first[1]] !== ' ') return null;
    const after = first[1] + 1;
    const second =
      rest[after] === '"'
        ? readQuoted(rest, after)
        : ([rest.slice(after), rest.length] as [string, number]);
    return second ? [first[0], second[0]] : null;
  }
  // Only the new side is quoted (e.g. a rename into a non-ASCII name).
  // 新しい側だけが引用されている（例: 非 ASCII の名前へのリネーム）。
  const q = rest.indexOf(' "');
  if (q > 0 && rest.endsWith('"')) return [rest.slice(0, q), rest.slice(q + 1)];

  // Neither quoted: exploit `old === new` for a non-rename.
  // どちらも引用されていない: リネームでなければ `old === new` であることを利用する。
  const n = rest.length;
  if (n >= 5 && (n - 5) % 2 === 0) {
    const len = (n - 5) / 2;
    const old = rest.slice(0, 2 + len);
    const neu = rest.slice(3 + len);
    if (
      old.startsWith('a/') &&
      neu.startsWith('b/') &&
      rest[2 + len] === ' ' &&
      old.slice(2) === neu.slice(2)
    ) {
      return [old, neu];
    }
  }
  // A rename whose two paths differ. `+++` / `rename to` will refine this;
  // the last ` b/` is the best guess a header alone can offer.
  // 2 つのパスが異なるリネーム。後で `+++` / `rename to` により正確になる。
  // ヘッダーだけで出せる最善の推測は、最後の ` b/` で分けることである。
  const idx = rest.lastIndexOf(' b/');
  if (idx > 0) return [rest.slice(0, idx), rest.slice(idx + 1)];
  return null;
}

/**
 * Parse a unified diff into per-file sections and hunks.
 *
 * The returned sections tile `[1, diffLines]` exactly — every line of the
 * diff belongs to exactly one file section. That invariant is what lets
 * `planChunks` guarantee full coverage.
 *
 * 日本語
 * unified diff をファイルごとの節とハンクに解析する。
 *
 * 返す節は `[1, diffLines]` を隙間なく重複なく覆う — 差分のどの行もちょうど 1 つの
 * ファイル節に属する。この不変条件があるから `planChunks` は完全な網羅を保証できる。
 * 【補足】1 行ずつ走査する状態機械（state machine）。`cur`（処理中のファイル節）と
 * `curHunk`（処理中のハンク）を状態に持ち、`diff --git` で新しい節を開き、`@@` で
 * 新しいハンクを開く。ハンク外の行はメタデータ（モード、rename、`---`/`+++`）として解釈する。
 */
export function parseDiff(diffText: string): {
  files: DiffFile[];
  diffLines: number;
} {
  // A trailing newline yields a final empty element; the diff's last real
  // line is the one before it. Treat the file as having no trailing blank.
  // 末尾の改行で split すると最後に空要素ができ、差分の本当の最終行はその手前になる。
  // 末尾の空行はないものとして扱う。
  const lines = diffText.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;

  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let curHunk: DiffHunk | null = null;
  let oldPath = '';
  /** New-side line number of the next body line of the current hunk. （現在のハンクで次に来る本体行の、新しい側での行番号。） */
  let newCursor = 0;

  // 【補足】追加行の行番号を addedRanges に記録する。直前の範囲と連続していれば
  // その範囲を伸ばし、そうでなければ新しい範囲を作る。

  const noteAdded = (f: DiffFile, line: number) => {
    const last = f.addedRanges[f.addedRanges.length - 1];
    if (last && last.end === line - 1) last.end = line;
    else f.addedRanges.push({ start: line, end: line });
  };

  const closeHunk = (endLine: number) => {
    if (curHunk) {
      curHunk.diffEnd = endLine;
      curHunk = null;
    }
  };
  const closeFile = (endLine: number) => {
    if (cur) {
      closeHunk(endLine);
      cur.diffEnd = endLine;
      // Binary and mode-only sections carry no `+++` header, so classify here
      // as well; for the common case this just re-confirms what `+++` set.
      // バイナリやモード変更だけの節には `+++` ヘッダーがないので、ここでも分類する。
      // 通常のケースでは `+++` で設定した値を再確認するだけになる。
      cur.kind = classifyPath(cur.path);
      // The path is only final here — `+++` / `rename to` refine it after the
      // header. A wrapping type usually lives in a file named after it, and
      // the path catches a MODIFIED wrapper whose changed lines never spell
      // the name.
      // パスが確定するのはここ（`+++` / `rename to` がヘッダー後に補正するため）。
      // ラッパー型はたいてい同名のファイルにあるので、変更行に型名が現れない
      // *既存の*ラッパーの変更もパスで拾える。
      if (WRAPPER_SIGNAL_RE.test(cur.path)) cur.wrapperSignal = true;
      files.push(cur);
      cur = null;
    }
  };

  for (let i = 0; i < total; i++) {
    const line = lines[i];
    const n = i + 1; // 1-based line number within the diff file （差分ファイル内の 1 始まりの行番号）

    if (line.startsWith('diff --git ')) {
      closeFile(n - 1);
      oldPath = '';
      // Path is refined below from `+++ b/...` / `rename to ...` when
      // present; this header parse is what mode-only and binary sections have
      // to rely on, since they carry no `---`/`+++` at all.
      // パスは `+++ b/...` / `rename to ...` があれば後で補正する。モード変更だけの節や
      // バイナリの節は `---`/`+++` をまったく持たないので、このヘッダー解析に頼るしかない。
      const tokens = splitHeaderPaths(line.slice('diff --git '.length));
      cur = {
        path: tokens ? cleanPath(tokens[1]) : '(unknown)',
        kind: 'source', // refined once the real path is known, below （実際のパスが判明した後で補正する）
        diffStart: n,
        diffEnd: n,
        hunks: [],
        addedRanges: [],
        addedLines: 0,
        removedLines: 0,
        binary: false,
        wrapperSignal: false,
      };
      continue;
    }
    if (!cur) continue; // preamble before the first `diff --git` (rare) （最初の `diff --git` より前の前置き。まれ）

    if (
      line.startsWith('Binary files ') ||
      line.startsWith('GIT binary patch')
    ) {
      cur.binary = true;
      continue;
    }
    // Metadata only exists BEFORE the first hunk of a file. Inside a hunk body
    // a removed line whose content starts with `-- ` is emitted as `--- ...`,
    // and an added line whose content starts with `++ ` as `+++ ...` — SQL and
    // Lua comments, for instance. Treating those as headers overwrites the
    // file's path and swallows the line from the add/remove counts.
    // メタデータはファイルの最初のハンクより*前*にしか存在しない。ハンク本体の中では、
    // 内容が `-- ` で始まる削除行は `--- ...` として、`++ ` で始まる追加行は `+++ ...`
    // として出力される（SQL や Lua のコメントなど）。これをヘッダーとして扱うと、
    // ファイルのパスが上書きされ、その行が追加・削除の件数から漏れる。
    if (!curHunk) {
      if (oldPath === '') {
        const modeMatch =
          SPECIAL_MODE_HEADER_RE.exec(line) ?? SPECIAL_MODE_INDEX_RE.exec(line);
        if (modeMatch) {
          recordSpecialMode(
            cur,
            modeMatch[1] as '100755' | '120000' | '160000',
          );
          continue;
        }
      }
      if (line.startsWith('rename from ')) {
        cur.renameFrom = unquote(line.slice('rename from '.length));
        continue;
      }
      if (line.startsWith('rename to ')) {
        // A rename states its new path outright, without an `a/`/`b/` prefix.
        // Honoured only in the position git emits it — paired with a preceding
        // `rename from`, and BEFORE the `---`/`+++` headers (oldPath is still
        // unset). A stray or unpaired `rename to` later in the section (a
        // hand-assembled capture) must not re-key the path away from the
        // `---`/`+++` tokens that every downstream consumer, and git apply
        // itself, actually resolves against.
        // リネームは新しいパスを `a/`/`b/` 接頭辞なしで直接示す。git が出力する位置、
        // つまり直前の `rename from` と対になり、かつ `---`/`+++` ヘッダーより*前*
        // （oldPath がまだ未設定）の場合だけ採用する。節の後方にある迷子の、あるいは
        // 対のない `rename to`（手で組み立てた差分など）で、後続のすべての処理と
        // git apply 自身が実際に参照する `---`/`+++` のトークンからパスを変えてはならない。
        if (cur.renameFrom !== undefined && oldPath === '') {
          cur.path = unquote(line.slice('rename to '.length));
        }
        continue;
      }
      // `diff --git a/x b/x` is ambiguous when a path contains a space (git
      // only C-quotes non-ASCII and control bytes, not spaces), so prefer the
      // unambiguous `+++` / `---` headers. For a deletion `+++` is `/dev/null`,
      // and the old path from `---` is the right label.
      // Cut the `\t<timestamp>` suffix BEFORE the /dev/null discrimination:
      // a `diff -u` deletion reads `+++ /dev/null\t<mtime>`, and comparing the
      // raw token would key the section `/dev/null` instead of its old path.
      // パスに空白が含まれると `diff --git a/x b/x` は曖昧になる（git が C 形式で引用
      // するのは非 ASCII と制御バイトだけで、空白は引用しない）ので、曖昧さのない
      // `+++` / `---` ヘッダーを優先する。削除では `+++` が `/dev/null` になるため、
      // `---` の古いパスが正しいラベルになる。
      // /dev/null の判定より*前*に `\t<timestamp>` 接尾辞を切る。`diff -u` の削除は
      // `+++ /dev/null\t<mtime>` となり、生のトークンで比較すると節のキーが古いパスでなく
      // `/dev/null` になってしまう。
      if (line.startsWith('--- ')) {
        const p = stripHeaderTimestamp(line.slice(4));
        if (p !== '/dev/null') oldPath = cleanPath(p);
        continue;
      }
      if (line.startsWith('+++ ')) {
        const p = stripHeaderTimestamp(line.slice(4));
        if (p !== '/dev/null') cur.path = cleanPath(p);
        else if (oldPath) cur.path = oldPath;
        cur.kind = classifyPath(cur.path);
        continue;
      }
    }

    const hm = HUNK_RE.exec(line);
    if (hm) {
      closeHunk(n - 1);
      const newStart = Number(hm[3]);
      const newCount = hm[4] === undefined ? 1 : Number(hm[4]);
      curHunk = {
        diffStart: n,
        diffEnd: n,
        // A pure deletion hunk is `+N,0`: it occupies no new-side lines. Keep
        // `newStart`/`newEnd` clamped so chunk labelling stays sane, and let
        // `newCount` be the authority on whether the range is real.
        // 純粋な削除ハンクは `+N,0` で、新しい側の行を占めない。チャンクのラベル付けが
        // おかしくならないよう `newStart`/`newEnd` は範囲内に収め、範囲が実在するか
        // どうかの判断は `newCount` に任せる。
        newStart,
        newEnd: newCount === 0 ? newStart : newStart + newCount - 1,
        newCount,
      };
      cur.hunks.push(curHunk);
      newCursor = newStart;
      continue;
    }

    if (curHunk) {
      if (line.startsWith('+')) {
        cur.addedLines++;
        noteAdded(cur, newCursor);
        newCursor++;
        if (!cur.wrapperSignal) {
          cur.wrapperSignal = WRAPPER_SIGNAL_RE.test(line);
        }
      } else if (line.startsWith('-')) {
        cur.removedLines++;
      } else if (line === '' || line.startsWith(' ')) {
        // A context line: present on the new side, but not new. With
        // `diff.suppressBlankEmpty` git prints a blank one as a physically
        // empty record rather than a lone space, and failing to advance the
        // cursor shifts every later `addedRanges` entry up by one.
        // 文脈行: 新しい側に存在するが新規ではない。`diff.suppressBlankEmpty` では git は
        // 空の文脈行を空白 1 文字ではなく長さゼロの行として出力するので、そこで
        // カーソルを進め忘れると、以降の `addedRanges` がすべて 1 行ずれる。
        newCursor++;
      }
    }
  }
  closeFile(total);

  return { files, diffLines: total };
}

/**
 * Anti-sliver floor for a split segment: at least this many diff lines, OR
 * — for files whose lines are very long — at least half the char budget.
 *
 * A lines-only floor deadlocks against the char budget: at 400 chars per line
 * a 40-line minimum is already 16 000 chars, so no cut can satisfy both and
 * the hunk degrades to a single oversized chunk.
 *
 * 日本語
 * 分割後の断片が細切れになりすぎないための下限: 差分で最低この行数、または —
 * 行がとても長いファイルでは — 文字数予算の半分以上。
 *
 * 行数だけの下限は文字数予算と両立しなくなる。1 行 400 文字なら 40 行の最小値だけで
 * もう 16 000 文字になり、両方を満たす切り方がなくなって、ハンクがサイズ超過の
 * 単一チャンクに退化してしまう。
 */
const MIN_SPLIT_SEGMENT = 40;

// 【補足】チャンクを組み立てる最小単位（ハンク、または分割したハンクの断片）。
// start/end は差分ファイル内の行範囲、newStart/newEnd は新しい側の行範囲。
interface Unit {
  start: number;
  end: number;
  path: string;
  newStart: number;
  newEnd: number;
}

/**
 * True iff diff line `n` (1-based) is a safe place to start a new segment
 * inside a hunk: a source line at column 0, preceded by a blank source line.
 *
 * That is the shape of a top-level declaration in brace languages and of a
 * top-level `def`/`class` in Python. Cutting there keeps a function whole,
 * which is the only reason hunks are otherwise treated as atomic.
 *
 * 日本語
 * 差分の行 `n`（1 始まり）がハンク内で新しい断片を始めてよい安全な位置なら true。
 * 条件は「0 桁目から始まるソース行で、直前がソースの空行」であること。
 *
 * これは波括弧言語のトップレベル宣言や、Python のトップレベル `def`/`class` の形である。
 * そこで切れば関数を分断しない。ハンクを通常は分割不可として扱う理由はそれだけである。
 */
function isSafeSplitPoint(lines: string[], n: number): boolean {
  const cur = lines[n - 1];
  const prev = lines[n - 2];
  if (cur === undefined || prev === undefined) return false;
  // Both lines must exist in the post-change file — that is the file an agent
  // reads, and the claim being made is about *it*: a top-level declaration
  // preceded by a blank line. A `-` line is old-side only, so neither the
  // declaration nor the blank line before it can be one. Under
  // `diff.suppressBlankEmpty` a blank context line is the empty string.
  // 両方の行が変更後のファイルに存在しなければならない。エージェントが読むのはその
  // ファイルであり、主張しているのは*そのファイルについて*「空行の後のトップレベル宣言」
  // だからである。`-` 行は古い側にしかないので、宣言にも直前の空行にもなり得ない。
  // `diff.suppressBlankEmpty` では空の文脈行は空文字列になる。
  const isNewSide = (l: string) => l === '' || /^[+ ]/.test(l);
  if (!isNewSide(cur) || !isNewSide(prev)) return false;
  if (cur === '') return false; // an empty line is not a declaration （空行は宣言ではない）
  const content = cur.slice(1);
  if (content.length === 0 || /^\s/.test(content)) return false;
  return prev === '' || /^\s*$/.test(prev.slice(1));
}

/** Prefix sums of line lengths (incl. newline) for O(1) range char counts. （行の長さ（改行を含む）の累積和。範囲の文字数を O(1) で求めるために使う。） */
function charPrefix(lines: string[]): number[] {
  const p = new Array<number>(lines.length + 1).fill(0);
  for (let i = 0; i < lines.length; i++) p[i + 1] = p[i] + lines[i].length + 1;
  return p;
}

/** Characters in the 1-based inclusive diff-line range `[s, e]`. （1 始まり・両端を含む差分行の範囲 `[s, e]` の文字数。） */
function charsIn(prefix: number[], s: number, e: number): number {
  return prefix[e] - prefix[s - 1];
}

/**
 * Split a hunk that exceeds the line or character budget at safe interior
 * boundaries.
 *
 * A brand-new file arrives as one enormous hunk (PR #6457 added
 * `events.test.ts` as a single 1535-line hunk), so "hunks are atomic" alone
 * would hand one agent a 50 000-char territory — both the attention dilution
 * chunking exists to avoid, and past `read_file`'s 25 000-char per-read cap.
 * Segments still tile `[unit.start, unit.end]` exactly. When the budget window
 * holds no safe boundary the splitter reaches past it for the next one rather
 * than abandoning the remainder, so a single distant boundary cannot collapse a
 * whole file into one chunk. Only when no boundary exists at all does the
 * remainder stay whole, flagged `oversized`.
 *
 * 日本語
 * 行数または文字数の予算を超えるハンクを、内部の安全な境界で分割する。
 *
 * 新規ファイルは 1 つの巨大なハンクとして届く（PR #6457 は `events.test.ts` を 1535 行の
 * 単一ハンクとして追加した）。「ハンクは分割しない」だけだと 1 体のエージェントに
 * 50 000 文字の担当範囲を渡すことになり、チャンク分割が避けたい注意の希薄化が起き、
 * しかも `read_file` の 1 回 25 000 文字の上限も超える。断片は引き続き
 * `[unit.start, unit.end]` を隙間なく覆う。予算の窓の中に安全な境界がなければ、残りを
 * 諦めずに窓の外の次の境界まで探すので、遠くに 1 つだけある境界のせいでファイル全体が
 * 1 チャンクに潰れることはない。境界がまったく存在しない場合に限り、残りを丸ごと
 * 1 つにして `oversized` を付ける。
 * 【補足】手順: (1) 予算内なら分割せず返す、(2) 各差分行の新しい側の行番号を表に作る、
 * (3) 予算の上限から下へ走査して最大の有効な切れ目を探す、(4) なければ窓の外を探す、
 * (5) 各断片の新しい側の範囲を実際の行から再計算する。
 */
function splitUnit(
  unit: Unit,
  lines: string[],
  prefix: number[],
  maxChunkLines: number,
  bodyStart: number,
): Unit[] {
  const over = (s: number, e: number) =>
    e - s + 1 > maxChunkLines || charsIn(prefix, s, e) > MAX_CHUNK_CHARS;
  const bigEnough = (s: number, e: number) =>
    e - s + 1 >= MIN_SPLIT_SEGMENT ||
    charsIn(prefix, s, e) >= MAX_CHUNK_CHARS / 2;
  if (!over(unit.start, unit.end)) return [unit];

  // new-side line number for each diff line of the hunk body.
  // ハンク本体の各差分行に対応する、新しい側の行番号。
  const newLineOf = new Map<number, number>();
  let newLine = unit.newStart;
  for (let n = bodyStart; n <= unit.end; n++) {
    const c = lines[n - 1]?.[0];
    if (c === ' ' || c === '+') newLineOf.set(n, newLine++);
  }

  const out: Unit[] = [];
  let segStart = unit.start;
  while (over(segStart, unit.end)) {
    // Scan down from the furthest line either budget allows, taking the last
    // safe boundary that keeps the segment within both.
    // どちらかの予算が許す最も遠い行から下へ走査し、断片を両方の予算内に収める
    // 最後の安全な境界を採る。
    const upper = Math.min(unit.end, segStart + maxChunkLines - 1);
    let cut = -1;
    for (let n = upper; n > bodyStart; n--) {
      if (!isSafeSplitPoint(lines, n)) continue;
      if (over(segStart, n - 1)) continue;
      if (!bigEnough(segStart, n - 1)) continue;
      cut = n; // scanning down, the first hit is the largest valid cut （下へ走査しているので、最初に見つかったものが最大の有効な切れ目）
      break;
    }
    // Nothing inside the budget window. Do not give up on the whole remainder:
    // a 1400-line React component whose first top-level boundary sits 460 lines
    // in (PR #6591) would otherwise collapse into one 45 000-char chunk, past
    // what a single `read_file` returns — even though 27 later boundaries
    // exist. Take the next safe point beyond the window instead. One segment
    // runs over budget; the rest stay within it.
    // 予算の窓の中に何もない。それでも残り全体を諦めない。最初のトップレベル境界が
    // 460 行目にある 1400 行の React コンポーネント（PR #6591）は、後ろに 27 個の境界が
    // あるにもかかわらず、そうしないと 45 000 文字の 1 チャンクに潰れ、`read_file` 1 回で
    // 返る量を超えてしまう。代わりに窓の外の次の安全な位置を採る。予算を超える断片は
    // 1 つだけで、残りは予算内に収まる。
    if (cut < 0) {
      for (let n = upper + 1; n <= unit.end; n++) {
        if (isSafeSplitPoint(lines, n) && bigEnough(segStart, n - 1)) {
          cut = n;
          break;
        }
      }
    }
    if (cut < 0) break; // genuinely no safe boundary left — keep the rest intact （安全な境界が本当に残っていない。残りはそのまま保つ）
    out.push({ ...unit, start: segStart, end: cut - 1 });
    segStart = cut;
  }
  out.push({ ...unit, start: segStart, end: unit.end });

  // Re-derive each segment's new-side range from the lines it actually holds.
  // 各断片の新しい側の範囲を、実際に含む行から求め直す。
  for (const seg of out) {
    let lo = Number.POSITIVE_INFINITY;
    let hi = -1;
    for (let n = seg.start; n <= seg.end; n++) {
      const nl = newLineOf.get(n);
      if (nl === undefined) continue;
      lo = Math.min(lo, nl);
      hi = Math.max(hi, nl);
    }
    seg.newStart = Number.isFinite(lo) ? lo : unit.newStart;
    seg.newEnd = hi >= 0 ? hi : seg.newStart;
  }
  return out;
}

/**
 * Partition the diff into contiguous chunks of at most `maxChunkLines` diff
 * lines and `MAX_CHUNK_CHARS` characters, splitting on hunk boundaries and —
 * for hunks larger than either budget — on safe top-level boundaries inside
 * them.
 *
 * Both budgets bind. Lines govern how much a single agent can attend to;
 * characters govern what `read_file` will hand back in one call. A chunk over
 * the char budget comes back silently short, which is the failure this whole
 * module exists to remove.
 *
 * A file's header lines (`diff --git`, `index`, `---`, `+++`) are attached to
 * its first hunk so a chunk never begins with an orphaned header. Chunks may
 * span several small files.
 *
 * 日本語
 * 差分を、最大 `maxChunkLines` 行かつ `MAX_CHUNK_CHARS` 文字の連続したチャンクに分割する。
 * 分割はハンクの境界で行い、どちらかの予算を超えるハンクは内部の安全なトップレベル
 * 境界でも分割する。
 *
 * 両方の予算が効く。行数は 1 体のエージェントが注意を払える量を、文字数は `read_file` が
 * 1 回で返す量を決める。文字数予算を超えたチャンクは黙って欠けて返り、それこそこの
 * モジュール全体が取り除こうとしている失敗である。
 *
 * ファイルのヘッダー行（`diff --git`、`index`、`---`、`+++`）は最初のハンクに付けるので、
 * チャンクが孤立したヘッダーから始まることはない。1 つのチャンクが複数の小さな
 * ファイルにまたがることはある。
 * 【補足】手順: (1) ファイルごとにユニット（ヘッダー + 最初のハンク、後続ハンク、
 * またはバイナリ節全体）を作り、必要なら splitUnit() で分割する、(2) ユニットを順に
 * 現在のチャンクへ追加し、予算を超えるなら flush() で確定して新しいチャンクを始める、
 * (3) サイズ超過のユニットは単独のチャンクにする。
 */
export function planChunks(
  files: DiffFile[],
  lines: string[],
  maxChunkLines: number = DEFAULT_MAX_CHUNK_LINES,
): DiffChunk[] {
  const diffLines = lines.length;
  if (diffLines === 0) return [];
  const prefix = charPrefix(lines);

  // Units tile the diff exactly. For a file with hunks: [header+hunk0],
  // [hunk1], ... For a binary / mode-only file: the whole section.
  // ユニットは差分を隙間なく覆う。ハンクのあるファイルなら [ヘッダー+hunk0]、[hunk1]、…。
  // バイナリやモード変更だけのファイルなら節全体を 1 ユニットにする。
  const units: Unit[] = [];
  for (const f of files) {
    if (f.hunks.length === 0) {
      units.push({
        start: f.diffStart,
        end: f.diffEnd,
        path: f.path,
        newStart: 0,
        newEnd: 0,
      });
      continue;
    }
    f.hunks.forEach((h, idx) => {
      const unit: Unit = {
        // The first hunk swallows the file header so the chunk that owns it
        // shows the agent which file it is looking at.
        // 最初のハンクにファイルヘッダーを含め、それを持つチャンクで、エージェントが
        // どのファイルを見ているか分かるようにする。
        start: idx === 0 ? f.diffStart : h.diffStart,
        end: h.diffEnd,
        path: f.path,
        newStart: h.newStart,
        newEnd: h.newEnd,
      };
      // `h.diffStart` is the `@@` line; the body begins on the next line.
      // `h.diffStart` は `@@` 行で、本体はその次の行から始まる。
      units.push(
        ...splitUnit(unit, lines, prefix, maxChunkLines, h.diffStart + 1),
      );
    });
  }

  const chunks: DiffChunk[] = [];
  let cur: DiffChunk | null = null;
  // 【補足】作成中のチャンクを確定する。行数・文字数・最長行の長さをここで計算する。
  const flush = () => {
    if (cur) {
      cur.lines = cur.endLine - cur.startLine + 1;
      cur.chars = charsIn(prefix, cur.startLine, cur.endLine);
      let widest = 0;
      for (let n = cur.startLine; n <= cur.endLine; n++) {
        if (lines[n - 1].length > widest) widest = lines[n - 1].length;
      }
      cur.maxLineChars = widest;
      chunks.push(cur);
      cur = null;
    }
  };

  for (const u of units) {
    const uLines = u.end - u.start + 1;
    // Units are contiguous, so appending `u` to `cur` yields exactly the range
    // [cur.startLine, u.end] — check both budgets against that.
    // ユニットは連続しているので、`u` を `cur` に追加した範囲はちょうど
    // [cur.startLine, u.end] になる。その範囲で両方の予算を確認する。
    if (
      cur &&
      (u.end - cur.startLine + 1 > maxChunkLines ||
        charsIn(prefix, cur.startLine, u.end) > MAX_CHUNK_CHARS)
    ) {
      flush();
    }
    if (!cur) {
      cur = {
        id: chunks.length + 1,
        startLine: u.start,
        endLine: u.end,
        lines: uLines,
        chars: 0, // set in flush(), once the chunk's final range is known （チャンクの最終範囲が決まった後、flush() で設定する）
        maxLineChars: 0, // ditto （同上）
        oversized:
          uLines > maxChunkLines ||
          charsIn(prefix, u.start, u.end) > MAX_CHUNK_CHARS,
        files: [],
      };
    } else {
      cur.endLine = u.end;
    }
    const last = cur.files[cur.files.length - 1];
    if (last && last.path === u.path) {
      last.newStart = Math.min(last.newStart || u.newStart, u.newStart);
      last.newEnd = Math.max(last.newEnd, u.newEnd);
    } else {
      cur.files.push({ path: u.path, newStart: u.newStart, newEnd: u.newEnd });
    }
    // An oversized hunk stands alone: close immediately so it cannot absorb
    // a following unit and grow further.
    // サイズ超過のハンクは単独で扱う。すぐに確定し、後続のユニットを取り込んで
    // さらに大きくならないようにする。
    if (cur.oversized) flush();
  }
  flush();

  return chunks;
}

/** Parse + partition in one call. （解析と分割を 1 回の呼び出しで行う。） */
// 【補足】plan-diff.ts / fetch-pr.ts / capture-local.ts などから呼ばれ、結果の DiffPlan は
// レビューエージェントへの担当割り当てと網羅確認（lib/coverage.ts）の基準になる。
export function buildDiffPlan(
  diffText: string,
  maxChunkLines: number = DEFAULT_MAX_CHUNK_LINES,
): DiffPlan {
  const { files, diffLines } = parseDiff(diffText);
  const lines = diffText.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const linesOf = (kind: PathKind) =>
    files
      .filter((f) => f.kind === kind)
      .reduce((n, f) => n + (f.diffEnd - f.diffStart + 1), 0);
  const chunks = planChunks(files, lines, maxChunkLines);
  // The tiling invariant is the whole point: every diff line belongs to exactly
  // one chunk, so a missing coverage receipt means a territory nobody read. It
  // was only ever asserted in tests. A parser regression would have shipped a
  // plan with a hole in it and the review would have reported "no blockers"
  // over the gap. Fail loudly instead.
  // 隙間なく覆うという不変条件こそが要点である。差分のどの行もちょうど 1 つのチャンクに
  // 属するので、網羅受領証が欠けていれば誰も読んでいない担当範囲があることになる。
  // 以前はテストでしか検証していなかった。パーサーが退行すると穴のある計画が出荷され、
  // レビューはその穴を挟んだまま「ブロッカーなし」と報告していたはずである。
  // 代わりに明示的に失敗させる。
  if (!chunksCoverDiff(chunks, diffLines)) {
    throw new Error(
      `diff-plan: chunks do not tile the diff (${chunks.length} chunks over ` +
        `${diffLines} lines). Refusing to plan a review with a coverage hole.`,
    );
  }
  return {
    diffLines,
    diffChars: diffText.length,
    srcDiffLines: linesOf('source'),
    testDiffLines: linesOf('test'),
    generatedDiffLines: linesOf('generated'),
    docsDiffLines: linesOf('docs'),
    wrapperSignal: files.some((f) => f.wrapperSignal),
    files,
    chunks,
  };
}

/**
 * True iff the chunks tile `[1, diffLines]` with no gap and no overlap.
 *
 * The orchestrator's coverage assertion depends on this; a regression here
 * would silently reintroduce the blind spot the whole design removes.
 *
 * 日本語
 * チャンクが `[1, diffLines]` を隙間も重なりもなく覆うなら true。
 *
 * オーケストレーターの網羅確認はこれに依存している。ここが退行すると、設計全体で
 * 取り除いた死角が黙って復活する。
 */
export function chunksCoverDiff(
  chunks: DiffChunk[],
  diffLines: number,
): boolean {
  if (diffLines === 0) return chunks.length === 0;
  const sorted = [...chunks].sort((a, b) => a.startLine - b.startLine);
  let expected = 1;
  for (const c of sorted) {
    if (c.startLine !== expected) return false;
    if (c.endLine < c.startLine) return false;
    expected = c.endLine + 1;
  }
  return expected === diffLines + 1;
}

/**
 * Cut a captured diff down to the file sections named by `keep`, by BYTES.
 *
 * The capture contract is bytes end to end: a decode/re-encode rewrites the
 * content of every hunk touching a file git handed over in a non-UTF-8
 * encoding. The caller passes the 1-based inclusive LINE ranges `parseDiff`
 * reported per file (`diffStart`/`diffEnd`), and this maps them to byte
 * ranges over the same newline structure `parseDiff` walked. Slicing an
 * existing diff — rather than re-capturing with pathspecs — is also what
 * keeps RENAME sections intact: a pathspec-scoped `git diff` cannot see the
 * rename source, un-pairs the rename, and renders the file as a whole-file
 * add whose hunks exist nowhere in the original diff.
 *
 * 日本語
 * 取得済みの差分を、`keep` で指定したファイル節だけに*バイト単位*で切り詰める。
 *
 * 取得の約束事は最初から最後までバイト列である。デコードして再エンコードすると、
 * git が UTF-8 以外のエンコーディングで渡したファイルに触れるすべてのハンクの内容が
 * 書き換わってしまう。呼び出し側は `parseDiff` がファイルごとに報告した 1 始まり・
 * 両端を含む*行*範囲（`diffStart`/`diffEnd`）を渡し、ここでは `parseDiff` が走査したのと
 * 同じ改行構造に沿ってそれをバイト範囲に変換する。pathspec で取り直すのではなく
 * 既存の差分を切り出すことで、リネームの節も保たれる。pathspec で範囲を絞った
 * `git diff` はリネーム元を見られないので対応が外れ、元の差分のどこにもないハンクを
 * 持つ「ファイル全体の追加」として表示してしまう。
 * 【補足】呼び出し元: lib/local-diff.ts、capture-local.ts。`Buffer` は Node.js のバイト列型（Java の byte[] に近い）。
 */
export function sliceDiffByLines(
  diff: Buffer,
  keep: ReadonlyArray<{ startLine: number; endLine: number }>,
): Buffer {
  // Byte offset of the start of each 1-based line; sentinel = buffer length.
  // 1 始まりの各行の先頭バイト位置。範囲外は番兵（sentinel）としてバッファ長を使う。
  const starts: number[] = [0];
  for (let i = 0; i < diff.length; i++) {
    if (diff[i] === 0x0a) starts.push(i + 1);
  }
  const offsetOf = (line1: number): number =>
    line1 - 1 < starts.length ? starts[line1 - 1] : diff.length;
  const parts = [...keep]
    .sort((a, b) => a.startLine - b.startLine)
    .map((r) => diff.subarray(offsetOf(r.startLine), offsetOf(r.endLine + 1)));
  return Buffer.concat(parts);
}
