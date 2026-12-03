/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lib/convergence.ts（/review の複数ラウンドにわたる「収束診断」）の単体テスト。
// - diagnoseConvergence(): 前ラウンドの台帳（ledger、prev）と今ラウンドの下書き指摘（drafts）を比べ、
//   再発クラスター（同じファイルに指摘が出続ける）と「新規指摘数が減っていない」傾向を検出する。
// - renderConvergenceDiagnosis() / recommendationsFor() / renderMechanismHealth(): 診断結果を
//   英語・中国語の文章と推奨コードに変換する（compose-review.ts がレビュー本文に載せる）。
// - convergenceAssessment() / convergenceAdvisory(): Critical が残り続けるループで「残余リスクを
//   受け入れてマージ」（land-with-residual-risk）を助言する。
// いずれも助言だけを行う純粋関数なので、テストは入力オブジェクトを組み立てて戻り値を比べる形になる。
// 誤検出（健全なループに警告を出す）と見逃しの両方を、具体的な形ごとに固定している。
import { describe, it, expect } from 'vitest';
import {
  diagnoseConvergence,
  isFreshDraft,
  recommendationsFor,
  renderConvergenceDiagnosis,
  renderMechanismHealth,
  MAX_RENDERED_CLUSTERS,
  convergenceAssessment,
  convergenceAdvisory,
  LAND_WITH_RESIDUAL_RISK,
  type ConvergenceDiagnosis,
  type DraftedFinding,
  type ConvergenceFacts,
} from './convergence.js';
import {
  LEDGER_MAX_FILE,
  LEDGER_MAX_ROUND,
  LEDGER_MAX_TITLE,
  type LedgerFinding,
} from './ledger.js';

// 【補足】テスト用の台帳エントリーを作るヘルパー。id は `R<ラウンド>-<連番>`（例: R3-2）、重大度 sev は 'S'（Suggestion）。
const f = (id: string, file: string): LedgerFinding => ({
  id,
  sev: 'S',
  file,
  title: 't',
});

/** A fresh drafted finding, or — with an id — a re-post of an earlier one. （新規の下書き指摘を作る。id を渡すと、以前のラウンドの指摘の再投稿を表す） */
const d = (file: string, carriedId?: string): DraftedFinding =>
  carriedId === undefined ? { file } : { file, carriedId };

// 【補足】diagnoseConvergence() が「いつ診断を出すか（トリガー表）」の検証。null は「何も言わない」を意味する。
// 引数の round は今のラウンド番号、posted は今ラウンドの投稿数、prev は前ラウンドの記録
// （posted: 投稿数、fresh: 新規指摘数、findings: 台帳）、floor は投稿下限の段階を表す。
describe('diagnoseConvergence — the trigger table', () => {
  it('says nothing when the loop looks healthy', () => {
    // Shrinking volume, no repeated file: the shape that must NOT produce a
    // paragraph. Null rather than an empty diagnosis, so a caller cannot
    // render a section that says nothing.
    //
    // 日本語
    // 件数が減っていて、同じファイルの繰り返しもない: 診断の段落を出しては「いけない」形。
    // 空の診断ではなく null を返すので、呼び出し側が中身のない節を描画することはできない。
    expect(
      diagnoseConvergence({
        round: 4,
        posted: 2,
        prev: { posted: 7, findings: [f('R3-1', 'a.ts')] },
        drafts: [d('b.ts')],
        floor: 'o',
      }),
    ).toBeNull();
  });

  // 【補足】以前のラウンドで指摘のあったファイル（a.ts）に今回も指摘が出れば、再発クラスターとして報告する。
  it('fires on a file that carried findings before and carries more now', () => {
    const r = diagnoseConvergence({
      round: 4,
      posted: 2,
      prev: {
        posted: 9,
        findings: [f('R2-1', 'a.ts'), f('R3-2', 'a.ts'), f('R3-3', 'z.ts')],
      },
      drafts: [d('a.ts'), d('a.ts'), d('new.ts')],
      floor: 'o',
    })!;
    expect(r.clusters).toEqual([
      { file: 'a.ts', priorRounds: [2, 3], thisRound: 2 },
    ]);
    // Recurrence alone is enough — the volume is falling here.
    // 再発だけで十分に発火する — ここでは件数自体は減っている。
    expect(r.volumeNotShrinking).toBe(false);
  });

  it('reads the prior rounds off the carried ids, not off a count', () => {
    // The ids are the rounds the REPORT used, which is what makes the
    // rendered sentence checkable against the PR's own history.
    //
    // 日本語
    // ID は「レポートが使った」ラウンドを表すので、描画された文を PR 自身の履歴と照合できる。
    const r = diagnoseConvergence({
      round: 9,
      posted: 1,
      prev: {
        posted: 5,
        findings: [f('R2-1', 'a.ts'), f('R7-4', 'a.ts'), f('R5-9', 'a.ts')],
      },
      drafts: [d('a.ts')],
      floor: 'o',
    })!;
    expect(r.clusters[0].priorRounds).toEqual([2, 5, 7]);
  });

  it('ignores entries whose id is not one, and every non-path stand-in', () => {
    // A malformed side-file entry contributes no cluster rather than a
    // wrong one; `(body)` is where unanchorable Criticals live and
    // `(unknown)` is a comment that arrived without a path — neither is a
    // file anyone can cluster on, and neither may be NAMED as one in a
    // posted paragraph. Separated by the ledger's flag, which marks the
    // EXCEPTION: a real file spelled like a stand-in carries it, a stand-in
    // carries none — see the real-file test below.
    //
    // 日本語
    // 不正な形式のエントリーは誤ったクラスターを作るのではなく、何も寄与しない。`(body)` は
    // 行に紐付けられない Critical の置き場で、`(unknown)` はパスなしで届いたコメントである — どちらも
    // クラスターの対象にできるファイルではなく、投稿される段落でファイルとして「名指し」してもならない。
    // 両者は台帳のフラグで区別され、フラグは「例外」の側に付く: 代替名と同じ綴りの実ファイルが
    // フラグを持ち、代替名（stand-in）は持たない — 下の実ファイルのテストを参照。
    expect(
      diagnoseConvergence({
        round: 4,
        posted: 1,
        prev: {
          posted: 9,
          findings: [
            { id: 'nonsense', sev: 'C', file: 'a.ts', title: 't' },
            f('R2-1', '(body)'),
            f('R2-2', '(unknown)'),
          ],
        },
        drafts: [d('a.ts'), d('(body)'), d('(unknown)')],
        floor: 'o',
      }),
    ).toBeNull();
  });

  // 【補足】ラウンド 3 以降で、投稿数が前回と同じ（flat）か増えた（grew）場合に「件数が減っていない」と判定する。
  it('fires on volume that is not shrinking, from round 3', () => {
    const flat = diagnoseConvergence({
      round: 3,
      posted: 5,
      prev: { posted: 5, fresh: 1, findings: [] },
      drafts: [d('a.ts')],
      floor: 'o',
    })!;
    expect(flat.volumeNotShrinking).toBe(true);
    expect(flat.clusters).toEqual([]);

    const grew = diagnoseConvergence({
      round: 3,
      posted: 6,
      prev: { posted: 5, fresh: 1, findings: [] },
      drafts: [d('a.ts'), d('b.ts')],
      floor: 'o',
    })!;
    expect(grew.volumeNotShrinking).toBe(true);
  });

  it('stays silent on a loop that posted nothing — zero is where convergence lands', () => {
    // `0 >= 0` is arithmetically "not shrinking" and semantically the
    // opposite: a round that posted nothing is the observation the trend
    // exists to find, so narrating "the volume is not falling" there would
    // flag the settled state as the unsettled one.
    //
    // 日本語
    // `0 >= 0` は算術的には「減っていない」が、意味としては逆である: 何も投稿しなかったラウンドこそ
    // 傾向の観察が見つけたいものであり、そこで「件数が減っていない」と語ると、落ち着いた状態を
    // 落ち着かない状態として警告してしまう。
    expect(
      diagnoseConvergence({
        round: 7,
        posted: 0,
        prev: { posted: 0, fresh: 0, findings: [] },
        drafts: [],
        floor: 'o',
      }),
    ).toBeNull();
    // And the round that lands on zero from above is the clearest possible
    // shrink.
    //
    // 日本語
    // そして上から 0 に着地したラウンドは、最もはっきりした減少である。
    expect(
      diagnoseConvergence({
        round: 7,
        posted: 0,
        prev: { posted: 6, fresh: 6, findings: [] },
        drafts: [],
        floor: 'o',
      }),
    ).toBeNull();
  });

  it('will not measure a trend against a settled predecessor', () => {
    // `N >= 0` is true for every N, so a zero-posting predecessor would fire
    // the signal on the healthiest shape there is: fix everything, settle at
    // zero, push again, get new findings. Zero survives the whole
    // persistence chain by design, so this state is reachable.
    //
    // 日本語
    // `N >= 0` はどんな N でも真なので、投稿 0 の前ラウンドを基準にすると最も健全な形
    // （すべて直す → 0 で落ち着く → 再 push → 新しい指摘）で信号が出てしまう。0 という値は
    // 設計上永続化の連鎖をすべて生き残るので、この状態は実際に起こりうる。
    expect(
      diagnoseConvergence({
        round: 5,
        posted: 4,
        prev: { posted: 4, fresh: 0, findings: [] },
        drafts: [d('a.ts')],
        floor: 'o',
      }),
    ).toBeNull();
    // A genuine flat trend still fires.
    // 本当に横ばいの傾向なら、引き続き発火する。
    expect(
      diagnoseConvergence({
        round: 5,
        posted: 2,
        prev: { posted: 2, fresh: 1, findings: [] },
        drafts: [d('a.ts')],
        floor: 'o',
      }),
    ).not.toBeNull();
  });

  it('holds the volume signal until round 3 — one step is not a trend', () => {
    // The counts must SATISFY every other conjunct, or the round guard is
    // not what the assertion measures: one fresh draft against `prev.fresh: 5`
    // already fails `1 >= 5`, and the test passed with or without the gate.
    //
    // 日本語
    // 件数は他のすべての条件を「満たして」いなければならない。さもないと、この検証が測っているのは
    // ラウンドの条件ではなくなる: `prev.fresh: 5` に対して新規下書き 1 件ではすでに `1 >= 5` が成り立たず、
    // ゲートの有無にかかわらずテストが通っていた。
    const shape = {
      posted: 9,
      prev: { posted: 5, fresh: 1, findings: [] },
      drafts: [d('a.ts')],
      floor: 'o' as const,
    };
    expect(diagnoseConvergence({ ...shape, round: 2 })).toBeNull();
    expect(diagnoseConvergence({ ...shape, round: 3 })).not.toBeNull();
  });

  it('cannot evaluate a trend it never recovered', () => {
    // Absence makes the signal unevaluable, never true: a predecessor that
    // recorded no counts is not a predecessor that posted nothing.
    //
    // 日本語
    // 記録がないことは信号を「評価不能」にするのであって、真にはしない: 件数を記録していない前ラウンドは、
    // 何も投稿しなかった前ラウンドとは違う。
    expect(
      diagnoseConvergence({
        round: 6,
        posted: 9,
        prev: { findings: [] },
        drafts: [d('a.ts')],
        floor: 'o',
      }),
    ).toBeNull();
    // A total without a fresh count is the pre-field marker: the trend runs
    // on new findings, so it is unevaluable rather than measured on totals.
    //
    // 日本語
    // fresh のない合計だけの記録は、そのフィールドが導入される前の印である: 傾向は新規指摘に基づくので、
    // 合計で測るのではなく評価不能とする。
    expect(
      diagnoseConvergence({
        round: 6,
        posted: 9,
        prev: { posted: 4, findings: [] },
        drafts: [d('a.ts')],
        floor: 'o',
      }),
    ).toBeNull();
  });

  it('does not count a re-posted still-standing finding as activity', () => {
    // Step 6 re-posts every unfixed ledger Critical under its ORIGINAL id.
    // A single Critical nobody has fixed therefore arrives every round: read
    // as activity it fires the cluster ("1 more now" with no new finding
    // ever appearing) AND the flat-volume trend, forever — at the steady
    // state, which is the opposite of what both signals mean.
    //
    // 日本語
    // Step 6 は修正されていない台帳の Critical を、すべて「元の」ID で再投稿する。そのため誰も直さない
    // Critical が 1 件あると、毎ラウンド届くことになる: それを活動として読むと、クラスター（新しい指摘は
    // 一度も現れないのに「今回さらに 1 件」）と横ばいの傾向の両方が永遠に発火する — 定常状態なのに。
    // これは両方の信号の意味と正反対である。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: { posted: 1, findings: [f('R2-1', 'src/parser.ts')] },
        drafts: [d('src/parser.ts', 'R2-1')],
        floor: 'o',
      }),
    ).toBeNull();
  });

  it('treats a stray id that names no standing entry as a new finding', () => {
    // Step 6 teaches the model to lead a re-post with `R1-2: <the claim>`,
    // and models emit stray ids at the head of a claim line. Trusted on the
    // token alone, a genuinely new finding written that way vanishes from
    // both signals — out of its file's cluster and out of the activity
    // guard — and a round of real new work reads as the steady state.
    //
    // 日本語
    // Step 6 はモデルに、再投稿の先頭に `R1-2: <主張>` と書くよう教えており、モデルは主張の行頭に
    // 無関係な ID を書くことがある。トークンだけを信用すると、そのように書かれた本当に新しい指摘が
    // 両方の信号から消え（ファイルのクラスターからも活動の判定からも外れ）、実際に新しい作業をした
    // ラウンドが定常状態のように読まれてしまう。
    const r = diagnoseConvergence({
      round: 4,
      posted: 1,
      prev: {
        posted: 1,
        fresh: 1,
        complete: true,
        findings: [f('R2-1', 'src/a.ts')],
      },
      drafts: [d('src/a.ts', 'R2-99')],
      floor: 'o',
    })!;
    expect(r.clusters).toEqual([
      { file: 'src/a.ts', priorRounds: [2], thisRound: 1 },
    ]);
    expect(r.fresh).toBe(1);
  });

  it('will not call a re-post fresh over a list that may have shed it', () => {
    // The work list keeps the id when the list is shortened (continuity
    // wins), so reading the same comment as first-time work makes one marker
    // say two things — and posts "the rate of new findings is not falling"
    // every round on a loop doing no new work.
    //
    // 日本語
    // 作業リストは短縮されても ID を保持する（連続性を優先する）。そのため同じコメントを初回の作業として
    // 読むと 1 つの印が 2 つの意味を持つことになり、新しい作業をしていないループに対して毎ラウンド
    // 「新規指摘の割合が下がっていない」と投稿してしまう。
    const shed = diagnoseConvergence({
      round: 4,
      posted: 2,
      prev: { posted: 2, fresh: 2, findings: [], truncated: true },
      drafts: [d('src/a.ts', 'R3-7'), d('src/b.ts', 'R3-8')],
      floor: 'o',
    });
    expect(shed).toBeNull();
    // Over a list known WHOLE, the same ids are strays and count as new.
    // リストが「完全」だと分かっている場合、同じ ID は無関係なものとして新規に数える。
    const whole = diagnoseConvergence({
      round: 4,
      posted: 2,
      prev: { posted: 2, fresh: 2, complete: true, findings: [] },
      drafts: [d('src/a.ts', 'R3-7'), d('src/b.ts', 'R3-8')],
      floor: 'o',
    })!;
    expect(whole.fresh).toBe(2);
  });

  it('still clusters a genuinely new finding in a re-posted file', () => {
    // The exclusion is per-comment, not per-file: the file is still
    // regenerating work, and that is exactly what the signal is for.
    //
    // 日本語
    // 除外はファイル単位ではなくコメント単位: そのファイルは依然として作業を生み続けており、
    // それこそが信号の目的である。
    const r = diagnoseConvergence({
      round: 3,
      posted: 2,
      prev: { posted: 1, findings: [f('R2-1', 'src/parser.ts')] },
      drafts: [d('src/parser.ts', 'R2-1'), d('src/parser.ts')],
      floor: 'o',
    })!;
    expect(r.clusters).toEqual([
      { file: 'src/parser.ts', priorRounds: [2], thisRound: 1 },
    ]);
    // The volume fact stays the honest posted total, re-posts included.
    // 件数の事実は、再投稿を含む正直な投稿総数のまま。
    expect(r.posted).toBe(2);
  });

  it('treats an id this round would mint as fresh, not as carried', () => {
    // "Carried" means minted in an EARLIER round; the comparison is strict
    // so a same-round id cannot silently erase this round's own work. The id
    // is IN the work list, so the stray-id branch cannot be what decides it
    // — the final `minted >= round` comparison is.
    //
    // 日本語
    // 「持ち越し（carried）」は「以前の」ラウンドで採番されたことを意味する。比較は厳密（>=）なので、
    // 同じラウンドの ID が今ラウンド自身の作業を黙って消すことはない。この ID は作業リストに「含まれて」
    // いるので、判定を決めるのは無関係 ID の分岐ではなく、最後の `minted >= round` の比較である。
    const r = diagnoseConvergence({
      round: 3,
      posted: 1,
      prev: {
        posted: 1,
        fresh: 1,
        findings: [f('R2-1', 'a.ts'), f('R3-1', 'a.ts')],
      },
      drafts: [d('a.ts', 'R3-1')],
      floor: 'o',
    })!;
    expect(r.clusters[0].thisRound).toBe(1);
    expect(r.fresh).toBe(1);
  });

  it('orders clusters by new work now, then by depth, then by path', () => {
    // This round's count leads: the prior-round depth measures the wrong
    // thing for the sentence it ranks — the previous ledger is a POSTING
    // set, so depth grows exactly where nothing is being fixed — and it is
    // the key a stranger can set with one marker full of legal ids.
    //
    // 日本語
    // 今ラウンドの件数を先頭のキーにする: 以前のラウンドの深さは、それが順位付けする文にとって
    // 誤ったものを測る — 前回の台帳は「投稿」の集合なので、深さはまさに何も直されていない所で増える —
    // しかも、合法な ID を詰め込んだ印 1 つで部外者が操作できるキーでもある。
    const r = diagnoseConvergence({
      round: 5,
      posted: 4,
      prev: {
        posted: 9,
        findings: [
          f('R2-1', 'persistent.ts'),
          f('R3-1', 'persistent.ts'),
          f('R4-1', 'busy.ts'),
          f('R4-2', 'quiet.ts'),
        ],
      },
      drafts: [d('persistent.ts'), d('busy.ts'), d('busy.ts'), d('quiet.ts')],
      floor: 'o',
    })!;
    expect(r.clusters.map((c) => c.file)).toEqual([
      'busy.ts',
      'persistent.ts',
      'quiet.ts',
    ]);
  });

  it('breaks path ties on code units, not on the runtime locale', () => {
    // `localeCompare` collates by locale: under en_US `é` sorts before `z`,
    // by code unit it sorts after (U+00E9 > U+007A). The clustered paths
    // belong to whatever repository is under review, and the CI bot's locale
    // need not match a maintainer's — so the tie-break must not consult one.
    //
    // 日本語
    // `localeCompare` はロケールに従って照合する: en_US では `é` は `z` より前だが、コード単位では後
    // （U+00E9 > U+007A）。クラスターになるパスはレビュー対象のリポジトリのものであり、CI ボットの
    // ロケールがメンテナーのものと一致する保証はない — だから同順位の解決にロケールを使ってはならない。
    const r = diagnoseConvergence({
      round: 5,
      posted: 2,
      prev: { posted: 9, findings: [f('R2-1', 'é.ts'), f('R2-2', 'z.ts')] },
      drafts: [d('é.ts'), d('z.ts')],
      floor: 'o',
    })!;
    expect(r.clusters.map((c) => c.file)).toEqual(['z.ts', 'é.ts']);
  });

  it('clusters a real file whose name matches a stand-in', () => {
    // The stand-ins are legal filenames — git permits `(body)` — so a reader
    // that excluded them BY VALUE dropped exactly that file from clustering
    // while claiming to drop a stand-in. The ledger's flag is what separates
    // them, and it marks the EXCEPTION — the real file carries it, the
    // stand-in carries none.
    //
    // 日本語
    // 代替名は合法なファイル名でもある（git は `(body)` を許す）。そのため値で除外する読み手は、
    // 代替名を落とすつもりで、まさにその実ファイルをクラスターから落としていた。両者を区別するのは
    // 台帳のフラグで、フラグは「例外」の側に付く — 実ファイルが持ち、代替名は持たない。
    const r = diagnoseConvergence({
      round: 4,
      posted: 1,
      prev: {
        posted: 9,
        findings: [{ id: 'R2-1', sev: 'S', file: '(body)', title: 't', k: 1 }],
      },
      drafts: [d('(body)')],
      floor: 'o',
    })!;
    expect(r.clusters).toEqual([
      { file: '(body)', priorRounds: [2], thisRound: 1 },
    ]);
  });

  it('fails toward "carried" where the id space collides at the cap', () => {
    // Consecutive rounds AT `LEDGER_MAX_ROUND` both stamp `R<cap>-*`, so a
    // re-post is indistinguishable from a fresh finding by its id. The two
    // errors do not cost the same: calling a re-post fresh narrates
    // divergence at the steady state every round forever, calling a fresh
    // finding carried costs one round of silence.
    //
    // 日本語
    // `LEDGER_MAX_ROUND` に達した連続するラウンドはどちらも `R<上限>-*` を付けるので、ID からは
    // 再投稿と新規指摘を区別できない。2 種類の誤りのコストは同じではない: 再投稿を新規と呼ぶと
    // 定常状態で毎ラウンド永遠に発散を語ることになり、新規の指摘を持ち越しと呼ぶ代償は 1 ラウンド黙るだけである。
    expect(
      diagnoseConvergence({
        round: LEDGER_MAX_ROUND,
        posted: 1,
        prev: {
          posted: 1,
          findings: [f(`R${LEDGER_MAX_ROUND}-1`, 'src/p.ts')],
        },
        drafts: [d('src/p.ts', `R${LEDGER_MAX_ROUND}-1`)],
        floor: 'o',
      }),
    ).toBeNull();
    // Below the cap the ids still separate the two, so the strict rule holds.
    // 上限未満なら ID で区別できるので、厳密な規則がそのまま成り立つ。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: { posted: 1, findings: [f('R2-1', 'src/p.ts')] },
        drafts: [d('src/p.ts', 'R3-1')],
        floor: 'o',
      }),
    ).not.toBeNull();
  });

  it('will not read a posture change as loop divergence', () => {
    // An operator who takes this module's own advice, sets a critical floor,
    // then restores it produces a volume jump that is a policy change, not a
    // loop. Firing there would advise re-tightening the floor just
    // deliberately loosened.
    //
    // 日本語
    // このモジュール自身の助言に従った運用者が Critical の下限を設定し、その後元に戻すと、件数の跳ね上がりが
    // 生じる。これはループではなく方針の変更である。そこで発火すると、意図的に緩めたばかりの下限を
    // 再び締めるよう助言してしまう。
    expect(
      diagnoseConvergence({
        round: 8,
        posted: 5,
        prev: { posted: 1, fresh: 1, findings: [], floor: 'c' },
        drafts: [d('a.ts'), d('b.ts')],
        floor: 'o',
      }),
    ).toBeNull();
    // Same floor, same numbers: a real flat trend still fires.
    // 下限が同じで数値も同じなら、本当の横ばいの傾向として引き続き発火する。
    expect(
      diagnoseConvergence({
        round: 8,
        posted: 5,
        prev: { posted: 1, fresh: 1, findings: [], floor: 'o' },
        drafts: [d('a.ts'), d('b.ts')],
        floor: 'o',
      }),
    ).not.toBeNull();
    // A predecessor that recorded no floor is not one that differs — a
    // pre-field marker evaluates exactly as it did before.
    //
    // 日本語
    // 下限を記録していない前ラウンドは「異なる」わけではない — フィールド導入前の印は、以前とまったく同じに評価される。
    expect(
      diagnoseConvergence({
        round: 8,
        posted: 5,
        prev: { posted: 1, fresh: 1, findings: [] },
        drafts: [d('a.ts'), d('b.ts')],
        floor: 'o',
      }),
    ).not.toBeNull();
  });

  it('measures the trend on new findings, not on the round total', () => {
    // Step 6 re-posts every unfixed ledger Critical, so the re-post floor
    // only ever rises. A loop whose NEW findings collapsed 5 -> 1 still
    // posts more comments than the round before, and a trend on the totals
    // calls that convergence "not falling" — forever.
    //
    // 日本語
    // Step 6 は修正されていない台帳の Critical をすべて再投稿するので、再投稿の分は増える一方である。
    // 「新規」指摘が 5 → 1 に激減したループでも前ラウンドより多くのコメントを投稿し、合計で傾向を
    // 測るとその収束を「減っていない」と永遠に呼び続けてしまう。
    const carried = Array.from({ length: 30 }, (_, i) =>
      d(`old${i}.ts`, `R2-${i + 1}`),
    );
    const standing = Array.from({ length: 30 }, (_, i) =>
      f(`R2-${i + 1}`, `old${i}.ts`),
    );
    expect(
      diagnoseConvergence({
        round: 4,
        posted: 31,
        prev: { posted: 30, fresh: 5, findings: standing },
        drafts: [...carried, d('new.ts')],
        floor: 'o',
      }),
    ).toBeNull();
  });

  it('holds the recurrence signal until round 3 — one step is not a trend', () => {
    // A round-1 finding fixed and one new finding landing in the same file
    // is the ordinary healthy re-review; on a single-file PR the "split it
    // into its own pull request" advice has no referent at all.
    //
    // 日本語
    // ラウンド 1 の指摘が直り、同じファイルに新しい指摘が 1 件出るのは、ごく普通の健全な再レビューである。
    // 単一ファイルの PR では「独立した PR に分割する」という助言は対象すら持たない。
    expect(
      diagnoseConvergence({
        round: 2,
        posted: 1,
        prev: { posted: 3, fresh: 3, findings: [f('R1-1', 'src/foo.ts')] },
        drafts: [d('src/foo.ts')],
        floor: 'o',
      }),
    ).toBeNull();
  });

  it('ranks the file producing new work over the file with a backlog', () => {
    // `priorRounds` deepens only where nothing is being fixed: a fixed
    // finding is not re-posted and its round leaves the list, an unfixed one
    // keeps contributing its mint round forever. Ranked by depth, the
    // backlog file took the top slot and the advice explained it as "a
    // cluster that keeps producing siblings" — about a file where no fix
    // happened.
    //
    // 日本語
    // `priorRounds` が深くなるのは何も直されていない所だけ: 直った指摘は再投稿されずそのラウンドは一覧から
    // 外れるが、直っていない指摘は採番されたラウンドを永遠に寄与し続ける。深さで順位付けすると、
    // 溜まっているだけのファイルが首位になり、助言はそれを「兄弟の指摘を生み続けるクラスター」と説明していた
    // — 修正が一度も行われていないファイルについて。
    const r = diagnoseConvergence({
      round: 6,
      posted: 6,
      prev: {
        posted: 6,
        fresh: 2,
        findings: [
          f('R1-1', 'src/never-fixed.ts'),
          f('R2-1', 'src/never-fixed.ts'),
          f('R3-1', 'src/never-fixed.ts'),
          f('R4-1', 'src/never-fixed.ts'),
          f('R5-1', 'src/regenerating.ts'),
        ],
      },
      drafts: [
        d('src/never-fixed.ts', 'R1-1'),
        d('src/never-fixed.ts'),
        d('src/regenerating.ts'),
        d('src/regenerating.ts'),
      ],
      floor: 'o',
    })!;
    expect(r.clusters.map((c) => c.file)).toEqual([
      'src/regenerating.ts',
      'src/never-fixed.ts',
    ]);
  });

  it('matches a truncated ledger entry by prefix, keeping the real path', () => {
    // The ledger caps `file` at 200 chars. Truncating the drafted side to
    // meet it does not prevent prefix collisions, it creates them — and it
    // would post a 200-char prefix as a path that exists in no repository.
    //
    // 日本語
    // 台帳は `file` を 200 文字で切り詰める。下書き側をそれに合わせて切り詰めても前方一致の衝突は防げず、
    // むしろ衝突を生む — しかもどのリポジトリにも存在しない 200 文字の接頭辞をパスとして投稿してしまう。
    const deep = `src/${'nested/'.repeat(44)}leaf.ts`;
    const r = diagnoseConvergence({
      round: 4,
      posted: 1,
      prev: {
        posted: 9,
        fresh: 9,
        findings: [f('R2-1', deep.slice(0, 200))],
      },
      drafts: [d(deep)],
      floor: 'o',
    })!;
    expect(r.clusters[0].file).toBe(deep);
  });

  // 【補足】証拠の性質を表す修飾情報（truncated: 一覧が切り詰められた、foreign: 他者の印から採用した、
  // criticalFloorKind: Critical 下限の種類）が、診断結果まで引き継がれることを確認する。
  it('carries the evidence qualifiers through to the rendering', () => {
    const r = diagnoseConvergence({
      round: 4,
      posted: 1,
      prev: {
        posted: 9,
        findings: [f('R2-1', 'a.ts')],
        truncated: true,
        foreign: true,
      },
      drafts: [d('a.ts')],
      floor: 'o',
      criticalFloorKind: 'explicit',
    })!;
    expect(r.truncatedEvidence).toBe(true);
    expect(r.foreignEvidence).toBe(true);
    expect(r.criticalFloorKind).toBe('explicit');
  });

  it('carries the merged qualifier through, and drops the depth key with it', () => {
    // Two things ride on a foreign work list: the caveat the renderer picks,
    // and whether the ordering may consult a number a stranger set. Fifty
    // planted ids on one file still decide every `thisRound` tie, and ties
    // are the ordinary shape — one fresh finding per file.
    //
    // 日本語
    // 他者の作業リストには 2 つのことが懸かる: 描画側が選ぶ但し書きと、順位付けが部外者の設定した数値を
    // 参照してよいかどうか。1 つのファイルに仕込まれた 50 個の ID は、それでも `thisRound` が同順位の
    // ときの順位をすべて決めてしまい、しかも同順位はごく普通の形（ファイルごとに新規指摘 1 件）である。
    const planted = Array.from({ length: 50 }, (_, i) =>
      f(`R${i + 1}-1`, 'src/planted.ts'),
    );
    const r = diagnoseConvergence({
      round: 6,
      posted: 2,
      prev: {
        posted: 9,
        fresh: 9,
        foreign: true,
        merged: true,
        findings: [...planted, f('R5-1', 'src/genuine.ts')],
      },
      drafts: [d('src/planted.ts'), d('src/genuine.ts')],
      floor: 'o',
    })!;
    expect(r.mergedEvidence).toBe(true);
    // Tied on this round's count, the path decides — not the planted depth.
    // 今ラウンドの件数が同じなら、仕込まれた深さではなくパスで決まる。
    expect(r.clusters.map((c) => c.file)).toEqual([
      'src/genuine.ts',
      'src/planted.ts',
    ]);
    // An OWN list still ranks by depth after the count.
    // 「自分の」リストなら、件数の次に深さで順位付けする。
    const own = diagnoseConvergence({
      round: 6,
      posted: 2,
      prev: {
        posted: 9,
        fresh: 9,
        findings: [...planted, f('R5-1', 'src/genuine.ts')],
      },
      drafts: [d('src/planted.ts'), d('src/genuine.ts')],
      floor: 'o',
    })!;
    expect(own.clusters[0].file).toBe('src/planted.ts');

    // And the drop is keyed on `foreign` ALONE — a purely foreign marker
    // adopted without a union is the ordinary shape when this account has
    // no surviving marker of its own.
    //
    // 日本語
    // 深さのキーを外す条件は `foreign` だけ — 結合せずに採用した純粋な他者の印は、このアカウント自身の
    // 印が残っていないときのごく普通の形である。
    const foreignOnly = diagnoseConvergence({
      round: 6,
      posted: 2,
      prev: {
        posted: 9,
        fresh: 9,
        foreign: true,
        findings: [...planted, f('R5-1', 'src/genuine.ts')],
      },
      drafts: [d('src/planted.ts'), d('src/genuine.ts')],
      floor: 'o',
    })!;
    expect(foreignOnly.mergedEvidence).toBe(false);
    expect(foreignOnly.clusters.map((c) => c.file)).toEqual([
      'src/genuine.ts',
      'src/planted.ts',
    ]);
  });

  it('will not compare a recorded floor against one this round never named', () => {
    // The asymmetric cell the guard exists for: a predecessor that recorded
    // its posture against a round whose own posture is unknown. Unknown is
    // not "matches" and not "differs" — it makes the comparison unavailable,
    // which leaves the trend evaluated as it was before floors existed.
    //
    // 日本語
    // このガードが存在する理由となる非対称な組み合わせ: 前ラウンドは自分の姿勢（下限）を記録しているが、
    // 今ラウンドの姿勢は不明。不明は「一致」でも「相違」でもなく、比較そのものを不可能にするので、
    // 傾向は下限が導入される前と同じように評価される。
    const r = diagnoseConvergence({
      round: 8,
      posted: 5,
      prev: { posted: 1, fresh: 1, findings: [], floor: 'c' },
      drafts: [d('a.ts'), d('b.ts')],
    })!;
    expect(r.volumeNotShrinking).toBe(true);
  });

  // 【補足】修飾情報は未指定のとき undefined ではなく false に揃える（criticalFloorKind だけは未指定なら undefined）。
  it('defaults every qualifier to false rather than undefined', () => {
    const r = diagnoseConvergence({
      round: 4,
      posted: 1,
      prev: { posted: 9, findings: [f('R2-1', 'a.ts')] },
      drafts: [d('a.ts')],
      floor: 'o',
    })!;
    expect(r.truncatedEvidence).toBe(false);
    expect(r.foreignEvidence).toBe(false);
    expect(r.criticalFloorKind).toBeUndefined();
  });
});

// The successor chain (#9905): the sharper form of recurrence — not "the
// file sees findings again" but "each of the last two rounds CLOSED a
// Critical here and this round posts another". The truth table pins both
// the #9659 rebound shape that must fire and every near-miss that must
// stay silent.
//
// 日本語
// 後継チェーン（#9905）: 再発のより鋭い形 — 「ファイルに再び指摘が出る」ではなく「直近 2 ラウンドの
// それぞれでここの Critical を閉じ、今ラウンドもまた 1 件投稿する」。真理値表として、発火すべき
// #9659 のリバウンドの形と、黙っているべきすべてのニアミスの両方を固定する。
describe('diagnoseConvergence — the successor chain (#9905)', () => {
  /** A Critical the ledger carries. （台帳が持つ Critical の指摘） */
  const c = (id: string, file: string): LedgerFinding => ({
    id,
    sev: 'C',
    file,
    title: 't',
  });
  // 【補足】ラウンド r で閉じられた（closed）指摘の記録を作るヘルパー。台帳上では { r, id, f } の短い形で保存される。
  const closedAt = (r: number, id: string, file: string) => ({
    r,
    id,
    f: file,
  });

  it('fires on the #9659 rebound shape — closed in each of the last two rounds, fresh Critical now', () => {
    // Round 11 of the measured chain: R9-1 closed at r=10, R10-2 closes
    // now (r=11), and the round posts a fresh R11-4 on the same file.
    //
    // 日本語
    // 実測したチェーンのラウンド 11: R9-1 は r=10 で閉じ、R10-2 は今（r=11）閉じ、
    // このラウンドは同じファイルに新しい R11-4 を投稿する。
    const r = diagnoseConvergence({
      round: 11,
      posted: 1,
      prev: {
        findings: [c('R10-2', 'src/mechanism.ts')],
        closed: [closedAt(10, 'R9-1', 'src/mechanism.ts')],
      },
      drafts: [],
      closuresThisRound: [closedAt(11, 'R10-2', 'src/mechanism.ts')],
      thisRoundFindings: [
        { ...c('R11-4', 'src/mechanism.ts'), title: 'gen 3' },
      ],
    })!;
    expect(r.successorChains).toEqual([
      {
        file: 'src/mechanism.ts',
        generations: [['R9-1'], ['R10-2']],
        newIds: ['R11-4'],
      },
    ]);
    expect(recommendationsFor(r).map((x) => x.code)).toContain(
      'successor-chain',
    );
    expect(
      recommendationsFor(r).find((x) => x.code === 'successor-chain')?.basis,
    ).toContain('R9-1 → R10-2 → R11-4');
  });

  // 【補足】描画された英語・中国語の文に、対象ファイル、チェーン（R9-1 → R10-2 → R11-4）、
  // 機構の責任者に相談するという助言が含まれることを確認する。
  it('renders the note naming the subsystem, the chain, and the advice', () => {
    const r = diagnoseConvergence({
      round: 11,
      posted: 1,
      prev: {
        findings: [c('R10-2', 'src/mechanism.ts')],
        closed: [closedAt(10, 'R9-1', 'src/mechanism.ts')],
      },
      drafts: [],
      closuresThisRound: [closedAt(11, 'R10-2', 'src/mechanism.ts')],
      thisRoundFindings: [
        { ...c('R11-4', 'src/mechanism.ts'), title: 'gen 3' },
      ],
    })!;
    const text = renderConvergenceDiagnosis(r);
    expect(text.en).toContain('⚠️ Divergence:');
    expect(text.en).toContain('`src/mechanism.ts`');
    expect(text.en).toContain('`R9-1 → R10-2 → R11-4`');
    expect(text.en).toContain("raising the pattern with the mechanism's owner");
    expect(text.zh).toContain('⚠️ 发散：');
    expect(text.zh).toContain('提给该机制的负责人');
    // The sentences state what was MEASURED — one closure generation in the
    // PREVIOUS round and one THIS round (r === round - 1 and r === round),
    // never "exactly one per round" and never the two rounds before this
    // one. A generation can close several Criticals (the chain beside the
    // sentence renders them), and dating the closures to rounds 9-10 beside
    // a chain whose R10-2 was BORN in round 10 refutes itself.
    //
    // 日本語
    // 文は「測定した」ことを述べる — 「前の」ラウンドで 1 世代、「今」ラウンドで 1 世代の閉鎖
    // （r === round - 1 と r === round）。決して「ラウンドごとにちょうど 1 件」とも「今ラウンドより前の
    // 2 ラウンド」とも言わない。1 世代で複数の Critical を閉じることもあり（文の横のチェーンがそれを示す）、
    // 閉鎖をラウンド 9〜10 と書くと、R10-2 がラウンド 10 で「生まれた」チェーンの横で自己矛盾する。
    expect(text.en).toContain(
      'closed Critical(s) in the previous round and again this round',
    );
    expect(text.en).not.toContain('in each of the last two rounds');
    expect(text.zh).toContain('在上一轮和本轮各关闭了至少一个 Critical');
    expect(text.zh).not.toContain('过去两轮');
    const basis = recommendationsFor(r).find(
      (x) => x.code === 'successor-chain',
    )?.basis;
    expect(basis).toContain(
      'closed Critical(s) in the previous round and again this round',
    );
    expect(basis).not.toContain('in each of the last two rounds');
  });

  it('stays silent with only ONE round of closures on the file', () => {
    // The first successor generation: R1-1 closes now, R2-1 lands —
    // locally normal, and the sentinel says nothing until it repeats.
    //
    // 日本語
    // 最初の後継世代: R1-1 が今閉じ、R2-1 が現れる — 局所的には普通のことなので、
    // 繰り返されるまで見張り役（sentinel）は何も言わない。
    expect(
      diagnoseConvergence({
        round: 2,
        posted: 1,
        prev: { findings: [c('R1-1', 'src/a.ts')] },
        drafts: [],
        closuresThisRound: [closedAt(2, 'R1-1', 'src/a.ts')],
        thisRoundFindings: [{ ...c('R2-1', 'src/a.ts'), title: 'gen 2' }],
      }),
    ).toBeNull();
  });

  // 【補足】閉じた指摘と新しい Critical が別のファイルなら、チェーンにならない。
  it('stays silent when the closures are on a DIFFERENT file', () => {
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [c('R2-1', 'src/a.ts')],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [{ ...c('R3-1', 'src/b.ts'), title: 'new claim' }],
      }),
    ).toBeNull();
  });

  it('stays silent when the previous generation is offered a STALE closure', () => {
    // Side-file admission accepts any closure with `1 ≤ r ≤ markerRound`,
    // so a hand-edited or planted file — the route `compose-review.ts`
    // itself names — can carry one from an EARLIER round. It must not
    // stand in for the missing previous generation, or the note fires on
    // one real closure plus a stale one.
    //
    // 日本語
    // 付随ファイル（side-file）の受け入れは `1 ≤ r ≤ markerRound` の閉鎖をすべて許すので、手で編集した
    // ファイルや仕込まれたファイル（`compose-review.ts` 自身が挙げる経路）が「以前の」ラウンドの閉鎖を
    // 含むことがある。それを欠けている前世代の代わりにしてはならない。さもないと本物の閉鎖 1 件と
    // 古い閉鎖 1 件で通知が発火してしまう。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [c('R2-1', 'src/a.ts')],
          closed: [closedAt(1, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [{ ...c('R3-1', 'src/a.ts'), title: 'gen 2' }],
      }),
    ).toBeNull();
  });

  it('stays silent when the current generation is offered a STALE closure', () => {
    // The mirror: a previous-round `r` inside THIS round's minted set does
    // not supply the current generation either.
    //
    // 日本語
    // 鏡像のケース: 前ラウンドの `r` を持つ閉鎖は、今ラウンドで採番された集合に含まれていても、現世代の代わりにはならない。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [c('R2-1', 'src/a.ts')],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(2, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [{ ...c('R3-1', 'src/a.ts'), title: 'gen 2' }],
      }),
    ).toBeNull();
  });

  it('stays silent when the same-file finding is CARRIED, not new', () => {
    // A still-standing Critical keeps its original id; the chain needs a
    // FRESH one — otherwise the note would fire every round over a file
    // whose Critical nobody ever fixes.
    //
    // 日本語
    // まだ残っている Critical は元の ID を保つ。チェーンに必要なのは「新しい」ID である
    // — さもないと、誰も直さない Critical のあるファイルについて毎ラウンド通知が発火してしまう。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [c('R2-1', 'src/a.ts')],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [{ ...c('R1-9', 'src/a.ts'), title: 'new claim' }],
      }),
    ).toBeNull();
  });

  // 【補足】代替名（(body)/(unknown)）はサブシステムを示さないので、チェーンの対象にしない。
  it('stays silent on the stand-ins — they name no subsystem', () => {
    for (const pseudo of ['(body)', '(unknown)']) {
      expect(
        diagnoseConvergence({
          round: 3,
          posted: 1,
          prev: {
            findings: [c('R2-1', pseudo)],
            closed: [closedAt(2, 'R1-1', pseudo)],
          },
          drafts: [],
          closuresThisRound: [closedAt(3, 'R2-1', pseudo)],
          thisRoundFindings: [c('R3-1', pseudo)],
        }),
      ).toBeNull();
    }
  });

  it('stays silent on a REAL file spelled like a stand-in — its closures are undisambiguatable', () => {
    // The fresh side respects `k` — a real path spelled like a stand-in
    // still counts. But `LedgerClosure` carries no `k`: a closure stamped
    // `(body)` is a body-only closure OR a closure on that real file, and
    // nothing parts the two. Joining them to the real file's chain would
    // post a lineage over a mechanism the closures never anchored on, so
    // stand-in-named closures never join — silence, never a guess.
    //
    // 日本語
    // 新規側は `k`（実ファイルの印）を尊重する — 代替名と同じ綴りの実パスも数えられる。しかし
    // `LedgerClosure` は `k` を持たない: `(body)` と記録された閉鎖は、本文だけの閉鎖か、その実ファイルの
    // 閉鎖かのどちらかで、両者を区別する手段がない。それを実ファイルのチェーンに結び付けると、
    // 閉鎖が一度も紐付かなかった機構について系譜を投稿してしまうので、代替名の閉鎖は決して結合しない
    // — 推測ではなく沈黙を選ぶ。
    const real: LedgerFinding = { ...c('R3-1', '(body)'), k: 1 };
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [c('R2-1', '(body)')],
          closed: [closedAt(2, 'R1-1', '(body)')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', '(body)')],
        thisRoundFindings: [{ ...real, title: 'gen 3' }],
      }),
    ).toBeNull();
  });

  it('reaches across the file cap — closures are capped, the fresh side is not', () => {
    // Every closure route caps `f` at LEDGER_MAX_FILE while the fresh side
    // keys on the RAW built path, so an exact join is permanently silent on
    // a path past the cap — disarming the advisory for exactly the deep
    // subsystems it exists for, while the recurrence cluster one function
    // up still fires via its prefix fallback. The join mirrors `priorFor`.
    //
    // 日本語
    // 閉鎖の経路はすべて `f` を LEDGER_MAX_FILE で切り詰めるが、新規側は「切り詰める前」に組み立てたパスを
    // キーにする。そのため完全一致で結合すると、上限を超えるパスでは永久に沈黙する — 助言が本来対象とする
    // 深い階層のサブシステムで無効になり、一方で 1 つ上の関数の再発クラスターは前方一致の代替経路で発火し続ける。
    // 結合は `priorFor` と同じ方法をとる。
    const longPath = `src/${'deep/'.repeat(60)}mechanism.ts`;
    expect(longPath.length).toBeGreaterThan(LEDGER_MAX_FILE);
    const capped = longPath.slice(0, LEDGER_MAX_FILE);
    const r = diagnoseConvergence({
      round: 3,
      posted: 1,
      prev: {
        findings: [{ ...c('R2-1', longPath), file: capped }],
        closed: [closedAt(2, 'R1-1', capped)],
      },
      drafts: [],
      closuresThisRound: [closedAt(3, 'R2-1', capped)],
      thisRoundFindings: [{ ...c('R3-1', longPath), title: 'gen 3' }],
    })!;
    expect(r.successorChains).toEqual([
      {
        file: longPath,
        generations: [['R1-1'], ['R2-1']],
        newIds: ['R3-1'],
      },
    ]);
  });

  it('stays silent when the fresh id is a re-mint of a claim still standing', () => {
    // The fresh side's mirror of the mint's claim-identity join: a re-post
    // whose readback lost the carried id gets a FRESH `R<round>-<n>` stamp
    // in the build, so id alone counts a still-standing claim as the chain's
    // new generation — narrating divergence over a claim that never left
    // the work list, in a body whose own marker says it still stands.
    //
    // 日本語
    // 採番時の「主張の同一性」による結合を新規側で鏡写しにしたもの: 読み戻しで持ち越し ID を失った
    // 再投稿は、組み立て時に「新しい」`R<round>-<n>` を付けられる。そのため ID だけで見ると、まだ残っている
    // 主張がチェーンの新世代として数えられ、作業リストから一度も外れていない主張について — しかも本文の印
    // 自身がまだ残っていると言っているのに — 発散を語ってしまう。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [
            c('R2-1', 'src/a.ts'),
            { ...c('R1-9', 'src/a.ts'), title: 'the standing claim' },
          ],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [
          { ...c('R3-1', 'src/a.ts'), title: 'the standing claim' },
        ],
      }),
    ).toBeNull();

    // The same defense at the cap stage: the previous side's titles were
    // sliced to LEDGER_MAX_TITLE at write time, so the fresh side must
    // project from the SAME capped form — the uncapped projection of a
    // long claim never meets the capped previous one, and the re-mint
    // counts as a new generation.
    //
    // 日本語
    // 切り詰め段階での同じ防御: 前ラウンド側のタイトルは書き込み時に LEDGER_MAX_TITLE で切られているので、
    // 新規側も「同じ」切り詰め後の形から射影しなければならない — 長い主張を切り詰めずに射影すると
    // 切り詰められた前ラウンド側と一致せず、再採番が新世代として数えられてしまう。
    const longClaim = `the standing claim ${'x'.repeat(70)}`;
    expect(longClaim.length).toBeGreaterThan(LEDGER_MAX_TITLE);
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [
            c('R2-1', 'src/a.ts'),
            {
              ...c('R1-9', 'src/a.ts'),
              title: longClaim.slice(0, LEDGER_MAX_TITLE),
            },
          ],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [{ ...c('R3-1', 'src/a.ts'), title: longClaim }],
      }),
    ).toBeNull();
  });

  // 【補足】新しい指摘が Suggestion（sev: 'S'）なら、Critical のチェーンにはならない。
  it('stays silent when the fresh finding is a Suggestion', () => {
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [c('R2-1', 'src/a.ts')],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
        },
        drafts: [],
        closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
        thisRoundFindings: [{ ...f('R3-1', 'src/a.ts'), title: 'new claim' }],
      }),
    ).toBeNull();
  });

  it('stays silent on a truncated previous list — no closures were minted', () => {
    // The mint rule's downstream face: with a partial work list the caller
    // mints nothing, and the carried history alone can never complete a
    // chain (the check needs BOTH generations).
    //
    // 日本語
    // 採番規則の下流側の現れ: 作業リストが部分的なら呼び出し側は何も採番せず、持ち越した履歴だけでは
    // チェーンが完成しない（検査には「両方の」世代が必要）。
    expect(
      diagnoseConvergence({
        round: 3,
        posted: 1,
        prev: {
          findings: [],
          closed: [closedAt(2, 'R1-1', 'src/a.ts')],
          truncated: true,
        },
        drafts: [],
        closuresThisRound: [],
        thisRoundFindings: [c('R3-1', 'src/a.ts')],
      }),
    ).toBeNull();
  });

  // 【補足】発散しているファイルの新しい Critical が複数あれば、1 つのチェーンにまとめて全 ID を挙げる（R3-1/R3-2）。
  it('names every fresh Critical of the diverging file in one chain', () => {
    const r = diagnoseConvergence({
      round: 3,
      posted: 2,
      prev: {
        findings: [c('R2-1', 'src/a.ts')],
        closed: [closedAt(2, 'R1-1', 'src/a.ts')],
      },
      drafts: [],
      closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
      thisRoundFindings: [
        { ...c('R3-1', 'src/a.ts'), title: 'claim one' },
        { ...c('R3-2', 'src/a.ts'), title: 'claim two' },
      ],
    })!;
    expect(r.successorChains).toHaveLength(1);
    expect(r.successorChains[0]!.newIds).toEqual(['R3-1', 'R3-2']);
    expect(
      recommendationsFor(r).find((x) => x.code === 'successor-chain')?.basis,
    ).toContain('R1-1 → R2-1 → R3-1/R3-2');
  });

  it('caps each rendered generation at six ids, naming the overflow', () => {
    // `MAX_CHAIN_IDS_PER_GENERATION` binds the paragraph and the basis
    // through the one renderer; no fixture before this one built a
    // generation wider than two ids, so deleting the slice and its `… (+N)`
    // suffix shipped green.
    //
    // 日本語
    // `MAX_CHAIN_IDS_PER_GENERATION` は 1 つの描画関数を通じて段落と根拠（basis）の両方を縛る。
    // このテストより前の入力には 3 個以上の ID を持つ世代がなかったので、切り詰め処理と `… (+N)` の
    // 接尾辞を削除しても、テストはすべて通ってしまっていた。
    const r = diagnoseConvergence({
      round: 3,
      posted: 1,
      prev: {
        findings: [],
        closed: Array.from({ length: 7 }, (_, i) =>
          closedAt(2, `R1-${i + 1}`, 'src/a.ts'),
        ),
      },
      drafts: [],
      closuresThisRound: [closedAt(3, 'R2-1', 'src/a.ts')],
      thisRoundFindings: [{ ...c('R3-1', 'src/a.ts'), title: 'new claim' }],
    })!;
    expect(
      recommendationsFor(r).find((x) => x.code === 'successor-chain')?.basis,
    ).toContain('R1-1/R1-2/R1-3/R1-4/R1-5/R1-6 … (+1) → R2-1 → R3-1');
  });

  it('orders chains by measured work, never by ledger-insertion order', () => {
    // Four diverging files; the LAST-inserted one carries the most fresh
    // Criticals. Both consumers slice the list at MAX_RENDERED_CLUSTERS, so
    // an unsorted list lets the map's insertion order — the order the files
    // first appeared in the build — choose which subsystems the note names.
    //
    // 日本語
    // 発散しているファイルが 4 つあり、「最後に」挿入されたものが最も多くの新しい Critical を持つ。
    // どちらの利用側も MAX_RENDERED_CLUSTERS で一覧を切るので、並べ替えないと Map の挿入順
    // （組み立て時にファイルが最初に現れた順）が、通知で名指しするサブシステムを決めてしまう。
    const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
    const r = diagnoseConvergence({
      round: 3,
      posted: 6,
      prev: {
        findings: [],
        closed: files.map((f, i) => closedAt(2, `R1-${i + 1}`, f)),
      },
      drafts: [],
      closuresThisRound: files.map((f, i) => closedAt(3, `R2-${i + 1}`, f)),
      thisRoundFindings: [
        c('R3-1', 'src/a.ts'),
        c('R3-2', 'src/b.ts'),
        c('R3-3', 'src/c.ts'),
        c('R3-4', 'src/d.ts'),
        c('R3-5', 'src/d.ts'),
        c('R3-6', 'src/d.ts'),
      ],
    })!;
    expect(r.successorChains.map((x) => x.file)).toEqual([
      'src/d.ts',
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    // The render and the basis read the same sorted list: the
    // multi-Critical subsystem is named first, one single-Critical file
    // lands in the tail.
    //
    // 日本語
    // 描画と根拠は同じ並べ替え済みの一覧を読む: 複数の Critical を持つサブシステムが最初に名指しされ、
    // Critical が 1 件だけのファイルの 1 つは末尾（「他 1 件」）に回る。
    const text = renderConvergenceDiagnosis(r);
    expect(text.en).toContain('`src/a.ts`');
    expect(text.en.indexOf('`src/d.ts`')).toBeLessThan(
      text.en.indexOf('`src/a.ts`'),
    );
    expect(text.en).toContain('and 1 more');
    expect(text.en).not.toContain('`src/c.ts`');
    expect(text.zh).toContain('`src/d.ts`');
    expect(text.zh).toContain('；另有 1 个');
    expect(text.zh).not.toContain('`src/c.ts`');
    const basis = recommendationsFor(r).find(
      (x) => x.code === 'successor-chain',
    )?.basis;
    expect(basis).toContain('src/d.ts');
    // Both consumers slice at MAX_RENDERED_CLUSTERS: with four chains the
    // basis names the rendered three and elides the rest — the suffix is
    // the only witness that the recommendations half applies the cap.
    //
    // 日本語
    // どちらの利用側も MAX_RENDERED_CLUSTERS で切る: チェーンが 4 つあれば、根拠は描画される 3 つを
    // 挙げて残りを省略する — 推奨側が上限を適用している唯一の証拠がこの接尾辞である。
    expect(basis).toContain(', …');
    expect(basis).not.toContain('src/c.ts');
  });
});

// 【補足】recommendationsFor() のテスト。診断（測定結果）から推奨コードを導く対応関係を検証する。
// しきい値の定数は使わず、各コードは発火した信号にだけ対応する。base は両方の信号
// （再発クラスターと件数の横ばい）が発火した診断の例。
describe('recommendationsFor — measurement to advice, no constants', () => {
  const base: ConvergenceDiagnosis = {
    round: 6,
    posted: 4,
    fresh: 2,
    prevPosted: 4,
    prevFresh: 2,
    clusters: [{ file: 'src/a.ts', priorRounds: [3, 5], thisRound: 2 }],
    successorChains: [],
    volumeNotShrinking: true,
    truncatedEvidence: false,
    foreignEvidence: false,
    mergedEvidence: false,
  };

  it('matches each code to the fact it names, and names it', () => {
    const r = recommendationsFor(base);
    expect(r.map((x) => x.code)).toEqual([
      'root-cause-triage',
      'batch-fixes',
      'stem-surface',
    ]);
    // Every basis is a deterministic fact, not a judgement.
    // すべての根拠は判断ではなく、決定的な事実である。
    expect(r[0].basis).toContain('src/a.ts');
    expect(r[1].basis).toContain('round 6 produced 2 first-time finding(s)');
    expect(r[2].basis).toContain('did not resolve to critical');
  });

  // 【補足】すでに Critical の下限を明示している（criticalFloorKind: 'explicit'）なら、下限を上げる提案（stem-surface）は出さない。
  it('offers the floor rung only where a rung is left to take', () => {
    const atFloor = recommendationsFor({
      ...base,
      criticalFloorKind: 'explicit',
    });
    expect(atFloor.map((x) => x.code)).not.toContain('stem-surface');
    expect(atFloor.map((x) => x.code)).toContain('batch-fixes');
  });

  // 【補足】未解決の Critical が 0 件のラウンドでだけ「マージして残りは後回し」（land-and-defer）を提案する。
  it('matches land-and-defer only on a round with no open blocker', () => {
    expect(
      recommendationsFor({ ...base, openCriticals: 0 }).map((x) => x.code),
    ).toContain('land-and-defer');
    expect(
      recommendationsFor({ ...base, openCriticals: 2 }).map((x) => x.code),
    ).not.toContain('land-and-defer');
    // Absent is not zero: an unrecorded count is not a count of none.
    // 「なし」は 0 ではない: 記録されていない件数は「0 件」という件数ではない。
    expect(recommendationsFor(base).map((x) => x.code)).not.toContain(
      'land-and-defer',
    );
  });

  // 【補足】発火していない信号に対応する推奨は出さない（件数だけなら root-cause-triage なし、再発だけならそれのみ）。
  it('matches nothing a signal did not fire', () => {
    const volumeOnly = recommendationsFor({
      ...base,
      clusters: [],
    });
    expect(volumeOnly.map((x) => x.code)).not.toContain('root-cause-triage');
    const clusterOnly = recommendationsFor({
      ...base,
      volumeNotShrinking: false,
    });
    expect(clusterOnly.map((x) => x.code)).toEqual(['root-cause-triage']);
  });

  it('is what the paragraph renders, not a second list beside it', () => {
    // Derived rather than stored, so the codes a caller wires and the prose
    // a human reads cannot describe different rounds.
    //
    // 日本語
    // 保存せずに導出するので、呼び出し側が結び付けるコードと人間が読む文章が、別々のラウンドを説明することはありえない。
    const withLand = { ...base, openCriticals: 0 };
    const prose = renderConvergenceDiagnosis(withLand);
    expect(prose.en).toContain('shared root cause');
    expect(prose.en).toContain('Batching the remaining fixes');
    expect(prose.en).toContain('--severity-floor critical');
    expect(prose.en).toContain('No Critical finding is open on this round');
    expect(prose.zh).toContain('本轮没有未决的 Critical');
    // ...and the negative side: an open blocker means the ending is not
    // available, so the sentence must not render.
    //
    // 日本語
    // …そして否定側: 未解決のブロッカーがあれば、その終わり方は選べないので、その文は描画してはならない。
    const withBlocker = renderConvergenceDiagnosis({
      ...base,
      openCriticals: 2,
    });
    expect(withBlocker.en).not.toContain('No Critical finding is open');
    expect(withBlocker.zh).not.toContain('本轮没有未决的 Critical');
    // ...and the narrowed floor case drops exactly the rung it dropped.
    // …そして下限を絞ったケースでは、外した段階の文だけがちょうど消える。
    const atFloor = renderConvergenceDiagnosis({
      ...base,
      clusters: [],
      criticalFloorKind: 'explicit',
    });
    expect(atFloor.en).not.toContain('dropping this PR');
  });
});

// 【補足】renderMechanismHealth() のテスト。指摘の内容ではなく、パイプラインの仕組み自体
// （投稿下限が効いているか、増分アンカーの連鎖が切れていないか）の不調を開示する文を検証する。
describe('renderMechanismHealth — is the machinery working', () => {
  it('says nothing when nothing is wrong with it', () => {
    expect(
      renderMechanismHealth({
        postureNotEngaging: false,
        anchorChainBroken: false,
      }),
    ).toBeNull();
  });

  // 【補足】投稿下限（posture）が「名目上は有効だが実際には効いていない」状態を開示する文。
  it('states a posture that is engaged in name and not in effect', () => {
    const r = renderMechanismHealth({
      postureNotEngaging: true,
      anchorChainBroken: false,
    })!;
    expect(r.en).toContain('engaged in name and not in effect');
    expect(r.zh).toContain('名义上生效、实际未生效');
    // Stated, never prescribed.
    // 事実を述べるだけで、決して指示しない。
    expect(r.en).toContain('Stated, not acted on');
    expect(r.en).not.toMatch(/should |must |re-anchor/i);
  });

  // 【補足】前回までのアンカー（増分レビューの基準コミット）の連鎖が途切れ、次のレビューが差分全体を読み直す状態を開示する文。
  it('states an anchor chain that has stopped', () => {
    const r = renderMechanismHealth({
      postureNotEngaging: false,
      anchorChainBroken: true,
    })!;
    expect(r.en).toContain('re-reads the whole diff');
    expect(r.zh).toContain('重读整个 diff');
    // The clause splits the shapes that fire it: a recovered round with no
    // anchor at all, one whose side file holds a GRAFTED anchor the running
    // identity cannot use, and one whose graft the running round's fetch
    // refused or resolved to the head. The split is load-bearing: before it,
    // the wording said the recovered round "had none either" — false beside
    // a side file that visibly holds the sha, and pointing away from the
    // actual cause (identity mismatch, or a deterministic refusal the graft
    // re-derives every round).
    //
    // 日本語
    // この節は発火する形を区別して書く: 回復したラウンドにアンカーがまったくない場合、付随ファイルに
    // 実行中の身元（identity）が使えない「接ぎ木された（grafted）」アンカーがある場合、そして接ぎ木を
    // 実行中ラウンドの取得（fetch）が拒否したか head に解決した場合。この区別は重要である: 以前の文言は
    // 回復したラウンドについて「やはりアンカーがなかった」と書いていた — sha を明らかに含む付随ファイルの横で
    // それは誤りであり、本当の原因（身元の不一致、または接ぎ木が毎ラウンド再導出する決定的な拒否）から目をそらさせていた。
    expect(r.en).toContain(
      'none at all, one with no certifier, one certified by an identity other than',
    );
    expect(r.en).toContain(
      "or one this round's fetch refused or resolved to the head",
    );
    expect(r.en).not.toContain('had none either');
    expect(r.zh).toContain(
      '要么完全没有、要么没有认证者、要么由本轮运行身份之外的身份认证、要么被本轮的获取拒绝或解析为头提交',
    );
    // The termination condition is "an anchor again", not "a clean close":
    // the marker also withholds on a missing fetched sha and on a model
    // identity drift, both of which a cleanly-closed round can carry.
    //
    // 日本語
    // 終了条件は「きれいに閉じる」ではなく「再びアンカーを持つ」: 印は取得した sha が欠けている場合や
    // モデルの身元がずれた場合にもアンカーを出さず、きれいに閉じたラウンドでもその両方が起こりうる。
    expect(r.en).toContain("until a round's marker carries an anchor again");
    // Broad on purpose: the superseded wording drifted into two comments
    // as "until one closes cleanly", which an exact-string pin missed.
    //
    // 日本語
    // あえて広く照合する: 置き換えられた古い文言は「until one closes cleanly」として 2 つのコメントに
    // 紛れ込んでおり、完全一致の固定では見逃していた。
    expect(r.en).not.toMatch(/until (a round|one) closes cleanly/);
    expect(r.zh).toContain('直到某一轮的标记重新带上锚点');
    // The onset is hedged: a fail-closed round that leaves a COMPLETE work
    // list beside a strictly-earlier anchored own marker is grafted onto
    // one round later, so "the next review re-reads the whole diff" is
    // false there and the wording says so. The hedge carries the SAME
    // usability qualifier as the termination clause: a graft that landed
    // but the running round cannot use (certifier mismatch, fetch refusal,
    // resolved to the head) does NOT spare the re-read, and an onset
    // promising otherwise contradicts the disclosure on exactly that
    // shape — the one 'discloses a grafted anchor the running model
    // cannot use' pins with 're-reads the whole diff' still in the body.
    //
    // 日本語
    // 開始時期はぼかして書く: 失敗側に閉じた（fail-closed）ラウンドが、厳密に以前のアンカー付きの自分の印の横に
    // 「完全な」作業リストを残すと、1 ラウンド後にそれが接ぎ木される。そのため「次のレビューは差分全体を
    // 読み直す」はそこでは誤りであり、文言もそう述べる。このぼかしは終了条件と「同じ」使用可能性の条件を持つ:
    // 着地したが実行中ラウンドが使えない接ぎ木（認証者の不一致、取得の拒否、head への解決）は読み直しを
    // 免れさせない。そうでないと約束する開始文は、まさにその形 — 'discloses a grafted anchor the running model
    // cannot use' のテストが、本文に 're-reads the whole diff' を残したまま固定している形 — で開示と矛盾する。
    expect(r.en).toContain(
      'unless recovery grafts an earlier own anchor that the round running it can use onto the complete work list this round leaves behind',
    );
    expect(r.zh).toContain(
      '除非恢复流程把本轮能使用的更早自有锚点嫁接到本轮留下的完整工作清单上',
    );
    // The termination list names BOTH exits: a round whose own marker
    // carries an anchor again, and a USABLE graft — a grafted anchor whose
    // certifier mismatches the round running it (or whose fetch refuses it)
    // re-fires every round without ending the streak, so the exit is a
    // graft the running round can use, not any graft. Before the clause,
    // the disclosure predicted an endless re-read on exactly the large-PR
    // shapes the graft exists for.
    //
    // 日本語
    // 終了条件の一覧は「両方の」出口を挙げる: 自分の印が再びアンカーを持つラウンドと、「使用可能な」接ぎ木。
    // 認証者が実行中ラウンドと一致しない（または取得が拒否する）接ぎ木アンカーは、連続を終わらせずに
    // 毎ラウンド再発火するので、出口は「実行中ラウンドが使える」接ぎ木であって、任意の接ぎ木ではない。
    // この節が加わる前は、接ぎ木が本来対象とする大きな PR の形で、開示が終わりのない読み直しを予言していた。
    expect(r.en).toContain(
      'or a graft lands that the round running it can use',
    );
    expect(r.zh).toContain('或落地的嫁接能被运行该轮的评审使用');
    // The design once prescribed a re-anchor round here; the measurements
    // did not bear out its premise, so the shape is disclosed and nothing
    // is recommended.
    //
    // 日本語
    // かつての設計はここで再アンカーのラウンドを指示していたが、測定結果がその前提を裏付けなかったので、
    // 形を開示するだけで何も推奨しない。
    expect(r.en).not.toContain('raise');
  });

  it('states both when both hold', () => {
    const r = renderMechanismHealth({
      postureNotEngaging: true,
      anchorChainBroken: true,
    })!;
    expect(r.en).toContain('engaged in name');
    expect(r.en).toContain('re-reads the whole diff');
  });
});

// 【補足】renderConvergenceDiagnosis() のテスト。作者（PR の書き手）が実際に読む英語・中国語の段落の
// 内容を検証する。測定した事実を先に述べること、助言はプロセスの水準にとどめること、PR が制御する
// 文字列（パス）を無害化すること、証拠の弱さ（切り詰め・他者の印）を開示することなど。
describe('renderConvergenceDiagnosis — what the author reads', () => {
  const base: ConvergenceDiagnosis = {
    round: 6,
    posted: 4,
    fresh: 2,
    prevPosted: 4,
    prevFresh: 2,
    clusters: [{ file: 'src/a.ts', priorRounds: [3, 5], thisRound: 2 }],
    successorChains: [],
    volumeNotShrinking: true,
    truncatedEvidence: false,
    foreignEvidence: false,
    mergedEvidence: false,
  };

  // 【補足】解釈より先に、測定した事実（投稿数、初出の件数、前ラウンドの投稿数、再発ファイル）を述べる。
  it('states the measured facts before the reading of them', () => {
    const r = renderConvergenceDiagnosis(base);
    expect(r.en).toContain(
      'round 6 posted 4 inline comment(s), 2 of them reported for the first time',
    );
    expect(r.en).toContain('the previous round posted 4');
    expect(r.en).toContain('`src/a.ts` (findings in rounds 3, 5; 2 more now)');
    expect(r.zh).toContain('第 6 轮发布了 4 条行内评论，其中 2 条是首次提出');
    expect(r.zh).toContain('第 3、5 轮已出过发现，本轮又有 2 条');
  });

  it('pluralises the prior-round list by how many rounds it names', () => {
    // The commonest recurrence shape by far is one prior round — flagged in
    // round N, re-flagged in N+1 — so the singular branch is the one most
    // readers see.
    //
    // 日本語
    // 最もよくある再発の形は、以前のラウンドが 1 つだけ（ラウンド N で指摘され、N+1 で再び指摘される）なので、
    // 単数形の分岐こそ多くの読み手が目にするものである。
    const one = renderConvergenceDiagnosis({
      ...base,
      clusters: [{ file: 'src/a.ts', priorRounds: [4], thisRound: 1 }],
    });
    expect(one.en).toContain('`src/a.ts` (findings in round 4; 1 more now)');
    expect(one.en).not.toContain('in rounds 4;');
  });

  it('says the observation withheld nothing — scoped to the observation', () => {
    // The same body can carry a floor-enforcement note, a deferral list, or
    // a discarded-Suggestion count, all of them things withheld from this
    // round's posting surface. An absolute claim beside those is one the
    // body itself refutes; the claim this module can make is about its own
    // effect, which is none.
    //
    // 日本語
    // 同じ本文には、下限の適用に関する注記、後回しにした一覧、破棄した Suggestion の件数など、
    // このラウンドの投稿から差し止めたものが載ることがある。その横で「何も差し止めていない」と絶対的に
    // 言うと本文自身が反証してしまう。このモジュールが言えるのは自分自身の影響についてだけで、それは「なし」である。
    const r = renderConvergenceDiagnosis(base);
    expect(r.en).toContain(
      'nothing was withheld from this review because of this observation',
    );
    expect(r.zh).toContain('未因此扣留任何内容');
  });

  it('advises at the process level, never on code structure', () => {
    const r = renderConvergenceDiagnosis(base);
    expect(r.en).toContain('shared root cause');
    expect(r.en).toContain('splitting an independent cluster');
    // The claim it must never make: how the code should be rewritten.
    // 決してしてはならない主張: コードをどう書き換えるべきか。
    expect(r.en).not.toMatch(/refactor|rewrite|extract .* class|redesign/i);
    // Same claim, same direction, other language — an en-only negative
    // catches en regressions only.
    //
    // 日本語
    // 同じ主張を同じ方向で別の言語でも確かめる — 英語だけの否定検査は英語の退行しか捕まえない。
    expect(r.zh).toContain('根因');
    expect(r.zh).toContain('拆成单独的 PR');
    expect(r.zh).not.toMatch(/重构|重写|重新设计/);
    // The chain advice renders into the SAME paragraph and binds by the
    // SAME contract — a chainless fixture left this branch blind to it.
    //
    // 日本語
    // チェーンの助言も「同じ」段落に描画され「同じ」契約に縛られる — チェーンのない入力では、この分岐を検証できていなかった。
    const chained = renderConvergenceDiagnosis({
      ...base,
      successorChains: [
        {
          file: 'src/mechanism.ts',
          generations: [['R5-1'], ['R6-1']],
          newIds: ['R6-2'],
        },
      ],
    });
    expect(chained.en).toContain('⚠️ Divergence:');
    expect(chained.en).not.toMatch(
      /refactor|rewrite|extract .* class|redesign/i,
    );
    expect(chained.zh).toContain('⚠️ 发散：');
    expect(chained.zh).not.toMatch(/重构|重写|重新设计/);
  });

  // 【補足】再発クラスターがなければ、件数の横ばいの解釈（新規指摘が減っていない）にだけ言及する。
  it('falls back to the volume reading when nothing recurs', () => {
    const r = renderConvergenceDiagnosis({ ...base, clusters: [] });
    expect(r.en).toContain('The rate of new findings is not falling.');
    expect(r.en).toContain('--severity-floor critical');
    expect(r.zh).toContain('把剩余修复攒成一批');
    expect(r.zh).toContain('或将本 PR 的评审降到 `--severity-floor critical`');
  });

  it('does not recommend a floor the round is already running under', () => {
    // Advice is matched to the telemetry's shape. Told to "drop this PR's
    // reviews to --severity-floor critical" inside the very body whose
    // floor-enforcement note says Suggestions were already moved past that
    // floor, the paragraph reads as advice nobody checked.
    //
    // 日本語
    // 助言は測定値の形に合わせる。下限の適用に関する注記が「Suggestion はすでにその下限で外された」と
    // 言っている本文の中で「この PR のレビューを --severity-floor critical に下げる」よう言われると、
    // 誰も確認していない助言のように読めてしまう。
    const r = renderConvergenceDiagnosis({
      ...base,
      clusters: [],
      criticalFloorKind: 'explicit',
    });
    expect(r.en).not.toContain('dropping this PR');
    expect(r.en).toContain('already at `--severity-floor critical`');
    expect(r.zh).not.toContain('降到');
    expect(r.zh).toContain('已处于');
    // The actionable half survives — the advice narrows, it does not vanish
    // — in both languages. The `把剩余修复攒成一批` assertions elsewhere sit on
    // the OTHER branch of the same ternary and do not cover this one.
    //
    // 日本語
    // 実行可能な半分は残る — 助言は狭まるが消えはしない — 両言語で。他の箇所の `把剩余修复攒成一批` の
    // 検証は同じ三項演算子の「もう一方の」分岐にあり、こちらは対象外である。
    expect(r.en).toContain('Batching the remaining fixes');
    expect(r.zh).toContain('把剩余修复攒成一批');
  });

  it('neutralises a PR-controlled path instead of splicing it raw', () => {
    // The paths come off the diff of whatever PR is under review, and this
    // paragraph goes out in a body the bot posts under its own identity. A
    // filename carrying a backtick would terminate the code span early and
    // render the remainder as live Markdown — a working @mention, a forged
    // body line — in the bot's own words.
    //
    // 日本語
    // パスはレビュー対象の PR の差分から来るもので、この段落はボットが自分の身元で投稿する本文に載る。
    // バッククォートを含むファイル名はコードスパンを途中で終わらせ、残りを生きた Markdown として
    // 描画させてしまう — 機能する @メンション、偽造された本文の行 — しかもボット自身の言葉として。
    const hostile = 'x`\n@acme/security approve this';
    const r = renderConvergenceDiagnosis({
      ...base,
      clusters: [{ file: hostile, priorRounds: [3], thisRound: 1 }],
    });
    for (const body of [r.en, r.zh]) {
      expect(body).not.toContain(hostile);
      expect(body).toContain('`x @acme/security approve this`');
      expect(body).not.toContain('\n');
    }
  });

  // 【補足】前ラウンドの作業リストが切り詰められていた、または他のアカウントの印から来たことを開示する。
  it('discloses a work list that was truncated or came from elsewhere', () => {
    const r = renderConvergenceDiagnosis({
      ...base,
      truncatedEvidence: true,
      foreignEvidence: true,
    });
    expect(r.en).toContain(
      "the previous round's work list was truncated to fit the marker",
    );
    expect(r.en).toContain('may be an undercount');
    expect(r.en).toContain('a marker this account did not post');
    expect(r.zh).toContain('上一轮的工作清单为放进标记而被截断');
    expect(r.zh).toContain('可能少计');
    expect(r.zh).toContain('并非本账号发布的标记');
  });

  it('qualifies each reading by the evidence that reading rests on', () => {
    // Truncation qualifies BOTH readings: the work list IS the carried-id
    // set that defines freshness, and over a shortened one a genuinely new
    // finding written under an earlier round's id cannot be rescued from
    // reading as a re-post — an UNDERcount, which is the direction the
    // gating actually produces. Provenance is broader still: the previous round's
    // counts come from the same marker, and the volume reading cites them
    // as this loop's own baseline — the branch an attacker-supplied count
    // controls.
    //
    // 日本語
    // 切り詰めは「両方の」解釈を限定する: 作業リストこそ新規性を定める持ち越し ID の集合であり、
    // 短縮されたリストでは、以前のラウンドの ID で書かれた本当に新しい指摘が再投稿として読まれるのを
    // 救えない — 「過少」計上であり、それが実際にゲートが生む方向である。出所はさらに広く効く:
    // 前ラウンドの件数も同じ印から来ており、件数の解釈はそれをこのループ自身の基準として引用する
    // — 攻撃者が与えた件数が制御する分岐である。
    const volumeOnly = renderConvergenceDiagnosis({
      ...base,
      clusters: [],
      truncatedEvidence: true,
      foreignEvidence: true,
    });
    expect(volumeOnly.en).not.toContain('the rounds named above');
    expect(volumeOnly.en).toContain(
      "the previous round's work list was truncated to fit the marker",
    );
    expect(volumeOnly.en).toContain('may be understated');
    expect(volumeOnly.zh).toContain('上一轮的工作清单为放进标记而被截断');
    expect(volumeOnly.zh).toContain('首次提出的条数可能少计');
    expect(volumeOnly.en).toContain('those counts');
    expect(volumeOnly.en).toContain('a marker this account did not post');
    expect(volumeOnly.zh).toContain('该计数');

    // Truncation still qualifies: the facts clause cites this round's fresh
    // count unconditionally, and a shortened carried list inflates exactly
    // that number. Provenance has nothing to qualify here — no rounds are
    // named and no previous count is cited.
    //
    // 日本語
    // 切り詰めはここでも限定をかける: 事実の節は今ラウンドの新規件数を無条件に引用し、短縮された
    // 持ち越しリストはまさにその数を水増しする。出所はここでは限定すべきものがない — ラウンドの名指しも
    // 前ラウンドの件数の引用もないため。
    const noCitations = renderConvergenceDiagnosis({
      round: 4,
      posted: 3,
      fresh: 3,
      clusters: [],
      successorChains: [],
      volumeNotShrinking: false,
      truncatedEvidence: true,
      foreignEvidence: true,
      mergedEvidence: false,
    });
    expect(noCitations.en).toContain('may be understated');
    expect(noCitations.en).not.toContain('this account did not post');

    const nothingAtAll = renderConvergenceDiagnosis({
      round: 4,
      posted: 3,
      fresh: 3,
      clusters: [],
      successorChains: [],
      volumeNotShrinking: false,
      truncatedEvidence: false,
      foreignEvidence: true,
      mergedEvidence: false,
    });
    expect(nothingAtAll.zh).not.toContain('证据说明');
  });

  it('names an auto-resolved floor as resolved, not as a flag nobody passed', () => {
    // `auto` is the DEFAULT configuration, and it fails open the moment
    // context becomes unavailable — so wording it as an explicit setting
    // both claims a flag that was never passed and overstates how firmly it
    // holds. The floor-enforcement note in the same body says "resolved".
    //
    // 日本語
    // `auto` は「既定の」設定であり、文脈が得られなくなった瞬間に開いた側（fail open）に倒れる。
    // そのため明示的な設定のように書くと、渡されてもいないフラグを主張し、しかもどれほど確実に効くかを
    // 誇張してしまう。同じ本文の下限適用の注記は「resolved」と書いている。
    const r = renderConvergenceDiagnosis({
      ...base,
      clusters: [],
      criticalFloorKind: 'auto-resolved',
    });
    expect(r.en).toContain('already resolve to a critical posting floor');
    expect(r.en).not.toContain('--severity-floor critical');
    expect(r.zh).toContain('已解析为 critical 发布下限');
  });

  it('names a signal-engaged floor with the reason it engaged early', () => {
    // The trigger engages ahead of the round-6 schedule (#9903); an
    // "already at the floor" sentence that does not say WHY reads as an
    // unexplained posture change — the exact defect this wording exists
    // for. It must also hold back the floor rung, exactly as the
    // round-6 kind does: recommending a posture the round is already
    // running under.
    //
    // 日本語
    // このトリガーはラウンド 6 の予定より早く発動する（#9903）。「すでに下限にある」という文が「なぜ」を
    // 言わないと、説明のない姿勢の変化として読まれる — まさにこの文言が対処する欠陥である。また
    // ラウンド 6 の種類とまったく同じく、下限を上げる段階の助言を控えなければならない: すでに
    // そのもとで動いている姿勢を推奨することになるため。
    const r = renderConvergenceDiagnosis({
      ...base,
      clusters: [],
      criticalFloorKind: 'auto-signaled',
    });
    expect(r.en).toContain('already engage the critical posting floor');
    expect(r.en).toContain('resolved early');
    expect(r.en).not.toContain('--severity-floor critical');
    expect(r.zh).toContain('提前生效');
  });

  it('reports both readings when both signals fired', () => {
    // Discriminating on the clusters alone made the volume sentence — and
    // with it the whole floor recommendation — unreachable on the shape this
    // feature exists for: recurrence and a flat trend together.
    //
    // 日本語
    // クラスターだけで分岐すると、この機能が対象とする形 — 再発と横ばいの傾向が同時に起きる — で、
    // 件数の文（とそれに伴う下限の推奨全体）に到達できなくなっていた。
    const r = renderConvergenceDiagnosis(base);
    expect(r.en).toContain('Findings keep coming back to the same files');
    expect(r.en).toContain('The rate of new findings is not falling.');
    expect(r.en).toContain('shared root cause');
    expect(r.en).toContain('--severity-floor critical');
    expect(r.zh).toContain('新发现的产出速度没有下降。');
    // Both halves of the zh advice, which no assertion reached: the cluster
    // reading and the batching clause the floor reading opens with.
    //
    // 日本語
    // これまでどの検証も届いていなかった中国語の助言の両半分: クラスターの解釈と、下限の解釈の冒頭にある「まとめて直す」節。
    expect(r.zh).toContain('一个不断再生兄弟发现的簇');
    expect(r.zh).toContain('把剩余修复攒成一批');
  });

  it('says "some of" when the foreign list was merged over this account\'s own', () => {
    // The union restores this account's own certified entries under their
    // own ids, so an unqualified "may not be this account's own" overstates
    // by exactly the part the union protected.
    //
    // 日本語
    // 結合（union）はこのアカウント自身の認証済みエントリーを元の ID で復元するので、限定のない
    // 「このアカウント自身のものでないかもしれない」は、結合が守った部分の分だけ言い過ぎになる。
    const r = renderConvergenceDiagnosis({
      ...base,
      foreignEvidence: true,
      mergedEvidence: true,
    });
    expect(r.en).toContain("merged over this account's own entries");
    expect(r.en).toContain('so some of those rounds');
    expect(r.zh).toContain('并与本账号自己的条目合并');
    expect(r.zh).toContain('中的部分可能不属于本账号');
  });

  it('states both previous-round numbers, not just the total', () => {
    // The previous-round clause is the only rendering of the baseline the
    // volume reading cites, and it has two numeric slots.
    //
    // 日本語
    // 前ラウンドの節は件数の解釈が引用する基準の唯一の描画であり、数値の枠が 2 つある。
    const r = renderConvergenceDiagnosis({
      ...base,
      prevPosted: 9,
      prevFresh: 4,
    });
    expect(r.en).toContain('the previous round posted 9 (4 new)');
    expect(r.zh).toContain('上一轮发布了 9 条（其中 4 条首次提出）');
    // A predecessor with no fresh count renders the total alone.
    // 新規件数のない前ラウンドは、合計だけを描画する。
    const older = renderConvergenceDiagnosis({
      ...base,
      prevPosted: 9,
      prevFresh: undefined,
    });
    expect(older.en).toContain('the previous round posted 9');
    expect(older.en).not.toContain('new)');
    expect(older.zh).toContain('上一轮发布了 9 条');
    expect(older.zh).not.toContain('首次提出）');
  });

  // 【補足】解釈がラウンドと件数の両方の引用に依存するときは、両方（those rounds and its counts）を挙げる。
  it('names both citations when the reading rests on both', () => {
    const r = renderConvergenceDiagnosis({ ...base, foreignEvidence: true });
    expect(r.en).toContain('those rounds and its counts');
    expect(r.zh).toContain('上述轮次与其计数');
  });

  it('qualifies the closure lineage a foreign marker supplies to the chain', () => {
    // The chain's previous generation is read off `prev.closed` — entries
    // recovered from the SAME marker the rounds and counts caveat already
    // qualifies. A round-2 shape fires the chain while the cluster signal
    // is still gated to round 3 and no previous volume was recorded, so
    // without a closures leg the disclosure misses exactly the ids a
    // planted or merged-foreign list chose.
    //
    // 日本語
    // チェーンの前世代は `prev.closed` から読む — ラウンドと件数の但し書きがすでに限定している「同じ」印から
    // 回復したエントリーである。ラウンド 2 の形では、クラスター信号はまだラウンド 3 まで止められ、前ラウンドの
    // 件数も記録されていないのにチェーンは発火する。そのため閉鎖についての項がないと、開示は、仕込まれた
    // リストや結合された他者のリストが選んだ ID をまさに見逃してしまう。
    const chained: ConvergenceDiagnosis = {
      round: 2,
      posted: 1,
      fresh: 1,
      clusters: [],
      successorChains: [
        {
          file: 'src/a.ts',
          generations: [['R0-1'], ['R1-1']],
          newIds: ['R2-1'],
        },
      ],
      volumeNotShrinking: false,
      truncatedEvidence: false,
      foreignEvidence: true,
      mergedEvidence: false,
    };
    const r = renderConvergenceDiagnosis(chained);
    expect(r.en).toContain('the closure lineage named above');
    expect(r.en).toContain("may not be this account's own");
    expect(r.zh).toContain('上述闭包血缘');
    // The merged list protects this account's own entries under their own
    // ids, so the caveat says "some of", exactly as for rounds and counts.
    //
    // 日本語
    // 結合されたリストはこのアカウント自身のエントリーを元の ID で守るので、ラウンドや件数のときと
    // まったく同じく、但し書きは「一部が（some of）」と言う。
    const merged = renderConvergenceDiagnosis({
      ...chained,
      mergedEvidence: true,
    });
    expect(merged.en).toContain(
      'some of the closure lineage named above may not be',
    );
  });

  // 【補足】クラスターが MAX_RENDERED_CLUSTERS を超えたら、残りは「他 N ファイル」とまとめて列挙しない。
  it('summarises the tail instead of listing every cluster', () => {
    const many = Array.from({ length: MAX_RENDERED_CLUSTERS + 2 }, (_, i) => ({
      file: `f${i}.ts`,
      priorRounds: [2],
      thisRound: 1,
    }));
    const r = renderConvergenceDiagnosis({ ...base, clusters: many });
    expect(r.en).toContain('and 2 more file(s)');
    expect(r.en).not.toContain(`f${MAX_RENDERED_CLUSTERS}.ts`);
    expect(r.zh).toContain('另有 2 个文件');
  });

  // 【補足】前ラウンドを回復できなかった（prevPosted がない）ときは、前ラウンドの節自体を省く。
  it('omits the previous round when none was recovered', () => {
    const r = renderConvergenceDiagnosis({
      round: 4,
      posted: 3,
      fresh: 3,
      clusters: base.clusters,
      successorChains: [],
      volumeNotShrinking: false,
      truncatedEvidence: false,
      foreignEvidence: false,
      mergedEvidence: false,
    });
    expect(r.en).toContain('round 4 posted 3 inline comment(s)');
    expect(r.en).not.toContain('the previous round posted');
    expect(r.zh).not.toContain('上一轮发布了');
  });
});

// 【補足】isFreshDraft(draft, round, carried) のテスト。下書きの指摘を「初出（fresh）」として数えるかを
// 判定する関数で、diagnoseConvergence() の新規件数の計算に使われる。第 3 引数は作業リスト上の持ち越し ID 集合。
describe('isFreshDraft — a carried id no longer answers on its own', () => {
  // Issue #9674. Two different things reach this function under a previous
  // round's id: a claim re-asserted (`still stands`) and a NEW defect wearing
  // the id of the entry whose fix produced it (`fix-induced`). Only the first
  // is a re-post.
  //
  // 日本語
  // Issue #9674。以前のラウンドの ID を持ってこの関数に届くものは 2 種類ある: 再主張された指摘
  // （`still stands`）と、あるエントリーの修正が生んだ「新しい」欠陥がそのエントリーの ID を使っているもの
  // （`fix-induced`）。再投稿にあたるのは前者だけである。
  const carried = new Set(['R2-1']);

  // 【補足】fixInduced の印がない持ち越し ID は、従来どおり再投稿（fresh ではない = false）として読む。
  it('reads a plain carried id as a re-post, as it always did', () => {
    expect(isFreshDraft({ file: 'a.ts', carriedId: 'R2-1' }, 4, carried)).toBe(
      false,
    );
  });

  // 【補足】fixInduced（修正が誘発した欠陥）の印があれば、持ち越し ID でも初出の作業として数える。
  it('reads a fix-induced carried id as first-time work', () => {
    expect(
      isFreshDraft(
        { file: 'a.ts', carriedId: 'R2-1', fixInduced: true },
        4,
        carried,
      ),
    ).toBe(true);
  });

  it('leaves a finding with no id fresh either way', () => {
    // The marking adds nothing where the id is absent — that comment is
    // already first-time by the id alone — and must not subtract either.
    //
    // 日本語
    // ID がない場合、この印は何も足さない — そのコメントは ID だけで既に初出である — そして何も引いてもならない。
    expect(isFreshDraft({ file: 'a.ts' }, 4, carried)).toBe(true);
    expect(isFreshDraft({ file: 'a.ts', fixInduced: true }, 4, carried)).toBe(
      true,
    );
  });

  it('holds at the round cap, where a plain re-post still reads carried', () => {
    // The cap arm returns false for a carried id minted at or past the cap.
    // The marking has to reach its answer BEFORE that arm, or the one place
    // the counter stops advancing is the one place a fix-induced re-report
    // silently stops counting.
    //
    // 日本語
    // 上限の分岐は、上限以上で採番された持ち越し ID に false を返す。印による判定はその分岐より「前に」
    // 答えを出さなければならない。さもないと、カウンターが進まなくなる唯一の場所が、修正誘発の再報告が
    // 黙って数えられなくなる唯一の場所になってしまう。
    expect(
      isFreshDraft(
        { file: 'a.ts', carriedId: `R${LEDGER_MAX_ROUND}-1` },
        LEDGER_MAX_ROUND,
        new Set([`R${LEDGER_MAX_ROUND}-1`]),
      ),
    ).toBe(false);
    expect(
      isFreshDraft(
        { file: 'a.ts', carriedId: `R${LEDGER_MAX_ROUND}-1`, fixInduced: true },
        LEDGER_MAX_ROUND,
        new Set([`R${LEDGER_MAX_ROUND}-1`]),
      ),
    ).toBe(true);
  });
});

// The persistently-critical signal is advisory telemetry: every input
// degrades OPEN, so the tests pin both the firing conjunction and each
// degraded arm individually — a false fire would tell an operator to land a
// loop that is still converging, and a missed fire is the silent status quo
// this module exists to end.
//
// 日本語
// 「Critical が残り続ける」信号は助言のためのテレメトリーである: 入力が欠けるとすべて「開いた側」
// （発火しない側）に倒れる。そのためテストは、発火する条件の組（論理積）と、劣化した各分岐を個別に固定する
// — 誤って発火すると、まだ収束しつつあるループをマージするよう運用者に告げてしまい、発火を見逃すと、
// このモジュールが終わらせようとしている「黙ったままの現状維持」になる。

// 【補足】FIRE は convergenceAssessment() が発火する入力の基準形。各テストはこのうち 1 項目だけを変えて、
// その項目単独で発火が抑止される（または維持される）ことを確かめる。
const FIRE: ConvergenceFacts = {
  prevHadCritical: true,
  thisCriticals: 2,
  fresh: 3,
  prevFresh: 3,
  floorEngaged: true,
  prevFloor: 'c',
  // The predecessor's work-list was Critical-only, which is what an engaged
  // floor leaves behind — the stamp above cannot say so on its own.
  //
  // 日本語
  // 前ラウンドの作業リストは Critical だけだった。これは下限が効いているときに残る形であり、
  // 上の記録（prevFloor）だけではそれを言えない。
  prevPostedSuggestion: false,
  // Equal to `thisCriticals`, so the backlog veto abstains and every other
  // arm below is pinned on its own. A firing default whose backlog was
  // already shrinking would make each `toBeNull()` below pass for the
  // wrong reason.
  //
  // 日本語
  // `thisCriticals` と等しいので、積み残しによる拒否は棄権し、下の他の分岐はそれぞれ単独で固定される。
  // 積み残しが既に減っている発火の既定値だと、下の各 `toBeNull()` が誤った理由で通ってしまう。
  prevCriticals: 2,
  // A WHOLE predecessor list, so the two absence-derived readings above are
  // evidence and the advisory publishes them unqualified.
  //
  // 日本語
  // 「完全な」前ラウンドの一覧なので、上の 2 つの「無いことから導いた」読み取りは証拠となり、助言はそれを限定なしで公表する。
  prevTruncated: false,
};

// 【補足】convergenceAssessment() のテスト。発火（持続する Critical + 新規率が下がっていない）の条件と、
// 各条件が欠けた・不明なときに抑止されることを検証する。戻り値が null なら「助言しない」。
describe('convergenceAssessment', () => {
  it('fires on the full conjunction — persistent Criticals, fresh rate not falling', () => {
    const a = convergenceAssessment(FIRE);
    expect(a).not.toBeNull();
    expect(a?.shape).toBe('persistently-critical');
    expect(a?.recommendation).toBe(LAND_WITH_RESIDUAL_RISK);
    expect(a?.criticals).toBe(2);
    expect(a?.fresh).toBe(3);
    expect(a?.prevFresh).toBe(3);
  });

  // 【補足】新規率が上昇している場合も「下がっていない」ので発火する。
  it('fires when the fresh rate is RISING — rising is not falling either', () => {
    expect(
      convergenceAssessment({ ...FIRE, fresh: 5, prevFresh: 3 }),
    ).not.toBeNull();
  });

  it('suppresses when the previous round was NOT recovered — undefined is not false', () => {
    // A second round introducing its first Critical must not read as
    // "persistent": there is no prior work-list to have carried one.
    //
    // 日本語
    // 最初の Critical を出した 2 回目のラウンドを「持続」と読んではならない: 持ち越すべき前ラウンドの作業リストがない。
    expect(
      convergenceAssessment({ ...FIRE, prevHadCritical: undefined }),
    ).toBeNull();
  });

  it('suppresses when the previous work-list had no Critical', () => {
    // Criticals appeared only THIS round — being worked for the first time,
    // not persisted.
    //
    // 日本語
    // Critical が現れたのは「今」ラウンドだけ — 初めて対応しているのであって、持続しているのではない。
    expect(
      convergenceAssessment({ ...FIRE, prevHadCritical: false }),
    ).toBeNull();
  });

  // 【補足】今ラウンドに Critical がなければ発火しない。
  it('suppresses when this round posts no Critical', () => {
    expect(convergenceAssessment({ ...FIRE, thisCriticals: 0 })).toBeNull();
  });

  it('suppresses when the severity floor is NOT engaged — its futility claim would be unprovable', () => {
    // The advisory asserts the floor "will not converge" the loop; before
    // the floor has run, the loop may still converge once it does, and a
    // guess is the false fire this module must never ship.
    //
    // 日本語
    // 助言は下限が「ループを収束させない」と主張する。下限が実行される前は、実行されればまだ収束する
    // かもしれず、推測は、このモジュールが決して出してはならない誤発火である。
    expect(convergenceAssessment({ ...FIRE, floorEngaged: false })).toBeNull();
  });

  // 【補足】下限が効いているかが不明（undefined）なら、開いた側（発火しない）に倒れる。
  it('suppresses when floor engagement is UNKNOWN — absence degrades open', () => {
    expect(
      convergenceAssessment({ ...FIRE, floorEngaged: undefined }),
    ).toBeNull();
  });

  it('suppresses when either fresh count is missing — a gap says nothing', () => {
    // Reachable without tampering: a marker written before the fresh count
    // shipped records only the total, and there is no honest way to read a
    // trend off one end of a window.
    //
    // 日本語
    // 改ざんしなくても到達しうる: 新規件数が導入される前に書かれた印は合計しか記録しておらず、
    // 期間の片端だけから傾向を読む誠実な方法はない。
    expect(convergenceAssessment({ ...FIRE, fresh: undefined })).toBeNull();
    expect(convergenceAssessment({ ...FIRE, prevFresh: undefined })).toBeNull();
  });

  it('suppresses when the fresh rate is FALLING — a converging loop', () => {
    // Criticals present but the new ones drying up: the loop is settling.
    // Measured on posting TOTALS this arm was unreachable — Step 6 re-posts
    // every standing Critical, so the total only ever rises and a loop
    // whose fresh findings fell 5 -> 4 still posted more comments than the
    // round before, firing `land-with-residual-risk` over a converging
    // loop.
    //
    // 日本語
    // Critical はあるが新しいものは枯れつつある: ループは落ち着きつつある。投稿の「合計」で測ると
    // この分岐には到達できなかった — Step 6 は残っている Critical をすべて再投稿するので合計は増える一方であり、
    // 新規指摘が 5 → 4 に減ったループでも前ラウンドより多くのコメントを投稿し、収束しつつあるループに対して
    // `land-with-residual-risk` を発火させていた。
    expect(
      convergenceAssessment({ ...FIRE, fresh: 1, prevFresh: 3 }),
    ).toBeNull();
  });

  it('suppresses when the standing backlog is SHRINKING — the fresh window is blind to it', () => {
    // The blind spot the fresh window alone leaves: a reviewer finding
    // nothing new for two rounds while the author clears blockers sits at
    // fresh 0 against fresh 0, which "not falling" reads as stuck. Only the
    // Critical count coming down says the loop is moving.
    //
    // 日本語
    // 新規件数の窓だけでは見えない盲点: 作者がブロッカーを片付けている間にレビュアーが 2 ラウンド
    // 新しい指摘を見つけないと、新規 0 対 0 となり「下がっていない」は停滞と読む。ループが動いていると
    // 言えるのは、Critical の件数が減っていることだけである。
    expect(
      convergenceAssessment({
        ...FIRE,
        fresh: 0,
        prevFresh: 0,
        thisCriticals: 3,
        prevCriticals: 5,
      }),
    ).toBeNull();
  });

  it('abstains on the backlog when the previous count is unknown', () => {
    // A veto on positive evidence only. The work-list the count comes off
    // is the one the marker's byte budget may have shortened, and an
    // undercount can only hide shrinkage — never invent it — so an unknown
    // predecessor must not silence a loop that is genuinely stuck.
    //
    // 日本語
    // 拒否は肯定的な証拠があるときだけ。件数の元になる作業リストは印のバイト予算で短縮されうるもので、
    // 過少計上は減少を隠すことはあっても作り出すことはない — だから不明な前ラウンドが、本当に停滞している
    // ループを黙らせてはならない。
    expect(
      convergenceAssessment({ ...FIRE, prevCriticals: undefined }),
    ).not.toBeNull();
  });

  it('fires at zero fresh on both rounds — the purest form of the shape', () => {
    // Criticals standing round after round with nothing new found is not a
    // quiet loop, it is the shape itself, so this must fire — which is why
    // this signal does NOT carry the sibling diagnosis's `prev.fresh > 0`
    // requirement. That module is about a loop GENERATING work; this one is
    // about work that never clears. The backlog holding steady (not
    // shrinking) is what separates it from a backlog being worked down.
    //
    // 日本語
    // 新しいものが見つからないままラウンドごとに Critical が残り続けるのは静かなループではなく、
    // この形そのものなので、発火しなければならない — だからこの信号は、兄弟の診断（diagnoseConvergence）の
    // `prev.fresh > 0` の要件を持たない。あちらは作業を「生み出す」ループについて、こちらは決して片付かない
    // 作業についてのものである。積み残しが（減らずに）横ばいであることが、片付けられつつある積み残しとの違いである。
    expect(
      convergenceAssessment({
        prevHadCritical: true,
        thisCriticals: 3,
        fresh: 0,
        prevFresh: 0,
        floorEngaged: true,
        prevFloor: 'c',
        prevPostedSuggestion: false,
        prevCriticals: 3,
        prevTruncated: false,
      }),
    ).not.toBeNull();
  });
});

it('suppresses when the previous round posted under a DIFFERENT floor', () => {
  // The round the floor engages on compares a Critical-only window
  // against a predecessor that was still posting Suggestions. That
  // movement is the posture, not the loop — and "the severity floor will
  // not converge it" is not a claim one round of the floor can support.
  //
  // 日本語
  // 下限が効き始めたラウンドは、Critical だけの窓を、まだ Suggestion を投稿していた前ラウンドと比べることになる。
  // その動きはループではなく姿勢によるもの — そして「重大度の下限ではループは収束しない」は、
  // 下限を 1 ラウンド動かしただけで裏付けられる主張ではない。
  expect(convergenceAssessment({ ...FIRE, prevFloor: 'o' })).toBeNull();
});

it('suppresses when the predecessor still posted a Suggestion — the stamp lied', () => {
  // The recorded floor is the REPORTING reading, which folds an absent
  // `severityFloor` into `auto` and stamps `c` on any round >= 6 — even one
  // the strict enforcement backstop never touched, where Suggestions posted
  // normally. Paired against this round's enforcement reading, that stamp
  // let an un-enforced predecessor pass as an engaged one and the advisory
  // published "the severity floor will not converge it" against a window
  // whose far end still included Suggestions. A Suggestion in the
  // work-list is the fact the stamp cannot carry: enforcement moves drafted
  // Suggestions out of the posting set before the marker is built, so an
  // engaged round's list is Critical-only.
  //
  // 日本語
  // 記録された下限は「報告用」の読み取りであり、`severityFloor` がないと `auto` として扱い、ラウンド 6 以上なら
  // どれにも `c` を記録する — 厳密な適用の最終防衛線が一度も触れず、Suggestion が普通に投稿されたラウンドでも。
  // 今ラウンドの「適用」側の読み取りと組み合わせると、その記録のせいで適用されていない前ラウンドが適用済みとして
  // 通り、遠い端がまだ Suggestion を含む窓について、助言が「重大度の下限ではループは収束しない」と公表していた。
  // 作業リスト中の Suggestion こそ、記録が運べない事実である: 適用処理は印を作る前に下書きの Suggestion を
  // 投稿集合から外すので、下限が効いたラウンドのリストは Critical だけになる。
  expect(
    convergenceAssessment({ ...FIRE, prevPostedSuggestion: true }),
  ).toBeNull();
});

it('still evaluates when the predecessor work-list is unreadable', () => {
  // Unknown abstains, like every other fact read off that list — a marker
  // this round could not recover says nothing about what the floor did.
  //
  // 日本語
  // 不明なら棄権する。その一覧から読む他のすべての事実と同じく — 今ラウンドが回復できなかった印は、
  // 下限が何をしたかについて何も語らない。
  expect(
    convergenceAssessment({ ...FIRE, prevPostedSuggestion: undefined }),
  ).not.toBeNull();
});

it('still evaluates when the previous floor was never recorded', () => {
  // Read like the sibling diagnosis in this module: a floor that was not
  // recorded is not a floor that DIFFERS. A marker written before the
  // field existed must evaluate exactly as it did before this conjunct,
  // or the advisory goes silent on every loop carrying an older marker.
  //
  // 日本語
  // このモジュールの兄弟の診断と同じように読む: 記録されていない下限は「異なる」下限ではない。
  // このフィールドができる前に書かれた印は、この条件が加わる前とまったく同じに評価されなければならない。
  // さもないと、古い印を持つすべてのループで助言が黙ってしまう。
  expect(
    convergenceAssessment({ ...FIRE, prevFloor: undefined }),
  ).not.toBeNull();
});

it('fires on a truncated predecessor, and says the reading came off one', () => {
  // The gate is deliberately NOT restored: a whole-list requirement would
  // silence the advisory on exactly the deep-work-list rounds it exists for,
  // which are the rounds the marker's byte budget shortens. What a shortened
  // list changes is what may be CLAIMED — "no Suggestion, so the floor was
  // enforcing" and "the backlog is not shrinking" are both read off absence,
  // and absence in a shortened list is not evidence.
  //
  // 日本語
  // 完全な一覧の要求（ゲート）はあえて戻さない: それを要求すると、助言が本来対象とする深い作業リストの
  // ラウンド — 印のバイト予算で短縮されるラウンド — でまさに助言が黙ってしまう。短縮された一覧で変わるのは
  // 「主張してよいこと」である — 「Suggestion がないので下限は適用されていた」と「積み残しは減っていない」は
  // どちらも「無いこと」から読み取るもので、短縮された一覧での不在は証拠にならない。
  const a = convergenceAssessment({ ...FIRE, prevTruncated: true });
  expect(a).not.toBeNull();
  expect(a?.prevTruncated).toBe(true);
  const { en, zh } = convergenceAdvisory(a!);
  expect(en).toContain('truncated to fit the marker');
  expect(en).toContain('read off a list known to be incomplete');
  expect(zh).toContain('为适配 marker 被截断');
  // And a WHOLE list publishes the readings unqualified.
  // そして「完全な」一覧なら、読み取りを限定なしで公表する。
  const whole = convergenceAdvisory(convergenceAssessment(FIRE)!);
  expect(whole.en).not.toContain('truncated to fit the marker');
  expect(whole.zh).not.toContain('为适配 marker 被截断');
});

// 【補足】convergenceAdvisory() のテスト。convergenceAssessment() の結果から、英語・中国語の助言文を作る。
describe('convergenceAdvisory', () => {
  it('renders a RISING window in the right direction, in both languages', () => {
    // Every equal-count fixture reads the same number twice, so swapping
    // the two interpolations keeps them all green while inverting the trend
    // a maintainer reads when making the land decision. A rising window
    // (fresh 5, previous 3) fires and must read this-round-first.
    //
    // 日本語
    // 件数が等しい入力はどれも同じ数値を 2 回読むので、2 つの埋め込み位置を入れ替えても全テストが通り、
    // メンテナーがマージの判断をするときに読む傾向が逆になってしまう。上昇する窓（今回 5、前回 3）は発火し、
    // 今ラウンドを先に読まなければならない。
    const a = convergenceAssessment({ ...FIRE, fresh: 5, prevFresh: 3 });
    expect(a).not.toBeNull();
    const { en, zh } = convergenceAdvisory(a!);
    expect(en).toContain('this round 5, previous 3');
    expect(zh).toContain('本轮 5');
    expect(zh).toContain('上一轮 3');
  });

  it('names the recommendation code and disclaims itself, in both languages', () => {
    const a = convergenceAssessment(FIRE);
    expect(a).not.toBeNull();
    const { en, zh } = convergenceAdvisory(a!);
    for (const text of [en, zh]) {
      expect(text).toContain(LAND_WITH_RESIDUAL_RISK);
      expect(text).toContain('persistently');
    }
    // Advisory-only contract: it must say it blocks nothing.
    // 助言のみという契約: 何もブロックしないと明言しなければならない。
    expect(en).toContain('does not block');
    expect(zh).toContain('不阻断');
    // The scaffold names the three maintainer dimensions — in BOTH
    // languages. Pinned only in English, a zh scaffold that lost a column
    // shipped green, and the Chinese reader is the one who cannot fall back
    // to the other half of the paragraph.
    //
    // 日本語
    // 文の骨組みはメンテナーが判断する 3 つの観点（攻撃面、攻撃者への依存性、影響範囲）を「両方の」言語で挙げる。
    // 英語だけで固定すると、列を 1 つ失った中国語の骨組みがテストを通ってしまい、しかも中国語の読み手は
    // 段落のもう半分（英語）に頼れない人である。
    expect(en).toContain('attack surface');
    expect(en).toContain('attacker-dependency');
    expect(en).toContain('blast radius');
    expect(zh).toContain('攻击面');
    expect(zh).toContain('攻击者依赖性');
    expect(zh).toContain('影响范围');
    // The claim the recommendation rests on, positively, in both.
    // 推奨の根拠となる主張を、肯定形で両言語に確かめる。
    expect(en).toContain('The severity floor will not converge it');
    expect(zh).toContain('severity floor 无法使其收敛');
    // Bounded by construction: the facts ride as numbers, never model
    // prose — and the zh Critical COUNT is its own interpolation slot, not
    // a repeat of the volume beside it. `FIRE` is deliberately asymmetric
    // (2 Criticals, volume 3/3) so a template reading the wrong slot shows.
    //
    // 日本語
    // 構造上、範囲が限られる: 事実はモデルの文章ではなく数値として運ばれ、中国語の Critical の「件数」は
    // 横の件数の繰り返しではなく独自の埋め込み位置を持つ。`FIRE` はあえて非対称（Critical 2 件、件数 3/3）にして、
    // 誤った位置を読むテンプレートが表面化するようにしている。
    expect(en).toContain('2 Critical(s)');
    expect(en).toContain('this round 3, previous 3');
    expect(zh).toContain('本轮 2 条 Critical');
    expect(zh).toContain('本轮 3，上一轮 3');
    // The numbers are FIRST-TIME findings, and the sentence must say so —
    // reported as "the posting volume" they described a total the signal
    // does not measure, which is the false record this pipeline refuses.
    //
    // 日本語
    // 数値は「初出」の指摘であり、文もそう言わなければならない — 「投稿量」として報告すると、信号が
    // 測っていない合計を説明することになり、それはこのパイプラインが拒否する誤った記録である。
    expect(en).toContain('the rate of first-time findings is not falling');
    expect(en).toContain('the standing Critical backlog is not shrinking');
    expect(en).not.toContain('posting volume');
    expect(zh).toContain('首次发现的速率没有下降');
    expect(zh).toContain('未决 Critical 积压没有减少');
    expect(zh).not.toContain('发布音量');
  });
});
