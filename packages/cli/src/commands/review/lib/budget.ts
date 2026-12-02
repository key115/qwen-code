/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// How much review this diff is worth — derived from its size, recorded in the
// plan, read by everyone.
//
// The roster answers *which dimensions* a review owes and is deliberately
// size-blind: security is owed on a four-line diff exactly as on a four-hundred
// one. What the roster does not answer is *how much walking* the size-elastic
// parts of the run should do — the low tier's angle rotation, the optional
// domain specialists, the verifier's shard width. Those were flat constants, and
// a flat constant is wrong at both ends: seven inline walks over a nine-line
// typo fix is six walks of nothing, and "up to 2 specialists when a domain
// dominates" invites a domain-dominance ruling on a diff far too small to have
// one.
//
// Two properties, both borrowed from how `effort` already works here:
//
//  1. **It lives in the plan, not in a flag.** A budget the caller passes is a
//     budget the caller can inflate — and every reader (the orchestrator running
//     the angles, anything that later checks what was owed) must see the same
//     number, or they disagree about what the run promised.
//
//  2. **It never scales a *dimension* away.** Everything below tunes how much
//     the elastic parts do. No arm of it can drop a required agent: that is the
//     roster's job, the roster reads `effort`, and a size input must not become
//     a back door into shrinking coverage.
//
// 日本語
// この差分にどれだけのレビュー量を割くべきか — 差分サイズから導出し、プラン（plan）に記録し、
// 全員が同じ値を読む。
//
// ロスター（roster）は「どの観点（dimension）のレビューが必要か」を決めるもので、意図的に
// サイズを見ない。4 行の差分でも 400 行の差分でもセキュリティ観点は同じく必要である。
// ロスターが答えないのは、実行のうちサイズに応じて伸縮する部分が「どれだけ歩き回るべきか」
// — low ティアの観点（angle）ローテーション、任意のドメイン専門家エージェント、検証役の
// シャード幅 — である。以前これらは固定定数だったが、固定定数は両端で間違う。9 行の誤字修正に
// 7 回のインライン走査をすれば 6 回は空振りであり、「ドメインが支配的なら最大 2 名の専門家」は、
// 支配的ドメインなど持ちようがない小さな差分にまで支配性の判定を促してしまう。
//
// 2 つの性質は、ここで既に `effort` が採っている方式を借りている:
//
//  1. **フラグではなくプランに置く。** 呼び出し側が渡せる予算は呼び出し側が水増しできる予算
//     である。また全ての読み手（観点を実行するオーケストレーター、後から何が必要だったかを
//     確認する処理）は同じ数値を見なければならない。さもないと実行が何を約束したかで食い違う。
//
//  2. **観点（dimension）そのものを削ることは決してない。** 以下はすべて伸縮部分の作業量を
//     調整するだけで、必須エージェントを落とす分岐はない。それはロスターの役目であり、ロスターは
//     `effort` を読む。サイズ入力がカバレッジ縮小の裏口になってはならない。

// 【補足】このファイルの役割: `/review` コマンドの「レビュー予算」を差分サイズから算出する純粋関数群。
// - reviewBudget(): low ティアの観点数・専門家エージェント上限・検証シャード幅・ツール呼び出し上限・
//   逆監査（reverse audit）ラウンド上限をまとめた ReviewBudget を返す。lib/report.ts がプラン作成時に呼び、
//   結果はプランの `budget` フィールドに保存される。
// - isTerritoryFanOut()/sizeTier()/reverseAuditRoundTier(): 差分サイズによるトポロジー判定
//   （3A=観点ごとのファンアウト、3B=領域ごとのファンアウト、huge=巨大差分）。roster.ts・deadline.ts が読む。
// - reverseAuditRoundCap()/launchToolBudget(): agent-prompt.ts がエージェント起動時にプランから上限を読み直す
//   （reverseAuditRoundCap() は lib/retirement.ts も使う）。
// - budgetGapDisclosures()/stripBudgetGapLines(): エージェント出力中の「Budget gap: …」行（予算切れで
//   できなかった確認の申告）を解析する。lib/coverage.ts・lib/retirement.ts が使う。
// このモジュールは意図的に import を持たない（循環参照を避け、どこからでも読めるようにするため）。

/** The size inputs the budget is derived from. （予算算出の元になるサイズ入力。） */
export interface BudgetInput {
  /**
   * Diff lines in `source` files — the same number the topology gate turns on,
   * and for the same reason: test and prose lines inflate a diff without adding
   * anything for a reviewer to get wrong.
   *
   * 日本語
   * ソースファイルの差分行数。トポロジー判定ゲートが使うのと同じ数値で、理由も同じ:
   * テストや文章の行は差分を膨らませるが、レビュアーが見落とし得るものを増やさない。
   */
  srcDiffLines: number;
  /** Total diff lines, including tests, prose and generated files. （テスト・文章・生成ファイルを含む差分の総行数。） */
  diffLines: number;
  /** Number of changed files represented in the diff plan. （差分プランに含まれる変更ファイル数。） */
  changedFiles: number;
}

/**
 * The two facts about the machine that the round cap depends on.
 *
 * Both are resolved by the capture command and passed in rather than read
 * here: this module has no imports, and a budget that loaded settings or
 * inspected `process.env` would make every caller's tests depend on the
 * machine they run on. They arrive together because they answer the same
 * question from two sides — how many reverse-audit rounds this plan may run.
 *
 * 日本語
 * ラウンド上限が依存する、実行マシン側の 2 つの事実。
 *
 * どちらもキャプチャコマンドが解決して引数で渡し、ここでは読み取らない。このモジュールは
 * import を持たず、もし予算計算が設定を読み込んだり `process.env` を調べたりすると、全呼び出し元の
 * テストが実行マシンに依存してしまう。2 つが一緒に渡されるのは、同じ問い — このプランが逆監査を
 * 何ラウンド回してよいか — に両側から答えるものだからである。
 */
export interface BudgetContext {
  /**
   * The standing `review.reverseAuditRounds` setting, when the operator set a
   * usable one — a settings value, not an environment one. It can only lower
   * the round tier; see `cappedRoundTier`.
   *
   * 日本語
   * オペレーターが有効な値を設定している場合の `review.reverseAuditRounds` 設定値（環境変数ではなく
   * 設定ファイルの値）。ラウンドティアを下げることしかできない。`cappedRoundTier` を参照。
   */
  operatorRoundCap?: number;
  /**
   * Does this run have an EXPLICIT clock — `QWEN_REVIEW_DEADLINE_EPOCH` set
   * to something the gates will honour, or a `--deadline <minutes>` the
   * capture recorded? This decides whether the huge tier's finishability
   * reduction applies at all; see `HUGE_REVERSE_AUDIT_ROUNDS`. The DEFAULT
   * wall a capture writes on its own (lib/deadline.ts) is deliberately not
   * one: it is a liveness bound the round gate enforces, not a kill the
   * reduction was sized against, and it must not cut a healthy local run's
   * recall at plan time. `hasReviewDeadline` answers this question.
   *
   * 日本語
   * この実行に「明示的な」時計があるか — ゲートが尊重する値の `QWEN_REVIEW_DEADLINE_EPOCH`、
   * またはキャプチャが記録した `--deadline <分>` のいずれか。huge ティアの「完走可能性のための削減」を
   * 適用するかどうかを決める（`HUGE_REVERSE_AUDIT_ROUNDS` 参照）。キャプチャが自前で書き込む既定の
   * 期限（lib/deadline.ts）は意図的にこれに含めない。それはラウンドゲートが強制する生存性
   * （liveness）の上限であって、削減の根拠となった強制終了ではなく、健全なローカル実行の再現率
   * （recall）をプラン作成時に削ってはならないからである。この問いには `hasReviewDeadline` が答える。
   */
  hasDeadline?: boolean;
  /**
   * The capture command's incremental ruling, when it made one — so the
   * recorded round cap reads the SAME topology the fix-audit posture flips
   * (`isFixAuditRound`), instead of stamping the small tier's ten rounds on
   * a plan whose builder will enforce the territory tier's five.
   *
   * 日本語
   * キャプチャコマンドが下した増分（incremental）判定（あれば）。これにより、記録されるラウンド上限が
   * 修正監査（fix-audit）姿勢が切り替えるのと「同じ」トポロジーを読む（`isFixAuditRound`）。
   * そうしないと、ビルダーが領域ティアの 5 を強制するプランに small ティアの 10 ラウンドを
   * 記録してしまう。
   */
  incremental?: unknown;
}

// 【補足】reviewBudget() の戻り値。プランの `budget` フィールドとして JSON 保存され、
// agent-prompt.ts（エージェントへの指示書生成。`report.budget?.agentToolBudget` を読む）や
// 本ファイルの reverseAuditRoundCap()（`budget.reverseAuditRounds` を読む）が読み返す。
export interface ReviewBudget {
  /**
   * How many of the low tier's directed angles to walk (Step 3C, A–F).
   *
   * Always at least 3, because the three that are always worth walking are the
   * ones defined by *how they walk* rather than by a topic — line-by-line,
   * removed behaviour, and the language's own pitfalls — and each is answerable
   * on a diff of any size. The rest earn their turn as there is more to see.
   *
   * 日本語
   * low ティアで走査する指向性観点（Step 3C の A〜F）の数。
   *
   * 常に 3 以上。常に走査する価値のある 3 つは、トピックではなく「どう走査するか」で定義される
   * もの — 1 行ずつ読む、削除された振る舞い、その言語特有の落とし穴 — であり、どれもどんなサイズの
   * 差分にも適用できる。残りは見るべきものが増えるにつれて順番が回ってくる。
   */
  inlineAngles: number;
  /**
   * Candidate count below which low effort owes one deterministic re-pass.
   *
   * This is a stopping signal, not a finding quota: a clean diff may still
   * report nothing after the re-pass. Capping it by the number of changed
   * files keeps a one-file fix from being pressured to invent four findings.
   *
   * 日本語
   * 指摘候補数がこれを下回ったら、low effort では決定的な再走査（re-pass）を 1 回行う義務がある。
   *
   * これは停止シグナルであって指摘のノルマではない。きれいな差分なら再走査後も何も報告しなくてよい。
   * 変更ファイル数で上限を掛けることで、1 ファイルの修正に 4 件の指摘をでっち上げる圧力をかけない。
   */
  candidateFloor: number;
  /**
   * Does the low tier's gap sweep run?
   *
   * The sweep re-reads the diff as a fresh reviewer holding the deduplicated
   * list, hunting only for what is not on it. On a diff small enough to hold
   * entirely in view, a second reader of the same few hunks is the same reader:
   * there is no "what did the first pass not get to" when the first pass got to
   * all of it.
   *
   * 日本語
   * low ティアの「隙間掃除（gap sweep）」を実行するか。
   *
   * sweep は重複排除済みの指摘一覧を持った新しいレビュアーとして差分を読み直し、一覧に無いものだけを
   * 探す。全体を一度に視野に収められる小さな差分では、同じ数ハンクを読む 2 人目は 1 人目と同じである。
   * 1 回目で全部を見たなら「1 回目が手を付けられなかった部分」は存在しない。
   */
  sweep: boolean;
  /**
   * The cap on Agent 8 diff-specialized finders (high effort only).
   *
   * Zero below the floor, and that is the substantive half of this field. A
   * specialist is launched when "one domain dominates the diff", which is a
   * judgement — and a judgement made about forty lines will find a dominant
   * domain every time, because forty lines are usually all one thing. Dominance
   * is only meaningful once there is enough code for a diff to have been about
   * several things and not be.
   *
   * 日本語
   * Agent 8（差分特化の専門家ファインダー）の起動数上限（high effort のみ）。
   *
   * 下限未満ではゼロであり、これがこのフィールドの本質的な半分である。専門家は「1 つのドメインが
   * 差分を支配している」ときに起動されるが、それは判断であり、40 行についての判断は毎回支配的ドメインを
   * 見つけてしまう（40 行はたいてい 1 つのことしかしていないため）。支配性は、差分が複数のことに
   * 関わり得るだけのコード量があって初めて意味を持つ。
   */
  specialistCap: number;
  /**
   * Findings per Step 4 verification agent — `ceil(N / verifyShard)` agents.
   *
   * Flat by design; it is here so the number has one home rather than being
   * re-stated in the skill's prose and in whatever reads it. It is a property of
   * how much a verifier can re-trace before its quality collapses on the tail of
   * its list, which is a fact about the verifier and not about the diff.
   *
   * 日本語
   * Step 4 の検証エージェント 1 体あたりの指摘数 — 検証エージェントは `ceil(N / verifyShard)` 体。
   *
   * 意図的に固定値。スキルの文章とそれを読む側で別々に書かれないよう、数値の置き場所を 1 つにする
   * ためにここにある。検証役が一覧の後半で品質を落とさずに追跡し直せる量の性質であり、差分ではなく
   * 検証役についての事実である。
   */
  verifyShard: number;
  /**
   * Soft tool-call ceiling baked into every finder/auditor brief — not the
   * verifier, whose load `verifyShard` already governs, and not Build & Test,
   * whose calls are deterministic commands.
   *
   * A fan-out wave's wall clock is its slowest agent, and the slowest agent
   * is reliably a wanderer: two measured runs of the SAME 14-agent wave took
   * 11.7 and 41 minutes, the difference being individual agents spending
   * 40-100 model calls exploring the tree, while healthy agents on
   * comparable diffs settle in the 25-45 range. The ceiling is SOFT: the
   * brief tells the agent to stop exploring at the budget, write its
   * findings from the evidence in hand, and disclose what it did not get to
   * — a disclosed gap feeds the whiff and receipt machinery; an undisclosed
   * crawl only feeds the wall clock.
   *
   * 日本語
   * すべてのファインダー/監査役の指示書（brief）に埋め込む、ツール呼び出し回数のソフト上限。
   * 検証役（負荷は `verifyShard` が制御）と Build & Test（呼び出しは決定的なコマンド）には適用しない。
   *
   * ファンアウトの 1 波の所要時間は最も遅いエージェントで決まり、最も遅いのは決まって「迷子」の
   * エージェントである。同じ 14 エージェントの波を 2 回測ったところ 11.7 分と 41 分で、差は個々の
   * エージェントがツリー探索に 40〜100 回のモデル呼び出しを費やしたことによる。同程度の差分で健全な
   * エージェントは 25〜45 回に収まる。上限はソフトである: 指示書はエージェントに、予算に達したら
   * 探索をやめ、手元の証拠から指摘を書き、手が回らなかったものを申告するよう伝える。申告された隙間は
   * whiff/receipt の仕組みに流れるが、申告されない這い回りは所要時間を増やすだけである。
   */
  agentToolBudget: number;
  /**
   * The reverse-audit loop's round cap, **one value per topology**
   * (`reverseAuditRoundTier`): `SMALL_REVERSE_AUDIT_ROUNDS` on a 3A diff,
   * `LARGE_REVERSE_AUDIT_ROUNDS` on a 3B one, and a reduced
   * `HUGE_REVERSE_AUDIT_ROUNDS` for a diff large enough that the full loop
   * cannot finish inside any budget.
   *
   * A reverse-audit round re-reads the diff against a growing findings
   * list, so its cost scales with the diff — one auditor on 3A, one per
   * non-retired chunk on 3B, and ~90 minutes a round on a 4,000-line PR,
   * where five rounds alone (450 min) exceed the six-hour CI ceiling before
   * the fan-out and tail are even counted. That spread is why this is not
   * one number: the same cap cannot price a single agent and a 19-way
   * fan-out. In a time-budgeted CI run the deadline gate already refuses a
   * round that will not fit; this static cap is the belt it works under.
   * A local run has a wall too — the plan's default (`lib/deadline.ts`) —
   * but that wall is a liveness bound sized ABOVE what a healthy run at this
   * cap spends, so on such a run the cap is still what ends a loop that has
   * NOT converged by the cap round, and the huge tier's reduction does not apply: the
   * reduction answers a ceiling the run must fit inside, and a default wall
   * is not one, so a huge diff without an explicit clock reads the 3B tier.
   * Where an explicit deadline does exist the huge tier is reduced to
   * three, not two — not because two cannot converge (the all-dry
   * rounds-1-and-2 shape reaches CONVERGED at the round-3 build under any
   * cap of two or more, since the convergence check runs before the cap
   * gate) but to buy hot chunks one extra audit round before the cap.
   *
   * The budget tunes how many rounds the loop runs, never whether it runs:
   * the reverse audit is a dimension of the high-effort contract. What the CLI
   * writes here is a tier value, or — when the operator set a
   * `review.reverseAuditRounds` ceiling below it — that ceiling.
   *
   * 日本語
   * 逆監査（reverse audit）ループのラウンド上限。**トポロジーごとに 1 つの値**
   * （`reverseAuditRoundTier`）: 3A 差分では `SMALL_REVERSE_AUDIT_ROUNDS`、3B では
   * `LARGE_REVERSE_AUDIT_ROUNDS`、完全なループがどんな予算内にも終わらないほど大きな差分では
   * 削減された `HUGE_REVERSE_AUDIT_ROUNDS`。
   *
   * 逆監査の 1 ラウンドは、増えていく指摘一覧に照らして差分を読み直すので、コストは差分に比例する。
   * 3A では監査役 1 体、3B では退役していないチャンクごとに 1 体、4,000 行の PR では 1 ラウンド約 90 分で、
   * 5 ラウンドだけで（450 分）ファンアウトや後処理を数える前に CI の 6 時間上限を超える。この開きが
   * 1 つの数値にしない理由である: 同じ上限で 1 エージェントと 19 並列のファンアウトを値付けできない。
   * 時間予算付きの CI 実行では、収まらないラウンドは期限ゲートが既に拒否する。この静的上限はその下の
   * 安全帯（belt）である。ローカル実行にも期限 — プランの既定値（`lib/deadline.ts`）— はあるが、
   * それはこの上限での健全な実行が費やす時間より「上」に設定された生存性の上限なので、ローカルでは
   * 上限ラウンドまでに収束しなかったループを止めるのは依然としてこの上限であり、huge ティアの削減は
   * 適用されない。削減は実行が収まらなければならない天井への対応であり、既定の期限はそうではない
   * ため、明示的な時計の無い巨大差分は 3B ティアとして読む。明示的な期限がある場合 huge ティアは
   * 2 ではなく 3 に削減される — 2 で収束できないからではなく（全ラウンド空振りの 1・2 ラウンド目の形は、
   * 収束チェックが上限ゲートより先に走るので、上限 2 以上なら 3 ラウンド目のビルド時に CONVERGED に
   * 達する）、ホットなチャンクに上限到達前の追加監査ラウンドを 1 回与えるためである。
   *
   * 予算はループを何ラウンド回すかを調整するだけで、回すかどうかは決めない: 逆監査は high effort の
   * 契約の一観点である。CLI がここに書くのはティアの値か、オペレーターがそれより低い
   * `review.reverseAuditRounds` 上限を設定していればその上限である。
   */
  reverseAuditRounds: number;
}

/**
 * Below this many source lines, a diff is small enough that a second pass over
 * it is the first pass again.
 *
 * 日本語
 * ソース行数がこれ未満の差分は小さく、2 回目の走査は 1 回目の繰り返しにしかならない。
 */
const SWEEP_FLOOR = 25;

/**
 * The reverse-audit round cap for a **3A** diff (SKILL.md Step 5's "stop at
 * the plan's `reverseAuditRounds` cap").
 *
 * Ten, because on 3A a round is **one auditor reading the whole diff** — the
 * marginal round is a single agent on a diff small enough to hold in one
 * context, against a whole review of 17-28 calls (17-23 before this tier, so
 * the five extra rounds are five calls). Five was never a 3A price:
 * it is the 3B arithmetic (`rounds × chunks`) applied to a topology where
 * that arithmetic does not hold, and it stopped loops that were still
 * confirming Criticals for a saving of ~5 calls. The loop's real terminator
 * is two consecutive dry rounds; every cap here is the belt under it.
 *
 * 日本語
 * **3A** 差分の逆監査ラウンド上限（SKILL.md Step 5 の「プランの `reverseAuditRounds` 上限で止める」）。
 *
 * 10 とする理由: 3A では 1 ラウンドが**差分全体を読む監査役 1 体**であり、追加ラウンドは 1 コンテキストに
 * 収まる小さな差分に対する 1 エージェントにすぎず、レビュー全体の 17〜28 呼び出し（このティア導入前は
 * 17〜23 なので、追加 5 ラウンドは 5 呼び出し）に比べて安い。5 は 3A の値段だったことはない: それは
 * 3B の計算（`ラウンド数 × チャンク数`）を当てはまらないトポロジーに適用したもので、まだ Critical を
 * 確認し続けていたループを約 5 呼び出しの節約のために止めていた。ループの本当の終了条件は 2 回連続の
 * 空振りラウンドであり、ここの上限はすべてその下の安全帯である。
 */
export const SMALL_REVERSE_AUDIT_ROUNDS = 10;

/**
 * The reverse-audit round cap for a **3B** diff — the historical value, and
 * still the right one where a round costs one auditor per non-retired chunk
 * (`19 × 5 = 95` on PR #6457's shape, before retirement trims the odd
 * rounds). `compose-review` imports it directly as the cap it names when a
 * stop marker arrives without one.
 *
 * 日本語
 * **3B** 差分の逆監査ラウンド上限 — 従来からの値であり、1 ラウンドが退役していないチャンクごとに
 * 監査役 1 体のコストになる場合には今も正しい値（PR #6457 の形では退役で奇数ラウンドが削られる前で
 * `19 × 5 = 95`）。`compose-review` は、上限値を伴わない停止マーカーが届いたときに表示する上限として
 * これを直接 import する。
 */
export const LARGE_REVERSE_AUDIT_ROUNDS = 5;

/**
 * The reduced cap for a huge diff — three, one audit round above the
 * convergence floor of two, spent on hot chunks before the cap stops the
 * loop. Not a convergability minimum: the all-dry rounds-1-and-2 shape
 * reaches CONVERGED under any cap of two or more, because the reverse
 * audit's convergence check runs before the round-cap gate.
 *
 * **Applied only when the run has an EXPLICIT deadline** — the CI epoch or
 * `--deadline <minutes>`, never the plan's default wall. This is not a claim that a
 * huge diff converges sooner — it plainly does not; it has more defects and
 * more territory, and on the recall axis it deserves MORE rounds than a small
 * one, not fewer. It is a claim about a wall: five ~90-minute rounds do not
 * fit a six-hour CI ceiling, and a review killed mid-flight posts nothing at
 * all, so three rounds reported beat five rounds lost (measured; DESIGN.md —
 * The six-hour timeouts). Where no such ceiling exists — a local run with
 * no `QWEN_REVIEW_DEADLINE_EPOCH` and no flag, whose only wall is the
 * plan's default, sized above a healthy run rather than below it — the
 * premise is absent and so is the reduction: a huge diff is then just a
 * large 3B diff and gets the 3B tier.
 * Trading recall away to fit a ceiling that is not there is a pure loss, and
 * the tier this reduction cuts from is the one where recall matters most.
 *
 * 日本語
 * 巨大差分向けに削減した上限 — 3。収束の下限 2 より 1 ラウンド多く、上限でループが止まる前に
 * ホットなチャンクへ使われる。収束可能性のための最小値ではない: 逆監査の収束チェックはラウンド上限
 * ゲートより先に走るため、全空振りの 1・2 ラウンド目の形は上限 2 以上なら CONVERGED に達する。
 *
 * **実行に「明示的な」期限がある場合にのみ適用する** — CI のエポックまたは `--deadline <分>` であり、
 * プランの既定期限は含まない。巨大差分の方が早く収束するという主張ではない — 明らかにそうではなく、
 * 欠陥も領域も多いので、再現率の観点では小さい差分より「多い」ラウンドに値する。これは壁（時間の天井）
 * についての主張である: 約 90 分のラウンド 5 回は CI の 6 時間上限に収まらず、途中で強制終了された
 * レビューは何も投稿しない。だから報告される 3 ラウンドは失われる 5 ラウンドに勝る（実測。DESIGN.md
 * — The six-hour timeouts）。そのような天井が無い場合 — `QWEN_REVIEW_DEADLINE_EPOCH` もフラグも無く、
 * 唯一の期限が健全な実行より上に設定されたプラン既定値であるローカル実行 — は前提が無いので削減も無い:
 * その巨大差分は単なる大きな 3B 差分として 3B ティアを得る。存在しない天井に合わせて再現率を手放すのは
 * 純粋な損失であり、しかもこの削減が削るのは再現率が最も重要なティアである。
 */
export const HUGE_REVERSE_AUDIT_ROUNDS = 3;

/**
 * The effective-line threshold above which a diff is "huge": its reverse
 * audit is capped and its Agent 8 specialists are shed. Set from the
 * timeout survey — the 6-hour CI reviews that ran to zero posted output
 * were 4,000-5,300 line PRs (a single reverse-audit round already ~90 min);
 * 3,000 triggers with margin below that band while leaving the full loop
 * for the common case. `effective` (the plan's source-weighted line-span
 * measure) slightly over-counts against source body lines, which only ever
 * makes this fire a little EARLIER — the safe direction for a
 * finishability gate.
 *
 * 日本語
 * 差分を「巨大（huge）」とみなす実効行数のしきい値。巨大差分では逆監査に上限が掛かり、Agent 8 の
 * 専門家は起動されない。タイムアウト調査から決めた: 何も投稿せずに終わった 6 時間の CI レビューは
 * 4,000〜5,300 行の PR だった（逆監査 1 ラウンドだけで約 90 分）。3,000 はその帯より余裕をもって下で
 * 発動しつつ、一般的なケースには完全なループを残す。`effective`（プランのソース重み付き行範囲指標）は
 * ソース本体の行数よりやや多めに数えるが、それはこのしきい値を少し「早く」発動させるだけで、完走可能性
 * ゲートとしては安全側である。
 */
const HUGE_DIFF_FLOOR = 3000;

/**
 * The topology gate's two numbers — the same pair the skill's prose turns on
 * (SKILL.md Step 3: "`srcDiffLines` ≤ 500 and `diffLines` ≤ 3200 — use the
 * dimension fan-out in Step 3A").
 *
 * 日本語
 * トポロジーゲートの 2 つの数値 — スキルの文章が判定に使うのと同じ組
 * （SKILL.md Step 3:「`srcDiffLines` ≤ 500 かつ `diffLines` ≤ 3200 なら Step 3A の観点別ファンアウトを使う」）。
 */
const FAN_OUT_SRC_FLOOR = 500;
const FAN_OUT_TOTAL_FLOOR = 3200;

/** A plan, as far as a size-derived decision needs it. （サイズ由来の判定に必要な範囲でのプラン。） */
// 【補足】フィールドが `unknown` なのは、プランが JSON ファイルから読み戻された未検証の値であり、
// 古い CLI のプランや手編集・破損したプランも来得るため。各関数が型チェックしてから使う。
export interface DiffSize {
  srcDiffLines?: unknown;
  diffLines?: unknown;
  /**
   * The capture command's incremental ruling, carried so the fix-audit
   * posture can reach the topology gate — see `isFixAuditRound`.
   *
   * 日本語
   * キャプチャコマンドの増分判定。修正監査姿勢がトポロジーゲートに届くよう運ばれる。`isFixAuditRound` 参照。
   */
  incremental?: unknown;
}

/**
 * Is this plan a critical-posture **fix-audit round** — an incremental
 * re-review whose capture resolved the round's posting posture to
 * critical-only (issue #10104)?
 *
 * The fact is read from the plan, never from a caller argument, for the
 * reason `effort` is: a shape the caller could assert is a shape that gets
 * asserted. The capture command (`fetch-pr`) writes `incremental.posture`
 * exactly when the posture resolved AND the round scoped to the anchor, and
 * this reader additionally requires the scope to be present — a hand-edited
 * plan claiming the posture over a full-range diff must not shrink the
 * roster below what the full range is owed. Everything malformed reads as
 * "not a fix-audit round", which is the ordinary full shape — the safe
 * direction.
 *
 * It lives here beside `isTerritoryFanOut` because this module must stay
 * import-free; the topology gate and the round-cap tier read it here, and
 * the floor's fix-audit arm plus the brief builder's posture frame read it
 * back directly.
 *
 * 日本語
 * このプランが Critical 限定姿勢の**修正監査ラウンド（fix-audit round）**か — つまり、キャプチャが
 * そのラウンドの投稿姿勢を Critical のみに解決した増分再レビューか（issue #10104）。
 *
 * この事実は `effort` と同じ理由で、呼び出し側の引数ではなく必ずプランから読む: 呼び出し側が主張できる
 * 形は、いずれ主張されてしまう形である。キャプチャコマンド（`fetch-pr`）は、姿勢が解決され「かつ」
 * ラウンドがアンカーに範囲限定された場合にだけ `incremental.posture` を書く。この読み手はさらに scope の
 * 存在も要求する — 全範囲の差分に対して姿勢を主張する手編集プランが、全範囲に必要なロスターを縮めては
 * ならない。不正な形はすべて「修正監査ラウンドではない」= 通常の完全な形として読む。それが安全側である。
 *
 * import を持たないモジュールである必要があるため `isTerritoryFanOut` の隣に置いている。トポロジーゲートと
 * ラウンド上限ティアはここで読み、フロアの fix-audit 分岐と指示書ビルダーの姿勢フレームは直接読み返す。
 */
// 【補足】`plan?.incremental` のオプショナルチェーン `?.` は、plan が null/undefined なら例外を出さず
// undefined を返す（Java の null チェックを簡潔に書いたもの）。`as { ... }` は型アサーション（実行時の
// 変換は無く、コンパイラへの宣言のみ）なので、その後の typeof チェックで実際の型を確かめている。
export function isFixAuditRound(plan: { incremental?: unknown }): boolean {
  const inc = plan?.incremental;
  if (typeof inc !== 'object' || inc === null) return false;
  const rec = inc as {
    posture?: unknown;
    effective?: unknown;
    scope?: unknown;
  };
  if (rec.posture !== 'critical' || rec.effective !== true) return false;
  // The scope must pass the bar the brief builder applies — a non-empty
  // anchor and a delta list that IS one — or a posture beside a scope
  // `incrementalScopeOf` rejects would shrink the roster while the briefs
  // degrade to full-scope, two readers disagreeing about one plan. The bar
  // meets the builder's OWN reading of that list: `incrementalScopeOf`
  // rejects only non-string elements and filters '' AFTER admission, so a
  // list mixing a valid path with an empty string renders an incremental
  // frame there and must engage the posture here (an all-or-nothing bar let
  // the briefs narrow while every reader below went full). The bar is
  // stricter than the builder's only where the builder would still render
  // an incremental frame (an interaction-only scope): that then reads as
  // the ordinary full shape — the safe direction, as always here.
  //
  // 日本語
  // scope は指示書ビルダーが適用するのと同じ基準 — 空でないアンカーと、本当に配列である差分ファイル
  // 一覧 — を満たさなければならない。そうでないと、`incrementalScopeOf` が拒否する scope の横に姿勢が
  // あるとき、指示書は全範囲に戻るのにロスターだけが縮み、1 つのプランについて 2 つの読み手が食い違う。
  // 基準はビルダー自身の一覧の読み方に合わせている: `incrementalScopeOf` は文字列でない要素だけを拒否し、
  // '' は受理した「後で」除外する。だから有効なパスと空文字列が混ざった一覧はビルダー側で増分フレームを
  // 描画するので、ここでも姿勢を有効にしなければならない（全か無かの基準では、指示書は狭まるのに
  // 以下の読み手は全範囲になっていた）。ビルダーより厳しいのは、ビルダーがそれでも増分フレームを描画する
  // 場合（interaction のみの scope）だけで、そのときは通常の完全な形として読む — ここでは常にそれが安全側。
  const scope = rec.scope as
    | { anchor?: unknown; deltaFiles?: unknown }
    | null
    | undefined;
  return (
    typeof scope === 'object' &&
    scope !== null &&
    typeof scope.anchor === 'string' &&
    scope.anchor !== '' &&
    Array.isArray(scope.deltaFiles) &&
    scope.deltaFiles.every((p) => typeof p === 'string') &&
    scope.deltaFiles.some((p) => typeof p === 'string' && p !== '')
  );
}

/**
 * One admission for a plan's `incremental.scope.interaction[]` entry,
 * shared by every reader of it (#10136): the brief builder (which renders
 * the entry's scope class) and `compose-review`'s round-shape disclosure.
 * Two readers with two bars let the body count an entry the briefs never
 * rendered. (The roster reads the plan through `isFixAuditRound` alone and
 * never opens the entries.)
 *
 * `null` for anything the briefs would not render: no path, no surviving
 * `importsChanged` edge (an entry IS its edge — "because it imports ,
 * which changed" is a seam pointing at nothing). Lives here beside
 * `isFixAuditRound` for the same reason it does: this module is
 * import-free, so every reader can reach it without a cycle.
 *
 * 日本語
 * プランの `incremental.scope.interaction[]` の 1 エントリを受理するかの判定。全ての読み手（#10136）—
 * エントリの scope 種別を描画する指示書ビルダーと、`compose-review` のラウンド形状の開示 — で共有する。
 * 基準が 2 つあると、指示書が描画しなかったエントリを本文が数えてしまう。（ロスターは
 * `isFixAuditRound` だけを通してプランを読み、エントリは開かない。）
 *
 * 指示書が描画しないものはすべて `null`: パスが無い、生き残る `importsChanged` の辺が無い（エントリは
 * その辺そのものであり、「 を import していて、それが変わったから」は何も指さない継ぎ目である）。
 * `isFixAuditRound` と同じ理由でここに置く: このモジュールは import を持たないので、どの読み手からも
 * 循環なしに到達できる。
 */
// 【補足】戻り値型 `{ ... } | null` はユニオン型（Java なら null 許容の戻り値に相当）。
// `(p): p is string => ...` は型ガード付きの filter で、結果の配列型を string[] に絞り込む。
export function interactionEntryOf(raw: unknown): {
  path: string;
  importsChanged: string[];
} | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as { path?: unknown; importsChanged?: unknown };
  if (typeof e.path !== 'string' || e.path === '') return null;
  const importsChanged = Array.isArray(e.importsChanged)
    ? e.importsChanged.filter(
        (p): p is string => typeof p === 'string' && p !== '',
      )
    : [];
  if (importsChanged.length === 0) return null;
  return { path: e.path, importsChanged };
}

/**
 * The topology gate, in code.
 *
 * The same two numbers the skill's prose turns on. It is here so the roster,
 * the reader and the round cap cannot disagree about which fan-out was owed —
 * a disagreement that would show up as a review being told it forgot eleven
 * agents it was never supposed to launch. It lives in `budget.ts` rather than
 * in `roster.ts` because it is a *size* ruling and this module is where size
 * rulings live; `roster.ts` imports it back (this module has no imports of its
 * own, so the direction cannot cycle).
 *
 * 日本語
 * トポロジーゲートのコード版。
 *
 * スキルの文章が判定に使うのと同じ 2 つの数値。ロスター、読み手、ラウンド上限が「どのファンアウトが
 * 必要だったか」で食い違わないようにここにある — 食い違うと、本来起動すべきでなかった 11 体の
 * エージェントを起動し忘れたとレビューが指摘される形で表に出る。`roster.ts` ではなく `budget.ts` に
 * あるのは、これが「サイズ」の判定であり、サイズの判定はこのモジュールに置くから。`roster.ts` はこれを
 * import し返す（このモジュール自身は import を持たないので、依存方向が循環しない）。
 */
// 【補足】true = 3B（領域/チャンクごとのファンアウト）、false = 3A（観点ごとのファンアウト）。
export function isTerritoryFanOut(plan: DiffSize): boolean {
  // A fix-audit round keeps the territory shape whatever its size: the
  // narrowed delta is usually 3A-sized, but the round's whole point is one
  // accountable auditor per territory of the fix commits, not fourteen
  // dimension lenses re-walking a delta the posture defers all but Critical
  // findings on. Ruling it HERE keeps the one-predicate contract — the
  // roster and the topology-mismatch note read this gate, and the round-cap
  // tier reads the same posture beside `sizeTier` (which never sees it, so
  // the default wall stays a size ruling) — so none of them can disagree
  // about which fan-out the round owed.
  //
  // 日本語
  // 修正監査ラウンドはサイズにかかわらず領域（territory）形を保つ: 狭めた差分はたいてい 3A サイズだが、
  // このラウンドの要点は修正コミットの領域ごとに説明責任を持つ監査役を 1 体置くことであり、姿勢が
  // Critical 以外の指摘を保留する差分を 14 の観点レンズで歩き直すことではない。ここで判定することで
  // 「述語は 1 つ」の契約が守られる — ロスターとトポロジー不一致の注記はこのゲートを読み、ラウンド上限
  // ティアは `sizeTier` の隣で同じ姿勢を読む（`sizeTier` 自体は姿勢を見ないので、既定期限はサイズの
  // 判定のまま）— ため、どれもラウンドが必要としたファンアウトについて食い違えない。
  if (isFixAuditRound(plan)) return true;
  const src = Number(plan?.srcDiffLines ?? 0);
  const total = Number(plan?.diffLines ?? 0);
  return !(src <= FAN_OUT_SRC_FLOOR && total <= FAN_OUT_TOTAL_FLOOR);
}

/**
 * The reverse-audit round cap this diff's **topology** earns.
 *
 * One number per topology, because the thing being capped costs two orders of
 * magnitude more in one than in another: a 3A round is one auditor (minutes),
 * a 3B round is one auditor per non-retired chunk, and a huge-diff round is
 * ~90 minutes. A single cap is therefore either useless at one end or
 * crippling at the other, and five was both — too loose to bound the huge
 * case (the 6-hour CI reviews that posted nothing) and tight enough on 3A to
 * stop loops that were still confirming Criticals.
 *
 * The huge tier is checked first and wins: it is a *finishability* ruling, and
 * a huge diff is territory-fanned-out by construction anyway.
 *
 * A plan carrying no usable size — an older CLI's, or a garbled one — reads as
 * the LARGE tier, which is what every plan gets today. The skew case is
 * therefore never handed more rounds than it already runs with, which is the
 * safe direction for a bound (the rest of this module's fallbacks err toward
 * more *coverage*; this one errs toward less *cost*, because an unsized plan
 * could be the 5,800-line one).
 *
 * **Usability is judged before coercion, not after.** `Number()` turns `null`,
 * `''`, `false` and `[]` into a finite `0`, so a coerce-then-`isFinite` check
 * calls them usable and hands a plan whose sizes are unknowable the SMALL
 * tier — the most expensive one — while the sibling `{}` correctly falls back.
 * That shape is not hypothetical: `JSON.stringify` writes a `NaN` line count
 * as `null`, so the corrupted plan this fallback exists for arrives looking
 * exactly like a zero-line diff. A numeric-string size (`"1"`) coerces too,
 * which would have let a hand-edited huge plan reach the SMALL tier through
 * the very clamp `reverseAuditRoundCap` adds to prevent it.
 *
 * 日本語
 * この差分の**トポロジー**に応じた逆監査ラウンド上限。
 *
 * トポロジーごとに 1 つの数値とする。上限を掛ける対象のコストが、トポロジー間で 2 桁違うからである:
 * 3A のラウンドは監査役 1 体（数分）、3B のラウンドは退役していないチャンクごとに 1 体、巨大差分の
 * ラウンドは約 90 分。だから単一の上限は一方の端で無意味か他方の端で致命的になり、5 は両方だった —
 * 巨大ケース（何も投稿しなかった 6 時間の CI レビュー）を抑えるには緩すぎ、3A ではまだ Critical を
 * 確認していたループを止めるほど厳しすぎた。
 *
 * huge ティアを最初に判定し、それが優先する: これは「完走可能性」の判定であり、巨大差分はそもそも
 * 構造上領域ファンアウトになる。
 *
 * 使えるサイズを持たないプラン — 古い CLI のもの、または壊れたもの — は LARGE ティアとして読む。
 * これは現在すべてのプランが得ている値なので、バージョン差異のケースが今より多くのラウンドを渡される
 * ことは無く、上限としては安全側である（このモジュールの他のフォールバックは「カバレッジを増やす」側に
 * 倒すが、これは「コストを減らす」側に倒す。サイズ不明のプランは 5,800 行のものかもしれないから）。
 *
 * **使えるかどうかは型変換の前に判定し、後ではない。** `Number()` は `null`、`''`、`false`、`[]` を
 * 有限の `0` に変えるので、変換してから `isFinite` で確かめると、これらを使える値とみなしてサイズ不明の
 * プランに SMALL ティア — 最も高価なティア — を渡してしまう（一方で兄弟の `{}` は正しくフォールバック
 * する）。この形は仮定ではない: `JSON.stringify` は `NaN` の行数を `null` として書くので、まさにこの
 * フォールバックが想定する壊れたプランは 0 行の差分とそっくりな形で届く。数値文字列（`"1"`）も変換
 * されてしまうため、手編集された巨大プランが、`reverseAuditRoundCap` がそれを防ぐために加えたクランプ
 * そのものを通って SMALL ティアに届いてしまうところだった。
 */
export function reverseAuditRoundTier(
  size: DiffSize,
  hasDeadline: boolean,
): number {
  switch (sizeTier(size)) {
    case 'small':
      // A fix-audit round is priced at the territory tier it flips to
      // (`isTerritoryFanOut`), whatever its narrowed delta measures. The
      // posture is read HERE and not inside `sizeTier`: that reading is a
      // size ruling the default wall shares, and a posture is not a size — the
      // same plan must read the same size whether or not its incremental
      // block rides along. Huge and large need no override: large is
      // already the territory tier, and huge is a finishability ruling that
      // still wins.
      //
      // 日本語
      // 修正監査ラウンドは、狭めた差分の大きさにかかわらず、切り替わった先の領域ティア
      // （`isTerritoryFanOut`）で値付けする。姿勢は `sizeTier` の中ではなく「ここで」読む: そちらは既定期限も
      // 共有するサイズの判定であり、姿勢はサイズではない — 同じプランは増分ブロックの有無にかかわらず同じ
      // サイズと読まれなければならない。huge と large には上書き不要: large は既に領域ティアであり、huge は
      // 依然として優先する完走可能性の判定である。
      return isFixAuditRound(size)
        ? LARGE_REVERSE_AUDIT_ROUNDS
        : SMALL_REVERSE_AUDIT_ROUNDS;
    case 'huge':
      // The huge reduction is a ruling about fitting inside a wall, so it
      // applies only where there is one — an EXPLICIT clock; the plan's
      // default wall is not one. Without that a huge diff is simply a large
      // 3B diff and gets the 3B tier — see `HUGE_REVERSE_AUDIT_ROUNDS`.
      //
      // 日本語
      // huge の削減は「壁の内側に収まる」ための判定なので、壁がある場合 — 明示的な時計がある場合 — に
      // だけ適用する。プランの既定期限は壁ではない。それが無ければ巨大差分は単なる大きな 3B 差分であり
      // 3B ティアを得る — `HUGE_REVERSE_AUDIT_ROUNDS` 参照。
      return hasDeadline
        ? HUGE_REVERSE_AUDIT_ROUNDS
        : LARGE_REVERSE_AUDIT_ROUNDS;
    case 'large':
    default:
      // `sizeTier` is exhaustive; the default is the lint rule's, and reads
      // the same tier the unsized fallback does.
      // 日本語: `sizeTier` は網羅的なので default は lint ルールのためのもので、サイズ不明時の
      // フォールバックと同じティアを読む。
      return LARGE_REVERSE_AUDIT_ROUNDS;
  }
}

/** The three topologies a plan's size selects — see `sizeTier`. （プランのサイズが選ぶ 3 つのトポロジー。`sizeTier` 参照。） */
// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
// switch での網羅性をコンパイラがチェックできる。
export type SizeTier = 'small' | 'large' | 'huge';

/**
 * A plan's topology tier, from its validated line counts and nothing else.
 *
 * The ONE derivation every size-keyed ruling in this module reads — the
 * round cap above and the default review deadline (lib/deadline.ts) — so
 * that two rulings about the same plan cannot disagree about its size. It
 * was factored out of `reverseAuditRoundTier` for exactly the defect that
 * function was once repaired for: two independent derivations of the same
 * two numbers, one of which laundered garbage the other rejected.
 *
 * An unusable pair (a corrupted plan, a `null` where `JSON.stringify` wrote a
 * `NaN`) reads as LARGE — the tier the flat, pre-tiering cap belonged to.
 *
 * 日本語
 * 検証済みの行数だけから決まるプランのトポロジーティア。
 *
 * このモジュールのサイズ依存の判定 — 上記のラウンド上限と既定のレビュー期限（lib/deadline.ts）— が
 * 読む「唯一の」導出であり、同じプランについての 2 つの判定がサイズで食い違わないようにする。かつて
 * `reverseAuditRoundTier` が修正されたのとまったく同じ欠陥 — 同じ 2 数値の独立した 2 つの導出のうち、
 * 一方が他方の拒否したゴミ値を素通りさせた — のために、そこから切り出された。
 *
 * 使えない組（壊れたプラン、`JSON.stringify` が `NaN` を書いた `null`）は LARGE と読む — ティア導入前の
 * 固定上限が属していたティアである。
 */
// 【補足】usableLineCount は型ガード（`v is number`）なので、2 行目の if を通過した後は
// src/total が number 型に絞り込まれ、effectiveLines に渡せる。
export function sizeTier(size: DiffSize): SizeTier {
  const src = size?.srcDiffLines;
  const total = size?.diffLines;
  if (!usableLineCount(src) || !usableLineCount(total)) return 'large';
  if (effectiveLines(src, total) >= HUGE_DIFF_FLOOR) return 'huge';
  // The validated pair, not `size` again — see the note above.
  // 日本語: `size` を再度渡すのではなく検証済みの組を渡す — 上の注記を参照。
  return isTerritoryFanOut({ srcDiffLines: src, diffLines: total })
    ? 'large'
    : 'small';
}

/**
 * The round cap to record, given the topology tier and what the operator asked
 * for — **the operator may only lower it.**
 *
 * The asymmetry is the whole design of this knob, and it is not timidity about
 * letting people configure things. Raising is refused because a single
 * configurable number is precisely what tiering removed: a round is one agent
 * on a small diff and ~90 minutes on a huge one, so one operator-chosen count
 * is wrong for at least one topology, and the topology it is most wrong for is
 * the one whose cap exists to stop six-hour reviews that post nothing.
 * Lowering carries no such hazard — it can only end the loop sooner.
 *
 * The two ways an operator actually means "run it longer" both have direct
 * expressions elsewhere, and neither is a round count: "I have more wall clock
 * than the huge tier assumes" is a review deadline, which the admission gate
 * already prices a round against; "keep going while it is still finding real
 * defects" is a property of the findings, not of a number chosen in advance.
 *
 * Below `HUGE_REVERSE_AUDIT_ROUNDS` is refused too, for the reason
 * `reverseAuditRoundCap` refuses it in a plan — though not the reason an
 * earlier draft of this gave. A cap of **one** refuses the convergence pair's
 * second member, so the loop cannot produce the two dry audits convergence is
 * defined by and every run stops non-converged. A cap of **two** does let an
 * all-dry loop converge (the convergence check runs before the cap gate), but
 * it leaves no round at all for a loop that reports anything, so the first
 * finding makes the stop non-converged. Either way the purchase is a capped
 * verdict rather than a cheaper review.
 *
 * 日本語
 * トポロジーティアとオペレーターの要求から、記録すべきラウンド上限を決める — **オペレーターは
 * 下げることしかできない。**
 *
 * この非対称性がこのつまみの設計のすべてであり、設定を許すことへの臆病さではない。引き上げを拒否するのは、
 * 設定可能な単一の数値こそがティア化で取り除いたものだからである: 1 ラウンドは小さい差分では
 * エージェント 1 体、巨大差分では約 90 分なので、オペレーターが選んだ 1 つの回数は少なくとも 1 つの
 * トポロジーで誤りになり、最も誤るのは「何も投稿しない 6 時間レビューを止める」ために上限が存在する
 * トポロジーである。下げる方にはそうした危険はない — ループを早く終わらせるだけである。
 *
 * オペレーターが本当に「もっと長く回したい」と言う 2 つの意味は、どちらも別の場所に直接の表現があり、
 * どちらもラウンド数ではない:「huge ティアが想定するより時間がある」はレビュー期限であり、受付ゲートが
 * 既にラウンドをそれに照らして値付けしている。「まだ本物の欠陥を見つけている間は続けて」は指摘の性質で
 * あって、事前に選ぶ数値ではない。
 *
 * `HUGE_REVERSE_AUDIT_ROUNDS` 未満も拒否する。`reverseAuditRoundCap` がプラン中でそれを拒否するのと
 * 同じ理由だが、以前の草稿が挙げた理由ではない。上限 **1** は収束ペアの 2 つ目を拒否するので、ループは
 * 収束の定義である 2 回の空振り監査を作れず、すべての実行が非収束で止まる。上限 **2** は全空振りの
 * ループなら収束させる（収束チェックは上限ゲートより先に走る）が、何かを報告したループにはラウンドが
 * まったく残らないので、最初の指摘で停止が非収束になる。いずれにせよ得られるのは安いレビューではなく
 * 上限で打ち切られた判定である。
 */
// 【補足】reviewBudget() から呼ばれる。operatorCap が「整数」かつ「3 以上」かつ「ティア未満」のときだけ
// それを採用し、それ以外（未設定・不正値・ティア以上）はティアの値をそのまま返す。
export function cappedRoundTier(
  size: DiffSize,
  operatorCap: number | undefined,
  hasDeadline: boolean,
): number {
  const tier = reverseAuditRoundTier(size, hasDeadline);
  if (
    typeof operatorCap !== 'number' ||
    !Number.isInteger(operatorCap) ||
    operatorCap < HUGE_REVERSE_AUDIT_ROUNDS ||
    operatorCap >= tier
  ) {
    return tier;
  }
  return operatorCap;
}

/**
 * A line count this module is willing to size a plan from: a real, finite,
 * non-negative `number`. Everything else — absent, `null`, a numeric string, a
 * boolean, `NaN`, `Infinity`, a negative — is a plan whose size is not known,
 * which is a different fact from a plan whose size is zero.
 *
 * Deliberately NOT shared with `sane()` below, which answers the opposite
 * question. `sane()` launders garbage into `0` because its readers (angles,
 * the sweep, the tool budget) have a safe floor to land on; the tier has no
 * such floor — landing on `0` there means "small diff", the costliest cap.
 *
 * 日本語
 * このモジュールがプランのサイズ算出に使ってよい行数: 実在し、有限で、非負の `number`。それ以外 —
 * 欠落、`null`、数値文字列、真偽値、`NaN`、`Infinity`、負数 — は「サイズ不明」のプランであり、
 * 「サイズがゼロ」のプランとは別の事実である。
 *
 * 下の `sane()` とは意図的に共有「しない」。`sane()` は逆の問いに答える: 読み手（観点数、sweep、
 * ツール予算）には安全な下限があるので、ゴミ値を `0` に洗い流す。ティアにはそうした下限が無く、
 * `0` に着地すると「小さい差分」= 最も高価な上限を意味してしまう。
 */
// 【補足】戻り値型 `v is number` は TypeScript の型述語（type predicate）。true を返した分岐では
// 呼び出し側で v が number 型として扱われる（Java の instanceof パターンマッチに近い）。
export function usableLineCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * The plan's source-weighted line-span measure, in one place.
 *
 * A diff that is *all* non-source (docs, a lockfile) still has lines somebody
 * has to read, so a large non-source diff counts at a coarser eighth rate.
 * Both size tiers in this module read it, and two copies of it are two size
 * measures that can drift apart inside one budget object.
 *
 * 日本語
 * プランのソース重み付き行範囲指標を 1 か所にまとめたもの。
 *
 * 全部が非ソース（ドキュメント、lockfile）の差分でも誰かが読む行はあるので、大きな非ソース差分は
 * 1/8 という粗いレートで数える。このモジュールの 2 つのサイズティアがこれを読み、コピーが 2 つあると
 * 1 つの予算オブジェクト内で 2 つのサイズ指標がずれ得る。
 */
// 【補足】例: src=100, total=2000 なら max(100, 250) = 250 となる。
function effectiveLines(src: number, total: number): number {
  return Math.max(src, Math.floor(total / 8));
}

/** Below this, "one domain dominates the diff" is not a finding about the diff. （これ未満では「1 つのドメインが差分を支配する」は差分についての所見にならない。） */
const SPECIALIST_FLOOR = 80;

/** Source lines per additional inline angle, above the always-walk three. （常に走査する 3 観点に加え、観点を 1 つ追加するのに必要なソース行数。） */
const LINES_PER_ANGLE = 60;

export const MIN_INLINE_ANGLES = 3;
export const MAX_INLINE_ANGLES = 6;
export const MAX_CANDIDATE_FLOOR = 4;
export const VERIFY_SHARD = 8;

/**
 * The floor is what a small diff's walk legitimately needs (brief + chunk
 * reads + a handful of enclosing-function reads and greps); the ceiling sits
 * above every healthy per-agent count measured on real reviews (25-45) and
 * below the wandering pathology (40-100+). One extra call per twenty
 * effective lines lets a larger territory earn a longer walk.
 *
 * 日本語
 * 下限は小さい差分の走査が正当に必要とする量（指示書 + チャンクの読み取り + いくつかの外側関数の
 * 読み取りと grep）。上限は実際のレビューで測った健全なエージェントあたりの回数（25〜45）より上、
 * 迷走の病理（40〜100 以上）より下に置く。実効 20 行ごとに 1 回追加することで、広い領域ほど長い走査を
 * 得られる。
 */
export const MIN_AGENT_TOOL_BUDGET = 30;
export const MAX_AGENT_TOOL_BUDGET = 60;
const LINES_PER_TOOL_CALL = 20;

/**
 * The review budget for a plan.
 *
 * Negative, non-finite and absent inputs all read as zero rather than throwing:
 * this is computed while a plan is being written, and a plan that fails to write
 * because a line count arrived as `NaN` costs the whole review, while a budget
 * that lands on its floor costs one under-walked small diff. It fails toward the
 * cheap end on purpose — the floors are the *minimum* work, not the maximum, so
 * a garbled input still walks three angles and still verifies.
 *
 * `context` carries the two facts about the machine the round cap depends on;
 * see `BudgetContext`. Nothing else in the budget is tunable from outside, and
 * that stays true: the rest of these fields size the work a review owes, and a
 * caller who can shrink them is a caller who shrinks them.
 *
 * 日本語
 * プランのレビュー予算。
 *
 * 負数・非有限・欠落の入力は例外を投げずにすべてゼロとして読む: これはプランを書いている最中に計算され、
 * 行数が `NaN` で届いたためにプランの書き込みが失敗するとレビュー全体が失われるが、予算が下限に着地しても
 * 失うのは走査不足の小さな差分 1 件だけである。意図的に安い側へ倒す — 下限は「最小」の作業であって最大
 * ではないので、壊れた入力でも 3 観点を走査し、検証も行う。
 *
 * `context` はラウンド上限が依存するマシン側の 2 つの事実を運ぶ（`BudgetContext` 参照）。予算のそれ以外は
 * 外部から調整できず、今後もそうあり続ける: 残りのフィールドはレビューが負う作業量を決めるものであり、
 * それを縮められる呼び出し側は実際に縮めてしまう。
 */
// 【補足】lib/report.ts がプラン（plan.json）作成時に呼び、結果をプランの `budget` に保存する。
// `context: BudgetContext = {}` はデフォルト引数（省略時は空オブジェクト）。
export function reviewBudget(
  input: BudgetInput,
  context: BudgetContext = {},
): ReviewBudget {
  const src = sane(input.srcDiffLines);
  const total = sane(input.diffLines);
  const changedFiles = sane(input.changedFiles);

  const effective = effectiveLines(src, total);

  const extraAngles = Math.floor(effective / LINES_PER_ANGLE);
  const inlineAngles = clamp(
    MIN_INLINE_ANGLES + extraAngles,
    MIN_INLINE_ANGLES,
    MAX_INLINE_ANGLES,
  );

  return {
    inlineAngles,
    candidateFloor: Math.min(changedFiles, MAX_CANDIDATE_FLOOR),
    sweep: effective >= SWEEP_FLOOR,
    // Agent 8 sheds in the huge zone. A specialist is a whole-diff pass on
    // top of the base fan-out, and on a diff too big to finish that extra
    // pass is the marginal cost that guarantees zero posted output — while
    // the per-chunk fan-out already covers the ground. Finishability over
    // an added depth pass, in exactly the band where the review otherwise
    // posts nothing.
    //
    // 日本語
    // 巨大ゾーンでは Agent 8 を起動しない。専門家は基本ファンアウトに上乗せされる差分全体の走査であり、
    // 完走できないほど大きな差分では、その追加走査こそが投稿ゼロを確定させる限界コストになる — 一方で
    // チャンクごとのファンアウトが既に範囲をカバーしている。レビューが投稿ゼロになりかねない帯域では、
    // 追加の深掘りよりも完走を優先する。
    specialistCap:
      src >= SPECIALIST_FLOOR && effective < HUGE_DIFF_FLOOR ? 2 : 0,
    verifyShard: VERIFY_SHARD,
    agentToolBudget: clamp(
      MIN_AGENT_TOOL_BUDGET + Math.floor(effective / LINES_PER_TOOL_CALL),
      MIN_AGENT_TOOL_BUDGET,
      MAX_AGENT_TOOL_BUDGET,
    ),
    // The RAW input, not the `sane()`d pair above. `sane()` launders a garbled
    // count into `0`, and `0` is a perfectly good small diff — so sizing the
    // tier from it would record the SMALL tier's ten rounds for a plan whose
    // size failed to arrive, where the flat cap recorded five. The tier does
    // its own usability check precisely so this call can hand it the truth.
    //
    // 日本語
    // 上で `sane()` した組ではなく「生の」入力を渡す。`sane()` は壊れた数値を `0` に洗い流し、`0` は
    // 立派な小さい差分なので、それでティアを決めると、サイズが届かなかったプランに（固定上限なら 5 を
    // 記録したところを）SMALL ティアの 10 ラウンドを記録してしまう。ティアは独自に使えるかどうかを
    // 検査するので、この呼び出しは真の値をそのまま渡せる。
    // 【補足】`{ ...input, incremental: ... }` はスプレッド構文で、input の全プロパティをコピーした
    // 新しいオブジェクトに incremental を追加している。
    reverseAuditRounds: cappedRoundTier(
      { ...input, incremental: context.incremental },
      context.operatorRoundCap,
      context.hasDeadline === true,
    ),
  };
}

/**
 * The reverse-audit round cap a **plan** carries, for every reader that
 * enforces or narrates it (the admission gate and the cold-check note, both
 * in `agent-prompt`; the retirement scheduler deliberately ignores the cap —
 * whether a scheduled cold check is allowed is the note composer's question,
 * not the schedule's).
 *
 * It takes the whole plan, not `plan.budget`, because the accepted range is
 * now the plan's **own topology tier** rather than a global band — and
 * `hasDeadline` because that tier is clock-dependent on a huge diff (3 with an
 * explicit deadline, 5 without). A reader that sees a different clock than the capture
 * did therefore clamps against a different band, which is safe in the
 * direction that matters: a plan captured without a clock and read under one
 * is cut to the shorter tier, never the reverse. What that
 * buys, stated as what actually happens rather than as a slogan:
 *
 *  - **A hand-edited plan cannot cross tiers.** The field is CLI-written and
 *    nothing here is the caller's to override; clamping to the tier means a
 *    `reverseAuditRounds: 10` typed into a 5,800-line plan buys nothing,
 *    which a single upper bound of ten would have honoured.
 *  - **A plan with no `reverseAuditRounds` at all** — a pre-budget CLI's —
 *    reads as its topology's tier instead of one flat number.
 *
 * Two things this does NOT do, both of which an earlier draft of this comment
 * claimed and the code never did:
 *
 *  - It does **not** upgrade a legacy small plan to ten. A CLI that predates
 *    tiering wrote `reverseAuditRounds: 5`, and 5 is inside a 3A plan's
 *    `[3, 10]` band, so it is honoured as 5. Only an absent or out-of-band
 *    value ever reaches the tier. Migrating in-band values would mean
 *    overriding a number the plan states, which is the one thing a reader of
 *    a CLI-written field must not do.
 *  - It does **not** always err toward more auditing. A field-less **huge**
 *    plan reads 3 where the flat fallback read 5 — deliberately less — but
 *    only in a run with an explicit deadline; without one the huge tier is 5
 *    and the fallback is unchanged. The reduction is a finishability ruling, and the
 *    reviews it exists for are the ones that ran six hours and posted nothing.
 *
 * The range stays floored at `HUGE_REVERSE_AUDIT_ROUNDS`, the smallest cap
 * the CLI ever writes. A value of one or two is out of band (a hand-edited
 * plan): one cannot reach convergence at all, and two leaves no round for a
 * loop that reports anything — see `cappedRoundTier` for why neither buys a
 * cheaper review. Both fall back to the tier, never less.
 *
 * 日本語
 * **プラン**が持つ逆監査ラウンド上限。これを強制または説明する全ての読み手（受付ゲートとコールド
 * チェックの注記。どちらも `agent-prompt` 内）のためのもの。退役スケジューラは意図的に上限を無視する —
 * 予定されたコールドチェックを許すかは注記作成側の問いであって、スケジュールの問いではない。
 *
 * `plan.budget` ではなくプラン全体を受け取るのは、許容範囲が今やグローバルな帯ではなくプラン「自身の
 * トポロジーティア」だからである。`hasDeadline` を受け取るのは、巨大差分ではそのティアが時計に依存する
 * から（明示的な期限ありで 3、なしで 5）。したがってキャプチャ時と異なる時計を見る読み手は異なる帯で
 * クランプするが、それは重要な方向で安全である: 時計なしでキャプチャされ時計ありで読まれたプランは
 * 短い方のティアに切られ、その逆は起きない。これで実際に得られるもの（スローガンではなく実際の挙動）:
 *
 *  - **手編集したプランはティアをまたげない。** このフィールドは CLI が書くもので、ここには呼び出し側が
 *    上書きできるものは無い。ティアにクランプすることで、5,800 行のプランに打ち込まれた
 *    `reverseAuditRounds: 10` は何も得ない（単一の上限 10 なら受け入れていた）。
 *  - **`reverseAuditRounds` をまったく持たないプラン**（予算導入前の CLI のもの）は、1 つの固定値では
 *    なく自身のトポロジーのティアとして読まれる。
 *
 * これが「しない」こと 2 つ（このコメントの以前の草稿は主張していたが、コードは一度もしていなかった）:
 *
 *  - 古い小さいプランを 10 に引き上げることは**しない**。ティア導入前の CLI は `reverseAuditRounds: 5` を
 *    書き、5 は 3A プランの `[3, 10]` の帯に入るので 5 として尊重される。ティアに到達するのは欠落か
 *    帯外の値だけである。帯内の値を移行することは、プランが明記する数値を上書きすることを意味し、
 *    CLI が書いたフィールドの読み手が決してしてはならないことである。
 *  - 常により多く監査する側に倒すわけでは**ない**。フィールドの無い**巨大**プランは、固定フォールバックが
 *    5 と読んだところを 3 と読む — 意図的に少なく — ただし明示的な期限のある実行でだけ。期限が無ければ
 *    huge ティアは 5 でフォールバックは変わらない。削減は完走可能性の判定であり、それが存在するのは
 *    6 時間走って何も投稿しなかったレビューのためである。
 *
 * 範囲は CLI が書く最小の上限 `HUGE_REVERSE_AUDIT_ROUNDS` を下限とする。1 や 2 は帯外（手編集プラン）:
 * 1 は収束に到達できず、2 は何かを報告したループにラウンドを残さない — どちらも安いレビューにならない
 * 理由は `cappedRoundTier` を参照。どちらもティアにフォールバックし、それより少なくはならない。
 */
// 【補足】agent-prompt.ts の逆監査ラウンド受付ゲート等から呼ばれる。
// 計算: プランの budget.reverseAuditRounds が「整数 かつ 3 ≦ v ≦ ティア」ならそれを、そうでなければティアを返す。
export function reverseAuditRoundCap(
  plan: unknown,
  hasDeadline: boolean,
): number {
  const tier = reverseAuditRoundTier((plan ?? {}) as DiffSize, hasDeadline);
  const v = (plan as { budget?: { reverseAuditRounds?: unknown } } | undefined)
    ?.budget?.reverseAuditRounds;
  return typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= HUGE_REVERSE_AUDIT_ROUNDS &&
    v <= tier
    ? v
    : tier;
}

/**
 * The per-launch tool ceiling: the exploration allowance for this launch,
 * PLUS the launch's mandatory reads.
 *
 * Review findings shaped every term here. A whole-diff role on a
 * 25,000-line diff is ASSIGNED 63 chunk reads — a flat 60-call cap is
 * exhausted by the reading list before any analysis begins, so mandatory
 * reads ride on top of the allowance, never inside it. A scoped agent (one
 * chunk, one heavy file) inheriting the whole-diff ceiling keeps exactly
 * the wandering headroom the budget exists to cut, so a scoped launch's
 * allowance is derived from its own territory at the same rate. And the
 * plan's recorded number stays the authority for every launch — the skill
 * promises "every reader sees one number", so the scoped derivation may
 * only LOWER the plan's allowance, never raise it, and the plan's value is
 * clamped into the same [floor, ceiling] band in both directions: a
 * version-skewed or hand-edited plan carrying `0.5` or `100000` must not
 * become a three-call or a hundred-thousand-call brief.
 *
 * `territoryLines: null` is a whole-diff launch — no territory smaller
 * than the plan's, so the clamped plan allowance is used as-is.
 *
 * 日本語
 * 起動ごとのツール上限: この起動の探索許容量に、この起動の必須読み取り数を「加えた」もの。
 *
 * ここの各項はレビューの指摘で形作られた。25,000 行差分の差分全体ロールには 63 回のチャンク読み取りが
 * 「割り当てられる」— 固定の 60 呼び出し上限では分析が始まる前に読書リストで使い切ってしまうので、必須の
 * 読み取りは許容量の内側ではなく上に乗せる。範囲限定のエージェント（1 チャンク、1 つの重いファイル）が
 * 差分全体の上限を継承すると、予算が削るために存在する迷走の余地がそのまま残るので、範囲限定の起動の
 * 許容量は自身の領域から同じレートで導出する。そしてプランに記録された数値がすべての起動の権威であり
 * 続ける — スキルは「全ての読み手は 1 つの数値を見る」と約束しているので、範囲限定の導出はプランの許容量を
 * 「下げる」ことしかできず上げることはできない。またプランの値は両方向に同じ [下限, 上限] 帯へクランプ
 * される: バージョン差異や手編集で `0.5` や `100000` を持つプランが、3 回や 10 万回の指示書になっては
 * ならない。
 *
 * `territoryLines: null` は差分全体の起動 — プランより小さい領域は無いので、クランプしたプランの許容量を
 * そのまま使う。
 */
// 【補足】上の JSDoc は本来 launchToolBudget() の説明だが、間に MAX_TOTAL_TOOL_CALLS の定義が
// 挟まっているため、エディタのホバー表示では launchToolBudget に紐づかない点に注意。
/**
 * The hard ceiling on the TOTAL a brief may state. The allowance is
 * clamped, but the reads term comes from the same unchecked-cast plan —
 * a garbled `chars` of 1e9 flowed through as a forty-thousand-call
 * brief, the exact number the clamp exists to make impossible. High
 * enough that no legitimate reading list reaches it (a 63-chunk 3B
 * fan-out with paged chunks and the findings list sits well under),
 * low enough that a garbled plan cannot erase the ceiling.
 *
 * 日本語
 * 指示書が提示してよい「合計」の絶対上限。許容量はクランプされるが、読み取り数の項も同じ未検証キャストの
 * プランから来る — 壊れた `chars` 1e9 が 4 万回呼び出しの指示書として素通りしたことがあり、それはまさに
 * クランプが不可能にするための数値だった。正当な読書リストが到達しないほど高く（ページ分割チャンクと
 * 指摘一覧を含む 63 チャンクの 3B ファンアウトでも十分下回る）、壊れたプランが上限を消せないほど低い。
 */
export const MAX_TOTAL_TOOL_CALLS = 200;

// 【補足】agent-prompt.ts でエージェント起動ごとに呼ばれる。計算手順:
//   1. base = プランの agentToolBudget を [30, 60] にクランプ（0/不正値なら 30）。
//   2. 範囲限定の起動なら、領域行数から同じ式で算出した値と base の小さい方を許容量にする。
//   3. 許容量 + 必須読み取り数 を返す。ただし MAX_TOTAL_TOOL_CALLS（200）を超えない。
export function launchToolBudget(
  planBudget: number,
  territoryLines: number | null,
  mandatoryReads: number,
): number {
  const base = clamp(
    sane(planBudget) || MIN_AGENT_TOOL_BUDGET,
    MIN_AGENT_TOOL_BUDGET,
    MAX_AGENT_TOOL_BUDGET,
  );
  const allowance =
    territoryLines === null
      ? base
      : Math.min(
          base,
          clamp(
            MIN_AGENT_TOOL_BUDGET +
              Math.floor(sane(territoryLines) / LINES_PER_TOOL_CALL),
            MIN_AGENT_TOOL_BUDGET,
            MAX_AGENT_TOOL_BUDGET,
          ),
        );
  return Math.min(
    MAX_TOTAL_TOOL_CALLS,
    allowance + Math.max(0, Math.floor(sane(mandatoryReads))),
  );
}

/**
 * The disclosure an agent writes when the ceiling stopped a check, and the
 * one parser every reader of that disclosure shares. The brief mandates the
 * line form (`Budget gap: <the check>`); `check-coverage` reports the
 * parsed gaps; the reverse-audit retirement strips these lines out of a
 * receipt before judging its substance. One matcher, one home — a second
 * copy is how the brief and its readers drift apart.
 *
 * The scan is LINE-BASED, three reviews' worth of reasons at once:
 *
 *  - A single multiline regex whose prefix class could cross `\n` was
 *    measured at seconds-per-run on pathological-but-ordinary returns
 *    (quoted diff hunks, banner comments) — quadratic backtracking from
 *    every line start. Per-line matching cannot cross lines, so it cannot
 *    backtrack across them.
 *  - The gap must sit on the SAME line as its marker: a bare
 *    `Budget gap:` header used to swallow the following line, turning an
 *    explicit next-line denial into a phantom disclosure.
 *  - QUOTING the format must not read as USING it: lines inside fenced
 *    code blocks and blockquote lines are skipped — this repo reviews its
 *    own PRs, and a reviewer of this very diff quotes these strings. (The
 *    same hazard transcripts.ts guards for tool-call parsing.) Bullets and
 *    numbering stay tolerated: lists are how an agent writes its own
 *    disclosures, and a disclosure lost to a bullet is unobservable —
 *    nothing downstream can tell "no gaps" from "gaps we failed to parse".
 *
 * 日本語
 * 上限によって確認が止まったときにエージェントが書く申告と、その申告の全ての読み手が共有する唯一の
 * パーサー。指示書は行形式（`Budget gap: <その確認>`）を義務付け、`check-coverage` は解析した隙間を
 * 報告し、逆監査の退役判定は受領書（receipt）の中身を判断する前にこれらの行を取り除く。マッチャーは
 * 1 つ、置き場所も 1 つ — 2 つ目のコピーは指示書と読み手がずれていく原因になる。
 *
 * 走査は「行単位」であり、3 回分のレビューの理由がまとめて効いている:
 *
 *  - 接頭辞の文字クラスが `\n` をまたげる単一の複数行正規表現は、病的だがありふれた返答（引用された
 *    差分ハンク、バナーコメント）で 1 回あたり数秒かかると測定された — 各行頭からの二次的バック
 *    トラッキング。行ごとのマッチは行をまたげないので、行をまたいでバックトラックできない。
 *  - 隙間はマーカーと「同じ行」になければならない: 裸の `Budget gap:` 見出しが次の行を飲み込み、次行の
 *    明示的な否定を幻の申告に変えていた。
 *  - 形式を「引用」することが「使用」と読まれてはならない: フェンス付きコードブロック内の行と引用
 *    （blockquote）行はスキップする — このリポジトリは自身の PR をレビューし、まさにこの差分のレビュアーは
 *    これらの文字列を引用する。（transcripts.ts がツール呼び出し解析で防いでいるのと同じ危険。）箇条書きと
 *    番号付けは許容したまま: リストはエージェントが自分の申告を書く書き方であり、箇条書きのせいで失われた
 *    申告は観測できない — 下流では「隙間なし」と「解析に失敗した隙間」を区別できない。
 */
// Linear-by-construction, for the same reason the scan is line-based: the
// bullet's leading whitespace rides INSIDE the optional group (no
// overlapping `[ \t]*` pair), and the gap capture is greedy to the end of
// a pre-trimmed line (no lazy-dot vs trailing-whitespace pair) — gap lines
// carrying long whitespace runs must not stall the parse.
//
// 日本語
// 行単位の走査と同じ理由で、構造上線形時間になるようにしている: 箇条書きの先頭空白は任意グループの
// 「内側」に入れ（重なり合う `[ \t]*` の組を作らない）、隙間のキャプチャは事前に末尾空白を削った行の
// 末尾まで貪欲にマッチする（遅延ドットと末尾空白の組を作らない）— 長い空白の連続を含む行で解析が
// 止まってはならない。
// 【補足】キャプチャグループ: m[1] = 行頭のバッククォート（コードスパン形式なら '`'）、m[2] = 隙間本文。
// 「预算缺口/预算不足/预算用尽」は中国語出力（general.outputLanguage: 中文）時の同義表現、`：` は全角コロン。
const BUDGET_GAP_LINE_RE =
  /^(?:[ \t]*(?:[-*+]|\d+[.)]))?[ \t]*(`?)[*_~]{0,3}(?:budget gap|预算(?:缺口|不足|用尽))[*_~]{0,3}[ \t]*[:：][*_~]{0,3}[ \t]*(.+)$/i;

/** A cheap pre-filter so the line walk skips returns with nothing to find. （見つけるものが無い返答では行走査をスキップするための安価な事前フィルター。） */
const GAP_HINT_RE = /budget gap|预算(?:缺口|不足|用尽)/i;

/**
 * The disclosure marker ANYWHERE in a line — for the one consumer that
 * cannot rely on the own-line format: a receipt clause with the disclosure
 * appended after the separator (`No new issues found — …; Budget gap: X`)
 * would otherwise absorb the gap text as its own substance. The general
 * parser deliberately stays line-anchored (a mid-line mention is how the
 * format is QUOTED); this is only for cutting a clause, never for minting
 * gaps.
 *
 * 日本語
 * 行内の「どこにあっても」マッチする申告マーカー — 自分の行という形式を前提にできない唯一の利用者の
 * ためのもの: 区切りの後に申告を付け足した受領書の節（`No new issues found — …; Budget gap: X`）は、
 * そうしないと隙間の本文を自分の中身として取り込んでしまう。一般のパーサーは意図的に行頭固定のまま
 * （行の途中での言及は形式を「引用」する書き方だから）。これは節を切るためだけのもので、隙間を生成する
 * ためには決して使わない。
 */
export const INLINE_BUDGET_GAP_RE =
  /(?:budget gap|预算(?:缺口|不足|用尽))[*_~`]{0,3}[ \t]*[:：]/i;

/**
 * Templates and non-answers that must not become gaps someone rules on —
 * the agent saying it has nothing to disclose. A phantom gap costs real
 * rounds downstream (a chunk that never retires, a body that discloses
 * "None." on an Approve), so these shapes are dropped.
 *
 * One classifier judges the paren-stripped text, bare and wrapped alike:
 * #8388's posted body disclosed `(none — all planned checks completed)`
 * because a leading `(` defeated the match, and a bare-vs-wrapped split
 * judgment let the two forms diverge on identical content. The vocabulary
 * lives in this one regex for the same reason.
 *
 * The shapes are deliberately NARROW, because the two errors are not
 * symmetric: dropping a REAL gap certifies work that never happened (the
 * failure #8388's body shipped), while keeping a placeholder only
 * over-discloses. Anything outside them survives as a gap:
 *
 *  - the brief's own `<the check>` template, and dash-only text — both
 *    end-anchored, so inner text merely STARTING with them keeps;
 *  - a bare placeholder token in any trailing punctuation (`none`,
 *    `None.`, `no gaps`), and the non-answer idioms `nothing skipped`,
 *    `none found`, `nothing to report`;
 *  - the stayed-under-budget idiom, end-anchored like its siblings
 *    (`N/A - stayed under budget`), with the same position words and
 *    budget qualifiers as the completion tail below (`stayed inside the
 *    tool-call budget`) — one vocabulary for one idiom family; text
 *    continuing past `budget` keeps (`N/A - stayed under budget, but the
 *    Windows matrix never ran`);
 *  - the completion idiom — token, dash, an "all done" head, then a
 *    completion word the text ENDS with (`none — all planned checks
 *    completed`), tolerating one trailing budget adverbial (`none — all
 *    checks above completed within budget` — three of these reached two
 *    posted bodies in one live round because the completion word was not
 *    final). The head alone is not completion (`none — all 5
 *    Windows checks failed to start` keeps), the completion word must be
 *    AFFIRMED (`none — all checks crashed, none completed` keeps), and
 *    the span must not cross an exception (`none — all but the Windows
 *    checks completed` keeps);
 *  - a token followed by a parenthesized completion clause (`None (all
 *    checks completed)`), inner padding tolerated — under the same
 *    negation and exception guards.
 *
 * No two quantifiers overlap on whitespace: a placeholder token followed
 * by a long whitespace run must stay linear (the module header's hazard
 * note applies — this parse runs on every agent return). The completion
 * spans are tempered (a per-character exception lookahead), which keeps
 * them linear too.
 *
 * 日本語
 * 誰かが判定を下す隙間になってはならないテンプレートや非回答 — エージェントが「申告することは何も
 * 無い」と言っているもの。幻の隙間は下流で本物のラウンドを消費する（退役しないチャンク、Approve に
 * "None." を開示する本文）ので、これらの形は捨てる。
 *
 * 1 つの分類器が、括弧を剥がしたテキストを裸でも囲み付きでも同じく判定する: #8388 の投稿本文は
 * 先頭の `(` がマッチを妨げたせいで `(none — all planned checks completed)` を開示した。また裸と囲み付きで
 * 判定を分けると、同一内容で 2 つの形が食い違った。語彙を 1 つの正規表現に置くのも同じ理由である。
 *
 * 形は意図的に「狭い」。2 種類の誤りが非対称だからである: 本物の隙間を捨てると行われなかった作業を
 * 認証してしまう（#8388 の本文が出荷した失敗）が、プレースホルダーを残しても過剰開示になるだけ。
 * 以下の形以外はすべて隙間として残る:
 *
 *  - 指示書自身の `<the check>` テンプレートと、ダッシュのみのテキスト — どちらも末尾固定なので、単に
 *    それで「始まる」だけの内側テキストは残る。
 *  - 末尾句読点が何であれ裸のプレースホルダートークン（`none`、`None.`、`no gaps`）、および非回答の
 *    慣用句 `nothing skipped`、`none found`、`nothing to report`。
 *  - 「予算内に収まった」慣用句。兄弟と同様に末尾固定（`N/A - stayed under budget`）で、下の完了の
 *    末尾と同じ位置語と予算修飾語を使う（`stayed inside the tool-call budget`）— 1 つの慣用句族に
 *    1 つの語彙。`budget` の後に続くテキストは残る（`N/A - stayed under budget, but the Windows matrix
 *    never ran`）。
 *  - 完了の慣用句 — トークン、ダッシュ、「すべて完了」の頭、そしてテキストがそれで「終わる」完了語
 *    （`none — all planned checks completed`）。末尾の予算副詞句 1 つは許容する（`none — all checks above
 *    completed within budget` — 完了語が末尾でなかったため、1 回のライブラウンドでこの形 3 件が 2 つの
 *    投稿本文に届いた）。頭だけでは完了ではない（`none — all 5 Windows checks failed to start` は残る）、
 *    完了語は「肯定」されていなければならない（`none — all checks crashed, none completed` は残る）、
 *    範囲は例外をまたいではならない（`none — all but the Windows checks completed` は残る）。
 *  - トークンに括弧付きの完了節が続くもの（`None (all checks completed)`）。内側の空白は許容し、同じ
 *    否定・例外ガードを掛ける。
 *
 * 空白について重なり合う量指定子は 2 つと無い: プレースホルダートークンの後に長い空白が続いても線形で
 * なければならない（モジュール冒頭の危険性の注記が当てはまる — この解析は全エージェントの返答で走る）。
 * 完了の範囲は調整されており（文字ごとの例外先読み）、これも線形に保たれる。
 */
// The budget-position vocabulary, spelled ONCE for the whole idiom family:
// the stayed idiom and both completion tails read the same words. As a
// regex literal the family was hand-copied three times, and the copies had
// already drifted twice in two review rounds (`below` missing from one
// branch, the qualifiers from another).
//
// 日本語
// 予算位置の語彙を慣用句族全体で「1 回だけ」綴る: 「収まった」慣用句と 2 つの完了の末尾が同じ語を読む。
// 正規表現リテラルだった頃はこの族が手で 3 回コピーされ、2 回のレビューラウンドで既に 2 度ずれていた
// （ある分岐では `below` が欠け、別の分岐では修飾語が欠けた）。
// 【補足】文字列として定義し、下の new RegExp(...) で組み立てる。文字列内なので `\\s` のように
// バックスラッシュを二重にしている。
const BUDGET_QUALIFIED =
  '(?:under|within|below|inside)\\s+(?:the\\s+)?(?:tool(?:[- ]call)?\\s+)?budget';
const COMPLETION_TAIL = `(?:\\s+${BUDGET_QUALIFIED})?`;

/**
 * The same non-answer, written in Chinese.
 *
 * The line DETECTOR above has always been bilingual (`预算缺口` and the
 * full-width colon are in `GAP_HINT_RE`), but this classifier was not — so
 * under `general.outputLanguage: 中文` an agent's "nothing to disclose" became
 * a real gap. Measured on a live review of PR #9094: a reverse-audit agent
 * returned `Budget gap: 无 — 所有检查均完成，未触及工具预算上限。` ("none — all
 * checks completed, the tool budget was NOT reached") and the composed body
 * published `Not explored to full depth (tool budget reached)` quoting that
 * very sentence — the disclosure asserted the opposite of its own evidence.
 *
 * **The completion clause is a CLOSED VOCABULARY, not a span with exclusions.**
 * That is the whole design, and it is the second attempt: the first cut spelled
 * the clause as bounded `.{0,40}` spans that merely refused to cross `但`/`除`,
 * and two rounds of live review walked straight through it — a negation the
 * one-character lookbehind could not see (`还没有完成`, `未能完成`, `难以完成`),
 * a gap clause the span swallowed before the completion word
 * (`3 项未运行，其余完成`) or after it (`安全检查完成，渗透测试未进行`), and a
 * span that slid past a NEGATED completion to a later affirmed one. Every one
 * of those is the unsafe direction: this module's header states the asymmetry —
 * dropping a REAL gap certifies work that never happened, keeping a
 * placeholder only over-discloses.
 *
 * A closed vocabulary cannot be walked through, because there is nothing to
 * walk: the clause matches only if the ENTIRE text after the token is built
 * from these pieces, so any sentence carrying an actual gap simply fails to
 * match and is kept. Adding a phrase is a deliberate edit to this list, not a
 * side effect of loosening a quantifier.
 *
 * Shapes:
 *
 *  - a bare token (`无`, `没有`, `不适用`), optionally with the noun the brief
 *    uses (`无缺口`, `没有跳过的检查`);
 *  - a token, one separator, then the closed completion clause
 *    (`无 — 所有检查均完成`), optionally with one budget adverbial
 *    (`，未触及工具预算上限`).
 *
 * The token needs an explicit boundary — Chinese has no `\b`. `无` is a prefix
 * of `无法…` ("unable to…"), which is a REAL gap and must survive, so a token
 * is only a token when what follows it is punctuation, whitespace, a
 * separator, or the end of the text.
 *
 * 日本語
 * 中国語で書かれた同じ非回答。
 *
 * 上の行「検出器」は以前からバイリンガルだった（`预算缺口` と全角コロンは `GAP_HINT_RE` にある）が、
 * この分類器はそうではなかった — そのため `general.outputLanguage: 中文` ではエージェントの「申告する
 * ことなし」が本物の隙間になった。PR #9094 のライブレビューで実測: 逆監査エージェントが
 * `Budget gap: 无 — 所有检查均完成，未触及工具预算上限。`（「なし — 全ての確認を完了、ツール予算の上限には
 * 達していない」）を返し、作成された本文は `Not explored to full depth (tool budget reached)` としてその文を
 * 引用した — 申告が自身の証拠と正反対を主張していた。
 *
 * **完了節は「閉じた語彙」であり、除外付きの範囲ではない。** これが設計のすべてであり、2 回目の試みである:
 * 最初の版は節を `但`/`除` をまたがないだけの有界 `.{0,40}` 範囲として綴り、2 回のライブレビューがそれを
 * 素通りした — 1 文字の後読みでは見えない否定（`还没有完成`、`未能完成`、`难以完成`）、完了語の前
 * （`3 项未运行，其余完成`）や後（`安全检查完成，渗透测试未进行`）で範囲に飲み込まれた隙間節、否定された
 * 完了を越えて後の肯定された完了まで滑った範囲。どれも危険な方向である: このモジュールの冒頭が非対称性を
 * 述べている — 本物の隙間を捨てると行われなかった作業を認証し、プレースホルダーを残しても過剰開示に
 * なるだけ。
 *
 * 閉じた語彙は素通りされ得ない。通り抜ける余地が無いからである: トークンの後のテキスト「全体」がこれらの
 * 部品だけで組み立てられている場合にのみ節がマッチするので、実際の隙間を含む文はマッチに失敗して残される。
 * 語句の追加はこのリストへの意図的な編集であって、量指定子を緩めた副作用ではない。
 *
 * 形:
 *
 *  - 裸のトークン（`无`、`没有`、`不适用`）。指示書が使う名詞を伴ってもよい（`无缺口`、`没有跳过的检查`）。
 *  - トークン、区切り 1 つ、閉じた完了節（`无 — 所有检查均完成`）。予算副詞句 1 つを伴ってもよい
 *    （`，未触及工具预算上限`）。
 *
 * トークンには明示的な境界が必要 — 中国語には `\b` が無い。`无` は `无法…`（「…できない」）の接頭辞で
 * あり、それは本物の隙間なので残らなければならない。したがって直後が句読点、空白、区切り、テキスト末尾の
 * いずれかであるときにだけトークンとみなす。
 */
// No bare `检查` in the noun group: `没有检查` reads "did not check" — a live
// gap — and the module's rule for ambiguity is to KEEP. `无缺口` and
// `没有跳过的检查` are the documented placeholder nouns and still drop.
//
// 日本語
// 名詞グループに裸の `检查` は入れない: `没有检查` は「確認しなかった」と読め、生きた隙間であり、
// このモジュールの曖昧さへのルールは「残す」である。`无缺口` と `没有跳过的检查` は文書化された
// プレースホルダー名詞なので引き続き捨てる。
const ZH_TOKEN = '(?:无|没有|不适用|暂无)(?:缺口|跳过的?检查)?';
/** One separator, in the forms a model actually writes (double em-dash too). （モデルが実際に書く形の区切り 1 つ（二重の全角ダッシュも含む）。） */
const ZH_SEPARATOR = '[-—–]{1,2}|[、,，:：]';
/** "every planned check", spelled out — no free characters anywhere. （「計画された全ての確認」を綴ったもの — 自由な文字はどこにも無い。） */
const ZH_ALL = '(?:所有|全部|一切|全都|统统)';
const ZH_PLANNED = '(?:计划(?:内|中)?的?|预定的?|上述|以上|本轮)';
const ZH_CHECKS = '(?:检查|检查项|项检查|测试|审查|工作)';
const ZH_DONE = '(?:均|都|皆)?(?:已|均已|都已)?(?:完成|完毕|结束|做完)';
/** The one adverbial allowed after the completion word. （完了語の後に許される唯一の副詞句。） */
const ZH_BUDGET_TAIL =
  '(?:[，,、]?\\s*(?:未触及|未达到|未超出|未用尽|没有触及|在|不超过)' +
  '(?:工具)?(?:调用)?预算(?:上限|限制|范围内)?)?';
// ？ (U+FF1F) and 、 (U+3001) mirror the fold key's trailing strip:
// a wrapped placeholder's inner text must judge identically to its
// bare form, which loses those tails before the classifier sees it.
// 日本語: ？（U+FF1F）と 、（U+3001）は重複判定キーの末尾除去に合わせたもの: 囲まれたプレースホルダーの
// 内側テキストは裸の形と同一に判定されなければならず、裸の形は分類器に届く前にそれらの末尾を失っている。
const ZH_TAIL = '[。．.!！…,，;；:：？、\\s]*$';
// NO whitespace between the pieces. Four optional groups chained across `\s*`
// is the overlapping-quantifier shape this module's header bans and its
// 'stays linear on pathological inputs' test exists for — and Chinese does not
// put spaces between these tokens anyway, so the quantifiers bought nothing
// but the backtracking. Whitespace is allowed exactly once, after the
// separator, where a model actually types it.
//
// 日本語
// 部品の間に空白は入れない。4 つの任意グループを `\s*` でつなぐのは、このモジュール冒頭が禁じ、
// 「病的な入力でも線形を保つ」テストが存在する理由である、重なり合う量指定子の形である — しかも中国語は
// そもそもこれらのトークンの間に空白を入れないので、量指定子が買っていたのはバックトラッキングだけ
// だった。空白はモデルが実際に打つ場所、区切りの後に 1 回だけ許す。
const ZH_COMPLETION_CLAUSE = `${ZH_ALL}?${ZH_PLANNED}?${ZH_CHECKS}?${ZH_DONE}${ZH_BUDGET_TAIL}`;
const ZH_PLACEHOLDER =
  `${ZH_TOKEN}(?:${ZH_TAIL}` +
  `|\\s*(?:${ZH_SEPARATOR})\\s*${ZH_COMPLETION_CLAUSE}${ZH_TAIL})`;

// 【補足】上の JSDoc で説明した形を 1 つの正規表現に合成したもの。先頭から順に:
//   1. `<...>` テンプレート、2. 記号のみ、3. 中国語のプレースホルダー、
//   4. 英語トークン（none / n/a / nothing / no gaps など）+ 末尾句読点・非回答慣用句・
//      「stayed under budget」・完了慣用句・括弧付き完了節。
// `(?!...)` は否定先読み（but/except 等の例外語を範囲がまたがないようにする）、
// `(?<!...)` は否定後読み（直前が none/no/never 等の否定語なら完了とみなさない）。
const PLACEHOLDER_GAP_RE = new RegExp(
  '^(?:<[^>]*>$' +
    '|[-—*_~`]+$' +
    `|${ZH_PLACEHOLDER}` +
    '|(?:none|n/a|nothing|no (?:gaps?|checks?))\\b(?:' +
    '[.!…,;:\\s]*$' +
    '|\\s+(?:skipped|found|to report)\\b[.!…,;:\\s]*$' +
    `|\\s*[-—–]\\s*(?:stayed\\s+${BUDGET_QUALIFIED}\\b[.!…,;:\\s]*$` +
    '|(?:all|every(?:thing)?|planned|further|no further)\\b' +
    '(?:(?!\\b(?:but|except|excepting|excluding)\\b).)*' +
    '(?<!\\b(?:none|nothing|no|zero|never|not)\\s)' +
    `\\b(?:complete[ds]?|done|finished|covered)\\b${COMPLETION_TAIL}[.!…,;:\\s]*$)` +
    '|\\s*\\(\\s*(?:all|every(?:thing)?)\\b' +
    '(?:(?!\\b(?:but|except|excepting|excluding)\\b)[^()])*' +
    '(?<!\\b(?:none|nothing|no|zero|never|not)\\s)' +
    `\\b(?:complete[ds]?|done|finished|covered)\\b${COMPLETION_TAIL}[.!…,;:\\s]*\\)\\s*$` +
    '))',
  'i',
);

/** Keep an operator-facing NOTE readable; a gap names a check, not an essay. （オペレーター向けの NOTE を読みやすく保つ。隙間は確認項目を名指すもので、作文ではない。） */
const MAX_GAP_LENGTH = 160;
const MAX_GAPS_PER_AGENT = 8;

/**
 * Dangerous codepoints stripped from a gap before it can reach a terminal
 * or a posted body: C0 and C1 controls (U+009B is an 8-bit CSI), DEL, the
 * Unicode line separators (U+2028/29 — ECMAScript line terminators, which
 * would otherwise truncate silently downstream), and the bidi embedding /
 * override range U+202A-U+202E.
 *
 * 日本語
 * 隙間の文字列がターミナルや投稿本文に届く前に取り除く危険なコードポイント: C0/C1 制御文字（U+009B は
 * 8 ビットの CSI）、DEL、Unicode の行区切り（U+2028/29 — ECMAScript の行終端子で、そうしないと下流で
 * 黙って切り詰められる）、双方向テキストの埋め込み/上書き範囲 U+202A〜U+202E。
 * 【補足】セキュリティ対策: エージェント（LLM）の出力はそのまま信頼できないため、端末制御シーケンスの
 * 注入（ANSI エスケープ）や Trojan Source 型の表示偽装を防ぐ。
 */
const DANGEROUS_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/g;

/** Markdown wrapper pairs stripped only SYMMETRICALLY — never one side. （Markdown の囲み記号の組。必ず「対称に」両側を剥がし、片側だけは剥がさない。） */
const WRAPPER_PAIRS: Array<[string, string]> = [
  ['**', '**'],
  ['__', '__'],
  ['*', '*'],
  ['_', '_'],
  ['~', '~'],
  ['`', '`'],
];

// 【補足】`**text**` → `text` のように、両端が同じ囲み記号の間は変化が無くなるまで繰り返し剥がす
// （例: `**\`x\`**` → `` `x` `` → `x`）。
function stripWrappers(s: string): string {
  let out = s;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of WRAPPER_PAIRS) {
      if (
        out.length > open.length + close.length &&
        out.startsWith(open) &&
        out.endsWith(close)
      ) {
        out = out.slice(open.length, out.length - close.length).trim();
        changed = true;
      }
    }
  }
  return out;
}

// Both scripts' trailing punctuation: the fold key promises that a gap
// restated with and without a trailing stop discloses once, and a key that
// stripped only the ASCII set kept `渗透测试未进行。` and `渗透测试未进行` as
// two gaps — double-spending MAX_GAPS_PER_AGENT slots in exactly the
// output language the ZH branch exists for. The class mirrors ZH_TAIL's
// full stop set — including the fullwidth full stop ．(U+FF0E) beside 。
// (U+3002): the classifier treats both as trailing, and a fold key that
// dropped only one of them kept the double-spend open for the other.
//
// 日本語
// 両方の文字体系の末尾句読点: 重複判定キーは「末尾の句点の有無だけが違う同じ隙間は 1 回だけ開示する」と
// 約束しており、ASCII の集合だけを除去するキーは `渗透测试未进行。` と `渗透测试未进行` を 2 つの隙間として
// 残した — まさに ZH 分岐が存在する出力言語で MAX_GAPS_PER_AGENT の枠を二重に消費する。この文字クラスは
// ZH_TAIL の句点集合に合わせており、。（U+3002）の横の全角ピリオド ．（U+FF0E）も含む: 分類器は両方を
// 末尾として扱うので、片方だけを除去するキーではもう片方で二重消費が残っていた。
const TRAILING_GAP_CHAR_RE = /[.!…,;:\s。，；：！？、．]/;

/** Trailing punctuation/whitespace strip for the normalize and fold keys. （正規化キーと重複判定キーのための末尾句読点・空白の除去。） */
function stripTrailingGapChars(s: string): string {
  // Walked backwards rather than replaced with an end-anchored class run:
  // that shape backtracks quadratically when a long run fails to reach
  // the end.
  // 日本語: 末尾固定の文字クラス連続での置換ではなく後ろから歩く: その形は長い連続が末尾に届かない
  // 場合に二次的なバックトラッキングを起こす。
  let end = s.length;
  while (end > 0 && TRAILING_GAP_CHAR_RE.test(s.charAt(end - 1))) end--;
  return s.slice(0, end);
}

/** Truncate on code points — a slice through a surrogate pair is mojibake. （コードポイント単位で切り詰める — サロゲートペアの途中で切ると文字化けする。） */
// 【補足】JS の文字列は UTF-16 で、`s.slice()` は UTF-16 コード単位で切る。`[...s]`（スプレッド）は
// コードポイント単位に分割するので、絵文字などのサロゲートペアを壊さない。
function truncateGap(s: string): string {
  const points = [...s];
  return points.length > MAX_GAP_LENGTH
    ? `${points.slice(0, MAX_GAP_LENGTH).join('')}…`
    : s;
}

/**
 * Every budget-gap disclosure in an agent's final return, sanitized for the
 * two places it lands: an operator's terminal (stderr NOTE) and the posted
 * review body. Dangerous codepoints are stripped, each gap is capped in
 * length (on code points) and the list in count, duplicates are folded
 * (an agent that states its gap mid-return and restates it in the summary
 * disclosed one gap, not two), and placeholder text (the brief's own
 * `<the check>` template, `none` in any punctuation) is dropped rather
 * than handed to the orchestrator as a gap to rule on.
 *
 * 日本語
 * エージェントの最終返答に含まれる全ての予算隙間（budget gap）の申告を、着地先 2 か所 — オペレーターの
 * ターミナル（stderr の NOTE）と投稿されるレビュー本文 — 向けに無害化して返す。危険なコードポイントは
 * 除去し、各隙間は長さ（コードポイント単位）を、一覧は件数を制限し、重複はまとめ（返答の途中で隙間を述べ
 * 要約で再度述べたエージェントは隙間を 1 つ申告したのであって 2 つではない）、プレースホルダー（指示書
 * 自身の `<the check>` テンプレート、句読点が何であれ `none`）はオーケストレーターに判定対象の隙間として
 * 渡さず捨てる。
 */
// 【補足】lib/coverage.ts（check-coverage の集計）がエージェント記録の finalText に対して呼ぶ。
// 処理の流れ（各行について）:
//   1. ``` / ~~~ のフェンス内と `>` 引用行はスキップ（形式の「引用」を「使用」と誤読しない）。
//   2. 危険文字を空白に置換してから BUDGET_GAP_LINE_RE でマッチ。
//   3. コードスパン形式・Markdown 囲みを剥がし、末尾句読点を除去して正規化。
//   4. 括弧を剥がした形を PLACEHOLDER_GAP_RE で判定し、プレースホルダーなら捨てる。
//   5. 小文字化したキーで重複排除し、切り詰めて追加。最大 MAX_GAPS_PER_AGENT 件で打ち切る。
export function budgetGapDisclosures(finalText: string): string[] {
  if (!GAP_HINT_RE.test(finalText)) return [];
  const gaps: string[] = [];
  const seen = new Set<string>();
  let inFence = false;
  for (const line of finalText.split(/\r?\n/)) {
    if (/^[ \t]*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // A blockquote is a quotation by definition; the agent is citing the
    // format (a brief, another agent's return), not using it.
    // 日本語: 引用（blockquote）は定義上引用であり、エージェントは形式（指示書や他エージェントの返答）を
    // 引いているのであって使っているのではない。
    if (/^[ \t]*>/.test(line)) continue;
    // Sanitized BEFORE matching: U+2028/29 are line terminators to the
    // regex dot, and a gap carrying one would otherwise fail the match and
    // vanish — silent loss in a channel whose promise is delivery. The
    // pre-trim keeps the greedy end-anchored capture's code-span
    // `endsWith` semantics on lines with trailing whitespace.
    //
    // 日本語
    // マッチの「前に」無害化する: U+2028/29 は正規表現のドットにとって行終端子であり、それを含む隙間は
    // マッチに失敗して消えてしまう — 届けることを約束する経路での黙った欠落である。事前の末尾トリムは、
    // 末尾空白のある行でも、貪欲な末尾固定キャプチャのコードスパン `endsWith` の意味を保つ。
    const sanitized = line.replace(DANGEROUS_CHARS_RE, ' ').trimEnd();
    const m = BUDGET_GAP_LINE_RE.exec(sanitized);
    if (!m) continue;
    // A line written as a code span (`Budget gap: …`) is only taken when
    // the backtick closes — and then unwrapped with its partner, so a
    // symbol the gap itself names in backticks keeps both of its own.
    //
    // 日本語
    // コードスパンとして書かれた行（`Budget gap: …`）は、バッククォートが閉じている場合にだけ採用し、
    // その相方と一緒に外す。こうすると、隙間自身がバッククォートで名指すシンボルは自分の両側を保つ。
    let raw = m[2] ?? '';
    if (m[1] === '`') {
      if (!raw.endsWith('`')) continue;
      raw = raw.slice(0, -1);
    }
    raw = stripWrappers(raw.trim()).trim();
    const normalized = stripTrailingGapChars(raw).trim();
    // Judged on the paren-stripped text, bare and wrapped alike, by the
    // one strict classifier — its doc names why the shapes are narrow.
    // Both paren shapes: under `outputLanguage: 中文` the full-width pair
    // （U+FF08/U+FF09）is what an IME produces, and a strip that knew only
    // the ASCII pair let `（无 — 所有检查均完成）` through as a phantom gap —
    // the #9094 incident shape this classifier exists to kill, surviving
    // in exactly the output language the ZH branch was added for. Only a
    // SYMMETRIC pair is unwrapped, so a mixed or unbalanced wrap stays
    // whole and errs toward disclosure. The inner text is trailing-stripped
    // exactly as the bare form already was (`normalized` above): the EN tail
    // classes are ASCII-only, so a wrapped `none。` kept its CJK tail and
    // survived as a phantom while its identical bare twin dropped — one
    // normalize, one judgment, bare and wrapped alike.
    //
    // 日本語
    // 括弧を剥がしたテキストに対し、裸でも囲み付きでも同じ 1 つの厳格な分類器で判定する — 形が狭い理由は
    // その JSDoc に書いてある。括弧は 2 種類とも扱う: `outputLanguage: 中文` では IME が生成するのは全角の
    // 組（U+FF08/U+FF09）であり、ASCII の組しか知らない除去では `（无 — 所有检查均完成）` が幻の隙間として
    // 素通りした — この分類器が潰すために存在する #9094 事件の形が、まさに ZH 分岐を追加した出力言語で
    // 生き残っていた。「対称な」組だけを外すので、混在や不均衡な囲みはそのまま残り、開示する側に倒れる。
    // 内側テキストは裸の形（上の `normalized`）とまったく同じく末尾除去する: 英語の末尾クラスは ASCII のみ
    // なので、囲まれた `none。` は CJK の末尾を残して幻として生き残り、同一の裸の双子は捨てられていた —
    // 正規化は 1 つ、判定も 1 つ、裸でも囲み付きでも同じ。
    const unparenthesized = stripTrailingGapChars(
      (normalized.startsWith('(') && normalized.endsWith(')')) ||
        (normalized.startsWith('（') && normalized.endsWith('）'))
        ? normalized.slice(1, -1).trim()
        : normalized,
    );
    if (normalized.length === 0 || PLACEHOLDER_GAP_RE.test(unparenthesized)) {
      continue;
    }
    // Folded on the same normalized text the classifier judged, so one gap
    // restated with and without parentheses — `(auth flow untested.)` and
    // `auth flow untested` — discloses once.
    // 日本語: 分類器が判定したのと同じ正規化済みテキストで重複をまとめるので、括弧の有無だけが違う同じ
    // 隙間 — `(auth flow untested.)` と `auth flow untested` — は 1 回だけ開示される。
    const key = unparenthesized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    gaps.push(truncateGap(raw));
    if (gaps.length >= MAX_GAPS_PER_AGENT) break;
  }
  return gaps;
}

/**
 * `finalText` with its budget-gap disclosure lines removed — what the
 * reverse-audit retirement judges a receipt on, so an agent's admission of
 * what it skipped can neither serve as the receipt's substance nor block a
 * receipt that is substantive without it.
 *
 * 日本語
 * 予算隙間の申告行を取り除いた `finalText`。逆監査の退役判定が受領書（receipt）を判断する対象であり、
 * エージェントが何を飛ばしたかの自白が、受領書の中身として扱われることも、それ抜きで中身のある受領書を
 * 妨げることも無いようにする。
 */
// 【補足】lib/retirement.ts の受領書判定から呼ばれる。フェンス・引用の扱いは budgetGapDisclosures() と同じだが、
// こちらはフェンス行そのものは残す（申告行だけを除去し、それ以外の本文は変えない）。
export function stripBudgetGapLines(finalText: string): string {
  if (!GAP_HINT_RE.test(finalText)) return finalText;
  const kept: string[] = [];
  let inFence = false;
  for (const line of finalText.split(/\r?\n/)) {
    const fence = /^[ \t]*(?:```|~~~)/.test(line);
    if (fence) inFence = !inFence;
    if (
      !fence &&
      !inFence &&
      !/^[ \t]*>/.test(line) &&
      BUDGET_GAP_LINE_RE.test(line)
    ) {
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

// 【補足】任意の値を「0 以上の整数」に洗い流す。数値に変換できない・非有限・0 以下はすべて 0。
// usableLineCount() と違い「不明」と「ゼロ」を区別しない（上記 usableLineCount の JSDoc 参照）。
function sane(n: unknown): number {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
