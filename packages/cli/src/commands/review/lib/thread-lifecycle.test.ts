/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The thread lifecycle's decisions, pinned without a network: id readback
// shapes, and the matching rules — own-account, unresolved, oldest-first,
// one reply per thread, fixed resolves ALL — that submit executes.
//
// 日本語
// スレッドのライフサイクルにおける判断を、ネットワークなしで固定する: ID の読み戻し（readback）の形式と、
// submit が実行する照合ルール — 自分のアカウントのもの、未解決のもの、古い順、1 スレッドに 1 返信、
// fixed なら「すべて」解決 — である。
//
// 【補足】このファイルの役割: lib/thread-lifecycle.ts の単体テスト。
// `qwen review` の submit 段階（../submit.ts）は、PR に投稿するレビュー指摘（finding）を GitHub の
// レビュースレッドと突き合わせ、次の行動を計画する:
//   - 前回から持ち越された指摘（carried、例: 本文が `R1-2: ...` で始まる）→ 新スレッドを作らず元スレッドへ返信
//   - 修正済み（fixed）と判定された指摘 → 同じ ID の自分の未解決スレッドすべてに「fixed」返信をして解決（resolve）
// 照合のキーは、コメント本文の先頭に置かれる指摘 ID（`R<ラウンド>-<番号>`、例 R1-2）。
// テスト対象の主な関数:
//   - carriedFindingOf(body)       : コメント本文から先頭の指摘 ID と (fix-induced) 印を読み取る
//   - planThreadActions(...)       : スレッド一覧と指摘から replies / resolves / unmatchedFixed を計画する純粋関数
//   - stampCarriedId(body, id)     : 新規指摘の本文に ID を書き込む（carriedFindingOf の書き込み側）
//   - fetchReviewThreads(repo, pr) : gh CLI 経由の GraphQL で PR のスレッド一覧を取得する
//   - fixedRulingLine(id, by)      : 「R1-2 fixed by ...」の 1 行を作る
// テスト名の (#9940 review, round N) は、過去のレビューで見つかった不具合の回帰テストであることを示す。

import { describe, expect, it, beforeEach, vi } from 'vitest';

// The fetch layer's decisions (pagination, the no-list throw, odd-node
// skips) are pinned against a mocked `gh` — a transport failure must abort
// the submit, never plan against an empty thread list.
//
// 日本語
// 取得層の判断（ページネーション、一覧が無い場合の throw、変なノードの読み飛ばし）は、モック化した `gh` に対して
// 固定する — 通信の失敗は submit を中断させなければならず、空のスレッド一覧を前提に計画してはならない。
// 【補足】空一覧で計画すると「返信先なし」と判断されて重複スレッドが作られるため、失敗は例外で止める。
// importOriginal で本物の gh.js を読み込み、`gh` 関数だけをモックに差し替えている（部分モック）。
const ghMock = vi.hoisted(() => vi.fn((..._args: string[]) => ''));
vi.mock('./gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./gh.js')>();
  return { ...actual, gh: ghMock };
});

import {
  carriedFindingOf,
  fetchReviewThreads,
  planThreadActions,
  stampCarriedId,
  type ReviewThread,
  fixedRulingLine,
} from './thread-lifecycle.js';
import { severityOf, stripSeverityPrefix } from './inline-counts.js';
import { stripForUnattributedPost } from './review-footer.js';

// 【補足】テスト用の ReviewThread を作るヘルパー。既定値は「qwen-bot が開いた未解決の R1-2 スレッド」で、
// 引数 over で一部の項目だけ上書きする。Partial<T> は T の全プロパティを省略可能にした型、
// `...over` はスプレッド構文で、後に書いた値が既定値を上書きする。
function thread(over: Partial<ReviewThread>): ReviewThread {
  return {
    threadId: 'T1',
    isResolved: false,
    rootCommentId: 1001,
    rootAuthor: 'qwen-bot',
    rootCreatedAt: '2026-08-01T00:00:00Z',
    rootBody: '**[Critical]** R1-2: the guard drops a valid case',
    ...over,
  };
}

// 【補足】carriedFindingOf(body): コメント本文の先頭にある指摘 ID を読み取る。
// 戻り値は { id, fixInduced }（fixInduced は「修正によって生じた新しい欠陥」の印）か、ID が無ければ null。
// この読み取りは台帳（ledger）作成側・照合側・ID 書き込み側（stampCarriedId）・矛盾チェックで共有されるため、
// どの書式でも全員が同じ答えを出すことが重要。ずれると同じ指摘が別物と扱われ、スレッドが重複する。
describe('carriedFindingOf — the id a comment body leads with', () => {
  // 【補足】基本形: `**[Critical]** R1-2: ...` のように重大度マーカーの後ろにある ID を読む。
  it('reads the id after the severity marker', () => {
    expect(carriedFindingOf('**[Critical]** R1-2: the claim')).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
    expect(carriedFindingOf('**[Suggestion]** R10-34: the claim')).toEqual({
      id: 'R10-34',
      fixInduced: false,
    });
  });

  // 【補足】帰属表示（attribution）を切った投稿では重大度マーカーが付かないので、1 行目の先頭の ID を読む。
  it('reads the id off a bare first line — the attribution-off posted shape', () => {
    expect(carriedFindingOf('R1-2: the claim\n\nrest of the body')).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
  });

  it('reads the id terminated by a full-width colon — the separator grammar admits it (#9940 review)', () => {
    // MARKER_SEPARATOR_RE admits `[:：]` after the severity marker, so a
    // carry written `R1-2：claim` is an admitted draft shape; the shared
    // readback must read it back, or the ledger builder counts the
    // re-post as first-time work, mints a fresh id, and the stamp mints
    // a double-id root the original thread never matches (#9940 review).
    //
    // 日本語
    // MARKER_SEPARATOR_RE は重大度マーカーの後に `[:：]`（半角・全角コロン）を認めるので、`R1-2：claim` と
    // 書かれた持ち越しは許容される下書きの形である。共有の読み戻し処理もこれを読めなければならない。
    // 読めないと、台帳作成側が再投稿を初回の作業として数えて新しい ID を発行し、ID 書き込み（stamp）が
    // ID を 2 つ持つ本文を作り、元のスレッドと二度と一致しなくなる（#9940 review）。
    expect(carriedFindingOf('**[Critical]** R1-2：the claim')).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
  });

  it('reads the id past leading head-slot tags — uniform with the ledger builder (#9940 review)', () => {
    // The ledger builder reads drafts through `readClaim`'s head-slot
    // tokeniser, which admits the axis and source tags BEFORE the id
    // (#10291); the ^-anchored pre-gate here refused exactly that shape,
    // so a tag-led carry rode the ledger while the matcher, the stamp
    // and the contradiction gate saw none of it — the re-post opened a
    // NEW thread under the id, a fixed ruling landed in unmatchedFixed,
    // and the stamp spliced a double-id body (#9940 review, round 12).
    //
    // 日本語
    // 台帳作成側は下書きを `readClaim` の先頭スロット用トークナイザーで読み、ID の「前」に軸（axis）タグや
    // 出典（source）タグを置くことを認めている（#10291）。ところがここの ^ で先頭固定した事前チェックはまさに
    // その形を拒否していたため、タグで始まる持ち越しは台帳には載るのに、照合側・ID 書き込み・矛盾チェックからは
    // まったく見えなかった。その結果、再投稿はその ID で「新しい」スレッドを開き、fixed 判定は unmatchedFixed
    // （一致するスレッドなし）に入り、ID 書き込みは ID が 2 つある本文を継ぎ合わせてしまった（#9940 review, round 12）。
    // 【補足】例: `**[Critical]** [fails-closed] R1-2: ...` の `[fails-closed]` がタグ。
    expect(
      carriedFindingOf('**[Critical]** [fails-closed] R1-2: the claim'),
    ).toEqual({ id: 'R1-2', fixInduced: false });
    expect(
      carriedFindingOf(
        '**[Critical]** [fails-closed] [new-surface] R3-4: (fix-induced) the hole',
      ),
    ).toEqual({ id: 'R3-4', fixInduced: true });
  });

  // 【補足】ID 直後の `(fix-induced)` 印を読み取ること。この印付きの指摘は「前回の修正で新たに生じた欠陥」で、
  // 照合時の扱い（返信先の優先順位など）が変わる。
  it('reads the (fix-induced) marking beside the id', () => {
    expect(
      carriedFindingOf('**[Critical]** R1-2: (fix-induced) the new hole'),
    ).toEqual({ id: 'R1-2', fixInduced: true });
  });

  // 【補足】本文の途中に出てくる ID（「R3-2 を参照」など）は相互参照であって持ち越しではないので無視すること。
  it('ignores ids that do not lead the claim — cross-references are not carries', () => {
    expect(
      carriedFindingOf('**[Critical]** see R3-2 for the same shape'),
    ).toBeNull();
  });

  it('reads the carried id through a forged footer span — the ledger projection', () => {
    // The marked leg reads through `ledgerClaimLine`, the SAME projection
    // the ledger builder applies: a forged footer span between the marker
    // and the id used to hide the id from this readback while the ledger
    // still carried it — the gate, the matcher and the builder must agree
    // on which id a draft carries (#9940 review).
    //
    // 日本語
    // マーカー付きの経路は `ledgerClaimLine` を通して読む。これは台帳作成側が使うのと「同じ」投影（projection）である。
    // 以前は、マーカーと ID の間に偽造されたフッター部分（`_— モデル名 via Qwen Code /review_` のような署名）が
    // 挟まると、台帳はその ID を持ち越しているのに、この読み戻しからは ID が見えなくなっていた —
    // 矛盾チェック・照合側・台帳作成側は、下書きがどの ID を持つかについて一致していなければならない（#9940 review）。
    expect(
      carriedFindingOf(
        '**[Critical]** _— qwen3-max via Qwen Code /review (v0.21)_ R1-2: the null check is still missing',
      ),
    ).toEqual({ id: 'R1-2', fixInduced: false });
  });

  // 【補足】ID の無い新規指摘や、文字列でない入力（引数型は unknown）には null を返し、例外を投げないこと。
  it('returns null for a fresh (id-less) finding and for non-strings', () => {
    expect(carriedFindingOf('**[Critical]** a brand new hole')).toBeNull();
    expect(carriedFindingOf(undefined)).toBeNull();
    expect(carriedFindingOf(42)).toBeNull();
  });

  it('reads the id off a marker-less first line leading with render-nothing residue', () => {
    // A draft `**[Critical]** <!-- context --> R1-2: the claim` posts with
    // the residue LEADING the first line; presubmit's marker-less leg
    // strips it, and this end must agree — one comment, one answer
    // (#9940 review).
    //
    // 日本語
    // 下書き `**[Critical]** <!-- context --> R1-2: the claim` は、投稿時には表示されない残骸
    // （HTML コメント）が 1 行目の「先頭」に来た形になる。presubmit のマーカーなし経路はそれを取り除くので、
    // こちら側も同じ答えを出さなければならない — 1 つのコメントには 1 つの答え（#9940 review）。
    expect(
      carriedFindingOf('<!-- context --> R1-2: the claim\n\nrest of body'),
    ).toEqual({ id: 'R1-2', fixInduced: false });
  });

  it('reads the id past a MULTI-line leading comment — strip before split', () => {
    // The bare leg mirrors the ledger builder's body-Criticals leg, which
    // strips leading residue BEFORE the line split: a multi-line comment
    // leading the posted body must not cut the id off the first line, or
    // the thread goes unreachable next round (#9940 review).
    //
    // 日本語
    // マーカーなし経路は、台帳作成側の「本文中の Critical」経路に合わせている。そちらは行分割の「前に」先頭の
    // 残骸を取り除く。投稿本文の先頭に複数行のコメントがあっても 1 行目から ID が切り落とされてはならない。
    // そうなると次のラウンドでそのスレッドに到達できなくなる（#9940 review）。
    expect(
      carriedFindingOf('<!--\nrender-note\n-->R1-5: the claim\n\nrest'),
    ).toEqual({ id: 'R1-5', fixInduced: false });
  });
});

// 【補足】planThreadActions(threads, login, carried, fixed): スレッドと指摘の照合計画を作る純粋関数。
//   - threads : PR のレビュースレッド一覧（fetchReviewThreads の結果）
//   - login   : 投稿に使うアカウント名（自分のスレッドだけを対象にするため）
//   - carried : 今回投稿する下書きのうち持ち越し ID を持つもの { index（下書きの位置）, id }
//   - fixed   : 修正済み判定 { id, by?（何で直ったか） }
// 戻り値: replies（どの下書きをどのコメントへ返信するか）、resolves（どのスレッドを解決するか）、
// unmatchedFixed（解決すべきスレッドが見つからなかった fixed の ID、利用者への開示用）。
// 対象スレッドの条件: 自分が開いた・未解決・根コメントが同じ ID で始まる。
describe('planThreadActions — matching threads to findings', () => {
  // 【補足】同じ ID のスレッドが複数あるとき、持ち越しの返信は最も古いスレッドへ。
  it('a carried finding replies into the OLDEST matching thread', () => {
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T-newer',
          rootCommentId: 1002,
          rootCreatedAt: '2026-08-03T00:00:00Z',
        }),
        thread({
          threadId: 'T-older',
          rootCommentId: 1001,
          rootCreatedAt: '2026-08-01T00:00:00Z',
        }),
      ],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toEqual([{ index: 0, id: 'R1-2', commentId: 1001 }]);
  });

  it('plans one ruling per thread, never over a thread this pass replies into, and nothing at all for an unknown account (#9940 review, round 30)', () => {
    // `postReviewReply` is non-idempotent: a second entry under one id
    // posts the note twice. Submit dedups its rulings and refuses a ruling
    // on a carried id, so neither is reachable through it — but this is an
    // exported pure function and a second caller would hit both.
    //
    // 日本語
    // `postReviewReply` は冪等ではない: 同じ ID の 2 つ目のエントリがあると、注記が 2 回投稿される。
    // submit は判定の重複を除き、持ち越し ID に対する判定を拒否するので、submit 経由ではどちらも起こらない —
    // しかしこれはエクスポートされた純粋関数なので、別の呼び出し元からは両方とも起こりうる。
    // 【補足】そこで関数自身でも防御していることを確認する: (1) 同じ ID（R1-2 と表記ゆれの R01-2）の判定 2 件でも
    // 解決は 1 回、(2) 今回返信するスレッドは解決しない、(3) ログイン名が空のときは何も照合しない。
    const twice = planThreadActions(
      [thread({ rootBody: '**[Critical]** R1-2: the guard' })],
      'qwen-bot',
      [],
      [
        { id: 'R1-2', by: 'the rewrite' },
        { id: 'R01-2', by: 'again' },
      ],
    );
    expect(twice.resolves).toHaveLength(1);
    expect(twice.resolves[0]).toMatchObject({ id: 'R1-2', commentId: 1001 });
    // The second ruling acted on the same thread — it resolved, so it is
    // not reported as a ruling that resolved nothing.
    // 2 つ目の判定も同じスレッドに作用した — スレッドは解決されたので、「何も解決しなかった判定」としては報告しない。
    expect(twice.unmatchedFixed).toEqual([]);
    // A thread taking a still-standing carry this pass is not a thread
    // this pass closes.
    // 今回「まだ有効」として持ち越しの返信を受けるスレッドは、今回閉じるスレッドではない。
    const both = planThreadActions(
      [thread({ rootBody: '**[Critical]** R1-2: the guard' })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [{ id: 'R1-2', by: 'the rewrite' }],
    );
    expect(both.replies).toHaveLength(1);
    expect(both.resolves).toEqual([]);
    // …and the ruling that went nowhere is disclosed, not swallowed.
    // （…そして行き場のなかった判定は、握りつぶさずに開示する）
    expect(both.unmatchedFixed).toEqual(['R1-2']);
    // An account the token could not name matches nothing — the guard
    // every other own-account read carries.
    // トークンからアカウント名を特定できなかった場合は何にも一致させない — 自分のアカウントを読む他の
    // 処理がすべて持っているのと同じガード。
    // 【補足】空文字どうしの比較で「作者不明のスレッド = 自分」と誤判定しないため。
    for (const login of ['', '   ']) {
      const nobody = planThreadActions(
        [thread({ rootAuthor: '', rootBody: '**[Critical]** R1-2: g' })],
        login,
        [{ index: 0, id: 'R1-2' }],
        [{ id: 'R1-2' }],
      );
      expect(nobody).toEqual({
        replies: [],
        resolves: [],
        unmatchedFixed: ['R1-2'],
      });
    }
  });

  // 【補足】ID は正規化した表記で照合すること: `R01-2` と `R1-2` は同じ指摘（先頭ゼロを無視）。
  // 持ち越し側・スレッド側・fixed 判定側のどれに表記ゆれがあっても一致させる。
  it('joins a carried or fixed id to its thread by the canonical spelling — `R01-2` names R1-2 (#9940 review, round 27)', () => {
    const carry = planThreadActions(
      [thread({ rootBody: '**[Critical]** R1-2: the guard' })],
      'qwen-bot',
      [{ index: 0, id: 'R01-2' }],
      [],
    );
    expect(carry.replies).toEqual([{ index: 0, id: 'R01-2', commentId: 1001 }]);
    const rule = planThreadActions(
      [thread({ rootBody: '**[Critical]** R01-2: the guard' })],
      'qwen-bot',
      [],
      [{ id: 'R1-2' }],
    );
    expect(rule.resolves).toMatchObject([{ id: 'R1-2', commentId: 1001 }]);
    expect(rule.unmatchedFixed).toEqual([]);
    // The ruling's own spelling is joined canonically too (the compose
    // refuses this spelling upstream; the join does not rely on it).
    // 判定側の表記も正規化して照合する（この表記は上流の組み立て段階で拒否されるが、照合処理はそれに依存しない）。
    const zeroRule = planThreadActions(
      [thread({ rootBody: '**[Critical]** R1-2: the guard' })],
      'qwen-bot',
      [],
      [{ id: 'R01-2' }],
    );
    expect(zeroRule.resolves).toMatchObject([{ commentId: 1001 }]);
    expect(zeroRule.unmatchedFixed).toEqual([]);
  });

  // 【補足】1 ラウンドで 1 スレッドへの返信は 1 件だけ。同じ ID の 2 つ目の下書きには返信先を割り当てない
  // （その下書きは通常のインラインコメントとして投稿される）。
  it('one reply per thread per round — a second draft under the same id gets no target', () => {
    const plan = planThreadActions(
      [thread({})],
      'qwen-bot',
      [
        { index: 0, id: 'R1-2' },
        { index: 1, id: 'R1-2' },
      ],
      [],
    );
    expect(plan.replies).toHaveLength(1);
    expect(plan.replies[0]!.index).toBe(0);
  });

  // 【補足】同じ ID の下書きが 2 件・スレッドも 2 件なら、古いスレッドから順に 1 対 1 で対応させる。
  it('two drafts under one id pair with two threads, oldest first', () => {
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T2',
          rootCommentId: 1002,
          rootCreatedAt: '2026-08-02T00:00:00Z',
        }),
        thread({
          threadId: 'T1',
          rootCommentId: 1001,
          rootCreatedAt: '2026-08-01T00:00:00Z',
        }),
      ],
      'qwen-bot',
      [
        { index: 0, id: 'R1-2' },
        { index: 1, id: 'R1-2' },
      ],
      [],
    );
    expect(plan.replies).toEqual([
      { index: 0, id: 'R1-2', commentId: 1001 },
      { index: 1, id: 'R1-2', commentId: 1002 },
    ]);
  });

  // 【補足】元スレッドが解決済みなら返信先にも解決対象にもしない。まだ有効な指摘の再投稿は
  // 新しいインラインスレッドとして目立たせるべきだから。fixed 判定は行き場がないので unmatchedFixed に入る。
  it('a RESOLVED original is no target — the re-post belongs inline', () => {
    const plan = planThreadActions(
      [thread({ isResolved: true })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [{ id: 'R1-2', by: 'the guard rewrite' }],
    );
    expect(plan.replies).toEqual([]);
    expect(plan.resolves).toEqual([]);
    expect(plan.unmatchedFixed).toEqual(['R1-2']);
  });

  // 【補足】他人（人間のレビュアー等）が開いたスレッドは、ID が一致しても返信も解決もしない。
  // ボットが他人の議論を勝手に閉じることを防ぐ。
  it('a FOREIGN thread is never replied into or resolved — even under a matching id', () => {
    const plan = planThreadActions(
      [thread({ rootAuthor: 'someone-else' })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [{ id: 'R1-2' }],
    );
    expect(plan.replies).toEqual([]);
    expect(plan.resolves).toEqual([]);
    expect(plan.unmatchedFixed).toEqual(['R1-2']);
  });

  // 【補足】GitHub のログイン名は大文字小文字を区別しないので、照合も区別しないこと。
  it('the login match is case-insensitive, like GitHub logins', () => {
    const plan = planThreadActions(
      [thread({ rootAuthor: 'QWEN-Bot' })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toHaveLength(1);
  });

  // 【補足】根コメントが ID で始まらないスレッド（ID 書き込み導入前の古い投稿など）は照合対象外。
  it('a thread root with no id leads nothing — not a match', () => {
    const plan = planThreadActions(
      [thread({ rootBody: '**[Critical]** a fresh finding, no id' })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toEqual([]);
  });

  // 【補足】重大度マーカーなし（帰属表示オフ）で投稿された根コメントとも照合できること。
  it('matches the attribution-off posted root shape (no severity marker)', () => {
    const plan = planThreadActions(
      [thread({ rootBody: 'R1-2: the guard drops a valid case\n\nbody' })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toHaveLength(1);
  });

  // 【補足】fixed 判定は、同じ ID の「生きている（未解決の）自分のスレッド」をすべて解決する。
  // 過去の不具合で 1 つの指摘に複数スレッドが増殖していた分もまとめて片付けるため。解決済みの T3 は対象外。
  it('a fixed ruling resolves EVERY live own thread under the id — the multiplied-lineage cleanup', () => {
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T1',
          rootCommentId: 1001,
          rootCreatedAt: '2026-08-01T00:00:00Z',
        }),
        thread({
          threadId: 'T2',
          rootCommentId: 1002,
          rootCreatedAt: '2026-08-02T00:00:00Z',
        }),
        thread({
          threadId: 'T3',
          rootCommentId: 1003,
          isResolved: true,
        }),
      ],
      'qwen-bot',
      [],
      [{ id: 'R1-2', by: 'the guard rewrite' }],
    );
    expect(plan.resolves).toEqual([
      { id: 'R1-2', by: 'the guard rewrite', threadId: 'T1', commentId: 1001 },
      { id: 'R1-2', by: 'the guard rewrite', threadId: 'T2', commentId: 1002 },
    ]);
    expect(plan.unmatchedFixed).toEqual([]);
  });

  // 【補足】判定に `by`（何によって直ったか）が無ければ、計画にも by プロパティを付けない（undefined を入れない）。
  it('a fixed ruling without a `by` carries none', () => {
    const plan = planThreadActions(
      [thread({})],
      'qwen-bot',
      [],
      [{ id: 'R1-2' }],
    );
    expect(plan.resolves).toEqual([
      { id: 'R1-2', threadId: 'T1', commentId: 1001 },
    ]);
  });

  // 【補足】異なる ID の持ち越し（R1-2）と fixed（R1-9）は互いに干渉せず、それぞれ計画されること。
  it('carried and fixed under DIFFERENT ids plan independently', () => {
    const plan = planThreadActions(
      [
        thread({ rootBody: '**[Critical]** R1-2: still broken' }),
        thread({
          threadId: 'T9',
          rootCommentId: 1009,
          rootBody: '**[Critical]** R1-9: was broken',
        }),
      ],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [{ id: 'R1-9', by: 'the fix' }],
    );
    expect(plan.replies).toEqual([{ index: 0, id: 'R1-2', commentId: 1001 }]);
    expect(plan.resolves).toEqual([
      { id: 'R1-9', by: 'the fix', threadId: 'T9', commentId: 1009 },
    ]);
  });

  it('a still-standing reply prefers the (fix-induced) root over an older unmarked original', () => {
    // The id fronts two defects once a fix-induced re-report lands; the
    // standing claim is the LATEST re-report's, so the reply belongs on
    // the marked thread, not the superseded original's (#9940 review).
    //
    // 日本語
    // fix-induced（修正起因）の再報告が投稿されると、1 つの ID が 2 つの欠陥を指すことになる。現在有効な主張は
    // 「最新の」再報告のものなので、返信は置き換えられた元スレッドではなく、印の付いたスレッドに付けるべきである（#9940 review）。
    // 【補足】つまり「古い順」の規則より「(fix-induced) 印付き優先」の規則が先に効く。
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T-original',
          rootCommentId: 1001,
          rootCreatedAt: '2026-08-01T00:00:00Z',
        }),
        thread({
          threadId: 'T-induced',
          rootCommentId: 1002,
          rootCreatedAt: '2026-08-02T00:00:00Z',
          rootBody:
            '**[Critical]** R1-2: (fix-induced) the fix opened a new hole',
        }),
      ],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toEqual([{ index: 0, id: 'R1-2', commentId: 1002 }]);
  });

  it('prefers an OLDER (fix-induced) root over a NEWER unmarked thread — marked wins regardless of age (#9940 review, round 14)', () => {
    // The reachable arrangement: a duplicate-re-post round replies one
    // draft into the live marked thread and leaves the second inline
    // with its carried id kept, opening an unmarked thread NEWER than
    // the marked one. The marked tier must still lead — an
    // age-conditional comparator would pair every later still-standing
    // reply with the newer unmarked thread and the marked one would
    // never be answered again.
    //
    // 日本語
    // 実際に起こりうる配置: 重複再投稿があったラウンドでは、下書きの 1 件を生きている印付きスレッドへ返信し、
    // もう 1 件は持ち越し ID を保ったままインラインで投稿されるため、印付きスレッドより「新しい」印なしスレッドが
    // 開かれる。それでも印付きの層が優先されなければならない — 年齢（作成日時）を条件にした比較関数だと、
    // 以後の「まだ有効」の返信がすべて新しい印なしスレッドと組になり、印付きスレッドには二度と返信されなくなる。
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T-induced-old',
          rootCommentId: 2001,
          rootCreatedAt: '2026-08-02T00:00:00Z',
          rootBody:
            '**[Critical]** R1-2: (fix-induced) the fix opened a new hole',
        }),
        thread({
          threadId: 'T-unmarked-new',
          rootCommentId: 1001,
          rootCreatedAt: '2026-08-05T00:00:00Z',
        }),
      ],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toEqual([{ index: 0, id: 'R1-2', commentId: 2001 }]);
  });

  // 【補足】返信先の優先順位のまとめ（上の 2 件とこのテストから）:
  //   1. (fix-induced) 印付きスレッドがあればそちらを優先し、その中では「最も新しい」もの
  //   2. 印付きが無ければ、印なしスレッドの中で「最も古い」もの
  it('among TWO marked threads, a still-standing reply pairs the newest (#9940 review)', () => {
    // Consecutive fix-induced rounds each open a fresh marked thread
    // under the id; the standing claim under it is the LATEST
    // re-report's, so a still-standing re-assertion belongs on the
    // newer marked thread. Oldest-first inside the marked tier paired
    // it with the superseded older one every round — the marked thread
    // never consumes, being never answered (#9940 review).
    //
    // 日本語
    // fix-induced のラウンドが続くと、そのたびに同じ ID で新しい印付きスレッドが開かれる。その ID の下で現在有効な
    // 主張は「最新の」再報告のものなので、「まだ有効」という再主張は新しい方の印付きスレッドに付けるべきである。
    // 印付きの層の中でも古い順にしていたため、毎ラウンド置き換え済みの古いスレッドと組になり、新しい印付き
    // スレッドは一度も返信されず使われないままだった（#9940 review）。
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T-induced-old',
          rootCommentId: 2001,
          rootCreatedAt: '2026-08-02T00:00:00Z',
          rootBody: '**[Critical]** R1-2: (fix-induced) the round-2 hole',
        }),
        thread({
          threadId: 'T-induced-new',
          rootCommentId: 3001,
          rootCreatedAt: '2026-08-03T00:00:00Z',
          rootBody: '**[Critical]** R1-2: (fix-induced) the round-3 hole',
        }),
      ],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toEqual([{ index: 0, id: 'R1-2', commentId: 3001 }]);
  });

  // 【補足】返信と違い、fixed 判定の解決は印の有無に関係なく同じ ID のスレッドすべてが対象。
  it('a fixed ruling resolves the marked and unmarked threads of one id alike', () => {
    const plan = planThreadActions(
      [
        thread({
          threadId: 'T-original',
          rootCommentId: 1001,
          rootCreatedAt: '2026-08-01T00:00:00Z',
        }),
        thread({
          threadId: 'T-induced',
          rootCommentId: 1002,
          rootCreatedAt: '2026-08-02T00:00:00Z',
          rootBody:
            '**[Critical]** R1-2: (fix-induced) the fix opened a new hole',
        }),
      ],
      'qwen-bot',
      [],
      [{ id: 'R1-2', by: 'the rewrite' }],
    );
    expect(plan.resolves.map((r) => r.threadId)).toEqual([
      'T-induced',
      'T-original',
    ]);
    expect(plan.unmatchedFixed).toEqual([]);
  });

  // 【補足】帰属表示オフの根コメントで、ID の前に表示されない残骸（HTML コメント）があっても照合できること。
  it('an attribution-off root with leading residue before the id still matches', () => {
    const plan = planThreadActions(
      [thread({ rootBody: '<!-- context --> R1-2: the claim\n\nbody' })],
      'qwen-bot',
      [{ index: 0, id: 'R1-2' }],
      [],
    );
    expect(plan.replies).toHaveLength(1);
  });
});

// 【補足】stampCarriedId(body, id): 新規指摘の本文に、台帳が発行した ID を `R1-5: ` の形で書き込む
// （carriedFindingOf が読む形式の「書き込み側」）。これで次のラウンドにそのスレッドへ到達できるようになる。
// 重要な制約: ID を差し込むことで Markdown（CommonMark）の描画結果が変わってはならない。例えば本文の 1 行目が
// コードフェンス（```）や見出し・リストなら、その前に文字を入れるとブロックが崩れる。そうした場合は
// ID を書かずに本文をそのまま返す（そのスレッドは以後照合できないが、表示が壊れるよりは良いという判断）。
// 以下のテストの多くは、この「書いてよい／書いてはいけない」の境界を CommonMark の規則に沿って固定している。
describe('stampCarriedId — the write side of the readback', () => {
  // 【補足】基本形: 重大度マーカーの直後に `ID: ` を差し込む。
  it('stamps the minted id right after the severity marker', () => {
    expect(
      stampCarriedId('**[Critical]** the guard drops a valid case', 'R1-5'),
    ).toBe('**[Critical]** R1-5: the guard drops a valid case');
    expect(stampCarriedId('**[Suggestion]** tidy', 'R2-3')).toBe(
      '**[Suggestion]** R2-3: tidy',
    );
  });

  // 【補足】既に持ち越し ID で始まる下書き（前回からの持ち越し）は、新しい ID を書かずそのまま返す。
  it('leaves a draft that already leads with a carried id verbatim', () => {
    expect(stampCarriedId('**[Critical]** R1-2: still stands', 'R3-1')).toBe(
      '**[Critical]** R1-2: still stands',
    );
    expect(
      stampCarriedId('**[Critical]** R1-2: (fix-induced) the new hole', 'R3-1'),
    ).toBe('**[Critical]** R1-2: (fix-induced) the new hole');
  });

  it('leaves a tag-led carried body verbatim — no double-id re-mint (#9940 review)', () => {
    // The already-carries early return reads through the same uniform
    // readback: a tag-led carry the anchored pre-gate missed got a fresh
    // id spliced before the tag, posting `R2-1: [fails-closed] R1-2: …`
    // — two ids on one claim, neither matching the original thread
    // (#9940 review, round 12).
    //
    // 日本語
    // 「既に ID を持っている」場合の早期 return も、同じ統一された読み戻し処理を通して判定する。先頭固定の
    // 事前チェックが見逃したタグ始まりの持ち越しには、タグの前に新しい ID が差し込まれ、
    // `R2-1: [fails-closed] R1-2: …` と投稿されていた — 1 つの主張に ID が 2 つあり、どちらも元のスレッドと
    // 一致しない（#9940 review, round 12）。
    const body = '**[Critical]** [fails-closed] R1-2: the claim';
    expect(stampCarriedId(body, 'R2-1')).toBe(body);
  });

  // 【補足】重大度マーカーが無い本文には差し込む位置がないので、変更しない。
  it('returns an unmarked body unchanged — nothing to stamp into', () => {
    expect(stampCarriedId('no marker here', 'R1-1')).toBe('no marker here');
  });

  it('leaves a fence-opening body un-stamped — a stamp would break the fence (#9940 review)', () => {
    // The stamp inserts ` R<n>-<k>: ` between the marker and the body; a
    // body whose first line is a code fence would then post with text
    // before the backticks — no longer a CommonMark fence opener — and
    // the flipped fence structure is the exact exposure the gate's
    // fence refusal polices, created AFTER the gate validated the
    // pre-stamp shape. Such drafts post un-stamped and degrade to the
    // pre-stamping behaviour: their threads match no later carry or
    // fixed ruling (#9940 review).
    //
    // 日本語
    // ID 書き込みはマーカーと本文の間に ` R<n>-<k>: ` を挿入する。1 行目がコードフェンスの本文だと、投稿時に
    // バッククォートの前に文字が来てしまい、もはや CommonMark のフェンス開始ではなくなる。そしてフェンス構造が
    // 反転することこそ、ゲートのフェンス拒否が取り締まっている問題そのものであり、それがゲートが書き込み前の形を
    // 検証した「後に」生じてしまう。そのような下書きは ID を書かずに投稿され、ID 書き込み導入前の動作に退化する:
    // それらのスレッドは以後の持ち越しにも fixed 判定にも一致しない（#9940 review）。
    for (const draft of [
      '**[Suggestion]** ```diff\n-old\n+new\n```\n\nthe pin moved',
      '**[Critical]** ~~~\nthe log\n~~~',
      // The fence can LEAD with render-nothing residue — the pipeline
      // admits it between marker and content — and the ^-anchored fence
      // test reads through it, or the residue-led shape slips past and
      // the stamp flips the fence the guard exists to prevent (#9940
      // review).
      // （フェンスの前に表示されない残骸が来ることもある — パイプラインはマーカーと内容の間にそれを許す —
      // ので、^ で先頭固定したフェンス判定はそれを読み飛ばして判定しなければならない。さもないと残骸始まりの形が
      // すり抜け、ガードが防ぐはずのフェンス反転を ID 書き込みが起こしてしまう（#9940 review））
      '**[Critical]** <!-- x -->```diff\n-old\n+new\n```',
    ]) {
      expect(stampCarriedId(draft, 'R3-1')).toBe(draft);
    }
    // A fence that opens on line 2 is untouched by a line-1 stamp.
    // （2 行目で始まるフェンスは、1 行目への ID 書き込みの影響を受けない）
    expect(
      stampCarriedId(
        '**[Suggestion]** the claim\n```diff\n-old\n+new\n```',
        'R3-2',
      ),
    ).toBe('**[Suggestion]** R3-2: the claim\n```diff\n-old\n+new\n```');
  });

  it('stamps a backtick run whose info string carries a backtick — no fence opens there (#9940 review, round 25)', () => {
    // CommonMark never opens a BACKTICK fence whose info string contains a
    // backtick, and the pipeline's line model (`scanLines`) agrees: the
    // line is ordinary text a line-1 stamp cannot break. The delimiter-only
    // test over-skipped it, and the root posted id-less behind a disclosure
    // naming a fence that did not exist.
    //
    // 日本語
    // CommonMark は、情報文字列（info string、```ts の ts 部分）にバッククォートを含むバッククォートフェンスを
    // 決して開かない。パイプラインの行モデル（`scanLines`）も同じ判断で、その行は普通のテキストであり、
    // 1 行目への ID 書き込みで壊れることはない。区切り記号だけを見る判定はこれを過剰にスキップしてしまい、
    // 根コメントは存在しないフェンスを理由とする開示文付きで、ID なしで投稿されていた。
    const stamped = stampCarriedId(
      '**[Critical]** ```ts `X` is banned\nthe claim',
      'R3-1',
    );
    expect(stamped).toBe('**[Critical]** R3-1: ```ts `X` is banned\nthe claim');
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R3-1',
      fixInduced: false,
    });
    // A TILDE fence may carry a backtick in its info string — still a
    // fence, still skipped; and a backtick fence with a plain info string
    // keeps its skip.
    // チルダ（~~~）フェンスは情報文字列にバッククォートを含んでもよい — やはりフェンスなのでスキップする。
    // また、普通の情報文字列を持つバッククォートフェンスもスキップのまま。
    for (const draft of [
      '**[Critical]** ~~~ts `X`\ncode\n~~~\nthe claim',
      '**[Critical]** ```ts\ncode\n```\nthe claim',
    ]) {
      expect(stampCarriedId(draft, 'R3-1')).toBe(draft);
    }
  });

  it('leaves every other line-leading construct un-stamped — blockquote, heading, list, thematic break, raw-HTML opener (#9940 review, round 26)', () => {
    // Text before any of these demotes it to paragraph text under the
    // attribution-off post — the same flip the fence and HTML-block arms
    // prevent; the guard covered only those two.
    //
    // 日本語
    // これらの前に文字を置くと、帰属表示オフの投稿ではそれらが段落テキストに格下げされてしまう — フェンスや
    // HTML ブロックの分岐が防いでいるのと同じ反転である。以前のガードはその 2 つしか対象にしていなかった。
    // 【補足】対象: 引用（>）、箇条書き（- * 1.）、見出し（#）、区切り線（--- * * *）、生 HTML の開始
    // （<?php、<!DOCTYPE、<![CDATA[）。
    for (const draft of [
      '**[Critical]** > quoted line\nmore text',
      '**[Critical]** - item one\nmore text',
      '**[Critical]** * item one\nmore text',
      '**[Critical]** 1. first item\nmore text',
      '**[Critical]** # Heading\nmore text',
      '**[Critical]** ---\nmore text',
      '**[Critical]** * * *\nmore text',
      '**[Critical]** <?php x ?> the claim',
      '**[Critical]** <!DOCTYPE html> the claim',
      '**[Critical]** <![CDATA[x]]> the claim',
    ]) {
      expect(stampCarriedId(draft, 'R5-3')).toBe(draft);
    }
    // Look-alikes that open nothing keep their stamp: no space after the
    // hash, a negative number, a dash inside a word, a construct on line
    // 2 that CAN interrupt a paragraph.
    //
    // 日本語
    // 何も開始しない「似て非なるもの」には ID を書き込む: # の後に空白がない、負の数、単語中のハイフン、
    // 段落を中断「できる」構文が 2 行目にある場合（ID 行の段落の後に正しく別ブロックとして描画される）。
    for (const [draft, stamped] of [
      ['**[Critical]** #hashtag claim', '**[Critical]** R5-3: #hashtag claim'],
      ['**[Critical]** -1 is returned', '**[Critical]** R5-3: -1 is returned'],
      [
        '**[Critical]** re-check the guard',
        '**[Critical]** R5-3: re-check the guard',
      ],
      [
        '**[Critical]** the claim\n> quoted',
        '**[Critical]** R5-3: the claim\n> quoted',
      ],
      ['**[Critical]**\n- item one', '**[Critical]** R5-3: \n- item one'],
      ['**[Critical]**\n# Heading', '**[Critical]** R5-3: \n# Heading'],
    ]) {
      expect(stampCarriedId(draft, 'R5-3')).toBe(stamped);
    }
  });

  it('leaves a non-interrupting block directly under the marker un-stamped — indented code, a non-1 ordered list (#9940 review, round 26)', () => {
    // Behind the empty attribution-off first line these were blocks of
    // their own; the `R<n>-<k>:` paragraph the stamp writes above them
    // cannot be interrupted by them, so they became its continuation
    // text. A blank line in between ends that paragraph first.
    //
    // 日本語
    // 帰属表示オフで 1 行目が空の場合、これらは独立したブロックだった。ID 書き込みがその上に作る
    // `R<n>-<k>:` の段落は、これらによって中断されないため、これらはその段落の続きのテキストになってしまう。
    // 間に空行があれば、先にその段落が終わる。
    // 【補足】CommonMark では、段落を中断できる順序付きリストは「1」で始まるものだけ。`2.` や `7)` は
    // 段落の直後に来ると段落の続きとして扱われる。
    for (const draft of [
      '**[Critical]**\n2. second item\nthe claim',
      '**[Critical]**\n   7) seventh\nthe claim',
    ]) {
      expect(stampCarriedId(draft, 'R5-4')).toBe(draft);
    }
    // Indented text under ONE break is a lazy continuation of the marker's
    // paragraph (indented code cannot interrupt a paragraph — CommonMark
    // 4.4), so the stamp folds it onto the line: the same paragraph, now
    // carrying its id (audit 5).
    //
    // 日本語
    // 改行 1 つだけの下にあるインデントされたテキストは、マーカーの段落の怠惰な継続行（lazy continuation）である
    // （インデントコードは段落を中断できない — CommonMark 4.4）。そのため ID 書き込みはそれを同じ行に畳み込む:
    // 同じ段落のまま、今度は ID を持つ（audit 5）。
    // 【補足】\t（タブ）や \r\n（Windows 改行）でも同じ扱いになることも確認している。
    for (const [draft, stamped] of [
      [
        '**[Critical]**\n    const x = leaked();\n\nthe claim',
        '**[Critical]** R5-4: const x = leaked();\n\nthe claim',
      ],
      [
        '**[Critical]**\n\tconst x = leaked();\n\nthe claim',
        '**[Critical]** R5-4: const x = leaked();\n\nthe claim',
      ],
      [
        '**[Critical]**\r\n    const x = leaked();\r\n\r\nthe claim',
        '**[Critical]** R5-4: const x = leaked();\r\n\r\nthe claim',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R5-4')).toBe(stamped);
    }
    for (const [draft, stamped] of [
      // A blank line ends the id paragraph — the block survives.
      // （空行が ID の段落を終わらせるので、ブロックはそのまま残る）
      [
        '**[Critical]**\n\n    const x = leaked();\n\nthe claim',
        '**[Critical]** R5-4: \n\n    const x = leaked();\n\nthe claim',
      ],
      // `1.` CAN interrupt a paragraph, so can a bullet and a fence.
      // （`1.` は段落を中断「できる」。箇条書きとフェンスも同様）
      ['**[Critical]**\n1. first item', '**[Critical]** R5-4: \n1. first item'],
      ['**[Critical]**\n- item', '**[Critical]** R5-4: \n- item'],
      [
        '**[Critical]**\n```diff\n-old\n+new\n```\nthe claim',
        '**[Critical]** R5-4: \n```diff\n-old\n+new\n```\nthe claim',
      ],
      // Same-line content before the block: the block was already
      // continuation text pre-stamp — nothing to protect.
      // （ブロックの前に同じ行の内容がある場合: 書き込み前から既に続きのテキストだったので、守るものはない）
      [
        '**[Critical]** the claim\n    code',
        '**[Critical]** R5-4: the claim\n    code',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R5-4')).toBe(stamped);
    }
  });

  it('strips a (fix-induced) prose token from a FRESH claim the stamp would promote into a marking (#9940 review, round 26)', () => {
    // On a draft with no id the token is prose (the head-slot contract);
    // spliced behind the minted id it read back as a genuine marking, and
    // a later still-standing carry would have paired with this
    // mislabelled root ahead of the true original.
    //
    // 日本語
    // ID のない下書きでは、この語は単なる文章である（先頭スロットの取り決め）。ところが発行した ID の後ろに
    // 継ぎ合わせると、読み戻し時に本物の印として読まれてしまい、後の「まだ有効」の持ち越しが本当の元スレッドより
    // 先に、この誤ったラベルの根コメントと組になってしまっていた。
    // 【補足】そのため新規指摘への書き込み時は `(fix-induced)` を取り除く。大文字や空白の表記ゆれも対象。
    for (const [draft, stamped] of [
      [
        '**[Critical]** (fix-induced) the guard drops a valid case',
        '**[Critical]** R1-5: the guard drops a valid case',
      ],
      [
        '**[Critical]** ( FIX-INDUCED ): the guard drops a valid case',
        '**[Critical]** R1-5: the guard drops a valid case',
      ],
      // Past a leading axis tag — the tokeniser reads the marking anywhere
      // in the slot, so the strip follows the readback, not position 0.
      // （先頭の軸タグの後ろにある場合 — トークナイザーはスロット内のどこにある印も読むので、
      // 除去も位置 0 ではなく読み戻しの判断に従う）
      [
        '**[Critical]** [fails-closed] (fix-induced) the guard drops a valid case',
        '**[Critical]** R1-5: [fails-closed] the guard drops a valid case',
      ],
    ]) {
      const out = stampCarriedId(draft, 'R1-5');
      expect(out).toBe(stamped);
      expect(carriedFindingOf(out)).toEqual({ id: 'R1-5', fixInduced: false });
    }
    // The token past the head slot is prose the readback never reads —
    // left alone.
    // （先頭スロットより後ろにある語は、読み戻しが決して読まない文章なので、そのままにする）
    expect(
      stampCarriedId(
        '**[Critical]** the claim (fix-induced) by the fix',
        'R1-5',
      ),
    ).toBe('**[Critical]** R1-5: the claim (fix-induced) by the fix');
    // A genuine carry keeps its marking verbatim (the early return).
    // （本物の持ち越しは印をそのまま保つ（早期 return））
    const carry = '**[Critical]** R1-2: (fix-induced) the new hole';
    expect(stampCarriedId(carry, 'R3-1')).toBe(carry);
  });

  it('leaves a setext underline, an empty list item, a link reference definition or a lone tag directly under the marker un-stamped (#9940 review, audit)', () => {
    // None of these can interrupt a paragraph, so under the `R<n>-<k>:`
    // line the stamp writes they stop being blocks: `---` right under a
    // paragraph line is that paragraph's setext UNDERLINE (the stamped id
    // line would render as an <h2> and the <hr> vanish), an empty item
    // and a definition become continuation text, a lone tag no longer
    // opens its type-7 block.
    //
    // 日本語
    // これらはどれも段落を中断できないので、ID 書き込みが作る `R<n>-<k>:` 行の下ではブロックでなくなる:
    // 段落行の直下の `---` はその段落の setext 見出しの「下線」になり（ID 行が <h2> として描画され <hr> が消える）、
    // 空のリスト項目や定義（リンク参照定義）は続きのテキストになり、単独のタグは type-7 の HTML ブロックを開かなくなる。
    for (const draft of [
      '**[Critical]**\n---\nthe claim',
      '**[Critical]**\n-\nthe claim',
      '**[Critical]**\n===\nthe claim',
      '**[Critical]**\r\n---\r\nthe claim',
      '**[Critical]**\n   ---\nthe claim',
      '**[Critical]**\n1.\nthe claim',
      '**[Critical]**\n*\nthe claim',
      '**[Critical]**\n[spec]: https://spec.commonmark.org\nsee [spec]',
      '**[Critical]**\n<span>\nfoo\n\nthe claim',
      '**[Critical]**\n</span>\nfoo\n\nthe claim',
    ]) {
      expect(stampCarriedId(draft, 'R5-5')).toBe(draft);
    }
    // Interrupting constructs on line 2 keep their stamp: `01.` starts at
    // one, a comment LINE between is itself a block boundary, a blank
    // line ends the id paragraph before the underline.
    //
    // 日本語
    // 2 行目にある中断可能な構文は ID 書き込みを維持する: `01.` は 1 から始まる、間にあるコメント「行」は
    // それ自体がブロックの境界になる、空行は下線より前に ID の段落を終わらせる。
    for (const [draft, stamped] of [
      ['**[Critical]**\n01. item', '**[Critical]** R5-5: \n01. item'],
      ['**[Critical]**\n1) item', '**[Critical]** R5-5: \n1) item'],
      [
        '**[Critical]**\n<!-- c -->\n    code',
        '**[Critical]** R5-5: \n<!-- c -->\n    code',
      ],
      [
        '**[Critical]**\n\n---\nthe claim',
        '**[Critical]** R5-5: \n\n---\nthe claim',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R5-5')).toBe(stamped);
    }
    // A zero-width-space line between is NOT a boundary (it is a
    // paragraph line), so the block under it is still absorbed — skip.
    // （間にあるゼロ幅スペースだけの行は境界では「ない」（段落の行である）ので、その下のブロックは
    // やはり吸収される）
    // 【補足】ここでは結果として、インデントコードが ID 行に畳み込まれた形になることを確認している。
    expect(stampCarriedId('**[Critical]**\n\u200b\n    code', 'R5-5')).toBe(
      '**[Critical]** R5-5: code',
    );
    // A comment whose own newlines precede a fence on the marker's line
    // keeps the same-line skip: breaks inside comments are not rendered
    // breaks.
    // （マーカーと同じ行で、内部に改行を含むコメントの後にフェンスが続く場合も、同じ行のフェンスとして
    // スキップする: コメント内の改行は描画上の改行ではないため）
    expect(
      stampCarriedId(
        '**[Critical]**<!--\nx\n-->```js\ncode\n```\nclaim',
        'R5-5',
      ),
    ).toBe('**[Critical]**<!--\nx\n-->```js\ncode\n```\nclaim');
  });

  it('reads no carried id off an indented code block — a fresh finding is not a carry of the id its code starts with (#9940 review, audit)', () => {
    // The readback used to strip the residue after the marker, indentation
    // included, and read `R1-2:` inside the code block as the claim: the
    // stamp early-returned ("carries an id already") and the lifecycle
    // replied the FRESH finding into R1-2's thread. The line model reads
    // that line as `code`; so do both readback legs now.
    //
    // 日本語
    // 以前の読み戻しは、マーカー後の残骸をインデントごと取り除き、コードブロック内の `R1-2:` を主張の ID として
    // 読んでいた。その結果 ID 書き込みは「既に ID を持つ」として早期 return し、ライフサイクルは「新規の」指摘を
    // R1-2 のスレッドへ返信してしまった。行モデルはその行を `code` と読む。今は読み戻しの両経路も同じように読む。
    const draft =
      '**[Critical]**\n\n    R1-2: the guard drops a valid case\n\nthe round-1 claim above was ruled fixed, but the fix only moved it';
    expect(carriedFindingOf(draft)).toBeNull();
    expect(
      carriedFindingOf(
        '**[Critical]**\n\n\tR1-2: (fix-induced) the guard drops a valid case',
      ),
    ).toBeNull();
    // The attribution-off posted shape of the same body (bare leg).
    // （同じ本文を帰属表示オフで投稿した形（マーカーなし経路））
    expect(
      carriedFindingOf(
        '\n\n    R1-2: the guard drops a valid case\n\n<!-- qwen-review critical -->',
      ),
    ).toBeNull();
    expect(
      carriedFindingOf('    R1-2: the guard\n\n<!-- qwen-review critical -->'),
    ).toBeNull();
    // Stamped as the fresh finding it is, the block survives behind the
    // blank line and the root leads with the minted id.
    // （新規指摘として ID を書き込むと、ブロックは空行の後ろにそのまま残り、根コメントは発行した ID で始まる）
    const stamped = stampCarriedId(draft, 'R9-1');
    expect(stamped).toBe(
      '**[Critical]** R9-1: \n\n    R1-2: the guard drops a valid case\n\nthe round-1 claim above was ruled fixed, but the fix only moved it',
    );
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R9-1',
      fixInduced: false,
    });
    // A quoted id and a fenced id were already not carries.
    // （引用内の ID とフェンス内の ID は、以前から持ち越しとして扱われていなかった）
    expect(carriedFindingOf('**[Critical]**\n> R1-2: quoted')).toBeNull();
    expect(carriedFindingOf('**[Critical]**\n```\nR1-2: x\n```')).toBeNull();
  });

  it('re-attaches a line break the separator strip swallowed — a block after the colon keeps its structure under attribution on (#9940 review, audit)', () => {
    // `:` + blank line + indented code: the strip's residue-after-colon
    // arm consumed the newlines and the indentation, and the canonical
    // `MARKER id: claim` re-serialization flattened the block into the
    // claim line (it also deleted a `(fix-induced)` inside the block as
    // machine grammar). The break run is re-attached, so the block keeps
    // its line and the line-2 arm judges it where it sits.
    //
    // 日本語
    // `:` + 空行 + インデントコードの場合: 区切り文字除去処理の「コロン後の残骸」分岐が改行とインデントまで
    // 消費してしまい、正規形 `MARKER id: claim` への再構成でブロックが主張の行に平たく潰されていた（さらにブロック内の
    // `(fix-induced)` を機械向けの文法として削除してもいた）。今は改行の並びを付け直すので、ブロックは自分の行を保ち、
    // 2 行目用の分岐がその位置のまま判断する。
    for (const [draft, stamped] of [
      [
        '**[Critical]**:\n\n    leaked()\n\nthe claim',
        '**[Critical]** R1-5: \n\n    leaked()\n\nthe claim',
      ],
      [
        '**[Critical]**：\n\n    (fix-induced) x\n\nthe claim',
        '**[Critical]** R1-5: \n\n    (fix-induced) x\n\nthe claim',
      ],
      ['**[Critical]**:\n\n> quote', '**[Critical]** R1-5: \n\n> quote'],
      ['**[Critical]**:\n> quote', '**[Critical]** R1-5: \n> quote'],
      ['**[Critical]**:\n\nthe claim', '**[Critical]** R1-5: \n\nthe claim'],
      // A same-line separator stays normalized (the round-10 pin).
      // （同じ行の区切り文字は従来どおり正規化される（round-10 で固定した挙動））
      ['**[Critical]**: the claim', '**[Critical]** R1-5: the claim'],
      // A comment's inner newlines are not rendered breaks — normalized.
      // （コメント内部の改行は描画上の改行ではないので、正規化する）
      [
        '**[Critical]** : <!--\nx\n--> the claim',
        '**[Critical]** R1-5: the claim',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R1-5')).toBe(stamped);
    }
    // Code right under the colon with NO blank line was never a block
    // (the marker line absorbs it either way) — the id-less degradation.
    // One break and four columns is a lazy continuation of the marker's
    // paragraph, not a block — stamped on the line (audit 4).
    //
    // 日本語
    // 空行なしでコロンの直下にあるコードは、もともとブロックではなかった（どちらにしてもマーカー行に吸収される）—
    // ID なしへの退化の対象。改行 1 つと 4 桁のインデントはマーカーの段落の怠惰な継続行でありブロックではない —
    // その行に ID を書き込む（audit 4）。
    expect(stampCarriedId('**[Critical]**:\n    leaked()', 'R1-5')).toBe(
      '**[Critical]** R1-5: leaked()',
    );
  });

  it('reads a bare CR as a line break on the marked leg too — the two legs agree (#9940 review, audit)', () => {
    // The marked leg split on `\n` only; the id grammar's trailing `\s*`
    // crossed a bare `\r` and read a second-line `(fix-induced)` into the
    // head slot, while the bare leg (and the stamp) split on `\r` — the
    // same draft was a fix-induced re-report under attribution on and a
    // plain carry under attribution off.
    //
    // 日本語
    // マーカー付き経路は `\n` だけで行を分割していた。ID 文法の末尾の `\s*` が単独の `\r`（CR）を越えて、
    // 2 行目の `(fix-induced)` を先頭スロットに読み込んでいた。一方マーカーなし経路（と ID 書き込み）は `\r` でも
    // 分割していた — 同じ下書きが、帰属表示オンでは fix-induced の再報告、オフでは普通の持ち越しになっていた。
    expect(
      carriedFindingOf('**[Critical]** R1-2:\r(fix-induced) the new hole'),
    ).toEqual({ id: 'R1-2', fixInduced: false });
    const stamped = stampCarriedId(
      '**[Critical]**\r(fix-induced) the claim',
      'R1-5',
    );
    // The CR is a soft break; folded, the token reaches the head slot and
    // is removed like any fresh claim's (audit 5).
    // （CR は段落内の柔らかい改行（soft break）。畳み込むとこの語が先頭スロットに来るので、
    // 他の新規指摘と同様に取り除かれる（audit 5））
    expect(stamped).toBe('**[Critical]** R1-5: the claim');
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R1-5',
      fixInduced: false,
    });
  });

  it('a leader behind a format character, a no-break space or a comment is text — stamped (#9940 review, audit)', () => {
    // CommonMark reads `\u200B# Heading` as a paragraph: only spaces and tabs
    // may precede a construct on its line. Skipping there lost the id
    // for nothing and disclosed a construct that did not exist.
    //
    // 日本語
    // CommonMark は `​# Heading` を段落として読む: 行内で構文の前に置けるのは空白とタブだけだからである。
    // そこでスキップすると、無意味に ID を失い、存在しない構文を理由として開示していた。
    // 【補足】​ はゼロ幅スペース、  はノーブレークスペース、﻿ は BOM（ゼロ幅ノーブレークスペース）。
    for (const [draft, stamped] of [
      [
        '**[Critical]** \u200B# Heading\nmore',
        '**[Critical]** R5-6: \u200B# Heading\nmore',
      ],
      ['**[Critical]** \u00A0- item', '**[Critical]** R5-6: \u00A0- item'],
      ['**[Critical]** \uFEFF> quoted', '**[Critical]** R5-6: \uFEFF> quoted'],
    ]) {
      expect(stampCarriedId(draft, 'R5-6')).toBe(stamped);
    }
    // A comment glued to the marker is different: the attribution-off post
    // opens its line with `<!--`, an HTML block whose trailing text renders
    // raw, and the stamped line is a paragraph — the parser calls that a
    // flip, so the stamp takes the id-less degradation (round 28).
    //
    // 日本語
    // マーカーに直接くっついたコメントは事情が違う: 帰属表示オフの投稿ではその行が `<!--` で始まり、後続テキストが
    // そのまま描画される HTML ブロックになるが、ID を書き込んだ行は段落になる — パーサーはそれを反転とみなすので、
    // ID 書き込みは ID なしへの退化を選ぶ（round 28）。
    expect(stampCarriedId('**[Critical]** <!-- x -->- item', 'R5-6')).toBe(
      '**[Critical]** <!-- x -->- item',
    );
    // The fence and HTML-block arms keep their residue tolerance (the
    // round-8 and round-11 pins).
    // （フェンスと HTML ブロックの分岐は、残骸への許容を維持する（round-8 と round-11 で固定した挙動））
    expect(
      stampCarriedId('**[Critical]** <!-- x -->```diff\n-a\n```', 'R5-6'),
    ).toBe('**[Critical]** <!-- x -->```diff\n-a\n```');
  });

  // 【補足】1 行目が GFM（GitHub Flavored Markdown）のテーブル見出し行やリンク参照定義の場合は、
  // ID を書くと構造が壊れるので書かない。ただし先頭のパイプが無い表は ID が最初のセルになるだけなので書いてよい。
  it('leaves a GFM table header and a link reference definition on the first line un-stamped (#9940 review, audit)', () => {
    for (const draft of [
      '**[Critical]** | a | b |\n|---|---|\n| 1 | 2 |',
      '**[Critical]** | a | b |\n| :-- | --: |\n| 1 | 2 |',
      '**[Critical]** [spec]: https://spec.commonmark.org\nsee [spec]',
    ]) {
      expect(stampCarriedId(draft, 'R5-7')).toBe(draft);
    }
    // A pipe-led line over anything but a delimiter row is text.
    // （パイプで始まる行でも、下が区切り行（|---|）でなければただのテキスト）
    expect(stampCarriedId('**[Critical]** | a | b |\nthe claim', 'R5-7')).toBe(
      '**[Critical]** R5-7: | a | b |\nthe claim',
    );
    // Without the leading pipe the id becomes the first header cell —
    // the table survives, so the stamp applies.
    // （先頭のパイプが無ければ ID は最初の見出しセルの一部になる — 表は保たれるので ID を書き込む）
    expect(stampCarriedId('**[Critical]** a | b\n---|---\n1 | 2', 'R5-7')).toBe(
      '**[Critical]** R5-7: a | b\n---|---\n1 | 2',
    );
  });

  // 【補足】以下 2 件は性能（ReDoS = 正規表現の指数的バックトラック対策）のテスト。
  // 悪意ある、または壊れた下書き（`(fix-induced) ` を 4000 回繰り返す、6 万個の空白など）でも
  // 一定時間内（500ms / 200ms）に処理が終わること。コメント本文は LLM が生成するため、極端な入力もありうる。
  it('strips every head-slot marking in one pass, in bounded time (#9940 review, audit)', () => {
    const draft = `**[Critical]** ${'(fix-induced) '.repeat(4000)}the claim`;
    const t0 = performance.now();
    const stamped = stampCarriedId(draft, 'R1-5');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(stamped).toBe('**[Critical]** R1-5: the claim');
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R1-5',
      fixInduced: false,
    });
  });

  it('classifies a long unclosed tag on the first line in bounded time (#9940 review, audit)', () => {
    // `HTML_BLOCK_OPEN_RE` re-split trailing spaces between two classes:
    // 60,000 spaces after `<a` cost 1.7 s per call.
    // （`HTML_BLOCK_OPEN_RE` が末尾の空白を 2 つの文字クラスの間で何度も分け直していた:
    // `<a` の後の 6 万個の空白で 1 回の呼び出しに 1.7 秒かかった）
    const draft = `**[Critical]** <a${' '.repeat(60000)}>x`;
    const t0 = performance.now();
    stampCarriedId(draft, 'R1-5');
    expect(performance.now() - t0).toBeLessThan(200);
  });

  // 【補足】先頭ゼロ付きなど正規形でない ID（R02-3、R007-010）は正規形（R2-3、R7-10）として読み戻すこと。
  // どの照合でも同じ表記を使うため。
  it('reads a non-canonical id spelling back as the canonical id — one spelling for every join (#9940 review, audit)', () => {
    expect(carriedFindingOf('**[Critical]** R02-3: the guard')).toEqual({
      id: 'R2-3',
      fixInduced: false,
    });
    expect(
      carriedFindingOf('R007-010: the guard\n\n<!-- qwen-review critical -->'),
    ).toEqual({
      id: 'R7-10',
      fixInduced: false,
    });
    // A body carrying a variant is still a carry — left verbatim, and the
    // matcher pairs it with the canonical thread.
    // （表記ゆれの ID を持つ本文もやはり持ち越しなので、そのまま残し、照合側が正規形のスレッドと組にする）
    const carry = '**[Critical]** R02-3: still stands';
    expect(stampCarriedId(carry, 'R9-1')).toBe(carry);
    const plan = planThreadActions(
      [thread({ rootBody: '**[Critical]** R2-3: the guard' })],
      'qwen-bot',
      [{ index: 0, id: 'R2-3' }],
      [],
    );
    expect(plan.replies).toEqual([{ index: 0, id: 'R2-3', commentId: 1001 }]);
  });

  // 【補足】区切りのコロン + 空行の後ろにあるインデントコード内の `R1-2:` も、持ち越し ID として読まないこと
  // （ID 書き込み側と同じくブロックとして扱う）。コメント内に引用されたコロンを本物の区切りと誤認しないことも確認する。
  it('reads no carried id off an indented code block behind a separator colon either — the marked leg keeps the block like the stamp does (#9940 review, audit 2)', () => {
    for (const draft of [
      '**[Critical]**:\n\n    R1-2: the guard drops a valid case\n\nfresh claim',
      '**[Critical]** :\n\n    R1-2: the guard drops a valid case',
      '**[Critical]**\uff1a\n\n\tR1-2: the guard drops a valid case',
      '**[Critical]**\n:\n\n    R1-2: the guard drops a valid case',
    ]) {
      expect(carriedFindingOf(draft)).toBeNull();
    }
    // One break after the colon is no boundary: the indented line
    // continues the paragraph (audit 3), so the claim is read.
    // （コロンの後の改行 1 つは境界ではない: インデントされた行は段落の続きなので（audit 3）、主張として読む）
    expect(
      carriedFindingOf(
        '**[Critical]**\n:\n    R1-2: the guard drops a valid case',
      ),
    ).toEqual({ id: 'R1-2', fixInduced: false });
    expect(
      stampCarriedId(
        '**[Critical]**:\n\n    R1-2: the guard drops a valid case\n\nfresh claim',
        'R9-1',
      ),
    ).toBe(
      '**[Critical]** R9-1: \n\n    R1-2: the guard drops a valid case\n\nfresh claim',
    );
    // A colon quoted inside a comment is not the separator colon — neither
    // when the real colon follows on the same line, nor when the code
    // block sits behind the real colon (an unmasked search took the quoted
    // colon, saw prose after it, and read the block as the claim).
    //
    // 日本語
    // コメント内に引用されたコロンは区切りのコロンではない — 本物のコロンが同じ行に続く場合も、コードブロックが
    // 本物のコロンの後ろにある場合も同様（マスクせずに検索すると引用されたコロンを採用し、その後に文章があると見て、
    // ブロックを主張として読んでしまっていた）。
    expect(
      carriedFindingOf('**[Critical]** <!-- : -->R1-2: the claim'),
    ).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
    expect(
      carriedFindingOf(
        '**[Critical]** <!-- note: x -->:\n\n    R1-2: not a claim',
      ),
    ).toBeNull();
    // …and a comment whose inner newline is followed by four spaces is not
    // an indented code block behind the quoted colon: the claim after the
    // real colon is read (an unmasked search took the quoted colon and
    // the comment's own line for code, and read no id).
    //
    // 日本語
    // …そして内部の改行の後に空白 4 つが続くコメントは、引用されたコロンの後ろのインデントコードではない:
    // 本物のコロンの後の主張を読む（マスクしない検索は引用されたコロンを採用し、コメント自身の行をコードとみなして
    // ID を読めなかった）。
    expect(
      carriedFindingOf('**[Critical]** <!-- a:\n    -->: R1-2: the claim'),
    ).toEqual({ id: 'R1-2', fixInduced: false });
  });

  // 【補足】fixedRulingLine(id, by): 修正済みスレッドへの返信 1 行「R1-2 fixed by <何で>」を作る。
  // by が空、または by にレビュー用の隠しマーカー（`<!-- qwen-review ...`）が含まれる場合は by を捨てて
  // 「R1-2 fixed」だけにする。マーカーが返信に混入すると、後続処理がその返信を指摘コメントと誤認するため。
  it('fixedRulingLine — the reply line degrades a marker-carrying clause to a by-less ruling (#9940 review, audit 2)', () => {
    expect(fixedRulingLine('R1-2', 'the guard now fails closed')).toBe(
      'R1-2 fixed by the guard now fails closed',
    );
    expect(fixedRulingLine('R1-2', '')).toBe('R1-2 fixed');
    expect(fixedRulingLine('R1-2', 'x <!-- qwen-review critical -->')).toBe(
      'R1-2 fixed',
    );
    expect(fixedRulingLine('R1-2', 'x <!--qwen-review')).toBe('R1-2 fixed');
  });

  it('finds the LAST marker with comments masked — a marker quoted in the separator comment is comment content (#9940 review, audit 2)', () => {
    // An unmasked search took the quoted marker, and the comment's inner
    // blank line for the content's own structure — re-attaching it posted
    // the comment's tail (`-->`) as visible text.
    //
    // 日本語
    // マスクせずに検索すると、引用されたマーカーを採用し、コメント内部の空行を内容自身の構造とみなしていた —
    // それを付け直した結果、コメントの末尾（`-->`）が見えるテキストとして投稿されていた。
    // 【補足】「マスク」とは、HTML コメントの中身を検索対象から除外してから位置を探すこと。
    expect(
      stampCarriedId(
        '**[Critical]**: <!-- **[Suggestion]**: --> content',
        'R1-5',
      ),
    ).toBe('**[Critical]** R1-5: content');
    // A comment "spanning" a blank line is no comment to CommonMark — both
    // halves are literal text in two paragraphs, which the one-line
    // stamp would fold into one: the parser refuses it (round 28).
    //
    // 日本語
    // 空行を「またぐ」コメントは CommonMark ではコメントではない — 前後半とも 2 つの段落のただのテキストであり、
    // 1 行への ID 書き込みはそれを 1 つに畳み込んでしまう: パーサーはこれを拒否する（round 28）。
    expect(
      stampCarriedId(
        '**[Critical]**: <!-- **[Suggestion]**:\n\n --> content',
        'R1-5',
      ),
    ).toBe('**[Critical]**: <!-- **[Suggestion]**:\n\n --> content');
    // …and the separator colon likewise: a colon quoted in a comment
    // before the real one is not where the content's breaks start.
    // （…区切りのコロンも同様: 本物より前のコメント内に引用されたコロンは、内容の改行が始まる位置ではない）
    expect(stampCarriedId('**[Critical]** <!-- a: --> : content', 'R1-5')).toBe(
      '**[Critical]** R1-5: content',
    );
  });

  it('a colon, ONE line break and four columns is a lazy continuation, not code — both legs read the claim (#9940 review, audit 3)', () => {
    // Indented code cannot interrupt a paragraph: without a blank line (or
    // a comment line) between, the indented line continues the marker's
    // paragraph on GitHub, and the attribution-off exit posts it as the
    // first line. The marked leg used to read null here while the bare leg
    // read R1-2.
    //
    // 日本語
    // インデントコードは段落を中断できない: 間に空行（またはコメント行）がなければ、インデントされた行は GitHub 上で
    // マーカーの段落の続きになり、帰属表示オフの出口はそれを 1 行目として投稿する。以前はここでマーカー付き経路が
    // null を読み、マーカーなし経路は R1-2 を読んでいた。
    // 【補足】stripForUnattributedPost() は帰属表示オフで投稿する本文への変換。変換前後のどちらから読んでも
    // 同じ ID になること（2 つの「投影」が一致すること）を確認している。
    for (const draft of [
      '**[Critical]**:\n    R1-2: the guard drops a valid case',
      '**[Critical]**:\r    R1-2: the guard drops a valid case',
      '**[Critical]**: <!-- c -->\n    R1-2: the guard drops a valid case',
      '**[Critical]**:\n  \t R1-2: the guard drops a valid case',
      '**[Critical]**:\n   R1-2: the guard drops a valid case',
    ]) {
      expect(carriedFindingOf(draft)).toEqual({
        id: 'R1-2',
        fixInduced: false,
      });
      expect(carriedFindingOf(stripForUnattributedPost(draft))).toEqual({
        id: 'R1-2',
        fixInduced: false,
      });
    }
    // With the boundary the block is code on EVERY projection: the
    // attribution-off strip keeps the indentation instead of posting the
    // block's first line as prose.
    // （境界があれば、そのブロックはどの投影でもコードである: 帰属表示オフ用の除去処理は、ブロックの 1 行目を
    // 文章として投稿せず、インデントを保つ）
    expect(stripSeverityPrefix('**[Critical]**:\n\n    R1-2: the guard')).toBe(
      '    R1-2: the guard',
    );
    expect(
      stripSeverityPrefix('**[Critical]**:\n<!-- c -->\n    R1-2: the guard'),
    ).toBe('    R1-2: the guard');
    expect(
      stripSeverityPrefix('**[Critical]** <!-- : -->:\n\n    R1-2: the guard'),
    ).toBe('    R1-2: the guard');
    expect(
      stripSeverityPrefix('**[Critical]**\n:\n\n    R1-2: the guard'),
    ).toBe('    R1-2: the guard');
    expect(
      carriedFindingOf(
        stripForUnattributedPost('**[Critical]**:\n\n    R1-2: the guard'),
      ),
    ).toBeNull();
    // A marker inside the kept code block is content, not a second marker.
    // （残したコードブロック内のマーカーは内容であって、2 つ目のマーカーではない）
    expect(
      stripSeverityPrefix('**[Critical]**:\n\n    **[Suggestion]** x'),
    ).toBe('    **[Suggestion]** x');
    expect(stripSeverityPrefix('**[Critical]**:\n    R1-2: the guard')).toBe(
      'R1-2: the guard',
    );
  });

  it('a marker inside an indented code block is code on every projection — strip, readback and stamp agree (#9940 review, audit 4)', () => {
    // An earlier comment quoted as an indented code block under the marker.
    // （以前のコメントを、マーカーの下にインデントコードとして引用した場合）
    // 【補足】除去（stripSeverityPrefix）・読み戻し（carriedFindingOf）・書き込み（stampCarriedId）の 3 つが
    // いずれもコード内のマーカーを無視することを確認する。1 つでも食い違うと ID の照合がずれる。
    const quoted =
      '**[Critical]**\n\n    **[Critical]** R1-2: the guard drops a valid case\n\nprose';
    expect(stripSeverityPrefix(quoted)).toBe(
      '    **[Critical]** R1-2: the guard drops a valid case\n\nprose',
    );
    expect(carriedFindingOf(quoted)).toBeNull();
    expect(carriedFindingOf(stripForUnattributedPost(quoted))).toBeNull();
    expect(stampCarriedId(quoted, 'R3-7')).toBe(
      '**[Critical]** R3-7: \n\n    **[Critical]** R1-2: the guard drops a valid case\n\nprose',
    );
    // Behind the colon, and through the attribution-off fixpoint.
    // （コロンの後ろにある場合と、帰属表示オフ用の変換（不動点まで繰り返す処理）を通した場合）
    const colon =
      '**[Critical]**:\n\n    **[Critical]** R1-2: quoted old claim';
    expect(stripForUnattributedPost(colon)).toBe(
      '    **[Critical]** R1-2: quoted old claim',
    );
    expect(carriedFindingOf(stripForUnattributedPost(colon))).toBeNull();
    // A body that opens on the code line carries no marker to strip or stamp.
    // （コード行で始まる本文には、除去や書き込みの対象となるマーカーがない）
    const code = '    **[Critical]** R1-2: quoted old claim';
    expect(stripSeverityPrefix(code)).toBe(code);
    expect(carriedFindingOf(code)).toBeNull();
    expect(stampCarriedId(code, 'R3-7')).toBe(code);
  });

  // 【補足】severityOf()（inline-counts.ts）は除去・読み戻し・書き込みのすべてが参照する「重大度マーカーがあるか」の
  // 判定。4 桁以上のインデント（空白 4 つまたはタブ）の行はコードなのでマーカーなし（null）と判定すること。
  // 空白 3 つや NBSP（ノーブレークスペース）はインデントにならないのでマーカーとして読む。
  it('severityOf reads no marker off an indented code line — the one predicate every strip, readback and stamp consult (#9940 review, audit 5)', () => {
    for (const body of [
      '    **[Critical]** the guard',
      '\t**[Critical]** the guard',
      '  \t**[Critical]** the guard',
      '\n    **[Critical]** the guard',
      '\r\n    **[Critical]** the guard',
    ]) {
      expect(severityOf({ body })).toBeNull();
      expect(stripSeverityPrefix(body)).toBe(body);
      expect(stampCarriedId(body, 'R3-7')).toBe(body);
    }
    // Three spaces, or NBSPs, indent nothing.
    // （空白 3 つや NBSP はインデントにならない）
    expect(severityOf({ body: '   **[Critical]** x' })).toBe('critical');
    expect(
      severityOf({ body: '\u00a0\u00a0\u00a0\u00a0**[Critical]** x' }),
    ).toBe('critical');
  });

  // 【補足】コロンなしでも「改行 1 つ + 4 桁インデント」は段落の怠惰な継続行であり、どの投影でも 1 行目に畳み込むこと。
  it('a break and four columns with NO colon is a lazy continuation too — folded on every projection (#9940 review, audit 5)', () => {
    const draft =
      '**[Critical]**\n    the guard drops a valid case\n\nWhen `x` is null the branch is skipped.';
    expect(stripSeverityPrefix(draft)).toBe(
      'the guard drops a valid case\n\nWhen `x` is null the branch is skipped.',
    );
    expect(carriedFindingOf('**[Critical]**\n    R1-2: the guard')).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
    expect(
      carriedFindingOf(
        stripForUnattributedPost('**[Critical]**\n    R1-2: the guard'),
      ),
    ).toEqual({ id: 'R1-2', fixInduced: false });
    expect(stampCarriedId(draft, 'R3-7')).toBe(
      '**[Critical]** R3-7: the guard drops a valid case\n\nWhen `x` is null the branch is skipped.',
    );
    // Behind a boundary the block is code and stays one.
    // （境界の後ろなら、そのブロックはコードでありコードのまま残る）
    expect(stampCarriedId('**[Critical]**\n\n    the guard', 'R3-7')).toBe(
      '**[Critical]** R3-7: \n\n    the guard',
    );
    expect(stripSeverityPrefix('**[Critical]**\n\n    the guard')).toBe(
      '    the guard',
    );
  });

  // 【補足】境界（空行）の後ろの、コロンで始まるインデントコードは「区切りのコロン」ではなくコードとして扱うこと。
  it('a colon-led indented code block behind a boundary is code, not the separator colon (#9940 review, audit 5)', () => {
    for (const [draft, stamped] of [
      [
        '**[Critical]**\n\n    : colon-led\n\nprose',
        '**[Critical]** R3-7: \n\n    : colon-led\n\nprose',
      ],
      [
        '**[Critical]**\n\n\t：full-width\n\nprose',
        '**[Critical]** R3-7: \n\n\t：full-width\n\nprose',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R3-7')).toBe(stamped);
      expect(carriedFindingOf(draft)).toBeNull();
    }
    expect(
      stripSeverityPrefix('**[Critical]**\n\n    : colon-led\n\nprose'),
    ).toBe('    : colon-led\n\nprose');
  });

  // 【補足】マーカー行自体が `<!-- c -->` で始まる（HTML ブロックになる）場合、次の行の内容を ID 行に畳み込まず
  // 自分の行に残すこと。HTML ブロック内の後続テキストは Markdown として解釈されなくなるため。
  it('a marker line that is itself an HTML block keeps the content on its own line (#9940 review, audit 5)', () => {
    for (const [draft, stamped] of [
      [
        '<!-- c -->**[Critical]**:\nthe **claim** drops `x`',
        '<!-- c -->**[Critical]** R3-7: \nthe **claim** drops `x`',
      ],
      [
        '<!-- c -->**[Critical]**\nthe claim',
        '<!-- c -->**[Critical]** R3-7: \nthe claim',
      ],
      // Four columns in, the comment line is code — not an HTML block.
      // （4 桁インデントされたコメント行はコードであって HTML ブロックではない）
      ['**[Critical]**:\nthe claim', '**[Critical]** R3-7: the claim'],
    ]) {
      expect(stampCarriedId(draft, 'R3-7')).toBe(stamped);
      expect(carriedFindingOf(stamped)).toEqual({
        id: 'R3-7',
        fixInduced: false,
      });
    }
  });

  // 【補足】内容の行が `<!-- c -->` で始まると CommonMark の type-2 HTML ブロック（コメント）になるので、
  // ID 行に畳み込まず自分の行に残すこと。
  it('a comment-led content line is a type-2 HTML block — it keeps its line (#9940 review, audit 6)', () => {
    for (const [draft, stamped] of [
      [
        '**[Critical]**\n<!-- c -->claim',
        '**[Critical]** R9-9: \n<!-- c -->claim',
      ],
      [
        '**[Critical]**:\n <!-- c -->**bold** claim',
        '**[Critical]** R9-9: \n <!-- c -->**bold** claim',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R9-9')).toBe(stamped);
      expect(carriedFindingOf(stamped)).toEqual({
        id: 'R9-9',
        fixInduced: false,
      });
      expect(carriedFindingOf(stripForUnattributedPost(stamped))).toEqual({
        id: 'R9-9',
        fixInduced: false,
      });
    }
  });

  // 【補足】HTML ブロックになるマーカー行の直下に 4 桁インデント行がある場合、帰属表示のオン・オフ両方で
  // 正しく描画される書き込み方が存在しないので、ID を書かない（ID なしへの退化）。
  it('a four-column line under an HTML-block marker line takes the id-less degradation — no shape serves both projections (#9940 review, audit 6)', () => {
    for (const draft of [
      '<!-- c -->**[Critical]**\n    _— x via Qwen Code /review_ claim',
      '<!-- c -->**[Critical]**\n\t**[Suggestion]** other\nclaim',
    ]) {
      expect(stampCarriedId(draft, 'R9-9')).toBe(draft);
    }
    // With a boundary the block is code on both projections — stamped.
    // （境界があれば、そのブロックはどちらの投影でもコードなので、ID を書き込む）
    expect(stampCarriedId('<!-- c -->**[Critical]**\n\n    code', 'R9-9')).toBe(
      '<!-- c -->**[Critical]** R9-9: \n\n    code',
    );
  });

  // 【補足】境界の後ろの 4 桁インデントのコメント行は「見えるコード」なので、帰属表示オフ用の除去で消さないこと。
  // インデントが 3 桁以下なら HTML コメント（境界）として扱われ、除去される。
  it('a four-column comment line behind a boundary is visible code — the attribution-off strip keeps it (#9940 review, audit 6)', () => {
    expect(stripSeverityPrefix('**[Critical]**\n\n    <!-- c -->\nclaim')).toBe(
      '    <!-- c -->\nclaim',
    );
    expect(stripSeverityPrefix('**[Critical]**:\n\n    <!-- c -->')).toBe(
      '    <!-- c -->',
    );
    expect(
      carriedFindingOf('**[Critical]**\n\n    <!-- c -->\nR1-2: x'),
    ).toBeNull();
    expect(
      stampCarriedId('**[Critical]**\n\n    <!-- c -->\nclaim', 'R9-9'),
    ).toBe('**[Critical]** R9-9: \n\n    <!-- c -->\nclaim');
    // A comment line up to three columns in is a boundary, not code.
    // （インデントが 3 桁までのコメント行は境界であってコードではない）
    expect(stripSeverityPrefix('**[Critical]**\n\n   <!-- c -->\nclaim')).toBe(
      'claim',
    );
  });

  it('a one-column table needs a `|` in the delimiter row only — the header keeps its line (#9940 review, audit 5)', () => {
    // cmark-gfm makes the paragraph's last line the header of the table
    // the delimiter row opens (no `|` needed in the header row) — the
    // oracle reads it the cmark way, so the header keeps its line (round
    // 28, audit 7).
    //
    // 日本語
    // cmark-gfm（GitHub の Markdown 実装）は、区切り行が開始する表の見出しとして段落の最終行を採用する（見出し行に
    // `|` は不要）— 判定器（oracle）も cmark と同じように読むので、見出しは自分の行に残る（round 28, audit 7）。
    expect(stampCarriedId('**[Critical]**:\nthe claim\n|---|', 'R3-7')).toBe(
      '**[Critical]** R3-7: \nthe claim\n|---|',
    );
    expect(stampCarriedId('**[Critical]**\nclaim\n|---|', 'R1-2')).toBe(
      '**[Critical]** R1-2: \nclaim\n|---|',
    );
    // An indented header row is a table on GitHub too — the re-attached
    // shape keeps it, no id is lost.
    // （インデントされた見出し行も GitHub では表になる — 付け直した形がそれを保つので、ID は失われない）
    expect(
      stampCarriedId('**[Critical]**\n    | a | b |\n|---|---|', 'R1-2'),
    ).toBe('**[Critical]** R1-2: \n    | a | b |\n|---|---|');
    // A comment-led header line is an HTML block on GitHub, not a table
    // row: the stamped attribution-off line would become one — refused.
    // （コメントで始まる見出し行は GitHub では表の行ではなく HTML ブロックになる: ID を書き込んだ帰属表示オフの
    // 行は表の行になってしまうので、拒否する）
    expect(
      stampCarriedId('**[Critical]** <!-- s --> a | b\n--|--', 'R1-2'),
    ).toBe('**[Critical]** <!-- s --> a | b\n--|--');
    expect(stampCarriedId('**[Critical]**:\na | b\n---|---', 'R3-7')).toBe(
      '**[Critical]** R3-7: \na | b\n---|---',
    );
    // `---` under the paragraph is a setext underline of the WHOLE
    // paragraph on both sides of the stamp — a heading either way.
    // （段落の下の `---` は、書き込みの前後どちらでも段落「全体」の setext 下線 — どちらにしても見出しになる）
    expect(stampCarriedId('**[Critical]**:\nthe claim\n---', 'R3-7')).toBe(
      '**[Critical]** R3-7: the claim\n---',
    );
  });

  // 【補足】内容行の先頭にあるゼロ幅スペースや NBSP は、直後の `#` や `>` を見出し・引用にさせない「盾」の役割を
  // しているので、除去処理で消さないこと。消すと描画が変わってしまう。
  it('a format character or NBSP leading the content line stays — it shields the construct it precedes (#9940 review, audit 5)', () => {
    expect(stripSeverityPrefix('**[Critical]**:\n\n\u200b# heading')).toBe(
      '\u200b# heading',
    );
    expect(stripSeverityPrefix('**[Critical]**\n\u00a0> quote')).toBe(
      '\u00a0> quote',
    );
    expect(stampCarriedId('**[Critical]**:\n\n\u200b# heading', 'R3-7')).toBe(
      '**[Critical]** R3-7: \n\n\u200b# heading',
    );
    // Spaces and tabs on that line are separator grammar still.
    // （その行の空白とタブは、引き続き区切りの文法の一部として除去される）
    expect(stripSeverityPrefix('**[Critical]**:\n  the claim')).toBe(
      'the claim',
    );
  });

  // 【補足】ID と `(fix-induced)` の間に（改行を含む）偽の署名フッターがあり、帰属表示オフの変換後にだけ印が
  // 見えるような本文でも、両方の経路で fixInduced=true と読むこと。
  it('a `(fix-induced)` marking only the attribution-off exit reveals on a model-carried id reads on both legs (#9940 review, audit 5)', () => {
    const body =
      '**[Critical]** R1-2: _— foo\nbar via Qwen Code /review_ (fix-induced) the claim';
    expect(carriedFindingOf(body)).toEqual({ id: 'R1-2', fixInduced: true });
    expect(carriedFindingOf(stripForUnattributedPost(body))).toEqual({
      id: 'R1-2',
      fixInduced: true,
    });
    expect(carriedFindingOf('**[Critical]** R1-2: the claim')).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
  });

  // 【補足】空行とインデント行の間に段落の行（ゼロ幅スペースだけの行）があると、境界はそこで終わり、
  // インデント行は段落の続きになるので、持ち越し ID として読むこと。
  it('a paragraph line between the blank line and the indent ends the boundary — the carry is read (#9940 review, round 28)', () => {
    expect(
      carriedFindingOf('**[Critical]**\n\n\u200b\n    R1-2: the guard'),
    ).toEqual({ id: 'R1-2', fixInduced: false });
    expect(
      carriedFindingOf(
        '<!-- qwen-review id=R1-2 -->**[Critical]**\n    : R3-4: the guard',
      ),
    ).toBeNull();
    expect(stampCarriedId('<!-- c -->**[Critical]**\n    : x', 'R9-9')).toBe(
      '<!-- c -->**[Critical]**\n    : x',
    );
  });

  // 【補足】ID 書き込みでも「コロン + 改行 1 つ + 4 桁インデント」は怠惰な継続行として、マーカー行に畳み込むこと。
  it('a colon, one break and four columns is a lazy continuation for the stamp too — stamped on the marker line (#9940 review, audit 4)', () => {
    for (const [draft, stamped] of [
      ['**[Critical]**:\n    the claim', '**[Critical]** R3-7: the claim'],
      ['**[Critical]**: \n\tthe claim', '**[Critical]** R3-7: the claim'],
      ['**[Critical]**:\r    the claim', '**[Critical]** R3-7: the claim'],
      // A comment line four columns in is code, not a boundary.
      // （4 桁インデントのコメント行はコードであって境界ではない）
      [
        '**[Critical]**:\n    <!-- c -->\n    the claim',
        '**[Critical]** R3-7: the claim',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R3-7')).toBe(stamped);
    }
    // With the boundary the block is code and keeps its lines.
    // （境界があれば、そのブロックはコードであり行を保つ）
    expect(stampCarriedId('**[Critical]**:\n\n    the claim', 'R3-7')).toBe(
      '**[Critical]** R3-7: \n\n    the claim',
    );
  });

  // 【補足】stripSeverityPrefix(): マーカーと不可視の残骸しかない本文は、除去し尽くすと空文字になる（という約束）を守ること。
  // マーカーを含まない不可視文字だけの本文は「マーカーしかない」わけではないのでそのまま返す。
  // また、マーカーが 2 万回連続していても線形時間で処理できること（性能）。
  it('stripSeverityPrefix — empty-at-fixpoint keeps its contract and stays linear on stacked markers (#9940 review, audit 3)', () => {
    expect(stripSeverityPrefix('**[Critical]** **[Suggestion]** ')).toBe('');
    expect(stripSeverityPrefix('**[Critical]** <!-- c --> ​')).toBe('');
    // A marker-less invisible body is not "nothing but markers".
    // （マーカーのない不可視の本文は「マーカーしかない」本文ではない）
    expect(stripSeverityPrefix('​')).toBe('​');
    const t0 = performance.now();
    expect(stripSeverityPrefix(`${'**[Critical]** '.repeat(20000)}foo`)).toBe(
      'foo',
    );
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  // 【補足】GFM の表は先頭の `|` が無くても成立する（`a | b` + `---|---`）。コロンの下にある表の見出し行は
  // 畳み込まず自分の行に残すこと。
  it('a pipe-less table header under the colon keeps its line — GFM needs no leading `|` (#9940 review, audit 3)', () => {
    expect(stampCarriedId('**[Critical]**:\na | b\n---|---', 'R7-9')).toBe(
      '**[Critical]** R7-9: \na | b\n---|---',
    );
    expect(stampCarriedId('**[Critical]**:\na|b\n-|-', 'R7-9')).toBe(
      '**[Critical]** R7-9: \na|b\n-|-',
    );
    // On the marker's own line a pipe-less header takes the id into its
    // first cell and stays a table (a `|`-led one would not — skipped).
    // （マーカーと同じ行にある先頭パイプなしの見出しは、ID を最初のセルに取り込んで表のまま残る
    // （`|` で始まる見出しはそうならないのでスキップ））
    expect(stampCarriedId('**[Critical]** a | b\n---|---', 'R7-9')).toBe(
      '**[Critical]** R7-9: a | b\n---|---',
    );
    expect(stampCarriedId('**[Critical]** | a | b |\n|---|---|', 'R7-9')).toBe(
      '**[Critical]** | a | b |\n|---|---|',
    );
    // A `|` line over a non-delimiter is prose — folded onto the line.
    // （下が区切り行でない `|` 入りの行は文章 — マーカー行に畳み込む）
    expect(
      stampCarriedId('**[Critical]**:\na | b\nnot a delimiter', 'R7-9'),
    ).toBe('**[Critical]** R7-9: a | b\nnot a delimiter');
  });

  // 【補足】途中で改行された（soft-wrap）偽の署名フッターの後ろにある `(fix-induced)` は、マーカーなし経路では
  // 印として読まれてしまう。新規指摘に誤った印を付けて投稿するくらいなら、ID を書かない（退化する）ことを選ぶ。
  // 後半は、そのような語が大量にあっても 1 回の走査で除去されること（性能）の確認。
  it('a `(fix-induced)` token behind a soft-wrapped footer span is a marking on the bare leg — the stamp degrades rather than post it (#9940 review, audit 3)', () => {
    const draft =
      '**[Critical]** _— x via Qwen\nCode /review_ (fix-induced) foo';
    expect(stampCarriedId(draft, 'R7-9')).toBe(draft);
    // Many tokens strip in one pass — the loop is not a pass per token.
    // （多数の語も 1 回の走査で除去する — 語ごとに 1 回走査するループではない）
    const many = `**[Critical]** _— x via Qwen Code /review_ ${'(fix-induced) '.repeat(4000)}foo`;
    const t0 = performance.now();
    const out = stampCarriedId(many, 'R7-9');
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(carriedFindingOf(out)?.fixInduced).not.toBe(true);
    expect(
      carriedFindingOf(stripForUnattributedPost(out))?.fixInduced,
    ).not.toBe(true);
  });

  // 【補足】ここからは HTML タグの種類による判定。CommonMark の HTML ブロックには種類があり、
  // type-6（div・details・pre などブロックレベルのタグ）は段落を中断できるが、
  // type-7（それ以外の任意のタグが単独で 1 行にあるもの）は段落を中断できない。
  // 中断できないものの上に ID 行の段落を作ると、そのタグが段落に吸収されて描画が変わるので ID を書かない。
  // このテスト: `<div-x>` のように名前がブロックレベルのタグで「始まるだけ」のものや、属性値の引用符内に `<` `>` を
  // 含むものは type-7 の単独タグとしてスキップすること。本物の `<div>` は ID を書く。
  it('a type-7 tag whose name only starts with a block-level one, or whose attribute quotes `<`, is a lone tag — skipped (#9940 review, audit 3)', () => {
    for (const draft of [
      '**[Critical]**\n<div-x>',
      '**[Critical]**\n<a title="x<y">',
      "**[Critical]**\n<a title='x>y'>",
    ]) {
      expect(stampCarriedId(draft, 'R7-9')).toBe(draft);
    }
    expect(stampCarriedId('**[Critical]**\n<div>', 'R7-9')).toBe(
      '**[Critical]** R7-9: \n<div>',
    );
  });

  // 【補足】リンク参照定義（`[ref]: /url`）の変形 — 宛先が次の行にある、ラベル内で `]` をエスケープしている — も
  // 定義として認識してスキップすること。
  it('a link reference definition whose destination sits on the next line, or whose label escapes `]`, is skipped (#9940 review, audit 3)', () => {
    for (const draft of [
      '**[Critical]**\n[ref]:\n/url',
      '**[Critical]**\n[a\\]b]: /url',
      '**[Critical]** [ref]:\n/url',
    ]) {
      expect(stampCarriedId(draft, 'R7-9')).toBe(draft);
    }
  });

  // 【補足】インデントは文字数ではなく「桁（column）」で数えること。タブは次の 4 の倍数の桁まで進むので、
  // `  \t`（空白 2 + タブ）は 4 桁 = コードになる。文字数で数えると 3 文字でコードでないと誤判定する。
  it('counts indentation in columns — a tab-mixed indent is code on both legs and for the stamp (#9940 review, audit 2)', () => {
    expect(
      carriedFindingOf('**[Critical]**\n\n  \tR1-2: the guard'),
    ).toBeNull();
    expect(carriedFindingOf('**[Critical]**\n\n \tR1-2: the guard')).toBeNull();
    expect(
      carriedFindingOf('  \tR1-2: the guard\n\n<!-- qwen-review critical -->'),
    ).toBeNull();
    // Under one break the indented line is a lazy continuation — folded
    // onto the marker line (audit 5).
    // （改行 1 つの下のインデント行は怠惰な継続行 — マーカー行に畳み込まれる（audit 5））
    expect(stampCarriedId('**[Critical]**\n  \tcode', 'R1-5')).toBe(
      '**[Critical]** R1-5: code',
    );
    // Three spaces are not code — stamped, and still a carry when it leads
    // with an id.
    // （空白 3 つはコードではない — ID を書き込み、ID で始まっていれば持ち越しとして読む）
    expect(stampCarriedId('**[Critical]**\n   the claim', 'R1-5')).toBe(
      '**[Critical]** R1-5: the claim',
    );
    expect(carriedFindingOf('**[Critical]**\n\n   R1-2: the guard')).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
  });

  // 【補足】マーカー直下のブロックレベルタグ（type-6: details・div・pre・summary など）は ID 段落を中断できるので
  // ID を書く。type-7 の単独タグ（span・カスタム要素など）は中断できないのでスキップ。
  it('a block-level tag directly under the marker CAN interrupt the id paragraph — stamped; a type-7 lone tag cannot — skipped (#9940 review, audit 2)', () => {
    for (const [draft, stamped] of [
      [
        '**[Critical]**\n<details>\nfoo\n\nthe claim',
        '**[Critical]** R5-5: \n<details>\nfoo\n\nthe claim',
      ],
      [
        '**[Critical]**\n<div>\nfoo\n</div>',
        '**[Critical]** R5-5: \n<div>\nfoo\n</div>',
      ],
      ['**[Critical]**\n</div>', '**[Critical]** R5-5: \n</div>'],
      [
        '**[Critical]**\n<pre>\nx\n</pre>',
        '**[Critical]** R5-5: \n<pre>\nx\n</pre>',
      ],
      [
        '**[Critical]**\n<summary>x</summary>',
        '**[Critical]** R5-5: \n<summary>x</summary>',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R5-5')).toBe(stamped);
    }
    for (const draft of [
      '**[Critical]**\n<span>\nfoo\n\nthe claim',
      '**[Critical]**\n<custom-el class="x">\nfoo',
      '**[Critical]**\n</span>',
    ]) {
      expect(stampCarriedId(draft, 'R5-5')).toBe(draft);
    }
  });

  it('the lone-tag and table-delimiter tests stay linear on long whitespace runs (#9940 review, audit 2)', () => {
    // The quadratic forms took seconds on these inputs; the bound is loose
    // enough for a loaded CI runner (a 150 ms bound tripped at 534 ms under
    // load 50) and the best of two runs discounts JIT warm-up.
    //
    // 日本語
    // 以前の二乗オーダーの実装は、これらの入力に数秒かかっていた。上限値は負荷の高い CI ランナーでも通るよう
    // 緩めにしてあり（150 ms の上限は load 50 の下で 534 ms かかって失敗した）、2 回実行した最良値を使うことで
    // JIT（実行時コンパイル）のウォームアップ分を差し引いている。
    // 【補足】目的は「線形時間で終わること」の確認で、正確な速度の測定ではない。
    const bestOfTwo = (body: string): number => {
      let best = Infinity;
      for (let i = 0; i < 2; i++) {
        const t0 = performance.now();
        stampCarriedId(body, 'R1-5');
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    expect(bestOfTwo(`**[Critical]**\n<a${' '.repeat(60000)}x`)).toBeLessThan(
      2000,
    );
    expect(
      bestOfTwo(`**[Critical]** | a |\n|---${' '.repeat(60000)}x`),
    ).toBeLessThan(2000);
    expect(
      bestOfTwo(`**[Critical]**${'<!---->\n'.repeat(8000)}the claim`),
    ).toBeLessThan(2000);
  });

  // 【補足】区切りのコメント内に引用されたマーカー文字列は、コメントの中身であって「最後のマーカー」ではないこと。
  it('a marker string quoted inside a separator comment is comment content, not the last marker (#9940 review, audit 2)', () => {
    expect(
      stampCarriedId(
        '**[Critical]**: <!-- **[Suggestion]**\n--> the claim',
        'R1-5',
      ),
    ).toBe('**[Critical]** R1-5: the claim');
    expect(
      stampCarriedId(
        '**[Critical]** <!-- **[Critical]**\n-->: the claim',
        'R1-5',
      ),
    ).toBe('**[Critical]** R1-5: the claim');
  });

  // 【補足】偽の署名フッターの後ろにある `(fix-induced)` も、新規指摘への書き込み時には取り除くこと。
  // 何が印として読まれるかの最終判断は読み戻し（carriedFindingOf）に一本化している。
  it('strips a marking the slot read did not reach behind a forged footer span — the readback stays the arbiter (#9940 review, audit 2)', () => {
    const out = stampCarriedId(
      '**[Critical]** _— x via Qwen Code /review_ (fix-induced) the claim',
      'R1-5',
    );
    expect(out).not.toContain('(fix-induced)');
    expect(carriedFindingOf(out)).toEqual({ id: 'R1-5', fixInduced: false });
  });

  // 【補足】マーカーとコードの間にある 4 桁インデントのコメント行はコード（境界ではない）なので、
  // 怠惰な継続行として畳み込まれる。3 桁インデントのコメント行は境界になり、下のコードブロックが保たれる。
  // 【注意: 実装との差異】テスト名は「skipped」だが、期待値はどちらも ID を書き込んだ結果になっている
  // （1 つ目は畳み込み、2 つ目は改行を保って書き込み）。名前は以前の挙動の名残と思われる【推測】。
  it('an indented comment line between the marker and a code block is code, not a block boundary — skipped (#9940 review, audit 2)', () => {
    expect(
      stampCarriedId('**[Critical]**\n    <!-- c -->\n    code', 'R1-5'),
    ).toBe('**[Critical]** R1-5: code');
    expect(
      stampCarriedId('**[Critical]**\n   <!-- c -->\n    code', 'R1-5'),
    ).toBe('**[Critical]** R1-5: \n   <!-- c -->\n    code');
  });

  // 【補足】`[probe]: 文章` のように後ろが URL でなく文章なら、リンク参照定義ではないので ID を書く。
  // 本物の定義（URL や <URL> "タイトル"）はスキップ。LLM がファイル名やタグを角括弧で書くことが多いため重要。
  it('a `[label]:` followed by prose is not a link reference definition — stamped; a real definition is skipped (#9940 review, audit 2)', () => {
    for (const [draft, stamped] of [
      [
        '**[Critical]** [probe]: the guard drops a valid case',
        '**[Critical]** R5-7: [probe]: the guard drops a valid case',
      ],
      [
        '**[Critical]** [src/foo.ts]: null deref on the empty branch',
        '**[Critical]** R5-7: [src/foo.ts]: null deref on the empty branch',
      ],
      [
        '**[Critical]**\n[probe]: the guard drops a valid case',
        '**[Critical]** R5-7: [probe]: the guard drops a valid case',
      ],
    ]) {
      expect(stampCarriedId(draft, 'R5-7')).toBe(stamped);
    }
    for (const draft of [
      '**[Critical]** [spec]: https://spec.commonmark.org\nsee [spec]',
      '**[Critical]** [spec]: <https://spec.commonmark.org> "CommonMark"\nsee [spec]',
      '**[Critical]**\n[spec]: https://spec.commonmark.org\nsee [spec]',
    ]) {
      expect(stampCarriedId(draft, 'R5-7')).toBe(draft);
    }
  });

  // 【補足】GFM の表は見出し行と区切り行のセル数が一致しないと成立しない。不一致ならただのテキストなので ID を書く。
  it('a header row over a delimiter row with a different cell count is text — stamped (#9940 review, audit 2)', () => {
    expect(stampCarriedId('**[Critical]** | a | b |\n|---|\nx', 'R5-7')).toBe(
      '**[Critical]** R5-7: | a | b |\n|---|\nx',
    );
    expect(
      stampCarriedId('**[Critical]** | a | b |\n|---|---|\nx', 'R5-7'),
    ).toBe('**[Critical]** | a | b |\n|---|---|\nx');
  });

  // 【補足】区切りコロンの後の改行を付け直すのは、その後にブロック構文か空行がある場合だけ。
  // 改行 1 つの下の普通の文章は正規形（`MARKER ID: 主張`）の 1 行にまとめる。
  it('re-attaches only the breaks after the colon, and only for a block or a blank line — prose under one break stays canonical (#9940 review, audit 2)', () => {
    for (const [draft, stamped] of [
      // A break BEFORE the colon is separator grammar — normalized.
      // （コロンより「前」の改行は区切りの文法 — 正規化する）
      ['**[Critical]**\n: the claim', '**[Critical]** R1-5: the claim'],
      // Prose under a single break — normalized, the claim keeps its tags.
      // （改行 1 つの下の文章 — 正規化し、主張のタグはそのまま残す）
      [
        '**[Critical]**:\n[probe] [fails-closed] the claim',
        '**[Critical]** R1-5: [probe] [fails-closed] the claim',
      ],
      // A construct under a single break keeps its line.
      // （改行 1 つの下の構文は自分の行を保つ）
      ['**[Critical]**:\n> quote', '**[Critical]** R1-5: \n> quote'],
      ['**[Critical]**:\n# Heading', '**[Critical]** R1-5: \n# Heading'],
      ['**[Critical]**:\n<details>\nx', '**[Critical]** R1-5: \n<details>\nx'],
      // A blank line always keeps its structure.
      // （空行は常にその構造を保つ）
      ['**[Critical]**:\n\nthe claim', '**[Critical]** R1-5: \n\nthe claim'],
    ]) {
      expect(stampCarriedId(draft, 'R1-5')).toBe(stamped);
    }
    // A cannot-interrupt construct under a single break after the colon
    // is re-attached and then, correctly, skipped.
    // （コロン後の改行 1 つの下にある「中断できない」構文は、付け直された上で、正しくスキップされる）
    expect(stampCarriedId('**[Critical]**:\n---\nthe claim', 'R1-5')).toBe(
      '**[Critical]**:\n---\nthe claim',
    );
  });

  // 【補足】round 27 のレビューで報告された 5 種類の下書きがすべてスキップされることの回帰テスト。
  it('leaves the five round-27 drafts un-stamped — link reference definition, type-6 opener with trailing text, type-7 block under the marker, tab-stop code, setext underline (#9940 review, round 27)', () => {
    for (const draft of [
      '**[Critical]** [foo]: /url\nthe claim',
      '**[Critical]** <div class="x">foo',
      '**[Critical]**\n<span class="note">\nthe claim\n</span>',
      '**[Critical]**\n---\ncontent',
      '**[Critical]**\n===\ncontent',
      // The type-1 and type-6 start conditions end at the tag name.
      // （type-1 と type-6 の開始条件はタグ名で終わる — 後ろにテキストが続いても HTML ブロックが開始する）
      '**[Critical]** <pre>foo',
      '**[Critical]** <DIV>foo',
      '**[Critical]** <div/>foo',
      '**[Critical]** </div>foo',
      '**[Critical]** <textarea\nfoo',
    ]) {
      expect(stampCarriedId(draft, 'R5-3')).toBe(draft);
    }
    // Tab-stop indentation under ONE break is a lazy continuation of the
    // marker's paragraph (indented code cannot interrupt a paragraph) —
    // folded onto the line, the same paragraph (audit 5).
    // （改行 1 つの下のタブストップによるインデントは、マーカーの段落の怠惰な継続行である（インデントコードは
    // 段落を中断できない）— 同じ段落としてその行に畳み込む（audit 5））
    expect(
      stampCarriedId('**[Critical]**\n \tconst x = leaked();', 'R5-3'),
    ).toBe('**[Critical]** R5-3: const x = leaked();');
    // A name that is not a block-level tag, or a type-7 tag with trailing
    // text, opens no HTML block — stamped.
    // （ブロックレベルのタグ名でないもの、または後ろにテキストが続く type-7 のタグは HTML ブロックを開かない — ID を書く）
    expect(stampCarriedId('**[Critical]** <divx>foo', 'R5-3')).toBe(
      '**[Critical]** R5-3: <divx>foo',
    );
    expect(stampCarriedId('**[Critical]** <span>foo', 'R5-3')).toBe(
      '**[Critical]** R5-3: <span>foo',
    );
  });

  // 【補足】性能改善のために線形時間の実装へ書き換えた HTML ブロック開始判定が、元の（重なりのある正規表現の）
  // 実装と同じ行を受け入れ・拒否することを確認する（リファクタリングで判定結果が変わっていないことの確認）。
  it('the linear HTML-block opener test accepts and refuses the same lines as the overlapping form did (#9940 review, audit 2)', () => {
    for (const draft of [
      '**[Critical]** <a>  \nfoo',
      '**[Critical]** <a href="x">\nfoo',
      '**[Critical]** </div>\nfoo',
      // A `>` inside a quoted attribute still completes the tag (round 28).
      // （引用符で囲まれた属性内の `>` があっても、タグは完結する（round 28））
      '**[Critical]** <a title="x>y">\nmore',
    ]) {
      expect(stampCarriedId(draft, 'R5-8')).toBe(draft);
    }
    // An incomplete tag (`<a` and no `>`) opens no HTML block of any type —
    // a paragraph on both projections, so the stamp proceeds (round 28).
    // （不完全なタグ（`<a` で `>` がない）はどの種類の HTML ブロックも開かない — どちらの投影でも段落なので、
    // ID を書き込む（round 28））
    expect(stampCarriedId('**[Critical]** <a  \nfoo', 'R5-8')).toBe(
      '**[Critical]** R5-8: <a  \nfoo',
    );
    expect(stampCarriedId('**[Critical]** <a>x', 'R5-8')).toBe(
      '**[Critical]** R5-8: <a>x',
    );
  });

  it('leaves a quoted fence-opening body un-stamped — the stamp must not break the quote (#9940 review)', () => {
    // pr-context quotes every earlier comment containing code as
    // `> ``` …`; the skip classifies the marker's projected first line
    // through the blockquote prefix the pipeline's line model reads past,
    // or the insertion lands before the `>`, CommonMark parses neither
    // blockquote nor fence, and the finding posts as a garbled inline
    // code span instead of the quoted block the pre-stamp gate validated
    // (#9940 review, round 12).
    //
    // 日本語
    // pr-context は、コードを含む以前のコメントをすべて `> ``` …` の形で引用する。スキップ判定は、マーカーの投影後の
    // 1 行目を、パイプラインの行モデルが読み飛ばす引用プレフィックス（`> `）越しに分類する。そうしないと挿入位置が `>` の
    // 前になり、CommonMark は引用もフェンスも解析しなくなり、指摘は書き込み前のゲートが検証した引用ブロックではなく、
    // 崩れたインラインコードとして投稿されてしまう（#9940 review, round 12）。
    for (const draft of [
      '**[Critical]** > ```js\n> leaked()\n> ```\nthe claim',
      '**[Suggestion]** > ```diff\n> -old\n> +new\n> ```\n\nthe pin moved',
      '**[Critical]** > > ```js\n> > leaked()\n> > ```\nthe claim',
      // Render-nothing residue AFTER the quote prefix is invisible on
      // the quoted line, so the fence (or block opener) still opens it —
      // the ^-anchored opener tests read the raw comment bytes and
      // missed exactly this shape (#9940 review, round 17).
      // （引用プレフィックスの「後」にある表示されない残骸は引用行では見えないので、フェンス（やブロック開始）は
      // やはり開始する — ^ で先頭固定した開始判定は生のコメント文字列を読んでいたため、まさにこの形を見逃した
      // （#9940 review, round 17））
      '**[Critical]** > <!-- x -->```js\n> leaked()\n> ```\nthe claim',
      '**[Critical]** > <!-- x --><div>\n> foo\n\nthe claim',
    ]) {
      expect(stampCarriedId(draft, 'R3-1')).toBe(draft);
    }
    // A quoted fence that opens on line 2 is untouched by a line-1 stamp.
    // （2 行目で始まる引用内のフェンスは、1 行目への書き込みの影響を受けない）
    expect(
      stampCarriedId(
        '**[Critical]** the claim\n> ```js\n> leaked()\n> ```',
        'R3-2',
      ),
    ).toBe('**[Critical]** R3-2: the claim\n> ```js\n> leaked()\n> ```');
  });

  it('leaves an HTML-block-opening body un-stamped — a stamp would break the opener (#9940 review)', () => {
    // The skip guards the marker's projected first line, and an
    // HTML-block opener (`<div>`, `</div>`, `<pre>`, …) is broken by the
    // insertion exactly like a fence delimiter: pre-stamp the opener
    // starts a blank-line-terminated HTML block that masks fence lines,
    // so the gate passes; the stamp demotes the opener to inline text,
    // the masked fence re-parses real and unclosed, and the appended
    // invisible marker posts inside it as visible code — the exact post
    // the gate's refusal message names. The exposure is attribution-off,
    // but the skip is attribution-blind like the fence one (#9940
    // review).
    //
    // 日本語
    // スキップ判定はマーカーの投影後の 1 行目を守るものであり、HTML ブロックの開始タグ（`<div>`、`</div>`、`<pre>` など）は
    // フェンスの区切りと同じように挿入で壊れる: 書き込み前は、開始タグが空行で終わる HTML ブロックを始め、その中の
    // フェンス行を覆い隠すのでゲートは通過する。書き込み後は開始タグがインラインテキストに格下げされ、隠れていた
    // フェンスが本物の閉じられていないフェンスとして解析し直され、末尾に追加される不可視マーカーがその中に入って
    // 見えるコードとして投稿される — ゲートの拒否メッセージが名指ししている投稿そのものである。この問題が表に出るのは
    // 帰属表示オフのときだが、スキップ判定はフェンスのものと同じく帰属表示の設定に関係なく働く（#9940 review）。
    for (const draft of [
      '**[Critical]** <div>\n```\nfoo\n</div>\nclaim',
      '**[Suggestion]** <details>\nthe log\n</details>',
    ]) {
      expect(stampCarriedId(draft, 'R5-3')).toBe(draft);
    }
    // An opener on line 2 is untouched by a line-1 stamp.
    // （2 行目の開始タグは、1 行目への書き込みの影響を受けない）
    expect(
      stampCarriedId('**[Critical]** the claim\n<div>\nfoo\n</div>', 'R5-4'),
    ).toBe('**[Critical]** R5-4: the claim\n<div>\nfoo\n</div>');
  });

  it('leaves a quoted HTML-block-opening body un-stamped (#9940 review)', () => {
    // The quote-prefixed sibling of the opener skip above: `> <div>`
    // demotes to inline raw HTML once the stamp lands before the `>` —
    // the same structural flip the bare-opener arm prevents (#9940
    // review, round 12).
    //
    // 日本語
    // 上の開始タグのスキップの、引用プレフィックス付き版: `> <div>` は、書き込みが `>` の前に入るとインラインの
    // 生 HTML に格下げされる — 引用なしの開始タグの分岐が防いでいるのと同じ構造の反転である（#9940 review, round 12）。
    expect(
      stampCarriedId('**[Critical]** > <div>\n> foo\n\nthe claim', 'R5-3'),
    ).toBe('**[Critical]** > <div>\n> foo\n\nthe claim');
  });

  it('stamps the bare-marker draft whose fence opens on line 2 (#9940 review)', () => {
    // The fence skip protects a fence that OPENS on the marker's
    // projected first line: the stamp inserts on line 1, and a fence
    // opening on a later rendered line it cannot flip. The guard reads
    // through leading residue — and residue swallows newlines — so a
    // bare newline outside comments must still end the skip, or the
    // bare-marker draft posts un-stamped: its root carries no id, the
    // marked readback leg reads the fence opener and shadows the bare
    // one, every later carried re-report matches nothing, posts inline,
    // and opens a NEW thread — the multiplication this pass exists to
    // kill (#9940 review).
    //
    // 日本語
    // フェンスのスキップが守るのは、マーカーの投影後の 1 行目で「開始する」フェンスである: 書き込みは 1 行目に挿入され、
    // それより後の描画行で開始するフェンスは反転させられない。判定は先頭の残骸を読み飛ばし — そして残骸は改行も
    // 飲み込む — ので、コメント外の素の改行ではスキップを終わらせなければならない。さもないとマーカーだけの下書きが
    // ID なしで投稿され: 根コメントは ID を持たず、マーカー付きの読み戻し経路はフェンス開始行を読んでマーカーなし経路を
    // 覆い隠し、以後の持ち越しの再報告はすべて何とも一致せずインラインで投稿され、「新しい」スレッドを開く —
    // この処理が根絶するために存在している、スレッドの増殖そのものである（#9940 review）。
    const draft = '**[Critical]**\n```diff\n-old\n+new\n```\nthe claim';
    const stamped = stampCarriedId(draft, 'R1-5');
    expect(stamped).toBe(
      '**[Critical]** R1-5: \n```diff\n-old\n+new\n```\nthe claim',
    );
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R1-5',
      fixInduced: false,
    });
  });

  it('stamps the bare-marker draft whose fence sits past a BARE CR (#9940 review)', () => {
    // The residue check models a line break the way the pipeline's line
    // model does — `scanLines`, the bare readback leg and the marker-less
    // presubmit readback all split on `/\r\n?|\n/` — so a bare CR
    // between marker and fence pushes the fence to rendered line 2
    // exactly like an LF, and the line-1 stamp cannot flip it. Testing
    // `\n` alone held the skip here: the draft posted un-stamped, its
    // root id-less and permanently unreachable — every later carry
    // opened a NEW thread, every `fixed` ruling resolved none of the
    // lineage (#9940 review).
    //
    // 日本語
    // 残骸の判定は、改行をパイプラインの行モデルと同じように扱う — `scanLines`、マーカーなしの読み戻し経路、
    // マーカーなしの presubmit 読み戻しはいずれも `/\r\n?|\n/` で分割する — ので、マーカーとフェンスの間の単独の CR は
    // LF とまったく同じようにフェンスを描画上の 2 行目に押し出し、1 行目への書き込みはそれを反転できない。
    // `\n` だけを判定していたときはここでスキップが続いてしまい、下書きは ID なしで投稿され、根コメントは ID を持たず
    // 永久に到達不能になった — 以後の持ち越しはすべて「新しい」スレッドを開き、どの `fixed` 判定も系統のスレッドを
    // 1 つも解決しなかった（#9940 review）。
    const draft = '**[Critical]**\r```diff\n-old\n+new\n```\nthe claim';
    const stamped = stampCarriedId(draft, 'R1-5');
    expect(stamped).toBe(
      '**[Critical]** R1-5: \r```diff\n-old\n+new\n```\nthe claim',
    );
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R1-5',
      fixInduced: false,
    });
  });

  // 【補足】マーカーより前の残骸（先頭の改行など）は読み飛ばして書き込む。マーカー直後の同じ行のコメントは
  // HTML ブロック化の問題があるので書き込まないが、独立した行にあるコメントなら問題なく書き込める。
  it('stamps through leading residue, and before residue after the marker', () => {
    expect(stampCarriedId('\n**[Critical]** the claim', 'R1-1')).toBe(
      '\n**[Critical]** R1-1: the claim',
    );
    // Residue AFTER the marker that leads the attribution-off line as a
    // comment makes that line an HTML block (its trailing text renders
    // raw); the stamped line is a paragraph — the parser refuses the flip
    // and the id-less degradation applies (round 28). Residue that renders
    // nothing on its own line is fine.
    //
    // 日本語
    // マーカーの「後」にあり、帰属表示オフの行の先頭にコメントとして来る残骸は、その行を HTML ブロックにする（後続の
    // テキストが生のまま描画される）。一方 ID を書き込んだ行は段落になる — パーサーはこの反転を拒否し、ID なしへの退化が
    // 適用される（round 28）。自分の行の上で何も描画しない残骸なら問題ない。
    expect(stampCarriedId('**[Critical]** <!-- x --> the claim', 'R1-1')).toBe(
      '**[Critical]** <!-- x --> the claim',
    );
    const stamped = stampCarriedId(
      '**[Critical]**\n<!-- x -->\nthe claim',
      'R1-1',
    );
    expect(stamped).toBe('**[Critical]** R1-1: \n<!-- x -->\nthe claim');
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R1-1',
      fixInduced: false,
    });
  });

  // 【補足】マーカー直後の区切りの変形（`:`、全角 `：`、区切りなし）を正規形 `MARKER ID: 主張` にそろえ、
  // 書き込んだ ID が必ず読み戻せることを確認する。
  it('normalizes separator variants — the stamped id reads back', () => {
    // A colon or nothing right after the marker are admitted draft
    // shapes; stamped between the marker and such a separator the id
    // ends in `::` or `:x`, which LEDGER_ID_READBACK refuses — the write
    // side producing text the read side cannot read (#9940 review).
    //
    // 日本語
    // マーカー直後のコロン、または何もないことは、許容される下書きの形である。マーカーとそのような区切りの間に書き込むと
    // ID が `::` や `:x` で終わり、LEDGER_ID_READBACK はそれを拒否する — 書き込み側が、読み取り側の読めない
    // テキストを作ってしまう（#9940 review）。
    for (const draft of [
      '**[Critical]**: the claim',
      '**[Critical]**\uff1a the claim',
      '**[Critical]**the claim',
    ]) {
      const stamped = stampCarriedId(draft, 'R1-5');
      expect(stamped).toBe('**[Critical]** R1-5: the claim');
      expect(carriedFindingOf(stamped)).toEqual({
        id: 'R1-5',
        fixInduced: false,
      });
    }
  });

  // 【補足】マーカーが連続している（`**[Critical]** **[Suggestion]**`）場合、ID は連続の「後ろ」に置き、
  // 余分なマーカーは取り除くこと。
  it('stamps past a stacked-marker run — no stray marker survives the strip', () => {
    // stripSeverityPrefix iterates a contiguous marker run; an id
    // inserted BETWEEN the two markers breaks the run and the
    // attribution-off strip posts the second marker VISIBLE, naming the
    // wrong severity (#9940 review).
    //
    // 日本語
    // stripSeverityPrefix は連続したマーカーの並びを繰り返し除去する。2 つのマーカーの「間に」ID を挿入すると並びが
    // 途切れ、帰属表示オフの除去で 2 つ目のマーカーが「見える」状態で投稿され、誤った重大度を示してしまう（#9940 review）。
    const stamped = stampCarriedId(
      '**[Critical]** **[Suggestion]** the claim',
      'R2-3',
    );
    expect(stamped).toBe('**[Critical]** R2-3: the claim');
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R2-3',
      fixInduced: false,
    });
    expect(stripSeverityPrefix(stamped)).toBe('R2-3: the claim');
  });

  it('reads a carried id past a stacked-marker run — no re-mint into a double-id line (#9940 review)', () => {
    // The readback strips the whole marker run: a stop at the first
    // marker left the carry unrecognized, so the stamp spliced a fresh id
    // in front of it (`R2-3: R1-2: …`) while the Aone relocate leg —
    // which iterates — carried the id standing and the gate saw none.
    //
    // 日本語
    // 読み戻しはマーカーの並び全体を除去する: 最初のマーカーで止まっていたため持ち越しが認識されず、ID 書き込みは
    // その前に新しい ID を継ぎ足していた（`R2-3: R1-2: …`）。一方、繰り返し除去する Aone の再配置経路は
    // ID を有効なまま持ち越し、ゲートは何も検知しなかった。
    // 【補足】Aone は GitHub 以外のコードレビュー基盤（MR コメント）向けの書き込み経路。
    const stacked = '**[Critical]** **[Suggestion]** R1-2: still stands';
    expect(carriedFindingOf(stacked)).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
    // The model's carry stays verbatim — no double-id stamp.
    // （モデルが書いた持ち越しはそのまま — ID を 2 つにする書き込みはしない）
    expect(stampCarriedId(stacked, 'R2-3')).toBe(stacked);
  });

  it('reads a carried id past post-colon multi-line residue — no re-mint (#9940 review)', () => {
    // The separator's residue arm spans a whole comment between the
    // colon and the id; a readback that stopped at the newline
    // truncated the claim line to `<!--`, so the carry went unrecognized
    // and the stamp re-minted a fresh id in front of it (#9940 review,
    // round 10).
    //
    // 日本語
    // 区切りの残骸の分岐は、コロンと ID の間にあるコメント全体にまたがる。改行で止まる読み戻しは主張の行を `<!--` で
    // 切り詰めてしまうため、持ち越しが認識されず、ID 書き込みはその前に新しい ID を発行し直していた（#9940 review, round 10）。
    const body = '**[Critical]** : <!--\nx\n--> R1-2: claim';
    expect(carriedFindingOf(body)).toEqual({
      id: 'R1-2',
      fixInduced: false,
    });
    expect(stampCarriedId(body, 'R2-1')).toBe(body);
  });

  it('a glued multi-line comment after the marker goes with the separator — both projections stay one paragraph and the stamp lands; on its own lines it stamps too (round 28, revised in round 29)', () => {
    // Kept as same-line model text (round 28), the comment led the
    // attribution-off line as an HTML block and the stamp degraded; the
    // strip now sees the physical break inside it and folds it away.
    //
    // 日本語
    // （round 28 で）同じ行のモデルのテキストとして残していたときは、コメントが帰属表示オフの行の先頭に HTML ブロック
    // として来てしまい、ID 書き込みは退化していた。今は除去処理がコメント内部の物理的な改行を認識し、区切りの一部として
    // 畳んで取り除く。
    const glued = '**[Critical]**<!--\nrender-note\n-->the claim';
    const gluedStamped = stampCarriedId(glued, 'R2-1');
    expect(gluedStamped).toBe('**[Critical]** R2-1: the claim');
    expect(carriedFindingOf(gluedStamped)).toEqual({
      id: 'R2-1',
      fixInduced: false,
    });
    const stamped = stampCarriedId(
      '**[Critical]**\n<!--\nrender-note\n-->\nthe claim',
      'R2-1',
    );
    expect(carriedFindingOf(stamped)).toEqual({
      id: 'R2-1',
      fixInduced: false,
    });
  });
});

// 【補足】fetchReviewThreads(repo, pr): gh CLI（`gh api graphql`）で PR のレビュースレッドを全ページ取得し、
// ReviewThread[] に変換する。ここでの取得結果がライフサイクル全体の計画の前提になるので、
// 「取得失敗を空一覧として扱わない」「重複を除く」「無限ページングで止まらない」ことを固定する。
// ghMock（ファイル冒頭で定義した gh のモック）の戻り値で GraphQL の応答文字列を差し替える。
describe('fetchReviewThreads — the read the whole lifecycle plans from', () => {
  beforeEach(() => {
    ghMock.mockClear();
  });

  // 【補足】GraphQL 応答 1 ページ分の JSON 文字列を作るヘルパー（data.repository.pullRequest.reviewThreads）。
  // pageInfo の既定値は「次ページなし」。
  function page(
    nodes: unknown[],
    pageInfo: { hasNextPage: boolean; endCursor: string | null } = {
      hasNextPage: false,
      endCursor: null,
    },
  ): string {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: { reviewThreads: { pageInfo, nodes } },
        },
      },
    });
  }

  // 【補足】GraphQL のスレッドノード 1 件を作るヘルパー。comments.nodes[0] が根コメント
  // （databaseId → rootCommentId、author.login → rootAuthor などに変換される）。
  function node(over: Record<string, unknown>): Record<string, unknown> {
    return {
      id: 'T1',
      isResolved: false,
      comments: {
        nodes: [
          {
            databaseId: 1001,
            body: '**[Critical]** R1-2: the claim',
            createdAt: '2026-08-01T00:00:00Z',
            author: { login: 'qwen-bot' },
          },
        ],
      },
      ...over,
    };
  }

  it('names itself when the read comes back empty — a silenced call is not a JSON error (#9940 review, round 30)', () => {
    // `JSON.parse('')` dies as a bare `SyntaxError: Unexpected end of JSON
    // input`, which tells the operator nothing about which read aborted
    // their post.
    //
    // 日本語
    // `JSON.parse('')` は素の `SyntaxError: Unexpected end of JSON input` で落ちるだけで、操作者には
    // どの読み取りが投稿を中断させたのか何も分からない。
    // 【補足】そこで空応答のときは「スレッド取得のクエリ」「何も投稿されていない」ことが分かるメッセージで例外を投げる。
    ghMock.mockReturnValue('');
    expect(() => fetchReviewThreads('o/r', 1)).toThrow(/thread query/);
    ghMock.mockReturnValue('   \n  ');
    expect(() => fetchReviewThreads('o/r', 1)).toThrow(/Nothing was posted/);
  });

  // 【補足】応答にスレッド一覧が無い（権限不足や API エラーなど）・JSON でない場合は例外を投げる。
  // 空一覧として扱うと「既存スレッドなし」と判断され、全指摘が新規スレッドとして重複投稿されるため。
  it('throws when the response carries no thread list — never plans on empty', () => {
    ghMock.mockReturnValue(JSON.stringify({ data: {} }));
    expect(() => fetchReviewThreads('o/r', 1)).toThrow(/no thread list/);
    ghMock.mockReturnValue('not json at all');
    expect(() => fetchReviewThreads('o/r', 1)).toThrow();
  });

  it('reads the thread list through CLICOLOR_FORCE colour wrappers (#9940 review)', () => {
    // Real gh does not wrap the document once — it interleaves an SGR
    // pair around EVERY token of its pretty-printed JSON
    // (`ESC[1;38m{ESC[m ESC[1;34m"data"ESC[mESC[1;38m:ESC[m ...`), so
    // the fixture interleaves too: an anchored or wrapper-only strip
    // parses a wrapped document and still dies on the real shape
    // (#9940 review, round 14). Only the one global SGR sweep survives
    // this cell.
    //
    // 日本語
    // 本物の gh はドキュメント全体を一度だけ包むのではない — 整形表示した JSON の「すべての」トークンの周りに
    // SGR（ANSI の色指定エスケープシーケンス）の組を挟み込む（`ESC[1;38m{ESC[m ESC[1;34m"data"ESC[mESC[1;38m:ESC[m ...`）。
    // そのためフィクスチャも同じように挟み込む: 先頭固定や外側の包みだけを除去する方法は、包まれたドキュメントは
    // 解析できても本物の形では失敗する（#9940 review, round 14）。このケースを通るのは、全体に対する SGR の一括除去だけである。
    // 【補足】CLICOLOR_FORCE 環境変数が設定されていると、パイプ出力でも gh が色付けしてしまう。下の正規表現は
    // JSON の文字列トークンと記号（{ } [ ] , :）を 1 つずつ色コードで包んで、その状況を再現している。
    const plain = page([node({})]);
    const coloured = plain.replace(
      /"(?:[^"\\]|\\.)*"|[{}[\],:]/g,
      (tok) => `\u001b[1;38m${tok}\u001b[m`,
    );
    ghMock.mockReturnValue(coloured);
    const threads = fetchReviewThreads('o/r', 1);
    expect(threads.map((t) => t.threadId)).toEqual(['T1']);
  });

  // 【補足】根コメントを読めないスレッド（comments.nodes が空など）は読み飛ばし、正常なスレッドは残すこと。
  // 1 件の変なデータで全体を失敗させないため。
  it('skips a thread with an unreadable root and keeps the well-formed ones', () => {
    ghMock.mockReturnValue(
      page([
        node({ id: 'T1' }),
        { id: 'T-odd', isResolved: false, comments: { nodes: [] } },
        node({
          id: 'T2',
          comments: {
            nodes: [
              {
                databaseId: 1002,
                body: 'R1-9: attribution-off shape',
                createdAt: '2026-08-02T00:00:00Z',
                author: { login: 'qwen-bot' },
              },
            ],
          },
        }),
      ]),
    );
    const threads = fetchReviewThreads('o/r', 1);
    expect(threads.map((t) => t.threadId)).toEqual(['T1', 'T2']);
    expect(threads[0]).toMatchObject({
      rootCommentId: 1001,
      rootAuthor: 'qwen-bot',
      isResolved: false,
      // The age sort's ONLY input — a mapping regressed to '' ties every
      // comparator and the newest-marked preference degenerates to array
      // order (#9940 review, round 14).
      // （作成日時による並べ替えの「唯一の」入力 — 変換が '' に退行すると全比較が同値になり、
      // 「最新の印付き」優先が配列の順序に成り下がってしまう（#9940 review, round 14））
      rootCreatedAt: '2026-08-01T00:00:00Z',
    });
  });

  // 【補足】カーソル方式のページネーション: 応答の endCursor を次のリクエストの `after=` に渡し、
  // hasNextPage が false になるまで繰り返すこと。
  it('paginates with the endCursor until hasNextPage is false', () => {
    ghMock.mockImplementation((...a: string[]) =>
      a.includes('after=cur-1')
        ? page([node({ id: 'T2' })], {
            hasNextPage: false,
            endCursor: 'cur-2',
          })
        : page([node({ id: 'T1' })], {
            hasNextPage: true,
            endCursor: 'cur-1',
          }),
    );
    const threads = fetchReviewThreads('o/r', 1);
    expect(threads.map((t) => t.threadId)).toEqual(['T1', 'T2']);
    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(ghMock.mock.calls[1]).toContain('after=cur-1');
  });

  it('stops at MAX_THREAD_PAGES against a connection that never ends (#9940 review)', () => {
    // A stale/echoed endCursor is a known cursor-pagination failure
    // class: `hasNextPage` stays true forever. The page cap is the only
    // guard keeping the pre-write read finite — without it the submit
    // hangs in unbounded synchronous gh calls before posting anything.
    //
    // 日本語
    // 古い／同じものが返ってくる endCursor は、カーソル方式のページネーションでよく知られた失敗の類型である:
    // `hasNextPage` が永遠に true のままになる。ページ数の上限が、書き込み前の読み取りを有限に保つ唯一のガードであり、
    // それが無いと submit は何も投稿しないうちに、無制限の同期的な gh 呼び出しで固まってしまう。
    // 【補足】MAX_THREAD_PAGES は 30（下の toHaveBeenCalledTimes(30) で確認）。
    ghMock.mockReturnValue(
      page([node({})], { hasNextPage: true, endCursor: 'cur' }),
    );
    const threads = fetchReviewThreads('o/r', 1);
    expect(ghMock).toHaveBeenCalledTimes(30);
    // The echoed cursor re-fetches the SAME page thirty times; the read
    // dedupes by thread id, or one fixed ruling would post its
    // non-idempotent reply into — and resolve — the one thread thirty
    // times (#9940 review).
    // （同じカーソルが返ってくると「同じ」ページを 30 回取り直すことになる。読み取りはスレッド ID で重複を除く。
    // さもないと 1 件の fixed 判定が、冪等でない返信を 1 つのスレッドに 30 回投稿し 30 回解決することになる（#9940 review））
    expect(threads.map((t) => t.threadId)).toEqual(['T1']);
  });

  it('dedupes a thread id echoed on two distinct pages — the resolve leg is not idempotent (#9940 review)', () => {
    // A moving cursor can still echo a node an earlier page returned;
    // the plan's resolve leg pushes one entry per array element, so
    // uniqueness must hold at the read itself.
    //
    // 日本語
    // カーソルが進んでいても、前のページで返したノードを再び返すことがある。計画の解決（resolve）処理は配列の要素ごとに
    // 1 件ずつ追加するので、一意性は読み取りの段階で保証しなければならない。
    ghMock.mockImplementation((...a: string[]) =>
      a.includes('after=cur-1')
        ? page([node({})], { hasNextPage: false, endCursor: 'cur-2' })
        : page([node({})], { hasNextPage: true, endCursor: 'cur-1' }),
    );
    const threads = fetchReviewThreads('o/r', 1);
    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(threads.map((t) => t.threadId)).toEqual(['T1']);
  });

  it('stops after a page whose endCursor is empty — hasNextPage alone cannot fetch (#9940 review)', () => {
    // `hasNextPage: true` with no usable cursor: re-requesting without
    // one re-fetches page one, and planThreadActions dedupes replies
    // but NOT resolves — the break keeps the duplicate pages out.
    //
    // 日本語
    // `hasNextPage: true` なのに使えるカーソルが無い場合: カーソルなしで再リクエストすると 1 ページ目を取り直してしまう。
    // planThreadActions は返信の重複は除くが解決の重複は除かない — ここでループを抜けることで重複ページを入れないようにする。
    ghMock.mockReturnValue(
      page([node({})], { hasNextPage: true, endCursor: '' }),
    );
    const threads = fetchReviewThreads('o/r', 1);
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(threads).toHaveLength(1);
  });
});
