/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The cross-round findings ledger, carried IN the posted review body.
//
// The round ledger began as a local cache file, and its first live use exposed
// the flaw: the cache lives in one clone's `.qwen/review-cache/`, so a re-review
// from CI, another machine, or a fresh checkout opens with amnesia — while the
// one artifact every environment can see, the posted review itself, carried
// nothing machine-readable. This module moves the authoritative copy into the
// review body as an HTML comment: invisible on the PR page, durable as the
// comment itself, and readable by the next round's `pr-context` wherever it
// runs. The local cache remains a fallback for runs that never posted.
//
// The marker is DATA the next round rules on, not authority it obeys: every
// ledger entry is re-asserted against the code by the Step 6 previous-round
// ruling, so a tampered marker costs the review a few wasted rulings, never a
// wrong verdict. Parsing is correspondingly fail-quiet: a body whose marker is
// malformed simply contributes no ledger.
//
// 日本語
// ラウンドをまたぐ指摘の台帳（findings ledger）。投稿されたレビュー本文の*中に*入れて運ぶ。
//
// ラウンドの台帳は当初ローカルのキャッシュファイルとして始まり、最初の実運用で欠陥が露呈した: キャッシュは
// 1 つのクローンの `.qwen/review-cache/` にあるので、CI や別のマシン、新しいチェックアウトからの再レビューは
// 記憶喪失の状態で始まる — 一方、あらゆる環境が見られる唯一の成果物である投稿済みレビュー自体は、機械可読なものを
// 何も運んでいなかった。このモジュールは正本をレビュー本文の HTML コメントへ移す: PR のページでは見えず、
// コメント自体と同じだけ永続し、次のラウンドの `pr-context` がどこで動いても読める。ローカルキャッシュは、
// 一度も投稿しなかった実行のためのフォールバックとして残る。
//
// マーカーは次のラウンドが判定に使う*データ*であって、従うべき権威ではない: 台帳の各エントリは Step 6 の
// 前ラウンド判定でコードに照らして再確認されるので、改ざんされたマーカーのコストは数回の無駄な判定で済み、
// 誤った結論には決してならない。それに応じて解析は失敗しても静かに扱う: マーカーが壊れた本文は単に台帳を提供しない。
//
// 【補足】このファイルの役割: 台帳（Ledger 型）の定義と、本文の HTML コメント `<!-- qwen-review-ledger … -->` への
// 直列化（serializeLedger）・本文からの解析（parseLedger）・除去（stripLedgerMarker）を担う。
// - 主な利用者: ../compose-review.ts（台帳の構築と本文への埋め込み）、../pr-context.ts（前回の台帳の復元）、
//   ./convergence.ts（収束診断）、presubmit 側の ID 読み取り。
// - 本文は GitHub の誰でも書ける面であり、台帳は「信頼できないデータ」として上限・形式を厳しく検証する。
// - マーカーを小さく保つため（本文上限 65,536 文字に対し、マーカー全体は LEDGER_MAX_BYTES = 8 KiB まで）、一部のフィールド名
//   （k/d/b、閉じた指摘の r/f など）は 1 文字に短縮され、上限超過時は段階的に情報を落とす（shed）。

import { readClaimHead } from './inline-counts.js';

// 【補足】LedgerFinding: 次ラウンドへ持ち越す 1 件の指摘。`?:` 付きのフィールドは省略可能（存在しないことがある）。
/** One finding the review stands behind, carried to the next round. （レビューが責任を持つ 1 件の指摘。次のラウンドへ運ばれる。） */
export interface LedgerFinding {
  /**
   * The finding's id. A **new** finding gets `R<round>-<n>`; a finding carried
   * forward from an earlier round keeps the id it already has — Step 6 re-reports
   * a still-standing entry under its original id, and `buildLedger` reads that id
   * back off the comment body, so `R1-2` names the same claim in every round.
   * Renumbering it by position would hand the next round a work list keyed by
   * ids the report it accompanies never used.
   *
   * 日本語
   * 指摘の ID。*新しい*指摘には `R<round>-<n>` が付く。前のラウンドから持ち越された指摘は既存の ID を保つ —
   * Step 6 は依然として有効なエントリを元の ID で再報告し、`buildLedger` はその ID をコメント本文から読み戻すので、
   * `R1-2` はどのラウンドでも同じ主張を指す。位置で採番し直すと、次のラウンドには、添付されたレポートが一度も
   * 使っていない ID をキーにした作業リストを渡すことになる。
   */
  id: string;
  /** `C` (Critical) or `S` (Suggestion). Compact on purpose — body bytes. （`C`（重大）か `S`（提案）。本文のバイト数のため、意図的に短くしている。） */
  sev: 'C' | 'S';
  file: string;
  /**
   * Set only when `file` is a LITERAL path that happens to equal one of the
   * stand-in names below — `(body)`, `(unknown)`. Git permits both as
   * filenames, so the sentinels alone cannot separate "no path to give" from
   * "a file with that name", and a reader keying on the value excluded a
   * real file of that name from clustering, silently.
   *
   * The flag marks the EXCEPTION rather than the rule on purpose. Flagging
   * the stand-ins would have cost bytes on every body Critical, which is
   * routine — and this field rides through all four rungs of the shed
   * cascade, where the serializer's own comment prices ~27 bytes of
   * telemetry at a lost anchor or a lost ruling. Flagging the pathological
   * filename instead costs nothing on any normal round, and it lets a marker
   * written before this field existed read correctly: its sentinels carry no
   * flag, which is exactly what they mean.
   *
   * 日本語
   * `file` が、下にある代替名（`(body)`、`(unknown)`）のどれかとたまたま一致する*文字どおりの*パスである場合にだけ
   * 設定する。Git はどちらもファイル名として許すので、番兵（sentinel）の値だけでは「示すパスが無い」と「その名前の
   * ファイル」を区別できず、値で判定する読み手は、その名前の本物のファイルを黙ってクラスタリングから除外していた。
   *
   * このフラグはあえて原則ではなく*例外*に付ける。代替名の側にフラグを付けると、日常的な本文の重大指摘すべてで
   * バイトを消費する — しかもこのフィールドは段階的削減（shed cascade）の 4 段すべてを通るが、直列化処理自身の
   * コメントは約 27 バイトのテレメトリを失われたアンカーや判定 1 つに相当すると見積もっている。病的なファイル名の側に
   * 付ければ普通のラウンドでは何のコストもかからず、このフィールドが存在する前に書かれたマーカーも正しく読める:
   * その番兵にはフラグが無く、それがまさに番兵の意味だから。
   * 【補足】型 `1` はリテラル型で、値は 1 しか取れない（真偽の代わりに 1 バイトで済ませる）。
   */
  k?: 1;
  /**
   * A Critical's two decision axes (#10291), read off the posted claim
   * line's `[certifies-falsely]`/`[fails-closed]` and
   * `[regression]`/`[new-surface]` tags: `d` is the direction (`c` / `f`),
   * `b` the baseline (`r` / `n`) — one letter each on the body-bytes
   * discipline, spelled out by `LEDGER_DIRECTIONS` / `LEDGER_BASELINES`.
   * Absent when the claim carried no tag, which is also how a marker
   * written before the fields existed reads. They decide nothing in this
   * module: the next round's Step 6 routing reads them off the side file,
   * and the autofix tooling keys on them (#9907). A value this version does
   * not know is normalised to absent like `k`, never used to reject the
   * entry.
   *
   * 日本語
   * 重大指摘の 2 つの判断軸（#10291）。投稿された主張行の `[certifies-falsely]`/`[fails-closed]` と
   * `[regression]`/`[new-surface]` タグから読む: `d` は方向（`c` / `f`）、`b` はベースライン（`r` / `n`）—
   * 本文バイト数の規律に従いそれぞれ 1 文字で、`LEDGER_DIRECTIONS` / `LEDGER_BASELINES` が正式名を与える。
   * 主張にタグが無ければ存在せず、このフィールドができる前に書かれたマーカーもそう読める。このモジュールでは
   * 何も決めない: 次のラウンドの Step 6 の振り分けが補助ファイルから読み、自動修正ツールがこれをキーにする（#9907）。
   * このバージョンが知らない値は `k` と同様に「存在しない」へ正規化し、エントリを拒否する理由には決して使わない。
   */
  d?: 'c' | 'f';
  b?: 'r' | 'n';
  line?: number;
  /** One line, capped — enough for the next round to re-locate the claim. （1 行・上限付き — 次のラウンドが主張の場所を再特定するのに十分な量。） */
  title: string;
}

/** The marker's one-letter direction spellings, and what each means. （マーカー上の方向（direction）の 1 文字表記と、それぞれの意味。） */
export const LEDGER_DIRECTIONS = {
  c: 'certifies-falsely',
  f: 'fails-closed',
} as const;
// 【補足】`as const` を付けるとプロパティが readonly かつリテラル型（'certifies-falsely' など）として推論される。
// これにより `LEDGER_DIRECTIONS[f.d]` の型が string ではなく具体的な文字列リテラルのユニオンになる。
/** The marker's one-letter baseline spellings, and what each means. （マーカー上のベースライン（baseline）の 1 文字表記と、それぞれの意味。） */
export const LEDGER_BASELINES = {
  r: 'regression',
  n: 'new-surface',
} as const;

/**
 * The axes a finding carries, spelled out — `fails-closed, new-surface` —
 * or `''` when it carries neither. One renderer for the side-file table and
 * the terminal, so the two cannot spell a classification differently.
 *
 * 日本語
 * 指摘が持つ判断軸を正式名で並べたもの（`fails-closed, new-surface`）。どちらも持たなければ `''`。
 * 補助ファイルの表と端末出力で共通の描画処理を使い、両者が分類を異なる綴りで書けないようにする。
 * 【補足】`Pick<T, 'd' | 'b'>` は T から指定したプロパティだけを取り出した型を作るユーティリティ型。
 */
export function axesOf(f: Pick<LedgerFinding, 'd' | 'b'>): string {
  return [
    f.d === undefined ? undefined : LEDGER_DIRECTIONS[f.d],
    f.b === undefined ? undefined : LEDGER_BASELINES[f.b],
  ]
    .filter((a) => a !== undefined)
    .join(', ');
}

/**
 * One Critical that LEFT the work list at round `r`: open in round `r-1`'s
 * marker, absent from round `r`'s. Compact field names (`r`/`f`) on the same
 * body-bytes discipline as the findings.
 *
 * 日本語
 * ラウンド `r` で作業リストから*外れた*重大指摘 1 件: ラウンド `r-1` のマーカーでは未解決で、ラウンド `r` のマーカーには
 * 無いもの。指摘と同じ本文バイト数の規律で、フィールド名を短く（`r`/`f`）している。
 */
export interface LedgerClosure {
  /** The round whose marker the finding is absent from. （その指摘がマーカーに含まれなくなったラウンド。） */
  r: number;
  /** The closed finding's id — its ORIGINAL round's id, e.g. `R9-1`. （閉じた指摘の ID — *元の*ラウンドの ID（例 `R9-1`）。） */
  id: string;
  /** The closed finding's file. （閉じた指摘のファイル。） */
  f: string;
}

// 【補足】Ledger: 本文の HTML コメントに JSON として埋め込まれる台帳全体。v（形式バージョン）・round・findings が必須で、
// 他はすべて省略可能。「存在しない」ことに意味を持たせる（古いマーカーとの互換、失敗側に倒すための情報の留保）設計。
export interface Ledger {
  v: 1;
  round: number;
  findings: LedgerFinding[];
  /**
   * The Criticals that LEFT the work list at THIS marker's round — open in
   * the previous round's marker, absent from this one. The divergence
   * sentinel (#9905) reads them: `fixed` and `superseded` both read as
   * closure, a positional diff cannot tell them apart, and the advisory
   * note does not need it to.
   *
   * This round's own minted set only — NO carry-forward: the sentinel's
   * K=2 check reads closures at round N (minted while composing) and N-1
   * (read back off this field), so older entries are dead bytes. Absent on
   * every ledger written before the field existed, which reads as "no
   * closures recorded" and silences the sentinel — the honest posture on
   * thin history.
   *
   * 日本語
   * *この*マーカーのラウンドで作業リストから外れた重大指摘 — 前ラウンドのマーカーでは未解決で、このマーカーには
   * 無いもの。発散の番兵（divergence sentinel、#9905）がこれを読む: `fixed` も `superseded` も「閉じた」と読まれ、
   * 位置による差分では両者を区別できず、助言の注記にはその区別は不要。
   *
   * このラウンド自身が作った集合だけ — 持ち越しは*しない*: 番兵の K=2 チェックはラウンド N（合成中に作る）と
   * N-1（このフィールドから読み戻す）の閉じた指摘を読むので、それより古いエントリは無駄なバイトになる。このフィールドが
   * 存在する前に書かれた台帳には無く、それは「閉じた指摘の記録なし」と読まれて番兵を黙らせる — 履歴が乏しいときの正直な姿勢。
   */
  closed?: LedgerClosure[];
  /**
   * How many findings the size cap dropped, when it dropped any. Absent means
   * the list is complete — which is the claim the next round acts on, so the
   * incomplete case has to say so rather than look identical to it.
   *
   * 日本語
   * サイズ上限によって落とした指摘の数（落とした場合のみ）。存在しなければリストは完全 — 次のラウンドはその主張に
   * 基づいて行動するので、不完全な場合はそれと同じに見えるのではなく、そうと明示しなければならない。
   */
  dropped?: number;
  /**
   * The head commit this round reviewed — the anchor the next round scopes its
   * incremental diff from. This is the marker's second job, and the one the
   * local cache could never do for CI: a fresh environment recovers the
   * previous findings from the posted body but had nowhere to recover "last
   * reviewed at", so its incremental range always degraded to the full diff.
   * Absent on a fail-closed round ON PURPOSE — a run that could not show it
   * READ the whole diff must not hand the next round an anchor that scopes
   * past the part it missed. "Fail-closed" here is the net `ledgerMarkerFor`
   * computes (any undecided blocker, unproven coverage, or any cap in the
   * verdict the module derived other than `unreviewed-dimension` — a
   * dimension nobody could run says nothing about which lines were read), and
   * Step 8's cache-skip rule names the same net for `lastCommitSha` — the two
   * anchors must not disagree about what a clean round is. The findings
   * still ride; only the anchor is withheld.
   *
   * Withheld is not lost when the graft's guards allow the recovery: a
   * fail-closed round's marker carries no `sha`, but recovery (`pr-context`)
   * grafts the anchor forward from the most recent EARLIER own marker that
   * carries one — the withhold is about the fail-closed round's own range,
   * while an earlier round's "clean up to sha" stays true, and scoping the
   * next round `sha..HEAD` re-covers the gap. The graft fires only when the
   * winning work list is complete, the source is a STRICTLY earlier own
   * round, and the walk has a known identity; refused, the withhold stands
   * and later rounds stay full-range until a round re-establishes the chain
   * (issue #9902).
   *
   * It also never crosses accounts: `pr-context` strips it from a marker
   * another account posted, so a foreign body can never decide which lines
   * this pipeline stops looking at.
   *
   * 日本語
   * このラウンドがレビューした head コミット — 次のラウンドが増分差分の範囲を決めるアンカー。これがマーカーの
   * 2 つ目の役割で、ローカルキャッシュが CI のために決してできなかったこと: 新しい環境は投稿済み本文から前回の指摘を
   * 復元できても、「最後にレビューした地点」を復元する場所が無く、増分範囲は常に差分全体に劣化していた。
   * 失敗側に倒したラウンドでは*意図的に*存在しない — 差分全体を*読んだ*ことを示せなかった実行は、見落とした部分を
   * 越えて範囲を決めるアンカーを次のラウンドに渡してはならない。ここでの「失敗側に倒した」とは `ledgerMarkerFor` が
   * 計算する網（未決のブロッカー、証明されていない網羅性、またはモジュールが導いた結論に `unreviewed-dimension` 以外の
   * 上限がある場合 — 誰も実行できなかった次元は、どの行が読まれたかについて何も語らない）であり、Step 8 のキャッシュ
   * スキップ規則も `lastCommitSha` について同じ網を指定している — 2 つのアンカーがクリーンなラウンドの定義で
   * 食い違ってはならない。指摘は引き続き運ばれ、留保されるのはアンカーだけ。
   *
   * 継ぎ足し（graft）の防御が復元を許せば、留保は喪失ではない: 失敗側に倒したラウンドのマーカーは `sha` を持たないが、
   * 復元処理（`pr-context`）はアンカーを持つ直近の*より前の*自分のマーカーからアンカーを継ぎ足す — 留保は失敗側に
   * 倒したラウンド自身の範囲についてのものであり、より前のラウンドの「sha までクリーン」は依然として正しく、次の
   * ラウンドの範囲を `sha..HEAD` にすれば隙間を覆い直せる。継ぎ足しが行われるのは、勝った作業リストが完全で、
   * 元が*厳密に*より前の自分のラウンドで、たどりの識別が既知の場合だけ。拒否されれば留保はそのままで、あるラウンドが
   * 連鎖を再確立するまで後続のラウンドは全範囲のまま（issue #9902）。
   *
   * また別アカウントをまたぐこともない: `pr-context` は別アカウントが投稿したマーカーからこれを取り除くので、
   * 外部の本文が、このパイプラインがどの行を見るのをやめるかを決めることは決してできない。
   */
  sha?: string;
  /**
   * The model that certified `sha` — incremental scoping is a SAME-MODEL
   * contract. "Clean up to the anchor" is one model's verdict: the local
   * cache has always paired its anchor with `lastModelId` and Step 1 refuses
   * the same-SHA shortcut across models, but the marker carried its anchor
   * bare, so a round that recovered it from the posted body would scope
   * `sha..HEAD` past code the CURRENT model never reviewed — permanently,
   * since each clean round re-anchors past the last. Rides and falls WITH
   * the anchor: the serializer withholds it whenever it withholds `sha`
   * (fail-closed or truncated rounds) — and withholds the PAIR when the
   * model itself does not fit the cap, since a truncated id is a prefix and
   * a prefix can equal another model's full id — and the parser drops it
   * when the sha beside it did not survive (or it exceeds the cap) — a
   * model naming no range qualifies nothing.
   *
   * 日本語
   * `sha` を保証したモデル — 増分の範囲決定は*同一モデル*の契約。「アンカーまでクリーン」は 1 つのモデルの結論:
   * ローカルキャッシュは常にアンカーと `lastModelId` を組にしていて、Step 1 はモデルをまたいだ同一 SHA の近道を
   * 拒否するが、マーカーはアンカーを単独で運んでいたので、投稿済み本文からそれを復元したラウンドは、*現在の*モデルが
   * 一度もレビューしていないコードを越えて `sha..HEAD` の範囲を決めてしまう — しかも各クリーンなラウンドが直前を越えて
   * アンカーを打ち直すので恒久的に。アンカーと*一緒に*運ばれ、一緒に落ちる: 直列化処理は `sha` を留保するとき
   * （失敗側に倒したラウンドや切り詰めたラウンド）は常にこれも留保し — モデル ID 自体が上限に収まらないときは*組*ごと
   * 留保する。切り詰めた ID は接頭辞であり、接頭辞は別モデルの完全な ID と一致し得るから — 解析処理は、横の sha が
   * 生き残らなかった（または上限を超えた）ときにこれを落とす — 範囲を示さないモデル名は何も修飾しない。
   */
  model?: string;
  /**
   * Source-diff line count as of the FIRST round that recorded one, carried
   * forward unchanged. A baseline, never re-measured: growth is only legible
   * cumulatively. A change that arrives at 228 source lines and leaves at 920
   * grew 4x, yet only ~1.3x per round across six rounds — a per-round delta
   * would never notice, which is why this is a baseline and not "last round's
   * size".
   *
   * Its only consumer is one advisory paragraph telling a human that the shape
   * of the change, rather than the current patch, may be the open question.
   * Like every other marker field this is untrusted body data, but unlike a
   * finding there is no code to re-assert a bare number against: a forged small
   * value fires the paragraph, a forged large one silences it. That is the
   * entire blast radius — it never reaches a verdict, a cap, or an event.
   *
   * Unlike `sha`, this survives truncation. A partial finding list must not
   * certify a commit range, but it says nothing about how big the diff is, and
   * the measurement is true either way.
   *
   * 日本語
   * ソース差分の行数。最初にそれを記録したラウンドの時点の値で、変更せずに持ち越す。ベースラインであって
   * 測り直さない: 増大は累積でしか読み取れない。228 行のソースで始まり 920 行で終わる変更は 4 倍に増えたが、6 ラウンドに
   * わたってラウンドごとでは約 1.3 倍 — ラウンドごとの増分では決して気付かないので、これは「前ラウンドのサイズ」では
   * なくベースラインになっている。
   *
   * 唯一の利用者は、現在のパッチよりも変更の形そのものが未解決の問題かもしれないと人に伝える助言の段落 1 つ。
   * 他のマーカーのフィールドと同じく信頼できない本文データだが、指摘と違って素の数値を照らし合わせるコードが無い:
   * 偽造された小さな値は段落を出し、大きな値は黙らせる。影響範囲はそれだけ — 結論にも上限にもイベントにも届かない。
   *
   * `sha` と違い、これは切り詰めを生き延びる。部分的な指摘リストはコミット範囲を保証してはならないが、差分の大きさに
   * ついては何も語らず、測定値はどちらにしても正しい。
   */
  src0?: number;
  /**
   * How many inline comments this round posted — convergence telemetry, and
   * the ONLY field here that decides nothing.
   *
   * Every other field gates something (`findings` is the next round's work
   * list, `sha`/`model` scope its diff, `dropped` withholds that scoping),
   * which is why they all fail closed. These two are read by no gate: they
   * exist so a later round — or a caller applying its own policy — can see
   * whether the loop's posting volume is shrinking, without asking the
   * model or counting a comment list that cannot distinguish this account's
   * rounds from anyone else's. A tampered or absent value costs a trend
   * line and nothing else, so they fail OPEN (absent) rather than
   * withholding anything.
   *
   * Kept across a truncated list on purpose, unlike the anchor pair: a
   * `dropped` work list says the next round cannot scope from here, not
   * that this round posted a different number of comments than it did.
   *
   * 日本語
   * このラウンドが投稿したインラインコメントの数 — 収束のテレメトリで、ここで*唯一*何も決めないフィールド。
   *
   * 他のフィールドはすべて何かを制御する（`findings` は次のラウンドの作業リスト、`sha`/`model` はその差分範囲、
   * `dropped` はその範囲決定を留保する）ので、すべて失敗側に倒す。この 2 つはどの関門も読まない: 後のラウンド — あるいは
   * 独自の方針を適用する呼び出し側 — が、モデルに尋ねたり、このアカウントのラウンドを他者のものと区別できない
   * コメント一覧を数えたりせずに、ループの投稿量が減っているかを見られるように存在する。改ざんや欠落のコストは
   * 傾向の線 1 本だけなので、何かを留保するのではなく OPEN 側（存在しない）に倒す。
   *
   * アンカーの組とは違い、リストが切り詰められても意図的に残す: `dropped` の作業リストは「次のラウンドはここから
   * 範囲を決められない」と言っているのであって、「このラウンドが実際と異なる数のコメントを投稿した」とは言っていない。
   */
  posted?: number;
  /**
   * The PREVIOUS round's `posted`, carried forward so one marker holds a
   * two-round window: a round reading this marker knows its predecessor's
   * volume AND the one before that, which is the shortest window in which
   * "still shrinking" is a statement rather than a single step. Same
   * fail-open, decides-nothing contract as `posted`.
   *
   * 日本語
   * *前の*ラウンドの `posted` を持ち越したもの。1 つのマーカーが 2 ラウンド分の窓を持つ: このマーカーを読むラウンドは
   * 直前のラウンドの量*と*その前の量を知ることができ、これが「依然として減少中」を 1 歩ではなく主張として言える最短の窓。
   * `posted` と同じ「OPEN 側に倒し、何も決めない」契約。
   */
  prevPosted?: number;
  /**
   * The posting floor this round RESOLVED to — `c` when the critical floor
   * was in effect, `o` when Suggestions were postable.
   *
   * It qualifies `posted`, and travels and sheds with it. Without it the
   * volume trend measures a POSTURE change as loop divergence: an operator
   * who takes this pipeline's own advice and sets `--severity-floor
   * critical` collapses the volume, and restoring it later produces a jump
   * the trend reads as a loop that will not settle — and then advises
   * re-tightening the floor just deliberately loosened. The bias is
   * one-directional (loosening fires it, tightening only shrinks volume),
   * and one transient `contextUnavailable` round under `auto` produces the
   * same spike with no operator action at all.
   *
   * Same fail-open, decides-nothing contract as the volumes: absent means
   * "not recorded", which leaves the trend evaluated as it was before this
   * field existed.
   *
   * 日本語
   * このラウンドが*解決した*投稿の下限（floor）— 重大指摘の下限が有効なら `c`、提案も投稿可能なら `o`。
   *
   * `posted` を修飾し、それと一緒に運ばれ一緒に落ちる。これが無いと、投稿量の傾向は*姿勢*の変化をループの発散と
   * して測ってしまう: このパイプライン自身の助言に従って `--severity-floor critical` を設定した運用者は投稿量を
   * 激減させ、後でそれを戻すと急増が生じ、傾向はそれを落ち着かないループと読み — そして意図的に緩めたばかりの
   * 下限を締め直すよう助言してしまう。この偏りは一方向（緩めると発火し、締めると量が減るだけ）で、`auto` のもとで
   * 一時的な `contextUnavailable` のラウンドが 1 回あるだけでも、運用者が何もしなくても同じ急増が生じる。
   *
   * 投稿量と同じ「OPEN 側に倒し、何も決めない」契約: 存在しなければ「記録なし」で、傾向はこのフィールドが存在する
   * 前と同じように評価される。
   */
  floor?: 'c' | 'o';
  /**
   * How many of `posted` were findings this round REPORTED FOR THE FIRST
   * TIME — not re-posts of still-standing entries from earlier rounds.
   *
   * The number the convergence trend is actually about. `posted` is the
   * round's whole output, and Step 6 re-posts every unfixed ledger Critical
   * under its original id, so the re-post floor only ever rises: a loop whose
   * NEW findings collapsed from five to one still posts more comments than
   * the round before, and a trend measured on the totals reads that
   * convergence as divergence, permanently. Absent means "not recorded",
   * which leaves the trend unevaluable rather than measured on the wrong
   * number.
   *
   * One accepted seam: the counting RULE changed once — a fix-induced
   * re-report (a carried id fronting a NEW defect) moved from re-post to
   * first-time — and nothing parts an old-rule marker from a new one, on
   * purpose. A loop in flight at the change compares one round counted under
   * each rule for exactly one round; the old rule UNDERCOUNTED (it dropped
   * the marked re-reports), so the mixed comparison can fire the volume
   * advisory spuriously — and, when the undercount reaches 0 because the
   * predecessor's whole new output was re-reports the old rule dropped, the
   * `prev.fresh > 0` restart guard suppresses the comparison, masking the
   * advisory for that one round. Either way the advisory decides
   * nothing, names itself an observation, and heals the round after, when
   * both points are counted under the new rule. A marker version was not
   * paid for that: `parseLedger` refuses any `v` it does not know, so
   * bumping it for a count no gate reads would cost an old reader the WHOLE
   * marker — work list, anchor, streak — the same reason every field added
   * since has degraded by absence instead.
   *
   * Rides and sheds with `posted`, which it qualifies.
   *
   * 日本語
   * `posted` のうち、このラウンドが*初めて報告した*指摘の数 — 前のラウンドから引き続き有効なエントリの再投稿ではないもの。
   *
   * 収束の傾向が実際に関心を持つ数値。`posted` はラウンドの出力全体で、Step 6 は未修正の台帳の重大指摘をすべて元の
   * ID で再投稿するので、再投稿の下限は上がる一方: *新しい*指摘が 5 件から 1 件に激減したループでも、前のラウンドより
   * 多くのコメントを投稿し、合計で測った傾向はその収束を恒久的に発散と読んでしまう。存在しなければ「記録なし」で、
   * 傾向は誤った数値で測られるのではなく評価不能になる。
   *
   * 受け入れた継ぎ目が 1 つ: 数え方の*規則*が一度変わった — 修正が引き起こした再報告（新しい不具合の先頭に付いた
   * 持ち越し ID）が再投稿から初回へ移った — が、古い規則のマーカーと新しい規則のマーカーを区別するものは、意図的に
   * 何も無い。変更時に進行中だったループは、ちょうど 1 ラウンドの間、各規則で数えたラウンドを 1 つずつ比較する。
   * 古い規則は*過少に*数えていた（印の付いた再報告を落としていた）ので、混在した比較は投稿量の助言を誤って発火させ得る
   * — そして、直前のラウンドの新規出力がすべて古い規則で落とされた再報告だったため過少計数が 0 に達すると、
   * `prev.fresh > 0` の再開防止が比較を抑止し、その 1 ラウンドの助言を隠す。いずれにせよ助言は何も決めず、自らを
   * 観察と名乗り、両方の点が新しい規則で数えられる次のラウンドで回復する。そのためにマーカーのバージョンは上げなかった:
   * `parseLedger` は知らない `v` をすべて拒否するので、どの関門も読まない数のために上げると、古い読み手はマーカー
   * *全体* — 作業リスト、アンカー、連続記録 — を失う。以後追加されたすべてのフィールドが、代わりに「存在しない」へ
   * 劣化するようにしているのと同じ理由。
   *
   * 修飾対象の `posted` と一緒に運ばれ一緒に落ちる。
   */
  fresh?: number;
  /**
   * How many rounds — this one included — have been counted against the
   * churn bar since the last round measured converging; a round that could
   * not measure carries the count without adding to it. This is the ONE
   * field here that is neither telemetry nor a gate on scope: it is the
   * review's own standing claim about the pull request, carried exactly the
   * way a finding id is, and `compose-review` reads it back to decide
   * whether to file the non-convergence finding.
   *
   * So it does NOT ride in the volume tier that sheds first. It is a single
   * small integer, and the pull request most likely to be churning is also
   * the one whose marker is closest to its byte cap — shedding it there
   * would disarm the mechanism on exactly the pull requests it exists for.
   *
   * It cannot decide alone, and that is deliberate: the body it rides on is
   * another account's writable surface, so `compose-review` files nothing on
   * a recovered streak unless THIS round's own census is also above the bar.
   * Recovery hands this account only its OWN streak besides — a foreign
   * winner's is stripped at the seam (`pr-context`) — so a forged marker
   * plants neither the streak nor the finding.
   *
   * 日本語
   * 最後に収束を測定したラウンド以降、変動（churn）の基準に対して数えられたラウンドの数（このラウンドを含む）。
   * 測定できなかったラウンドは、加算せずに数を持ち越す。これはここで*唯一*、テレメトリでも範囲の関門でもないフィールド:
   * プルリクエストについてのレビュー自身の継続的な主張であり、指摘 ID とまったく同じように運ばれ、`compose-review` が
   * 読み戻して、非収束の指摘を出すかどうかを決める。
   *
   * そのため、最初に落とされる投稿量の層には*入れない*。小さな整数 1 つであり、最も変動していそうなプルリクエストは
   * マーカーがバイト上限に最も近いものでもある — そこで落とすと、この仕組みが存在する対象のプルリクエストでまさに
   * 仕組みを無効にしてしまう。
   *
   * 単独では決められないのは意図的: これが載る本文は別アカウントも書ける面なので、`compose-review` は、*この*ラウンド
   * 自身の集計も基準を超えていない限り、復元した連続記録だけでは何も出さない。さらに復元処理はこのアカウントに*自分の*
   * 連続記録だけを渡す — 外部の勝者のものは継ぎ目（`pr-context`）で取り除かれる — ので、偽造されたマーカーは
   * 連続記録も指摘も植え付けられない。
   */
  churnRounds?: number;
  /**
   * How many consecutive rounds — this one included — the first-time-finding
   * rate did not fall; the streak the severity floor's early trigger reads
   * (#9903). A round whose rate fell resets it to zero — there is no
   * carry-on-unmeasured here, unlike `churnRounds`: the churn streak arms a
   * blocking Critical where late filing loses the mechanism, while this one
   * engages a disclosed, non-capping deferral posture where a FALSE
   * engagement silently defers real Suggestions, so the cheap error is a
   * wiped streak (one delayed engagement), never a carried one.
   *
   * Once the streak reaches the bar it is PINNED, not re-measured: the
   * floor it engages moves fresh Suggestions into the deferral channel, so
   * the posted-set trend the signal reads goes quiet precisely because the
   * floor is working — and re-measuring against a pre-trigger floor
   * assumption would flap engagement at period two through the trend's own
   * `floorChanged` guard. The pin is the latch: later rounds engage on the
   * recorded streak alone until the round-6 rule takes over anyway.
   *
   * Same trust shape as `churnRounds`, whose group it rides in: clamped to
   * the marker's own round at every read, stripped from foreign winners at
   * the `pr-context` seam, and kept out of the volume tier that sheds first
   * — the pull request whose rate never falls is exactly the one whose
   * marker sits at the byte cap. Worst case for a planted streak:
   * Suggestions move into a DISCLOSED deferral list — nothing is withheld,
   * no verdict is capped, and an explicit `--severity-floor suggestion`
   * disengages.
   *
   * 日本語
   * 初回指摘の割合が下がらなかった連続ラウンド数（このラウンドを含む）。重大度下限の早期発動が読む連続記録（#9903）。
   * 割合が下がったラウンドは 0 にリセットする — `churnRounds` と違い、ここには「測定不能なら持ち越す」は無い:
   * 変動の連続記録は、出すのが遅れると仕組みが失われる「ブロックする重大指摘」を準備するが、こちらは開示された、
   * 上限を課さない保留の姿勢を有効にするもので、*誤った*有効化は本物の提案を黙って保留してしまう。だから安価な誤りは
   * 連続記録の消去（有効化が 1 回遅れる）であって、持ち越しではない。
   *
   * 連続記録が基準に達したら*固定*され、測り直さない: それが有効にする下限は新しい提案を保留チャネルへ移すので、
   * 信号が読む投稿集合の傾向は、まさに下限が機能しているからこそ静かになる — 発動前の下限を前提に測り直すと、
   * 傾向自身の `floorChanged` 防御を通じて周期 2 で有効化がばたつく。固定がラッチ（latch）になる: 後のラウンドは記録された
   * 連続記録だけで有効化し、いずれにせよラウンド 6 の規則が引き継ぐまで続く。
   *
   * 同じグループに属する `churnRounds` と同じ信頼の形: 読むたびにマーカー自身のラウンド数で上限を切り、`pr-context` の
   * 継ぎ目で外部の勝者から取り除き、最初に落とされる投稿量の層には入れない — 割合が決して下がらないプルリクエストは、
   * まさにマーカーがバイト上限に達しているもの。植え付けられた連続記録の最悪の結果: 提案が*開示された*保留リストへ
   * 移るだけ — 何も隠されず、結論に上限も課されず、明示的な `--severity-floor suggestion` で無効にできる。
   */
  flatRounds?: number;
  /**
   * The recommendation codes this round's convergence diagnosis matched —
   * the machine-readable half of the observation (#9623), re-published on
   * the one surface an OUTSIDE consumer can reach. The composed result and
   * the durable artifact already carry them, but both live inside this
   * process; the autofix takeover loop reads the posted review body, and
   * without the codes there its only view of "is this loop converging" is
   * prose (#10107).
   *
   * A carrier, not a contract restatement: the closed vocabulary is owned
   * by `RECOMMENDATION_CODES` in `convergence.ts`, and membership is
   * enforced at the ONE write site (`compose-review` passes the codes off
   * `result.recommendations`, which `recommendationsFor` derived — typed,
   * so an out-of-vocabulary code cannot arrive). Spelled `string[]` here
   * because this module is `convergence.ts`'s runtime dependency and the
   * narrow type would close an import cycle for a field this side only
   * bounds and never interprets.
   *
   * Write-only telemetry: `parseLedger` deliberately does not read it back.
   * Nothing CLI-side consumes a PRIOR round's codes — each round re-derives
   * its own from its own diagnosis — and recovering them would hand the
   * next round a value another account's writable surface controls, for no
   * reader. Same rung as the streaks above (small, zero-omitted, above the
   * shed cascade), and for the same reason: the pull request whose loop is
   * not converging is exactly the one whose marker sits at the byte cap.
   *
   * 日本語
   * このラウンドの収束診断が一致した推奨コード — 観察の機械可読な半分（#9623）を、*外部*の利用者が届く唯一の面に
   * 再公開したもの。合成結果と永続的な成果物も既にこれを持っているが、どちらもこのプロセス内にある。自動修正の
   * 引き継ぎループは投稿されたレビュー本文を読むので、そこにコードが無ければ「このループは収束しているか」を知る手段は
   * 散文しかない（#10107）。
   *
   * 運び手であって、契約の再定義ではない: 閉じた語彙は `convergence.ts` の `RECOMMENDATION_CODES` が所有し、
   * 所属は*唯一の*書き込み箇所で強制される（`compose-review` は `recommendationsFor` が導いた `result.recommendations` から
   * コードを渡す — 型付きなので、語彙外のコードは届かない）。ここで `string[]` としているのは、このモジュールが
   * `convergence.ts` の実行時依存であり、狭い型を使うと、こちら側では上限を切るだけで解釈しないフィールドのために
   * import の循環ができてしまうから。
   *
   * 書き込み専用のテレメトリ: `parseLedger` は意図的にこれを読み戻さない。CLI 側で*前の*ラウンドのコードを使うものは
   * 無く — 各ラウンドは自身の診断から自分のコードを導き直す — 復元すると、読み手がいないのに、別アカウントが
   * 書ける面が制御する値を次のラウンドに渡すことになる。上の連続記録と同じ段（小さく、0 なら省略し、削減の段階より上）
   * で、理由も同じ: ループが収束していないプルリクエストは、まさにマーカーがバイト上限に達しているもの。
   */
  rec?: string[];
}

/**
 * A usable anchor: abbreviated-to-full hex, matching what `git rev-parse`
 * emits. The parser drops a field that fails this rather than the ledger —
 * the findings are still a work list even when the anchor is garbage — and
 * `fetch-pr --since` additionally validates the anchor against the fetched
 * history — existence always; ancestry except on Aone, where AGit-Flow
 * amends orphan the cached head (design D7) — before scoping to it (in the
 * CLI; the orchestrator never runs git against an anchor). The published
 * scope is joined against the CR's own diff either way, so a tampered sha
 * costs a full-range review, never a mis-scoped one.
 *
 * Exported because `fetch-pr --since` gates on the SAME shape: an anchor the
 * marker will not carry must not be one the fetch accepts, or a
 * ledger-blessed anchor and a cache-supplied one would be judged by two
 * predicates that can drift (a second, case-insensitive copy shipped once).
 * One answer about the shape, applied at every gate that reads an anchor.
 *
 * Sibling check, deliberately not shared: `repo-context.ts` validates
 * `plan.mergeBaseSha` as a FULL 40/64-char object id and hard-throws — that
 * field comes from the trusted plan and is then resolved via git. This one
 * fail-quietly filters a possibly-abbreviated anchor out of an untrusted
 * body. Two claims, two strictnesses; one shared helper would invite using
 * the loose one where the strict one is meant.
 *
 * 日本語
 * 使えるアンカー: 短縮形から完全形までの 16 進数で、`git rev-parse` の出力と一致する形。解析処理はこれに通らない
 * フィールドを落とすが台帳は落とさない — アンカーがでたらめでも指摘は作業リストのまま — そして `fetch-pr --since` は
 * 範囲を決める前に、取得した履歴に照らしてアンカーをさらに検証する（存在は常に。祖先関係は Aone 以外で —
 * AGit-Flow の amend はキャッシュした head を孤立させるため（設計 D7））。これは CLI 内で行い、オーケストレーターが
 * アンカーに対して git を実行することはない。公開される範囲はいずれにせよ CR 自身の差分と突き合わされるので、
 * 改ざんされた sha のコストは全範囲のレビューで済み、範囲を誤ることは決してない。
 *
 * エクスポートしているのは `fetch-pr --since` が*同じ*形で判定するため: マーカーが運ばないアンカーを取得処理が
 * 受け入れてはならず、さもないと台帳が認めたアンカーとキャッシュが与えたアンカーが、ずれ得る 2 つの述語で判定される
 * （大文字小文字を区別しない 2 つ目の写しが一度出荷された）。形についての 1 つの答えを、アンカーを読むすべての関門で使う。
 *
 * 兄弟のチェックは意図的に共有しない: `repo-context.ts` は `plan.mergeBaseSha` を*完全な* 40/64 文字のオブジェクト ID として
 * 検証し、失敗すれば例外を投げる — そのフィールドは信頼できる計画から来て、その後 git で解決される。こちらは信頼できない
 * 本文から、短縮されているかもしれないアンカーを静かにふるい落とす。2 つの主張、2 つの厳しさ。共有ヘルパーを 1 つにすると、
 * 厳しいほうが意図される場所で緩いほうを使う誘惑を生む。
 */
export const SHA_RE = /^[0-9a-f]{7,64}$/;

/**
 * Grammar of a ledger finding id (`R<round>-<n>`). Shared by every site
 * that reads carried ids — compose-review's re-post prefix parser and
 * presubmit's carried-id extractor — so the two ends cannot drift: a
 * divergence makes re-posts read as plain overlaps and get dropped,
 * silently re-creating #9208.
 *
 * 日本語
 * 台帳の指摘 ID（`R<round>-<n>`）の文法。持ち越された ID を読むすべての箇所 — compose-review の再投稿接頭辞の解析と
 * presubmit の持ち越し ID 抽出 — で共有し、両端がずれないようにする: 食い違うと再投稿が単なる重複と読まれて落とされ、
 * 黙って #9208 を再発させる。
 * 【補足】String.raw`...` はエスケープを解釈しないテンプレートリテラル。`\d` をそのまま正規表現の文字列として扱える。
 */
export const LEDGER_ID_TOKEN = String.raw`R\d+-\d+`;

/**
 * Prefix-anchored readback of a carried id off the claim line: the write side
 * guarantees the id leads the line right after the severity marker, so the
 * read sides key on that same position. Shared WHOLESALE — terminator
 * included — by compose-review's ledger builder and presubmit's re-post
 * extractor, so the tolerated terminator set cannot drift on one end only
 * (#9212 review). The earlier `\b`-bounded whole-body scan also matched
 * cross-references ("see R3-2 for context") and ids embedded in longer
 * hyphen runs, exempting a re-post under an unrelated thread.
 *
 * The full-width colon `：` rides the marker-separator grammar
 * (`MARKER_SEPARATOR_RE` admits `[:：]`), so a carry written with it must
 * read back — it terminates on its own: CJK usage puts no space after it,
 * so the `(?=\s|$)` lookahead that bounds the ASCII set cannot (#9940
 * review).
 *
 * 日本語
 * 主張行から持ち越し ID を、接頭辞に固定して読み戻す: 書き込み側は ID が重大度マーカーの直後に行頭として来ることを
 * 保証するので、読み取り側も同じ位置をキーにする。終端子も含めて*丸ごと*、compose-review の台帳構築と presubmit の
 * 再投稿抽出で共有するので、許容する終端子の集合が片方だけでずれることはない（#9212 のレビュー）。以前の `\b` で
 * 区切った本文全体の走査は、相互参照（"see R3-2 for context"）や長いハイフン連続に埋め込まれた ID にも一致し、
 * 無関係なスレッドの下での再投稿を免除していた。
 *
 * 全角コロン `：` はマーカー区切りの文法に乗っている（`MARKER_SEPARATOR_RE` は `[:：]` を許す）ので、それで書かれた
 * 持ち越しも読み戻せなければならない — これはそれ自体で終端する: CJK の慣習では後ろに空白を置かないので、ASCII の
 * 集合を区切る `(?=\s|$)` の先読みでは区切れない（#9940 のレビュー）。
 */
export const LEDGER_ID_READBACK = new RegExp(
  `^(${LEDGER_ID_TOKEN})(?:[:.)\\]]?(?=\\s|$)|：)\\s*`,
);

/**
 * The id as a WHOLE string — nothing before it, nothing after. The one
 * admission test, shared with presubmit's entry check.
 *
 * Anchored at both ends on purpose. A prefix-only test (`^R\d+-`) admitted
 * ids the readers then interpreted differently from the test: every reader
 * downstream trims before matching (`birthRound`, `readClaim`), so ` R9999-1`
 * failed the untrimmed squat filter, was therefore never dropped, and read as
 * round 9999 everywhere it mattered — pre-claiming the next round's id prefix
 * and citing a round no account ever ran.
 *
 * 日本語
 * ID を文字列*全体*として判定する — 前にも後ろにも何も無い。唯一の受け入れテストで、presubmit のエントリチェックと共有する。
 *
 * 両端を意図的に固定している。接頭辞だけのテスト（`^R\d+-`）は、読み手がテストと異なって解釈する ID を受け入れていた:
 * 下流の読み手はすべて照合前に trim する（`birthRound`、`readClaim`）ので、` R9999-1` はトリムしない占拠フィルタに
 * 失敗し、そのため落とされず、重要な場所すべてでラウンド 9999 と読まれた — 次のラウンドの ID 接頭辞を先取りし、
 * どのアカウントも実行していないラウンドを引用してしまう。
 */
export const LEDGER_ID_SHAPE = new RegExp(`^${LEDGER_ID_TOKEN}$`);

/**
 * The CANONICAL spelling of a ledger id: leading zeros dropped from both
 * numbers (`R02-03` → `R2-3`). Every join downstream — the contradiction
 * gate's fixed set, the thread matcher's map, the ledger builder's carry
 * test, presubmit's wanted ids — is raw-string equality, so a variant the
 * shape tolerates but no entry ever carries must collapse to the one
 * spelling at the ONE head-slot read (`readClaimHead`) and at the marker
 * read (`normalizeLedgerFinding`), or a re-post written `R02-3:` slips past
 * a `fixed` ruling on `R2-3` while the body re-voices the claim (#9940
 * review, audit). `R0-1` stays `R0-1` — the round bound refuses it.
 *
 * 日本語
 * 台帳 ID の*正規*の綴り: 両方の数値から先頭のゼロを落とす（`R02-03` → `R2-3`）。下流の突き合わせ — 矛盾の関門の
 * fixed 集合、スレッド照合のマップ、台帳構築の持ち越し判定、presubmit の対象 ID — はすべて生の文字列の等価比較なので、
 * 形としては許容されるがどのエントリも持たない変種は、*唯一の*先頭スロットの読み取り（`readClaimHead`）とマーカーの
 * 読み取り（`normalizeLedgerFinding`）で 1 つの綴りに畳み込まなければならない。さもないと `R02-3:` と書かれた再投稿が、
 * 本文が主張を繰り返しているのに `R2-3` への `fixed` 判定をすり抜ける（#9940 のレビュー、監査）。`R0-1` は `R0-1` のまま —
 * ラウンドの下限がそれを拒否する。
 */
export function canonicalLedgerId(id: string): string {
  return id.replace(/^R0*(\d+)-0*(\d+)$/, 'R$1-$2');
}

/**
 * The id a claim line carries, whether that id fronts a NEW defect, and the
 * claim itself with both stripped.
 *
 * `fixInduced` is the answer to a question the id alone cannot settle. Step 6
 * re-reports two different things under a previous entry's id: a finding that
 * STILL STANDS — the same claim, re-asserted — and a fix-induced defect, which
 * is new work wearing the id of the entry whose fix produced it. The volume
 * trend counts comments posted for the first time, and reading the id alone
 * called both of them re-posts, so the trend's baseline fell on exactly the
 * churning pull requests where new work was not falling at all. The thread
 * lifecycle reads the same pair to keep that new defect on its OWN thread:
 * only a still-standing re-assertion belongs in the original one.
 *
 * Shared by every consumer of a carried id — compose-review's ledger builder,
 * the convergence diagnosis, and submit's thread lifecycle — so one end can
 * never call a comment carried while another calls it new.
 *
 * 日本語
 * 主張行が持つ ID、その ID が*新しい*不具合の先頭に付いているか、そして両方を取り除いた主張そのもの。
 *
 * `fixInduced` は ID だけでは決められない問いへの答え。Step 6 は前のエントリの ID で 2 種類のものを再報告する:
 * *依然として有効な*指摘（同じ主張の再主張）と、修正が引き起こした不具合（それを生んだ修正のエントリの ID を付けた
 * 新しい作業）。投稿量の傾向は初めて投稿されたコメントを数えるが、ID だけを読むと両方を再投稿と呼んでしまい、
 * 新しい作業がまったく減っていない変動中のプルリクエストで、まさに傾向のベースラインが下がっていた。スレッドの
 * ライフサイクルも同じ組を読み、その新しい不具合を*自分の*スレッドに置く: 元のスレッドに属するのは、依然として
 * 有効な再主張だけ。
 *
 * 持ち越し ID のすべての利用者 — compose-review の台帳構築、収束診断、submit のスレッドライフサイクル — で共有し、
 * 片方があるコメントを持ち越しと呼び、もう片方が新規と呼ぶことが決して無いようにする。
 */
export function readClaim(rest: string): {
  id?: string;
  fixInduced: boolean;
  title: string;
} {
  // ONE reader for the claim's head slot (#10291): the id, the
  // `(fix-induced)` marking, the axis tags and the source tag are
  // tokenised wherever the model placed them in the slot — a source tag
  // between the id and the marking included — and the title is what is
  // left past the slot, the source tag kept as the finding's own text.
  // An anchored readback restated here once disagreed with the
  // tokeniser on exactly that placement.
  // A bare `\r` is a line break to the line model and to the bare readback
  // leg; splitting on `\n` alone let the id grammar's trailing `\s*` cross
  // it and read a second-line token into the head slot (#9940 review,
  // audit).
  //
  // 日本語
  // 主張の先頭スロットの*唯一の*読み手（#10291）: ID、`(fix-induced)` の印、判断軸タグ、出典タグは、モデルがスロットの
  // どこに置いても — ID と印の間の出典タグも含めて — トークン化され、タイトルはスロットの後ろに残ったもの（出典タグは
  // 指摘自身の文として残す）。かつてここで再記述した固定位置の読み戻しは、まさにその配置でトークナイザと食い違った。
  // 素の `\r` は行モデルにとっても素の読み戻し経路にとっても改行: `\n` だけで分割すると、ID 文法の末尾の `\s*` が
  // それをまたぎ、2 行目のトークンを先頭スロットに読み込んでしまった（#9940 のレビュー、監査）。
  // 【補足】`[0]!` の `!` は非 null アサーション（TypeScript に「undefined ではない」と伝える。実行時の検査はしない）。
  const head = readClaimHead(rest.split(/\r\n?|\n/)[0]!.trim());
  return {
    ...(head.id === undefined ? {} : { id: head.id }),
    fixInduced: head.fixInduced,
    title: head.claim,
  };
}

/**
 * The claim LOCATOR of a work-list entry or a built finding's title: the
 * carried id stripped through the readback above, the part before the first
 * ' — ' kept, backticks gone. Stated once because every consumer that joins
 * claims by it — the gate-repost dedup, the closure mint (#9905), and the
 * successor chain's fresh side — must project the SAME shape, and a second
 * spelling is the drift class this module's header exists to prevent.
 *
 * 日本語
 * 作業リストのエントリ、または構築した指摘のタイトルの主張*ロケータ*: 上の読み戻しで持ち越し ID を取り除き、最初の
 * ' — ' より前の部分を残し、逆引用符を消したもの。主張をこれで突き合わせるすべての利用者 — ゲートの再投稿重複除去、
 * 閉じた指摘の生成（#9905）、後継連鎖の新規側 — が*同じ*形を投影しなければならないので、一度だけ記述している。
 * 2 つ目の綴りは、このモジュールの冒頭が防ぐために存在するずれの種類そのもの。
 */
export function claimLocator(entry: string): string {
  const claim = entry.trim().replace(LEDGER_ID_READBACK, '').trim();
  const dash = claim.indexOf(' — ');
  // Backticks stripped: the gate renders the path through `mdField`, and a
  // re-post that types the locator plainly names the same finding.
  // 日本語: 逆引用符を除去する: ゲートはパスを `mdField` で描画し、ロケータを素で打った再投稿も同じ指摘を指すため。
  return (dash === -1 ? claim : claim.slice(0, dash)).replace(/`/g, '').trim();
}

/** Caps keep the marker a footnote, never a payload: GitHub's body limit is
 *  65,536 chars and the marker rides inside it. Every cap binds BOTH halves —
 *  the serializer so the write side is bounded, the parser so a hand-edited
 *  marker cannot exceed what the serializer would have written. */
// 日本語: 上限はマーカーを脚注にとどめ、決して積み荷（payload）にしない: GitHub の本文上限は 65,536 文字で、
// マーカーはその中に入る。どの上限も*両側*を縛る — 直列化処理は書き込み側を制限するため、解析処理は手で編集した
// マーカーが直列化処理の書くであろう量を超えられないようにするため。
export const LEDGER_MAX_FINDINGS = 50;
export const LEDGER_MAX_TITLE = 80;
export const LEDGER_MAX_FILE = 200;
/**
 * The pseudo-paths a finding carries when it has no file to name: a body-only
 * Critical anchors to the review body itself, and a drafted comment that
 * arrived without a path anchors to nothing at all.
 *
 * Named here because BOTH ends must agree. The ledger builder stamps them into
 * `findings[].file`, and every reader that must not treat them as real files
 * compares against them — the convergence join excludes them from clustering.
 * Spelled as bare literals on each end, a rename on one end alone turns a
 * pseudo-path into an ordinary file the reader clusters on and NAMES in a
 * posted paragraph: the same two-ends drift the shared id constants above
 * exist to prevent.
 *
 * 日本語
 * 指摘に示すファイルが無いときに付ける疑似パス: 本文のみの重大指摘はレビュー本文自体にアンカーし、パスなしで
 * 届いたコメント下書きは何にもアンカーしない。
 *
 * ここで名前を付けているのは*両端*が一致しなければならないから。台帳構築処理はこれらを `findings[].file` に刻み、
 * それらを本物のファイルとして扱ってはならない読み手はすべてこれらと比較する — 収束の突き合わせはクラスタリングから
 * 除外する。両端で素のリテラルとして綴ると、片方だけの名前変更で疑似パスが普通のファイルになり、読み手がそれで
 * クラスタリングし、投稿される段落でその*名前を挙げて*しまう: 上の共有 ID 定数が防ぐために存在するのと同じ両端のずれ。
 */
export const LEDGER_BODY_FILE = '(body)';
export const LEDGER_UNKNOWN_FILE = '(unknown)';

/**
 * Is this path spelled like one of the stand-ins? The one place that
 * question is asked, so the writer's exception flag and the reader's
 * exclusion cannot disagree about which names need disambiguating.
 *
 * 日本語
 * このパスは代替名のどれかと同じ綴りか? この問いを発する唯一の場所なので、書き込み側の例外フラグと読み手の除外が、
 * どの名前に区別が必要かで食い違うことはない。
 */
export function isStandInName(file: string): boolean {
  return file === LEDGER_BODY_FILE || file === LEDGER_UNKNOWN_FILE;
}
/**
 * The longest model id the marker can carry — and it carries one WHOLE or
 * not at all: a truncated id is a prefix, and a prefix can equal a DIFFERENT
 * model's full id, which the same-model gate would then accept past code it
 * never reviewed. An id over this cap takes the whole anchor pair with it,
 * degrading recovery to the full diff — the fail-safe direction. Real ids run
 * short even qualified by their provider (`qwen3.7-max@1a2b3c4d` — the model,
 * `@`, and eight hex); the cap bounds the marker, not them.
 *
 * 日本語
 * マーカーが運べるモデル ID の最大長 — そして ID は*丸ごと*運ぶか、まったく運ばないか: 切り詰めた ID は接頭辞であり、
 * 接頭辞は*別の*モデルの完全な ID と一致し得て、同一モデルの関門はそれを、そのモデルが一度もレビューしていないコードを
 * 越えて受け入れてしまう。この上限を超える ID はアンカーの組ごと道連れにし、復元を差分全体へ劣化させる — 安全側の方向。
 * 本物の ID はプロバイダーで修飾しても短い（`qwen3.7-max@1a2b3c4d` — モデル、`@`、16 進 8 桁）。上限が縛るのは
 * マーカーであって、それらではない。
 */
export const LEDGER_MAX_MODEL = 64;
/**
 * The id, capped like every other field it travels with.
 *
 * It was the one field with no bound, which was survivable while only this
 * account's own markers were ever parsed. Recovery now crosses accounts, so
 * the read path takes text any GitHub user can post: an id is a short label
 * (`R2-1`), and anything longer is not one.
 *
 * 日本語
 * ID も、一緒に運ばれる他のすべてのフィールドと同様に上限を設ける。
 *
 * これは上限の無い唯一のフィールドだったが、このアカウント自身のマーカーしか解析しないうちは問題にならなかった。
 * 今は復元がアカウントをまたぐので、読み取り経路は GitHub のどのユーザーでも投稿できるテキストを受け取る: ID は
 * 短いラベル（`R2-1`）であり、それより長いものは ID ではない。
 */
export const LEDGER_MAX_ID = 24;
/**
 * The closure list's bound. One round's closures are bounded by the previous
 * work list's size (`LEDGER_MAX_FINDINGS`), so fifty covers every mintable
 * round; the cap exists for the hand-edited marker, which is bound by no
 * mint. The byte cap below still binds the whole marker either way.
 *
 * 日本語
 * 閉じた指摘リストの上限。1 ラウンドの閉じた指摘は前の作業リストのサイズ（`LEDGER_MAX_FINDINGS`）で制限されるので、
 * 50 あれば生成し得るどのラウンドも網羅する。上限は、どの生成処理にも縛られない手編集のマーカーのために存在する。
 * いずれにせよ下のバイト上限がマーカー全体を縛る。
 */
export const LEDGER_MAX_CLOSED = 50;
/**
 * The highest round a marker may claim.
 *
 * The round is not decoration: `compose-review` stamps this round's findings
 * `R<round + 1>-<n>`, so the number IS the id space. Recovery now prefers the
 * highest round it can find — the counter only ever advances, so that is what
 * keeps ids monotonic across accounts — which means an unbounded round from
 * any poster wins every recovery from then on. At 2^53 the increment stops
 * advancing in float64 and every subsequent round re-stamps the same ids
 * against different findings. Ten thousand rounds is far past any real PR and
 * far short of where the arithmetic breaks.
 *
 * 日本語
 * マーカーが主張できる最大のラウンド番号。
 *
 * ラウンド番号は飾りではない: `compose-review` はこのラウンドの指摘に `R<round + 1>-<n>` を刻むので、この数値が
 * そのまま ID 空間になる。現在の復元処理は見つかる最大のラウンドを優先する — カウンタは進む一方なので、それが
 * アカウントをまたいで ID を単調に保つ — ため、どの投稿者からであれ上限の無いラウンドは、以後のすべての復元で勝ってしまう。
 * 2^53 では float64 で加算が進まなくなり、以降のすべてのラウンドが異なる指摘に同じ ID を刻み直す。1 万ラウンドは
 * どんな実際の PR もはるかに超え、算術が壊れる地点にははるかに届かない。
 */
export const LEDGER_MAX_ROUND = 10_000;

/**
 * The volume fields' ceiling. A round posting more than this many inline
 * comments is past anything the API or a human review surface tolerates, and
 * the cap exists for the same reason the round's does: the number is written
 * from a count this module does not own, and an unbounded one spends the
 * marker's byte budget on digits.
 *
 * 日本語
 * 投稿量フィールドの上限。インラインコメントをこれより多く投稿するラウンドは、API や人間のレビュー画面が許容する
 * 範囲を超えている。上限はラウンド番号と同じ理由で存在する: この数値はこのモジュールが所有しない集計から書かれ、
 * 上限が無いとマーカーのバイト予算を桁数に費やしてしまう。
 */
export const LEDGER_MAX_VOLUME = 100_000;

/**
 * The ONE reading of a volume field: a non-negative whole number, clamped to
 * the cap — or `undefined` for anything else.
 *
 * Shared by every boundary that reads one (the serializer, the parser, and
 * `compose-review`'s side-file recovery) because the shape check and the
 * clamp have to travel together: a boundary that validated without clamping
 * let one compose emit an uncapped number to its terminal line while its own
 * marker recorded the capped one — two outputs of a single round disagreeing
 * about the same count.
 *
 * Zero survives on purpose: "this round posted nothing" is exactly the
 * observation a convergence trend is looking for, and dropping it would make
 * a converged round indistinguishable from one that never recorded a volume.
 *
 * 日本語
 * 投稿量フィールドの*唯一の*読み方: 上限で切り詰めた非負の整数 — それ以外はすべて `undefined`。
 *
 * これを読むすべての境界（直列化処理、解析処理、`compose-review` の補助ファイル復元）で共有する。形のチェックと
 * 切り詰めは一緒に運ばれなければならないため: 切り詰めずに検証した境界では、1 回の合成が端末の行には上限なしの数値を
 * 出し、自身のマーカーには切り詰めた数値を記録していた — 1 ラウンドの 2 つの出力が同じ数で食い違った。
 *
 * 0 は意図的に残す: 「このラウンドは何も投稿しなかった」は収束の傾向がまさに探している観察であり、それを落とすと、
 * 収束したラウンドが投稿量を記録しなかったラウンドと区別できなくなる。
 */
export function volumeOf(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0
    ? Math.min(n, LEDGER_MAX_VOLUME)
    : undefined;
}

/**
 * The ONE reading of the churn streak: a non-negative whole number of rounds,
 * clamped to the round cap it shares a domain with — or `undefined`.
 *
 * Separate from `volumeOf` because the ceilings mean different things: a
 * volume is a comment count and caps where a review surface stops being one;
 * a streak counts ROUNDS, and past `LEDGER_MAX_ROUND` the same float64
 * argument that bounds `round` applies to it unchanged.
 *
 * 日本語
 * 変動（churn）の連続記録の*唯一の*読み方: 非負の整数のラウンド数を、同じ領域を共有するラウンド上限で切り詰めたもの
 * — それ以外は `undefined`。
 *
 * `volumeOf` と分けているのは上限の意味が違うから: 投稿量はコメント数で、レビュー画面が画面として成り立たなくなる
 * ところで上限を切る。連続記録は*ラウンド*を数え、`LEDGER_MAX_ROUND` を超えると `round` を制限するのと同じ
 * float64 の議論がそのまま当てはまる。
 */
export function streakOf(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0
    ? Math.min(n, LEDGER_MAX_ROUND)
    : undefined;
}

/**
 * Bounds on the recommendation-code carrier (`Ledger.rec`). The vocabulary
 * is closed at the write site; these bound only the SHAPE, so a value the
 * vocabulary could never contain cannot spend the byte budget. Eight is
 * twice the design's emitted set; forty covers the longest code in the
 * design's full menu with room for a successor vocabulary.
 *
 * 日本語
 * 推奨コードの運び手（`Ledger.rec`）に対する上限。語彙は書き込み箇所で閉じており、ここで縛るのは*形*だけなので、
 * 語彙に決して含まれ得ない値がバイト予算を使うことはできない。8 は設計が出力する集合の 2 倍、40 は設計の全メニューの
 * 最長コードを収め、後継の語彙のための余地もある。
 */
export const LEDGER_MAX_REC_CODES = 8;
export const LEDGER_MAX_REC_CODE = 40;

/**
 * ...and a cap on the WHOLE marker, because the per-field ones do not bound it:
 * fifty findings at full width serialize to just under 17,000 characters.
 *
 * The budget is set against measurement, not against the 65,536 body limit.
 * Across every review this pipeline has posted on its own stack (n=66), the
 * body runs a median of 721 characters, p90 2,178, max 3,925 — so the limit
 * has ~61 KiB of headroom and an over-long marker was never going to 422 the
 * post. What the 17,000 would do is put four times more invisible payload than
 * visible review into the comment, and "footnote, never a payload" is the
 * claim the paragraph above makes. 8 KiB holds the largest ledger a real round
 * has produced without truncating anything, and stays about twice the biggest
 * body observed rather than four times it.
 *
 * 日本語
 * …そしてマーカー*全体*に対する上限。フィールドごとの上限ではそれを縛れないため: 最大幅の指摘 50 件を直列化すると
 * 17,000 文字弱になる。
 *
 * 予算は 65,536 の本文上限ではなく、実測に基づいて決めている。このパイプラインが自身のスタックに投稿した全レビュー
 * （n=66）で、本文は中央値 721 文字、p90 で 2,178、最大 3,925 — つまり上限には約 61 KiB の余裕があり、長すぎる
 * マーカーで投稿が 422 になることはなかった。17,000 文字がもたらすのは、見えるレビューの 4 倍の見えない積み荷を
 * コメントに入れることで、「脚注であって積み荷ではない」は上の段落の主張そのもの。8 KiB は実際のラウンドが生成した
 * 最大の台帳を何も切り詰めずに収め、観測された最大の本文の 4 倍ではなく約 2 倍にとどまる。
 */
export const LEDGER_MAX_BYTES = 8192;

// 【補足】本文に埋め込む HTML コメントの開始・終了。マーカー全体は `<!-- qwen-review-ledger {JSON} -->` の形になる。
const OPEN = '<!-- qwen-review-ledger ';
const CLOSE = ' -->';

/**
 * Serialize for embedding, capped and comment-safe.
 *
 * `--` would close the HTML comment early and spill the tail onto the PR page
 * as visible text, so none may survive into the payload. The escape is applied
 * at the JSON layer rather than by rewriting the data: the second dash becomes
 * a `\u002d` escape, which parses back to a literal `-`, so a title quoting
 * `--comment` reaches the next round verbatim — where the earlier rewrite to an
 * em dash delivered `—comment`, on a work list whose whole job is to re-locate
 * the claim it names. Escaping the serialized text also means a field added to
 * `Ledger` later cannot reintroduce the hazard by being forgotten below.
 *
 * 日本語
 * 埋め込み用に直列化する（上限を適用し、コメントとして安全な形にする）。
 *
 * `--` は HTML コメントを途中で閉じ、残りを PR ページに見えるテキストとして漏らすので、積み荷に残してはならない。
 * エスケープはデータを書き換えるのではなく JSON の層で行う: 2 つ目のハイフンを `-` のエスケープにし、これは
 * 解析すると文字どおりの `-` に戻るので、`--comment` を引用するタイトルは次のラウンドにそのまま届く — 以前の
 * em ダッシュへの書き換えでは、名指しした主張の再特定がまさに仕事である作業リストに `—comment` が届いていた。
 * 直列化後のテキストをエスケープするので、後で `Ledger` に追加されたフィールドが下で忘れられても危険が再発しない。
 *
 * 【補足】処理の流れ:
 * 1. 受け入れテスト（isLedgerFinding）を通った指摘を最大 50 件に絞り、ID/タイトル/ファイルを上限で切る。
 * 2. render() で JSON を組み立てる。引数で「アンカーを含めるか」「投稿量をどこまで含めるか」「閉じた指摘を含めるか」を制御する。
 * 3. 8 KiB を超える場合は段階的に削る（shed cascade）: prevPosted → posted 系 → closed → アンカーの組（sha/model）
 *    → 末尾の指摘から 1 件ずつ。削った指摘の数は dropped に記録する。
 */
export function serializeLedger(ledger: Ledger): string {
  const roundOut = Math.min(ledger.round, LEDGER_MAX_ROUND);
  const capped = ledger.findings
    // Admitted BEFORE anything is sliced, the way the parse side does it. An
    // over-long id cut at the cap can still match the grammar — `R3-` plus
    // twenty-two nines slices to a well-formed twenty-four — so validating
    // after the slice emitted a DIFFERENT id under the same entry: the next
    // round's readback of the posted claim line returns the full id, matches
    // no ledger entry, and the finding retires with no ruling while the list
    // reads as complete and the anchor still scopes past it. A carried id the
    // model minted out of range (`R0-1`) is refused here for the same reason.
    // 日本語: 何かを切り詰める*前に*受け入れ判定をする（解析側と同じやり方）。上限で切った長すぎる ID も文法に
    // 一致し得る — `R3-` に 9 を 22 個続けたものは切ると整った 24 文字になる — ので、切った後に検証すると、同じエントリの
    // 下で*別の* ID を出してしまった: 次のラウンドが投稿された主張行を読み戻すと完全な ID が返り、どの台帳エントリとも
    // 一致せず、リストは完全に見え、アンカーは依然としてそれを越えて範囲を決めるのに、指摘は判定なしで引退する。
    // モデルが範囲外で生成した持ち越し ID（`R0-1`）も同じ理由でここで拒否する。
    .filter((f) => isLedgerFinding(f, roundOut))
    .slice(0, LEDGER_MAX_FINDINGS)
    .map((f) => ({
      ...f,
      // Length-safe by construction now: the admission test bounds the id,
      // so this slice can only be a no-op on it.
      // 日本語: 今は構造上長さに関して安全: 受け入れテストが ID の長さを制限するので、この slice は ID に対しては何もしない。
      id: canonicalLedgerId(f.id).slice(0, LEDGER_MAX_ID),
      title: f.title.slice(0, LEDGER_MAX_TITLE),
      file: f.file.slice(0, LEDGER_MAX_FILE),
    }));
  // 【補足】render: 指定した組み合わせで 1 つのマーカー文字列を作る内部関数（クロージャ）。外側の ledger と roundOut を参照する。
  // volume の型 `'both' | 'posted' | 'none'` は文字列リテラルのユニオン型（Java の enum に近い使い方）。
  const render = (
    findings: LedgerFinding[],
    dropped: number,
    anchor: boolean,
    volume: 'both' | 'posted' | 'none',
    closures: boolean,
  ): string => {
    const payload: Ledger = {
      v: 1,
      // Mirrored on the write side like every other cap: a serializer that can
      // emit what its own parser refuses would round-trip to nothing.
      // 日本語: 他のすべての上限と同じく書き込み側でも反映する: 自身の解析処理が拒否するものを出せる直列化処理は、
      // 往復すると何も残らない。
      round: roundOut,
      findings,
    };
    // The closure list rides with the findings but is NOT one of them: it
    // feeds an advisory note, so the byte budget sheds it ahead of the
    // anchor pair and the work list (see the cascade below), and shedding
    // it never sets `dropped` — closures certify no range, so there is no
    // completeness claim to protect. Newest-kept, like the findings.
    // 日本語: 閉じた指摘リストは指摘と一緒に運ばれるが、指摘の*一部ではない*: 助言の注記に使われるので、バイト予算は
    // アンカーの組と作業リストより先にこれを削り（下の段階を参照）、削っても `dropped` は設定しない — 閉じた指摘は
    // 範囲を保証しないので、守るべき完全性の主張が無い。指摘と同様に新しいものを残す。
    // 【補足】`.slice(-N)` は末尾から N 件（最新の N 件）を取り出す。
    if (closures) {
      const closedOut = (ledger.closed ?? [])
        .filter((c) => isLedgerClosure(c, roundOut))
        .slice(-LEDGER_MAX_CLOSED)
        .map((c) => ({
          r: c.r,
          id: c.id.slice(0, LEDGER_MAX_ID),
          f: c.f.slice(0, LEDGER_MAX_FILE),
        }));
      if (closedOut.length > 0) payload.closed = closedOut;
    }
    // The volume telemetry rides OUTSIDE the truncation rule that governs the
    // anchor — it qualifies no range, so a partial work list says nothing
    // about it — but it is the FIRST thing the byte budget sheds (see the
    // cascade below). Bounded like every other written field: a non-integer
    // or negative count is not a volume, and the cap keeps a forged marker
    // from spending the byte budget on digits.
    // 日本語: 投稿量のテレメトリは、アンカーを支配する切り詰め規則の*外*で運ばれる — 範囲を修飾しないので、部分的な
    // 作業リストはそれについて何も語らない — が、バイト予算が*最初に*削るもの（下の段階を参照）。他のすべての書き込み
    // フィールドと同様に制限する: 整数でないか負の数は投稿量ではなく、上限は偽造マーカーがバイト予算を桁数に使うのを防ぐ。
    if (volume !== 'none') {
      const postedOut = volumeOf(ledger.posted);
      if (postedOut !== undefined) payload.posted = postedOut;
      // The floor and the fresh count qualify `posted`, so they ride with the
      // volume that actually SURVIVED — not merely with the rung that admits
      // the group. A volume that fails `volumeOf` leaves them qualifying
      // nothing, which is bytes spent on this same ladder that the parser
      // then discards.
      // 日本語: 下限と新規件数は `posted` を修飾するので、グループを受け入れる段ではなく、実際に*生き残った*投稿量と
      // 一緒に運ぶ。`volumeOf` に通らない投稿量だと、それらは何も修飾せず、同じ段で消費したバイトを解析処理が捨てるだけになる。
      if (postedOut !== undefined) {
        if (ledger.floor === 'c' || ledger.floor === 'o') {
          payload.floor = ledger.floor;
        }
        const freshOut = volumeOf(ledger.fresh);
        if (freshOut !== undefined) payload.fresh = freshOut;
      }
      if (volume === 'both') {
        const prevPostedOut = volumeOf(ledger.prevPosted);
        if (prevPostedOut !== undefined) payload.prevPosted = prevPostedOut;
      }
    }
    // The streak rides ABOVE the shed cascade — see the field's own note. It
    // is bounded like the round it counts (same domain, same arithmetic
    // hazard past the cap) and omitted at zero, so a converging pull request
    // spends no bytes on it at all.
    // 日本語: 連続記録は削減の段階より*上*に乗る — フィールド自身の注記を参照。数えるラウンドと同じく制限し（同じ領域、
    // 上限を超えると同じ算術上の危険）、0 なら省略するので、収束しているプルリクエストはこれに 1 バイトも使わない。
    const streak = streakOf(ledger.churnRounds);
    if (streak !== undefined && streak > 0) payload.churnRounds = streak;
    // Same rung, same bound, same zero-omission for the floor trigger's
    // streak — the pull request whose rate never falls is exactly the one
    // whose marker sits at the byte cap.
    // 日本語: 下限の発動用の連続記録も、同じ段・同じ制限・同じ 0 の省略 — 割合が決して下がらないプルリクエストは、
    // まさにマーカーがバイト上限に達しているもの。
    const flat = streakOf(ledger.flatRounds);
    if (flat !== undefined && flat > 0) payload.flatRounds = flat;
    // The recommendation codes ride the streak rung — same size class, same
    // zero-omission, and the same argument for sitting above the shed
    // cascade. Bounded here the way every written field is: membership
    // belongs to the write site (see `Ledger.rec`); this bounds only the
    // shape, deduplicated in first-seen order so a repeated code cannot
    // spend the budget twice.
    // 日本語: 推奨コードは連続記録の段に乗る — 同じサイズの種類、同じ 0 の省略、削減の段階より上に置く同じ論拠。
    // 他のすべての書き込みフィールドと同じくここで制限する: 所属の判定は書き込み箇所のもの（`Ledger.rec` を参照）で、
    // ここでは形だけを制限し、最初に現れた順で重複を除いて、繰り返されたコードが予算を 2 回使えないようにする。
    // 【補足】`(c): c is string => ...` はユーザー定義の型ガード。filter の後の配列が string[] 型に絞り込まれる。
    if (Array.isArray(ledger.rec)) {
      const rec = [
        ...new Set(
          ledger.rec.filter(
            (c): c is string =>
              typeof c === 'string' &&
              c.length > 0 &&
              c.length <= LEDGER_MAX_REC_CODE,
          ),
        ),
      ].slice(0, LEDGER_MAX_REC_CODES);
      if (rec.length > 0) payload.rec = rec;
    }
    if (dropped > 0) payload.dropped = dropped;
    // A truncated list must not certify a range: the dropped entries reference
    // code at or before the anchored head, and a next round scoped to
    // `sha..HEAD` would never re-see it — Step 6 rules only on entries that
    // are IN the work list, so they would retire silently. A partial ledger
    // keeps its findings and loses its anchor, exactly as a fail-closed round
    // does.
    // 日本語: 切り詰めたリストは範囲を保証してはならない: 落としたエントリはアンカーした head 以前のコードを参照しており、
    // `sha..HEAD` に範囲を絞った次のラウンドはそれを二度と見ない — Step 6 は作業リストに*ある*エントリしか判定しないので、
    // それらは黙って引退してしまう。部分的な台帳は指摘を残しアンカーを失う。失敗側に倒したラウンドとまったく同じ。
    else if (anchor && ledger.sha && SHA_RE.test(ledger.sha)) {
      // The same-model qualifier travels only beside the anchor it qualifies
      // — and only WHOLE: a truncated id is a prefix, and a prefix can equal
      // a DIFFERENT model's full id, which the gate would then accept past
      // code it never reviewed. A model that does not fit takes the anchor
      // pair with it; recovery degrades to the full diff.
      // 日本語: 同一モデルの修飾子は、修飾するアンカーの横でだけ運ばれる — しかも*丸ごと*のみ: 切り詰めた ID は接頭辞で、
      // 接頭辞は*別の*モデルの完全な ID と一致し得て、関門はそれを、一度もレビューしていないコードを越えて受け入れてしまう。
      // 収まらないモデルはアンカーの組ごと道連れにし、復元は差分全体へ劣化する。
      const model = ledger.model?.trim();
      if (model === undefined || model.length <= LEDGER_MAX_MODEL) {
        payload.sha = ledger.sha;
        if (model) payload.model = model;
      }
    }
    // Unconditional, unlike `sha` above: the ruling that withholds an anchor
    // from a partial list does not extend to a measurement of the diff. ~12
    // bytes against LEDGER_MAX_BYTES, and losing it would silently reset a
    // baseline the next round cannot recompute.
    // 日本語: 上の `sha` と違い無条件: 部分的なリストからアンカーを留保する判断は、差分の測定値には及ばない。
    // LEDGER_MAX_BYTES に対して約 12 バイトで、失うと次のラウンドが再計算できないベースラインを黙ってリセットしてしまう。
    if (Number.isInteger(ledger.src0) && (ledger.src0 as number) > 0) {
      payload.src0 = ledger.src0;
    }
    return `${OPEN}${JSON.stringify(payload).replace(/--/g, '-\\u002d')}${CLOSE}`;
  };
  // Drop from the END until the whole marker fits. Trailing entries are the
  // highest-numbered, which within a round is the order they were written; a
  // ledger short by its tail is still a work list, a marker that pushes the
  // body past the API's limit is no review at all. The count of what went
  // travels with it, because a list the next round reads as complete and
  // silently is not one is the failure this whole module is built against.
  // Both caps count, not just the byte one. `dropped` exists so a truncated
  // list cannot read as complete, and measuring it against `capped` rather than
  // against what came IN made it under-report by exactly the count cap's share:
  // 51 findings in, 24 kept, and it said 26 missing.
  //
  // 日本語
  // マーカー全体が収まるまで*末尾*から落とす。末尾のエントリは番号が最も大きく、ラウンド内では書かれた順。
  // 末尾が欠けた台帳も作業リストのままだが、本文を API の上限を超えさせるマーカーはレビューとして成り立たない。
  // 何を落としたかの数を一緒に運ぶ。次のラウンドが完全と読むのに実はそうでないリストこそ、このモジュール全体が
  // 防ぐために作られた失敗だから。
  // バイト上限だけでなく両方の上限を数える。`dropped` は切り詰めたリストが完全と読まれないために存在し、それを
  // 入力された数ではなく `capped` に対して測ると、件数上限の分だけ過少報告になっていた:
  // 51 件入力・24 件保持で、欠けているのは 26 件と言っていた。
  const total = ledger.findings.length;
  let kept = capped.length;
  let marker = render(capped, total - kept, true, 'both', true);
  if (marker.length > LEDGER_MAX_BYTES) {
    // Between "both volumes" and "no volume" there is a rung worth having:
    // the CARRIED value goes first, this round's own count second. The
    // carried one only gives THIS marker a two-round window; `posted` is
    // the next link in the chain — the value the next compose reads back
    // and stamps as its own `prevPosted` — so shedding them as one unit
    // dropped a count that still fitted, and broke the chain a round
    // earlier than the budget required.
    // 日本語: 「投稿量 2 つとも」と「投稿量なし」の間に価値のある段が 1 つある: *持ち越した*値を先に、このラウンド
    // 自身の数を後に落とす。持ち越した値は*この*マーカーに 2 ラウンドの窓を与えるだけだが、`posted` は連鎖の次の環 —
    // 次の合成が読み戻して自分の `prevPosted` として刻む値 — なので、両者を 1 単位として削ると、まだ収まる数を落とし、
    // 予算が必要とするより 1 ラウンド早く連鎖を壊していた。
    marker = render(capped, total - kept, true, 'posted', true);
  }
  if (marker.length > LEDGER_MAX_BYTES) {
    // The VOLUME sheds first — it is the only thing here that decides
    // nothing, and its absence is a documented, free reading ("not
    // recorded"). Everything below it buys something the next round spends:
    // the anchor scopes that round's diff, and a finding is a ruling it
    // owes. Written unconditionally, ~27 bytes of telemetry could push a
    // marker that fit WITH its anchor over the cap and make the re-render
    // pay with the anchor instead — trading a full-diff re-review for a
    // trend line.
    // 日本語: *投稿量*を最初に削る — ここで何も決めない唯一のものであり、それが無いことは文書化された無害な読み方
    // （「記録なし」）だから。それより下のものはすべて次のラウンドが使う何かを買う: アンカーはそのラウンドの差分範囲を決め、
    // 指摘はそのラウンドが負う判定。無条件に書くと、約 27 バイトのテレメトリが、アンカー付きで収まっていたマーカーを
    // 上限超えに押し出し、再描画がアンカーで代償を払うことになる — 傾向の線 1 本と引き換えに差分全体の再レビューを招く。
    marker = render(capped, total - kept, true, 'none', true);
  }
  if (marker.length > LEDGER_MAX_BYTES) {
    // The closure list sheds next: it feeds the sentinel's advisory note,
    // and losing it costs one round of lineage, while everything below it
    // — the anchor, the work list — is a claim the next round acts on.
    // 日本語: 次に閉じた指摘リストを削る: 番兵の助言の注記に使われるもので、失っても系譜が 1 ラウンド分失われるだけだが、
    // それより下のもの — アンカー、作業リスト — はすべて次のラウンドが行動の根拠にする主張。
    marker = render(capped, total - kept, true, 'none', false);
  }
  if (marker.length > LEDGER_MAX_BYTES) {
    // Shed the anchor PAIR before any finding: `dropped` withholds the pair
    // the moment a finding goes anyway, so the old order paid a ruling from
    // the work list for bytes the pair alone could have paid. The pair shed
    // first keeps the whole work list — recovery degrades to the full diff,
    // which the findings survive — and findings start going only when the
    // anchorless form still exceeds the cap.
    // 日本語: どの指摘よりも先にアンカーの*組*を削る: 指摘が 1 つでも落ちた瞬間に `dropped` が組を留保するので、以前の
    // 順序では、組だけで払えたはずのバイトのために作業リストから判定を払っていた。組を先に削れば作業リスト全体が残り —
    // 復元は差分全体へ劣化し、指摘はそれを生き延びる — アンカーなしの形でも上限を超えるときに初めて指摘を落とし始める。
    marker = render(capped, total - kept, false, 'none', false);
  }
  // 【補足】最後の手段: 収まるまで末尾の指摘を 1 件ずつ落とし、落とした数（total - kept）を dropped として記録する。
  while (marker.length > LEDGER_MAX_BYTES && kept > 0) {
    kept--;
    marker = render(capped.slice(0, kept), total - kept, false, 'none', false);
  }
  return marker;
}

/**
 * Is this a ledger finding this pipeline would admit, against the round the
 * marker (or side file) claims?
 *
 * The ONE admission test. `parseLedger` applies it to a marker recovered from
 * a posted body; `compose-review`'s side-file read applies it to the JSON
 * `pr-context` wrote — the same untrusted shape arriving by a different
 * route. That read restated two of these checks and skipped the rest, which
 * is how a side file written before the id hardening could keep an id the
 * marker path now rejects and publish a round number off it: a reader that
 * trims is only as strict as the admission test in front of it.
 *
 * 日本語
 * これは、マーカー（または補助ファイル）が主張するラウンドに照らして、このパイプラインが受け入れる台帳の指摘か?
 *
 * *唯一の*受け入れテスト。`parseLedger` は投稿済み本文から復元したマーカーにこれを適用し、`compose-review` の補助
 * ファイル読み取りは `pr-context` が書いた JSON にこれを適用する — 同じ信頼できない形が別の経路で届くもの。その読み取りは
 * かつてこのチェックのうち 2 つを再記述し残りを飛ばしていたため、ID の強化前に書かれた補助ファイルが、マーカー経路では
 * 今は拒否される ID を保持し、そこからラウンド番号を公開できてしまった: trim する読み手の厳しさは、その前にある
 * 受け入れテストの厳しさまでしかない。
 * 【補足】戻り値型 `f is LedgerFinding` は型ガード（type predicate）。true を返した後、呼び出し側で f が LedgerFinding 型として扱われる。
 */
export function isLedgerFinding(
  f: unknown,
  markerRound: number,
): f is LedgerFinding {
  const c = f as LedgerFinding | null | undefined;
  if (!c || typeof c.id !== 'string') return false;
  // The WHOLE shape, before anything reads a round out of it. A prefix-only
  // test admitted ids the readers then interpreted differently from the test:
  // every reader downstream trims before matching, so ` R9999-1` failed the
  // untrimmed squat rule that exists to stop it and took full effect
  // everywhere else.
  // 日本語: 何かがそこからラウンドを読む前に、形*全体*を判定する。接頭辞だけのテストは、読み手がテストと異なって
  // 解釈する ID を受け入れていた: 下流の読み手はすべて照合前に trim するので、` R9999-1` はそれを止めるために存在する
  // トリムしない占拠規則に失敗し、それ以外のあらゆる場所で完全に効力を持った。
  if (!LEDGER_ID_SHAPE.test(c.id)) return false;
  // The length cap belongs to the admission test, not only to the two
  // slices: an over-long id admitted here is one the normalizer then CUTS,
  // and a cut id is a different id — the entry silently changes identity
  // between the round that posted it and the round that rules on it.
  // 日本語: 長さの上限は 2 つの slice だけでなく受け入れテストに属する: ここで受け入れた長すぎる ID は正規化処理が
  // *切り*、切った ID は別の ID — エントリは、それを投稿したラウンドとそれを判定するラウンドの間で黙って同一性を変える。
  if (c.id.length > LEDGER_MAX_ID) return false;
  // An id claiming a FUTURE round is a squat, not a finding. The pipeline's
  // own ids obey `id round <= marker round` by construction — a round stamps
  // its new findings `R<round>-<n>` and carries older ids forward — so a
  // legitimate marker can never violate this. A foreign one can, and recovery
  // reads foreign markers: a marker at round N carrying `R<N+1>-*` ids would
  // pre-claim exactly the prefix the next compose stamps, splitting one claim
  // across two ids and renumbering every genuinely new finding past the
  // squatted block.
  //
  // Bounded by the CAP as well as by the claimed round, because the claimed
  // round is not always one the caller clamped: the side file's is whatever
  // was written to it, and an unbounded id round is printed verbatim in a
  // public body ("findings in round 100000000000000000000").
  //
  // 日本語
  // *未来の*ラウンドを主張する ID は指摘ではなく占拠（squat）。パイプライン自身の ID は構造上 `ID のラウンド <= マーカーの
  // ラウンド` を守る — ラウンドは新しい指摘に `R<round>-<n>` を刻み、古い ID を持ち越す — ので、正当なマーカーがこれに
  // 違反することは決してない。外部のものは違反し得て、復元処理は外部のマーカーを読む: ラウンド N のマーカーが
  // `R<N+1>-*` の ID を持つと、次の合成が刻む接頭辞をまさに先取りし、1 つの主張を 2 つの ID に分割し、本当に新しい指摘を
  // すべて占拠されたブロックの後ろへ採番し直させてしまう。
  //
  // 主張されたラウンドだけでなく上限でも制限する。主張されたラウンドが常に呼び出し側で切り詰められたものとは限らないため:
  // 補助ファイルのそれは書かれた値そのままで、上限の無い ID のラウンドは公開の本文にそのまま印字される
  // （"findings in round 100000000000000000000"）。
  // 【補足】`c.id.slice(1).split('-')[0]` は `R12-3` → `12` を取り出す。Number.isSafeInteger で 2^53 未満の整数か確認する。
  const idRound = Number(c.id.slice(1).split('-')[0]);
  if (!Number.isSafeInteger(idRound)) return false;
  // Both ends. Rounds start at 1, so `R0-*` is not an id this pipeline can
  // mint — but it passes the shape, and every reader that turns an id into a
  // round rejects round 0 and then treats the rejection as "no carried id",
  // i.e. as FRESH. Admitted, a re-posted `R0-1` counts as first-time work
  // every round, and the trend narrates divergence at a fully settled steady
  // state forever.
  // 日本語: 両端を制限する。ラウンドは 1 から始まるので `R0-*` はこのパイプラインが生成できる ID ではない — が形は通過し、
  // ID をラウンドに変換するすべての読み手はラウンド 0 を拒否し、その拒否を「持ち越し ID なし」、つまり*新規*として扱う。
  // 受け入れると、再投稿された `R0-1` が毎ラウンド初回の作業として数えられ、完全に落ち着いた定常状態でも傾向は永遠に
  // 発散を語り続ける。
  if (idRound < 1) return false;
  if (idRound > Math.min(markerRound, LEDGER_MAX_ROUND)) return false;
  return (
    (c.sev === 'C' || c.sev === 'S') &&
    typeof c.file === 'string' &&
    typeof c.title === 'string' &&
    (c.line === undefined || Number.isInteger(c.line))
  );
}

/**
 * Is this a closure entry this pipeline would admit, against the round the
 * marker claims? The same rules as the findings, minus the fields a closure
 * does not carry: the caps bind on read as on write, a closure claiming a
 * round past the marker's own is a squat — the marker's round IS the newest
 * state it can describe — and the id obeys the SAME grammar and id-round
 * bounds `isLedgerFinding` applies in this file. Skipping them here let a
 * hand-edited or forged marker plant arbitrary ≤24-char tokens — an empty
 * string, `R9999-1` spelling a round nobody ran, a live link or mention —
 * into the posted advisory and the machine-readable `basis`, through the
 * route whose comment names the planted-marker threat.
 *
 * 日本語
 * これは、マーカーが主張するラウンドに照らして、このパイプラインが受け入れる「閉じた指摘」のエントリか? 規則は指摘と
 * 同じで、閉じた指摘が持たないフィールドを除いたもの: 上限は書き込みと同じく読み取りでも縛り、マーカー自身のラウンドを
 * 超えるラウンドを主張する閉じた指摘は占拠 — マーカーのラウンドこそそれが記述できる最新の状態 — であり、ID はこの
 * ファイルで `isLedgerFinding` が適用するのと*同じ*文法と ID ラウンドの制限に従う。ここでそれらを飛ばしていたため、
 * 手編集や偽造のマーカーが、24 文字以下の任意のトークン — 空文字列、誰も実行していないラウンドを綴る `R9999-1`、
 * 生きたリンクやメンション — を、投稿される助言と機械可読な `basis` に植え付けられた。しかも、コメントが植え付けられた
 * マーカーの脅威を名指ししている経路を通って。
 */
export function isLedgerClosure(
  c: unknown,
  markerRound: number,
): c is LedgerClosure {
  const e = c as LedgerClosure | null | undefined;
  if (
    !e ||
    typeof e !== 'object' ||
    !Number.isInteger(e.r) ||
    e.r < 1 ||
    e.r > markerRound ||
    typeof e.id !== 'string' ||
    e.id.length > LEDGER_MAX_ID ||
    !LEDGER_ID_SHAPE.test(e.id) ||
    typeof e.f !== 'string' ||
    e.f === '' ||
    e.f.length > LEDGER_MAX_FILE
  ) {
    return false;
  }
  const idRound = Number(e.id.slice(1).split('-')[0]);
  if (!Number.isSafeInteger(idRound)) return false;
  if (idRound < 1 || idRound > Math.min(markerRound, LEDGER_MAX_ROUND)) {
    return false;
  }
  // The id must also be OLDER than the closure: a closure at round r
  // records a finding still OPEN in round r-1's work list, so its mint
  // round is strictly below r — equality is only possible at the round cap,
  // where consecutive rounds re-stamp the same `R<cap>-*` space. The mint
  // (compose-review) copies ids out of the recovered work list, so its own
  // output cannot violate this; the cross-check binds the hand-edited and
  // planted routes, where an `idRound >= r` entry seeds the chain join with
  // a generation that never stood open.
  // 日本語: ID は閉じた時点より*古く*なければならない: ラウンド r の閉じた指摘は、ラウンド r-1 の作業リストで依然として
  // 未解決だった指摘を記録するので、その生成ラウンドは厳密に r より小さい — 等しくなり得るのはラウンド上限のときだけで、
  // そこでは連続するラウンドが同じ `R<cap>-*` の空間を刻み直す。生成処理（compose-review）は復元した作業リストから ID を
  // 写すので、自身の出力がこれに違反することはない。この相互チェックが縛るのは手編集や植え付けの経路で、そこでは
  // `idRound >= r` のエントリが、一度も未解決だったことのない世代を連鎖の突き合わせに混入させる。
  return idRound < e.r || e.r >= LEDGER_MAX_ROUND;
}

/**
 * A finding normalised to the caps the serializer writes under. Applied on
 * READ too: the caps are the serializer's contract, and neither a
 * hand-edited marker nor a side file is bound by it.
 *
 * 日本語
 * 直列化処理が書くときの上限に正規化した指摘。*読み取り*でも適用する: 上限は直列化処理の契約であり、手編集の
 * マーカーも補助ファイルもそれに縛られないため。
 */
export function normalizeLedgerFinding(f: LedgerFinding): LedgerFinding {
  // 【補足】`const { k: _k, d: _d, b: _b, ...rest } = f;` は分割代入で k/d/b を取り除き、残りを rest に集める書き方
  // （`_` 接頭辞は未使用変数として lint を通すための慣習）。下で検証済みの値だけを付け直す。
  const { k: _k, d: _d, b: _b, ...rest } = f;
  return {
    ...rest,
    id: canonicalLedgerId(f.id).slice(0, LEDGER_MAX_ID),
    title: f.title.slice(0, LEDGER_MAX_TITLE),
    file: f.file.slice(0, LEDGER_MAX_FILE),
    // Normalised to absent, never used to REJECT the entry. `k` is a
    // clustering hint that decides nothing, and the marker is a
    // cross-environment carrier by design: a later version adding a third
    // kind, a hand edit, or a foreign marker would otherwise make every
    // older CLI drop those findings from the work list — they would owe no
    // Step 6 ruling and retire with nobody ruling on them. Its
    // decides-nothing siblings (`posted`, `prevPosted`, `floor`) are all
    // normalised the same way.
    // 日本語: 「存在しない」に正規化し、エントリを*拒否*するのには決して使わない。`k` は何も決めないクラスタリングの
    // ヒントで、マーカーは設計上環境をまたぐ運び手: そうしないと、3 種類目を追加した後のバージョン、手編集、外部の
    // マーカーのいずれかで、古い CLI はすべてそれらの指摘を作業リストから落とす — それらは Step 6 の判定を必要とせず、
    // 誰も判定しないまま引退してしまう。何も決めない兄弟たち（`posted`、`prevPosted`、`floor`）も同じように正規化される。
    ...(f.k === 1 ? { k: 1 as const } : {}),
    // The axes too: a spelling this version does not know reads as "not
    // classified", which every consumer treats as "posts at any floor".
    // 日本語: 判断軸も同様: このバージョンが知らない綴りは「未分類」と読まれ、すべての利用者はそれを「どの下限でも投稿する」と扱う。
    ...(f.d === 'c' || f.d === 'f' ? { d: f.d } : {}),
    ...(f.b === 'r' || f.b === 'n' ? { b: f.b } : {}),
  };
}

/**
 * Parse the ledger out of a posted review body. Null on absence or ANY
 * malformation — the body is another account's writable surface, and a marker
 * that does not parse contributes nothing rather than throwing.
 *
 * 日本語
 * 投稿されたレビュー本文から台帳を解析する。存在しないか、*どんな*不正でも null — 本文は別アカウントも書ける面であり、
 * 解析できないマーカーは例外を投げず、何も提供しないだけ。
 *
 * 【補足】主な呼び出し元: ../pr-context.ts（前ラウンドの台帳の復元）、../dedup-candidates.ts。解析後のすべての値は「書き込み側と同じ上限・規則」で
 * 再検証され、規則に合わないフィールドは黙って落とす（指摘が落ちた場合は dropped に数え、アンカーを無効にする）。
 */
export function parseLedger(body: string | undefined): Ledger | null {
  if (!body) return null;
  // LAST marker, not the first: an edited or quote-carrying body can hold more
  // than one, and the newest round is the one that describes the current state.
  // 日本語: 最初ではなく*最後の*マーカー: 編集された本文や引用を含む本文は複数持ち得て、現在の状態を記述するのは最新のラウンド。
  const start = body.lastIndexOf(OPEN);
  if (start < 0) return null;
  const end = body.indexOf(CLOSE, start);
  if (end < 0) return null;
  try {
    const raw = JSON.parse(body.slice(start + OPEN.length, end)) as Ledger;
    // 【補足】`as Ledger` は型アサーションで、実行時の検証は行わない。だから直後に v・round・findings を手で検査している。
    // `raw?.v` の `?.` はオプショナルチェーン（raw が null/undefined なら undefined を返し、例外にしない）。
    if (
      raw?.v !== 1 ||
      !Number.isInteger(raw.round) ||
      raw.round < 1 ||
      raw.round > LEDGER_MAX_ROUND
    ) {
      return null;
    }
    if (!Array.isArray(raw.findings)) return null;
    const valid = raw.findings.filter((f): f is LedgerFinding =>
      isLedgerFinding(f, raw.round),
    );
    const findings = valid
      .slice(0, LEDGER_MAX_FINDINGS)
      .map(normalizeLedgerFinding);
    // Clamped through the shared reader like every other number here. It
    // was the one field admitted unbounded, and it is no longer internal:
    // it renders into the model-facing PARTIAL line and publishes the
    // "may be an undercount" caveat, so a forged `1e308` instructs the model
    // to hedge about findings that never existed — and unlike a forged
    // finding, a forged count cannot be re-ruled.
    // 日本語: ここの他のすべての数値と同じく、共有の読み取り関数を通して切り詰める。これは上限なしで受け入れていた唯一の
    // フィールドで、もはや内部用ではない: モデル向けの PARTIAL 行に描画され、「過少計数の可能性あり」の注意書きを公開するので、
    // 偽造された `1e308` はモデルに存在しなかった指摘について言葉を濁すよう指示してしまう — しかも偽造された指摘と違い、
    // 偽造された数は判定し直せない。
    const declared = volumeOf(raw.dropped) ?? 0;
    // The count cap binds on READ as it does on write: valid entries this
    // parser sliced off ARE dropped findings, and a hand-edited marker whose
    // list was truncated here must not read as complete — nor keep an anchor
    // the serializer's own truncation path would have refused to certify.
    // Both losses count, not only the cap's. Entries this parser's own
    // filter rejected are findings the next round will never rule on, and a
    // list short by them must not read as complete — nor keep an anchor the
    // serializer's truncation path would have refused to certify. The
    // filter's share was uncounted while the reasons to reject were few and
    // pipeline-impossible; it is now the larger share, and `dropped` is no
    // longer internal — it publishes the "may be an undercount" caveat.
    // The SUM is clamped, not merely the declared term: `raw.findings.length`
    // is attacker-chosen (a body of ~32,700 single-character invalid entries
    // fits GitHub's limit), and the total is interpolated verbatim into the
    // model-facing PARTIAL line — a forged count instructing the model to
    // hedge about findings that never existed, which unlike a forged finding
    // cannot be re-ruled.
    //
    // 日本語
    // 件数上限は書き込みと同じく*読み取り*でも縛る: この解析処理が切り落とした有効なエントリは落とした指摘*そのもの*であり、
    // リストがここで切り詰められた手編集のマーカーは完全と読まれてはならない — 直列化処理自身の切り詰め経路なら保証を
    // 拒否したはずのアンカーを保持してもならない。
    // 上限の分だけでなく両方の損失を数える。この解析処理自身のフィルタが拒否したエントリは次のラウンドが決して判定しない
    // 指摘であり、それらの分だけ短いリストも完全と読まれてはならず、アンカーを保持してもならない。拒否の理由が少なく
    // パイプラインでは起こり得なかった間はフィルタの分を数えていなかったが、今はそちらが大きな割合を占め、`dropped` は
    // もはや内部用ではない — 「過少計数の可能性あり」の注意書きを公開する。
    // 宣言された項だけでなく*合計*を切り詰める: `raw.findings.length` は攻撃者が選べる（1 文字の無効エントリ約 32,700 個の
    // 本文が GitHub の上限に収まる）うえ、合計はモデル向けの PARTIAL 行にそのまま埋め込まれる — 存在しなかった指摘に
    // ついて言葉を濁すようモデルに指示する偽造された数は、偽造された指摘と違って判定し直せない。
    // 【補足】`|| undefined` で 0 を undefined に変換し、「落とした指摘なし」をフィールドの不在で表す。
    const rejected = raw.findings.length - valid.length;
    const dropped =
      volumeOf(declared + rejected + (valid.length - findings.length)) ||
      undefined;
    const sha =
      // Normalised on READ as the serializer holds on WRITE: a hand-edited
      // marker carrying both `dropped` and `sha` would certify a range its
      // own work list admits is partial.
      // 日本語: 直列化処理が*書き込み*で守るのと同じく*読み取り*でも正規化する: `dropped` と `sha` の両方を持つ手編集の
      // マーカーは、自身の作業リストが部分的だと認めている範囲を保証してしまう。
      typeof raw.sha === 'string' && SHA_RE.test(raw.sha) && !dropped
        ? raw.sha
        : undefined;
    const rawModel = typeof raw.model === 'string' ? raw.model.trim() : '';
    const model =
      // Anchored-only on READ as on WRITE: a model beside no surviving sha
      // qualifies no range, and a hand-edited marker must not make it look
      // as if it did. Whole or not at all here too: an over-cap model is one
      // the serializer would never have written — drop it, and the gate
      // reads the absence as a mismatch.
      // 日本語: 書き込みと同じく読み取りでもアンカー付きのときだけ: 生き残った sha の横に無いモデルはどの範囲も修飾せず、
      // 手編集のマーカーがそうであるかのように見せてはならない。ここでも丸ごとか無しか: 上限を超えるモデルは直列化処理が
      // 決して書かなかったもの — 落とせば、関門はその不在を不一致と読む。
      sha && rawModel !== '' && rawModel.length <= LEDGER_MAX_MODEL
        ? rawModel
        : undefined;
    // Survives truncation on read as it does on write — a partial list still
    // measured the same diff. Anything that is not a positive integer is
    // dropped, so a garbled baseline degrades to "unknown" (silence) rather
    // than to a number that would read as no growth.
    // 日本語: 書き込みと同じく読み取りでも切り詰めを生き延びる — 部分的なリストも同じ差分を測っている。正の整数で
    // ないものはすべて落とすので、壊れたベースラインは成長なしと読まれる数値ではなく「不明」（沈黙）に劣化する。
    const src0 =
      Number.isInteger(raw.src0) && (raw.src0 as number) > 0
        ? (raw.src0 as number)
        : undefined;
    // The volume fields are normalised on READ exactly as they are bounded
    // on write, and independently of `dropped`: they qualify no range, so a
    // truncated work list has no bearing on them. A shape the serializer
    // would not have written (a float, a negative, a string) simply does not
    // survive — the trend loses a point, which is the whole cost of a field
    // no gate reads.
    // 日本語: 投稿量フィールドは書き込みで制限するのとまったく同じく読み取りで正規化し、`dropped` とは独立: どの範囲も
    // 修飾しないので、切り詰めた作業リストは関係ない。直列化処理が書かなかったであろう形（小数、負数、文字列）は単に
    // 生き残らない — 傾向が点を 1 つ失うだけで、それがどの関門も読まないフィールドのコストのすべて。
    const posted = volumeOf(raw.posted);
    const prevPosted = volumeOf(raw.prevPosted);
    // The streak survives a truncated work list for the same reason the
    // volumes do — it qualifies no range — and it is the field the
    // non-convergence rule reads. Clamped on read as on write; a shape
    // the serializer would not have written does not survive. Clamped to
    // the marker's own ROUND too:
    // the streak counts rounds INSIDE the round it rides, and the pipeline's
    // own writes advance it at most once per round, so a legitimate marker
    // can never carry more counted rounds than rounds it claims. The marker
    // body is any GitHub user's writable surface, and an unclamped streak
    // inflates the posted ordinal ("the 10000th round…") past everything the
    // pull request ever ran. Same invariant the finding-id filter enforces
    // above: a claim about rounds that did not exist is not read.
    //
    // 日本語
    // 連続記録は投稿量と同じ理由で切り詰めた作業リストを生き延びる — どの範囲も修飾しない — うえ、非収束の規則が読む
    // フィールド。書き込みと同じく読み取りでも切り詰め、直列化処理が書かなかったであろう形は生き残らない。マーカー自身の
    // *ラウンド*でも切り詰める: 連続記録はそれが載るラウンドの*内側*のラウンドを数え、パイプライン自身の書き込みは
    // ラウンドごとに高々 1 つしか進めないので、正当なマーカーは主張するラウンド数より多くの数えたラウンドを持てない。
    // マーカーの本文は GitHub のどのユーザーでも書ける面であり、切り詰めない連続記録は投稿される序数（「10000 回目の
    // ラウンド…」）を、プルリクエストが実際に実行したすべてを超えて膨らませる。上の指摘 ID フィルタが強制するのと
    // 同じ不変条件: 存在しなかったラウンドについての主張は読まない。
    const churnRounds = Math.min(streakOf(raw.churnRounds) ?? 0, raw.round);
    // Same read for the floor trigger's streak — with the honest-maximum
    // clamp `prevLedgerFacts` applies on the other route into the trigger:
    // the signal that advances the streak gates on round >= 3, so at round
    // N no honest marker carries more than N - 2, and a planted one
    // claiming more would engage the floor off rounds the signal could
    // never have measured.
    // 日本語: 下限の発動用の連続記録も同じ読み方 — 発動への別経路で `prevLedgerFacts` が適用する「正直な最大値」の
    // 切り詰め付き: 連続記録を進める信号は round >= 3 を条件にするので、ラウンド N の正直なマーカーは N - 2 を超えて
    // 持たず、それ以上を主張する植え付けのマーカーは、信号が決して測定できなかったラウンドを根拠に下限を有効にしてしまう。
    const flatRounds = Math.min(
      streakOf(raw.flatRounds) ?? 0,
      Math.max(raw.round - 2, 0),
    );
    // The floor qualifies `posted`, so it survives only beside it: a floor
    // alone would let a later round compare postures across rounds whose
    // volumes it does not have, which is not a comparison anyone can act on.
    // 日本語: 下限は `posted` を修飾するので、その横でだけ生き残る: 下限だけだと、後のラウンドが投稿量を持たないラウンド間で
    // 姿勢を比較できてしまい、それは誰も行動の根拠にできる比較ではない。
    const floor =
      posted !== undefined && (raw.floor === 'c' || raw.floor === 'o')
        ? raw.floor
        : undefined;
    // Bounded by the total it is a part of: a "fresh" count exceeding the
    // round's whole output is not a count of anything, and a forged one
    // would let a marker's trend beat a real one's.
    // 日本語: それが一部をなす合計で制限する: ラウンドの出力全体を超える「新規」件数は何の数でもなく、偽造されたものは
    // あるマーカーの傾向を本物のものより良く見せてしまう。
    const freshRaw = posted === undefined ? undefined : volumeOf(raw.fresh);
    const fresh =
      freshRaw !== undefined && posted !== undefined && freshRaw <= posted
        ? freshRaw
        : undefined;
    // The closure history, validated like the findings: the caps and the
    // round bind on read as on write. No `dropped` counterpart — closures
    // certify nothing, so a truncated history has no completeness claim to
    // protect, and the sentinel reads absence as silence either way.
    // 日本語: 閉じた指摘の履歴は指摘と同様に検証する: 上限とラウンドは書き込みと同じく読み取りでも縛る。`dropped` に
    // 相当するものは無い — 閉じた指摘は何も保証しないので、切り詰めた履歴には守るべき完全性の主張が無く、番兵は
    // いずれにせよ不在を沈黙と読む。
    const closed = (Array.isArray(raw.closed) ? raw.closed : [])
      .filter((c): c is LedgerClosure => isLedgerClosure(c, raw.round))
      .slice(-LEDGER_MAX_CLOSED);
    // `rec` is deliberately NOT recovered — write-only telemetry for the
    // workflow consumer, per the field's own note: every round re-derives
    // its own codes, and reading a prior round's back would hand this
    // account a value another account's writable surface controls.
    // 日本語: `rec` は意図的に復元*しない* — フィールド自身の注記のとおり、ワークフロー利用者向けの書き込み専用テレメトリ:
    // 各ラウンドは自分のコードを導き直し、前のラウンドのものを読み戻すと、別アカウントが書ける面が制御する値をこの
    // アカウントに渡すことになる。
    return {
      v: 1,
      round: raw.round,
      findings,
      ...(closed.length > 0 ? { closed } : {}),
      ...(dropped ? { dropped } : {}),
      ...(sha ? { sha } : {}),
      ...(model ? { model } : {}),
      ...(src0 ? { src0 } : {}),
      ...(posted === undefined ? {} : { posted }),
      ...(prevPosted === undefined ? {} : { prevPosted }),
      ...(churnRounds === 0 ? {} : { churnRounds }),
      ...(flatRounds === 0 ? {} : { flatRounds }),
      ...(floor === undefined ? {} : { floor }),
      ...(fresh === undefined ? {} : { fresh }),
    };
  } catch {
    return null;
  }
}

/**
 * Strip the marker from a body about to be rendered for a model — the JSON
 * blob is noise there; the parsed copy travels separately.
 *
 * EVERY marker, not the first. `parseLedger` deliberately reads the LAST one
 * because an edited or quote-carrying body can hold more than one, so a
 * stripper that removed only the first left exactly the marker the parser
 * trusts sitting in the model-facing prose — and left a canonical LGTM
 * unmatched by its `^…$`-anchored filter, which is the no-op-round noise the
 * filter exists to remove.
 *
 * 日本語
 * モデル向けに描画しようとしている本文からマーカーを取り除く — そこでは JSON の塊は雑音であり、解析済みの写しは別に運ばれる。
 *
 * 最初のものだけでなく*すべての*マーカー。`parseLedger` は、編集された本文や引用を含む本文が複数持ち得るため意図的に
 * *最後の*ものを読むので、最初のものだけを取り除く処理は、解析処理が信頼するまさにそのマーカーをモデル向けの文章に
 * 残してしまい — さらに定型の LGTM を `^…$` で固定したフィルタに一致させなくしていた。それはそのフィルタが取り除くために
 * 存在する、何もしないラウンドの雑音。
 * 【補足】実装は先頭から `indexOf(OPEN)` で開始を探し、そこから最初の ` -->` までを取り除く処理を、開始が見つからなく
 * なるまで繰り返す。md-field.ts の stripCommentGrammar の説明（「最初に見つかった `<!-- qwen-review-ledger` を採用する」）は、
 * この 1 回分の除去が先頭側の開始から始まることを指しており、実装と矛盾しない。何か除去したときだけ結果を trim() する。
 */
export function stripLedgerMarker(body: string): string {
  let out = body;
  for (;;) {
    const start = out.indexOf(OPEN);
    if (start < 0) break;
    const end = out.indexOf(CLOSE, start);
    // An unterminated marker is not a marker: leave the tail alone rather than
    // truncating a body at a stray `<!-- qwen-review-ledger`.
    // 日本語: 終端の無いマーカーはマーカーではない: 迷い込んだ `<!-- qwen-review-ledger` で本文を切り詰めるのではなく、
    // 残りをそのままにする。
    if (end < 0) break;
    out = out.slice(0, start) + out.slice(end + CLOSE.length);
  }
  return out === body ? body : out.trim();
}
