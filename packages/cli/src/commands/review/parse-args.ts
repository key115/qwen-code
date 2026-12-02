/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review parse-args`: deterministic argument parsing for the /review
// skill. The flag grammar (`--comment`, `--effort <level>`, `--effort=<level>`)
// and the target disambiguation (PR number / PR URL / file path / local diff)
// used to live as prose in SKILL.md, which the model re-simulated on every
// run; three separate parsing bugs shipped that way. This module is the
// single source of truth: the skill passes the raw argument string in and
// uses the JSON verdict verbatim.
//
// Scope: pure argument classification only. Anything that needs repo state —
// matching a PR URL's owner/repo against `git remote -v`, checking that a
// file path exists — stays with the caller.
// qwen review parse-args は /review スキルの引数を決まった規則で解析する。
// 以前は --comment、--effort の空白形式・等号形式、対象がPR番号・URL・ファイルパス・ローカル差分のどれかを判別する規則を SKILL.md の文章で示し、実行ごとにモデルが解釈したため、別々の解析不具合が三つ出た。
// 今はこのモジュールを正本とし、スキルは生の引数文字列を渡し、返された JSON 判定をそのまま使う。
// ここで扱うのは引数の分類のみ。
// PR URL の所有者・リポジトリ名を git remote -v と照合したり、ファイルの存在を調べたりするなど、リポジトリ状態を使う処理は呼び出し側が担当する。

// 【補足】このファイルの役割: /review スキルの引数文字列（例: "6711 --comment --effort low"）を解析し、
// 判定結果（ParsedReviewArgs）を JSON で返す `qwen review parse-args` の実装。
// - parseArgsCommand: packages/cli/src/commands/review.ts でサブコマンドとして登録。/review の Step 0 で
//   `parse-args --stdin --out .qwen/tmp/qwen-review-parse-args.json` の形で呼ばれる。
// - parseReviewArgs(): 副作用のない純粋な解析関数。run.ts（対象の分類）と lib/authorization.ts
//   （投稿前の書き込み認可で、記録済みの元入力を再解析して対象 PR とホストを照合）からも直接呼ばれる。
// - EFFORT_LEVELS / EFFORT_OPTION / deadlineOption: fetch-pr.ts、capture-local.ts、plan-diff.ts、
//   save-artifact.ts、lib/effort.ts、lib/resume.ts が共有するオプション定義。
// 解析は「フラグ抽出（1 回目の走査）→ 無効値の救済判定 → 対象の決定 → 作業量・投稿下限・方式の解決 → 遅延警告の組み立て」の順。
// 曖昧な入力は推測せず warnings / extraTokens / unknownFlags で報告する、が全体の方針。

import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { tokenizeArgs } from '../../utils/shell-args.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import { bundleStalenessNotices } from './lib/stale-bundle.js';
import { isAoneCanonicalHost } from './lib/remote-match.js';
import {
  ensureReviewTmpDir,
  lastReviewEffortPath,
  writesIntoReviewTmp,
} from './lib/paths.js';

// 【補足】レビューの作業量（深さ）。文字列リテラルのユニオン型で、Java の enum に相当するがコンパイル後は単なる文字列。
// low は検証（Step 4）なし、medium は一部の専門担当を外す、high は全担当（roster）を使う。
export type ReviewEffort = 'low' | 'medium' | 'high';

/**
 * The posting floor for findings on a PR review: `critical` posts only
 * Critical findings (otherwise-postable high-confidence Suggestions are
 * recorded and deferred — and so is a Critical classified fails-closed on
 * new surface, #10291; low-confidence and Nice-to-have stay terminal-only
 * as ever), `suggestion` posts Criticals and Suggestions — today's behaviour. The floor governs what
 * the review PUBLISHES, never what it finds or verifies.
 */
// PRレビューで指摘を投稿する重大度の下限。
// critical は Critical だけを投稿し、通常は投稿可能な高確度の Suggestion は記録して保留する。
// 新しく加わった処理が安全側で拒否する場合として分類された Critical も保留する（#10291）。
// 低確度と Nice-to-have は従来どおり端末だけに出す。
// suggestion は現在と同じく Critical と Suggestion を投稿する。
// 下限が変えるのは公開内容で、発見や検証の対象は変わらない。
export type ReviewSeverityFloor = 'critical' | 'suggestion';

/**
 * The review topology: which shape the run takes. `auto` is the standing
 * effort-driven pipeline (the 3A/3B/3C fan-outs). `minimal` is the A/B
 * comparison arm from issue #9783 — a single careful senior-engineer pass
 * over the diff in the orchestrator's own context, at most fifteen findings,
 * each carrying a concrete failure scenario; no subagent fan-out, no
 * verification, no reverse audit, no posting. It exists so the full pipeline
 * and the minimal prompt can be run over the same PR set and compared per
 * model. It is deliberately orthogonal to `effort` — it is a different
 * _shape_ of review, not a depth of the same one — and selecting it skips the
 * agent machinery (roster, coverage, budget) entirely rather than shrinking it.
 */
// レビューの進め方を選ぶ。
// auto は従来の作業量に応じた処理で、3A・3B・3C の各段階で複数の担当に分かれる。
// minimal は #9783 の比較用で、オーケストレーター自身の文脈で経験ある技術者として差分を一度読み、具体的な失敗例を伴う指摘を最大15件返す。
// サブエージェントへの分担、検証、逆方向の監査、投稿は行わない。
// 同じPR群で通常の処理と最小プロンプトを使い、モデルごとに比較するための方式である。
// effort が表す同じ方式内の深さとは独立し、選ぶと roster・coverage・budget などエージェント向けの仕組み全体を通らない。
export type ReviewTopology = 'auto' | 'minimal';

// 【補足】レビュー対象の判別可能なユニオン型（discriminated union）。type フィールドの値で 4 種類を区別する:
//   pr-number = 番号だけの PR（cwd のクローンからリポジトリを解決）/ pr-url = URL 指定の PR（GitHub の /pull/ か Aone の /codereview/）
//   file = ファイルパス / local = 対象なし（作業ツリーのローカル差分）。
// `if (t.type === 'pr-url')` と書くと、そのブロック内では TypeScript が t を pr-url の形に絞り込む（型の絞り込み）。
export type ReviewTarget =
  | { type: 'pr-number'; number: number }
  | {
      type: 'pr-url';
      /** Canonicalized: lowercased scheme and host, query/fragment dropped. */
      // スキームとホストを小文字にし、クエリーとフラグメントを取り除いて正規化済み。
      url: string;
      host: string;
      owner: string;
      repo: string;
      /**
       * The FULL group path (`group/subgroup/project`) when the URL grammar
       * carries one — Aone nested-group repos. owner/repo collapse to the
       * last two segments, which is non-injective: identity gates
       * (match-remote, fetchDiff's origin guard) compare every segment when
       * both sides carry a path, so a same-named repo in a different group
       * can never pass as the target. Absent when the grammar holds exactly
       * two segments (GitHub).
       */
      // Aone の入れ子グループなど、URL の形式に含まれるグループの全パス（group/subgroup/project）。
      // owner と repo は末尾2要素に縮めるため、それだけでは対象を一意に識別できない。
      // match-remote や fetchDiff の origin 検査は、両側にパスがあれば全要素を比べ、別グループの同名リポジトリを対象と誤認しない。
      // GitHub のように形式がちょうど2要素ならこの項目はない。
      groupPath?: string;
      number: number;
    }
  | { type: 'file'; path: string }
  | { type: 'local' };

// 【補足】parse-args の判定結果。この形のまま JSON として標準出力と --out ファイルに出され、
// スキル（オーケストレーター）は各フィールドをそのまま使う。xxxSource は値の出どころ
// （明示フラグ・設定・前回値・既定・強制）を示し、警告文や診断に使われる。
export interface ParsedReviewArgs {
  target: ReviewTarget;
  /** Resolved effort after defaults and the `--comment` override. */
  // 既定値と --comment による上書きを適用した後の作業量。
  effort: ReviewEffort;
  effortSource:
    | 'explicit'
    | 'configured'
    | 'last_used'
    | 'default'
    | 'forced-by-comment'
    | 'forced-by-fix';
  comment: {
    /** `--comment` appeared in the arguments. */
    // 引数に --comment があった。
    requested: boolean;
    /**
     * `--comment` applies (the target is a PR and it was requested — by the
     * flag, or by the standing `review.comment` setting).
     */
    // --comment が有効。
    // 対象がPRで、フラグまたは常設の review.comment 設定で投稿が要求されている。
    effective: boolean;
  };
  /**
   * `--fix`: apply the confirmed findings to the working tree after reporting.
   *
   * Deliberately the mirror image of `--comment`, and gated on the opposite
   * targets. `--comment` writes to a pull request, so it needs a PR; `--fix`
   * writes to a **working tree**, so it needs one the user keeps. A PR review's
   * tree is the ephemeral worktree `fetch-pr` creates and Step 9 deletes — edits
   * there are discarded minutes later, and the one thing worse than not fixing
   * the findings is reporting that they were fixed into a directory that no
   * longer exists. So on a PR target `--fix` is ignored with a warning, exactly
   * as `--comment` is on a local one.
   */
  // --fix は報告後、確認した指摘を作業ツリーへ反映する。
  // --comment と対になる機能で、適用できる対象も逆になる。
  // --comment はPRへの書き込みなのでPRが必要であり、--fix にはユーザーの手元に残る作業ツリーが必要。
  // PRレビューのツリーは fetch-pr が一時的に作って Step 9 で消すので、そこで行った修正は数分後に消え、存在しなくなったディレクトリに修正したと誤って報告することになる。
  // そこでローカル対象の --comment と同様、PR対象の --fix は警告して無視する。
  fix: {
    /** `--fix` appeared in the arguments. */
    // 引数に --fix があった。
    requested: boolean;
    /** `--fix` applies (the target has a durable working tree). */
    // --fix が有効。
    // 対象の作業ツリーがレビュー後にも残る。
    effective: boolean;
  };
  /**
   * The posting floor, or `'auto'` — the round-adaptive default, resolved at
   * Step 6 where the round is known (`suggestion` through round 5, `critical`
   * from round 6). The parser cannot resolve `auto` itself: the round comes
   * from the previous posted round's ledger, which is not fetched yet. An
   * explicit `--severity-floor` on a non-PR target is ignored with a warning,
   * exactly as `--comment` is — the floor is a posting rule, and rounds exist
   * only for PRs.
   */
  // 投稿の下限、またはラウンドに合わせた既定値 auto。
  // ラウンドが分かる Step 6 で、第5ラウンドまでは suggestion、第6以降は critical に解決する。
  // ラウンド数は前回の投稿の台帳にありまだ取得していないので、パーサー内では auto を確定できない。
  // ラウンドも投稿もPRだけにあるため、PR以外への明示的な --severity-floor は --comment と同様に警告して無視する。
  severityFloor: ReviewSeverityFloor | 'auto';
  severityFloorSource: 'explicit' | 'configured' | 'default';
  /**
   * The review topology. `auto` (the default) runs the standing effort-driven
   * pipeline; `minimal` runs the single-pass A/B arm and, because it neither
   * posts, edits, nor continues an interrupted pipeline run, forces
   * `comment.effective`, `fix.effective`, and `resume.effective` to false.
   */
  // レビューの進め方。
  // 既定の auto は従来の作業量に応じた処理。
  // minimal は1回だけ読む比較方式で、投稿・編集・中断した処理の継続を行わないので、comment.effective、fix.effective、resume.effective をすべて偽にする。
  topology: ReviewTopology;
  topologySource: 'explicit' | 'default';
  /** The `--host` flag's value, when present — recorded verbatim so the
   *  write gate can bind a recorded bare-number target's platform (the
   *  target itself carries no host in that spelling). */
  // --host があれば指定値をそのまま記録する。
  // 番号だけで指定した対象自身はホストを持たないので、書き込み前の検査が対象のプラットフォームを確定するために使う。
  host?: string;
  /**
   * `--resume`: continue an interrupted run of this same target instead of
   * starting over — Step 1 passes it to `fetch-pr --resume`, which rules on
   * the on-disk state itself and silently falls back to a fresh run when the
   * state no longer matches. Gated on PR targets: only `fetch-pr` has a
   * resume path (a local review's diff is captured from a live working tree
   * that has no stable interrupted state to continue). `effective` is a
   * TARGET-SHAPE gate, not a promise: a cross-repo `pr-url` with no matching
   * remote routes to lightweight mode, which never calls `fetch-pr` — the
   * parser cannot see remotes, so Step 1's lightweight branch owns telling
   * the user the flag is inert there.
   */
  // --resume は同じ対象の中断済み実行を最初からやり直さず継続する。
  // Step 1 が fetch-pr --resume に渡すと、ディスク上の状態を検査し、一致しなくなった場合はそのまま新規実行に戻る。
  // 再開経路は fetch-pr だけにあり、ローカルレビューの差分は変化する手元の作業ツリーから取るため、再開できる安定した中断状態がなく、PR対象に限る。
  // effective が示すのは対象の形が合うことだけ。
  // 対応リモートのない別リポジトリの pr-url は軽量モードへ進み fetch-pr を呼ばない。
  // パーサーはリモートを調べないため、この場合にフラグが効かないことは Step 1 の軽量分岐が知らせる。
  resume: {
    /** `--resume` appeared in the arguments. */
    // 引数に --resume があった。
    requested: boolean;
    /** `--resume` applies (the target is a PR). */
    // --resume を適用できる対象、すなわちPRである。
    effective: boolean;
  };
  /**
   * The PR target is a bare number the PR-shape preference PROMOTED over
   * preceding prose — a positional guess, not a target the user typed
   * first. Such a target never carries posting authority (`comment.effective`
   * stays false), and the routing clause treats it as confirm-before-running.
   * False for an explicitly typed number, a PR URL, and every non-PR target.
   */
  // 文中で先行する文章よりPRらしい形を優先し、番号だけのトークンを対象に繰り上げたか。
  // 最初にユーザーが明示した対象とは違い、位置関係からの推定なので投稿権限を与えず、comment.effective は偽のまま、実行前に確認する経路へ進む。
  // 先頭で明示した番号、PR URL、PR以外の対象では偽。
  promotedNumberTarget: boolean;
  /** Non-flag tokens beyond the first target token, reported not guessed. */
  // 最初の対象より後のフラグでないトークン。
  // 推測せず報告する。
  extraTokens: string[];
  /** Unrecognized `--flags`, reported not guessed. */
  // 認識されなかったフラグ。
  // 推測せず報告する。
  unknownFlags: string[];
  warnings: string[];
}

// 【補足】有効な作業量の集合。ReadonlySet は読み取り専用ビューの型で、Java の Collections.unmodifiableSet に近い（実行時の保護ではなく型上の制約）。
export const EFFORT_LEVELS: ReadonlySet<string> = new Set([
  'low',
  'medium',
  'high',
]);

/**
 * The `--effort` option for the three capture commands (fetch-pr,
 * capture-local, plan-diff), defined once: its describe names what `medium`
 * drops from the roster, so a roster change edits one string, not three
 * byte-identical copies that can silently diverge. `run` and `save-artifact`
 * keep their own shapes (per-target defaults; a resolved value without `low`).
 */
// fetch-pr、capture-local、plan-diff が共有する --effort の定義。
// 説明に medium の担当一覧から何を外すかを含むので、担当構成が変わっても同じ文字列を3か所で同期せず一つを直せる。
// run は対象別既定値、save-artifact は low を含まない解決済み値と、それぞれ独自の形式を使う。
// 【補足】末尾の `as const` はリテラル型を保ったまま readonly にする指定。type が string 型ではなく 'string' リテラル型になるため、
// yargs の .option() に渡したとき正しいオプション型として推論される。
export const EFFORT_OPTION = {
  type: 'string',
  choices: [...EFFORT_LEVELS],
  describe:
    'The review effort. `medium` (balanced) drops the adversarial ' +
    'personas (6a/6b/6c), the counter-frame audit (6d) and the ' +
    'language-pitfall and wrapper/proxy specialists (1d/1e) from the ' +
    'required roster; recorded in the plan ' +
    'so check-coverage, agent-prompt --roster and compose-review all ' +
    'read one value. Omit for the full (high) roster.',
} as const;

/**
 * `--deadline`, shared by the three capture commands so the wall is one
 * option with one grammar everywhere: a whole number of minutes, or `none`.
 * Omitted, the capture records the tier's default wall (lib/deadline.ts).
 * Only `fetch-pr` has a `--resume`, so only its help speaks of one: the
 * other two commands' `--help` must not describe a flag they do not take.
 */
// 三つの取得コマンドで共有する --deadline。
// 制限時間をどこでも同じく整数の分数または none で受け付ける。
// 省略時は lib/deadline.ts にある各段階の既定時間を記録する。
// --resume を受け付けるのは fetch-pr だけなので、他二つのヘルプにはそのフラグを出さない。
// 【補足】オプション定義を返すファクトリ関数。resumes=true（fetch-pr）のときだけ --resume に関する説明文を差し込む。
// 値の検証自体はここではなく lib/deadline.ts の validateDeadlineFlag() が行う。
export const deadlineOption = (command: {
  resumes: boolean;
}): { type: 'string'; describe: string } => ({
  type: 'string',
  describe:
    "The review's wall, in minutes, recorded in the plan as a duration from " +
    "the attempt's start — the round builder refuses a reverse-audit round " +
    'that no longer fits inside it plus the tail reserve' +
    (command.resumes ? ', and a `--resume` from a new session renews it' : '') +
    ". Omit for the topology's default (8h on a 3A diff, 12h on a " +
    '3B one, 16h when huge), which bounds a run that has stopped converging ' +
    'without touching a healthy one; `none` records no wall; a wall that ' +
    'cannot hold a convergence (two rounds plus the reserve — at or under ' +
    "ninety minutes under the default reserve, more under the shell's " +
    'reserve / compose-floor overrides) is refused up front, and the ' +
    'fan-out before round 1 spends any wall too. ' +
    (command.resumes
      ? 'Ignored on a resumed run once it parses (the grammar and the ' +
        'default rule still apply; the plan keeps its recorded wall). '
      : '') +
    'A QWEN_REVIEW_DEADLINE_EPOCH in the environment (CI) wins over the ' +
    "flag and the default. An explicit deadline, like the environment's, " +
    "applies the huge tier's round reduction; the default does not. " +
    'Pauses count against the wall and also price the next round; the ' +
    'Review Deadline section of the code-review docs gives the ceilings ' +
    '(about 3h20m / 5h20m / 7h20m on the 8h / 12h / 16h defaults).',
});

export const SEVERITY_FLOORS: ReadonlySet<string> = new Set([
  'critical',
  'suggestion',
  // `auto` is a legal EXPLICIT value too — it is the schema-enumerated
  // default's name, so an operator typing `--severity-floor auto` means
  // "the round-adaptive rule" (overriding a configured floor), not a typo
  // to reject and then promote into a bogus file target.
  // auto は明示指定しても有効。
  // スキーマにある既定値の名前で、--severity-floor auto は設定上の下限を上書きしてラウンドに応じた規則を使うという意味になる。
  // 誤記として拒否した後、架空のファイルパスに繰り上げるような扱いはしない。
  'auto',
]);

export const TOPOLOGIES: ReadonlySet<string> = new Set([
  'minimal',
  // `auto` is a legal EXPLICIT value for the same reason it is for
  // `--severity-floor`: typing `--topology auto` means "the standing
  // effort-driven pipeline", not a typo to reject.
  // --severity-floor と同様に auto の明示指定を認める。
  // --topology auto は従来の作業量に応じた処理を選ぶ正当な指定である。
  'auto',
]);

// The verdict's owner/repo/number are interpolated into `gh` commands by the
// caller, so they must be established trustworthily, not merely extracted:
// the scheme is case-insensitive, the number must END at the path segment
// (`/pull/42oops` is not PR 42), and owner/repo are restricted to GitHub's
// name charset — which as a side effect keeps shell metacharacters out of
// every derived value.
// 判定された所有者・リポジトリ・番号は呼び出し側が gh コマンドに組み込むため、取り出すだけでなく検証する。
// スキームは大小文字を区別せず、番号はパス要素の末尾で終わる必要がある（/pull/42oops は42番ではない）。
// 所有者とリポジトリは GitHub の名前の許可文字に限り、結果としてシェルのメタ文字も各値に入らない。
// 【補足】キャプチャグループ: 1=スキーム / 2=ホスト（任意のポート付き）/ 3=owner / 4=repo / 5=PR 番号。
// 末尾の `(?=$|[/?#])` は先読み（lookahead）で、番号の直後が終端・/・?・# のいずれかであることだけを確認し、その文字は消費しない。
// 例: https://github.com/o/r/pull/42/files → 42 番として一致、…/pull/42oops → 不一致。
const PR_URL_RE =
  /^(https?):\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?=$|[/?#])/i;

// Aone Code CR URLs: `https://code.alibaba-inc.com/<group>[/subgroup…]/<project>/codereview/<global-id>`.
// The trailing number is the global MR id (what the Aone refspec and `a1 mr
// view` key on), carried as the target's `number` exactly like a GitHub PR
// number; when this host is passed on to the subcommands as `--host`, it
// decides the platform (the hint beats the cwd probe) — only WITHOUT a hint
// does detection fall back to the clone's origin remote.
// The group path may be nested (`group/subgroup/project`) — the repo identity
// keeps the last two segments, mirroring aone.parseRemoteUrl. Unlike
// `…/pull/<n>` (which any GHE host legitimately serves), the host is
// constrained to a REAL Aone subdomain: `(?:[A-Za-z0-9-]+\.)+alibaba-inc.com`
// requires a dot boundary, so lookalikes (`evilalibaba-inc.com`,
// `notalibaba-inc.com`) hit the fail-closed invalid-url refusal instead of
// becoming live targets. The family capture is shape-first only — the
// classifier additionally gates the match on the CANONICAL pair
// (isAoneCanonicalHost), so a family-only GHE host's `/codereview/` URL
// stays `invalid-url` instead of becoming a misrouted live target.
// Aone Code の CR は、所定のホストにグループ・任意の下位グループ・プロジェクト・codereview・グローバルIDが並ぶ URL を使う。
// 末尾は Aone の refspec や a1 mr view が使う MR のグローバルIDで、GitHub PR番号と同じく target の number に保持する。
// サブコマンドに --host を渡すとそのヒントでプラットフォームを選び、ヒントがない場合だけ現クローンの origin に戻る。
// グループが入れ子なら aone.parseRemoteUrl と同じく最後の2要素を所有者・リポジトリとして保持する。
// GHE の各ホストで有効な /pull/<n> と違い、正規のドット境界を持つ alibaba-inc.com のサブドメインに限定し、似ただけの名前を invalid-url として拒否する。
// さらに形式で一致した後 isAoneCanonicalHost で正規ホスト2種に絞る。
// そのドメイン内でも GHE 側の /codereview/ を誤って実対象にしない。
// 【補足】キャプチャグループ: 1=スキーム / 2=ホスト / 3=グループパス全体（2 要素以上）/ 4=グローバル MR ID。
const AONE_CR_URL_RE =
  /^(https?):\/\/((?:[A-Za-z0-9-]+\.)+alibaba-inc\.com(?::\d+)?)\/((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)\/codereview\/(\d+)(?=$|[/?#])/i;

/**
 * Case-insensitive: `--effort High` has exactly one plausible meaning, and
 * classifying `High` as a file-path target (as a case-sensitive match once
 * did) sends the caller off to stat a file that does not exist. The verdict
 * always carries the lowercase form.
 */
// 大小文字を区別しない。
// --effort High の意味は明らかで、以前のように High をファイルパスにすると存在しないファイルを調べてしまう。
// 判定値は常に小文字で返す。
function asEffort(value: string): ReviewEffort | null {
  const lower = value.toLowerCase();
  return EFFORT_LEVELS.has(lower) ? (lower as ReviewEffort) : null;
}

// 【補足】asSeverityFloor / asTopology も asEffort と同じく、大小文字を無視して正規化し、無効なら null を返す。
function asSeverityFloor(value: string): ReviewSeverityFloor | 'auto' | null {
  const lower = value.toLowerCase();
  return SEVERITY_FLOORS.has(lower)
    ? (lower as ReviewSeverityFloor | 'auto')
    : null;
}

function asTopology(value: string): ReviewTopology | null {
  const lower = value.toLowerCase();
  return TOPOLOGIES.has(lower) ? (lower as ReviewTopology) : null;
}

/**
 * Single-dash tokens count as flags too: `-c` is never a plausible review
 * target, and classifying it as a file path demoted the real target the
 * user typed right after it into `extraTokens`.
 */
// 先頭がハイフン一つのトークンもフラグとする。
// -c をファイルパスとみなすと、その直後に指定した本来の対象が extraTokens へ落ちてしまう。
function isFlag(token: string): boolean {
  return token.length > 1 && token.startsWith('-');
}

/** What `--deadline` accepts: whole minutes or `none`, whitespace trimmed. */
// --deadline は前後の空白を除き、整数の分数または none を認める。
function isDeadlineValue(token: string): boolean {
  const t = token.trim();
  return /^\d+$/.test(t) || t.toLowerCase() === 'none';
}

function isPureInteger(token: string): boolean {
  return /^\d+$/.test(token);
}

/** A token that classifies as a PR target (number or PR URL). */
// PR の対象に分類されるトークン。
// 番号かPR URL。
function isPrShapedToken(token: string): boolean {
  const shape = classifyToken(token);
  return (
    shape !== null &&
    shape !== 'invalid-url' &&
    (shape.type === 'pr-number' || shape.type === 'pr-url')
  );
}

// tokenizeArgs lives in the CLI-level shared home (utils/shell-args.ts) so
// /audit consumes it without importing across command groups.
// tokenizeArgs は CLI で共有する utils/shell-args.ts に置き、/audit からも別コマンドグループへのインポートなしで使えるようにする。
export { tokenizeArgs } from '../../utils/shell-args.js';

/**
 * `'invalid-url'` marks a token that looks like a URL but is not a valid PR
 * URL. It must not fall through to the `file` classification — a target the
 * user typed as a URL is never a file path, and guessing one would send the
 * caller off to stat a nonsense path instead of surfacing the typo.
 */
// URL に見えるが有効なPR URL ではない値を invalid-url とする。
// ユーザーが URL として入力したものをファイルと推測すると、誤記を伝えず意味のないパスを stat することになるので、file 分類へは落とさない。
// 【補足】1 トークンの分類。戻り値は 3 系統:
//   null = フラグ（対象ではない）/ 'invalid-url' = URL 形だが PR/CR URL として不正 / ReviewTarget = pr-number・pr-url・file。
// 判定順: フラグ → 整数（末尾の句読点は無視）→ GitHub 形式の /pull/ URL → Aone の /codereview/ URL → その他の http(s) URL → ファイル。
// 'local' はここでは返さない（対象トークンが 1 つも無いときに parseReviewArgs() 側で使う）。
function classifyToken(token: string): ReviewTarget | 'invalid-url' | null {
  if (isFlag(token)) return null;
  // A PR number carrying the sentence's own trailing punctuation is still
  // a PR number ("有更新了，重新评审 6711。"): normalise the mark for the
  // integer test only — callers keep the original spelling in extraTokens
  // and warning text, and path-shaped tokens are untouched (review R2-4
  // on #15998).
  // 文末の句読点が付いていても PR 番号はPR番号である（例: 「有更新了，重新评审 6711。」の 6711）。
  // 整数判定のためだけに句読点を正規化する。
  // extraTokens と警告には入力時の綴りを残し、パス形式のトークンには手を加えない（#15998 の R2-4）。
  const integerForm = token.replace(/[.,，。!！?？;；、]+$/, '');
  if (isPureInteger(integerForm)) {
    return { type: 'pr-number', number: Number(integerForm) };
  }
  const urlMatch = PR_URL_RE.exec(token);
  if (urlMatch) {
    const [, scheme, host, owner, repo, num] = urlMatch;
    const lowerHost = host.toLowerCase();
    // Aone serves no `/pull/` pages — a `/pull/<n>` URL on a CANONICAL Aone
    // host is a fabrication (the Aone CR grammar is `…/codereview/<id>`,
    // keyed on the global MR id). Refuse it fail-closed, mirroring the
    // Aone-only constraint on `/codereview/` (a non-Aone host there is
    // refused too). The canonical pair only: a `*.alibaba-inc.com` GHE
    // instance (`ghe.alibaba-inc.com`) legitimately serves `/pull/` pages,
    // and the family wildcard once refused its real PR URLs.
    // Aone は /pull/ ページを提供しないため、正規の Aone ホスト上の /pull/<n> は拒否する。
    // Aone の CR はグローバル MR ID の /codereview/<id> 形式で、Aone 以外に同形式を認めない条件と対になる。
    // Aone の正規2ホストだけに限定する。
    // 同じドメイン配下の ghe.alibaba-inc.com など GHE インスタンスは正当な /pull/ を提供し、以前ドメイン全体に条件を広げた際には実在のPRまで拒否していた。
    if (isAoneCanonicalHost(lowerHost)) return 'invalid-url';
    return {
      type: 'pr-url',
      url: `${scheme.toLowerCase()}://${lowerHost}/${owner}/${repo}/pull/${Number(num)}`,
      host: lowerHost,
      owner,
      repo,
      number: Number(num),
    };
  }
  const aoneMatch = AONE_CR_URL_RE.exec(token);
  if (aoneMatch) {
    const [, scheme, host, groupPath, num] = aoneMatch;
    const lowerHost = host.toLowerCase();
    // A `/codereview/` page exists only on the CANONICAL Aone pair. The
    // grammar above deliberately captures the whole family (shape-first),
    // but a family-only host is a GHE instance: accepting its
    // `/codereview/` URL as a live target would let detection route the
    // explicit GHE host to GitHub and aim fetch/submit at GHE PR #<id> —
    // a target the supplied URL never named as a valid GHE resource.
    // Fail closed, mirroring the `/pull/`-on-Aone refusal above.
    // /codereview/ ページがあるのは Aone の正規2ホストのみ。
    // 上の文法は意図的に同系ドメインの形式全体を拾うが、正規2ホスト以外には GHE インスタンスがある。
    // その URL を認めると、明示した GHE ホストを GitHub に割り当て、URL では正当な GHE 資源として指定していない同番号のPRを取得・投稿対象としてしまう。
    // Aone 上の /pull/ を拒むのと対称に拒否する。
    if (!isAoneCanonicalHost(lowerHost)) return 'invalid-url';
    // Nested-group repos collapse to the last two segments (mirroring
    // aone.parseRemoteUrl), so `…/sub/maxcompute/odps_src/codereview/N`
    // yields owner `maxcompute`, repo `odps_src`.
    // 入れ子グループの owner と repo は aone.parseRemoteUrl と同様に末尾2要素へまとめる。
    // 例えば sub/maxcompute/odps_src の CR は owner が maxcompute、repo が odps_src。
    const segs = groupPath.split('/').filter(Boolean);
    const owner = segs[segs.length - 2];
    const repo = segs[segs.length - 1];
    return {
      type: 'pr-url',
      // The canonicalized URL keeps the FULL path — a collapsed spelling
      // would name a different (possibly nonexistent) repo to anything
      // that re-reads it.
      // 正規化した URL にはパス全体を残す。
      // 縮めたパスを読み直すと、実在しない可能性もある別リポジトリを指してしまう。
      url: `${scheme.toLowerCase()}://${lowerHost}/${segs.join('/')}/codereview/${Number(num)}`,
      host: lowerHost,
      owner,
      repo,
      // Aone targets carry the FULL path — even two-segment ones: the
      // URL pins an exact repo, and the identity gates must compare it
      // against nested-group remotes in BOTH directions (a two-segment
      // target must not match a three-segment remote sharing its tail,
      // nor the reverse).
      // Aone は2要素の場合も含めて対象にグループパスの全体を持つ。
      // URL は厳密に一つのリポジトリを指定するので、入れ子リモートとの識別では両方向とも全要素を比べる。
      // 末尾が同じでも、2要素の対象は3要素のリモートに一致せず、その逆も同じ。
      groupPath: segs.join('/'),
      number: Number(num),
    };
  }
  if (/^https?:\/\//i.test(token)) return 'invalid-url';
  return { type: 'file', path: token };
}

// 【補足】parseReviewArgs() の第 2 引数。settings.json の常設設定と、前回明示した作業量の記憶を渡す。
// CLI 経路では reviewDefaultsFromSettings() / readLastReviewEffort() が、authorization.ts では comment / severityFloor だけが渡される。
interface ReviewArgsDefaults {
  /**
   * The standing default from `review.effort`, raw (`auto` already mapped
   * to undefined by the caller), applied when neither an explicit nor a
   * remembered effort is present. Validated case-insensitively exactly like
   * an explicit flag — an invalid value warns and falls back instead of
   * dropping silently. The `--comment`/`--fix` forcings still override it.
   */
  // review.effort の常設既定値を生で受け取る（auto は呼び出し側が undefined にしている）。
  // 明示値も以前に記憶した値もない場合に使い、フラグと同じく大小文字を区別せず検証する。
  // 不正なら警告して既定に戻し、黙って捨てない。
  // --comment と --fix による強制条件は引き続き優先する。
  effort?: string;
  /** The last valid effort explicitly typed for this project. */
  // このプロジェクトで最後に明示入力された有効な作業量。
  lastUsedEffort?: ReviewEffort;
  /**
   * The standing `review.comment` setting: treat a PR review as if
   * `--comment` was passed. The target binding is untouched — the run still
   * authorises only the PR the arguments name.
   */
  // 常設の review.comment が有効なら、PRレビューは --comment を渡した場合と同様に扱う。
  // 対象を結び付ける条件は同じで、引数で指定したPRについてだけ投稿を認める。
  comment?: boolean;
  /**
   * The standing `review.severityFloor` setting, raw (`auto` already mapped
   * to undefined by the caller). Validated exactly like the flag — a typo
   * warns and falls back to the round-adaptive default.
   */
  // 常設の review.severityFloor の生値。
  // auto は呼び出し側がすでに undefined にしている。
  // フラグと同じ検証を行い、誤記なら警告してラウンドに応じた既定値へ戻す。
  severityFloor?: string;
}

// 【補足】引数文字列を解析する中核関数（ファイル I/O なし。警告は戻り値の warnings に入れるだけ）。
// rememberExplicitEffort は、有効な --effort が明示されたときに呼ばれるコールバック。
// 呼び出し側（parseReviewArgsWithMemory）はこれで「前回の作業量」をファイルに保存する。
// 処理の段階:
//   1. 設定値（defaults.effort / severityFloor）の検証
//   2. 1 回目の走査: 各フラグと値を取り出し、それ以外のトークンと「フラグの無効値」を kept に残す
//   3. 無効値の救済判定: PR らしい無効値は一意なら対象候補として残し、曖昧なら拒否
//   4. 対象の決定: PR 形を優先し、同番号なら URL を優先して、先頭の分類可能トークンを target にする
//   5. topology → comment / resume / fix の有効性 → effort（明示 > 前回値 > 設定 > 対象別既定、さらに強制ルール）
//   6. 確定した値を使って遅延していた警告文を組み立て、severityFloor を決定
export function parseReviewArgs(
  raw: string,
  defaults: ReviewArgsDefaults = {},
  rememberExplicitEffort?: (effort: ReviewEffort) => void,
): ParsedReviewArgs {
  const tokens = tokenizeArgs(raw);
  const warnings: string[] = [];
  const unknownFlags: string[] = [];

  let commentRequestedByFlag = false;
  let fixRequested = false;
  let resumeRequested = false;
  let explicitEffort: ReviewEffort | null = null;
  let explicitFloor: ReviewSeverityFloor | 'auto' | null = null;
  let explicitTopology: ReviewTopology | null = null;
  let recordedHostFlag: string | undefined;

  // The configured default gets the same validation as an explicit flag:
  // settings loading performs no enum validation, so a hand-edited typo
  // reaches this far raw. Discarding it silently would run every review at
  // the built-in default while the operator believes another level is on —
  // the flag path warns on the identical typo, so this one does too.
  // 設定読み込み時に列挙値を検証しないため、手編集した誤記もそのまま届く。
  // 既定設定の値を明示フラグと同様に検証し、黙って破棄して利用者が別の値のつもりで毎回組み込み既定値が使われるのを避ける。
  // フラグで同じ誤記をしたときと同様に警告する。
  let configuredEffort: ReviewEffort | undefined;
  let invalidConfiguredEffort: string | undefined;
  if (defaults.effort !== undefined) {
    const normalized = asEffort(defaults.effort);
    if (normalized !== null) {
      configuredEffort = normalized;
    } else {
      invalidConfiguredEffort = defaults.effort;
    }
  }
  let configuredFloor: ReviewSeverityFloor | undefined;
  let invalidConfiguredFloor: string | undefined;
  if (defaults.severityFloor !== undefined) {
    const normalized = asSeverityFloor(defaults.severityFloor);
    if (normalized === 'auto') {
      // The default's own name: the same round-adaptive rule as an unset
      // setting. The settings caller pre-maps it, but a direct caller must
      // get identical semantics.
      // 既定動作自身の名前で、設定なしと同じラウンド依存の規則。
      // 設定の利用側はあらかじめ変換するが、直接呼ぶ場合も意味をそろえる。
    } else if (normalized !== null) {
      configuredFloor = normalized;
    } else {
      invalidConfiguredFloor = defaults.severityFloor;
    }
  }

  // Warnings about a rejected `--effort` occurrence must state what effort
  // is ACTUALLY in effect — which is not known until every occurrence is
  // seen (a later valid one wins) and the `--comment` override has run. So
  // rejected occurrences are recorded here and their warnings composed at
  // the end; emitting "using the default effort" inline once told the user
  // the default applied while an earlier valid `--effort low` stayed active.
  // 拒否した --effort の警告には、実際に使う作業量を示す。
  // 後から来た有効な指定が優先され、--comment の上書きもあるため、すべてを処理するまでは確定しない。
  // 無効な指定をここで記録し、最後に文章を組み立てる。
  // 以前はその場で「既定値を使う」と出していたが、先の有効な --effort low が実際には有効のままだった。
  // 【補足】EffortIssue の kind: invalid-eq = 等号形式の無効値 / missing = 値なし /
  // discarded = 空白形式の無効値を誤記として破棄 / kept-as-target = 無効値をレビュー対象として採用。
  // 関数内で型エイリアスを宣言しているが、スコープがこの関数に限られるだけで意味は通常の type と同じ。
  type EffortIssue =
    | { kind: 'invalid-eq'; value: string }
    | { kind: 'missing' }
    | { kind: 'discarded'; value: string }
    | { kind: 'kept-as-target'; value: string };
  const effortIssues: EffortIssue[] = [];
  // `--deadline` is not a `/review` flag at all (it belongs to the capture
  // commands), but it takes a value, so its leftovers ride the same
  // disposal pool as the three value flags above: a deadline-shaped value
  // is consumed with the flag, anything else is an invalid value of it and
  // is rescued or discarded exactly as `--effort`'s would be.
  // --deadline は取得コマンドのオプションで、/review のフラグではないが値を取る。
  // 値を取る上の三つのフラグと同じ仕組みで余った値を扱い、期限の形式に合う値はフラグと一緒に消費する。
  // それ以外は --effort の無効値と同じ規則で対象候補として残すか破棄する。
  const deadlineIssues: EffortIssue[] = [];
  const consumedDeadlineValues: string[] = [];
  // `--severity-floor` shares the value-token grammar and therefore the same
  // deferred-warning problem; its issues are a separate list because its
  // resolution sentence is its own.
  // --severity-floor は値トークンの文法も、警告を実際の解決結果まで待つ必要も共通する。
  // 解決時の説明文は固有なので問題は別の一覧に蓄える。
  const floorIssues: EffortIssue[] = [];
  // `--topology` shares the value-token grammar too, for the same reason.
  // --topology も同じ理由で、値トークンの文法を共有する。
  const topologyIssues: EffortIssue[] = [];

  // First pass: pull out flags (and each value-taking flag's value token,
  // when the spaced form legitimately consumes one). Non-flag tokens are kept
  // in order; invalid spaced values are kept as *candidates* whose disposal
  // is decided after we know whether any other token is the target.
  // 最初の走査でフラグを取り出し、空白区切りの形式で正当に値を取る場合はその値も取り出す。
  // フラグ以外の順序は維持する。
  // 空白区切りの無効値は一度候補として保持し、他のトークンが対象になるかを見てから処遇を決める。
  interface Kept {
    token: string;
    /** Set when this token arrived as an invalid value of the named flag. */
    // このトークンが指定フラグの無効な値として現れたときに設定する。
    invalidValueOf?:
      | '--effort'
      | '--severity-floor'
      | '--topology'
      | '--deadline';
  }
  const kept: Kept[] = [];

  // 【補足】1 回目の走査。値を取るフラグ（--host / --effort / --severity-floor / --topology / --deadline）は
  // 「等号形式」と「空白形式（次のトークンを値として消費、i++ で読み飛ばす）」の両方を扱う。
  // 共通パターン: 有効値 → 採用 / 空文字列 → missing として消費 / 末尾か次がフラグ → missing（消費しない）/
  // それ以外の無効値 → kept に invalidValueOf 付きで残し、後段で対象か誤記かを判断する。
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token === '--comment') {
      commentRequestedByFlag = true;
      continue;
    }

    if (token === '--fix') {
      fixRequested = true;
      continue;
    }

    if (token === '--host' || token.startsWith('--host=')) {
      // Recorded verbatim for the write gate's platform binding; the value
      // is consumed either way and never leaks into the target tokens.
      // 書き込み検査でプラットフォームを結び付ける際に使うので、そのまま記録する。
      // どの場合も値はここで消費し、対象のトークンに混ざらない。
      if (token.includes('=')) {
        const value = token.slice(token.indexOf('=') + 1);
        if (value !== '') recordedHostFlag = value;
        continue;
      }
      const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      if (next !== undefined && next !== '' && !isFlag(next)) {
        recordedHostFlag = next;
        i++;
      }
      continue;
    }
    if (token === '--resume') {
      resumeRequested = true;
      continue;
    }

    if (token === '--effort' || token.startsWith('--effort=')) {
      if (token.includes('=')) {
        // `--effort=<value>`: self-contained; never consumes a second token.
        // 等号形式の --effort=<value> は単独のトークンで完結し、次のトークンは消費しない。
        const value = token.slice(token.indexOf('=') + 1);
        const effortValue = asEffort(value);
        if (effortValue !== null) {
          explicitEffort = effortValue;
        } else if (value !== '' && isPrShapedToken(value)) {
          // A PR-shaped value in either flag syntax is the same typo of the
          // same intent — it joins the disposal pool exactly as the spaced
          // form does, so which codebase gets reviewed cannot depend on
          // which syntax happened to be typed (round-8 review finding).
          // どの形式のフラグでも、PRの形をした無効値は同じ指定意図の誤記とみなす。
          // 等号形式でも空白形式と同じ候補一覧へ入れ、どちらで入力したかによってレビュー対象のコードが変わらないようにする（第8ラウンドの指摘）。
          kept.push({ token: value, invalidValueOf: '--effort' });
        } else {
          effortIssues.push({ kind: 'invalid-eq', value });
        }
        continue;
      }
      const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      const nextEffort = next !== undefined ? asEffort(next) : null;
      if (nextEffort !== null) {
        explicitEffort = nextEffort;
        i++;
        continue;
      }
      // A quoted-empty value ('' survives tokenization) is a missing value,
      // not a candidate — and it is CONSUMED, or the leftover '' token would
      // classify as an empty-string file target.
      // 引用した空文字列はトークン化後も残る。
      // 候補ではなく値の欠落として消費し、残った空トークンが空文字列のファイルパスに分類されないようにする。
      if (next === '') {
        effortIssues.push({ kind: 'missing' });
        i++;
        continue;
      }
      if (next === undefined || isFlag(next)) {
        // Flag-final, or followed by another flag: the value is simply
        // missing. Never consume a flag as a value.
        // フラグが末尾、または次もフラグなら値は欠落。
        // 別のフラグを値として消費しない。
        effortIssues.push({ kind: 'missing' });
        continue;
      }
      // Spaced form with an invalid non-flag value. Whether `next` is a
      // discarded typo or the review target is decided below, once we know
      // whether any other token can be the target.
      // 空白形式で次がフラグでない無効値の場合。
      // next を誤記として捨てるかレビュー対象とするかは、他に対象になれるトークンがあるか判明してから決める。
      kept.push({ token: next, invalidValueOf: '--effort' });
      i++;
      continue;
    }

    if (token === '--severity-floor' || token.startsWith('--severity-floor=')) {
      if (token.includes('=')) {
        const value = token.slice(token.indexOf('=') + 1);
        const floorValue = asSeverityFloor(value);
        if (floorValue !== null) {
          explicitFloor = floorValue;
        } else if (value !== '' && isPrShapedToken(value)) {
          kept.push({ token: value, invalidValueOf: '--severity-floor' });
        } else {
          floorIssues.push({ kind: 'invalid-eq', value });
        }
        continue;
      }
      const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      const nextFloor = next !== undefined ? asSeverityFloor(next) : null;
      if (nextFloor !== null) {
        explicitFloor = nextFloor;
        i++;
        continue;
      }
      if (next === '') {
        floorIssues.push({ kind: 'missing' });
        i++;
        continue;
      }
      if (next === undefined || isFlag(next)) {
        floorIssues.push({ kind: 'missing' });
        continue;
      }
      kept.push({ token: next, invalidValueOf: '--severity-floor' });
      i++;
      continue;
    }

    if (token === '--topology' || token.startsWith('--topology=')) {
      if (token.includes('=')) {
        const value = token.slice(token.indexOf('=') + 1);
        const topologyValue = asTopology(value);
        if (topologyValue !== null) {
          explicitTopology = topologyValue;
        } else if (value !== '' && isPrShapedToken(value)) {
          kept.push({ token: value, invalidValueOf: '--topology' });
        } else {
          topologyIssues.push({ kind: 'invalid-eq', value });
        }
        continue;
      }
      const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      const nextTopology = next !== undefined ? asTopology(next) : null;
      if (nextTopology !== null) {
        explicitTopology = nextTopology;
        i++;
        continue;
      }
      if (next === '') {
        topologyIssues.push({ kind: 'missing' });
        i++;
        continue;
      }
      if (next === undefined || isFlag(next)) {
        topologyIssues.push({ kind: 'missing' });
        continue;
      }
      kept.push({ token: next, invalidValueOf: '--topology' });
      i++;
      continue;
    }

    // `--deadline` is a capture-command option (fetch-pr / capture-local /
    // plan-diff), not a `/review` flag — but it takes a value, and the
    // generic unknown-flag arm below would leave that value on the line,
    // where `90` reads as PR #90 and `none` as a file. Consume it, and say
    // which wall the run gets instead.
    // --deadline は fetch-pr、capture-local、plan-diff の取得オプションで /review のフラグではないが、値を取る。
    // 一般の未知フラグと同じ扱いにすると、後ろの 90 を90番のPR、none をファイルと解釈してしまう。
    // 値まで消費し、代わりに適用する制限時間を知らせる。
    if (token === '--deadline' || token.startsWith('--deadline=')) {
      unknownFlags.push('--deadline');
      if (token.includes('=')) {
        const value = token.slice(token.indexOf('=') + 1);
        if (value === '') {
          deadlineIssues.push({ kind: 'missing' });
        } else if (isDeadlineValue(value)) {
          consumedDeadlineValues.push(value);
        } else if (isPrShapedToken(value)) {
          kept.push({ token: value, invalidValueOf: '--deadline' });
        } else {
          deadlineIssues.push({ kind: 'invalid-eq', value });
        }
        continue;
      }
      const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
      if (next === undefined || isFlag(next)) {
        deadlineIssues.push({ kind: 'missing' });
        continue;
      }
      if (next === '') {
        deadlineIssues.push({ kind: 'missing' });
        i++;
        continue;
      }
      if (isDeadlineValue(next)) {
        consumedDeadlineValues.push(next);
        i++;
        continue;
      }
      // Not a deadline: the ordinary invalid-value disposal decides whether
      // it is the target the caller meant (a PR number or URL) or a typo.
      // 期限の値ではないので、通常の無効値と同様に、本来の対象（PR番号やURL）か誤記かを判定する。
      kept.push({ token: next, invalidValueOf: '--deadline' });
      i++;
      continue;
    }

    if (isFlag(token)) {
      unknownFlags.push(token);
      warnings.push(`Unrecognized flag ${JSON.stringify(token)}; ignored.`);
      continue;
    }

    kept.push({ token });
  }

  // Disposal rule for invalid flag values, by what the token could BE:
  // - PR-shaped (a pure number, a PR URL) survives as a target candidate —
  //   `/review --effort 6711` is a user reviewing PR 6711 past a flag
  //   mistake, and an unrelated second typo (`--severity-floor blocker
  //   --effort 6711`) must not change WHICH codebase is reviewed.
  // - File-shaped survives only as the SOLE kept token (`/review
  //   --severity-floor criticl`): beside anything else, `blocker` is an
  //   enum typo, not a path — promoting it would send the caller off to
  //   stat nonsense, and two such typos are two typos, not a target and a
  //   tiebreak.
  // A token the user typed OUTSIDE any flag always outranks a flag value:
  // when one exists, every invalid value is a typo beside the real target.
  // And a PR-shaped rescue must be UNIQUE: two PR-shaped values arriving as
  // invalid flag values (`--severity-floor 6711 --effort 6712`) are an
  // ambiguous invocation — silently reviewing the first would review the
  // wrong PR half the time, so both are refused, loudly, and the review
  // falls back to the local diff nothing contradicted.
  // フラグの無効値は、そのトークンが何を表せるかで扱いを決める。
  // 数字だけやPR URL のような値は対象候補に残す。
  // /review --effort 6711 は、フラグを書き誤ったまま6711番のPRをレビューしようとしていると読める。
  // 無関係な2つ目の誤記（--severity-floor blocker --effort 6711）が加わっても、どのコードをレビューするかは変わってはならない。
  // ファイルらしい値を残すのは、それが唯一の候補の場合だけ（例: /review --severity-floor criticl）。
  // 別の候補の隣の blocker のような列挙値の誤記を架空のパスとして調べず、誤記が二つでも一方を対象に決めない。
  // フラグの外で明示されたトークンは常に優先し、その場合フラグの無効値はすべて誤記となる。
  // 救済できるPRも一意でなければならない。
  // 二つのフラグの無効値に別々のPR番号が指定された場合、最初の番号を選ぶと半分の確率で別のPRを確認するため、両方の拒否を知らせ、明示的に否定されていないローカル差分に戻る。
  // 【補足】例: `/review --effort 6711` → 6711 は他に候補が無いので PR 6711 として救済（警告付き）。
  //        `/review 42 --effort 6711` → フラグ外の 42 が対象になり、6711 は誤記として破棄。
  //        `/review --severity-floor 6711 --effort 6712` → 別々の PR なので曖昧として両方拒否し、local に戻る。
  const soleCandidate = kept.length === 1;
  const isPrShaped = isPrShapedToken;
  const isPrUrlToken = (token: string): boolean => {
    const c = classifyToken(token);
    return c !== null && c !== 'invalid-url' && c.type === 'pr-url';
  };
  // The pool counts BOTH spellings: an `=`-form invalid value never enters
  // `kept` (it was recorded as `invalid-eq` and consumed in place), but it
  // is the same typed PR number — `--severity-floor=6711 --effort 6712`
  // must be exactly as ambiguous as the all-spaced spelling, or the guard
  // is defeated by which syntax happened to be typed.
  // Distinct TARGETS, not distinct strings: `--severity-floor 6711 --effort
  // https://github.com/o/r/pull/6711` are two spellings of one PR and are
  // unambiguous (round-9 finding: a raw-token Set read them as two and
  // silently fell back to the local tree — the very harm the guard exists
  // to prevent). The identity is the classified target's number plus, for
  // a URL, its host/owner/repo. Both flag syntaxes already landed in `kept`
  // above, so the pool sees every spelling.
  // 空白形式と等号形式を両方数える。
  // 等号形式の無効値はその場で消費して invalid-eq として記録するが、入力されたPR番号であることは変わらない。
  // 片方の形式だけで曖昧さをすり抜けないよう、--severity-floor=6711 --effort 6712 も両方を空白で指定した場合と同じ扱いにする。
  // 区別するのは綴りでなく対象で、番号と同じPRのURLなら一つであり曖昧ではない。
  // 第9ラウンドでは元の文字列の Set がそれを二つと数え、ローカルツリーに黙って戻る不具合があった。
  // 分類した番号に、URL ならホスト・所有者・リポジトリを加えて識別する。
  // 上で両形式を kept に取り込むので、候補一覧がどの綴りも扱える。
  const targetKey = (token: string): string => {
    const shape = classifyToken(token);
    if (shape === null || shape === 'invalid-url') return `raw:${token}`;
    if (shape.type === 'pr-number') return `pr:${shape.number}`;
    if (shape.type === 'pr-url')
      // The FULL group path, not the collapsed owner/repo: two nested-group
      // CR URLs that share their last two segments and the global id
      // (`groupA/sub/app` vs `groupB/sub/app`, same N) are DIFFERENT
      // targets and must not dedupe into one.
      // owner と repo に縮めずグループパス全体を使う。
      // 末尾2要素とグローバルIDが同じ入れ子の CR URL でも、groupA/sub/app と groupB/sub/app は別の対象であり、重複として一つにしてはならない。
      return `pr:${shape.number}@${shape.host}/${shape.groupPath ?? `${shape.owner}/${shape.repo}`}`;
    return `raw:${token}`;
  };
  const prShapedKeys = [
    ...new Set(
      kept
        .filter((k) => k.invalidValueOf !== undefined && isPrShaped(k.token))
        .map((k) => targetKey(k.token)),
    ),
  ];
  // Distinct TARGETS. A bare number and a same-number URL name one PR when
  // no other repo is in play (the bare entry merges into the URL's key),
  // but two DIFFERENT repo-qualified keys with the same number name two
  // PRs — the number-only collapse once silently deduped them.
  // 区別するのはPRという対象。
  // 番号だけの指定と同番号のURLは、他のリポジトリがなければ一つのPRで、番号のみの項目をURLのキーに統合する。
  // リポジトリを指定したキーが別々なら、同番号でもPRは二つ。
  // 以前は番号だけにまとめて誤って重複としていた。
  // 【補足】キーの形式は targetKey() による: 番号だけなら "pr:42"、URL なら "pr:42@host/owner/repo"。
  // '@' より前（bare）が同じなら同番号。URL 付きキーは同番号の番号だけのキーを吸収する。
  const distinctPr = new Set<string>();
  for (const k of prShapedKeys) {
    const bare = k.split('@')[0];
    if (k.includes('@')) {
      // Repo-qualified keys are distinct PRs; one subsumes a bare
      // same-number entry already in the set.
      // リポジトリを含む別々のキーはそれぞれ別のPR。
      // 同番号だけの項目がすでにあれば、一つのリポジトリ指定付きキーに含める。
      if (distinctPr.has(bare)) distinctPr.delete(bare);
      distinctPr.add(k);
    } else if (
      ![...distinctPr].some((e) => e === bare || e.startsWith(`${bare}@`))
    ) {
      distinctPr.add(k);
    }
  }
  // VALID CANDIDATES, with the mixed-shape restatement carved out: when the
  // rescue pool holds exactly one distinct PR and a URL spelling of it
  // arrived as an invalid flag value, a POSITIONAL bare number of the same
  // PR restates that PR — it is not a competing valid candidate. Letting it
  // rank as one discarded the URL (the sole carrier of host/platform
  // identity) and retargeted the run onto the cwd clone's same-number PR —
  // `--effort <cr-url> 7` reviewed (and could POST to) the wrong platform
  // (round-12 finding). A DIFFERENT number still outranks, as the user
  // typed it outside any flag.
  // 有効な対象候補から、同じPRを異なる形で繰り返した場合を除く。
  // 救済候補に一つのPRだけがあり、そのURLがフラグの無効値として現れたとき、位置引数の同番号は同じ対象の言い直しで、競合する有効値ではない。
  // 競合とみなすとホスト・プラットフォームを持つ唯一のURLが捨てられ、現ディレクトリのクローンの同番号PRへ対象が変わる。
  // 第12ラウンドでは --effort の後の CR URL と番号7の組み合わせが別プラットフォームのレビューや投稿に結び付いていた。
  // フラグの外で別の番号を明示した場合は引き続きそちらが優先。
  const poolKey = distinctPr.size === 1 ? [...distinctPr][0] : undefined;
  const poolPrNumber =
    poolKey !== undefined
      ? Number(poolKey.split('@')[0].replace(/^pr:/, ''))
      : undefined;
  const poolHasUrlSpelling =
    poolPrNumber !== undefined &&
    kept.some((k) => k.invalidValueOf !== undefined && isPrUrlToken(k.token));
  const hasValidCandidate = kept.some((k) => {
    if (k.invalidValueOf !== undefined) return false;
    if (poolHasUrlSpelling) {
      const c = classifyToken(k.token);
      if (
        c !== null &&
        c !== 'invalid-url' &&
        c.type === 'pr-number' &&
        c.number === poolPrNumber
      ) {
        return false;
      }
    }
    return true;
  });
  if (!hasValidCandidate && distinctPr.size > 1) {
    const shown = kept
      .filter((k) => k.invalidValueOf !== undefined && isPrShaped(k.token))
      .map((k) => JSON.stringify(k.token));
    warnings.push(
      `Ambiguous target: ${shown.join(' and ')} arrived as invalid flag values and name different PRs; refusing to choose between them.`,
    );
  }
  const targetTokens: string[] = [];
  // Of several spellings of the SAME rescued PR, exactly one becomes the
  // target; the rest are the same intent restated, not extra arguments —
  // pushing them all left the operator told "Ignoring extra argument(s)"
  // on the very invocation the dedupe blesses (round-9 finding).
  //
  // The repo-qualified URL spelling OUTRANKS the bare number as the
  // rescued target: it is the only carrier of host/platform identity. A
  // bare-number target flips detection onto the cwd fallback, and the run
  // silently reviews the cwd clone's same-number PR instead of the named
  // platform's — which spelling won depending on token order (round-10
  // finding: a loud refusal at the merge base degraded to a silent
  // wrong-platform retarget).
  // 同じ救済対象のPRに複数の綴りがあれば、対象にするのは一つだけで、残りも余分な引数でなく同じ意図の言い直しとして扱う。
  // すべてを入れていたときは、正当に重複をまとめた呼び出しで「余分な引数を無視」と知らせていた（第9ラウンド）。
  // ホスト・プラットフォームを持つのはリポジトリ指定付きURLだけなので、番号だけより優先する。
  // 番号を採ると現クローンの同番号PRに黙って切り替わり、どちらを先に入力したかで対象が変わる。
  // 第10ラウンドの指摘では、マージベース時の明示的な拒否が別プラットフォームへの無言の切り替えに変わっていた。
  const preferredRescueToken =
    !hasValidCandidate && distinctPr.size === 1
      ? kept.find(
          (k) => k.invalidValueOf !== undefined && isPrUrlToken(k.token),
        )?.token
      : undefined;
  // Each flag's deferred-warning list, keyed by the flag an invalid value
  // arrived as; resolved inside the guard below, where `invalidValueOf` is
  // known to be set.
  // 無効値を受け取ったフラグごとの、後で出す警告の一覧。
  // 下の検査内では invalidValueOf が必ずあるので、そこで選ぶ。
  const issueListFor = {
    '--effort': effortIssues,
    '--severity-floor': floorIssues,
    '--topology': topologyIssues,
    '--deadline': deadlineIssues,
  };
  // 【補足】kept を走査して targetTokens（対象候補の並び）を作る。フラグの無効値は「生き残る」場合だけ候補に入り、
  // その結果（discarded / kept-as-target）を各フラグの issue 一覧に積んで、後で警告文にする。
  let rescuedPr = false;
  for (const k of kept) {
    if (k.invalidValueOf !== undefined) {
      const issues = issueListFor[k.invalidValueOf];
      const survives = isPrShaped(k.token)
        ? !hasValidCandidate && distinctPr.size === 1
        : soleCandidate;
      if (!survives) {
        issues.push({ kind: 'discarded', value: k.token });
        continue;
      }
      if (isPrShaped(k.token)) {
        if (rescuedPr) continue; // same PR, restated — not an extra token（同じPRの言い直しなので、余分なトークンには数えない。）
        // A bare number may not become the rescued target while the
        // same-PR URL spelling is present — the URL carries the identity.
        // 同じPRの URL があれば番号だけを救済先にしない。
        // 対象の識別情報を持つのは URL の方である。
        if (
          preferredRescueToken !== undefined &&
          k.token !== preferredRescueToken &&
          !isPrUrlToken(k.token)
        ) {
          continue;
        }
        rescuedPr = true;
      }
      issues.push({ kind: 'kept-as-target', value: k.token });
    }
    targetTokens.push(k.token);
  }
  // A PR-shaped token outranks a file-shaped one regardless of arrival
  // order: prose typed before a PR number ("有更新了，重新评审 6711")
  // classifies as a file path, and first-token-wins let the sentence steal
  // the target while the number was demoted to extraTokens. An explicit
  // path spelling (`./6711`) is not PR-shaped and stays a file target when
  // no PR-shaped token is present; beside one, the PR wins and the path is
  // disclosed as an extra.
  // PRの形をしたトークンは入力順にかかわらずファイルらしい値より優先する。
  // 「有更新了，重新评审 6711」のように番号の前に文章があると、その文章はファイルパスに分類される。
  // 先着順では文章を対象にし、本来の番号を extraTokens へ送っていた。
  // ./6711 のようにパスとして明示されればPR番号ではなく、他にPR指定がなければそのファイルを使う。
  // PRもあればPRを優先し、パスを余分な引数として明示する。
  const prIdx = targetTokens.findIndex(isPrShapedToken);
  // Whether the PR target is a bare number PROMOTED over preceding prose —
  // a positional guess, not a target the user typed first. The guess may
  // aim the review, but it never grants a public write: comment.effective
  // stays false for it (review R2-1 on #15998), so the write gate, which
  // re-parses this same verbatim record, refuses posting. The warning is
  // decided AFTER the URL preference below, from the token that actually
  // became the target (review R2-2).
  // 先行する文章より優先して番号だけのPRを対象に繰り上げたかを記録する。
  // 先頭でユーザーが選んだ対象ではなく位置関係からの推定であり、レビュー対象にできても公開の書き込みは許可しない。
  // comment.effective を偽に保ち、同じ元入力を再解析する書き込み検査が投稿を拒否する（#15998 の R2-1）。
  // 警告の有無は下の URL 優先規則を適用後、実際に対象になったトークンを基に決める（R2-2）。
  let promotedNumberTarget = false;
  if (prIdx > 0) {
    const promotedShape = classifyToken(targetTokens[prIdx]);
    promotedNumberTarget =
      promotedShape !== null &&
      promotedShape !== 'invalid-url' &&
      promotedShape.type === 'pr-number';
    const [prToken] = targetTokens.splice(prIdx, 1);
    targetTokens.unshift(prToken);
  }
  // Same preference for positional spellings: when the target tokens hold
  // both a bare number and a same-number PR URL, the URL becomes the
  // target regardless of arrival order.
  // 位置引数でも、番号だけと同じ番号のPR URL の両方があれば、どちらが先に来ても URL を対象にする。
  const urlIdx = targetTokens.findIndex(isPrUrlToken);
  if (urlIdx > 0) {
    const [urlToken] = targetTokens.splice(urlIdx, 1);
    targetTokens.unshift(urlToken);
  }

  // Pick the first classifiable target token. A token that looks like a URL
  // but is not a valid PR URL is refused, not guessed at: it goes into
  // `extraTokens` with its own warning instead of becoming the target.
  // 分類できる最初の対象トークンを採る。
  // URL に見えて有効なPR URL でない値は推測せず拒否し、対象にせず専用の警告とともに extraTokens に入れる。
  let target: ReviewTarget = { type: 'local' };
  let targetAssigned = false;
  const extraTokens: string[] = [];
  const trailingExtras: string[] = [];
  for (const tok of targetTokens) {
    const classified = classifyToken(tok);
    // The malformed-URL diagnostic is position-independent: the PR-shape
    // preference above can move a number ahead of a malformed URL, and the
    // refused URL keeps its specific warning instead of demoting into the
    // generic extra-argument line (review nit on #15998).
    // 不正URLの診断は位置に依存しない。
    // PR形式の優先で番号が不正URLより前に移っても、一般の余分な引数の警告に格下げせず、不正URL自身の診断を保つ（#15998 のレビュー指摘）。
    if (classified === 'invalid-url') {
      warnings.push(
        `Unrecognized URL ${JSON.stringify(tok)} — not a PR/CR URL (expected …/pull/<number> or …/codereview/<id>); refusing to guess a target from it.`,
      );
      extraTokens.push(tok);
      continue;
    }
    if (targetAssigned) {
      // A bare number restating the assigned URL target's number is the
      // same intent restated, not an extra argument (mirror of the
      // rescue loop's restatement handling).
      // すでに選んだPR URL と同じ番号だけのトークンは余分な引数でなく同じ意図の言い直し。
      // 救済処理のループと同じ扱いにする。
      if (
        target.type === 'pr-url' &&
        classified !== null &&
        classified.type === 'pr-number' &&
        classified.number === target.number
      ) {
        continue;
      }
      extraTokens.push(tok);
      trailingExtras.push(tok);
      continue;
    }
    target = classified ?? { type: 'local' };
    targetAssigned = true;
  }
  if (trailingExtras.length > 0) {
    warnings.push(
      `Ignoring extra argument(s): ${trailingExtras.map((t) => JSON.stringify(t)).join(', ')}.`,
    );
  }

  const isPr = target.type === 'pr-number' || target.type === 'pr-url';

  // The topology resolves like the effort — an explicit flag beats the
  // standing `auto` default. There is no configured (settings) topology: the
  // minimal arm is an explicit A/B comparison, never a background default.
  // レビュー方式の決定は作業量と同様、明示フラグが既定の auto に優先する。
  // 設定ファイルで方式の既定を選ぶ仕組みはない。
  // minimal は明示的な比較専用で、裏で自動的に使う既定値にはしない。
  const topology: ReviewTopology = explicitTopology ?? 'auto';
  const topologySource: ParsedReviewArgs['topologySource'] =
    explicitTopology !== null ? 'explicit' : 'default';
  // The minimal arm is terminal-only — it neither posts to a PR nor edits a
  // working tree — so both write operations are gated off it, and so is
  // `--resume`: a fresh single pass cannot continue an interrupted pipeline
  // run, and letting `fetch-pr --resume` consume that state would destroy a
  // run this arm never continues. This keeps the guarantee in code rather
  // than in whichever prose the orchestrator reads.
  // minimal 方式は端末内で完結し、PRへ投稿せず作業ツリーも編集しないので、両書き込みを無効にする。
  // --resume も無効にする。
  // 新たな1回読みは中断した処理を継続できず、fetch-pr --resume に状態を消費させると、実際には再開しないレビューが失われる。
  // これをオーケストレーターの読む説明任せにせず、コードで保証する。
  const isMinimal = topology === 'minimal';

  const commentRequested = commentRequestedByFlag || defaults.comment === true;
  // A promoted bare number never grants a public write (review R2-1 on
  // #15998): the positional guess may aim the review, but posting authority
  // requires a target the user typed, and the write gate re-parses this
  // same verbatim record. A URL that superseded the promoted number is an
  // explicit target and keeps its authority.
  // 繰り上げた番号だけでは公開書き込みを許可しない（#15998 の R2-1）。
  // 位置から推定した対象でレビューはできるが、投稿にはユーザーの明示対象が必要で、書き込み検査は同じ元入力を再解析する。
  // 繰り上げた番号に代わって選ばれた URL は明示対象なので、投稿権限を保つ。
  const promotedNumberFinal =
    promotedNumberTarget && target.type === 'pr-number';
  const commentEffective =
    commentRequested && isPr && !isMinimal && !promotedNumberFinal;
  if (commentRequestedByFlag && !isPr) {
    warnings.push(
      'Warning: `--comment` flag is ignored because the review target is not a PR.',
    );
  } else if (commentRequested && isPr && isMinimal) {
    // Only when minimal is THE reason a would-be-effective comment is
    // suppressed: on a non-PR target the comment does not apply anyway, and
    // that case keeps its usual handling above. The text names the source
    // the request actually came from, the same distinction the
    // forced-by-comment warning makes: a setting-driven operator told the
    // `--comment` flag is ignored goes hunting a flag they never typed.
    // 本来は投稿可能だが minimal のためだけに抑制した場合に限る。
    // PR以外ではそもそも投稿対象でないため上の通常処理を使う。
    // 警告には要求元がフラグか設定かを正しく示し、投稿に伴う作業量の強制時と同様に区別する。
    // 設定を使ったユーザーに --comment が無視されたと伝えると、入力していないフラグを探すことになる。
    warnings.push(
      commentRequestedByFlag
        ? 'Warning: `--comment` is ignored because `--topology minimal` is terminal-only — the minimal arm posts nothing.'
        : 'Warning: the `review.comment` setting is ignored because `--topology minimal` is terminal-only — the minimal arm posts nothing.',
    );
  } else if (
    commentRequested &&
    promotedNumberFinal &&
    target.type === 'pr-number'
  ) {
    // Decided after the URL preference, from the token that actually became
    // the target, and fired exactly when the promotion withheld a requested
    // posting authority (review R2-2): a demoted number never draws it, and
    // a re-review nobody asked to post costs no confirmation turn.
    // URL の優先処理が終わり、実際に選んだトークンが分かった後で判断する。
    // 繰り上げのために要求された投稿権限を認めなかった場合だけ知らせる（#15998 の R2-2）。
    // 優先から外れた番号には警告せず、投稿を頼まれていない再レビューに確認の手間を増やさない。
    warnings.push(
      commentRequestedByFlag
        ? `Bare number ${target.number} was promoted to the PR target from prose, so \`--comment\` posting authority is withheld — a count is indistinguishable from a PR id; confirm the intended PR and re-invoke with its number typed first to post.`
        : `Bare number ${target.number} was promoted to the PR target from prose, so the \`review.comment\` setting's posting authority is withheld — a count is indistinguishable from a PR id; confirm the intended PR and re-invoke with its number typed first to post.`,
    );
  }

  const resumeEffective = resumeRequested && isPr && !isMinimal;
  if (resumeRequested && !isPr) {
    warnings.push(
      'Warning: `--resume` flag is ignored because the review target is not a PR — only a PR review has interrupted state to continue.',
    );
  } else if (resumeRequested && isPr && isMinimal) {
    warnings.push(
      'Warning: `--resume` is ignored because `--topology minimal` runs a fresh single pass — it neither continues nor consumes an interrupted run.',
    );
  }

  // `--fix` edits a working tree, so it needs one that outlives the review. A
  // PR review's tree is the ephemeral worktree Step 9 removes; a `local` or
  // `file` review's tree is the user's own checkout.
  // --fix は作業ツリーを編集するので、レビュー後にも残るツリーが必要。
  // PRレビュー用のツリーは Step 9 で削除する一時物で、local または file レビューはユーザー自身のチェックアウトを使う。
  const fixEffective = fixRequested && !isPr && !isMinimal;
  if (fixRequested && isPr) {
    warnings.push(
      'Warning: `--fix` flag is ignored because a PR review runs in an ephemeral ' +
        'worktree that is deleted when the review ends — there is no durable tree to ' +
        'fix. Use `--comment` to publish the findings instead.',
    );
  } else if (fixRequested && isMinimal) {
    warnings.push(
      'Warning: `--fix` is ignored because `--topology minimal` is terminal-only — the minimal arm edits nothing.',
    );
  }

  // 【補足】作業量の優先順位: 明示 --effort > 前回明示した値（last_used）> 設定 review.effort > 対象別既定（PR は high、それ以外は medium）。
  // その後、有効な --comment なら high、有効な --fix で low なら medium に引き上げる（強制ルール）。
  // `ParsedReviewArgs['effortSource']` はインデックスアクセス型で、インターフェースの特定フィールドの型を取り出す書き方。
  let effort: ReviewEffort;
  let effortSource: ParsedReviewArgs['effortSource'];
  if (explicitEffort !== null) {
    effort = explicitEffort;
    effortSource = 'explicit';
  } else if (defaults.lastUsedEffort !== undefined) {
    effort = defaults.lastUsedEffort;
    effortSource = 'last_used';
  } else if (configuredEffort !== undefined) {
    effort = configuredEffort;
    effortSource = 'configured';
  } else {
    effort = isPr ? 'high' : 'medium';
    effortSource = 'default';
  }
  // Posting requires a verified review: an *effective* --comment forces
  // high. An ignored --comment (non-PR target) must not change the effort.
  // 投稿には検証済みのレビューが必要なため、有効な --comment は作業量を high にする。
  // PR以外で無視される --comment は作業量を変えない。
  if (commentEffective && effort !== 'high') {
    effort = 'high';
    effortSource = 'forced-by-comment';
    warnings.push(
      commentRequestedByFlag
        ? '`--comment` requires a verified review; running at high effort.'
        : '`review.comment` is enabled in settings; posting requires a verified review — running at high effort.',
    );
  }
  // Editing the user's files on the strength of an unverified finding is the
  // same mistake as posting one, aimed at their working tree instead of a pull
  // request — and low is unverified by construction (it runs no Step 4). So an
  // effective `--fix` floors the effort at medium, the cheapest tier whose
  // findings a verifier has ruled on. It does NOT force high: medium's findings
  // are verified, and the reverse audit high adds looks for findings that are
  // missing, which is not what deciding whether to apply one turns on.
  //
  // `--fix` and `--comment` cannot both be effective — they require opposite
  // target types — so these two blocks can never fight over the level.
  // 未検証の指摘でユーザーのファイルを編集するのは、未検証の指摘をPRに投稿するのと同じ問題である。
  // low は Step 4 を行わず検証されないので、有効な --fix は検証担当が判定する最も低い段階の medium 以上にする。
  // medium で指摘自体は検証済みになり、high が追加する逆方向の監査はまだ見つかっていない指摘を探すためのもので、既存の指摘を反映するかには必要ない。
  // --fix と --comment は適用できる対象が逆なため、両方が有効になって作業量の決定が衝突することもない。
  if (fixEffective && effort === 'low') {
    effort = 'medium';
    effortSource = 'forced-by-fix';
    warnings.push(
      '`--fix` edits your working tree, so it requires verified findings; running at medium effort.',
    );
  }

  if (effortSource === 'last_used') {
    const example = effort === 'medium' ? 'high' : 'medium';
    warnings.push(
      `No effort level given — reusing ${effort}, the level you typed last time. Type a level like \`/review --effort ${example}\` to change it.`,
    );
  }

  // Now the resolution is final; compose the deferred effort warnings so
  // each states what is actually in effect.
  // ここで作業量が確定したので、保留していた警告を組み立て、それぞれに実際の適用値を示す。
  const resolution =
    effortSource === 'explicit'
      ? `--effort ${effort} (the last valid occurrence) is in effect`
      : effortSource === 'forced-by-comment'
        ? commentRequestedByFlag
          ? '`--comment` forces high effort'
          : 'the `review.comment` setting forces high effort'
        : effortSource === 'forced-by-fix'
          ? '`--fix` forces at least medium effort'
          : effortSource === 'configured'
            ? 'using the configured review.effort'
            : effortSource === 'last_used'
              ? 'using the last explicitly typed effort'
              : 'using the default effort';
  for (const issue of effortIssues) {
    switch (issue.kind) {
      case 'invalid-eq':
        warnings.push(
          `Invalid --effort value ${JSON.stringify(issue.value)}; ${resolution}.`,
        );
        break;
      case 'missing':
        warnings.push(`--effort requires a value; ${resolution}.`);
        break;
      case 'discarded':
        warnings.push(
          `Invalid --effort value ${JSON.stringify(issue.value)} discarded; ${resolution}.`,
        );
        break;
      case 'kept-as-target':
        warnings.push(
          `Invalid --effort value ${JSON.stringify(issue.value)}; treating it as the review target — ${resolution}.`,
        );
        break;
      default:
        break;
    }
  }
  if (invalidConfiguredEffort !== undefined) {
    warnings.push(
      `Invalid review.effort value ${JSON.stringify(invalidConfiguredEffort)} in settings; ${resolution}.`,
    );
  }
  const deadlinePrefix =
    '`--deadline` is an option of the capture commands (`fetch-pr`, ' +
    '`capture-local`, `plan-diff`), not of /review; ignored';
  for (const value of consumedDeadlineValues) {
    warnings.push(
      `${deadlinePrefix} together with its value ${JSON.stringify(value)}.`,
    );
  }
  for (const issue of deadlineIssues) {
    switch (issue.kind) {
      case 'missing':
        warnings.push(`${deadlinePrefix} (it had no value).`);
        break;
      case 'invalid-eq':
        warnings.push(
          `${deadlinePrefix}; its value ${JSON.stringify(issue.value)} is not a deadline.`,
        );
        break;
      case 'discarded':
        warnings.push(
          `${deadlinePrefix}; its value ${JSON.stringify(issue.value)} is not a deadline and was discarded.`,
        );
        break;
      case 'kept-as-target':
        warnings.push(
          `${deadlinePrefix}; its value ${JSON.stringify(issue.value)} is not a deadline — treating it as the review target.`,
        );
        break;
      default:
        break;
    }
  }

  // The floor resolves like the effort — explicit flag over configured
  // setting over the built-in default — except the default is `auto`: the
  // round-adaptive rule, which only Step 6 can resolve (the round comes from
  // the previous posted round's ledger, not fetched yet). Non-PR gating
  // mirrors `--comment`: the floor is a posting rule and rounds exist only
  // for PRs, so an explicit flag on a local/file target warns and is
  // ignored, and a configured setting is silently inert there.
  // 投稿の重大度下限は作業量と同じく明示フラグ、設定値、組み込み既定値の順に決める。
  // ただし既定値は auto で、まだ取得していない直前の投稿の台帳からラウンドを知る Step 6 まで具体的な値は決められない。
  // PR以外では --comment と同様に扱う。
  // 下限は投稿用でラウンドはPRだけにあるため、local や file に対する明示フラグは警告のうえ無視し、設定値だけなら黙って適用対象外とする。
  let severityFloor: ReviewSeverityFloor | 'auto' = 'auto';
  let severityFloorSource: ParsedReviewArgs['severityFloorSource'] = 'default';
  if (explicitFloor !== null && !isPr) {
    warnings.push(
      'Warning: `--severity-floor` flag is ignored because the review target is not a PR.',
    );
  } else if (explicitFloor !== null) {
    severityFloor = explicitFloor;
    severityFloorSource = 'explicit';
  } else if (configuredFloor !== undefined && isPr) {
    severityFloor = configuredFloor;
    severityFloorSource = 'configured';
  }
  const floorResolution =
    severityFloorSource === 'explicit'
      ? `--severity-floor ${severityFloor} (the last valid occurrence) is in effect`
      : severityFloorSource === 'configured'
        ? 'using the configured review.severityFloor'
        : 'using the round-adaptive default';
  for (const issue of floorIssues) {
    switch (issue.kind) {
      case 'invalid-eq':
        warnings.push(
          `Invalid --severity-floor value ${JSON.stringify(issue.value)}; ${floorResolution}.`,
        );
        break;
      case 'missing':
        warnings.push(`--severity-floor requires a value; ${floorResolution}.`);
        break;
      case 'discarded':
        warnings.push(
          `Invalid --severity-floor value ${JSON.stringify(issue.value)} discarded; ${floorResolution}.`,
        );
        break;
      case 'kept-as-target':
        warnings.push(
          `Invalid --severity-floor value ${JSON.stringify(issue.value)}; treating it as the review target — ${floorResolution}.`,
        );
        break;
      default:
        break;
    }
  }
  if (invalidConfiguredFloor !== undefined && isPr) {
    warnings.push(
      `Invalid review.severityFloor value ${JSON.stringify(invalidConfiguredFloor)} in settings; ${floorResolution}.`,
    );
  }

  // The topology's deferred warnings, composed now that the resolution is
  // final — the same shape as the effort's and the floor's.
  // 方式が確定したので、作業量や投稿の下限と同様に保留していた警告を組み立てる。
  const topologyResolution =
    topologySource === 'explicit'
      ? `--topology ${topology} (the last valid occurrence) is in effect`
      : 'using the default topology (auto)';
  for (const issue of topologyIssues) {
    switch (issue.kind) {
      case 'invalid-eq':
        warnings.push(
          `Invalid --topology value ${JSON.stringify(issue.value)}; ${topologyResolution}.`,
        );
        break;
      case 'missing':
        warnings.push(`--topology requires a value; ${topologyResolution}.`);
        break;
      case 'discarded':
        warnings.push(
          `Invalid --topology value ${JSON.stringify(issue.value)} discarded; ${topologyResolution}.`,
        );
        break;
      case 'kept-as-target':
        warnings.push(
          `Invalid --topology value ${JSON.stringify(issue.value)}; treating it as the review target — ${topologyResolution}.`,
        );
        break;
      default:
        break;
    }
  }

  // 【補足】`fn?.(x)` はオプショナル呼び出し。コールバックが渡されていない（undefined）なら何もしない。
  if (explicitEffort !== null) {
    rememberExplicitEffort?.(explicitEffort);
  }

  return {
    target,
    effort,
    effortSource,
    comment: { requested: commentRequestedByFlag, effective: commentEffective },
    fix: { requested: fixRequested, effective: fixEffective },
    severityFloor,
    severityFloorSource,
    topology,
    topologySource,
    ...(recordedHostFlag !== undefined ? { host: recordedHostFlag } : {}),
    resume: { requested: resumeRequested, effective: resumeEffective },
    promotedNumberTarget: promotedNumberFinal,
    extraTokens,
    unknownFlags,
    warnings,
  };
}

// 【補足】parse-args サブコマンド自体の yargs 引数（解析対象の文字列 raw と、その受け取り方）。
interface ParseArgsCliArgs {
  raw: string | undefined;
  stdin: boolean | undefined;
  out: string | undefined;
}

/**
 * The standing defaults from `settings.json` (`review.effort`,
 * `review.comment`), resolved for `parseReviewArgs`: `auto` effort — matched
 * case-insensitively, like every other value on this path — means the
 * built-in rule, so it maps to undefined. Any other value passes through
 * raw — `parseReviewArgs` validates it exactly like an explicit `--effort`
 * (case normalization included), so a typo warns instead of dropping
 * silently.
 */
// settings.json の review.effort と review.comment から parseReviewArgs の常設既定値を用意する。
// 作業量 auto は他の値と同じく大小文字を区別せず、組み込み規則を表す undefined にする。
// それ以外は生の値を渡し、parseReviewArgs が明示 --effort と同じく大小文字の正規化も含めて検証する。
// 誤記は黙って捨てず警告する。
function reviewDefaultsFromSettings(): {
  effort?: string;
  comment?: boolean;
  severityFloor?: string;
} {
  const review = operatorReviewSettings();
  return {
    effort:
      review.effort === undefined || review.effort.toLowerCase() === 'auto'
        ? undefined
        : review.effort,
    comment: review.comment,
    severityFloor:
      review.severityFloor === undefined ||
      review.severityFloor.toLowerCase() === 'auto'
        ? undefined
        : review.severityFloor,
  };
}

// 【補足】前回明示した作業量をファイルから読む。ファイルが無ければ undefined。
// 読み取り失敗や不正な内容は NOTE を標準エラーに出して undefined を返し、レビュー自体は止めない。
function readLastReviewEffort(path: string): ReviewEffort | undefined {
  let value: string;
  try {
    if (!existsSync(path)) return undefined;
    value = readFileSync(path, 'utf8').trim();
  } catch (error) {
    writeStderrLineSafe(
      `NOTE: the remembered review effort at ${path} could not be read (${
        error instanceof Error ? error.message.split('\n')[0] : String(error)
      }); resolving from review.effort and the target default instead. Type \`--effort <level>\` to record a new one.`,
    );
    return undefined;
  }
  const effort = asEffort(value);
  if (effort === null) {
    writeStderrLineSafe(
      `NOTE: ${path} must contain low, medium, or high; got ${JSON.stringify(value)}. Ignoring it; resolving from review.effort and the target default instead. Type \`--effort <level>\` to record a new one.`,
    );
    return undefined;
  }
  return effort;
}

// 【補足】明示された作業量を保存する。ディレクトリは 0o700、ファイルは 0o600（所有者のみ読み書き）で作り、
// atomicWriteFileSync（packages/core の一時ファイル + rename による原子的書き込み）を使う。
// noFollow: true は、保存先がシンボリックリンクでもリンク先をたどらず、リンク自体を置き換える指定（packages/core/src/utils/atomicFileWrite.ts 参照）。
// 失敗しても NOTE を出すだけで処理は続行する。
function writeLastReviewEffort(
  path: string,
  explicitEffort: ReviewEffort,
  resolvedEffort: ReviewEffort,
): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, `${explicitEffort}\n`, {
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
  } catch (error) {
    writeStderrLineSafe(
      `NOTE: the explicit review effort ${explicitEffort} could not be remembered at ${path} (${
        error instanceof Error ? error.message.split('\n')[0] : String(error)
      }); this review still uses ${resolvedEffort}.`,
    );
  }
}

// 【補足】「前回の作業量」の記憶付きで解析する。
//   1. まず記憶なしで解析し、明示 --effort があればそれを保存してその結果を返す
//   2. 明示が無ければ保存済みの値を読み、あれば lastUsedEffort を加えてもう一度解析する（2 回目は保存コールバックなし）
// parseReviewArgs() を純粋関数のまま保つため、ファイル I/O をこのラッパーに分離している。
function parseReviewArgsWithMemory(
  raw: string,
  defaults: ReviewArgsDefaults,
  effortPath: string,
): ParsedReviewArgs {
  let explicitEffort: ReviewEffort | undefined;
  const initial = parseReviewArgs(raw, defaults, (effort) => {
    explicitEffort = effort;
  });

  if (explicitEffort !== undefined) {
    writeLastReviewEffort(effortPath, explicitEffort, initial.effort);
    return initial;
  }

  const lastUsedEffort = readLastReviewEffort(effortPath);
  return lastUsedEffort === undefined
    ? initial
    : parseReviewArgs(raw, { ...defaults, lastUsedEffort });
}

// 【補足】yargs のコマンド定義。handler の流れ:
//   1. raw と --stdin の同時指定、`--` 以降の余分な引数を拒否（例外 → yargs がエラー表示）
//   2. 引数文字列を取得（--stdin なら標準入力全体、末尾の改行 1 つを除去）
//   3. ビルド済みバンドルが古くないか確認して通知
//   4. 前回作業量の保存先を決め、設定値と合わせて解析
//   5. JSON を --out（指定時）と標準出力に書く
export const parseArgsCommand: CommandModule = {
  command: 'parse-args [raw]',
  describe:
    'Parse the /review skill argument string (--comment, --fix, --resume, --effort, --severity-floor, --topology, target disambiguation) and emit the verdict as JSON; pass the string on stdin via --stdin (a positional that begins with a dash never reaches this handler — yargs rejects it as an unknown flag)',
  builder: (yargs) =>
    yargs
      .positional('raw', {
        type: 'string',
        describe:
          'The raw argument string as a single (quoted) argument — only safe when it cannot begin with a dash or contain quotes; otherwise use --stdin',
      })
      .option('stdin', {
        type: 'boolean',
        describe:
          'Read the raw argument string from stdin (one trailing newline is stripped). Immune to flag-first strings and shell quoting; this is the form the /review skill uses.',
      })
      .option('out', {
        type: 'string',
        describe: 'Also write the JSON verdict to this path',
      }),
  handler: (argv) => {
    const { raw, stdin, out } = argv as unknown as ParseArgsCliArgs;
    if (stdin && raw !== undefined) {
      throw new Error(
        'parse-args: pass the raw string either as the positional argument or on --stdin, not both',
      );
    }
    // Tokens after a `--` separator never bind to the [raw] positional —
    // they stay in argv._ — so `parse-args -- '--effort low'` used to
    // return a silently wrong local/default verdict. Refuse instead.
    // argv._ also carries the command path itself, whose shape depends on
    // nesting (`['parse-args']` standalone, `['review', 'parse-args']`
    // under the real CLI) — skip that prefix, or the guard rejects every
    // real nested invocation.
    // -- 区切りの後のトークンは位置引数 [raw] に入らず argv._ に残る。
    // 以前は区切りの後に --effort low を渡すと、誤ってローカル対象と既定作業量が黙って返ったため拒否する。
    // argv._ にはコマンド名の並びも入る。
    // 単独では parse-args、本物の CLI で入れ子なら review と parse-args が先頭にあるので、ここを飛ばして正常な呼び出しまで拒まないようにする。
    const positionals = (argv['_'] as unknown[]).map(String);
    let commandPrefix = 0;
    while (
      commandPrefix < positionals.length &&
      (positionals[commandPrefix] === 'review' ||
        positionals[commandPrefix] === 'parse-args')
    ) {
      commandPrefix++;
    }
    const unbound = positionals.slice(commandPrefix);
    if (unbound.length > 0) {
      throw new Error(
        `parse-args: unexpected extra argument(s) ${JSON.stringify(unbound)} — a raw string that begins with a flag must be passed via --stdin, not after --`,
      );
    }
    const rawStr = stdin
      ? readFileSync(0, 'utf8').replace(/\r?\n$/, '')
      : (raw ?? '');
    // Before anything is parsed: every step after this one runs the BUILT
    // bundle, so a review command edited since that build does not take effect
    // and the run measures the old behaviour without saying so. This is the
    // first command of a fresh review; `drive` repeats the check, because
    // the verifier brief sends agents there without a step 1.
    // 引数解析の前に確認する。
    // 以後の各段階が使うのはビルド済みバンドルなので、直前のビルド以降にレビューコマンドを編集しても反映されず、古い動作を測ったことが分からない。
    // 新規レビューの最初のコマンドで確認し、Step 1 を経ずに検証担当の指示書から呼ばれる drive でも同じ検査を行う。
    const bundleNotice = bundleStalenessNotices(process.argv[1]);
    if (bundleNotice) {
      // `…Safe`, the convention for diagnostics in this subsystem: stderr
      // piped to `head` raises EPIPE, and a warning that kills the review it
      // is warning about would be worse than the staleness it reports.
      // このサブシステムの診断には末尾が Safe の関数を使う。
      // stderr を head にパイプした場合の EPIPE で、古さを知らせるだけの警告がレビューを停止させないようにする。
      writeStderrLineSafe(bundleNotice);
    }

    const projectRoot = process.cwd();
    const effortPath = lastReviewEffortPath(
      projectRoot,
      process.env['QWEN_CODE_PROJECT_DIR'],
    );
    const parsed = parseReviewArgsWithMemory(
      rawStr,
      reviewDefaultsFromSettings(),
      effortPath,
    );
    const json = JSON.stringify(parsed, null, 2);
    if (out) {
      // Step 0's write is the round's FIRST into `.qwen/tmp`: the scratch
      // directory is refused here when the workspace redirected it, before
      // this file — or anything after it — lands through the link.
      // Step 0 の書き込みはこのラウンドで最初の .qwen/tmp への書き込み。
      // ワークスペースが一時ディレクトリを別の場所に向けている場合は、このファイルや後続の成果物がリンク先に書かれる前にここで拒否する。
      if (writesIntoReviewTmp(out)) ensureReviewTmpDir('parse-args');
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, json, 'utf8');
    }
    writeStdoutLine(json);
  },
};
