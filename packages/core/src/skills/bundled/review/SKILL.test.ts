/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱スキル review（`/review` コマンド。PR やローカル差分をサブエージェント群で
// レビューし、GitHub などへ指摘を投稿する大型スキル）のプロンプト文書を検証する回帰テスト。
// 対象は SKILL.md（中核の手順書）と references/ 配下の posting.md・persistence.md・aone.md（判定後に
// 必要に応じて読む参照ファイル）、および設計記録 DESIGN.md。
// SKILL.md はモデルへの指示そのものなので、過去の不具合（Issue/PR 番号付き）を防ぐために足された
// 重要な一文が、後の編集や「圧縮」で消えたり古い文言に戻ったりしないよう、主に次の 2 種類で固定している:
// - expect(body).toContain('...'): その指示文が必ず残っていること
// - expect(body).not.toContain('...'): 廃止した古い指示が復活していないこと（revert guard = 差し戻し防止）
// 個々の文言の意味は SKILL.md / DESIGN.md 側の説明に依存するため、ここでは「何を守っているか」を中心に訳す。
// 関連: packages/core/src/subagents/builtin-agents.ts（レビュー用の組み込みサブエージェント定義）。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BuiltinAgentRegistry,
  REVIEW_BUILTIN_SUBAGENT_TYPE,
} from '../../../subagents/builtin-agents.js';

// 【補足】このテストファイルのディレクトリ（= SKILL.md がある場所）。ESM には __dirname が無いので import.meta.url から求める。
const skillDir = path.dirname(fileURLToPath(import.meta.url));

// Titles may end in one parenthesized qualifier, e.g. "The two-dot phantom
// regressions (PR #6626)", so the match allows a single nested group.
// 日本語: タイトルの末尾には括弧付きの修飾語が 1 つ付くことがある（例: "The two-dot phantom
// regressions (PR #6626)"）ので、正規表現は入れ子のグループを 1 つだけ許す。
// 【補足】POINTER_RE は SKILL.md 内の「(measured; DESIGN.md — <見出し>)」という、実測された事故の
// 記録（DESIGN.md の見出し）への参照（ポインター）を拾う。POINTER_OPEN はその開始部分の文字列。
const POINTER_RE = /\(measured; DESIGN\.md — ([^()\n]+(?:\([^()\n]*\))?)\)/g;
const POINTER_OPEN = '(measured; DESIGN.md — ';

// The verdict-gated reference files (#9787): Step 7, Step 8 and the Aone
// paths live beside the core body and are read on demand. The split moved
// whole sections verbatim, so every revert guard below governs the full
// corpus, whichever file the guarded text now lives in.
// 日本語
// 判定（verdict）に応じて読まれる参照ファイル（#9787）: Step 7、Step 8、Aone 向けの手順は中核の本文の横に置かれ、
// 必要なときに読まれる。分割では節を丸ごとそのまま移したので、以下の差し戻し防止チェックは、
// 守る文が現在どのファイルにあっても、全体（corpus）に対して適用される。
const REFERENCE_FILES = ['posting.md', 'persistence.md', 'aone.md'];

// 【補足】coreBody(): SKILL.md 本体、referenceBody(): references/ 配下の 1 ファイル、
// skillBody(): それらを連結した全文（ほとんどのテストはこの全文に対して照合する）。
function coreBody(): string {
  return fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
}

function referenceBody(name: string): string {
  return fs.readFileSync(path.join(skillDir, 'references', name), 'utf8');
}

function skillBody(): string {
  return [coreBody(), ...REFERENCE_FILES.map(referenceBody)].join('\n');
}

// 【補足】本文から DESIGN.md への参照ポインターの見出し名を全部取り出す。
// matchAll() はグローバル正規表現の全一致を返すイテレーター、`[, title]` は 1 番目のキャプチャだけを受け取る分割代入。
function incidentPointers(body: string): string[] {
  return [...body.matchAll(POINTER_RE)].map(([, title]) => title.trim());
}

// 【補足】DESIGN.md の「## Measured incidents」節（次の `## ` 見出しまで）から、`### ` 見出しの一覧を取り出す。
function incidentHeadings(): string[] {
  const design = fs.readFileSync(path.join(skillDir, 'DESIGN.md'), 'utf8');
  const start = design.indexOf('## Measured incidents');
  const end = design.indexOf('\n## ', start + 1);
  const section = end === -1 ? design.slice(start) : design.slice(start, end);
  return [...section.matchAll(/^### (.+)$/gm)].map(([, title]) => title.trim());
}

describe('bundled review skill', () => {
  it('composes EVERY decided stop — a refused re-rule must not hide behind a clean-stop exit', () => {
    // `qwen review run` completes a decided stop only when a composed
    // verdict exists: a nothing-open ledger composes a no-event Comment,
    // and a stop with no composed artifact is a re-rule the compose gate
    // refused — exit 1, never a silent exit 0 over standing blockers.
    // 日本語: `qwen review run` が「判定済みの停止（decided stop）」を完了させるのは、合成された判定
    // （composed verdict）が存在する場合だけ: 未解決が無い台帳（ledger）は、イベント無しの Comment を合成する。
    // 合成された成果物の無い停止は、合成ゲートが拒否した再判定（re-rule）であり、終了コード 1 になる。
    // 未解決のブロッカーが残っているのに黙って終了コード 0 を返すことは決してない。
    const body = skillBody();
    expect(body).toContain('the stop STILL composes before stopping');
    expect(body).toContain('`stopReRule: { dispositions: [] }`');
    expect(body).toContain('decided stop with no composed artifact');
  });

  it('re-anchors a completed review at the moved head — never abandons it', () => {
    // The maintainer's ruling (PR #15578, "提交评论啊"): head movement posts
    // the completed review at the new head, it does not throw the round
    // away. Both movement paths — the proactive anchorsAtRisk branch and
    // the reactive 422 recovery — must route to the one protocol, and the
    // old abandon-and-restart wording must not survive anywhere in the
    // corpus (a compressor that keeps only one path would re-teach it).
    // 日本語
    // メンテナーの裁定（PR #15578、「提交评论啊」= 「コメントを投稿してよ」）: head（PR の最新コミット）が動いたら、
    // 完了したレビューを新しい head に投稿する。そのラウンドを捨ててはいけない。head 移動を検知する両方の経路
    // ――事前の anchorsAtRisk 分岐と、事後の 422 エラーからの回復――が同じ 1 つの手順に向かう必要があり、
    // 古い「破棄して最初からやり直す」文言は全体のどこにも残ってはならない
    // （片方の経路だけを残す圧縮をすると、古いやり方を再び教えてしまう）。
    const body = skillBody();
    expect(body).toContain(
      'The re-anchor protocol — post the completed review at the new head',
    );
    expect(body).toContain(
      'Do NOT abandon the submission and do NOT restart the review',
    );
    expect(body).toContain('Run the **re-anchor protocol** above');
    // The protocol's honesty machinery: per-finding delta ruling, the
    // unread-delta disclosure, and the post-without-asking ruling.
    // 日本語: この手順の誠実さを保つ仕組み: 指摘ごとの差分（delta）に対する判定、読んでいない差分の開示、
    // 「尋ねずに投稿する」という裁定。
    expect(body).toContain('Rule every finding against the delta');
    expect(body).toContain(
      'head advanced <reviewedSha>..<liveHeadSha> — re-anchored: the delta was ruled per-finding, not fully reviewed',
    );
    expect(body).toContain('**Post the COMMENT without asking**');
    // The bound survives the rename: one pass per review, both paths. （改名後もこの上限は残る: 1 回のレビューにつき 1 回だけ、両方の経路で。）
    expect(body).toContain(
      'a review re-anchors **at most once** for head movement',
    );
    // The deterministic-lint refresh (PR #16001 review): dropping authored
    // findings alone republished the gate's stale blocker. The protocol must
    // recompute the lint at the new head and name the freshness-basis field.
    // 日本語: 決定的 lint の再計算（PR #16001 のレビュー）: 作成した指摘を捨てるだけでは、ゲートの古いブロッカーが
    // そのまま再掲されてしまった。この手順では新しい head で lint を再計算し、鮮度の基準となる項目名を示さなければならない。
    expect(body).toContain('Refresh the deterministic lint at the new head');
    expect(body).toContain('lintDiffPath');
    expect(body).toContain(
      '--diff .qwen/tmp/qwen-review-{target}-reanchor.diff',
    );
    // Round 3: the config trust boundary is the merge base (trusted
    // exceptions survive, head suppressions never read), and an empty
    // refresh diff is a successful parse, not a fallback to the old hunks.
    // 日本語: 第 3 ラウンド: 設定の信頼境界はマージベース（信頼できる例外は残り、head 側の抑制設定は決して読まない）。
    // 再計算した差分が空なのは解析成功であって、古い hunk へのフォールバックではない。
    expect(body).toContain("MERGE-BASE tree's `.github/actionlint.yaml`");
    expect(body).toContain('an EMPTY refresh diff');
    // Round 4: the base config is applied with the worktree as the linter's
    // cwd — path-scoped exceptions are inert in a session-cwd spawn.
    // 日本語: 第 4 ラウンド: ベース側の設定は、レビュー用 worktree を linter のカレントディレクトリにして適用する。
    // セッションのカレントディレクトリで起動すると、パス指定の例外が効かないため。
    expect(body).toContain(
      "applied with the review worktree as the linter's cwd",
    );
    // Revert guards: the abandon-and-restart wording is gone for good. （差し戻し防止: 「破棄してやり直す」文言は完全に削除済みであること。）
    expect(body).not.toContain(
      'Abandon this submission and start the review again',
    );
    expect(body).not.toContain(
      'abandon this submission, say so, and restart at the new SHA',
    );
    expect(body).not.toContain(
      'Do not re-resolve the old findings against the new diff and submit those',
    );
  });

  it('accounts the blocker re-check walk against the inventory — prose alone was skipped', () => {
    // #15974: the walk is prose, and a round posted past a blocker an
    // earlier review had filed. The rule must name the inventory file, the
    // state field, and the cap — the three pieces the arithmetic joins.
    // 日本語: #15974: この巡回（walk）は文章だけの指示だったため、以前のレビューが登録したブロッカーを
    // 素通りしてラウンドが投稿されてしまった。規則では、インベントリのファイル名、状態の項目名、上限の 3 つ
    // ――計算で結び付けられる 3 要素――を明記しなければならない。
    const body = skillBody();
    expect(body).toContain('qwen-review-pr-<n>-context-blockers.json');
    expect(body).toContain('blockerRulings');
    expect(body).toContain(
      'Record the walk as accounting, not just as verdicts',
    );
    expect(body).toContain(
      'an inventory key with no entry is unreviewed scope and caps the verdict at `COMMENT`',
    );
    // The floor/ceiling split: the inventory is the mechanical floor, the
    // semantic walk may rule on more. A rewrite that makes the inventory
    // the CEILING would retire the semantic selection rule.
    // 日本語: 下限と上限の区別: インベントリは巡回の機械的な「下限（FLOOR）」で、意味的な巡回はそれ以上を
    // 判定してよい。インベントリを「上限（CEILING）」にする書き換えは、意味に基づく選択の規則を廃止してしまう。
    expect(body).toContain(
      'The inventory is the mechanical FLOOR of the walk, not its ceiling',
    );
  });

  it('names --dry-run as the only probe and the landed review as never re-submittable', () => {
    // #15853: the sanctioned probe existed in the CLI but was undocumented
    // on the GitHub path, so a 422 diagnosis reached for a curl probe
    // write; and a re-submit over a landed payload replied this round's
    // own roots back to themselves. Both rules must survive in the corpus.
    // 日本語: #15853: 認められた試験手段（probe）は CLI に存在したが GitHub 経路では文書化されていなかったため、
    // 422 エラーの診断で curl による書き込みの試験に手を出してしまった。また、投稿済みの内容に対して再送信すると、
    // そのラウンド自身の指摘が自分自身へ返信されてしまった。両方の規則が全体に残っていなければならない。
    const body = skillBody();
    expect(body).toContain('`--dry-run` is the only sanctioned probe');
    expect(body).toContain('already-posted-this-commit');
    expect(body).toContain('a landed review is never re-submitted');
    expect(body).toContain(
      'The question has a sanctioned, write-free answer: `submit --dry-run`',
    );
  });

  it('rules an unplanned declarer under the eighth coverage failure, not a ninth', () => {
    // `check-coverage` names a declarer whose chunk id the plan does not
    // carry in the SAME `ERROR:` line as the planned ones, so the skill's
    // eight rulings still cover everything the gate prints.
    // 日本語: `check-coverage` は、計画（plan）に無いチャンク ID を宣言したもの（declarer）を、計画済みのものと
    // 「同じ」`ERROR:` 行で示す。そのため、スキルの 8 つの判定規則でゲートが出力するものがすべて網羅される。
    const body = skillBody();
    expect(body).toContain(
      'It reports eight failures, and they are not the same:',
    );
    // INSIDE the eighth bullet, not a bullet of its own — a ninth bullet
    // would be a ninth failure with nothing in the gate to match it.
    // 日本語: 独立した箇条書きではなく 8 番目の箇条書きの「中」に書く。9 番目の箇条書きにすると、
    // ゲート側に対応するものが無い 9 番目の失敗になってしまう。
    const eighth = body
      .split('\n')
      .find((l) => l.startsWith('- **Chunks declared uncoverable**'));
    expect(eighth).toContain(
      'The same line also names a declarer whose chunk id this plan does not carry',
    );
    expect(eighth).toContain(
      'it is listed by that id but is no chunk of this plan',
    );
    expect(eighth).toContain(
      'if you relay it in `uncoverableChunks`, write the bare `chunk <id>`',
    );
    expect(eighth).toContain('under the same ruling.');
  });

  it('routes scope-emptied findings by cited path — superseded only when the bytes are gone', () => {
    // The stop gate cannot tell "every anchored path vanished" from
    // "anchored paths sit byte-identical to the reviewed round" — the slice
    // empties in both shapes — so the bullet must split the ledger by CITED
    // PATHS instead of reporting it wholesale: findings whose cited bytes
    // are gone are SUPERSEDED, never still-standing blockers; findings whose
    // cited file still stands render as still-standing, exactly as the
    // unchanged-since-last-round bullet does. Reporting the list wholesale
    // rendered a standing Critical SUPERSEDED while its bytes still filled
    // the tree, and the stop never surfaced it again.
    // 日本語
    // 停止ゲートは「アンカーしたパスがすべて消えた」場合と「アンカーしたパスがレビュー済みラウンドとバイト単位で
    // 同一のまま」の場合を区別できない（どちらでもスライスが空になる）。そのため箇条書きでは、台帳を一括で報告する
    // のではなく、引用されたパス（CITED PATHS）で分けなければならない: 引用したバイトが消えた指摘は SUPERSEDED
    // （置き換え済み）であり、未解決のブロッカーとしては扱わない。引用したファイルがまだある指摘は、
    // 「前回ラウンドから変化なし」の箇条書きと同様に未解決として表示する。一括で報告していた頃は、バイトがまだ
    // ツリーに残っている未解決の Critical を SUPERSEDED と表示してしまい、停止時に二度と表に出なくなった。
    const body = skillBody();
    expect(body).toContain('nothingToReview: { reason: "scope-emptied" }');
    expect(body).toContain('SUPERSEDED');
    expect(body).toContain(
      'Never render these findings as still-standing blockers',
    );
    // The split itself: the gate's blind spot named, and the still-standing
    // half routed to the unchanged bullet's rendering.
    // 日本語: 分割そのもの: ゲートの死角を明記し、未解決側の半分は「変化なし」の箇条書きの表示方法へ回す。
    expect(body).toContain('the stop gate does not distinguish the two');
    expect(body).toContain(
      "split the cache's still-open findings by their CITED PATHS",
    );
    // R17-2: presence is NOT the key — a discarded change leaves the file
    // present with the cited bytes gone, and no other channel names those
    // paths. The capture publishes the machine-readable split key and the
    // bullet must route through it, both membership directions.
    // 日本語: R17-2: ファイルの有無はキーにならない――変更を破棄するとファイルは残ったまま引用したバイトが消え、
    // そのパスを示す他の経路は無い。キャプチャ処理が機械可読な分割キーを公開しているので、箇条書きは
    // それを経由して、所属する／しない両方向で振り分けなければならない。
    expect(body).toContain('`incremental.scope.supersededPaths`');
    expect(body).toContain('a discarded change leaves the file present');
    expect(body).toContain('IS IN `supersededPaths`');
    expect(body).toContain('NOT in the list sits byte-identical');
    expect(body).not.toContain(
      'A finding whose cited file is STILL PRESENT in the tree',
    );
    // The old routing, which sent the branch down the verbatim-standing
    // path, must not survive anywhere in the skill.
    // 日本語: このケースを「そのまま未解決」の経路に回していた古い振り分けは、スキルのどこにも残ってはならない。
    expect(body).not.toContain(
      "Render the cache's still-open findings exactly as the two branches above do",
    );
    // …and neither may the wholesale-SUPERSEDED instruction the split
    // replaced: a list reported without the path split re-opens the defect.
    // 日本語: ……分割が置き換えた「一括 SUPERSEDED」の指示も残ってはならない。パス分割なしでリストを報告すると、この不具合が再発する。
    expect(body).not.toContain('Name each still-open finding');
  });

  it('keeps the file-review plan family outside every cleanup sweep prefix', () => {
    // Step 9 sweeps `.qwen/tmp/qwen-review-<target>-*`, and ANY
    // `qwen-review-…` family sits inside SOME target's sweep — the target
    // whose token prefixes it. A file literally named `file` (or
    // `file-<X>`) cleaning up while another file review ran swept that
    // review's live plan mid-round (measured), because file reviews take no
    // lease and the plan is re-read all round long. The per-run plan family
    // — the one carrying `<HHMMSS>` — must therefore not start with
    // `qwen-review-`, which is what makes the Step 9 contract "cleanup must
    // never glob its family" structurally true.
    // 日本語
    // Step 9 は `.qwen/tmp/qwen-review-<target>-*` を掃除する。そして `qwen-review-…` で始まるファイル群は
    // どれも、いずれかのターゲット（そのトークンが接頭辞になるターゲット）の掃除範囲に入ってしまう。
    // 文字どおり `file`（または `file-<X>`）という名前のファイルの掃除が、別のファイルレビューの実行中に走り、
    // そのレビューが使用中の計画ファイルをラウンド途中で消してしまった（実測）。ファイルレビューはリース
    // （lease: 使用中の印）を取らず、計画はラウンド中ずっと読み直されるため。したがって実行ごとの計画ファイル群
    // ――`<HHMMSS>` を含むもの――は `qwen-review-` で始まってはならない。これが Step 9 の契約
    // 「掃除はそのファイル群を決して glob しない」を構造的に真にしている。
    // 【補足】テストは本文中の `.qwen/tmp/...-plan.json` のテンプレートを全部集め、`<HHMMSS>` を含むものが
    // `qwen-review-` で始まらないことを確認する。
    const body = skillBody();
    const templates = [
      ...body.matchAll(/\.qwen\/tmp\/([^\n]+?-plan\.json)/g),
    ].map((m) => m[1]);
    const perRun = templates.filter((t) => t.includes('<HHMMSS>'));
    expect(perRun.length).toBeGreaterThan(0);
    for (const t of perRun) {
      expect(t.startsWith('qwen-review-')).toBe(false);
    }
  });

  // 【補足】SKILL.md 側の「(measured; DESIGN.md — 見出し)」参照がすべて DESIGN.md の実在する見出しを指すことを確認する（リンク切れ防止）。
  it('anchors every SKILL.md incident pointer at a DESIGN.md heading', () => {
    const body = skillBody();
    const pointers = incidentPointers(body);
    expect(pointers.length).toBeGreaterThan(0);

    // A pointer the regex cannot parse must fail loudly, not drop silently:
    // every literal opener owes exactly one match.
    // 日本語: 正規表現で解析できない参照は、黙って落とさずはっきり失敗させる: 文字どおりの開始文字列 1 つにつき、ちょうど 1 つの一致が必要。
    let opens = 0;
    for (
      let i = body.indexOf(POINTER_OPEN);
      i !== -1;
      i = body.indexOf(POINTER_OPEN, i + POINTER_OPEN.length)
    ) {
      opens++;
    }
    expect(pointers).toHaveLength(opens);

    const headings = new Set(incidentHeadings());
    for (const title of pointers) {
      // 【補足】expect() の第 2 引数は失敗時に表示するメッセージ。
      expect(
        headings.has(title),
        `SKILL.md points at a missing DESIGN.md heading: "### ${title}"`,
      ).toBe(true);
    }
  });

  // 【補足】逆方向のチェック: DESIGN.md の事故見出しには、必ず SKILL.md 側からの参照がある（孤立した記録を作らない）。
  it('leaves no DESIGN.md incident heading without a SKILL.md pointer', () => {
    const referenced = new Set(incidentPointers(skillBody()));
    for (const title of incidentHeadings()) {
      expect(
        referenced.has(title),
        `DESIGN.md incident heading has no SKILL.md pointer: "### ${title}"`,
      ).toBe(true);
    }
  });

  // 【補足】レビュー中に DESIGN.md（長い設計記録）を読まないという実行時のガード文が残っていることを確認する。
  it('keeps the runtime guard against reading DESIGN.md mid-review', () => {
    expect(skillBody()).toContain(
      'Never `read_file` DESIGN.md during a review.',
    );
  });

  // 【補足】準備段階のコマンドの実行順序の制約（fetch-pr を最初、emit-workflow はルール読み込み後 など）が残っていることを確認する。
  it('pins the setup-batch ordering constraints', () => {
    const body = skillBody();
    expect(body).toContain('`fetch-pr` before all of them');
    expect(body).toContain('`emit-workflow` after the rules load');
    // The re-run ordering, same class as the two above and newer. A side-file
    // `--since` re-run rewrites the fetch report from scratch, while
    // `repo-context` enriches that same file in place: run in the other
    // order the enrichment is silently discarded and the roster builds
    // without the manifest's required agents.
    // 日本語: 再実行時の順序。上の 2 つと同じ種類で、より新しい制約。サイドファイルの `--since` 付き再実行は
    // fetch のレポートを一から書き直す一方、`repo-context` は同じファイルをその場で拡充する。
    // 逆の順序で実行すると拡充内容が黙って捨てられ、マニフェストが要求するエージェントを欠いたまま名簿（roster）が作られる。
    expect(body).toContain(
      '**any side-file `fetch-pr --since` re-run before `repo-context`**',
    );
  });

  // 【補足】#10105: 検証（verify）前に「持ち越し台帳（carried ledger: 以前のラウンドで投稿済みの指摘）」と
  // 重複する候補を、モデルの判断ではなく CLI コマンド（review dedup-candidates）で機械的に除く手順を固定する。
  it('pins the pre-verify carried-ledger dedup as a mechanical step (#10105)', () => {
    const body = coreBody();
    // The command, not prose: the whole point is that the model is out of
    // the matching loop, in the spirit of the script-lint gate.
    // 日本語: 文章ではなくコマンドで行う: 要点は、script-lint ゲートと同じ考え方で、照合のループから
    // モデルを外すことにある。
    expect(body).toContain('review dedup-candidates --plan');
    // The kept list is what shards — a run that shards the raw union pays
    // the verify cost the step exists to end.
    // 日本語: 検証の分割（shard）に使うのは残す（kept）リスト。重複除去前の和集合をそのまま分割すると、
    // この手順が無くすために存在する検証コストを払うことになる。
    expect(body).toContain(
      "**Build the verify shards from the report's `kept` list only.**",
    );
    // The safe-to-be-wrong direction, both halves: the severity guard and
    // the posting-layer backstop.
    // 日本語: 「間違えても安全な」方向の両面: 重大度のガード（Critical の候補は Critical 以外の項目に対して
    // 除外されない）と、投稿層での最後の歯止め（重複の除去）。
    expect(body).toContain(
      'a Critical candidate never drops against a non-Critical entry',
    );
    expect(body).toContain(
      "the posting layer's duplicate drop remains the backstop",
    );
    // A dropped candidate's claim survives through the Step 6 ruling — the
    // sentence that licenses dropping it at all.
    // 日本語: 除外された候補の主張は Step 6 の判定を通じて生き残る――これが、そもそも除外してよい根拠となる一文。
    expect(body).toContain(
      'a matched posted finding is a ledger entry Step 6 still rules on',
    );
    // The pair's reporting transition routes its fresh findings through the
    // same command (the string occurs in BOTH pair bullets, pinned below),
    // or the leak reopens the first time a convergence pair reports.
    // 日本語: ペアの報告フェーズへの移行でも、新しい指摘を同じコマンドに通す（この文字列はペアの両方の箇条書きに
    // 現れ、下で固定している）。そうしないと、収束ペア（convergence pair）が初めて報告した時点で漏れが再発する。
    expect(body).toContain('the report accumulates within the round');
    // The ordering the transition owes: the carried-ledger dedup runs BEFORE
    // the pair's findings merge into the cumulative list, and only its
    // `kept` list merges. Merging first and deduping after strands every
    // dropped candidate in the list under its `— [unverified]` tag — never
    // sharded, never verdict-ruled — and the tag backstop relaunches the
    // very verifier this step exists to save (or a budget-refused relaunch
    // leaves the tag for `compose-review` to cap the verdict on).
    // 日本語
    // 移行時に守るべき順序: 持ち越し台帳との重複除去は、ペアの指摘が累積リストに統合される「前」に行い、
    // 統合するのは `kept` リストだけ。先に統合して後から重複除去すると、除外されたはずの候補がすべて
    // `— [unverified]` タグ付きのままリストに取り残され（分割もされず判定もされない）、タグによる歯止めが、
    // まさにこの手順が節約するはずの検証者を再起動してしまう（予算で再起動が拒否されれば、タグが残って
    // `compose-review` が判定に上限をかける）。
    expect(body).toContain(
      "merge ONLY the report's `kept` list into the cumulative list",
    );
    expect(body).toContain(
      'Dropped candidates never enter the cumulative findings file',
    );
    // The 3B pair bullet carries the same clause — a large-diff re-review
    // with open threads is the motivating shape of this feature, and its
    // transition must shard the deduped `kept` list, not the raw union.
    // 日本語: 3B ペアの箇条書きにも同じ条項がある。未解決スレッドのある大規模差分の再レビューが、この機能の
    // 動機となった状況であり、その移行では生の和集合ではなく重複除去済みの `kept` リストを分割しなければならない。
    const start = body.indexOf('**The convergence pair — 3B');
    const end = body.indexOf('**Do not write the reverse auditor');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section3B = body.slice(start, end);
    expect(section3B).toContain("Step 4's carried-ledger dedup");
    expect(section3B).toContain('merge only its `kept` list');
    expect(section3B).toContain(
      'dropped candidates never enter the cumulative findings file',
    );
  });

  // 【補足】言語固有の落とし穴（1d）とラッパー/プロキシ経路（1e）の確認を、高い effort 時の独立したレビュー観点として残すことを固定する。
  it('keeps the language-pitfall and wrapper/proxy checks as dedicated high-effort angles', () => {
    // #9788: both rode inside Agent 1a's line-by-line brief as bullets, and
    // the walk's rhythm diluted them — a checklist pattern-match and a
    // structural routing expectation are different attention modes from
    // judging each line in its context. Folding them back restores the
    // dilution the split exists to remove.
    // 日本語: #9788: 両方ともエージェント 1a の「1 行ずつ読む」指示の中の箇条書きとして同乗していたが、
    // 巡回のリズムに薄められてしまった。チェックリスト的なパターン照合と構造的な経路の想定は、
    // 各行を文脈の中で判断するのとは別の注意の向け方だからである。1a に戻して畳み込むと、
    // 分割が取り除くために存在する「薄まり」が復活する。
    const body = skillBody();
    // The angles exist as roles of their own, listed among the selectors a
    // relaunch rebuilds.
    // 日本語: これらの観点は独立した役割として存在し、再起動時に再構築されるセレクターの一覧に載っている。
    expect(body).toContain('`1d`');
    expect(body).toContain('`1e`');
    // 1e is high-only AND conditional on the plan's own signal — the gate
    // fails safe (an absent field rosters it), which the skill states.
    // 日本語: 1e は high 専用で、かつ計画自身のシグナルが条件。ゲートは安全側に倒れる（項目が無ければ名簿に入れる）、
    // とスキルに書かれている。
    expect(body).toContain(
      `rostered only when the plan's \`wrapperSignal\` is true`,
    );
    // And 1a no longer carries either clause folded into its row. （そして 1a の行には、もはやどちらの条項も畳み込まれていない。）
    expect(body).not.toContain(
      `the language's own pitfalls, and wrapper/proxy routing`,
    );
  });

  // 【補足】アンカー（前回レビュー済みコミット）の妥当性確認は CLI（fetch-pr --since）の中で行い、
  // オーケストレーター（モデル）が自分で git を叩いて確認しないことを固定する。
  it('keeps anchor validation inside the CLI, not in the orchestrator', () => {
    // The whole point of routing the anchor through `--since`: a hand-run
    // check is one a run can skip, and the skill forbids hand-computed diffs
    // everywhere else. Reverting this section to the pre-`--since` wording
    // restores `git cat-file` / `merge-base --is-ancestor` as orchestrator
    // steps, and nothing else in this file notices — checking out the
    // merge-base SKILL.md leaves every other test here green.
    // 日本語
    // アンカーを `--since` 経由にする目的のすべて: 手動実行のチェックは実行側が飛ばせてしまい、またスキルは
    // 他のあらゆる場所で手計算の diff を禁じている。この節を `--since` 導入前の文言に戻すと、
    // `git cat-file` / `merge-base --is-ancestor` がオーケストレーターの手順として復活するが、このファイルの
    // 他のテストは何も気づかない――merge-base 時点の SKILL.md をチェックアウトしても、ここの他のテストは全部緑のまま。
    const body = skillBody();
    // The bullet's OPENING, which is the only instruction that makes `--since`
    // fire on the primary (cache) path at all. Repo-wide sweep found zero
    // assertions naming the cache file or `lastCommitSha`, so a revert to the
    // pre-PR ordering — cache read beside the fetch report, after `fetch-pr` —
    // silently degrades every cached-anchor round to a full review.
    // 日本語
    // 箇条書きの「冒頭」。これが、主経路（キャッシュ）で `--since` をそもそも発動させる唯一の指示。
    // リポジトリ全体を調べてもキャッシュファイルや `lastCommitSha` を名指しするアサーションは 0 件だったので、
    // PR 前の順序（fetch レポートの横でキャッシュを読む、`fetch-pr` の後）に戻されると、キャッシュから
    // アンカーを得るすべてのラウンドが黙って全体レビューに劣化してしまう。
    expect(body).toContain(
      'read `.qwen/review-cache/pr-<n>.json` **before** `fetch-pr`',
    );
    expect(body).toContain(
      'pass BOTH fields to the fetch verbatim: `--since <lastCommitSha> ' +
        '--since-model <lastModelId>`',
    );
    expect(body).toContain(
      '**You never run `git` against an anchor yourself**',
    );
    // All three prohibitions. The two this test's own comment names — the
    // hand-run `cat-file` and `merge-base --is-ancestor` — were covered by no
    // assertion, so a partial revert restoring exactly the checks
    // `fetch-pr --since` exists to own shipped green. (The age-rule pins
    // further down name different commands with different operands, in a
    // different section, and do not reach this sentence.)
    // 日本語
    // 3 つの禁止事項すべて。このテスト自身のコメントが挙げる 2 つ――手動の `cat-file` と
    // `merge-base --is-ancestor`――はどのアサーションでも守られていなかったため、`fetch-pr --since` が
    // 担うために存在するチェックをちょうど復活させる部分的な差し戻しが、緑のまま出荷された。
    // （下の方にある有効期限（age）規則の固定は、別の節で別の引数を持つ別のコマンドを名指ししており、この文には及ばない。）
    expect(body).toContain('no `git diff <sha>..HEAD`');
    expect(body).toContain('no `cat-file`, no `merge-base --is-ancestor`');
    // The report field the check acts on, and the separation the reason
    // taxonomy rests on: one field names the CAUSE, another says whether a
    // plan exists.
    // 日本語: チェックが参照するレポートの項目と、理由の分類が依拠する区別: ある項目は「原因」を示し、
    // 別の項目は計画（PLAN）が存在するかを示す。
    expect(body).toContain(
      '**Whether a PLAN exists is a separate field: `diffPath`.**',
    );
    // …and the re-run instruction, including the flag-replacement rule that
    // keeps a second `--since`/`--since-model` from reading as two anchors.
    // 日本語: ……そして再実行の指示。2 つ目の `--since`/`--since-model` が 2 つのアンカーとして読まれないよう、
    // フラグを「置き換える」規則も含む。
    expect(body).toContain(
      'REPLACING any `--since` and any `--since-model` it already carries, ' +
        'never appending a second one',
    );
    // The marker recovery re-run must carry BOTH fields, taken from the side
    // file's `sha`/`model` pair. The command "above" it carries neither on this
    // path (no cache), or another model's when the cache anchor was withheld —
    // so a reader who copies the model half from there is refused as
    // `cross-model-anchor` and reviews the full diff. Sliced to THIS sentence
    // — the same `--since <sha>` words occur in the cache path, where they are
    // already correct — so the assertion cannot be satisfied by that other
    // occurrence.
    // 日本語
    // マーカーからの回復時の再実行は、サイドファイルの `sha`/`model` の組から取った両方の項目を渡さなければならない。
    // その「上の」コマンドは、この経路（キャッシュ無し）ではどちらも持たないか、キャッシュのアンカーが保留された場合は
    // 別モデルのものを持っている。そこからモデル側だけを写すと `cross-model-anchor` として拒否され、全体差分を
    // レビューすることになる。同じ `--since <sha>` という語はキャッシュ経路（そこでは既に正しい）にも現れるので、
    // 他の出現箇所でアサーションが満たされないよう、「この文」だけを切り出して照合する。
    const reRunAt = body.indexOf(
      're-run the `fetch-pr` command from above with',
    );
    expect(reRunAt).toBeGreaterThan(-1);
    const reRunSentence = body.slice(
      reRunAt,
      body.indexOf('never appending a second one', reRunAt),
    );
    expect(reRunSentence).toContain('--since-model');
  });

  // 【補足】差分のみレビュー（incremental）が有効なときの説明に、廃止した範囲モデル（since..head）の表現が戻っていないことを確認する。
  it('describes the effective incremental scope without the retired range model', () => {
    // The `effective: true` bullet used to call the report's diff `since..head`
    // — the full-range model the narrowing replaced. Naming that range invites
    // a reader to hand the anchor to git, which this same section forbids; the
    // published scope is `incremental.scope`'s file classes.
    // 日本語: `effective: true` の箇条書きは以前、レポートの差分を `since..head` と呼んでいた――絞り込みが置き換えた
    // 全範囲モデルである。その範囲を名指しすると、読み手がアンカーを git に渡したくなるが、それはこの同じ節が禁じている。
    // 公開されるスコープは `incremental.scope` のファイル分類（deltaFiles など）である。
    const body = skillBody();
    const at = body.indexOf('`effective: true` (no `upToDate`)');
    expect(at).toBeGreaterThan(-1);
    const rest = body.slice(at + 1);
    const nextBullet = rest.indexOf('\n    - `');
    expect(nextBullet).toBeGreaterThan(-1);
    const bullet = rest.slice(0, nextBullet);
    expect(bullet).not.toMatch(/since\.\.head/);
    expect(bullet).toContain('`deltaFiles`');
    expect(bullet).toContain('`interaction[]`');
    expect(bullet).toContain('`contextFileCount`');
  });

  // 【補足】fetch の拒否理由のうち、回復フローが再試行してよいものとダメなものの区別を固定する。
  it('pins which refusal reasons the recovery flow may retry', () => {
    // The orchestrator's recovery loop acts on this prose alone, and the
    // producer deliberately manufactures both planless shapes. Deleting the
    // retry exception strands the one shape a re-run fixes; widening the
    // retryable set re-refuses a dead anchor every round forever.
    // 日本語: オーケストレーターの回復ループはこの文章だけを頼りに動き、生成側は計画の無い 2 つの形をあえて作り出す。
    // 再試行の例外を消すと、再実行で直る唯一の形が取り残される。再試行可能な集合を広げると、死んだアンカーを
    // 毎ラウンド永遠に拒否し続ける。
    const body = skillBody();
    expect(body).toContain(
      'Every other reason is deterministic for the same sha and must NOT be retried',
    );
    expect(body).toContain('Retry that one, once.');
    // The once-cap's re-keyed shape: a base-less `capture-failed` is the
    // retryable class, but git's exit status cannot split its transient
    // member from its deterministic one (a deleted remote base exits 128
    // identically), so the retry is bounded to one.
    // 日本語: 「1 回だけ」の上限のキーを変えた形: ベースの無い `capture-failed` は再試行可能な分類だが、git の終了コードでは
    // 一時的な失敗と決定的な失敗を区別できない（リモートのベースが削除されても同じく 128 で終わる）ので、再試行は 1 回に限る。
    expect(body).toContain(
      'One shape of `capture-failed` retries ONCE, not forever',
    );
    expect(body).toContain('`baseFetchFailed: true`');
    // The re-key's premise: a planless partition failure cannot be
    // base-less, so the cap no longer keys on `partition-failed` at all.
    // 日本語: キー変更の前提: 計画の無い partition の失敗はベースが無いことはありえないので、上限はもはや
    // `partition-failed` をまったくキーにしない。
    expect(body).toContain(
      'a planless `partition-failed` always carries a `mergeBaseSha`',
    );
    // The narrowing reason is deterministic for the same sha like every other
    // non-infrastructure one: the same two captures select the same hunks. A
    // future edit moving it into the retryable set would re-narrow to nothing
    // every round, forever.
    // 日本語: 絞り込みの理由（nothing-to-narrow）は、インフラ以外の他の理由と同じく、同じ sha なら決定的:
    // 同じ 2 つのキャプチャは同じ hunk を選ぶ。将来の編集でこれを再試行可能な集合に移すと、毎ラウンド永遠に
    // 何も無いところへ絞り込み直すことになる。
    expect(body).toContain('`nothing-to-narrow` re-narrows identically');
    expect(body).toContain('found no common ancestor at all');
    // The narrowing reason's definition in the enumeration and the retryable
    // set's membership, pinned outright: the recovery loop reads both, and a
    // rename of the one or a widening of the other ships green without them.
    // 日本語: 列挙における絞り込み理由の定義と、再試行可能な集合の構成要素を、そのまま固定する。回復ループは両方を読むので、
    // 片方の改名やもう片方の拡大は、これらが無いと緑のまま出荷されてしまう。
    expect(body).toContain(
      '`nothing-to-narrow` (the narrowing found nothing it could publish',
    );
    expect(body).toContain('(`base-untrusted`, `capture-failed`:');
  });

  // 【補足】保存されるレポートの来歴（provenance）に、そのラウンドが実際にレビューした範囲を記録することを固定する。
  it('records the range the round actually reviewed in provenance', () => {
    // A saved report is read by someone who cannot re-derive its scope, so
    // recording the merge base for a round that reviewed `diffBase..head`
    // hands that reader a range the run never had.
    // The whole rule, not its opening clause. The discriminating CONDITION
    // and the fallback half were each pinned by nothing: deleting the
    // condition, flipping it to `and upToDate`, or swapping the fallback for
    // `fetchedSha` all shipped this file green, and each one records a scope
    // the run never had.
    // 日本語
    // 保存されたレポートは、そのスコープを再計算できない人が読む。だから `diffBase..head` をレビューしたラウンドに
    // マージベースを記録すると、その読み手に、実行が一度も持たなかった範囲を渡すことになる。
    // 冒頭の条項だけでなく規則全体を固定する。区別のための「条件」と代替（fallback）の半分は、どちらも
    // 何にも固定されていなかった: 条件を消す、`and upToDate` に反転させる、代替を `fetchedSha` に入れ替える、
    // のいずれでもこのファイルは緑のまま出荷され、どれも実行が持たなかったスコープを記録してしまう。
    expect(skillBody()).toContain(
      '`incremental.diffBase` on a delta-scoped round (`incremental.effective` and no `upToDate`)',
    );
    expect(skillBody()).toContain('`mergeBaseSha` on every other');
  });

  // 【補足】差分レビューのアンカーは「同じモデルがレビューしたもの」に限るというゲートを、キャッシュ経路と
  // マーカー（回復）経路の両方で固定する。別モデルのレビュー結果を前提に差分だけ見ると、見落としが生じるため。
  it('pins the same-model gate on both incremental-anchor paths', () => {
    // The gate is prompt-level, and it survived main's move of the scoping
    // into `fetch-pr --since` (#9100) with its wording rewritten: the cache
    // path must not PASS a cross-model anchor at all — `fetch-pr` validates
    // an anchor against the history, never against who certified it, so a
    // gate applied after the call is no gate — and the recovery path gates
    // on the marker's own `model`, which this PR is what adds. A revert or
    // paraphrase of either clause must fail here; the unit suites pin the
    // identity's carriage, not these instructions.
    // 日本語
    // このゲートはプロンプトのレベルにあり、main がスコープ決定を `fetch-pr --since` に移した際（#9100）にも、
    // 文言を書き換えた形で生き残った: キャッシュ経路では別モデルのアンカーをそもそも「渡して」はならない――
    // `fetch-pr` はアンカーを履歴に照らして検証するが、誰が保証したかには照らさないので、呼び出し後に適用する
    // ゲートはゲートにならない――そして回復経路は、マーカー自身の `model`（この PR が追加したもの）でゲートする。
    // どちらの条項でも差し戻しや言い換えはここで失敗しなければならない。単体テスト群が固定しているのは
    // 識別子の受け渡しであって、これらの指示ではない。
    const body = skillBody();
    // Cache path: BOTH fields are copied to the command, and the gate is
    // ruled there. Reverting to a hand-applied comparison is the bug, not the
    // fix — `{{model}}` interpolates the bare id while every identity the CLI
    // records is provider-qualified, so the two sides were never the same
    // kind of string and two providers exposing one name compared equal.
    // 日本語
    // キャッシュ経路: 両方の項目をコマンドに写し、ゲートの判定はそこで行われる。手で比較する方式に戻すのは
    // 修正ではなく不具合――`{{model}}` は素の ID を埋め込む一方、CLI が記録する識別子はすべてプロバイダー修飾付きなので、
    // 両者はそもそも同じ種類の文字列ではなく、同じ名前を公開する 2 つのプロバイダーが等しいと判定されてしまった。
    expect(body).toContain(
      '--since <lastCommitSha> --since-model <lastModelId>',
    );
    expect(body).toContain('**Copy them; do not compare them to anything.**');
    expect(body).toContain('`cross-model-anchor`');
    // No identity comparison may survive anywhere in the prompt: six review
    // rounds closed one channel each and the next round found another, and
    // this is what makes the class closed by construction rather than by
    // another point fix.
    // 日本語: 識別子の比較はプロンプトのどこにも残ってはならない: 6 回のレビューラウンドがそれぞれ 1 つの経路を塞ぎ、
    // 次のラウンドがまた別の経路を見つけた。これが、場当たり的な修正の積み重ねではなく、構造的にこの種類の問題を塞ぐ方法。
    expect(body).not.toMatch(/`lastModelId` equals/);
    expect(body).not.toMatch(/model matches|model differs/);
    // Recovery path: the marker carries the certifying identity now, so the
    // "no `lastModelId` in the marker" premise main wrote against is gone.
    // 日本語: 回復経路: マーカーは今や保証した識別子を持つので、main が前提として書いた「マーカーに `lastModelId` は無い」は成り立たない。
    expect(body).toContain('the marker carries `model` beside its `sha`');
    expect(body).not.toContain('there is no `lastModelId` in the marker');
    // …and, unlike the cache path, its gate is RULED BY THE CLI. The two
    // identities are not comparable in prompt text — the marker's is
    // provider-qualified, `{{model}}` is the bare id — so an instruction to
    // compare them by hand is the bug, not the fix. Reverting to one must
    // fail here.
    // 日本語: ……そしてキャッシュ経路と違い、こちらのゲートは CLI が判定する。2 つの識別子はプロンプトの文章では比較できない
    // ――マーカーのものはプロバイダー修飾付き、`{{model}}` は素の ID――ので、手で比較せよという指示は修正ではなく不具合。
    // そうした指示に戻せばここで失敗しなければならない。
    expect(body).toContain(
      '**the same-model gate on this path is RULED FOR YOU',
    );
    expect(body).toContain('do not compare the two identities yourself');
    expect(body).not.toMatch(
      /side file's anchor is passed as `--since` only when that `model` equals/,
    );
    // A section with no verdict at all is a mismatch, not a pass: the side
    // file can outlive the round that vouched for it.
    // 日本語: 判定をまったく書いていない節は不一致であって合格ではない: サイドファイルは、それを保証したラウンドより長く残りうる。
    expect(body).toContain('A ledger section that states no verdict');
    // …and the recovery path is reached from a cache-path WITHHOLD too, not
    // only from an absent or refused anchor. Without that clause a round
    // whose cache held another model's anchor stops at the cache and never
    // looks at the marker — which may hold one this model certified.
    // 日本語: ……そして回復経路には、アンカーが無い・拒否された場合だけでなく、キャッシュ経路で保留された場合からも到達する。
    // その条項が無いと、キャッシュに別モデルのアンカーがあったラウンドはキャッシュで止まり、マーカー（このモデルが
    // 保証したものを持っているかもしれない）を見に行かない。
    expect(body).toContain(
      'including the case where it HELD one that the cache-path gate withheld',
    );
    // The work list crosses models even when the anchor does not. （アンカーがモデルをまたげなくても、作業リストはモデルをまたいで引き継がれる。）
    expect(body).toContain('the work list carries across models');
  });

  // 【補足】3B（大規模差分向けトポロジー）の収束ペアの 2 ラウンドを、生成した 1 つのワークフローでまとめて起動することを固定する。
  it('launches the 3B convergence pair in one generated workflow', () => {
    // The pair's wall-clock saving exists only while both rounds go out
    // together: a later edit serializing the skill while the prompt-builder
    // tests stay green (they call each round builder themselves) restores
    // the extra round wall. Bounded to the 3B section so the 3A pair's
    // identical phrasing cannot satisfy it.
    // 日本語: ペアによる実時間の短縮は、両ラウンドが同時に送り出される間だけ成り立つ。プロンプト生成側のテストが緑のまま
    // （各ラウンドの生成関数を自分で呼ぶため）スキルを逐次実行に変える後の編集があると、余分な 1 ラウンド分の待ち時間が戻る。
    // 3A ペアの同じ言い回しで満たされないよう、3B の節に範囲を限定している。
    const body = skillBody();
    const start = body.indexOf('**The convergence pair — 3B');
    const end = body.indexOf('**Do not write the reverse auditor');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = body.slice(start, end);
    expect(section).toContain('`--all-chunks --round 1`');
    expect(section).toContain('`--all-chunks --round 2`');
    expect(section).toContain('in one generated workflow');
    expect(section).toContain('emit-workflow --batch');
    // The reporting transition is the fix for the round-0 blocker; a revert
    // dropping it must fail here, not slip through.
    // 日本語: 報告フェーズへの移行は、ラウンド 0 のブロッカーへの修正。それを落とす差し戻しは見逃さずここで失敗させる。
    expect(section).toContain('wait for BOTH fan-outs');
    expect(section).toContain('every shard passed as `--round 2`');
  });

  // 【補足】初期の 2 つのトポロジー（Step 3A / 3B）がどちらも、手書きのエージェント呼び出しではなく
  // `review emit-workflow` が生成する固定のワークフローを 1 回のフォアグラウンド呼び出しで起動することを確認する。
  // frontmatter（`---` で区切られた先頭部分）の許可ツールに workflow が入っていることも確認している。
  it('routes both initial topologies through the fixed workflow emitter', () => {
    const body = coreBody();
    for (const [start, end] of [
      ['## Step 3A:', '## Step 3B:'],
      ['## Step 3B:', '### Whole-file invariant agents'],
    ]) {
      const section = body.slice(body.indexOf(start), body.indexOf(end));
      const commands = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(
        ([, command]) => command,
      );
      expect(commands).toHaveLength(1);
      expect(commands[0]).toContain('review emit-workflow --plan');
      expect(commands[0]).toContain('--rules');
      expect(commands[0]).not.toContain('agent-prompt');
      expect(section).toContain('foreground `workflow` call');
    }
    expect(body.split('---')[1]).toMatch(/^ {2}- workflow$/m);
    expect(body).toContain('`run_in_background: false`, without `args`');
    expect(body).not.toContain(
      'invoking all `agent` tools in a **single response**',
    );
  });

  // 【補足】ドキュメント中心の差分向けの「docs-nav」ナビゲーションプロファイルでも、ワークフロー経由で 1 人のレビュアーを
  // 起動し、逆方向の監査（reverse audit）を行わないことを確認する。
  it('keeps focused navigation on workflow dispatch without reverse auditors', () => {
    const body = coreBody();
    const start = body.indexOf('**Automatic navigation profile:**');
    expect(start).toBeGreaterThan(-1);
    const focused = body.slice(start, body.indexOf('\n\n', start));
    expect(focused).toContain('`emit-workflow`');
    expect(focused).toContain('`scriptPath`');
    expect(focused).toContain('ONE foreground `workflow` call');
    expect(focused).toContain('single `docs-nav` reviewer');
    expect(focused).toContain('Skip Step 5 entirely');
    expect(focused).not.toContain('agent-prompt --roster');

    const batch = body.slice(
      body.indexOf('### Batch verification'),
      body.indexOf('**Do not write the verifier'),
    );
    expect(batch).toContain('except for `reviewProfile: "docs-nav"`');
    expect(batch).toContain('in the same generated workflow');
    expect(batch).toContain('combine all successful manifests');
    expect(batch).toContain(
      'At medium or for `reviewProfile: "docs-nav"`, there is no reverse audit',
    );
  });

  // 【補足】SKILL.md に記録された後続コマンド（bash ブロック内の `${QWEN_CODE_CLI:-qwen}` 呼び出し）が、
  // 選んだ波（wave）のマニフェストを必ず出力するようになっていることを確認する。
  it('makes every recorded follow-up command produce a manifest for the selected wave', () => {
    const body = coreBody();
    const commands = [...body.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap(
      ([, block]) => block.split(/(?=^"\$\{QWEN_CODE_CLI:-qwen\}")/m),
    );
    const builders = commands.filter((command) =>
      command.startsWith('"${QWEN_CODE_CLI:-qwen}" review agent-prompt '),
    );
    // invariant-a (Step 3D repair), verify (Step 4), the two reverse-audit
    // builds (Step 5), and the Step 6B fix-audit — one agent, still a
    // recorded follow-up, so still a manifest riding `emit-workflow
    // --batch`, never a hand-carried prompt.
    // 日本語: invariant-a（Step 3D の修復）、verify（Step 4）、2 つの逆方向監査の生成（Step 5）、そして Step 6B の
    // 修正監査――エージェント 1 つだが記録された後続処理なので、やはり手で運ぶプロンプトではなく、
    // `emit-workflow --batch` に乗るマニフェストとなる。
    // 【補足】つまり agent-prompt を呼ぶ 5 つのコマンドすべてが `--batch` 付きで、結果を .json に保存し、
    // `| head` で切り詰めていないことを確認している。
    expect(builders).toHaveLength(5);
    for (const command of builders) {
      expect(command).toContain('--batch');
      expect(command).toMatch(/> [^\n]+\.json/);
      expect(command).not.toContain('| head');
    }
    expect(body).toContain('Never glob historical manifests or prompt records');
    expect(body).toContain('include a manifest after exit 4/5');
    expect(body).toContain('If no build succeeded, invoke no workflow');
    expect(body).toContain("round _k+1_ plus round _k_'s verifier shards");
    expect(body).toContain('Keep the worktree until the workflow has settled');
    expect(body).toContain('recover any completed verifier results');
    expect(body).not.toContain('stop waiting on it yourself');
  });

  // 【補足】ラウンド数の上限（ROUND CAP）に達した後の「限定された後始末（bounded tail）」手順の文言を固定する。
  it('pins the bounded-tail protocol on the round-cap bullet', () => {
    // The ROUND CAP refusal message carries the same verify-only /
    // compose-floor contract; a revert of the bullet's protocol hunk must
    // fail a test, not slip through.
    // 日本語: ROUND CAP の拒否メッセージは、同じ「検証のみ / 合成の下限」契約を伝えている。この箇条書きの
    // 手順部分の差し戻しは、見逃さずにテストを失敗させなければならない。
    const body = skillBody();
    expect(body).toContain('`agent-prompt --role verify` **only**');
    expect(body).toContain('no fresh re-verification pass');
  });

  // 【補足】CONVERGED（収束）時に、中継していた項目を取り除く指示の一文を固定する。
  it('pins the relay-entry removal on the CONVERGED bullet', () => {
    // The CONVERGED clear removes the marker on disk, but the entry an
    // earlier stop refusal told the orchestrator to relay is orchestrator
    // state — compose-review's dedup splice stops running once the marker
    // is gone, so only this instruction recalls it. A revert of the
    // sentence must fail a test, not slip through.
    // 日本語: CONVERGED によるクリアはディスク上のマーカーを消すが、以前の停止拒否がオーケストレーターに中継を指示した
    // 項目はオーケストレーター側の状態である――マーカーが消えると compose-review の重複除去の差し込みは動かなくなるので、
    // それを取り消せるのはこの指示だけ。この文の差し戻しは見逃さずテストを失敗させなければならない。
    const body = skillBody();
    expect(body).toContain('remove it now — this convergence supersedes');
  });

  // 【補足】際限なく増えうる同種の問題群（unbounded family）を、1 件のクラス単位の指摘にまとめる規則を固定する。
  it('pins the unbounded-family collapse and its load-bearing clauses', () => {
    // Collapsing an unbounded family into one class-level finding is the whole
    // point of the change. Each clause below carries a distinct obligation a
    // "resolve the contradiction" follow-up is most likely to drop: the surface
    // (not round-count) definition, the anti-enumeration collapse, and the
    // structural-fix ruling. A paraphrase or revert of any must fail a test.
    // 日本語
    // 際限のない問題群を 1 件のクラス単位の指摘にまとめることが、この変更の目的のすべて。以下の各条項は、
    // 「矛盾を解消する」系の後続修正で最も落とされやすい、別々の義務を担う: 表面（SURFACE）による定義（ラウンド数
    // ではない）、列挙をやめてまとめること、構造的な修正による判定。どれかを言い換えたり差し戻したりすれば、テストが失敗しなければならない。
    const body = skillBody();
    expect(body).toContain('Boundedness is a property of the SURFACE');
    expect(body).toContain(
      'collapse the whole family into one class-level finding',
    );
    expect(body).toContain(
      'Rule the class finding `fixed` only when the structural change lands',
    );
    // The rule must govern BOTH sibling paths: the open-blocker re-check routes an
    // unbounded family to the collapse rule instead of enumerating (R3-1/R3-5), and
    // so does the ledger `fixed` bullet's own routing clause (R5-140).
    // 日本語: この規則は兄弟関係にある両方の経路を支配しなければならない: 未解決ブロッカーの再確認は、際限のない問題群を
    // 列挙せずにまとめる規則へ回す（R3-1/R3-5）。台帳の `fixed` の箇条書き自身の振り分け条項も同様（R5-140）。
    expect(body).toContain('apply the bounded/unbounded rule above instead');
    expect(body).toContain(
      'apply the bounded/unbounded rule below instead of filing the sibling',
    );
    // A resurfaced sibling of a collapsed family has its own disposition, so the
    // re-check does not fall to still-stands / cannot-tell every round (R3-6).
    // 日本語: まとめられた問題群の兄弟が再び現れた場合は独自の処理（superseded by `<class-id>`）を持つので、
    // 再確認が毎ラウンド still-stands / cannot-tell に落ちることはない（R3-6）。
    expect(body).toContain('superseded by `<class-id>`');
    // Supersession must not retire a proven blocker behind a weaker class finding:
    // the strongest severity/confidence is preserved through the collapse (R5 R1-1).
    // 日本語: 置き換え（supersession）によって、証明済みのブロッカーをより弱いクラス指摘の陰に隠してはならない:
    // まとめた後も最も強い重大度・確信度が保たれる（R5 R1-1）。
    expect(body).toContain('Supersession preserves the strongest evidence');
    expect(body).toContain(
      'at least the highest severity AND confidence any absorbed sibling demonstrated',
    );
    // The class finding must carry a demonstrated witness corner or it confirms
    // only low, never posts, and the whole mechanism goes inert.
    // 日本語: クラス指摘は実証済みの入口（witness）を 1 つ持たなければならない。そうでないと確信度が low としか確認されず、
    // 決して投稿されず、仕組み全体が働かなくなる。
    expect(body).toContain(
      'The class finding carries one demonstrated entrance as its witness',
    );
  });

  // 【補足】役割表の 3b 行にある「列挙の罠（enumeration trap）」の一文を固定する。
  it('pins the enumeration-trap sentence in the 3b role-table row', () => {
    // The role table is a digest, but the enumeration-trap sentence is this PR's
    // stated purpose in the role contract; a revert/paraphrase must fail (R5-487).
    // 日本語: 役割表は要約だが、列挙の罠の一文はこの PR が役割の契約の中で掲げた目的そのもの。差し戻しや言い換えは失敗しなければならない（R5-487）。
    expect(skillBody()).toContain('Also flags the **enumeration trap**');
  });

  // 【補足】根本原因（root cause）を共有する問題群は 1 件のクラス指摘とし、パターン集約のマージ処理に通さない規則を固定する。
  it('pins the root-cause-as-one-finding rule against the pattern-merge', () => {
    // The root-cause family must NOT go through the pattern-aggregation merge
    // (severity promotion + per-location expansion → split ledger ids). A revert
    // to "merge them into a single finding" via the merge path must fail here.
    // 日本語: 根本原因の問題群は、パターン集約のマージ（重大度の引き上げ + 場所ごとの展開 → 台帳 ID の分裂）を
    // 通ってはならない。マージ経路で「1 つの指摘に統合する」方式に戻せばここで失敗しなければならない。
    const body = skillBody();
    expect(body).toContain(
      'A root-cause family is one class-level finding, NOT a pattern-aggregation',
    );
    // The load-bearing clauses, not just the heading: root risk (not symptom-max)
    // and root confidence (not symptom-max) — harmonising to highest-severity must
    // fail here (R3-8).
    // 日本語: 見出しだけでなく要となる条項: 根本のリスク（症状の最大値ではない）と根本の確信度（症状の最大値ではない）。
    // 最も高い重大度に揃える変更はここで失敗しなければならない（R3-8）。
    expect(body).toContain(
      'its severity is the demonstrated risk of the **root** (not the highest symptom)',
    );
    expect(body).toContain("at the **root's own confidence**");
  });

  // 【補足】「収束姿勢（convergence posture）」――レビュー→修正→再レビューが延々と続いて PR が肥大化するのを、
  // レビュアー側で抑える仕組み――の各条項を固定する長いテスト。ラウンドが進むと投稿する重大度の下限（floor）を
  // 上げ、Suggestion などを投稿せず「繰り延べ（deferral）」として記録する。
  it('pins the convergence posture and its load-bearing clauses', () => {
    // The posture is the reviewer-side brake on the review→fix→re-review
    // bloat loop. Each clause below carries a distinct obligation a later
    // "simplify the prose" edit is most likely to drop: the floor's
    // round-adaptive default, the axes-only Critical deferral rule, the
    // record-not-request contract, and the age-reference/anchor distinction
    // (conflating `commitId` with the ledger `sha` would scope an
    // incremental review past scope a fail-closed round never certified).
    // 日本語
    // この姿勢は、レビュー→修正→再レビューの肥大化ループに対するレビュアー側のブレーキ。以下の各条項は、後の
    // 「文章を簡潔にする」編集で最も落とされやすい別々の義務を担う: ラウンドに応じて変わる下限の既定値、
    // 軸（axes）だけで決まる Critical の繰り延べ規則、「依頼ではなく記録」という契約、そして経過期間の基準（age reference）と
    // アンカーの区別（`commitId` を台帳の `sha` と混同すると、fail-closed のラウンドが一度も保証していない範囲を超えて
    // 差分レビューのスコープを決めてしまう）。
    const body = skillBody();
    expect(body).toContain('Through round 5 the floor is `suggestion`');
    expect(body).toContain('**from round 6 it is `critical`**');
    // A Critical leaves the posting set by its AXES, never by severity, and
    // only at floor `critical` (#10291): the one deferrable shape is named,
    // the wrong-result and regression arms are pinned as always posting,
    // the unclassified arm too, and the rounds-2–5 age rule is kept off
    // Criticals.
    // 日本語: Critical が投稿対象から外れるのは、重大度ではなく軸（AXES）によってのみ、しかも下限が `critical` の
    // ときだけ（#10291）: 繰り延べ可能な唯一の形を名指しし、誤った結果（wrong-result）と退行（regression）の場合は
    // 常に投稿すること、未分類の場合も同様であることを固定し、ラウンド 2〜5 の経過期間規則は Critical に適用しない。
    expect(body).toContain(
      'A Critical is deferred by its axes, never by its severity — and only at floor `critical`.',
    );
    expect(body).toContain(
      '`direction: fails-closed` AND `baseline: new-surface`',
    );
    expect(body).toContain('Every other Critical posts');
    expect(body).toContain('`certifies-falsely` at either baseline');
    expect(body).toContain('`regression` in either direction');
    expect(body).toContain('a blocker in doubt posts');
    // The deferrable-set definition names the Critical shape where it is
    // introduced, and the deterministic carve-out is scoped to Suggestions.
    // 日本語: 繰り延べ可能な集合の定義は、導入箇所で Critical の形を名指しし、決定的なものの例外は Suggestion に限定する。
    expect(body).toContain(
      'plus, at floor `critical` only, the fails-closed/new-surface Criticals described below',
    );
    expect(body).toContain(
      'a deterministic Critical the axes classify defers like any other axes-Critical',
    );
    // The orchestrator-side no-guess rule — the only instruction keeping the
    // orchestrator from completing a deferrable pair — pinned like its
    // verifier-side twin in agent-prompt.test.ts.
    // 日本語: オーケストレーター側の「推測しない」規則――オーケストレーターが繰り延べ可能な組を勝手に補完しないように
    // する唯一の指示――を、agent-prompt.test.ts にある検証者側の対となる規則と同様に固定する。
    expect(body).toContain('an axis the verifier omitted stays absent');
    expect(body).toContain("never fill one in from the finding's prose");
    expect(body).toContain('a guess on EITHER axis of the pair');
    // The in-band report copies the axes too — one copy list, not two. （報告本文の中にも軸の値を写す――写す項目のリストは 2 つではなく 1 つ。）
    expect(body).toContain(
      '`summary`, `shortSummary`, `failureScenario`, `category`, `direction`, `baseline` — never re-typed',
    );
    expect(body).toContain(
      'the rounds-2–5 code-age rule never touches a Critical',
    );
    expect(body).toContain('no issue is filed by the review');
    expect(body).toContain('an **age reference, never an incremental anchor**');
    expect(body).toContain('skip the age rule, not the review');
    // The explicit knob's two directions: `critical` from round 1, and
    // `suggestion` as the off switch — the operator override the default
    // must never shadow.
    // 日本語: 明示的なつまみ（knob）の 2 方向: `critical` はラウンド 1 から適用、`suggestion` は無効化スイッチ――
    // 既定値が決して覆い隠してはならない、運用者による上書き。
    expect(body).toContain(
      '`critical` applies the Critical-only posture from round 1',
    );
    expect(body).toContain('`suggestion` turns the posture **off**');
    // The deferrable set is what the floor takes away — never the
    // terminal-only tiers: routing low-confidence or Nice-to-have findings
    // through the deferral list would PUBLISH what the posting path never
    // would (round-1 review finding).
    // 日本語: 下限が取り除くのは繰り延べ可能な集合であって、端末表示のみの階層ではない: 低確信度や Nice-to-have の
    // 指摘を繰り延べリストに回すと、投稿経路なら決して出さないものを「公開」してしまう（ラウンド 1 のレビュー指摘）。
    expect(body).toContain(
      'a non-Critical finding that would otherwise post is recorded, not requested',
    );
    expect(body).toContain('stay terminal-only exactly as before');
    // Deferral publishes, so it owes verification like a posted finding —
    // a deferrals-only APPROVE must not slip the verifier floor.
    // 日本語: 繰り延べは公開されるので、投稿される指摘と同じく検証が必要――繰り延べだけの APPROVE が検証者の下限を
    // すり抜けてはならない。
    expect(body).toContain(
      'an unverified claim does not become publishable by being deferred',
    );
    // ...and the entry is TYPED — one object per finding copied from the
    // artifact's own fields, never a sentence: four review rounds of regex
    // misses on the free-text form (kebab paths, the aggregate suffix, an
    // en dash, a title-borne tag) closed only by carrying the fields.
    // 日本語: ……そして項目は「型付き」――成果物自身の項目から写した、指摘ごとに 1 つのオブジェクトで、文ではない:
    // 自由記述形式では正規表現が 4 ラウンドにわたって取りこぼし（ケバブケースのパス、集約の接尾辞、en ダッシュ、
    // タイトルに含まれるタグ）、項目そのものを運ぶことでようやく塞がった。
    expect(body).toContain(
      "as a **TYPED entry, one object per finding, copied from the artifact's own fields**",
    );
    expect(body).toContain('never write that line into the state');
    // The age command is hostile-input-hardened in both operands (round-1
    // review findings: shell injection via unquoted PR-controlled filename;
    // glob pathspec matching a sibling file). A "simplify the command"
    // edit must fail here.
    // 日本語: 経過期間を調べるコマンドは、両方の引数で悪意ある入力に対して強化されている（ラウンド 1 のレビュー指摘:
    // PR 側が制御できるファイル名を引用符なしで渡すことによるシェルインジェクション、glob の pathspec が兄弟ファイルに
    // 一致する問題）。「コマンドを簡潔にする」編集はここで失敗しなければならない。
    expect(body).toContain(
      "git --literal-pathspecs diff <commitId>..HEAD --unified=0 -- '<file>'",
    );
    expect(body).toContain('neither hardening is optional');
    // The embedded-apostrophe rule is load-bearing on its own: a legal name
    // like `it's.ts` breaks the quoted token without it, and deleting only
    // that clause left every other assertion green (round-5 review finding).
    // 日本語: 名前に含まれるアポストロフィの規則はそれ単体で要となる: `it's.ts` のような正当な名前は、これが無いと
    // 引用されたトークンを壊す。この条項だけを消しても他のアサーションはすべて緑のままだった（ラウンド 5 のレビュー指摘）。
    expect(body).toContain("a `'` inside the name becomes `'\\''`");
    // The state carries the verdict's floor UNRESOLVED — a round-resolved
    // `suggestion` is indistinguishable from the operator's explicit
    // posture-off override, and passing it turned every legal rounds-2-5
    // age deferral into an unlicensed one (round-5 review finding).
    // 日本語: 状態には判定の下限を「未解決のまま（UNRESOLVED）」持たせる――ラウンドから解決した `suggestion` は、
    // 運用者が明示した「姿勢オフ」の上書きと区別がつかず、それを渡すとラウンド 2〜5 の正当な経過期間による繰り延べが
    // すべて無許可のものに変わってしまった（ラウンド 5 のレビュー指摘）。
    expect(body).toContain(
      "verdict's `severityFloor` into the compose state UNRESOLVED",
    );
    // The age rule's premise needs the previous round to have READ the code
    // it vouches for: scope that round disclosed as not reviewed gets no
    // age suppression (round-1 review finding).
    // 日本語: 経過期間規則の前提は、前のラウンドが保証するコードを実際に「読んだ」ことにある: そのラウンドが
    // レビューしていないと開示した範囲には、経過期間による抑制は適用しない（ラウンド 1 のレビュー指摘）。
    expect(body).toContain(
      'a first-time Suggestion in code nobody read must post like any round-1 finding',
    );
    // The validation commands are the rebase-skip arm's only detection
    // mechanism — without these pins, deleting the sentence leaves the
    // skip-list's "fails the validation" clause dangling (round-7 finding).
    // 日本語: 検証コマンドは、rebase による除外の分岐の唯一の検出手段――これらの固定が無いと、その文を消しても
    // 除外リストの「検証に失敗した場合」という条項が宙に浮いてしまう（ラウンド 7 の指摘）。
    expect(body).toContain('git cat-file -e <commitId>^{commit}');
    expect(body).toContain('git merge-base --is-ancestor <commitId> HEAD');
    // The two diff-output doubt states fail open (round-7 finding): a
    // non-matching pathspec is about the path, and a zero-hunk non-empty
    // diff (a PR-controlled .gitattributes binary mark) is a change.
    // 日本語: diff 出力が疑わしい 2 つの状態は、安全側でなく「開く」側に倒す（ラウンド 7 の指摘）: 一致しない pathspec は
    // パスの問題であり、hunk が 0 個なのに空でない diff（PR 側が制御する .gitattributes でバイナリ指定されたもの）は変更である。
    expect(body).toContain("git cat-file -e HEAD:'<file>'");
    expect(body).toContain('zero `@@` hunks');
    // Multi-location findings have exactly one governing rule under the age
    // gate (round-7 finding).
    // 日本語: 複数箇所にまたがる指摘は、経過期間ゲートの下でただ 1 つの規則に従う（ラウンド 7 の指摘）。
    expect(body).toContain('A pattern aggregate is aged per location');
    // The posture round's source of truth and the context-unavailable
    // resolution (round-7 findings): the cache never decides the posture,
    // and a degraded run fails open to full posting at round 1.
    // 日本語: 姿勢を決めるラウンド数の情報源と、コンテキストが得られない場合の扱い（ラウンド 7 の指摘）:
    // キャッシュが姿勢を決めることはなく、劣化した実行はラウンド 1 として全件投稿の側に倒れる。
    expect(body).toContain(
      'the round that decides the posture is the SIDE FILE',
    );
    expect(body).toContain('no recovered ledger → round 1 → no posture');
    expect(body).toContain('treat `auto` as round 1: no posture, full posting');
    // The age rule is auto-only: an explicit `suggestion` floor is the
    // operator saying "post everything", and the age gate deferring under it
    // would contradict the override (round-2 review finding).
    // 日本語: 経過期間規則は auto のときだけ: 明示的な `suggestion` の下限は運用者が「全部投稿せよ」と言っているのであり、
    // その下で経過期間ゲートが繰り延べると上書きに矛盾する（ラウンド 2 のレビュー指摘）。
    expect(body).toContain(
      'never under an explicit `--severity-floor suggestion`',
    );
    // Deferral is a posting decision: the finding stays in the artifact, and
    // the deferred list must never become ledger work for the next round.
    // 日本語: 繰り延べは投稿の判断である: 指摘は成果物に残り、繰り延べリストが次のラウンドの台帳作業になってはならない。
    expect(body).toContain(
      'the deferral is a posting decision recorded in the compose state',
    );
    expect(body).toContain(
      'Findings the convergence posture deferred stay out the same way',
    );
  });

  // 【補足】選択のずれ（selectionDrift: 計画作成後に diff ファイルなどが変わった可能性）を示す NOTE 行を、
  // ラウンド途中の修復を要しない「開示」として扱う規則を固定する。
  it('rules the selection-drift line as a disclosure that owes no mid-round repair', () => {
    // Both commands print it as a NOTE and exit 0, so without a ruling the
    // orchestrator has two readings and both are wrong: ignore it, or act on
    // its text — "re-capture the diff and re-plan" is Step 1, and rewriting
    // the plan mid-round moves the mtime every prompt record and transcript
    // of the round is fenced on.
    // 日本語: 両方のコマンドはこれを NOTE として出力し終了コード 0 を返すので、判定規則が無いとオーケストレーターには
    // 2 通りの読み方があり、どちらも誤り: 無視するか、その文面どおりに行動するか――「diff を取り直して計画し直す」のは
    // Step 1 であり、ラウンド途中で計画を書き換えると、そのラウンドのすべてのプロンプト記録とトランスクリプトが
    // 拠り所にしている mtime が動いてしまう。
    const body = skillBody();
    expect(body).toContain(
      '**The coverage report may also carry `selectionDrift`**',
    );
    expect(body).toContain('It is a disclosure, not a ninth failure');
    // Each phrase below occurs ONCE in the corpus — a pin on words another
    // ruling also uses ("it owes **no relaunch**") stays green with this
    // paragraph deleted.
    // 日本語: 以下の各語句は全体の中で 1 回だけ現れる――別の判定規則でも使う語（「it owes **no relaunch**」）を
    // 固定しても、この段落を消したまま緑になってしまうため。
    expect(body).toContain('this NOTE owes no relaunch and no repair round');
    expect(body).toContain(
      '**Do not re-capture or re-plan mid-round**, whatever the line says.',
    );
    // …and it must not have been turned into a gate along the way. （……そして途中でゲート（関門）に変えられていてもいけない。）
    expect(body).toContain('it moves no exit code, it caps nothing');
    // The causes have different repairs; the ruling must not flatten them
    // back into "the diff moved".
    // 日本語: 原因ごとに修復方法が異なる。判定規則がそれらを「diff が動いた」に平らにまとめ直してはならない。
    expect(body).toContain('an unreadable file may never have moved');
    // Step 6 describes the NOTE lines beside the FIXes as withheld builds;
    // the drift NOTE is the other kind, and that paragraph has to say so.
    // 日本語: Step 6 は FIX 行の横の NOTE 行を「保留された生成」として説明している。ずれの NOTE は別の種類なので、
    // その段落にそう書かれていなければならない。
    expect(body).toContain(
      'One other `NOTE:` can sit there — `selection drift:`, ruled in Step 3D: a disclosure that posts no gap and owes nothing this round.',
    );
    // The causes, kept apart: flattened to "the diff moved" the ruling sends
    // every one of them to the same repair.
    // 日本語: 原因を区別したまま保つ: 「diff が動いた」に平らにすると、判定規則はどれも同じ修復に回してしまう。
    expect(body).toContain(
      "the diff file changed, was replaced or is gone; it could not be read; or the plan's chunk list or recorded identity does not match, or is not something this build can read",
    );
    for (const phrase of [
      'It is a disclosure, not a ninth failure',
      'this NOTE owes no relaunch and no repair round',
      '**Do not re-capture or re-plan mid-round**, whatever the line says.',
      // Report-only, in the skill's own words: flipped to "it is part of
      // `ok`" the paragraph above stayed green.
      // 日本語: スキル自身の言葉で「報告のみ」と書かれていること: 「`ok` の一部である」に反転させても上の段落は緑のままだった。
      'it is not part of `ok`, it moves no exit code, it caps nothing',
      // A NOTE from both commands — the skill performs FIX lines. （両方のコマンドからの NOTE――スキルが実行するのは FIX 行。）
      '`compose-review` prints `NOTE: selection drift: …` beside its FIX lines',
      // The positive instruction, and the reason that makes it one. （肯定形の指示と、それを指示たらしめる理由。）
      "Finish the round against the plan as written, and relay the line's own words in the terminal report",
      "the plan file's mtime is the epoch every prompt record and transcript of this round is fenced on",
      'an unreadable file may never have moved',
      // Who records it, which command says it how, and why it only reports. （誰がそれを記録し、どのコマンドがどう表示し、なぜ報告だけなのか。）
      'every capture command records in the plan what the plan was computed from',
      '`check-coverage` prints `NOTE: <what it found>`',
      'The check has never fired on a real run; that is why it only reports',
    ]) {
      // 【補足】split(phrase) の結果が 2 要素 ＝ その語句が全体でちょうど 1 回だけ現れる、という判定。
      expect(body.split(phrase)).toHaveLength(2);
    }
  });

  // 【補足】合成したレビュー本文が GitHub の文字数上限を超えたときの「削る順序」の方針を固定する。
  it('pins the composed body budget and its trim order', () => {
    // A body over GitHub's limit is rejected whole — blockers included — so
    // the trim ORDER is the policy: a later "simplify the prose" edit that
    // drops it would leave the model free to shorten findings itself, which
    // is the one thing this must never license.
    // 日本語: GitHub の上限を超える本文は――ブロッカーも含めて――丸ごと拒否されるので、削る「順序」こそが方針である:
    // 後の「文章を簡潔にする」編集でこれが落ちると、モデルが自分で指摘を短くしてよいことになるが、それこそ
    // この規則が決して許してはならない唯一のこと。
    const body = skillBody();
    expect(body).toContain('rejected by the API **whole**');
    expect(body).toContain('**the Chinese fold first**');
    // All four ranks, in the order the ladder actually drops them. The
    // enumeration named two of them while the code had four, so a reader
    // taking the skill at its word placed the advisory and the observation
    // wherever seemed reasonable — and the ranks are the policy.
    // 日本語: 4 つの順位すべてを、段階的に削る処理が実際に落とす順に。列挙では 2 つしか名前が出ていないのにコードには 4 つあったため、
    // スキルの記述を額面どおりに受け取った読み手は、advisory と observation を適当と思う位置に置いた――順位こそが方針なのに。
    expect(body).toContain(
      'then the mechanism-health note, then the residual-risk advisory, then the deferral display, then the not-reviewed disclosures, then the convergence observation',
    );
    // The other half of the policy. A "simplify the prose" edit turning
    // `never` into `last` would leave every prefix pin matching while the
    // skill started licensing the one trim this budget exists to refuse.
    // 日本語: 方針のもう半分。「文章を簡潔にする」編集で `never` を `last` に変えると、接頭辞の固定はすべて一致したまま、
    // スキルはこの予算がまさに拒むために存在する唯一の削除を許し始めてしまう。
    expect(body).toContain(
      '**the blockers, the undecided-blocker list and the sentences that qualify the verdict never**',
    );
    // The last-resort cut has its own order, and it is the opposite of the
    // rung order above: there, the undecided list never yields; here, it is
    // the first thing spent, because the author already has it.
    // 日本語: 最後の手段の削除には独自の順序があり、上の段階の順序とは逆: 上では未決定リストは決して譲らないが、
    // ここでは最初に使われる。作者はすでにそれを受け取っているからである。
    expect(body).toContain(
      "it spends the sentences the author already received in an earlier round — the undecided-blocker list — before this round's body Criticals",
    );
    // The placement rule is what keeps the last resort bounded: a notice
    // below the cut has to survive whatever the cut left open, and three
    // hand models of that shipped three classes of divergence.
    // 日本語: 配置の規則が最後の手段を限定的に保つ: 削除箇所より下にある通知は、削除で開いたままになったものに
    // 耐えなければならず、それを手作業でモデル化した 3 つの実装は 3 種類の食い違いを生んだ。
    expect(body).toContain(
      '**that notice rides above the cut, with the others**',
    );
    expect(body).toContain('You do not shorten anything yourself to help it');
    // Where a trimmed section can still be read is not uniform, and the
    // generalized promise ("stays whole in the artifact") is false for the
    // disclosures: the artifact persists findings, counts and the trimmed
    // body. Pin the split, and the terminal-summary duty it creates.
    // 日本語: 削られた節をどこでまだ読めるかは一様ではなく、一般化した約束（「成果物の中では丸ごと残る」）は開示（disclosure）
    // については偽: 成果物が保存するのは指摘、件数、削られた本文。この区別と、それが生む「端末の要約に書く」義務を固定する。
    expect(body).toContain(
      '**a finding it trims stays whole in the findings artifact**',
    );
    expect(body).toContain(
      '**A trimmed disclosure section is not a finding and has no other durable copy**',
    );
    // ...and the exception, so the terminal-summary duty above is asked for
    // where it is actually owed. Both convergence paragraphs keep a copy on
    // the composed verdict and on stderr, which is why the trim line names
    // WHICH of the dropped kinds the summary is the only copy of.
    // 日本語: ……そして例外。上の端末要約の義務が、実際に必要な場所で求められるように。収束に関する両段落は、合成された
    // 判定と stderr にコピーを残すので、削除の行は、落とした種類のうち「どれ」について要約が唯一のコピーになるかを名指しする。
    expect(body).toContain(
      'the mechanism-health note, the observation and the residual-risk advisory all ride the composed verdict',
    );
    expect(body).toContain(
      '**say in your Step 6 terminal summary what was trimmed and what it said.**',
    );
    // Step 8 makes the same promise about the deferral list from the other
    // end. It drifted once already — the budget can drop the whole list, not
    // just the entries past its 20-line cap — so pin the qualification here
    // rather than let the two paragraphs disagree about the same channel.
    // 日本語: Step 8 も繰り延べリストについて反対側から同じ約束をしている。一度すでにずれたことがある――予算は
    // 20 行上限を超えた項目だけでなくリスト全体を落としうる――ので、同じ経路について 2 つの段落が食い違わないよう、ここで条件を固定する。
    expect(body).toContain(
      'Their durable record on the PR is the POSTED deferral list',
    );
    expect(body).toContain(
      'it is **not guaranteed**: the list is the first section the body budget trims',
    );
    // The tails carry the load: without them the paragraph reads as a
    // durability promise again, which is the drift this pin exists for.
    // 日本語: 末尾の句が要: それが無いと段落は再び永続性の約束として読めてしまう。それこそがこの固定が防ぐずれ。
    expect(body).toContain('so an overflowing body can carry none of it');
    // The recoverable record lives OFF the PR page — the marker makes the
    // block locatable across rounds, the CI upload keeps the full entries.
    // Pin both halves of that qualification, or the paragraph drifts back
    // to a page-side promise.
    // 日本語: 回復可能な記録は PR のページの「外」にある――マーカーがラウンドをまたいでブロックの位置を特定可能にし、
    // CI のアップロードが全項目を保持する。この条件の両方の半分を固定しないと、段落はページ側の約束へとずれ戻る。
    expect(body).toContain('<!-- qwen-review-deferred -->');
    // And the retention half: the artifact expires while the body's
    // overflow pointer persists, so an unqualified "keeps a recoverable
    // record" overstates the mechanism — the sentence must name the window.
    // 日本語: そして保持期間の半分: 成果物は期限切れになるが本文のあふれへの参照は残るので、無条件の「回復可能な記録を保つ」は
    // 仕組みを誇張している――文はその期間を明記しなければならない。
    expect(body).toContain('90-day retention window');
    expect(body).toContain(
      'keeps a recoverable record even though the PR page never shows it',
    );
    expect(body).toContain(
      "when the budget trims it, the terminal summary is where the author's copy comes from",
    );
  });

  // 【補足】中断した実行を `--resume` で再開する分岐（Step 1）の要となる文を固定する。
  it('pins the resume branch on Step 1', () => {
    // The resume flow is prose over three subcommands (`fetch-pr --resume`,
    // `recover-findings`, the round re-entry); a later edit dropping any leg
    // leaves `--resume` silently starting fresh runs. Pin the load-bearing
    // sentences.
    // 日本語: 再開の流れは 3 つのサブコマンド（`fetch-pr --resume`、`recover-findings`、ラウンドへの再突入）にまたがる文章。
    // どれかの経路を落とす後の編集があると、`--resume` が黙って新規実行を始めてしまう。要となる文を固定する。
    const body = skillBody();
    expect(body).toContain('Resuming an interrupted run (`--resume`)');
    expect(body).toContain('review recover-findings');
    expect(body).toContain('`{"resumed": true, ...}`');
    expect(body).toContain('`{"resumed": false, "resumeRefused": "<reason>"}`');
    expect(body).toContain('resumes at round `k+1`');
    expect(body).toContain('re-enters at `latestReverseAuditRound + 1`');
    // The restart bound survives a resume only through this reader; the
    // effort pin and the lightweight inertness disclosure are the two
    // silent-surprise fixes.
    // 日本語: 再起動回数の上限は、この読み手を通じてのみ再開後も生き残る。effort の固定と、lightweight モードで
    // 効かないことの開示は、2 つの「黙って驚かせる」問題への修正。
    expect(body).toContain('`restartsSpent`');
    expect(body).toContain('`effort-mismatch`');
    expect(body).toContain('no effect in lightweight mode');
    // R13-2: the effort rule must key on `effortSource`, so a `--comment`
    // forced-high is passed through on a resume (a recorded lower level then
    // refuses and runs fresh at high) rather than silently pinned — dropping
    // the `forced-by-comment` arm re-creates the "comment at medium" state.
    // 日本語: R13-2: effort の規則は `effortSource` をキーにしなければならない。そうすれば `--comment` によって強制された high は
    // 再開時にもそのまま渡され（記録された低いレベルは拒否されて high で新規実行される）、黙って固定されることはない――
    // `forced-by-comment` の分岐を落とすと「medium でコメント投稿」の状態が再発する。
    expect(body).toContain('`forced-by-comment`');
    expect(body).toContain(
      '`explicit`, `last_used`, `configured`, or `forced-by-comment`',
    );
    expect(body).not.toContain(
      'pass --effort only when the user chose a level in THIS invocation',
    );
    // R15-11: a resumed run must NOT re-take the incremental decision — the
    // previous attempt's `incremental` field is history, so the continuation
    // never enters the `upToDate` stop/cleanup branch that would destroy the
    // reused worktree/lease.
    // 日本語: R15-11: 再開した実行は差分レビューの判断をやり直してはならない――前回の試行の `incremental` 項目は履歴であり、
    // 継続実行は、再利用する worktree/リースを破壊してしまう `upToDate` の停止・掃除分岐に決して入らない。
    expect(body).toContain('is now HISTORY, not a decision to re-take');
    expect(body).toContain('This branch does not apply on a resumed run');
    // The Step 7 half specifically: `restartsSpent` also appears in Step 1,
    // so these anchor the restart-bound blockquote's own survival sentences —
    // deleting or inverting them must fail here, not ship silently.
    // 日本語: 特に Step 7 の半分: `restartsSpent` は Step 1 にも現れるので、これらは再起動上限の引用ブロック自身の存続文に
    // アンカーする――それを消したり反転させたりすれば、黙って出荷されず、ここで失敗しなければならない。
    expect(body).toContain('One slice of this fact survives a resume');
    expect(body).toContain(
      "Only a never-resumed run's re-entry records nothing",
    );
  });

  // 【補足】会話文による再レビュー依頼（例: 「更新したので再レビューして」）を PR に結び付ける振り分けと、
  // その境界（ローカルレビューを乗っ取らない、投稿権限を与えない、--resume を使わない）を固定する長いテスト。
  it('pins the conversational-intent routing and the resume exclusion', () => {
    // A prose re-review request ("有更新了，重新评审") carries no target the
    // parser could classify: alone it becomes a file path, and beside a PR
    // number it stole the target (the parser half is pinned in
    // parse-args.test.ts). The routing clause is the ONE sanctioned
    // departure from copy-verbatim, so pin its boundary sentences too —
    // widening it re-opens the transcribed-argument incident.
    // 日本語
    // 文章による再レビュー依頼（「有更新了，重新评审」= 「更新したので再レビューして」）には、パーサーが分類できる
    // ターゲットが無い: 単独ならファイルパスになり、PR 番号と並ぶとターゲットを奪っていた（パーサー側は
    // parse-args.test.ts で固定）。この振り分け条項は「そのまま写す」原則からの唯一の公認の逸脱なので、その境界の
    // 文も固定する――広げると、書き写された引数の事故が再発する。
    const body = skillBody();
    expect(body).toContain(
      'Route conversational intent, guarded by the parser',
    );
    expect(body).toContain(
      'never guess, and never review the prose as a file path',
    );
    expect(body).toContain(
      'any input already carrying a number, URL, or path goes to the parser untouched',
    );
    expect(body).toContain("keep the CLI's args file untouched");
    expect(body).toContain('copy it, do not reconstruct it');
    // Resolution is for PR re-review requests only, and a bare `/review`
    // stays a local review. Without these boundaries the clause reads as
    // "no classifiable target → resolve a PR", hijacking local runs.
    // 日本語: 解決は PR の再レビュー依頼だけが対象で、引数なしの `/review` はローカルレビューのまま。これらの境界が無いと、
    // 条項が「分類できるターゲットが無い → PR を解決する」と読めてしまい、ローカル実行を乗っ取る。
    expect(body).toContain(
      'Resolution is for requests to review a PULL REQUEST again',
    );
    // Review R2-3: the guard keys on what the user SPELLED, not on the
    // verdict's target type — prose parses to a file target, so a
    // verdict-keyed guard excludes the only input the clause exists for.
    // 日本語: レビュー R2-3: ガードは判定結果のターゲット種別ではなく、ユーザーが「書いた」ものをキーにする――文章はファイル
    // ターゲットとして解析されるので、判定結果をキーにしたガードは、この条項が存在する理由である唯一の入力を除外してしまう。
    expect(body).toContain('spells no target of its own');
    expect(body).toContain(
      "Judge by what the user SPELLED, not by the verdict's target type",
    );
    expect(body).toContain(
      'that fallback is exactly the shape this clause rescues',
    );
    expect(body).toContain(
      'a bare `/review` with no arguments is a local review',
    );
    // Verification F1 (prose local-write hijack): "review my local changes
    // --fix" matches the no-target trigger, and resolving a PR into it
    // disarms --fix. The guard is mechanical — the ORIGINAL verdict's
    // fix.effective — not a wording guess; prose local intent without
    // --fix is excluded too. The hash-decoration rule closes the "#15998"
    // copy ambiguity the same report measured.
    // 日本語
    // 検証 F1（文章によるローカル書き込みの乗っ取り）: 「ローカルの変更をレビューして --fix」はターゲット無しの条件に一致し、
    // そこに PR を解決して入れると --fix が無効化される。ガードは機械的――「元の」判定の fix.effective――であって
    // 文言の推測ではない。--fix の無い文章によるローカル意図も除外される。ハッシュ記号の装飾の規則は、同じ報告で
    // 実測された "#15998" のコピーの曖昧さを解消する。
    expect(body).toContain(
      'when the original verdict has `fix.effective: true`',
    );
    expect(body).toContain('never resolve a PR into it');
    expect(body).toContain(
      'Prose that asks for a LOCAL review is not re-review intent',
    );
    expect(body).toContain(
      'a `#` prefix is reference decoration, not part of the target',
    );
    // Verification F2: delta scoping is high-only; the clause must not
    // promise it to lower efforts.
    // 日本語: 検証 F2: 差分スコープは high のみ。条項はそれを低い effort に約束してはならない。
    expect(body).toContain(
      'at high effort the incremental check below scopes the delta',
    );
    // Review R1-1: the rationale must mark the prose-steals-target half as
    // PRE-FIX behavior — the parser preference in this same PR closed it,
    // and a prompt describing it as live re-derives a closed bug.
    // 日本語: レビュー R1-1: 根拠説明では「文章がターゲットを奪う」の半分を「修正前」の振る舞いとして明示しなければならない――
    // 同じ PR のパーサーの優先順位がそれを塞いだのであり、それを現役の振る舞いとして書くプロンプトは、塞いだ不具合を再び導いてしまう。
    expect(body).toContain('Before the PR-shape preference in parse-args');
    expect(body).toContain(
      'this paragraph must not be read as describing current behavior',
    );
    // Review R2-1/R2-2: a promoted bare number never carries posting
    // authority — the parser withholds comment.effective, and the clause
    // confirms the target before running. The local-intent move must be
    // executable (prose never parses to local), and the hash form has an
    // operational resolution, not just a decoration note.
    // 日本語
    // レビュー R2-1/R2-2: 昇格した素の番号は投稿権限を決して持たない――パーサーは comment.effective を保留し、
    // 条項は実行前にターゲットを確認する。ローカル意図への切り替えは実行可能でなければならず（文章は決してローカルとして
    // 解析されない）、ハッシュ形式には装飾の注記だけでなく運用上の解決方法がある。
    expect(body).toContain(
      'a promoted bare number never carries posting authority',
    );
    expect(body).toContain(
      'When the verdict marks the target as a promoted bare number (`promotedNumberTarget`), confirm the target with the user before running',
    );
    expect(body).toContain('never post on it silently');
    expect(body).toContain('prose never parses to a local target');
    expect(body).toContain('resolve to the bare number (or ask for it)');
    expect(body).toContain(
      'requested posting on a PR target whose bare number was promoted from prose',
    );
    // Review R1-2: the restart cost belongs to a SURVIVING interrupted
    // attempt only; after a completed round the refusal costs nothing,
    // and worktree-gone is its own shape (report survived, tree vanished).
    // 日本語: レビュー R1-2: 再起動のコストは、「生き残っている」中断済み試行にのみ属する。完了したラウンドの後では拒否に
    // コストは無く、worktree-gone は独自の形（レポートは残り、ツリーが消えた）。
    expect(body).toContain(
      'after a completed round the state is cleaned up and the refusal',
    );
    expect(body).toContain(
      "worktree-gone` means the report survived but the attempt's worktree vanished",
    );
    // The resolved invocation keeps the flags the input already carries,
    // so the parser still sees them — but carrying a flag is NOT posting
    // authority (see the hard-boundary pins below).
    // 日本語: 解決後の呼び出しは、入力がすでに持つフラグを保持するので、パーサーはそれらを見る――ただしフラグを持つことは
    // 投稿権限ではない（下の厳格な境界の固定を参照）。
    expect(body).toContain(
      'the target plus any flags the input already carries',
    );
    // Review P2 (option-only hijack): `/review --fix` and `/review --effort
    // low` are non-empty and carry no classifiable target, so the routing
    // condition literally matched them and would retarget a working-tree
    // run into the last PR — disarming `--fix` on the way. The exclusion
    // must survive verbatim.
    // 日本語
    // レビュー P2（オプションだけの乗っ取り）: `/review --fix` や `/review --effort low` は空ではなく、分類できるターゲットも
    // 持たないので、振り分け条件が文字どおり一致し、作業ツリーの実行を直近の PR へ向け直してしまう――その過程で
    // `--fix` も無効化される。この除外はそのままの文言で残らなければならない。
    expect(body).toContain(
      'an option-only invocation — flags and their values alone, like `/review --fix` or `/review --effort low` — is a supported local review the parser owns verbatim',
    );
    // Review P2 (authorization break): the write gate re-parses the CLI's
    // verbatim record on purpose, so a model-written resolution can never
    // authorise posting. The clause must keep the hard boundary (present
    // the resolved invocation, ask for an explicit re-run) instead of
    // promising a posting authority the gate refuses.
    // 日本語
    // レビュー P2（認可の破綻）: 書き込みゲートは、CLI がそのまま記録したものを意図的に再解析するので、モデルが書いた
    // 解決結果が投稿を認可することは決してない。条項は、ゲートが拒否する投稿権限を約束するのではなく、厳格な境界
    // （解決した呼び出しを提示し、明示的な再実行を求める）を保たなければならない。
    expect(body).toContain("Posting is the resolution's hard boundary.");
    expect(body).toContain(
      'a model-written resolution is not an authorization source',
    );
    expect(body).toContain(
      'do not run a review whose submission is already refused',
    );
    expect(body).toContain('ask the user to re-invoke it explicitly');
    // --resume continues an interrupted run at an UNMOVED head only. The
    // exclusion must survive in the verdict bullet and the routing clause,
    // the two surfaces read before the flag is chosen; the frontmatter
    // description carries the same exclusion for the invoking model.
    // 日本語: --resume は、head が「動いていない」中断済み実行を継続するためだけのもの。この除外は、フラグを選ぶ前に
    // 読まれる 2 つの面――判定の箇条書きと振り分け条項――に残らなければならない。frontmatter の description も、
    // 呼び出し側のモデル向けに同じ除外を持つ。
    expect(body).toContain(
      'It is never the flag for a re-review after the PR gained commits',
    );
    expect(body).toContain('at an UNMOVED head');
    expect(coreBody()).toContain(
      'at an unmoved head (a re-review after new commits is a plain `/review <pr-number>`)',
    );
  });

  // 【補足】前回明示的に指定した effort を再利用したという警告を、レビュー開始前に冒頭で伝える指示を固定する。
  it('relays a remembered effort notice before the review starts', () => {
    const body = skillBody();
    expect(body).toContain(
      'When a warning says the last explicitly typed effort was reused, relay it as the opening line before starting the review.',
    );
  });

  // 【補足】リモートの特定を、モデルの文章判断ではなく決定的な `review match-remote` コマンドで行う 2 経路を固定する。
  it('routes both remote-resolution paths through match-remote', () => {
    // The pr-url path (Step 1) and the bare-PR-number path both resolve the
    // remote via the deterministic matcher. A later edit reverting either
    // hunk to the old model-prose rule must fail a test, not slip through.
    // 日本語: pr-url の経路（Step 1）と素の PR 番号の経路は、どちらも決定的な照合器でリモートを解決する。どちらかの hunk を
    // 古い「モデルの文章による規則」に戻す後の編集は、見逃さずテストを失敗させなければならない。
    const body = skillBody();
    const invocations =
      body.match(/"\$\{QWEN_CODE_CLI:-qwen\}" review match-remote/g) ?? [];
    expect(invocations).toHaveLength(2);
    // The bare-number path threads the host `review meta` resolved at —
    // dropping it rematches auth-config-only GHE clones against github.com.
    // 日本語: 素の番号の経路は `review meta` が解決したホストを引き継ぐ――それを落とすと、認証設定だけの GHE
    // （GitHub Enterprise）クローンを github.com に対して照合し直してしまう。
    expect(body).toContain('--host <host from meta>');
    expect(body).toContain('Exit 6 means no remote matches');
    expect(body).toContain(
      'the matcher exits 6 (no remote matches) or 7 (several do)',
    );
  });

  // 【補足】422 エラー時の head 移動の再確認を、`gh pr view` ではなく `review meta`（ホスト指定付き）で行うことを固定する。
  it('routes the 422 head-drift re-check through review meta with the host note', () => {
    // The drift re-check used to be a prose `gh pr view … --json headRefOid`;
    // a revert to that wording drops the Enterprise `--host` note and, on an
    // auth-config-only GHE clone, resolves github.com — a foreign headSha
    // produces a false "head advanced mid-review" ruling.
    // 日本語: ずれの再確認は以前、文章での `gh pr view … --json headRefOid` だった。その文言に戻すと Enterprise の `--host` の
    // 注記が落ち、認証設定だけの GHE クローンでは github.com を解決してしまう――無関係な headSha が、誤った
    // 「レビュー中に head が進んだ」という判定を生む。
    const body = skillBody();
    expect(body).toContain(
      '"${QWEN_CODE_CLI:-qwen}" review meta <n> --repo <owner>/<repo>',
    );
    expect(body).toMatch(
      /meta <n> --repo <owner>\/<repo>` \(with `--host <host>` for every PR target/,
    );
    // The drift ruling's load-bearing semantic — what `headSha` is compared
    // against — must stay pinned, or a rewrite truncating the comparison
    // clause leaves the agent guessing (and a stale `commit_id` resubmits).
    // 日本語: ずれの判定の要となる意味――`headSha` を何と比較するか――は固定しておかなければならない。比較の条項を
    // 切り詰める書き換えをすると、エージェントは推測するしかなくなる（そして古い `commit_id` で再送信される）。
    expect(body).toContain(
      'compare its `headSha` to the `commit_id` in your review JSON',
    );
    // The anchor-recovery rename: `gh pr diff` output → `fetch-diff` output.
    // A revert re-runs `gh pr diff`, which (no GH_HOST recipe taught anymore)
    // routes at github.com on an auth-config-only GHE clone.
    // 日本語: アンカー回復の改名: `gh pr diff` の出力 → `fetch-diff` の出力。差し戻すと `gh pr diff` を再実行し、
    // （もはや GH_HOST の手順は教えていないので）認証設定だけの GHE クローンでは github.com に向かってしまう。
    expect(body).toContain(
      '(in lightweight mode, against the `fetch-diff` output you already have)',
    );
  });

  // 【補足】Step 7 の owner/repo と head の SHA の解決を `review meta` 経由にすることを固定する（投稿先の誤りを防ぐ）。
  it('routes Step 7 owner/repo and head-SHA resolution through review meta', () => {
    // Revert guard: restoring the pre-absorption `gh repo view` /
    // `gh pr view --json headRefOid` prose here decides where the review
    // POSTS — on an auth-config-only GHE clone that is github.com's
    // same-named repo. Both lines must stay subcommand-shaped.
    // 日本語: 差し戻し防止: ここに吸収前の `gh repo view` / `gh pr view --json headRefOid` の文章を戻すと、レビューの
    // 「投稿先」が決まってしまう――認証設定だけの GHE クローンでは、それは github.com 上の同名リポジトリになる。
    // 両方の行はサブコマンドの形のままでなければならない。
    const body = skillBody();
    expect(body).toContain(
      'run `"${QWEN_CODE_CLI:-qwen}" review meta` (with `--host <host>` for every PR target — see Step 1\'s host rule) and read its `ownerRepo`',
    );
    expect(body).toContain(
      "review meta {pr_number} --repo {owner}/{repo}` (with `--host <host>` for every PR target — see Step 1's host rule) and read its `headSha`",
    );
  });

  // 【補足】presubmit（投稿前チェック）の例にもホスト指定（--host）が付いていることを固定する。
  it('keeps the presubmit example on the host rule', () => {
    // Revert guard: presubmit was the one Step 7 subcommand example
    // missing the host flag; on an auth-config-only GHE clone a dropped
    // `--host` routes its platform queries at github.com — the same
    // failure class the meta pins above guard.
    // 日本語: 差し戻し防止: presubmit は、Step 7 のサブコマンド例の中でただ 1 つホストのフラグが欠けていた。
    // 認証設定だけの GHE クローンで `--host` が落ちると、プラットフォームへの問い合わせが github.com に向かう――
    // 上の meta の固定が守っているのと同じ種類の失敗。
    const body = skillBody();
    expect(body).toContain(
      '[--new-findings .qwen/tmp/qwen-review-{target}-new-findings.json] \\\n  [--host <host>]',
    );
  });

  // 【補足】publish-assets（資産の公開）の織り込みが最後の手順で、全部成功するか何もしないか（all-or-nothing）であることを固定する。
  it('pins the publish-assets weave as the last, all-or-nothing step', () => {
    // Revert guard: `--findings-out` is written only after the push and
    // the manifest succeed; without the clause the artifact's failure
    // contract is unstated, and a mid-publish failure reads as a partial
    // weave or a reason not to re-run.
    // 日本語: 差し戻し防止: `--findings-out` は push とマニフェストが成功した後でのみ書かれる。この条項が無いと成果物の
    // 失敗時の契約が明記されず、公開の途中での失敗が、部分的な織り込み、あるいは再実行しない理由として読まれてしまう。
    const body = skillBody();
    expect(body).toContain(
      'the `--findings-out` rewrite runs only after every file has landed and the manifest is written',
    );
    expect(body).toContain(
      'a run that fails partway through the push is completed by an idempotent re-run',
    );
  });

  // 【補足】本文の Critical 一覧（bodyCriticals）の情報源として、繰り延べ経路から移される項目も明記されていることを固定する。
  it('names the deferral channel in the bodyCriticals sources', () => {
    // Revert guard: compose-review relocates a `Critical` entry written
    // into `deferredSuggestions` into the body Criticals — unless it is the
    // one shape the floor defers (#10291); the bodyCriticals bullet must
    // name that mechanical relocation, and its one exception, beside the
    // two model-written sources.
    // 日本語: 差し戻し防止: compose-review は、`deferredSuggestions` に書かれた `Critical` の項目を本文の Critical へ移す――
    // ただし下限が繰り延べる唯一の形（#10291）は除く。bodyCriticals の箇条書きは、モデルが書く 2 つの情報源と並べて、
    // この機械的な移動とその唯一の例外を明記しなければならない。
    const body = skillBody();
    expect(body).toContain(
      'a `Critical` entry placed in `deferredSuggestions` is relocated here unless the floor is `critical` and the entry is `fails-closed` on `new-surface`',
    );
    // The fix-witness invariant on body Criticals carves the deferral
    // channel out explicitly: its line carries neither witness nor
    // constraint, and the artifact keeps the full entry.
    // 日本語: 本文の Critical に対する fix-witness の不変条件は、繰り延べ経路を明示的に除外する: その行は witness も
    // constraint も持たず、成果物が完全な項目を保持する。
    expect(body).toContain(
      "the deferral channel's disclosed line is the one exception",
    );
  });

  // 【補足】lightweight モードの差分取得を `fetch-diff` コマンドで行い、plan-diff のホスト注記を残すことを固定する。
  it('keeps the lightweight capture on fetch-diff with the plan-diff host note', () => {
    // Revert guard: restoring a prose `gh pr diff > file` here (or dropping
    // the plan-diff --host note) must fail a test, not slip through — the
    // Enterprise paragraph no longer teaches any GH_HOST routing recipe, so
    // a hand-restored gh call silently routes at github.com.
    // 日本語: 差し戻し防止: ここに文章の `gh pr diff > file` を戻す（あるいは plan-diff の --host 注記を落とす）ことは、
    // 見逃さずテストを失敗させなければならない――Enterprise の段落はもはや GH_HOST の振り分け手順を教えていないので、
    // 手で戻した gh 呼び出しは黙って github.com に向かう。
    const body = skillBody();
    expect(body).toContain(
      'review fetch-diff <number> --repo <owner>/<repo> --host <host> --out .qwen/tmp/qwen-review-pr-<number>-diff.txt',
    );
    expect(body).toContain(
      '# add --host <host> (every PR target, including github.com) — plan-diff',
    );
    // Step 5 only plans the diff Step 1 already fetched — a second
    // fetch-diff would re-download it (and could race a head advance).
    // 日本語: Step 5 は Step 1 がすでに取得した diff を計画するだけ――2 回目の fetch-diff は再ダウンロードになる
    // （そして head の前進と競合しうる）。
    expect(body).toContain(
      "Step 1's `fetch-diff` already wrote it, so this block only plans it",
    );
  });

  // 【補足】規則 4（関連 Issue の文脈取得）を、文章の gh 呼び出しではなく一体化した `review issue-context` コマンドで行うことを固定する。
  it('keeps rule 4 on the welded issue-context command, not prose gh calls', () => {
    // Revert guard: restoring `gh pr view … --json closingIssuesReferences` /
    // `gh issue view` prose drops every `--host`, and on an auth-config-only
    // GHE clone those fetches route at github.com's same-named repo.
    // 日本語: 差し戻し防止: `gh pr view … --json closingIssuesReferences` / `gh issue view` の文章を戻すと `--host` が
    // すべて落ち、認証設定だけの GHE クローンではそれらの取得が github.com 上の同名リポジトリへ向かう。
    const body = skillBody();
    expect(body).toContain(
      'review issue-context <pr> --repo <owner/repo> --out <evidence-file>',
    );
    expect(body).not.toContain('--json closingIssuesReferences');
  });

  // 【補足】「事故の再現（incident replay）」の例外規定が、規則 4 と文脈の段落の両方に残っていることを固定する。
  it('keeps the incident-replay carve-out in rule 4 and the context paragraph', () => {
    // Revert guard: drop the carve-out and the orchestrator runs under an
    // unqualified "issue evidence outranks PR framing / do not treat the PR
    // description as ground truth" while the verify brief still declares the
    // exception — so in the no-linked-issue case, the exact one the replay
    // duty exists for, a description-grounded replay finding is downgraded or
    // dropped at orchestration. Both copies pinned: rule 4's and the Step 2
    // context paragraph's.
    // 日本語
    // 差し戻し防止: この例外を落とすと、検証の指示書（verify brief）が例外を宣言しているのに、オーケストレーターは
    // 無条件の「Issue の証拠は PR の説明より優先 / PR の説明を真実として扱うな」の下で動く――そのため、関連 Issue が無い
    // ケース、つまり再現の義務がまさに存在する唯一のケースで、説明に基づく再現の指摘がオーケストレーション段階で
    // 格下げされるか捨てられる。両方のコピー（規則 4 のものと、Step 2 の文脈段落のもの）を固定する。
    const body = skillBody();
    expect(body).toContain(
      'One carve-out: when no issue evidence exists and the PR description itself narrates a motivating incident',
    );
    expect(body).toContain('the replay duty stands on the narrative alone');
    // The orchestrator-side copy of the R2-1 routing rule, and the roll-call
    // example that models the full four-item receipt: reverting either
    // restores the pre-R2-1 standard in which a skipped replay reads
    // identically to a performed one, while every brief-side pin stays green.
    // 日本語: R2-1 の振り分け規則のオーケストレーター側のコピーと、4 項目の受領記録全体の手本となる点呼の例:
    // どちらかを差し戻すと、R2-1 以前の基準――再現を飛ばしても実行した場合と同じに読める――が復活するが、
    // 指示書側の固定はすべて緑のまま。
    expect(body).toContain(
      'a replay that found NO step changed arrives as a Critical **finding**, never inside this receipt',
    );
    expect(body).toContain(
      'not a bugfix, description narrates no incident → scope empty',
    );
  });

  // 【補足】Step 6 でコメント本文の末尾を取得する方法と、「Posted:」の代替表示が実装に裏付けられた形のまま残っていることを固定する。
  it('keeps the Step 6 comment-body tail-fetch and the Posted: fallback grounded', () => {
    // Revert guard: the tail-fetch must stay `--out … to the command the note
    // names` (a restored `--jq .body > file` redirect is rejected by yargs on
    // the welded command-body notes, so the tail is never fetched), and the
    // Posted: fallback must stay CODE on GitHub (the provider composes the
    // missing url) while the Aone arm never regresses to hand-assembling a
    // link or re-querying the platform for the stable detailUrl.
    // 日本語
    // 差し戻し防止: 末尾の取得は「注記が示すコマンドに `--out …` を付ける」のままでなければならない（戻した
    // `--jq .body > file` のリダイレクトは、一体化したコマンド本文の注記では yargs に拒否されるので、末尾は決して取得されない）。
    // また Posted: の代替は GitHub ではコード側の処理のまま（欠けた URL はプロバイダーが組み立てる）であり、Aone の分岐は
    // リンクを手で組み立てたり、安定した detailUrl をプラットフォームに再問い合わせしたりする形に退行してはならない。
    const body = skillBody();
    expect(body).toContain(
      'add `--out .qwen/tmp/qwen-review-{target}-body-<id>.md` to the command the note names',
    );
    expect(body).toContain('`submit` fills the gap itself');
    expect(body).toContain(
      'the provider composes the PR-page URL from the routed host and the target',
    );
    // The Aone receipt rides the pre-write read's detailUrl — no re-query,
    // and the coordinates relay survives the one case it comes up empty.
    // 日本語: Aone の受領記録は書き込み前の読み取りで得た detailUrl を使う――再問い合わせはせず、それが空だった唯一の
    // ケースでは座標（coordinates）の中継が生き残る。
    expect(body).toContain(
      "the receipt carries the MR's own `detailUrl` from the pre-write read",
    );
    // A linkless receipt is NOT Aone-only: the GitHub compose fails closed
    // on an unknowable routing host. The stale claim would send the model
    // hand-assembling a GitHub link in exactly the corner the code refuses.
    // 日本語: リンクの無い受領記録は Aone だけのものではない: GitHub の組み立ても、振り分け先ホストが分からなければ
    // 安全側に失敗する。古い主張が残っていると、コードが拒否するまさにその場面で、モデルが GitHub のリンクを手で組み立ててしまう。
    expect(body).not.toContain('possible only on Aone');
    expect(body).toContain("relay the target's coordinates");
    expect(body).toContain('Never assemble an Aone link yourself');
  });

  // 【補足】Step 6B（`--fix` で指摘を適用した後）の修正監査（fix audit）が、再レビューではなく範囲を限った
  // 「開示」であることと、その手順の順序・入出力のパスを細かく固定する。
  it('pins the Step 6B fix audit as a scoped disclosure, not a re-review', () => {
    const body = coreBody();
    const step = body.slice(
      body.indexOf('### Step 6B: Apply the findings (`--fix`)'),
      body.indexOf('## Step 7: Submit PR review'),
    );
    expect(step.length).toBeGreaterThan(0);
    // The ordering the audit's correctness turns on: the snapshot is taken
    // BEFORE the first edit, the outcomes are recorded BEFORE the audit (it
    // reads them off the rebuilt artifact), the hunks producer runs before
    // the consumer, and the audit runs BEFORE the report_findings re-issue
    // (its notes ride that call).
    // 日本語: 監査の正しさを左右する順序: スナップショットは最初の編集の「前」に取り、結果（outcomes）は監査の「前」に記録し
    // （監査は再構築した成果物からそれを読む）、hunk の生成側は消費側より先に走り、監査は report_findings の再発行の
    // 「前」に走る（監査の注記はその呼び出しに乗る）。
    // 【補足】at(needle): Step 6B 節内での文字列の位置を返し、見つからなければその場で失敗させるヘルパー。
    // 位置の大小比較（toBeLessThan）で記述の順序を検証する。
    const at = (needle: string) => {
      const i = step.indexOf(needle);
      expect(i, `Step 6B lost: ${needle}`).toBeGreaterThanOrEqual(0);
      return i;
    };
    expect(at('review fix-delta --snapshot')).toBeLessThan(
      at('Apply each finding to the working tree'),
    );
    expect(
      at('--outcomes .qwen/tmp/qwen-review-{target}-outcomes.json'),
    ).toBeLessThan(at('review fix-delta \\\n  --since'));
    expect(at('review fix-delta \\\n  --since')).toBeLessThan(
      at('--role fix-audit'),
    );
    expect(at('--role fix-audit')).toBeLessThan(
      at('**Then re-issue the `report_findings` call, outcomes on it.**'),
    );
    // Producer and consumer sides derive from the SAME strings: a rename of
    // any producer `--out` path must touch the constant the consumer needle
    // reads, or the auditor reads a stale leftover at the old path.
    // 日本語: 生成側と消費側は「同じ」文字列から導く: 生成側の `--out` のパスを改名したら、消費側の検索文字列が読む定数も
    // 変えなければならない。さもないと監査者は古いパスに残った古いファイルを読んでしまう。
    const snapshotPath = '.qwen/tmp/qwen-review-{target}-fix-snapshot.json';
    const hunksPath = '.qwen/tmp/qwen-review-{target}-fix-hunks.diff';
    const artifactPath = '.qwen/tmp/qwen-review-{target}-findings.json';
    expect(step).toContain(`--out ${snapshotPath}`);
    expect(step).toContain(`--since ${snapshotPath}`);
    expect(step).toContain(`--out ${hunksPath}`);
    expect(step).toContain(`--hunks ${hunksPath}`);
    expect(step).toContain(`--out ${artifactPath}`);
    expect(step).toContain(`--findings ${artifactPath}`);
    // Failure-coupled: without the `&&` a failed `--since` leaves the
    // auditor running over a previous run's hunks at the same path.
    // 日本語: 失敗の連動: `&&` が無いと、`--since` が失敗しても、同じパスにある以前の実行の hunk に対して監査者が走ってしまう。
    expect(step).toContain(`--out ${hunksPath} && \\`);
    expect(step).toContain('The `&&` is load-bearing');
    // `--plan` is `demandOption: true` on the builder. （ビルダー側で `--plan` は `demandOption: true`（必須オプション）。）
    expect(step).toContain(
      'review agent-prompt --plan <the plan report from Step 1> --role fix-audit',
    );
    // Two things answer to "fix audit": the PR re-review's narrowed ROUND
    // and this step's one AGENT. The step says which, and why they never
    // meet in one run.
    // 日本語: 「修正監査（fix audit）」と呼ばれるものが 2 つある: PR 再レビューの絞り込んだ「ラウンド」と、この手順の
    // 1 つの「エージェント」。手順はどちらであるかと、両者が 1 回の実行で出会わない理由を述べる。
    expect(step).toContain(
      'It is not the **fix-audit round** Step 1 routes on when it chooses the topology',
    );
    expect(step).toContain(
      'its target is a pull request, where `fix.effective` is false',
    );
    // The constraints that keep it from being the forbidden re-review, and
    // the disclosure-not-finding rule that closes the back door.
    // 日本語: これが禁止された再レビューにならないようにする制約と、裏口を塞ぐ「指摘ではなく開示」の規則。
    expect(step).toContain('never the reviewed diff');
    expect(step).toContain('one agent, and not a re-review');
    expect(step).toContain('It produces no verdict and files no finding.');
    expect(step).toContain('It reports two things, and both are disclosures:');
    expect(step).toContain('hunks in, disclosures out, no verdict');
    expect(step).toContain(
      '**An unpinned assumption is a disclosure, not a finding.**',
    );
    expect(step).toContain('It never enters `findings-in.json`');
    expect(step).toContain('never counts toward `fresh` or `induced`');
    expect(step).toContain(
      'never into `findings-in.json`, the census, or the verdict',
    );
    expect(step).toContain('**Do not re-run Steps 1–6**');
    expect(step).toContain('precisely so that it is not one');
    // Skip only when the ledger AND the tree agree nothing was applied. （台帳とツリーの両方が「何も適用されていない」と一致するときだけ、監査を飛ばす。）
    expect(step).toContain(
      '**Skip the audit — and say so in one line — only when the ledger holds no `fixed` outcome and the hunks file is empty**',
    );
    // The two ledger/tree mismatches are diagnoses, each with a foreign-write
    // exit that never invents an outcome.
    // 日本語: 台帳とツリーの 2 つの食い違いは診断であり、それぞれに「結果をでっち上げない」外部書き込みの出口がある。
    expect(step).toContain(
      '**Hunks that landed beside a ledger with no `fixed` outcome**',
    );
    expect(step).toContain('do not invent a `fixed` outcome to clear it');
    expect(step).toContain(
      'Fix audit: not run — hunks carry edits no outcome owns',
    );
    expect(step).toContain('**An empty hunks file beside a `fixed` outcome**');
    expect(step).toContain('Fix audit: not run — <what the command said>');
    expect(step).toContain(
      'disclosed and moved past, never a reason to touch the outcomes or the artifact',
    );
    // The scope `fix-delta --since` prints is relayed beside the return: an
    // all-clear without it claims more than the command saw.
    // 日本語: `fix-delta --since` が表示するスコープは戻り値と並べて中継する: それなしの「問題なし」は、コマンドが
    // 見た以上のことを主張してしまう。
    expect(step).toContain(
      '**`fix-delta --since` states its scope on stderr, every run**',
    );
    expect(step).toContain('`HEAD moved between the two moments`');
    // …relayed with what it actually means: the hunks still compare the
    // working tree, so a committed edit IS in them.
    // 日本語: ……実際の意味とともに中継する: hunk は依然として作業ツリーを比較するので、コミット済みの編集もそこに含まれる。
    expect(step).toContain('so a committed edit is in them');
    // Several auditor lines for one id share that finding's single note. （1 つの ID に対する監査者の複数行は、その指摘のただ 1 つの注記を共有する。）
    expect(step).toContain(
      'joined with `; `, after any note the fix round already wrote',
    );
    expect(step).toContain(
      'Repeat those lines under the **Fix audit** heading',
    );
    // Both of the auditor's line forms have a ledger-note template, and the
    // re-issue carries the note to the client.
    // 日本語: 監査者の 2 つの行形式には、どちらも台帳の注記のテンプレートがあり、再発行がその注記をクライアントへ運ぶ。
    expect(step).toContain(
      'run the `review findings --outcomes` command above again',
    );
    expect(step).toContain('for every `fixed` the fix audit annotated');
    expect(step).toContain(
      '`fix audit: unpinned — assumes <…>; pin with: <…>` for an assumption',
    );
    expect(step).toContain(
      '`fix audit: unattested — no hunk in the audit input touches <its locations>`',
    );
    expect(step).toContain('`subagent_type: "review-agent"`');
    // Reach, stated exactly: the local/file `--fix` path only. （到達範囲を正確に述べる: ローカル/ファイルの `--fix` 経路だけ。）
    expect(step).toContain(
      'this audit runs where Step 6B runs — the `local` and `file` `--fix` path, the one `fix.effective` admits',
    );
    expect(step).toContain('the path #10153 covers');
    // The interactive path: the plan `agent-prompt --plan` needs is swept on
    // a local target and survives on a file target.
    // 日本語: 対話的な経路: `agent-prompt --plan` が必要とする計画は、local ターゲットでは掃除で消され、file ターゲットでは残る。
    expect(step).toContain(
      'Fix audit: not run — plan report swept by Step 9 cleanup',
    );
    expect(step).toContain('**On a `local` target the plan is gone**');
    expect(step).toContain(
      '**On a FILE target no sweep ever reaches the plan**',
    );
    expect(step).toContain("**run the audit on this path in Step 6B's order**");
    // The file-target path's order and inputs: snapshot BEFORE the first
    // edit, and the REBUILT artifact as --findings, never the saved one.
    // 日本語: file ターゲットの経路の順序と入力: スナップショットは最初の編集の「前」、--findings には「再構築した」成果物を
    // 使い、保存済みのものは決して使わない。
    expect(step).toContain('look **before the first edit**');
    expect(step).toContain(
      'and **that rebuilt artifact** as `--findings`, never the saved artifact itself',
    );
    expect(step).toContain(
      '`agent-prompt --role fix-audit … --hunks … --batch`, `emit-workflow --batch`',
    );
    expect(step).toContain(
      'Fix audit: not run — file-review plan removed at Step 9',
    );
  });

  // 【補足】fix witness（その修正を取り消したら赤くなるべきテスト）を指摘に書かせる規則を、3 つの要素すべてで固定する。
  it('pins the fix-witness mandate in all three of its halves', () => {
    // The reviewer-side half of #9578. Three clauses have to survive together or
    // the rule goes inert in a way the suite would not notice:
    //   1. the finding format has to ASK for the criterion,
    //   2. the comment has to CARRY it (a criterion recorded and never posted
    //      reaches no fixer, which is the whole failure being repaired), and
    //   3. the exemption has to stay `N/A` rather than a bar on reporting —
    //      without it the next edit turns an acceptance criterion into a
    //      precondition and the rule starts costing findings.
    // 日本語
    // #9578 のレビュアー側の半分。3 つの条項が一緒に残らないと、テスト群が気づかない形で規則が働かなくなる:
    //   1. 指摘の書式がその基準を「求め」なければならない
    //   2. コメントがそれを「運ば」なければならない（記録されても投稿されない基準は修正者に届かない。それこそが
    //      修復しようとしている失敗そのもの）
    //   3. 免除は報告の妨げではなく `N/A` のままでなければならない――それが無いと次の編集で受け入れ基準が前提条件に
    //      変わり、規則が指摘を減らし始める。
    const body = skillBody();
    expect(body).toContain(
      '**Fix witness** — the test that must go RED if that fix is removed',
    );
    // The third half, at BOTH sites the exemption lives: the format's
    // declaration and the posting rule's silence clause. Rewriting either
    // into a bar on reporting ships green under every other assertion here.
    // 日本語: 3 つ目の半分を、免除がある両方の場所で: 書式の宣言と、投稿規則の「何も書かない」条項。どちらかを
    // 報告の妨げに書き換えても、ここの他のアサーションの下では緑のまま出荷されてしまう。
    expect(body).toContain(
      'or `N/A` when the fix adds no guard, branch or behaviour a test can pin',
    );
    expect(body).toContain(
      'A finding whose `fixWitness` is `N/A` adds nothing',
    );
    // The aggregate slot: Step 6 names Fix witness in the pattern-aggregated
    // format, so the Step 4 template it points at must carry the slot — an
    // aggregate whose fix adds a guard otherwise ships every expanded comment
    // without the acceptance criterion, silently defeating the "the line
    // reaches every fixer" property for exactly the aggregated shape.
    // 日本語: 集約の枠: Step 6 はパターン集約の書式で Fix witness を挙げているので、それが指す Step 4 のテンプレートにも
    // その枠が必要――そうでないと、修正がガードを追加する集約の指摘は展開されたすべてのコメントを受け入れ基準なしで
    // 出してしまい、まさに集約の形について「その行はすべての修正者に届く」という性質を黙って損なう。
    expect(body).toContain(
      "- **Fix witness:** <the group's shared acceptance criterion",
    );
    expect(body).toContain(
      'And a comment whose fix adds a guard carries the test that must pin it',
    );
    expect(body).toContain(
      'name the test that must fail if the fix is removed, and ask for the mutation that proves it',
    );
    expect(body).toContain(
      'this sentence never changes what the comment reports or at what severity',
    );
  });

  // 【補足】fix constraint（修正が破ってはならない既存の事実と、その出典）の項目を、3 つの要素すべてで固定する。
  it('pins the fix-constraint field in all three of its halves', () => {
    // The premise half of #10153, beside the fix-witness claim half above.
    // The same three clauses have to survive together:
    //   1. the finding format has to ASK for the fact (Step 6, and the Step 4
    //      aggregate slot Step 6 points at),
    //   2. the comment has to CARRY it — a constraint recorded and never
    //      posted reaches no fixer, and the human fixer reading the comment
    //      is the loop this field exists for, and
    //   3. the two properties that make it different from its sibling must
    //      hold at both sites: omitted rather than `N/A` (comment volume,
    //      #9177), and witness-grade evidence — a quoted constant or a
    //      file:line — rather than a caution the fixer would follow.
    // 日本語
    // #10153 の前提側の半分で、上の fix-witness（主張側）と対になる。同じ 3 つの条項が一緒に残らなければならない:
    //   1. 指摘の書式がその事実を「求め」なければならない（Step 6 と、Step 6 が指す Step 4 の集約の枠）
    //   2. コメントがそれを「運ば」なければならない――記録されても投稿されない制約は修正者に届かず、コメントを読む
    //      人間の修正者こそ、この項目が存在する理由のループである
    //   3. 兄弟項目との違いを生む 2 つの性質が両方の場所で成り立つこと: `N/A` ではなく省略する（コメント量、#9177）、
    //      そして witness 並みの証拠――引用した定数や file:line――であって、修正者が従うだけの注意書きではないこと。
    const body = skillBody();
    expect(body).toContain(
      '**Fix constraint** — an existing fact the fix must not violate, with its source',
    );
    expect(body).toContain(
      'Omit it when none was observed — never `N/A` — and never without a source',
    );
    expect(body).toContain(
      '- **Fix constraint:** <the existing fact the general fix must not violate',
    );
    expect(body).toContain(
      'Suggested fix, Fix witness, Fix constraint, Severity',
    );
    // The artifact field list: a fourth optional field the command carries
    // but the skill does not name is one the orchestrator strips when it
    // re-emits the artifact by hand.
    // 日本語: 成果物の項目一覧: コマンドが運ぶのにスキルが名前を挙げていない 4 つ目の任意項目は、オーケストレーターが
    // 成果物を手で再出力するときに取り除いてしまう項目になる。
    expect(body).toContain(
      '`fixConstraint` is the existing fact the fix must not violate, with its source',
    );
    expect(body).toContain(
      'And a comment whose fix rests on an existing fact carries that fact',
    );
    expect(body).toContain(
      'a constraint that names no constant and no `file:line` is not posted',
    );
    expect(body).toContain(
      'A finding with no `fixConstraint` adds nothing — no `N/A`, no "no constraints observed"',
    );
    // R4-2: half 2's operative sentence — the heading is pinned above, but
    // the mandate itself was not, so weakening "carries it" shipped green.
    // 日本語: R4-2: 2 つ目の半分の実効的な文――見出しは上で固定したが義務そのものは固定しておらず、
    // 「運ぶ（carries it）」を弱める変更が緑のまま出荷された。
    expect(body).toContain(
      'When the finding has a `fixConstraint`, the posted body carries it in one sentence of ordinary prose',
    );
    // R4-1: the witness closes the body, so the constraint's only consistent
    // place is immediately before it — and a finding whose `fixWitness` is
    // `N/A` has no witness sentence to stand beside, so the constraint takes
    // that place itself, after the suggestion block.
    // 日本語: R4-1: witness は本文を締めくくるので、constraint が一貫して置ける唯一の位置はその直前――そして `fixWitness` が
    // `N/A` の指摘には並ぶべき witness の文が無いので、constraint が自らその位置（suggestion ブロックの後）を占める。
    expect(body).toContain(
      'immediately before the fix-witness sentence, which still closes the body',
    );
    expect(body).toContain(
      'the constraint sentence takes its place after the suggestion block',
    );
  });

  // 【補足】重複除去（dedup）で指摘をまとめる際に、fixWitness と出典付き fixConstraint を捨てずに引き継ぐ規則を固定する。
  it('keeps the fix side — fixWitness and sourced fixConstraint — through the dedup merge', () => {
    // R1-2 (#10168): the merge rules kept the most detailed description, the
    // highest severity, and the source tags — never a fix-side field. Two
    // agents reporting one root cause then lost the constraint only the less
    // detailed copy recorded, before canonicalization ever saw the finding:
    // the presence-keyed posting rule read "absent" on the deduplicated
    // record and posted the unconstrained fix the field exists to prevent.
    // R3-1: the sibling field dies the same death — the fix-witness sentence
    // is presence-keyed too, so a witness only the discarded copy recorded
    // is silently omitted and the fix ships unwitnessed (#9578). The
    // preservation therefore names BOTH fields at all three merging sites —
    // Step 4's paragraph and the two pair-loop bullets that merge on their
    // own wording — or a pair-merge ships green under the Step 4 pin while
    // dropping the field the same way. The adjudication sentence stays
    // constraint-specific: two sourced constraints can conflict as claims
    // about the code, and the rule that settles them re-reads the sources;
    // this pin only guards that nothing fix-side is silently discarded.
    // 日本語
    // R1-2（#10168）: マージ規則は、最も詳しい説明、最も高い重大度、出典タグを残したが、修正側の項目は一つも残さなかった。
    // そのため、1 つの根本原因を報告した 2 つのエージェントのうち、詳しくない方のコピーだけが記録していた制約が、
    // 正規化が指摘を見る前に失われた: 「存在するか」をキーにする投稿規則は重複除去後の記録で「無い」と読み、
    // この項目が防ぐために存在する「制約なしの修正」を投稿してしまった。
    // R3-1: 兄弟項目も同じ運命をたどる――fix-witness の文も存在をキーにするので、捨てられたコピーだけが記録した
    // witness は黙って省かれ、修正は witness なしで出荷される（#9578）。したがって保持の規則は、マージが起きる
    // 3 か所すべて――Step 4 の段落と、独自の文言でマージするペアループの 2 つの箇条書き――で両方の項目を名指しする。
    // さもないと、ペアのマージが Step 4 の固定の下では緑のまま、同じように項目を落として出荷される。
    // 裁定の文は constraint に固有のまま: 出典付きの 2 つの制約は、コードについての主張として衝突しうるので、それを
    // 決着させる規則は出典を読み直す。この固定は、修正側の情報が黙って捨てられないことだけを守る。
    const body = skillBody();
    expect(body).toContain(
      '**Deduplication merges the fix side too: keep every `fixWitness` and every sourced `fixConstraint` the merged findings carry.**',
    );
    expect(body).toContain('when two conflict, adjudicate explicitly');
    expect(body).toContain(
      '`fixWitness`/sourced `fixConstraint` on either copy survives the merge',
    );
    expect(body).toContain(
      '`fixWitness`/sourced `fixConstraint` on any copy survives the merge',
    );
  });

  // 【補足】アンカー解決に失敗してレビュー本文（bodyCriticals）へ移された Critical にも、修正側の文を引き継ぐことを固定する。
  it('carries the fix side onto a Critical relocated into the body', () => {
    // R1-1 (#10168): the carry rule was scoped to inline comment bodies, but
    // a confirmed Critical whose locations all fail anchor resolution moves
    // to `bodyCriticals` — the review body becomes its sole published copy,
    // and a constraint the entry does not carry reaches no fixer. R3-1: the
    // fix-witness sentence is presence-keyed the same way and dies the same
    // death, so the carry covers both fix-side sentences. R3-2: the cover is
    // scoped to the two moves the orchestrator performs — on an Aone target
    // `submit` itself relocates an unanchorable Critical through a one-line
    // entry rebuilt from the claim line alone, a channel neither sentence
    // rides — and that residue must stay a named acceptance, never the
    // universal promise ("every PR-facing copy") the channel contradicts.
    // The requirement must stand at both sites the routing is spoken: the
    // posting rule that performs the move, and the compose-state field that
    // receives it.
    // 日本語
    // R1-1（#10168）: 引き継ぎ規則はインラインコメントの本文に限られていたが、すべての場所でアンカー解決に失敗した
    // 確定済みの Critical は `bodyCriticals` に移る――レビュー本文がその唯一の公開コピーになり、項目が持たない制約は
    // 修正者に届かない。R3-1: fix-witness の文も同じく存在をキーにしていて同じ運命をたどるので、引き継ぎは修正側の
    // 両方の文を対象にする。R3-2: 対象はオーケストレーターが行う 2 つの移動に限られる――Aone ターゲットでは
    // `submit` 自身が、アンカーできない Critical を主張の行だけから再構築した 1 行の項目として移すが、これはどちらの文も
    // 乗らない経路である――その残りは名前を挙げて受け入れたものとして残し、その経路が矛盾する普遍的な約束
    // （「PR に面したすべてのコピー」）にしてはならない。
    // この要件は、振り分けが述べられる両方の場所に置かなければならない: 移動を行う投稿規則と、それを受け取る
    // 合成状態の項目。
    const body = skillBody();
    expect(body).toContain(
      'the rule follows the finding through the two moves the orchestrator performs',
    );
    expect(body).toContain(
      'a Critical carrying either fix-side sentence — the fix-witness or the constraint sentence — that moves to `bodyCriticals`',
    );
    expect(body).toContain(
      'appends the same sentence to that entry, copied from the artifact',
    );
    // R4-1: an entry that carries both sentences appends them in the inline
    // order — the constraint before the witness.
    // 日本語: R4-1: 両方の文を持つ項目は、インラインと同じ順序（constraint の後に witness）で追記する。
    expect(body).toContain(
      'the constraint before the witness when the finding carries both',
    );
    expect(body).toContain(
      'an entry whose finding carries a `fixWitness` or a `fixConstraint` appends the corresponding sentence',
    );
    // The disclosed residue: Aone performs no server-side anchor validation,
    // so submit relocates at submit time through the claim line alone, and
    // the rule names the loss instead of promising past it.
    // 日本語: 開示された残り: Aone はサーバー側でアンカーを検証しないので、submit は送信時に主張の行だけを使って移動する。
    // 規則はその欠落を約束でごまかさずに名指しする。
    expect(body).toContain(
      'relocates an unanchorable Critical into the body as a one-line entry rebuilt from the claim line alone',
    );
    expect(body).toContain('the loss is a named acceptance, not a silent one');
    // R4: the named residue covers the two further exits that carry neither
    // sentence — the typed deferral line (a `DeferredEntry` holds no
    // fix-side field) and the duplicate-drop account (a name-and-location
    // pointer, never the finding's own text).
    // 日本語: R4: 名前を挙げた残りは、どちらの文も運ばない 2 つの出口も対象にする――型付きの繰り延べ行（`DeferredEntry` は
    // 修正側の項目を持たない）と、重複として落とした場合の報告（名前と場所への参照で、指摘自身の文章ではない）。
    expect(body).toContain(
      'a finding carried into `deferredSuggestions` renders as the typed one-line entry',
    );
    expect(body).toContain(
      'a Suggestion dropped as a duplicate posts a name-and-location account only',
    );
  });

  // 【補足】「修正が引き起こした（fix-induced）」問題の判定（disposition）と、その 2 つの条件の両方を固定する。
  it('pins the fix-induced disposition and both of its operands', () => {
    // Attribution needs the DISPOSITION and the two-operand test together.
    // With only the disposition, a round folds any adjacent defect into an
    // old id and welds two claims to one entry later rounds cannot separate;
    // with only the test, there is nothing to rule and the count the
    // non-convergence rule reads never gets produced.
    // 日本語: 帰属の判定には「判定（DISPOSITION）」と「2 つの条件による検査」が両方必要。判定だけだと、ラウンドは隣接する
    // 不具合を何でも古い ID に畳み込み、後のラウンドが分離できない形で 2 つの主張を 1 つの項目に溶接してしまう。
    // 検査だけだと判定する対象が無く、非収束規則が読む件数が生成されない。
    const body = skillBody();
    expect(body).toContain('- **fix-induced** —');
    expect(body).toContain(
      'The test is mechanical on both operands, and both must hold',
    );
    expect(body).toContain('changed since the age reference');
    expect(body).toContain('you can state the causal link in one clause');
    // The first three guardrails. The first keeps attribution from becoming a way
    // to not report something, the second keeps a Critical id from quietly
    // becoming a Suggestion, and the third fixes the fail direction at
    // "mint a new id" — the behaviour every round had before the rule.
    // 日本語: 最初の 3 つの歯止め。1 つ目は帰属を「何かを報告しない手段」にさせない。2 つ目は Critical の ID が
    // いつの間にか Suggestion になるのを防ぐ。3 つ目は失敗時の方向を「新しい ID を発行する」に固定する――規則以前の
    // 全ラウンドがそうしていた振る舞い。
    expect(body).toContain(
      'Attribution is a **bookkeeping** decision and never a posting one',
    );
    expect(body).toContain(
      'only when the new defect is at least as severe and as confident as the entry it carries',
    );
    expect(body).toContain('**mint the fresh id**');
    // The fourth guardrail: two distinct new defects tracing to the same
    // previous entry cannot both take its id — the artifact validator
    // refuses a duplicate id and with it the whole round's findings.
    // 日本語: 4 つ目の歯止め: 同じ以前の項目にたどれる 2 つの別々の新しい不具合が、両方ともその ID を取ることはできない――
    // 成果物の検証器は重複 ID を拒否し、それと一緒にそのラウンドの指摘全体を拒否する。
    expect(body).toContain('**one re-report per original id per round**');
    expect(body).toContain('Count the second in `fresh` but not `induced`');
  });

  // 【補足】fix-induced のコメントに付ける印 `(fix-induced)` と、それが単なる装飾ではない理由を固定する。
  it('pins the fix-induced comment marking and why it is not decoration', () => {
    // Issue #9674. The marking is what parts a fix-induced re-report from a
    // still-stands re-post for the volume trend's first-time count; without
    // the instruction the module's reader finds nothing to read and the
    // trend silently understates new work on churning pull requests again.
    // Both halves pinned: the FORMAT (what to write) and the RESTRICTION
    // (never on a still-stands, where the claim really is the old one).
    // 日本語: Issue #9674。この印が、修正が引き起こした再報告と「まだ残っている（still-stands）」の再投稿を、量の推移の
    // 「初回」件数のために区別する。指示が無いとモジュールの読み取り側は読むものが無く、変更の多い PR で新しい作業量を
    // 推移がまた黙って過小評価する。両方の半分を固定する: 書式（何を書くか）と制限（still-stands には決して付けない。
    // その主張は本当に古いものだから）。
    const body = skillBody();
    expect(body).toContain(
      "mark it `(fix-induced)` right after the id's colon",
    );
    expect(body).toContain(
      '**[Critical]** R1-2: (fix-induced) <the new claim>',
    );
    expect(body).toContain(
      'Write the marking only on a re-report that IS fix-induced — never on a `still stands`',
    );
  });

  // 【補足】件数調査（census: fresh=新規の指摘数、induced=そのうち修正が引き起こした数）の契約と、
  // 判定はモデルではなくモジュールが下すという分担を固定する。
  it('pins the census contract and the module-owns-the-verdict split', () => {
    // The census is the numerator/denominator the non-convergence finding is
    // computed from, and three clauses have to survive together: what to
    // count, that ABSENCE is not zero (a zeros pair carries the streak but
    // states a measured round that found nothing), and that the
    // model does not get to rule on its own
    // numbers — without the last, the narrated-away-cap failure reappears
    // wearing a different hat.
    // 日本語: 件数調査は、非収束の指摘を計算するための分子・分母であり、3 つの条項が一緒に残らなければならない:
    // 何を数えるか、「無い」は 0 ではないこと（0 の組は連続記録を引き継ぐが、計測して何も見つからなかったラウンドを表す）、
    // そしてモデルが自分の数字について判定できないこと――最後のものが無いと、「上限を説明でごまかす」失敗が
    // 装いを変えて再発する。
    const body = skillBody();
    expect(body).toContain('convergence: {"fresh": N, "induced": M}');
    // What to COUNT — the shape pins above do not reach the definition:
    // fix-induced findings count in `fresh` whichever way they were id'd,
    // `induced` is a subset of `fresh`, and the count keys on attribution,
    // not on new lines. Deleting any clause leaves the suite green and the
    // model miscounts exactly the churning rounds the bar is built for.
    // 日本語: 何を「数える」か――上の形の固定は定義まで届かない: 修正が引き起こした指摘は、どの ID が付いたかに関わらず
    // `fresh` に数え、`induced` は `fresh` の部分集合、件数は新しい行ではなく帰属をキーにする。どの条項を消しても
    // テスト群は緑のままで、モデルは、この基準がまさに対象とする変更の多いラウンドで数え間違える。
    expect(body).toContain(
      'Fix-induced findings count whether they took a previous id or a new one',
    );
    expect(body).toContain('(they are new defects; the id is bookkeeping)');
    expect(body).toContain('`induced` is a SUBSET of `fresh`');
    expect(body).toContain(
      'It is the attributed count, not the count of findings on new lines',
    );
    // What NOT to count, besides the ruled-away dispositions: a finding
    // confirmed but dropped as an already-reported duplicate RESTATES a
    // defect an earlier round identified — it is not newly identified, and
    // it reaches none of the three channels the module cross-checks `fresh`
    // against. Counting it inflates the census past everything reported,
    // the module refuses the pair as impossible, and a measured below-bar
    // round then reads as unmeasured — the streak CARRIES where the
    // contract says a measured below-bar round RESETS (or, above the bar,
    // the advance is lost and the blocker delayed).
    // 日本語
    // 判定で除外された処理以外に「数えない」もの: 確認済みだが既報告の重複として落とした指摘は、以前のラウンドが特定した
    // 不具合を「言い直した」ものであって新たに特定したものではなく、モジュールが `fresh` を照合する 3 つの経路のどれにも
    // 届かない。それを数えると件数調査が報告済みのすべてを超えて膨らみ、モジュールはその組を不可能として拒否し、計測済みの
    // 基準未満のラウンドが未計測として読まれる――契約では計測済みの基準未満のラウンドは連続記録を「リセット」するのに、
    // 「引き継いで」しまう（あるいは基準以上なら前進が失われ、ブロッカーが遅れる）。
    expect(body).toContain(
      'dropped as duplicates of already-reported findings',
    );
    expect(body).toContain('**Omitting is not the same as zero**');
    expect(body).toContain('**You count; the module rules.**');
    expect(body).toContain(
      'it is not yours to soften, re-word, delete from the body, or explain away in the Summary',
    );
  });

  // 【補足】Aone（Alibaba の社内コードレビュー基盤）ターゲットでも comment-status と presubmit を実際に動かす
  // （スキップしない）ことを固定する。
  it('runs comment-status and presubmit on Aone targets — backed, not skipped', () => {
    // Revert guard (#9616, #9627): comment-status and presubmit used to sit
    // on the Aone skip list and the skill carried the "no dedup backing" /
    // "self-PR detection has no Aone backing" caveats — repeat rounds
    // re-posted every finding and a review of the user's own MR got no
    // downgrade. Both subcommands are now a1-backed with the full semantics;
    // restoring either the skip or a caveat must fail here, not slip
    // through.
    // 日本語: 差し戻し防止（#9616、#9627）: comment-status と presubmit は以前 Aone のスキップリストにあり、スキルには
    // 「重複除去の裏付けなし」/「自分の PR の検出に Aone の裏付けなし」という注意書きがあった――繰り返しのラウンドで
    // すべての指摘が再投稿され、ユーザー自身の MR のレビューで格下げが行われなかった。両サブコマンドは今や a1
    // （Aone の CLI）で完全な意味論を持って裏付けられている。スキップや注意書きのどちらかを戻せば、見逃さずここで失敗しなければならない。
    const body = skillBody();
    expect(body).toContain('`comment-status`, `presubmit`) work unchanged');
    expect(body).toContain('(`comment-status` and `presubmit` ARE a1-backed');
    expect(body).toContain('the MR author is matched against `a1 auth whoami`');
    expect(body).not.toContain('self-PR detection has no Aone backing');
    expect(body).not.toContain('no dedup backing yet');
    expect(body).not.toContain('`pr-context`, `comment-status`, `presubmit`');
    expect(body).not.toContain('come back neutral');
    expect(body).not.toContain('`--new-findings` is unused');
    expect(body).not.toContain(
      '`pr-context` and `comment-status` have no Aone backing',
    );
    // The last three skip residues this change removes — the setup-batch
    // parenthetical, the comment-status guard clause, and the Step 6
    // no-report clause. The positive assertions above stay green if a
    // merge resolution or partial revert re-adds any of them, while Aone
    // runs skip comment-status again; the replacement contract is the
    // a1-backed report's existence in Step 6's re-check.
    // 日本語: この変更が取り除くスキップの最後の 3 つの名残――準備バッチの括弧書き、comment-status のガード条項、
    // Step 6 の「レポートなし」条項。マージの解決や部分的な差し戻しでどれかが再び加わっても、上の肯定的なアサーションは
    // 緑のままで、Aone の実行は再び comment-status を飛ばす。置き換わる契約は、Step 6 の再確認における a1 で裏付けられた
    // レポートの存在である。
    expect(body).not.toContain('drops out of the batch');
    expect(body).not.toContain('leaving a two-call batch');
    expect(body).not.toContain('the command has no backing');
    expect(body).not.toContain('skips the command with the Step 1 batch');
    expect(body).toContain('on an Aone target it runs a1-backed');
  });

  // 【補足】Aone での `--comment`（投稿）の契約が修正後の内容のままで、マージ時の残骸（古い版や衝突マーカー）が無いことを固定する。
  it('keeps the corrected Aone --comment contract, not merge residue', () => {
    // The merge that became this PR's head committed conflict markers and a
    // STALE variant of the `--comment` bullet back-to-back with the corrected
    // one (R8-1). The stale variant claims a blanket verdict cap and orders
    // an unbounded drift re-review — contradicting the implementation:
    // compose-review caps only APPROVE, submit's drift re-review stops at the
    // once-per-review restart bound, and submit prints the could-not-re-verify
    // warning the relay names. Re-resolving the merge against the stale side
    // must fail here, not slip through.
    // 日本語
    // この PR の head になったマージは、衝突マーカー（conflict marker）と、`--comment` の箇条書きの「古い」版を、修正後の版と
    // 隣り合わせでコミットしてしまった（R8-1）。古い版は一律の判定上限を主張し、際限のないずれの再レビューを命じている――
    // 実装と矛盾する: compose-review が上限をかけるのは APPROVE だけ、submit のずれ再レビューはレビュー 1 回につき 1 回の
    // 再起動上限で止まり、submit は中継で名前の挙がる「再検証できなかった」警告を表示する。古い側に合わせてマージを解決し直したら、
    // 見逃さずここで失敗しなければならない。
    const body = skillBody();
    // No merge-conflict residue anywhere: a bare `=======` under a bullet
    // list parses as a setext-heading underline and `>>>>>>>` renders as a
    // blockquote, silently restructuring the instructions a review runs on.
    // 日本語: マージ衝突の残骸がどこにも無いこと: 箇条書きの下の裸の `=======` は setext 見出しの下線として解析され、
    // `>>>>>>>` は引用ブロックとして表示されるので、レビューが従う指示の構造が黙って変わってしまう。
    // 【補足】/m フラグ付きの ^ は各行頭に一致する。7 文字連続の <、=、> で始まる行が無いことを確認している。
    expect(body).not.toMatch(/^(<{7}|={7}|>{7})/m);
    // The forced cap is GONE now that pr-context is backed: approve fires
    // exactly when the run read the MR's context (the same gate as
    // GitHub), and only a context-unavailable run stays capped at COMMENT
    // — neither the stale bullet's blanket cap nor a forced one.
    // 日本語: pr-context が裏付けられた今、強制的な上限は無くなった: approve は実行が MR の文脈を読んだときにちょうど発動し
    // （GitHub と同じゲート）、文脈が得られなかった実行だけが COMMENT に上限をかけられたまま――古い箇条書きの一律の上限でも、
    // 強制的な上限でもない。
    expect(body).toContain(
      'fires for an APPROVE verdict exactly when the run read the MR',
    );
    expect(body).toContain('a context-unavailable run stays capped at COMMENT');
    expect(body).not.toContain('which caps the verdict at');
    expect(body).not.toContain(
      'the context-unavailable cap keeps an **Approve** verdict at Comment',
    );
    // The drift re-review is bounded by the once-per-review head-movement
    // bound; the stale variant ordered it unconditionally.
    // 日本語: ずれの再レビューは、レビュー 1 回につき 1 回の head 移動の上限で制限される。古い版はそれを無条件に命じていた。
    expect(body).toContain(
      'but ONLY while the per-review head-movement bound is unspent',
    );
    // The could-not-re-verify relay the corrected variant adds: submit
    // prints the warning on both the success and the mid-batch-failure path.
    // 日本語: 修正版が追加した「再検証できなかった」の中継: submit は成功の経路でもバッチ途中の失敗の経路でも警告を表示する。
    expect(body).toContain(
      'WARNING: could not re-verify the MR head after posting',
    );
  });

  // 【補足】レビュー用サブエージェントには専用の `review-agent` 型を必ず指定し、general-purpose を使わないことを固定する。
  // ツール一覧を絞った専用型を使うことで、毎ターン送るツール定義（スキーマ）のトークン量を大きく減らすため。
  it('mandates the review-agent subagent type, never general-purpose', () => {
    // This literal is the whole delivery mechanism for the explicit tool list.
    // `general-purpose` declares no `tools`, so it takes prepareTools'
    // inherit-everything branch and every agent re-declares 51 schemas on
    // every turn — measured at ~1.08M extra prompt tokens across one
    // 13-agent roster (DESIGN.md — The inherited tool surface). A revert to
    // the old literal is silent: the review still runs, just six times
    // dearer per agent.
    // 日本語
    // このリテラルが、明示的なツール一覧を届ける仕組みのすべて。`general-purpose` は `tools` を宣言しないので、prepareTools の
    // 「すべて継承」の分岐に入り、すべてのエージェントが毎ターン 51 個のスキーマを宣言し直す――13 エージェントの名簿 1 つで
    // 約 108 万トークンの余分なプロンプトと計測された（DESIGN.md — The inherited tool surface）。古いリテラルへの差し戻しは
    // 気づかれない: レビューは動き続けるが、エージェントあたり 6 倍高くつくだけ。
    const body = skillBody();
    expect(body).toContain(
      `set \`subagent_type: "${REVIEW_BUILTIN_SUBAGENT_TYPE}"\` and \`run_in_background: false\``,
    );
    // The type must exist, or every launch fails outright: an unknown
    // `subagent_type` is not substituted with the default — only an omitted
    // one is — so the review would die on `Subagent "…" not found` rather
    // than quietly run under `general-purpose`. `not.toBeNull()`, because
    // `getBuiltinAgent` returns `null` on a miss and `toBeDefined()` accepts
    // it: under `toBeDefined` a renamed or deleted entry sailed through.
    // 日本語
    // その型は存在しなければならない。さもないと起動がすべて即座に失敗する: 未知の `subagent_type` は既定値に置き換えられない
    // ――置き換えられるのは省略した場合だけ――ので、レビューは `general-purpose` で静かに動くのではなく
    // `Subagent "…" not found` で止まる。`not.toBeNull()` を使うのは、`getBuiltinAgent` が見つからないとき `null` を返し、
    // `toBeDefined()` はそれを通してしまうから: `toBeDefined` の下では改名・削除された項目が素通りした。
    expect(
      BuiltinAgentRegistry.getBuiltinAgent(REVIEW_BUILTIN_SUBAGENT_TYPE),
    ).not.toBeNull();
    // Every `subagent_type` the skill names, as a set — the positive form,
    // because a ban on literals only catches the spellings it enumerates: a
    // reworded "Each is a general-purpose subagent" (no backticks) passed one.
    // `fork` appears only as the type the rule forbids.
    //
    // A set, not `toEqual` on the array: pinning count and order would freeze
    // the document's shape, so restating the rule at Steps 4 and 5 — a
    // strictly more correct change, since those launch paths sit furthest
    // from this line — would turn this red. Every tooth survives: a
    // reintroduced `general-purpose` still fails.
    // 日本語
    // スキルが名前を挙げるすべての `subagent_type` を集合として――肯定形で――検証する。リテラルの禁止は列挙した綴りしか捕まえないため:
    // 言い換えた「Each is a general-purpose subagent」（バッククォートなし）はそれをすり抜けた。`fork` は規則が禁じる型として
    // だけ現れる。
    //
    // 配列への `toEqual` ではなく集合で比較する: 件数と順序を固定すると文書の形が凍結され、Step 4 と 5 で規則を繰り返し述べる
    // ――それらの起動経路はこの行から最も遠いので、厳密により正しい変更――とこのテストが赤くなってしまう。
    // 歯止めはすべて残る: `general-purpose` を再導入すれば依然として失敗する。
    const namedTypes = [...body.matchAll(/subagent_type: "([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect(namedTypes.length).toBeGreaterThan(0);
    expect(new Set(namedTypes)).toEqual(
      new Set([REVIEW_BUILTIN_SUBAGENT_TYPE, 'fork']),
    );
    // Step 3B names the type in prose rather than as a `subagent_type:`
    // literal, so it needs its own positive pin — one missed site sends a
    // whole topology down the expensive branch.
    // 日本語: Step 3B は型を `subagent_type:` のリテラルではなく文章で挙げるので、独自の肯定的な固定が必要――
    // 1 か所でも漏れると、トポロジー全体が高コストの分岐へ送られる。
    expect(body).toContain(`\`${REVIEW_BUILTIN_SUBAGENT_TYPE}\` subagent`);
    expect(body).not.toContain('general-purpose` subagent');
    expect(body).not.toContain('a general-purpose subagent');

    // The tool set the skill quotes must be the registry's, spelled the way a
    // caller would have to spell it. The first draft said "read, grep, glob,
    // shell, write, edit" — four labels matching no registered name, against
    // which the very next sentence asks the orchestrator to judge whether a
    // part needs something outside the set.
    // 日本語: スキルが引用するツール集合は、レジストリのものと一致し、呼び出し側が綴るとおりの綴りでなければならない。
    // 最初の草稿は「read, grep, glob, shell, write, edit」――登録名のどれにも一致しない 4 つのラベル――と書いており、
    // その直後の文がオーケストレーターに、ある部分がその集合の外のものを必要とするか判断させていた。
    const declared =
      BuiltinAgentRegistry.getBuiltinAgent(REVIEW_BUILTIN_SUBAGENT_TYPE)
        ?.tools ?? [];
    expect(declared.length).toBeGreaterThan(0);
    // BOTH directions, against the sentence itself rather than the whole
    // document. A registry-⊆-body pin cannot see SKILL.md advertising a tool
    // the registry no longer declares: shrinking the list would leave the
    // skill promising a capability the agent lacks, and the very next
    // sentence asks the orchestrator to judge against what is advertised.
    // 日本語: 文書全体ではなく、その文そのものに対して「両方向」で検証する。「レジストリ ⊆ 本文」の固定では、レジストリがもう
    // 宣言していないツールを SKILL.md が宣伝していても見えない: 一覧を縮めると、スキルはエージェントに無い能力を約束したままになり、
    // 直後の文はオーケストレーターに、宣伝された内容に照らして判断させる。
    const carries = body.match(/`review-agent` carries ([^.]+)\./);
    expect(carries).not.toBeNull();
    const advertised = [...carries![1].matchAll(/`([a-z_]+)`/g)].map(
      (m) => m[1],
    );
    expect(new Set(advertised)).toEqual(new Set(declared));
  });

  // 【補足】判定に応じて読む参照ファイル（posting.md / persistence.md / aone.md）が実在し、それぞれ担当の節の見出しを持つことを確認する。
  it('ships the verdict-gated reference files beside the core body', () => {
    // The split (#9787) moves whole steps, not rules: the core keeps the
    // gates and the invariants that bind runs which never load a file, and
    // each reference owns one conditional territory.
    // 日本語: 分割（#9787）は規則ではなく手順を丸ごと移す: 中核は、ファイルを一度も読まない実行も縛るゲートと不変条件を保持し、
    // 各参照ファイルは 1 つの条件付きの領域を受け持つ。
    for (const name of REFERENCE_FILES) {
      expect(referenceBody(name).length).toBeGreaterThan(1000);
    }
    expect(referenceBody('posting.md')).toContain('# Step 7: Submit PR review');
    expect(referenceBody('persistence.md')).toContain(
      '# Step 8: Save review report and cache',
    );
    expect(referenceBody('aone.md')).toContain('# Aone Code paths');
  });

  // 【補足】投稿時の重大度の指示が、「Critical のみ」の分類規則（先頭の出典マーカーで判定し、本文中の引用で昇格させない）と揃っていることを確認する。
  it('keeps posting severity instructions aligned with Critical-only classification', () => {
    const posting = referenceBody('posting.md');
    expect(posting).toContain('leading source marker');
    expect(posting).toContain(
      'quoted witness text, does not promote a Suggestion',
    );
    expect(posting).not.toContain('position-independent substring test');
    expect(posting).not.toContain('occurs _anywhere_ in its body');
  });

  // 【補足】#9218: `--new-findings` に正規の成果物（findings.json）を渡してはならないという警告と、その正しい作り方の条件を固定する。
  it('warns that --new-findings is not the canonical artifact (#9218)', () => {
    // Revert guard: the artifact's `line` is the agent's claim and its `id`
    // sits on every finding, so handing this flag the artifact makes the
    // overlap dedup key on a line no comment was placed at — a duplicate then
    // reads as disjoint. The step that writes the file has to say so, name the
    // resolver's input as the other forbidden sibling, and keep the three
    // qualifications that make the recipe safe: the body-only placeholder the
    // resolver cannot carry, the carried-only `id`, and the `startLine` rename
    // a mechanical projection trips over (#9218 review).
    // 日本語
    // 差し戻し防止: 成果物の `line` はエージェントの主張であり、その `id` はすべての指摘に付いているので、このフラグに成果物を
    // 渡すと、重複の照合がコメントを置いていない行をキーにしてしまう――そのため重複が別物として読まれる。ファイルを書く手順は
    // そう明言し、リゾルバーの入力をもう一つの禁止された兄弟として名指しし、手順を安全にする 3 つの条件を保たなければならない:
    // リゾルバーが運べない本文専用のプレースホルダー、引き継いだときだけの `id`、そして機械的な変換がつまずく `startLine` への改名
    // （#9218 のレビュー）。
    const posting = referenceBody('posting.md');
    // Unique to this sentence. The bare phrase "is the agent's claim" also sits
    // in the resolver section, where it would keep the assertion green after
    // the rationale here was reworded (#9218 review, R1-6).
    // 日本語: この文に固有の語句。裸の「is the agent's claim」はリゾルバーの節にもあり、ここの根拠説明が言い換えられた後も
    // アサーションを緑に保ってしまう（#9218 のレビュー、R1-6）。
    expect(posting).toContain(
      "the artifact's `locations[].line` is the agent's claim",
    );
    expect(posting).toContain("nor the resolver's INPUT `…-anchors.json`");
    expect(posting).toContain('raw `…-anchors-resolved.json` output');
    expect(posting).toContain(
      'only `path`, `line`, `start_line`, and optional carried `id`',
    );
    expect(posting).toContain('drop `anchor` and all other resolver metadata');
    expect(posting).toContain(
      'spells the range field `startLine`, so rename it',
    );
    expect(posting).toContain(
      '`line` must be a nonnegative integer (missing/null means 0)',
    );
    expect(posting).toContain(
      '`start_line`, when present, must be a positive integer with a positive `line`',
    );
    expect(posting).toContain(
      'still add one id-less placeholder `{path, line}` for every body-only Critical',
    );
    expect(posting).toContain(
      "an aggregate's locations carry `<id>-k`, which this shape refuses",
    );
    expect(posting).toContain(
      'Match the full finding ID or its `<findingId>-k` expansion',
    );
    expect(posting).toContain(
      'never blindly strip a trailing `-<n>`, because a standalone ledger ID such as `R3-2` is already complete',
    );
    expect(posting).toContain(
      'must never be written over the canonical artifact',
    );
  });

  // 【補足】再投稿の免除は ID だけで突き合わせる（場所では突き合わせない）ことを固定する。
  // 返信の引き継ぎ項目は指摘の場所ではなく返信の場所にあるため。
  it("joins the repost exemption on the id alone — a carry-reply entry sits at the reply's location, not the finding's (#9940 review, round 29)", () => {
    // presubmit's reply carrier matches a wanted id at ANY location (its
    // anchor may be unmapped or the finding moved); a location-qualified
    // drop rule denied exactly the exemption that entry exists to grant.
    // 日本語: presubmit の返信の運び手は、求める ID を「どの」場所でも照合する（そのアンカーが対応付けられていない、あるいは
    // 指摘が移動しているかもしれないため）。場所で条件付けた除外規則は、その項目が与えるために存在する免除をまさに拒んでいた。
    const posting = referenceBody('posting.md');
    expect(posting).toContain(
      '**except a finding whose `id` appears in `matchedIds` of ANY `existingComments.repost` entry**',
    );
    expect(posting).toContain('so never re-check the location');
    expect(posting).toContain('id appears in matchedIds of ANY repost');
    expect(posting).not.toContain('entry at the same location');
    expect(posting).not.toContain('repost entry at the same');
    // The anchors-file and Exclusion-Criteria restatements of the rule. （アンカーファイルと除外基準（Exclusion-Criteria）での、この規則の言い直し。）
    expect(posting).toContain(
      'the carried-id re-post exemption joins on the id',
    );
    expect(posting).not.toContain('intersects on `(path, line)` plus id');
    expect(posting).not.toContain('at its location is exempted');
  });

  // 【補足】先頭に修正済みの ID を置いた繰り延べのタイトルは「再投稿」とみなされ拒否される、とモデルに伝えていることを固定する。
  it('tells the model a deferral title leading with a fixed id is refused (#9940 review, round 30)', () => {
    // `submit`'s gate reads deferred titles through the same head-slot
    // read the closure mint uses, so an id-leading title IS a re-post —
    // the doc listed it as a safe cross-reference, which sends the model
    // into a refusal it was told could not happen.
    // 日本語: `submit` のゲートは、クローズ時の発行と同じ「先頭スロット」の読み取りで繰り延べのタイトルを読むので、ID で始まる
    // タイトルは再投稿「である」――文書はそれを安全な相互参照として挙げており、起こらないと言われた拒否へモデルを送り込んでいた。
    const core = coreBody();
    expect(core).toContain('A **deferral title is not**');
    expect(core).toContain('a title whose HEAD SLOT carries a fixed id');
    expect(core).toContain('re-posts that finding and is refused');
    expect(core).not.toContain(
      "a duplicate-drop note, a deferral title, another ruling's `by` — is a cross-reference",
    );
    // The gate reads the whole head slot, so "leading with" alone sends
    // the model into the refusal the sentence exists to prevent.
    // 日本語: ゲートは先頭スロット全体を読むので、「先頭に置く」とだけ書くと、この文が防ぐために存在する拒否へモデルを送ってしまう。
    expect(core).toContain('behind axis and source tags');
  });

  // 【補足】再投稿の経路がどこにアンカーするかと、格下げ理由の長さに上限をかけるのは誰か（compose-review）を固定する。
  it('states where the repost legs anchor and who caps the downgrade reasons (#9940 review, round 30)', () => {
    // presubmit writes the reasons uncapped; compose-review caps each at
    // 400 code points, drops what a 2000-point total cannot hold, and
    // joins and escapes the rest. And a carry-reply repost entry carries
    // the REPLY's anchor, never null — a model told otherwise re-checks a
    // location that answers nothing.
    // 日本語: presubmit は理由を上限なしで書き、compose-review がそれぞれを 400 コードポイントに切り、合計 2000 に収まらない分を落とし、
    // 残りを結合してエスケープする。そして返信の引き継ぎによる再投稿の項目は「返信」のアンカーを持ち、決して null ではない――
    // そうでないと伝えられたモデルは、何も答えない場所を再確認してしまう。
    const posting = referenceBody('posting.md');
    expect(posting).toContain("a ROOT leg's matchedIds are the ids of");
    expect(posting).toContain("findings at that entry's own location");
    expect(posting).toContain('else 0) — never null');
    expect(posting).not.toContain("may be the reply's, `line: null` unmapped");
    expect(posting).toContain('`compose-review` caps');
    expect(posting).toContain('each at 400 code points');
    expect(posting).toContain('ones past a 2000-point total');
  });

  // 【補足】CI の救済（salvage）契約を、head のずれによる再アンカーの唯一の例外として明記していることを固定する。
  it('names the CI salvage contract as the one exception to the drift re-anchor', () => {
    // The workflow's supersede watcher arms a salvage past its threshold
    // and exports QWEN_REVIEW_SALVAGE_POST beside the marker; without this
    // exception the anchorsAtRisk=true rule commands a re-anchor pass in
    // exactly the drifted state a salvage creates (R32-2) — a queued
    // replacement run already owns the new head. Cross-pinned with
    // scripts/tests/qwen-pr-review-workflow.test.js, which pins the export.
    // 日本語
    // ワークフローの「置き換え監視」はしきい値を超えると救済を準備し、マーカーの横に QWEN_REVIEW_SALVAGE_POST を export する。
    // この例外が無いと、anchorsAtRisk=true の規則は、救済が生み出すまさにそのずれた状態で再アンカーを命じてしまう（R32-2）――
    // キューに入った代わりの実行がすでに新しい head を担っているのに。export を固定している
    // scripts/tests/qwen-pr-review-workflow.test.js と相互に固定し合っている。
    const posting = referenceBody('posting.md');
    expect(posting).toContain(
      '**One exception — the CI salvage contract:** when the environment carries `QWEN_REVIEW_SALVAGE_POST=1` **and** the file named by `QWEN_CI_REVIEW_SALVAGE_OK_FILE` exists with content equal to `headDrift.reviewedSha`',
    );
    expect(posting).toContain('do **not** re-anchor: submit as planned');
    expect(posting).toContain('this consumes no re-anchor pass');
  });

  // 【補足】どの参照ファイルをいつ読むかの条件（ゲート）が、中核の SKILL.md 本文に書かれていることを固定する。
  it('gates every reference file on the verdict in the core body', () => {
    // A run must learn from the injected core alone WHICH file to read and
    // when; a gate that moved into the file it gates would be unreadable.
    // 日本語: 実行は、注入された中核の本文だけから「どの」ファイルをいつ読むかを知る必要がある。ゲートが、それが管理するファイルの
    // 中に移ってしまうと読めなくなる。
    const core = coreBody();
    expect(core).toContain('**Reference files, gated by this verdict.**');
    // Pin each enumeration prefix together with its load-condition clause
    // as ONE contiguous substring: checked separately, a rewrite that swaps
    // two clauses between bullets ships green while a report-only run loads
    // the wrong file. The gating is the mechanism this split introduces.
    // 日本語: 各列挙の接頭辞と読み込み条件の条項を「1 つの連続した部分文字列」として固定する: 別々に確認すると、2 つの条項を
    // 箇条書きの間で入れ替える書き換えが緑のまま出荷され、報告のみの実行が誤ったファイルを読んでしまう。ゲートこそが、
    // この分割が導入した仕組みである。
    expect(core).toContain(
      '`references/posting.md` — Step 7 (authorisation, anchors, presubmit, `submit`, the 422/head-drift recovery, `publish-assets`). Load it when, and only when, posting is live',
    );
    expect(core).toContain(
      '`references/persistence.md` — Step 8 (report, artifact registration, incremental cache). Load it before Step 8 on every run except cross-repo lightweight mode',
    );
    expect(core).toContain(
      '`references/aone.md` — the Aone paths (see the Aone note below). Load it before `match-remote` when the target is Aone',
    );
  });

  // 【補足】書き込み禁止の規則と投稿のゲートが、参照ファイルではなく中核の本文に残っていることを固定する。
  it('keeps the write prohibition and the posting gates in the core body', () => {
    // The one-sentence write ban and the PR-only/high-only posting rule must
    // bind a run that never loads posting.md — the bypass they guard against
    // does not wait for the gate file.
    // 日本語: 1 文の書き込み禁止と「PR のみ・high のみ」の投稿規則は、posting.md を一度も読まない実行も縛らなければならない――
    // それらが防ぐ迂回は、ゲート側のファイルを待ってはくれない。
    const core = coreBody();
    expect(core).toContain(
      '`qwen review submit` is the only write path in this skill',
    );
    expect(core).toContain('Posting is a PR-only, high-only action');
    // The step headings stay in core so every "Step 7" / "Step 8" cross-
    // reference in the corpus resolves to the pointer that forwards.
    // 日本語: 手順の見出しは中核に残し、全体の中の「Step 7」/「Step 8」への相互参照がすべて、転送先を示す見出しに解決されるようにする。
    expect(core).toContain('## Step 7: Submit PR review');
    expect(core).toContain('## Step 8: Save review report and cache');
    // The compose-state field list relocated to Step 6 references the
    // never-in-body rule whose full text moved to posting.md; the entry must
    // restate the rule's substance so a report-only run (which never loads
    // posting.md) still sees why a Suggestion must not ride the review body.
    // 日本語: Step 6 に移した合成状態の項目一覧は、全文が posting.md に移った「本文には決して入れない」規則を参照している。
    // その項目は規則の要旨を言い直さなければならない。そうすれば（posting.md を一度も読まない）報告のみの実行でも、
    // Suggestion がレビュー本文に乗ってはならない理由が分かる。
    expect(core).toContain('does not filter review bodies');
  });

  // 【補足】参照ファイルへの分割で節を丸ごと移し、同じ手順の本文がファイル間で重複していないことを確認する。
  it('moved the sections whole — no step body duplicated across files', () => {
    const core = coreBody();
    const corpus = skillBody();
    // Distinctive openings of the moved sections: present in exactly one
    // file of the corpus, and absent from the core. The corpus-wide count
    // alone would pass a revert that keeps a section in the core, and the
    // absence-from-core alone passes a copy duplicated BETWEEN the
    // reference files — an Aone --comment run loads both posting.md and
    // aone.md, so one run would then obey two potentially divergent
    // copies of the same step.
    // 日本語
    // 移した節の特徴的な書き出し: 全体の中でちょうど 1 つのファイルにあり、中核には無いこと。全体での件数だけだと、
    // 節を中核に残したままの差し戻しが通ってしまい、中核に無いことだけだと、参照ファイル「間」で複製されたコピーが通ってしまう
    // ――Aone の --comment 実行は posting.md と aone.md の両方を読むので、1 回の実行が、食い違いうる同じ手順の 2 つのコピーに
    // 従うことになる。
    // 【補足】String.match(/.../g) は一致をすべて配列で返す（一致なしなら null）。toHaveLength(1) で出現回数 1 回を確認する。
    expect(corpus.match(/\*\*Use the "Create Review" API/g)).toHaveLength(1);
    expect(corpus.match(/### Report persistence/g)).toHaveLength(1);
    expect(
      corpus.match(/run `\/review` \*\*from inside a clone of that repo\*\*/g),
    ).toHaveLength(1);
    expect(core).not.toContain(
      '**Use the "Create Review" API to submit verdict + inline comments',
    );
    expect(core).not.toContain('### Report persistence');
    expect(core).not.toContain(
      'run `/review` **from inside a clone of that repo**',
    );
    // The compose-state field list relocated from Step 7 to Step 6's Verdict
    // section: one copy in the corpus, in the core.
    // 日本語: Step 7 から Step 6 の Verdict 節へ移した合成状態の項目一覧: 全体にコピーは 1 つで、中核にある。
    expect(corpus.match(/- `modelId` — for the footer\./g)).toHaveLength(1);
    expect(core).toContain('- `modelId` — for the footer.');
  });

  // 【補足】最小構成（Step 3M）の分岐では、report_findings を `level: "low"`（未検証として表示される）で報告する
  // 上書き規則が残っていることを固定する。
  it('pins the minimal arm report_findings override on the unverified level', () => {
    // Step 6 mandates `report_findings` at the run's RESOLVED effort with
    // entries copied from the findings artifact, and Step 3M forbids the
    // artifact. Without its own override — the one Step 3C has — the arm
    // either skips the call for lack of an artifact or reports at the
    // resolved effort (high on a PR target): clients render the unverified
    // marker only for `level: "low"`, so either shape defeats the
    // labeled-unverified property the parser force-offs and the posting
    // declines reserve for this arm.
    // 日本語
    // Step 6 は、実行の「解決済み」effort で、指摘の成果物から写した項目を使って `report_findings` を呼ぶよう義務づけているが、
    // Step 3M は成果物を禁じている。独自の上書き――Step 3C にあるもの――が無いと、この分岐は成果物が無いことを理由に呼び出しを
    // 飛ばすか、解決済みの effort（PR ターゲットでは high）で報告する: クライアントが未検証の印を表示するのは `level: "low"` の
    // ときだけなので、どちらの形でも、パーサーの強制オフと投稿の辞退がこの分岐のために確保している「未検証と表示される」性質を損なう。
    const body = coreBody();
    const start = body.indexOf('## Step 3M');
    const end = body.indexOf('## Step 4');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = body.slice(start, end);
    expect(section).toContain('`report_findings`');
    expect(section).toContain('`level: "low"`');
    expect(section).toContain('the composed finding list');
    expect(section).toContain(
      'would render these unverified findings indistinguishably from a verified high-effort review',
    );
  });

  // 【補足】そのまま（raw）読まれる参照ファイルに `{{...}}` のテンプレートトークンが残っていないことを確認する。
  it('keeps template tokens out of the raw-loaded reference files', () => {
    // BundledSkillLoader interpolates only the core body it injects; the
    // reference files are read raw via read_file, so a token there reaches
    // the run unreplaced: a literal `(v{{cliVersion}})` draft footer is
    // one stripReviewFooter cannot match (the version span excludes
    // braces), so every posted comment carries the broken token above the
    // canonical footer, and a `{{model}}` copied into the cache JSON
    // fails the next round's same-model anchor gate.
    // 日本語
    // BundledSkillLoader が値を埋め込む（interpolate）のは、注入する中核の本文だけ。参照ファイルは read_file でそのまま読まれるので、
    // そこにあるトークンは置換されずに実行へ届く: 文字どおりの `(v{{cliVersion}})` の下書きフッターは stripReviewFooter が一致させ
    // られない（バージョン部分は波括弧を含まない）ので、投稿されるすべてのコメントが正規のフッターの上に壊れたトークンを抱え、
    // キャッシュの JSON に写された `{{model}}` は次のラウンドの同一モデルのアンカーゲートを通らない。
    for (const name of REFERENCE_FILES) {
      expect(referenceBody(name)).not.toMatch(/\{\{[^}]+\}\}/);
    }
    // The reference files' footer templates name YOUR_MODEL_ID, whose
    // value the loader prepends to the injected core body — but only when
    // the core body carries a model token; without one the declaration
    // vanishes and the templates dangle.
    // 日本語: 参照ファイルのフッターのテンプレートは YOUR_MODEL_ID を名指しし、その値はローダーが注入する中核の本文の前に付け足す
    // ――ただし中核の本文がモデルのトークンを持つときだけ。それが無いと宣言が消え、テンプレートが宙に浮く。
    expect(/{{model}}|YOUR_MODEL_ID/.test(coreBody())).toBe(true);
  });

  // 【補足】ファイルレビューの計画ファイル名（--out）の決め方が、ファイル名長の上限を超えないよう制限されていることを固定する。
  it('keeps the file-review plan --out fill-in bounded', () => {
    // The plan's `--out` is the one artifact name the caller chooses, and
    // the skill used to recommend filling it with the reviewed path's
    // separators replaced — a deep target then passes the filesystem's
    // 255-byte filename limit and the plan write dies with ENAMETOOLONG
    // before the capture runs.
    //
    // "Short" is not bounded, which is what the first fix said: a basename
    // is itself allowed up to 255 bytes and the decoration adds 34, so the
    // recommendation has to name a NUMBER.
    // 日本語
    // 計画の `--out` は呼び出し側が選ぶ唯一の成果物名で、スキルは以前、レビュー対象パスの区切り文字を置き換えたもので埋めるよう
    // 勧めていた――深い階層のターゲットだとファイルシステムの 255 バイトのファイル名上限を超え、キャプチャが走る前に計画の書き込みが
    // ENAMETOOLONG で失敗する。
    //
    // 「短く」は制限にならない（最初の修正はそう書いていた）: ベース名自体が 255 バイトまで許され、装飾が 34 バイト加わるので、
    // 推奨は具体的な「数」を挙げなければならない。
    const body = skillBody();
    expect(body).toContain('first 24 characters of the basename');
    // R23: the Step 1 bullet restated the template with the FULL basename,
    // contradicting the capture block ~30 lines below — a model executing
    // the bullet as written died with ENAMETOOLONG for any basename over
    // ~226 bytes. Every spelling of the template must carry the truncation.
    // 日本語: R23: Step 1 の箇条書きはテンプレートを「完全な」ベース名で言い直しており、約 30 行下のキャプチャのブロックと矛盾していた
    // ――箇条書きどおりに実行したモデルは、約 226 バイトを超えるベース名で ENAMETOOLONG で失敗した。テンプレートのすべての表記が
    // 切り詰めを含まなければならない。
    expect(body).not.toContain('file-review-<basename>');
    expect(body).toContain('ENAMETOOLONG');
    expect(body).not.toContain(
      'the reviewed path with its separators replaced',
    );
  });
  // 【補足】ファイルレビューのレポート名に、キャプチャから導いたターゲットのトークンを使うことを固定する。
  it('names file-review reports from the capture-derived target token', () => {
    // Step 8's report name and `qwen review run`'s report pin are one
    // contract; the pre-PR `<filename>` convention agreed with the pin only
    // at the repo root, so every file review of a nested path lost its
    // Report: line — silently, since the verdict itself is unaffected.
    // 日本語: Step 8 のレポート名と `qwen review run` のレポートの固定は 1 つの契約である。PR 前の `<filename>` の慣習は
    // リポジトリのルートでしか固定と一致しなかったので、入れ子のパスのファイルレビューはすべて Report: 行を失っていた――
    // 判定自体には影響しないので、黙って。
    const body = skillBody();
    expect(body).toContain('<YYYY-MM-DD>-<HHMMSS>-<target>.md');
    expect(body).not.toContain('<YYYY-MM-DD>-<HHMMSS>-<filename>.md');
  });
  // 【補足】ファイルレビューは、自分が選んだ計画ファイル名を自分で削除する（掃除の glob には任せない）ことを固定する。
  it('makes the file review remove its own chosen plan name', () => {
    // The plan's `--out` is the ONE name the orchestrator chooses — unique
    // per run, because a file review takes no lease — so Step 9's
    // `qwen-review-<target>-*` sweep can never match it. The paragraph must
    // keep both halves: the duty (the run that wrote it removes it) and the
    // glob that must not exist — the family's `qwen-review-`-free prefix is
    // what makes "never glob its family" true (pinned structurally above).
    // 日本語
    // 計画の `--out` はオーケストレーターが選ぶ「唯一の」名前――ファイルレビューはリースを取らないので実行ごとに一意――なので、
    // Step 9 の `qwen-review-<target>-*` の掃除が一致することは決してない。段落は両方の半分を保たなければならない: 義務
    // （それを書いた実行が削除する）と、存在してはならない glob――ファイル群の接頭辞に `qwen-review-` が無いことが、
    // 「そのファイル群を決して glob しない」を真にしている（上で構造的に固定済み）。
    const body = skillBody();
    expect(body).toContain('Remove the plan `--out` you wrote');
    // R20-4: a file review whose token derives to a RESERVED name shares
    // the sweep namespace with the whole-tree round, and neither is
    // lease-guarded — running cleanup there deletes a live concurrent
    // plan and its records.
    // 日本語: R20-4: 導いたトークンが「予約済み」の名前になるファイルレビューは、ツリー全体のラウンドと掃除の名前空間を共有し、
    // どちらもリースで守られていない――そこで掃除を実行すると、並行して使用中の計画とその記録を削除してしまう。
    expect(body).toContain(
      '**A FILE review whose derived token collides with a RESERVED one — `local`, `pr`, or `pr-<n>` — must NOT run this command at all**',
    );
    // R18-5: the file family sits outside every cleanup sweep, so this
    // instruction is its ONLY remover — and cleanup's #9206 retention (keep
    // the record directory of a run that stopped without converging) must
    // ride with it, or every unconverged file review destroys its own
    // diagnosis evidence on the way out.
    // 日本語: R18-5: ファイル群はあらゆる掃除の範囲の外にあるので、この指示が「唯一の」削除手段――そして掃除の #9206 の保持
    // （収束せずに止まった実行の記録ディレクトリは残す）も一緒に適用されなければならない。さもないと、収束しなかったファイル
    // レビューはすべて、終了時に自分の診断の証拠を破壊してしまう。
    expect(body).toContain(
      '**unless the reverse-audit loop stopped without converging**',
    );
    expect(body).toContain(
      '`budget-stop.json` marker inside the `-prompts` directory',
    );
    expect(body).toContain('must never glob its family');
    expect(body).toContain(
      "deleted concurrent file reviews' live plans mid-round",
    );
    // The plan-derived record directory (`<plan minus .json>-prompts`,
    // prompt-record.ts) rode the same free stem out of every cleanup sweep
    // and retention scan, and nothing else removed it — the manual-removal
    // duty must cover it beside the plan JSON.
    // 日本語: 計画から導かれる記録ディレクトリ（`<plan から .json を除いたもの>-prompts`、prompt-record.ts）も同じ自由な語幹のおかげで
    // あらゆる掃除と保持の走査から外れており、他に削除するものは無かった――手動削除の義務は、計画の JSON と並んでそれも対象にしなければならない。
    expect(body).toContain('and the `-prompts` directory beside it');
    expect(body).toContain('nothing else removes it');
    // …and the token-bearing inventory must not claim the reverse-audit
    // transcripts carry the CLI-derived token: they ride the plan's stem
    // via the record directory, which the same block declares free.
    // 日本語: ……そしてトークンを含む一覧は、逆方向監査のトランスクリプトが CLI 由来のトークンを持つと主張してはならない:
    // それらは記録ディレクトリを介して計画の語幹に乗っており、同じブロックがそれを自由と宣言している。
    expect(body).toContain('the roster, coverage,');
    expect(body).not.toContain('coverage, the reverse-audit');
  });
  // 【補足】ファイルレビューのターゲット名をオーケストレーター（モデル）に導出させず、コマンドが `--file` から導くことを固定する。
  it('never asks the orchestrator to derive the file-review target', () => {
    // Two derivations of one name is how `qwen review run` came to poll for
    // an artifact no child ever wrote. The parent canonicalises through
    // `realpathSync`; a hand-applied recipe normalises characters and does
    // not, so a symlink BELOW the repo root made them disagree and a review
    // that had already run — and with --comment, already posted — reported
    // no verdict. The command derives it now, from `--file`.
    // 日本語
    // 1 つの名前を 2 通りに導出したことが、`qwen review run` がどの子プロセスも書かなかった成果物を待ち続けた原因。親は
    // `realpathSync` で正規化するが、手で適用する手順は文字を正規化するだけでそうしないので、リポジトリのルートより「下」の
    // シンボリックリンクで両者が食い違い、すでに実行された――--comment なら投稿まで済んだ――レビューが判定なしと報告した。
    // 今はコマンドが `--file` からそれを導出する。
    const body = skillBody();
    expect(body).not.toContain("put through the CLI's own normalization");
    expect(body).toContain('**Do not pass `--target` for a file review');
    expect(body).toContain('derives it from `--file`');
  });
  // 【補足】ローカルのキャプチャで「項目の無い」形（ツリーがハッシュ中に動いた、パスが抜け落ちた、--no-untracked など）に対する
  // 停止の箇条書きを固定する。
  it('pins the local stop bullet for the field-less capture shapes', () => {
    // The stop bullets are the orchestrator's branch table for the shapes a
    // local capture can produce, and the shapes WITHOUT a field are the ones
    // a revert is most likely to drop. Both — the tree-moved shape and the
    // dropped-out-path shape (a hidden divergence git cannot see) — share one
    // machine-readable signature: `chunks: []`, empty `skippedFiles`, no
    // `nothingToReview`, by construction (neither is decided, so the
    // capture withholds the field); without this bullet the round falls
    // through the unchanged no-diff rule and reports nothing-to-review,
    // which is exactly what the capture's own warning sentences forbid.
    // 日本語
    // 停止の箇条書きは、ローカルのキャプチャが生みうる形に対するオーケストレーターの分岐表であり、項目を「持たない」形こそ
    // 差し戻しで最も落とされやすい。両方――ツリーが動いた形と、パスが抜け落ちた形（git から見えない隠れた乖離）――は、
    // 構造上 1 つの機械可読な特徴を共有する: `chunks: []`、空の `skippedFiles`、`nothingToReview` なし（どちらも判定されないので、
    // キャプチャはその項目を出さない）。この箇条書きが無いと、ラウンドは「変化なし・差分なし」の規則に落ちて nothing-to-review を
    // 報告してしまうが、それはキャプチャ自身の警告文がまさに禁じていること。
    const body = skillBody();
    expect(body).toContain('the tree MOVED while the capture was hashing it');
    expect(body).toContain('re-run `capture-local` once');
    expect(body).toContain(
      'WARNING: 0 chunks, but the working tree changed while the capture was being hashed',
    );
    // The round-12 shape: a cached path still on disk and diverging from
    // HEAD refuses the anchor AND withholds the clean-tree stop, so the
    // same branch table must route it — named apart from the moved tree,
    // with its own warning sentence and its own user guidance.
    // 日本語: ラウンド 12 の形: キャッシュされたパスがまだディスク上にあって HEAD から乖離していると、アンカーを拒否し、クリーンな
    // ツリーの停止も出さないので、同じ分岐表がそれを振り分けなければならない――動いたツリーとは別に名前を挙げ、独自の警告文と
    // 独自のユーザー向け案内を持つ。
    expect(body).toContain(
      'a cached path DROPPED OUT of the capture while still on disk',
    );
    expect(body).toContain(
      'WARNING: 0 chunks, but a cached path dropped out of this capture while still on disk and diverges from HEAD',
    );
    expect(body).toContain('diverges from HEAD invisibly to git');
    // The round-15 shape: `--no-untracked` leaves the clean-tree stop's
    // third clause ("nothing untracked") checked by nobody, so the capture
    // withholds the stop — same signature, its own sentence, and its own
    // guidance: a re-run changes nothing (the flag is the cause), so the
    // branch reports the untracked scope as not reviewed instead.
    // 日本語: ラウンド 15 の形: `--no-untracked` だと、クリーンなツリーの停止の 3 つ目の条項（「未追跡ファイルが無い」）を誰も
    // 確認しないので、キャプチャは停止を出さない――同じ特徴、独自の文、独自の案内: 再実行しても何も変わらない（フラグが原因）ので、
    // この分岐は代わりに未追跡の範囲をレビューしていないと報告する。
    expect(body).toContain(
      'the tracked tree is clean, but untracked files were not enumerated (--no-untracked)',
    );
    expect(body).toContain('for the `--no-untracked` shape do NOT re-run');
    // The round-16 shape: the SAME flag withholds the two incremental stops
    // — their comparisons cover tracked content only, and the gate admits no
    // narrower round than the cache, so a brand-new file is invisible to
    // both. Same signature, its own sentence, and the same no-re-run branch
    // the clean-tree shape rides.
    // 日本語: ラウンド 16 の形: 「同じ」フラグが 2 つの差分レビューの停止も出させない――それらの比較は追跡済みの内容しか対象にせず、
    // ゲートはキャッシュより狭いラウンドを認めないので、まったく新しいファイルはどちらからも見えない。同じ特徴、独自の文、
    // そしてクリーンなツリーの形と同じ「再実行しない」分岐。
    expect(body).toContain(
      'The incremental scope kept nothing to review, but untracked files were not enumerated (--no-untracked)',
    );
  });
  // 【補足】Step 0 の判定結果の書き込みを、`| tee` ではなく `--out`（安全チェック付きの書き込み）で行うことを固定する。
  it('has Step 0 WRITE its verdict, not pipe it past the guard', () => {
    // The round's first write into `.qwen/tmp` is Step 0's. Through `tee` it
    // was a shell redirection no command could guard, so a workspace that
    // committed `.qwen/tmp` as a symlink took that write before anything
    // checked; `--out` routes it through `ensureReviewTmpDir`. A drift back
    // to `tee` re-opens it with every suite still green.
    // 日本語: ラウンドで最初に `.qwen/tmp` へ書き込むのは Step 0。`tee` を通すと、どのコマンドもガードできないシェルの
    // リダイレクトになるので、`.qwen/tmp` をシンボリックリンクとしてコミットしたワークスペースでは、何かが確認する前に
    // その書き込みが乗っ取られた。`--out` は `ensureReviewTmpDir` を通す。`tee` へずれ戻ると、テスト群は全部緑のまま問題が再発する。
    const body = skillBody();
    expect(body).toContain(
      'review parse-args --stdin --out .qwen/tmp/qwen-review-parse-args.json',
    );
    expect(body).not.toContain('| tee .qwen/tmp/qwen-review-parse-args.json');
  });

  // 【補足】キャッシュ候補を昇格させる前に、それがこのラウンド自身のもの（stateId が一致）であることを確認する手順を固定する。
  it('checks the candidate is this round\u2019s own before promoting', () => {
    // R17-4: the candidate path is stable per target and local/file reviews
    // take no lease, so a concurrent same-target run overwrites the file
    // mid-round — indistinguishable by path. The capture publishes the
    // written candidate's stateId beside the path, and Step 8 must compare
    // before promoting; a mismatch is a withheld candidate, said out loud.
    // 日本語: R17-4: 候補のパスはターゲットごとに固定で、ローカル/ファイルのレビューはリースを取らないので、同じターゲットの並行
    // 実行がラウンド途中でファイルを上書きする――パスでは区別できない。キャプチャは書いた候補の stateId をパスと並べて公開し、
    // Step 8 は昇格の前に比較しなければならない。不一致は保留された候補として扱い、そう明言する。
    const body = skillBody();
    expect(body).toContain('`cacheCandidateStateId`');
    expect(body).toContain(
      "The command's refusal (or an absent `cacheCandidateStateId` field on a plan that published a path) is treated exactly like a withheld candidate",
    );
    // R24-2: the check is the COMMAND's, bound to the bytes it promotes — a
    // check the orchestrator made against the same stable path minutes
    // earlier did not bind the read that followed it.
    // 日本語: R24-2: 確認はコマンドが行い、昇格するバイト列に結び付いている――オーケストレーターが数分前に同じ固定パスに対して
    // 行った確認は、その後の読み取りを縛らなかった。
    expect(body).toContain("--state-id <the plan's cacheCandidateStateId>");
    // R25-1: the ledger name is per-round for the same concurrency reason —
    // and by the report's clock, not the tree's hash, which two concurrent
    // rounds over an unchanged tree compute alike.
    // 日本語: R25-1: 台帳の名前も同じ並行性の理由でラウンドごと――しかもツリーのハッシュではなくレポートの時刻による。
    // 変化のないツリーに対する 2 つの並行ラウンドは同じハッシュを計算してしまうため。
    expect(body).toContain(
      '`.qwen/tmp/qwen-review-<target>-ledger-<timestamp>.json`',
    );
    expect(body).toContain("Not the tree's `stateId`");
  });

  // 【補足】PR の 2 つの停止（最新済み・空の差分）がどちらも、`qwen review run` が読む停止サイドファイル（stop.json）を書くことを固定する。
  it('has both PR stops write the sidecar the run reader expects', () => {
    // R23: `stopNameFor` predicts `qwen-review-pr-<n>-stop.json` but nothing
    // in the PR flow ever wrote one — capture-local runs only for
    // local/file targets — so every decided PR stop (up-to-date, empty
    // diff) exited 1 "Review did not complete" over a round that WAS
    // decided: the exact failure shape the sidecar mechanism closed for
    // local rounds, left open behind a reader that suggested coverage.
    // 日本語: R23: `stopNameFor` は `qwen-review-pr-<n>-stop.json` を予期するが、PR の流れでそれを書くものは何も無かった――
    // capture-local はローカル/ファイルのターゲットでしか走らない――ので、判定済みの PR の停止（最新済み、空の差分）はすべて、
    // 判定済み「だった」ラウンドなのに「Review did not complete」で終了コード 1 になった: サイドファイルの仕組みがローカルの
    // ラウンドで塞いだのとまったく同じ失敗の形が、網羅を示唆する読み取り側の陰で開いたままになっていた。
    const body = skillBody();
    expect(body).toContain('**Before the cleanup, write the stop sidecar**');
    expect(body).toContain('.qwen/tmp/qwen-review-pr-<n>-stop.json');
    expect(body).toContain(
      'write the stop sidecar exactly as the up-to-date stop below does',
    );
  });

  // 【補足】ローカルのキャッシュ書き込みを、PR マーカーの `sha` を保留する条件と同じ条件にひも付けることを固定する。
  it('keys the local cache write to the marker\u2019s withholding conditions', () => {
    // R8-2: the local fail-closed LIST was "completed" three times and a
    // fourth shape walked through it each time — the last one an Uncoverable
    // chunk and a whiffed lens, which withheld the PR marker's `sha` but
    // never this write, so a local round promoted the candidate over scope
    // nobody reviewed and the next round's scoping sliced it out of scope.
    // The rule now KEYS the write to the marker paragraph's withholding
    // conditions instead of re-enumerating them, so one definition serves
    // both writes and the two cannot drift.
    // 日本語
    // R8-2: ローカルの fail-closed の「一覧」は 3 回「完成」し、そのたびに 4 つ目の形がすり抜けた――最後のものは
    // Uncoverable なチャンクと空振りした観点（lens）で、PR マーカーの `sha` は保留したのにこの書き込みは止めなかったので、
    // ローカルのラウンドが誰もレビューしていない範囲の上で候補を昇格させ、次のラウンドのスコープ決定がそれを範囲外として
    // 切り落とした。規則は今や、条件を列挙し直すのではなく、マーカーの段落の保留条件に書き込みを「ひも付け」ているので、
    // 1 つの定義が両方の書き込みに使われ、両者がずれることはない。
    const body = skillBody();
    // Located by THIS branch's opening for the same paragraph: the write
    // became one command (`cache-commit`) for both flows, so the sentence the
    // rule lives under changed while the rule did not.
    // 日本語: 同じ段落について「この」分岐の書き出しで位置を特定する: 書き込みは両方の流れで 1 つのコマンド（`cache-commit`）に
    // なったので、規則の置かれる文は変わったが、規則自体は変わっていない。
    const start = body.indexOf(
      '**The write is one command, for PR and local alike',
    );
    const end = body.indexOf(
      '**The cache advances exactly when the marker anchored',
    );
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const section = body.slice(start, end);
    // The mechanical rule — a reference to the marker's withholding set,
    // not a second list.
    // 日本語: 機械的な規則――2 つ目の一覧ではなく、マーカーの保留条件の集合への参照。
    expect(section).toContain(
      "skip this write under any condition that would withhold the PR marker's `sha`",
    );
    // Applied as CONDITIONS, not a marker check — a local round posts
    // nothing, and a literal marker check would skip every write.
    // 日本語: マーカーの確認としてではなく「条件」として適用する――ローカルのラウンドは何も投稿しないので、文字どおりの
    // マーカー確認だとすべての書き込みを飛ばしてしまう。
    expect(section).toContain('no marker to read');
    // The two shapes the enumeration missed, named in the examples. （列挙が取りこぼした 2 つの形を、例の中で名指しする。）
    expect(section).toContain('Uncoverable chunk');
    expect(section).toContain('whiffed lens');
    // The anti-drift clause that makes the examples non-authoritative. （例を権威あるもの（＝ゲートそのもの）にしない、ずれ防止の条項。）
    expect(section).toContain(
      'The examples are the set as written, not the gate',
    );
  });
});

// 【補足】#9908: 判定済みの停止でも合成した判定（composed verdict）を作るようにした変更に関するテスト群。
describe('bundled review skill — the decided-stop composed verdict (#9908)', () => {
  it('routes every ledger-bearing stop through compose-review', () => {
    // A decided stop used to complete with event: null, so `--fail-on
    // request-changes` passed over standing blockers — the R8-1/R13-3
    // residual. Each stop now composes a real verdict when open Criticals
    // exist, and the dispositions channel is machine-checked by the CLI.
    // 日本語: 判定済みの停止は以前 event: null で完了していたので、`--fail-on request-changes` が未解決のブロッカーを素通りした
    // ――R8-1/R13-3 の残り。今は各停止が、未解決の Critical があれば実際の判定を合成し、処理（dispositions）の経路は CLI が機械的に確認する。
    const body = skillBody();
    // The two incremental stops DEDUCE dispositions (byte-identical state /
    // the supersededPaths split); clean-tree JUDGES them (no anchor).
    // 日本語: 2 つの差分レビューの停止は処理を「推論」する（バイト単位で同一の状態 / supersededPaths による分割）。
    // クリーンなツリーの停止はそれを「判断」する（アンカーが無いため）。
    expect(body).toContain(
      '**When open Criticals exist, compose the stop verdict before stopping**',
    );
    expect(body).toContain('stopReRule: { dispositions: [...] }');
    expect(body).toContain(
      'compose the stop verdict before stopping, exactly as that bullet prescribes',
    );
    expect(body).toContain(
      '`superseded` for a Critical whose cited file is in `supersededPaths`',
    );
    expect(body).toContain(
      'the dispositions are judged, not deduced: no anchor certifies what moved',
    );
    // Criticals only — Suggestions never enter dispositions, and a
    // cleared stop comments rather than approves.
    // 日本語: Critical のみ――Suggestion は処理に入らず、解消された停止は承認（Approve）ではなくコメントする。
    expect(body).toContain(
      'Criticals only — Suggestions never enter dispositions',
    );
    expect(body).toContain('composes a Comment, never an Approve');
  });

  // 【補足】「変化なし」の箇条書きの「未解決なし」分岐を、兄弟の箇条書きと同じく「未解決の Critical があるか」で判定することを固定する。
  it('keys the unchanged bullet’s nothing-open branch on open CRITICALS, like its siblings', () => {
    // "No open findings" left a Suggestions-only ledger in NEITHER branch:
    // the model stopped without composing, run.ts read a decided stop with
    // no composed artifact, and the round exited 1 ("Review did not
    // complete") on every unchanged re-run — a standing wedge with nothing
    // open to fix. The scope-emptied and clean-tree bullets already key
    // this branch on "no open Criticals".
    // 日本語: 「未解決の指摘が無い」という条件だと、Suggestion だけの台帳がどちらの分岐にも入らなかった: モデルは合成せずに停止し、
    // run.ts は合成された成果物の無い判定済みの停止を読み、変化のない再実行のたびにラウンドが終了コード 1（「Review did not complete」）
    // になった――直すべき未解決が何も無いのに、ずっと詰まったまま。scope-emptied とクリーンなツリーの箇条書きは、すでにこの分岐を
    // 「未解決の Critical が無い」で判定している。
    const body = skillBody();
    expect(body).toContain(
      'When the cached ledger holds no open Criticals — open Suggestions alone block nothing',
    );
    expect(body).not.toContain('When the cached ledger has no open findings');
  });
});

// 【補足】Issue #10108: レビュー用 worktree の事前ビルド（prebuild）に関する記述のテスト群。
describe('the worktree prebuild (issue #10108)', () => {
  // The fetch report's `dependencies` field and the workflow switch that
  // produces it are named in two places the reader acts on: the Step 1 field
  // list, and the "do not install here" rule, which must keep standing on a
  // prebuilt tree (a hand-run `npm ci` there reinstalls what is already
  // installed). The env literal mirrors `PREBUILD_ENV` in
  // packages/cli/src/commands/review/lib/prebuild.ts.
  // 日本語
  // fetch レポートの `dependencies` 項目と、それを生むワークフローのスイッチは、読み手が行動の根拠にする 2 か所で名前が挙がる:
  // Step 1 の項目一覧と、「ここでインストールするな」の規則。後者は事前ビルド済みのツリーでも成り立ち続けなければならない
  // （そこで手で `npm ci` を実行すると、すでにインストール済みのものを再インストールする）。環境変数のリテラルは
  // packages/cli/src/commands/review/lib/prebuild.ts の `PREBUILD_ENV` と一致させている。
  it('names the report field and the switch, and keeps the no-hand-install rule', () => {
    const body = coreBody();
    expect(body).toContain(
      '`dependencies` (present only when the fetch ran the **prebuild**',
    );
    expect(body).toContain('QWEN_REVIEW_PREBUILD=1');
    expect(body).toContain(
      "never install by hand, and on a prebuilt tree `build-test`'s own install gate makes Agent 7's install a no-op",
    );
    // The no-op claim is scoped to the install half: Agent 7's build
    // recompiles the closure (the per-package build script pre-cleans
    // `dist`), so the field text must not promise a build no-op.
    // 日本語: 「何もしない（no-op）」の主張はインストールの半分に限る: Agent 7 のビルドは依存の閉包を再コンパイルする（パッケージごとの
    // ビルドスクリプトは `dist` を事前に消す）ので、項目の文はビルドが no-op だと約束してはならない。
    expect(body).toContain(
      "Agent 7's install is a no-op on such a tree (its build recompiles",
    );
    expect(body).not.toContain('install and build are no-ops');
  });

  it('qualifies the probe-overlap invitation with the dist pre-clean window', () => {
    // The field invites probes to run before Agent 7 finishes, but Agent
    // 7's build pre-cleans each package's `dist` before recompiling, so
    // the invitation must name the window in which a probe importing a
    // rebuilding sibling resolves against a missing tree — a probe
    // overlapping Agent 7's build keeps to workspaces outside the closure.
    // 日本語: この項目は、Agent 7 の完了前に試験（probe）を走らせるよう促すが、Agent 7 のビルドは再コンパイル前に各パッケージの
    // `dist` を事前に消すので、促す文は、再ビルド中の兄弟パッケージを import する試験が存在しないツリーに対して解決される時間帯を
    // 明記しなければならない――Agent 7 のビルドと重なる試験は、閉包の外のワークスペースにとどめる。
    const body = coreBody();
    expect(body).toContain(
      'but never against a workspace in that closure while Agent 7',
    );
    expect(body).toContain(
      'resolves against a missing or partial `dist` in that window',
    );
  });
});
