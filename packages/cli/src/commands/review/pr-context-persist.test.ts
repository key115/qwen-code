/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `persistRecoveredLedger` writes REAL files (atomic temp+rename, removal,
// in-place strip), so its tests live apart from pr-context.test.ts, which
// mocks node:fs writes for the handler tests — under that mock every
// assertion here would pass vacuously or fail on a missing file.
//
// 日本語
// `persistRecoveredLedger` は「本物の」ファイルを書く（一時ファイル＋リネームによるアトミック書き込み、
// 削除、その場での一部フィールド除去）。そのためこのテストは pr-context.test.ts から分けてある。
// あちらはハンドラのテスト用に node:fs の書き込みをモックしており、そのモック下ではここの
// アサーションはどれも空振りで通るか、ファイルが無くて失敗するだけになる。
//
// 【補足】このファイルの役割:
// - `/review` コマンド（PR レビュー）が PR ごとに残す「prev-ledger サイドファイル」
//   （例: qwen-review-pr-<n>-prev-ledger.json）の永続化ロジックを、実ファイルを使って検証する。
// - 台帳（ledger）とは、前回ラウンドのレビュー指摘（findings）・ラウンド番号・アンカー sha・
//   churn 系の連続カウンタ（churnRounds / flatRounds）・closures（closed）などをまとめた JSON。
//   PR のレビュー本文に `<!-- qwen-review-ledger {...} -->` という HTML コメント（マーカー）として
//   埋め込まれ、recoverLedger() がそれを PR 上のレビュー一覧から復元する。
// - 本番では pr-context.ts の runPrContext() が recoverLedger() → persistRecoveredLedger() の順に呼び、
//   書かれたファイルを compose-review.ts（次ラウンドの本文生成）や Step 1/Step 6 が読む。
// - 主な検証観点: (1) 自アカウント／他アカウント（foreign）／匿名（identityKnown=false）で何を
//   書き、何を剥がすか、(2) ラウンド番号を決して下げないガード、(3) 不在が証明されたときの削除、
//   (4) persistedAnchorSha() がガードの結果として残った sha を読み戻すこと。
// - 各テストは mkdtempSync で一時ディレクトリを作り、finally で必ず削除する（テスト間の干渉防止）。

import { describe, it, expect } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CHURN_FIELDS,
  persistRecoveredLedger,
  persistedAnchorSha,
  recoverLedger,
} from './pr-context.js';
import type { Ledger } from './lib/ledger.js';
import { resolveCriticalPosture } from './lib/posture.js';

describe('persistRecoveredLedger', () => {
  // The serialization seam the helper tests could not reach before the
  // extraction: a regression dropping a field here disabled rounds-2-5
  // code-age behavior while every latestOwnLedger test stayed green. The
  // fixture carries a `sha` on purpose: the side file's sha is the
  // incremental anchor for cache-absent machines, and a rewrite that
  // reconstructed the file from known fields dropped it with the suite
  // green until the fixture carried one.
  //
  // 日本語
  // ヘルパー関数を切り出す前は、ヘルパーのテストからは届かなかった「シリアライズの継ぎ目（seam）」。
  // ここでフィールドを 1 つ落とす退行が起きたとき、ラウンド 2〜5 のコード経過時間（code-age）に
  // 基づく挙動が無効化されたのに、latestOwnLedger のテストはすべて緑のままだった。
  // フィクスチャにわざと `sha` を持たせているのは、サイドファイルの sha がキャッシュの無いマシンに
  // とっての増分レビューのアンカー（基準コミット）だから。既知のフィールドだけからファイルを
  // 組み立て直す書き換えが sha を落としたが、フィクスチャが sha を持つまでスイートは緑だった。
  // 【補足】以降のテストで共通に使う基本の台帳。round=3、指摘 1 件、sha 付き。
  const ledger: Ledger = {
    v: 1,
    round: 3,
    findings: [{ id: 'R3-1', sev: 'S', file: 'a.ts', title: 't' }],
    sha: 'deadbeef00112233',
  };

  // 【補足】最も基本的なケース: ID 既知・自アカウントの復元結果は、台帳のフィールドに
  // commitId（経過時間の基準）・reviewId（来歴）・foreign/merged を足して「丸ごと」書かれる。
  // 存在しない 'nested' サブディレクトリを指定し、親ディレクトリも自動作成されることを暗に確認している。
  // noOwnReview: true でも recovered が非 null なら削除ではなく書き込みになる点にも注意。
  it('persists the ledger with its age reference and provenance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'nested', 'qwen-review-pr-1-prev-ledger.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger,
          commitId: 'a'.repeat(40),
          reviewId: 42,
          foreign: false,
          merged: false,
        },
        { noOwnReview: true, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written).toEqual({
        ...ledger,
        commitId: 'a'.repeat(40),
        reviewId: 42,
        foreign: false,
        merged: false,
      });
      expect(written.sha).toBe('deadbeef00112233');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('round-trips the churn fields on the plain recovery path', () => {
    // The identity-known write keeps the recovered ledger WHOLE: the streak
    // is this account's own certified state for the round it recovered, and
    // `compose-review` reads the streak back out of this
    // file to decide whether the non-convergence finding files. A future
    // edit field-picking this write the way the anonymous branch does must
    // red here first.
    //
    // 日本語
    // ID 既知の書き込みは、復元した台帳を「丸ごと」保つ。streak（連続カウンタ）はこのアカウントが
    // 復元したラウンドについて自ら認定した状態であり、`compose-review` はこのファイルから streak を
    // 読み戻して「収束しない（non-convergence）」指摘を出すかどうかを決める。将来、この書き込みを
    // 匿名ブランチのようにフィールドを選んで書く形に変えたら、まずここで赤くならなければならない。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: {
            ...ledger,
            churnRounds: 2,
          },
          commitId: 'a'.repeat(40),
          reviewId: 43,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written).toEqual({
        ...ledger,
        churnRounds: 2,
        commitId: 'a'.repeat(40),
        reviewId: 43,
        foreign: false,
        merged: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a roundless stub does not divert the anonymous recovery (#10136 R20-1)', () => {
    // The anonymous counter-advance branch protects a work list this
    // machine already holds. Keyed on the file merely EXISTING, a
    // contentless object diverted the recovery into it: `exRound` read -1,
    // the branch advanced a counter over nothing, and the recovered
    // findings were never written — so the next round had no ledger to
    // dedup against and re-posted what the previous round already reported.
    //
    // 日本語
    // 匿名時の「カウンタだけ進める」ブランチは、このマシンが既に持っている作業リストを守るためのもの。
    // 以前はファイルが「存在するだけ」で判定していたため、中身のないオブジェクトでも復元がそちらへ
    // 迂回された。`exRound` は -1 と読まれ、ブランチは何もない上にカウンタを進め、復元した指摘は
    // 一度も書かれなかった。結果、次ラウンドは重複排除の基準となる台帳を持たず、前回ラウンドが
    // 既に報告した内容を再投稿していた。
    // 【補足】手順: (1) round を持たないスタブ（mergeBaseSha だけ）を先に置く →
    // (2) 匿名（identityKnown: false）で復元結果を永続化 → (3) 指摘が丸ごと書かれ、
    // anonymousAdoption: true が刻まれる（＝「読めるファイルなし」と同じ扱い）ことを確認。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(side, JSON.stringify({ mergeBaseSha: 'b'.repeat(40) }));
      persistRecoveredLedger(
        side,
        {
          ledger,
          commitId: 'a'.repeat(40),
          reviewId: 42,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(written['findings']).toEqual(ledger.findings);
      expect(written['anonymousAdoption']).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a FOREIGN winner carries no planted churn state — and own streak still restores across the round gap', () => {
    // The round trip for the recovery seam, both halves: any account that
    // can submit a review can post a marker carrying `churnRounds`, and
    // recovery adopts the highest round inside the headroom. If the foreign
    // winner's PLANTED streak rode the identity-known write into the side
    // file, `compose-review` would read it back as THIS account's standing
    // claim — one honest above-bar census later, the non-convergence
    // blocker files on a pull request that never churned. The planted
    // number must not survive.
    //
    // But the streak is CUMULATIVE, and the winner here is strictly NEWER
    // than this account's own marker: the interleaved foreign round is a
    // round this account never measured, and the carry contract says an
    // unmeasured round carries the count, not zeroes it. Skipping the
    // restore on the round gap let one drive-by marker wipe a standing
    // streak — on a PR two accounts alternate on, every account's streak
    // would reset before reaching the filing bar, disarming the mechanism
    // wholesale. Own streak restored (1), planted streak gone (never 4).
    //
    // 日本語
    // 復元の継ぎ目の往復（round trip）を両面から検証する。レビューを投稿できるアカウントなら誰でも
    // `churnRounds` 入りのマーカーを投稿でき、復元はヘッドルーム（headroom）内で最大ラウンドの
    // マーカーを採用する。もし他アカウントの勝者が「仕込んだ」streak が ID 既知の書き込みに乗って
    // サイドファイルに入ると、`compose-review` はそれを「このアカウント自身の」継続中の主張として
    // 読み戻す。すると正直な閾値超えの集計（census）がたった 1 回あっただけで、一度も churn して
    // いない PR に non-convergence のブロッカーが出てしまう。仕込まれた数値は生き残ってはならない。
    //
    // 一方で streak は「累積」であり、ここでの勝者はこのアカウント自身のマーカーより厳密に「新しい」。
    // 間に挟まった他アカウントのラウンドは、このアカウントが計測していないラウンドであり、引き継ぎの
    // 約束では「計測されていないラウンドはカウントを引き継ぐ（ゼロにしない）」。ラウンドに隙間が
    // あるときに復元を省くと、通りすがりのマーカー 1 つで継続中の streak が消えてしまう。2 つの
    // アカウントが交互にレビューする PR では、どちらの streak も提出の閾値に届く前にリセットされ、
    // 仕組み全体が無力化される。期待値: 自分の streak は復元（1）、仕込まれた streak は消える（4 にはならない）。
    // 【補足】構成: 自マーカー（bot, round 3, churn=1）と他アカウントのマーカー（stranger, round 4, churn=4）。
    // 勝者は round 4 の stranger（foreign=true）だが、churn 系は自分の値に置き換わる。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const ownMarker =
        '<!-- qwen-review-ledger {"v":1,"round":3,' +
        '"findings":[{"id":"R3-1","sev":"S","file":"a.ts","title":"own"}],' +
        '"churnRounds":1,"flatRounds":1} -->';
      const plantedMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-1","sev":"S","file":"a.ts","title":"theirs"}],' +
        '"churnRounds":4,"flatRounds":4} -->';
      const { recovered } = recoverLedger(
        [
          {
            id: 1,
            user: { login: 'bot' },
            submitted_at: '2026-01-01T00:00:00Z',
            body: ownMarker,
          },
          {
            id: 2,
            user: { login: 'stranger' },
            submitted_at: '2026-01-02T00:00:00Z',
            body: plantedMarker,
          },
        ],
        'bot',
      );
      expect(recovered?.foreign).toBe(true);
      persistRecoveredLedger(side, recovered, {
        noOwnReview: false,
        identityKnown: true,
      });
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      expect(written.churnRounds).toBe(1);
      expect(written.churnRounds).not.toBe(4);
      // The floor trigger's streak rides the same seam: a stranger's planted
      // `flatRounds` must not engage THIS account's floor, and the own
      // streak restores across the round gap exactly like the churn one.
      // （floor トリガーの streak（flatRounds）も同じ継ぎ目を通る。他人が仕込んだ `flatRounds` で
      // このアカウントの floor が作動してはならず、自分の streak は churn と同様にラウンドの隙間を
      // 越えて復元される。）
      expect(written.flatRounds).toBe(1);
      expect(written.flatRounds).not.toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a SAME-round union carries this account's own churn state to disk", () => {
    // The same-round arm of the restore, end to end: the own marker
    // describes the SAME round the foreign winner claims, so the union
    // restores own churn (and the same-round volume) over the stripped
    // winner, and the restore only means anything if it survives the
    // identity-known write.
    //
    // Unpinned, extending the persist branch's churn drop to this path — the
    // duplicated-seam drift `withoutVolume`'s own note records, where `floor`
    // was shed at one seam and kept at the other — silently discards this
    // account's own restored streak on merged rounds while the whole review
    // suite stays green, resetting the streak on exactly the rounds the
    // restore exists to protect.
    //
    // 日本語
    // 復元処理の「同ラウンド」側を端から端まで検証する。自マーカーは他アカウントの勝者と「同じ」
    // ラウンドを表しているので、和集合（union）は剥がされた勝者の上に自分の churn（と同ラウンドの
    // volume）を戻す。その復元は、ID 既知の書き込みを生き延びて初めて意味を持つ。
    //
    // これを固定（pin）しておかないと、永続化ブランチの churn 除去をこの経路にまで広げる変更
    // — `withoutVolume` の注記が記録している「継ぎ目の重複によるずれ」（ある継ぎ目では `floor` を
    // 捨て、別の継ぎ目では残した）— が起きたとき、マージされたラウンドでこのアカウント自身の
    // 復元済み streak が黙って捨てられ、しかもレビューのスイート全体は緑のまま。復元がまさに守る
    // べきラウンドで streak がリセットされてしまう。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const ownMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-1","sev":"S","file":"a.ts","title":"own"}],' +
        '"churnRounds":4,"flatRounds":2} -->';
      const foreignMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-9","sev":"S","file":"b.ts","title":"theirs"}],' +
        '"churnRounds":1,"flatRounds":1} -->';
      const { recovered } = recoverLedger(
        [
          {
            id: 1,
            user: { login: 'bot' },
            submitted_at: '2026-01-01T00:00:00Z',
            body: ownMarker,
          },
          {
            id: 2,
            user: { login: 'stranger' },
            submitted_at: '2026-01-02T00:00:00Z',
            body: foreignMarker,
          },
        ],
        'bot',
      );
      expect(recovered?.foreign).toBe(true);
      persistRecoveredLedger(side, recovered, {
        noOwnReview: false,
        identityKnown: true,
      });
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      // Own values, not the stranger's — the winner's churn was stripped at
      // the recovery seam before the union put this account's back.
      // （他人ではなく自分の値。勝者の churn は復元の継ぎ目で剥がされ、その後和集合がこの
      // アカウントの値を戻した。）
      expect(written.churnRounds).toBe(4);
      // Same for the floor trigger's streak: the foreign winner's planted
      // value never reaches disk; this account's own restored one does.
      // （floor トリガーの streak も同様。他アカウント勝者の仕込んだ値はディスクに届かず、
      // このアカウント自身の復元値が届く。）
      expect(written.flatRounds).toBe(2);
      expect(written.flatRounds).not.toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a FOREIGN winner carries no planted closures into the side file', () => {
    // The closure seam's strip half, end to end: any account that can submit
    // a review can post a marker carrying `closed`, and recovery adopts the
    // highest round inside the headroom. If the foreign winner's PLANTED
    // closures rode the identity-known write into the side file, the next
    // compose would feed them to the divergence sentinel as THIS loop's own
    // lineage — and the anonymous write would stamp them `foreign: false`,
    // laundering the provenance past every downstream guard. The planted
    // list must not survive. The own list from the round-GAP own marker is
    // not restored either: its entries stamp `r` = 3, and the compose this
    // recovery feeds reads exactly `r` = 4 off it — dead bytes, like volume.
    //
    // 日本語
    // closure の継ぎ目のうち「剥がす」側を端から端まで検証する。レビューを投稿できるアカウントなら
    // 誰でも `closed` 入りのマーカーを投稿でき、復元はヘッドルーム内の最大ラウンドを採用する。
    // 他アカウント勝者が「仕込んだ」closures が ID 既知の書き込みに乗ってサイドファイルに入ると、
    // 次の compose はそれをこのループ自身の系譜（lineage）として乖離検知（divergence sentinel）に
    // 渡してしまう。さらに匿名書き込みはそれに `foreign: false` を刻み、来歴を洗浄して下流の全ガードを
    // すり抜けさせる。仕込まれたリストは生き残ってはならない。ラウンドに隙間がある自マーカー側の
    // リストも復元しない。そのエントリは `r` = 3 で、この復元が渡す compose は `r` = 4 のものしか
    // 読まないため、volume と同じく使われないバイトになるだけだから。
    // 【補足】closures（closed）は「どのラウンドでどの指摘を閉じたか」の記録 {r, id, f}。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const ownMarker =
        '<!-- qwen-review-ledger {"v":1,"round":3,' +
        '"findings":[{"id":"R3-1","sev":"S","file":"a.ts","title":"own"}],' +
        '"closed":[{"r":3,"id":"R2-1","f":"a.ts"}]} -->';
      const plantedMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-1","sev":"S","file":"a.ts","title":"theirs"}],' +
        '"closed":[{"r":4,"id":"R3-9","f":"a.ts"}]} -->';
      const { recovered } = recoverLedger(
        [
          {
            id: 1,
            user: { login: 'bot' },
            submitted_at: '2026-01-01T00:00:00Z',
            body: ownMarker,
          },
          {
            id: 2,
            user: { login: 'stranger' },
            submitted_at: '2026-01-02T00:00:00Z',
            body: plantedMarker,
          },
        ],
        'bot',
      );
      expect(recovered?.foreign).toBe(true);
      persistRecoveredLedger(side, recovered, {
        noOwnReview: false,
        identityKnown: true,
      });
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      expect(written.closed).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a SAME-round union restores this account's own closures to disk", () => {
    // The restore half: the own marker describes the SAME round the foreign
    // winner claims (the winner's own closures were stripped at the seam).
    // The union exists so a foreign marker cannot erase own data — the own
    // mint is exactly the generation the next compose reads `r === round`
    // off — so it comes back beside the same-round volume, and the restore
    // only means anything if it survives the identity-known write. Left
    // unrestored, one interleaved same-round foreign marker silently
    // disarms the divergence sentinel for this account's next round.
    //
    // 日本語
    // 「戻す」側。自マーカーは他アカウント勝者と「同じ」ラウンドを表している（勝者自身の closures は
    // 継ぎ目で剥がされている）。和集合は他アカウントのマーカーが自分のデータを消せないようにする
    // ためにあり、自分が生成した closures はまさに次の compose が `r === round` で読む世代なので、
    // 同ラウンドの volume と並んで戻される。そしてその復元は ID 既知の書き込みを生き延びて初めて
    // 意味を持つ。戻さなければ、同ラウンドの他アカウントのマーカーが 1 つ挟まるだけで、このアカウントの
    // 次ラウンドの乖離検知が黙って無効化される。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const ownMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-1","sev":"S","file":"a.ts","title":"own"}],' +
        '"closed":[{"r":4,"id":"R3-1","f":"a.ts"}]} -->';
      const foreignMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-9","sev":"S","file":"b.ts","title":"theirs"}],' +
        '"closed":[{"r":4,"id":"R3-9","f":"b.ts"}]} -->';
      const { recovered } = recoverLedger(
        [
          {
            id: 1,
            user: { login: 'bot' },
            submitted_at: '2026-01-01T00:00:00Z',
            body: ownMarker,
          },
          {
            id: 2,
            user: { login: 'stranger' },
            submitted_at: '2026-01-02T00:00:00Z',
            body: foreignMarker,
          },
        ],
        'bot',
      );
      expect(recovered?.foreign).toBe(true);
      expect(recovered?.merged).toBe(true);
      persistRecoveredLedger(side, recovered, {
        noOwnReview: false,
        identityKnown: true,
      });
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      // The OWN mint, not the stranger's planted list.
      // （他人が仕込んだリストではなく、自分が生成したもの。）
      expect(written.closed).toEqual([{ r: 4, id: 'R3-1', f: 'a.ts' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ANONYMOUS whole-write sheds the closures it cannot vouch', () => {
    // Without a `me` every marker walks as foreign, so the recovery strip
    // already fires upstream — but this seam defends ITSELF rather than
    // depending on that invariant holding forever: it is the one path where
    // a whole foreign ledger is written to the file, and kept closures
    // would be stamped `foreign: false` here, laundering a stranger's
    // lineage past every provenance guard downstream. Fed DIRECTLY, with a
    // closure-carrying ledger the upstream strip never saw, the shed must
    // hold on its own — exactly as the churn shed beside it is pinned.
    //
    // 日本語
    // `me`（自アカウント名）が無いとすべてのマーカーが他アカウント扱いで走査されるので、上流の
    // 復元時の剥がしは既に効いている。しかしこの継ぎ目は、その不変条件が永久に成り立つことに頼らず
    // 「自分で」身を守る。ここは他アカウントの台帳が丸ごとファイルに書かれる唯一の経路で、
    // closures を残すとここで `foreign: false` が刻まれ、他人の系譜が下流の来歴ガードをすべて
    // すり抜けてしまう。上流の剥がしを通っていない closures 付きの台帳を「直接」渡しても、
    // 除去が単独で成り立つこと — 隣の churn 除去が固定されているのと全く同じように — を確認する。
    // 【補足】ファイルが無い状態での匿名復元なので「丸ごと書く」経路に入る。foreign: true を
    // 渡しても書かれる値は false になる点も確認している。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 4,
            findings: [{ id: 'R4-1', sev: 'S', file: 'a.ts', title: 't' }],
            closed: [{ r: 4, id: 'R3-1', f: 'a.ts' }],
          },
          commitId: 'c'.repeat(40),
          reviewId: 44,
          foreign: true,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      expect(written.closed).toBeUndefined();
      expect(written.foreign).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ANONYMOUS higher-round advance sheds the closures with the volume', () => {
    // The counter-advance branch keeps the file's OWN findings but sheds
    // every fact ABOUT the round it leaves behind — anchor, volume, streak.
    // Each closure is the same class: stamped with the round that minted
    // it, which this advance passes. Kept, it rides a rebuilt file whose
    // round no longer describes it.
    //
    // 日本語
    // カウンタだけ進めるブランチは、ファイル「自身の」指摘は保つが、置き去りにするラウンド「についての」
    // 事実 — アンカー、volume、streak — はすべて捨てる。各 closure も同じ種類の事実で、生成した
    // ラウンドが刻まれており、この前進でそのラウンドを通り過ぎる。残すと、ラウンドがもはやそれを
    // 表していない再構築ファイルに乗ってしまう。
    // 【補足】既存ファイル（round 7、posted=4 の volume、closed あり）に匿名で round 8 を復元。
    // 期待: round は 8 に進むが findings は既存ファイルのまま、closed と posted（volume）は消える。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          ...ledger,
          round: 7,
          reviewId: 100,
          posted: 4,
          closed: [{ r: 7, id: 'R6-1', f: 'a.ts' }],
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 8,
            findings: [{ id: 'R8-1', sev: 'S', file: 'x.ts', title: 'theirs' }],
          },
          commitId: 'c'.repeat(40),
          reviewId: 200,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(8);
      expect(written.findings).toEqual(ledger.findings);
      expect(written.closed).toBeUndefined();
      expect(written.posted).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an OWN winner carries its closures across the seam untouched', () => {
    // The strip ternary's KEEP branch: an own marker wins recovery — the
    // routine case, every ordinary own round recovers its previous marker
    // as non-foreign — and its `closed` list must cross into the side file
    // whole. The four sibling seam tests pin the foreign strip, the union
    // restore, and the two anonymous sheds; none pins this branch, so
    // hoisting `withoutClosures` out of the ternary's foreign arm strips
    // every own round's closures before compose ever reads them — the
    // divergence sentinel disarmed for this account with the suite green.
    //
    // 日本語
    // 剥がし処理の三項演算子（ternary）の「残す」側。自マーカーが復元で勝つ — これが通常ケースで、
    // 普通の自ラウンドは毎回、前回の自マーカーを非 foreign として復元する — ときは、その `closed`
    // リストが丸ごとサイドファイルへ渡らなければならない。兄弟の 4 つの継ぎ目テストは、他アカウントの
    // 剥がし・和集合の復元・2 つの匿名時の除去を固定しているが、このブランチを固定するものはない。
    // そのため `withoutClosures` を三項演算子の foreign 側から外へ持ち上げる変更をすると、compose が
    // 読む前に毎回の自ラウンドの closures が剥がされ、スイートは緑のままこのアカウントの乖離検知が
    // 無効化されてしまう。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const ownMarker =
        '<!-- qwen-review-ledger {"v":1,"round":4,' +
        '"findings":[{"id":"R4-1","sev":"S","file":"a.ts","title":"own"}],' +
        '"closed":[{"r":4,"id":"R3-1","f":"a.ts"}]} -->';
      const olderMarker =
        '<!-- qwen-review-ledger {"v":1,"round":3,' +
        '"findings":[{"id":"R3-1","sev":"S","file":"a.ts","title":"older"}]} -->';
      const { recovered } = recoverLedger(
        [
          {
            id: 1,
            user: { login: 'stranger' },
            submitted_at: '2026-01-01T00:00:00Z',
            body: olderMarker,
          },
          {
            id: 2,
            user: { login: 'bot' },
            submitted_at: '2026-01-02T00:00:00Z',
            body: ownMarker,
          },
        ],
        'bot',
      );
      expect(recovered?.foreign).toBe(false);
      expect(recovered?.merged).toBe(false);
      persistRecoveredLedger(side, recovered, {
        noOwnReview: false,
        identityKnown: true,
      });
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      expect(written.closed).toEqual([{ r: 4, id: 'R3-1', f: 'a.ts' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records that the winning marker came from another account', () => {
    // The convergence diagnosis CITES the round numbers carried in this work
    // list, in a body this account posts. Recovery adopts the highest-round
    // marker whoever posted it, so those rounds can be ones this account
    // never ran — and the provenance is knowable only here, at the moment of
    // recovery. Dropped on the way to disk, the citation goes out bare.
    //
    // 日本語
    // 収束診断は、この作業リストが持つラウンド番号を、このアカウントが投稿する本文の中で「引用」する。
    // 復元は投稿者に関係なく最大ラウンドのマーカーを採用するので、それらはこのアカウントが一度も
    // 実行していないラウンドでありうる。そして来歴は復元の瞬間、ここでしか分からない。ディスクへの
    // 途中で落とすと、引用が出所の注記なしで出てしまう。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        { ledger, commitId: null, reviewId: 9, foreign: true, merged: false },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).foreign).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps disclosing foreign provenance while the work list carries it', () => {
    // Step 6 re-posts still-standing entries under their ORIGINAL ids, so a
    // foreign round's entries — and the round numbers a cluster cites off
    // them — survive into this account's own next marker. Recomputed from
    // the winning review's author alone, the flag flips false after exactly
    // one round and the caveat vanishes while the citations remain.
    //
    // 日本語
    // Step 6 はまだ有効なエントリを「元の」ID のまま再投稿するので、他アカウントのラウンドのエントリ
    // — とクラスタがそこから引用するラウンド番号 — は、このアカウント自身の次のマーカーにも残る。
    // 勝者のレビューの作者だけから再計算すると、フラグはちょうど 1 ラウンド後に false に戻り、
    // 引用が残っているのに注記だけが消えてしまう。
    // 【補足】3 段階で検証: (1) foreign=true で書く → (2) 次ラウンドは自分の復元（foreign=false）でも
    // 指摘が残っているので true のまま（sticky）→ (3) 指摘が空になった時点で false に戻る。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 5 },
          commitId: null,
          reviewId: 9,
          foreign: true,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).foreign).toBe(true);
      // Next round recovers this account's OWN marker, still carrying the
      // foreign-minted ids.
      // （次のラウンドはこのアカウント「自身の」マーカーを復元するが、そこには他アカウントが
      // 採番した ID がまだ残っている。）
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 6 },
          commitId: null,
          reviewId: 10,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).foreign).toBe(true);
      // It clears when the list empties — the point at which no carried id
      // can still name a round this account never ran.
      // （リストが空になったら解除される。その時点で、このアカウントが実行していないラウンドを
      // 指しうる引き継ぎ ID はもう存在しないから。）
      persistRecoveredLedger(
        side,
        {
          ledger: { v: 1, round: 7, findings: [] },
          commitId: null,
          reviewId: 11,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).foreign).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records whether the foreign winner was merged over own entries', () => {
    // The union restores this account's own certified entries under their own
    // ids. Without this flag the side file cannot tell a pure-foreign list
    // from an own+foreign one, and the next body says a predominantly own
    // work list "may not be this account's own".
    //
    // 日本語
    // 和集合は、このアカウント自身が認定したエントリを自分の ID のまま戻す。このフラグ（merged）が
    // ないと、サイドファイルは「純粋に他アカウントのリスト」と「自分＋他アカウントのリスト」を
    // 区別できず、次の本文は大部分が自分の作業リストなのに「このアカウント自身のものではないかも
    // しれない」と書いてしまう。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger,
          commitId: null,
          reviewId: 9,
          foreign: true,
          merged: true,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).merged).toBe(true);
      // Sticky across the next OWN recovery, for the same reason `foreign`
      // is: Step 6 re-posts the merged entries under their original ids.
      // （`foreign` と同じ理由で、次の「自分の」復元をまたいでも保持される（sticky）。Step 6 は
      // マージされたエントリを元の ID のまま再投稿するため。）
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 4 },
          commitId: null,
          reviewId: 10,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).merged).toBe(true);
      // And it clears when the list empties, the same conjunct `foreign`
      // carries — nothing merged can still be in a list holding nothing.
      // （そしてリストが空になると解除される。`foreign` と同じ条件。空のリストにマージ済みの
      // ものが残っているはずがない。）
      persistRecoveredLedger(
        side,
        {
          ledger: { v: 1, round: 5, findings: [] },
          commitId: null,
          reviewId: 11,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ANONYMOUS advance keeps the provenance of the list it keeps', () => {
    // This branch advances only the COUNTER; the work list is kept verbatim,
    // so the flags describing that list are not stale — they were vouched
    // under a known identity and the ids they qualify are still in the file.
    // Zeroing `foreign` here broke the sticky clause: no later
    // identity-known round could re-fire it, and the caveat vanished while
    // the citations remained.
    //
    // 日本語
    // このブランチは「カウンタ」だけを進め、作業リストはそのまま保つ。だからそのリストを説明する
    // フラグは古くなっていない — 既知の ID の下で保証されたもので、フラグが修飾する ID はまだファイルに
    // ある。ここで `foreign` をゼロにすると sticky の条件が壊れた。後の ID 既知のラウンドはそれを
    // 再発火できず、引用が残ったまま注記が消えた。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          ...ledger,
          round: 5,
          reviewId: 50,
          model: 'qwen3.7-max@1a2b3c4d',
          foreign: true,
          merged: true,
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 6 },
          commitId: null,
          reviewId: 60,
          // FALSE in the input, true in the file: the assertion below then
          // proves the flag came from the kept list rather than being
          // echoed back. (Production feeds `true` here — without a `me`
          // every marker walks as foreign — which is exactly the value that
          // must not be stamped over this account's own certified list.)
          // （入力では FALSE、ファイルでは true。こうすると下のアサーションで、フラグが入力の
          // 跳ね返りではなく保持されたリスト側から来たことを証明できる。（本番ではここに `true` が
          // 渡る — `me` が無いと全マーカーが他アカウント扱いになるため — が、それこそこの
          // アカウント自身の認定済みリストの上に刻んではならない値だ。））
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(6);
      expect(written.foreign).toBe(true);
      expect(written.merged).toBe(true);
      // The anchor PAIR goes together here as at every other seam: a model
      // left behind names a certifier for a range that is gone.
      // （アンカーの「組」（sha と model）は、他のどの継ぎ目でもそうであるようにここでも一緒に扱う。
      // model だけ残ると、もう存在しない範囲の認定者を名乗ってしまう。）
      expect(written.sha).toBeUndefined();
      expect(written.model).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a pure-foreign recovery cannot inherit a merged claim', () => {
    // `mergedOverOwn` is false when there was nothing to merge — an own
    // marker deleted, unparseable, or absent from the walk. Inheriting the
    // flag there makes the rendered caveat claim own-certified entries exist
    // when every entry is a stranger's.
    //
    // 日本語
    // マージ対象がなかったとき — 自マーカーが削除された、解析できない、走査に現れなかった —
    // `mergedOverOwn` は false になる。そこでフラグを引き継ぐと、全エントリが他人のものなのに、
    // 描画される注記が「自分が認定したエントリがある」と主張してしまう。
    // 【補足】foreign は（リストが空でないので）sticky に true のままだが、merged は入力の false が採用される。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({ ...ledger, round: 5, foreign: true, merged: true }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 6,
            findings: [{ id: 'R6-1', sev: 'S', file: 'theirs.ts', title: 't' }],
          },
          commitId: null,
          reviewId: 60,
          foreign: true,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.foreign).toBe(true);
      expect(written.merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not make an EMPTY prior list sticky — nothing could be carried', () => {
    // A stranger's empty LGTM marker adopted before this account's first
    // finding recorded `foreign: true` over a list holding nothing. Keyed on
    // the NEW list's length, the flag then re-fired forever over a provably
    // all-own work list — and the cost is mechanical as well as prose: the
    // cluster sort drops its depth key over a list with zero fabrication
    // risk.
    //
    // 日本語
    // このアカウントの最初の指摘より前に、他人の空の LGTM マーカーが採用され、何も入っていない
    // リストに `foreign: true` が記録された。「新しい」リストの長さで判定すると、フラグは確実に
    // 全部自分のものである作業リストに対して永遠に再発火し続けた。その代償は文面だけでなく機械的な
    // ものでもあり、捏造のリスクがゼロのリストに対してクラスタのソートが深さキーを使わなくなる。
    // 【補足】つまり sticky 判定は「以前の（ファイル側の）リストが空でないか」で行う必要がある。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: { v: 1, round: 1, findings: [] },
          commitId: null,
          reviewId: 10,
          foreign: true,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).foreign).toBe(true);
      // This account's own round 2, with findings of its own.
      // （このアカウント自身のラウンド 2。自分の指摘を持つ。）
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 2 },
          commitId: null,
          reviewId: 20,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).foreign).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a recovery that THREW strips the age reference but keeps round and sha', () => {
    // A transient failure must not reset the id space or lose the anchor;
    // it must also not keep an age reference this run could not re-vouch —
    // code changed-and-reverted since the true previous round would look
    // unchanged against the stale head and a first-time finding would be
    // wrongly deferred (snapshot diffs are not monotonic over intervals).
    //
    // 日本語
    // 一時的な失敗で ID 空間をリセットしたり、アンカーを失ったりしてはならない。同時に、今回の実行が
    // 保証し直せなかった経過時間の基準を残してもいけない — 本当の前回ラウンド以降に変更されて元に
    // 戻されたコードは、古い head と比べると未変更に見え、初出の指摘が誤って先送りされてしまう
    // （スナップショットの差分は区間に対して単調ではない）。
    // 【補足】recovered に null を渡す＝「復元処理が例外を投げた」ケース。期待: commitId/reviewId だけが
    // 消え、round・sha・volume 系（posted 等）は残る。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          ...ledger,
          commitId: 'b'.repeat(40),
          reviewId: 7,
          // The volumes describe the round this file still names, and this
          // path keeps that round — so they stay. Generalising the
          // anonymous branch's drop to here would erase this account's
          // last posting count on every transient failure, leaving the
          // next VOLUME line and the next marker's `prevPosted` blank at
          // exactly the rounds this path exists to protect.
          // （volume 系はこのファイルがまだ名乗っているラウンドを表しており、この経路はそのラウンドを
          // 保つので、volume も残る。匿名ブランチの除去をここまで一般化すると、一時的な失敗のたびに
          // このアカウントの直近の投稿数が消え、この経路が守るべきまさにそのラウンドで、次の VOLUME 行と
          // 次のマーカーの `prevPosted` が空になってしまう。）
          posted: 4,
          prevPosted: 2,
          fresh: 3,
          floor: 'c',
        }),
      );
      persistRecoveredLedger(side, null, {
        noOwnReview: false,
        identityKnown: true,
      });
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written).toEqual({
        ...ledger,
        posted: 4,
        prevPosted: 2,
        fresh: 3,
        floor: 'c',
      });
      expect(written.round).toBe(3);
      expect(written.sha).toBe('deadbeef00112233');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('carries the volume group through the ordinary recovered write', () => {
    // The common path own volumes reach disk. The DROP is pinned at the
    // anonymous seam and the KEEP at the threw-strip seam, but survival on
    // a successful recovery held only by construction — and "harmonize the
    // seams" is a plausible follow-up now that the group is one list.
    //
    // 日本語
    // 自分の volume がディスクに届く一般的な経路。「捨てる」は匿名の継ぎ目で、「残す」は例外時の剥がしの
    // 継ぎ目で固定されているが、復元成功時に残ることは実装の構造上たまたま成り立っていただけだった。
    // そしてグループが 1 つのリストにまとまった今、「継ぎ目を揃えよう」という後続変更は十分ありうる。
    // 【補足】volume グループ = posted（投稿数）/ prevPosted（前回投稿数）/ fresh / floor。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, posted: 4, prevPosted: 2, fresh: 3, floor: 'c' },
          commitId: null,
          reviewId: 42,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.posted).toBe(4);
      expect(written.prevPosted).toBe(2);
      expect(written.fresh).toBe(3);
      expect(written.floor).toBe('c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('proven absence REMOVES the stale file whole', () => {
    // The PR demonstrably holds no prior round for this account (a walked
    // list with no own submitted review) — another account's round counter
    // must not stamp this account's first review "round N+1" and engage the
    // posture on rounds it never ran.
    //
    // 日本語
    // この PR にはこのアカウントの前回ラウンドが明らかに存在しない（走査した一覧に自分の提出済み
    // レビューがない）。別アカウントのラウンドカウンタで、このアカウントの初回レビューに
    // 「round N+1」を付け、実行していないラウンドについて収束判断（posture）を働かせてはならない。
    // 【補足】recovered=null かつ noOwnReview=true かつ identityKnown=true の組み合わせだけが
    // 「削除」を許される。ファイルが丸ごと消えていることを existsSync で確認する。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({ ...ledger, commitId: 'b'.repeat(40), reviewId: 7 }),
      );
      persistRecoveredLedger(side, null, {
        noOwnReview: true,
        identityKnown: true,
      });
      expect(existsSync(side)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never lowers the round — a stale walk cannot overwrite a newer side file', () => {
    // Self-audit finding: a lower-round recovery (a concurrent lane's stale
    // list, or a paginated fetch that came back short) overwrote round 7
    // with round 2 and dropped the anchor sha. Compare on round, reviewId
    // as the tiebreak.
    //
    // 日本語
    // 自己監査（self-audit）で見つかった問題: 低いラウンドの復元（並行レーンの古い一覧や、欠けて
    // 返ったページング取得）がラウンド 7 をラウンド 2 で上書きし、アンカー sha を失った。ラウンドで
    // 比較し、reviewId をタイブレークにする。
    // 【補足】3 ケースを順に確認: (1) 低いラウンド → 書かない、(2) 同ラウンドで reviewId が小さい
    // → 書かない、(3) 本当に新しいラウンド → 書く。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const newer = { ...ledger, round: 7, sha: 'ffff1111', reviewId: 70 };
      writeFileSync(side, JSON.stringify(newer));
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 2 },
          commitId: 'a'.repeat(40),
          reviewId: 20,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8'))).toEqual(newer);
      // Same round, older reviewId: also kept.
      // （同じラウンドで reviewId が古い場合も、既存ファイルを保つ。）
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 7 },
          commitId: null,
          reviewId: 60,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8'))).toEqual(newer);
      // A genuinely newer recovery still writes.
      // （本当に新しい復元なら、ちゃんと書き込まれる。）
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 8 },
          commitId: null,
          reviewId: 80,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).round).toBe(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】復元なし（recovered=null）・不在は未証明（noOwnReview=false）・既存ファイルなし。
  // 守るべきものも削除すべきものもないので、何も書かず、一時ファイルのゴミも残さないことを確認する。
  it('a no-recovery run with no side file writes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(side, null, {
        noOwnReview: false,
        identityKnown: true,
      });
      expect(existsSync(side)).toBe(false);
      // No debris of any name — the temp is per-process (`.<pid>.tmp`), so
      // asserting on the directory listing is the only check independent of
      // the naming scheme (round-9 finding: the old `${side}.tmp` check
      // named a path no code path ever writes and could never fail).
      // （どんな名前のゴミも残らないこと。一時ファイル名はプロセスごと（`.<pid>.tmp`）なので、
      // 命名規則に依存しない唯一の確認方法はディレクトリ一覧を見ること（ラウンド 9 の指摘: 以前の
      // `${side}.tmp` の確認は、どのコード経路も書かないパスを見ており、決して失敗しえなかった）。）
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ANONYMOUS same-round winner cannot replace the persisted list', () => {
    // The R13-1 drive-by: identity lookup down, every marker foreign — the
    // union never had an own side — and a stranger's marker at this round
    // (later review id) won round-first selection. Wholesale writing it
    // swapped this machine's certified list for the stranger's, permanently:
    // the marker stays on the PR, so every later outage reopened the swap.
    //
    // 日本語
    // R13-1 の「通りすがり」攻撃: ID 照会がダウンして全マーカーが他アカウント扱い — 和集合には
    // 自分側がまったく無かった — になり、このラウンドの他人のマーカー（reviewId がより新しい）が
    // ラウンド優先の選択で勝った。それを丸ごと書くと、このマシンの認定済みリストが他人のものに
    // 恒久的にすり替わった。マーカーは PR に残るので、以後障害が起きるたびに再びすり替わった。
    // 【補足】既存ファイル（round 7, reviewId 100）に匿名で同ラウンド・reviewId 101 を渡しても、
    // ファイルは一切変わらないことを toEqual(own) で確認する。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      const own = { ...ledger, round: 7, reviewId: 100 };
      writeFileSync(side, JSON.stringify(own));
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 7,
            findings: [{ id: 'R7-2', sev: 'S', file: 'x.ts', title: 'theirs' }],
          },
          commitId: 'c'.repeat(40),
          reviewId: 101,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      expect(JSON.parse(readFileSync(side, 'utf8'))).toEqual(own);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ANONYMOUS higher round advances the counter but keeps the findings', () => {
    // Both halves matter: refusing the round too re-exposes the id-space
    // collision (a counter that lags rounds the PR already carries re-issues
    // their ids), while adopting the findings re-opens the swap. The anchor
    // and the age reference go — an anonymous round cannot be re-vouched,
    // and a sha superseded by rounds this account never certified must not
    // scope the next review. `noOwnReview` is TRUE here on purpose: the
    // recovered path ignores it, which is exactly what this fixture pins —
    // the deletion licence must have no reach into a recovered write.
    //
    // 日本語
    // 両面が大事。ラウンドまで拒否すると ID 空間の衝突が再び起きる（PR に既にあるラウンドより遅れた
    // カウンタは、それらの ID を再発行する）。一方で指摘を採用するとすり替えが再発する。アンカーと
    // 経過時間の基準は捨てる — 匿名のラウンドは保証し直せず、このアカウントが認定していないラウンドで
    // 上書きされた sha で次のレビューの範囲を決めてはならない。ここでは `noOwnReview` をわざと TRUE に
    // している。復元済みの経路はそれを無視するが、まさにそのことをこのフィクスチャで固定している —
    // 削除の許可が、復元済みの書き込みに影響してはならない。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          ...ledger,
          round: 7,
          reviewId: 100,
          commitId: 'b'.repeat(40),
          // The volume group belongs to round 7. This branch advances the
          // counter past it, so it must go the way the anchor and the age
          // reference go — kept, it would attribute this account's round-7
          // posting count to the foreign round that won recovery, and the
          // next compose would stamp it as `prevPosted`. The floor and the
          // fresh count qualify that volume, so they go with it: a posture
          // recorded for a round whose volume was deliberately discarded
          // qualifies nothing. The streak goes with them: with no `me` this
          // branch cannot tell this account's own measured RESET marker
          // from a stranger's, because a reset stamps no `churnRounds` at
          // all and the two are the same bytes here.
          // （volume グループはラウンド 7 のもの。このブランチはカウンタをその先へ進めるので、アンカーや
          // 経過時間の基準と同じく捨てなければならない。残すと、このアカウントのラウンド 7 の投稿数を
          // 復元で勝った他アカウントのラウンドのものとみなし、次の compose がそれを `prevPosted` として
          // 刻んでしまう。floor と fresh はその volume を修飾する値なので一緒に捨てる。意図的に捨てた
          // volume のラウンドについて記録された posture は何も修飾しない。streak も一緒に捨てる。
          // `me` が無いとこのブランチは、このアカウント自身の計測済み「リセット」マーカーと他人の
          // マーカーを区別できない。リセットは `churnRounds` をまったく刻まないので、ここでは両者は
          // 同じバイト列になるからだ。）
          posted: 4,
          prevPosted: 2,
          fresh: 3,
          floor: 'c',
          churnRounds: 2,
          // The flat streak rides the same shed: an anonymous advance must
          // not carry EITHER streak into the rebuilt file (pinned by the
          // whole-object equality below).
          // （flat の streak も同じ除去に乗る。匿名の前進は、どちらの streak も再構築ファイルに
          // 持ち込んではならない（下のオブジェクト全体の一致比較で固定している）。）
          flatRounds: 2,
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 8,
            findings: [{ id: 'R8-1', sev: 'S', file: 'x.ts', title: 'theirs' }],
            sha: 'attacker00112233',
          },
          commitId: 'c'.repeat(40),
          reviewId: 200,
          foreign: false,
          merged: false,
        },
        { noOwnReview: true, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      // The streak goes with the volume, and this assertion is the reversal
      // of an earlier one that kept it. The keeping argument was that a
      // carried streak arms nothing early because filing still needs THIS
      // round's own above-bar census — true that it is only USED where a
      // measured round finds it, but not that it is still TRUE there.
      // Probed: a below-bar round resets by stamping NO `churnRounds`, so
      // during an identity blip this account's own reset marker walks as
      // foreign and is indistinguishable from a stranger's; carried, the
      // reset never reaches the file, one later above-bar census reads a
      // stale 2, reaches 3 and files the blocker a round early — its body
      // claiming three counted rounds where one has passed.
      //
      // Dropping costs the outage only: the own marker stays on the pull
      // request, and the next identity-KNOWN recovery re-establishes the
      // true streak through the union. Late, never early, is the only
      // direction a blocker may fail in.
      //
      // 日本語
      // streak は volume と一緒に捨てる。このアサーションは、以前それを残していたアサーションを
      // 反転させたもの。残す側の論拠は「引き継いだ streak は何も早く作動させない。提出には依然
      // このラウンド自身の閾値超え集計が必要だから」だった。計測したラウンドが見つけた場所でしか
      // 「使われない」のは正しいが、そこで依然「正しい」ことまでは言えない。検証すると: 閾値未満の
      // ラウンドは `churnRounds` を「刻まない」ことでリセットするので、ID 照会の一時的な不調の間、
      // このアカウント自身のリセットマーカーは他アカウント扱いで走査され、他人のものと区別できない。
      // 引き継ぐとリセットはファイルに届かず、後で閾値超えの集計が 1 回あると古い 2 を読んで 3 に達し、
      // 1 ラウンド早くブロッカーを出してしまう — 本文には 1 ラウンドしか経っていないのに「3 ラウンド
      // 数えた」と書いて。
      //
      // 捨てる代償は障害の間だけ。自マーカーは PR に残り、次の ID 既知の復元が和集合を通じて本当の
      // streak を再確立する。ブロッカーが失敗してよい方向は「遅い」だけで、「早い」は決して許されない。
      expect(written).toEqual({
        v: 1,
        round: 8,
        findings: ledger.findings,
        reviewId: 200,
        // The counter is the one fact this write adopts unvouched (#10136
        // R24-1), and the plan-time posture reads it — so it says so.
        // （カウンタはこの書き込みが保証なしに採用する唯一の事実（#10136 R24-1）で、計画時の
        // posture がそれを読む。だからそのことを明示する。）
        roundAdoptedAnonymously: true,
      });
      // …and the reader that buys less review WORK off the counter refuses
      // it: round 8 is past the schedule, so only the stamp keeps it out.
      // （…そしてカウンタを根拠にレビュー作業を「減らす」読み手はそれを拒否する。ラウンド 8 は
      // スケジュールを過ぎているので、それを締め出しているのはこの刻印だけ。）
      // 【補足】resolveCriticalPosture()（lib/posture.ts）はラウンド数に応じて Critical 指摘の扱いを
      // 緩める判断をする。匿名で採用したラウンドでは緩めない（null を返す）ことを確認している。
      expect(resolveCriticalPosture({ sideLedger: written })).toBeNull();
      expect(written.churnRounds).toBeUndefined();
      expect(written.sha).toBeUndefined();
      expect(written.commitId).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("carries the file's streak when NO own marker was read", () => {
    // R10-1. A foreign winner at a higher round replaces the file wholesale
    // under a known identity. If the own marker left the walk — deleted,
    // edited until it stops parsing, or missed by a short page — the union
    // has nothing to restore, the recovered ledger carries no churn, and the
    // write used to drop the file's standing streak. `prevLedgerFacts` then
    // read 0, one above-bar census restarted at 1 (below CHURN_STREAK_TO_FILE),
    // and each recurrence re-zeroed it, keeping the blocker unreachable on
    // exactly the churning pull requests it exists for.
    //
    // 日本語
    // R10-1。より高いラウンドの他アカウント勝者は、ID 既知の下でファイルを丸ごと置き換える。自マーカーが
    // 走査から外れていた — 削除された、解析できなくなるまで編集された、短いページで取りこぼされた —
    // 場合、和集合には戻すものがなく、復元した台帳は churn を持たず、以前の書き込みはファイルの継続中の
    // streak を捨てていた。すると `prevLedgerFacts` は 0 を読み、閾値超えの集計 1 回で 1 から再開
    // （CHURN_STREAK_TO_FILE 未満）、再発のたびにまたゼロに戻り、まさにブロッカーが必要な churn し続ける
    // PR でブロッカーに届かなくなっていた。
    // 【補足】ownMarkerRead: false（自マーカーを読めなかった）なら、ファイル側の churnRounds=2 を引き継ぐ。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({ v: 1, round: 3, findings: [], churnRounds: 2 }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 5,
            findings: [{ id: 'R5-1', sev: 'S', file: 'a.ts', title: 'theirs' }],
          },
          commitId: null,
          reviewId: 77,
          foreign: true,
          merged: false,
          ownMarkerRead: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(5);
      expect(written.churnRounds).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does NOT resurrect a streak the own marker actually reset', () => {
    // The other side of the same carry, and the one that makes it safe to
    // have. A below-bar round resets by stamping NO `churnRounds`, so "the
    // recovered ledger carries no churn" is ALSO what an authoritative reset
    // looks like. Keyed on the absence alone, the carry above would put the
    // reset streak straight back and the blocker would file on a pull
    // request that had converged — the failure direction this mechanism must
    // never take. `ownMarkerRead` is what parts the two: read, the own
    // marker has spoken in whichever direction; not read, nothing said
    // reset.
    //
    // 日本語
    // 同じ引き継ぎの反対側で、引き継ぎを安全なものにしている側。閾値未満のラウンドは `churnRounds` を
    // 「刻まない」ことでリセットするので、「復元した台帳が churn を持たない」は、正規のリセットの
    // 見た目でもある。不在だけで判定すると、上の引き継ぎはリセットされた streak をそのまま戻し、収束した
    // PR にブロッカーが出てしまう — この仕組みが決して取ってはならない失敗方向。両者を分けるのが
    // `ownMarkerRead`: 読めたなら自マーカーがどちらの方向にせよ意思表示している。読めなかったなら、
    // リセットを告げたものは何もない。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          v: 1,
          round: 3,
          findings: [],
          churnRounds: 2,
          flatRounds: 2,
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 5,
            findings: [{ id: 'R5-1', sev: 'S', file: 'a.ts', title: 'theirs' }],
          },
          commitId: null,
          reviewId: 77,
          foreign: true,
          merged: false,
          ownMarkerRead: true,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.churnRounds).toBeUndefined();
      // The flat term must not leak past the `ownMarkerRead === false`
      // guard either: resurrected here, a stale latched value (>= bar)
      // re-engages the floor with no measurement at all.
      // （flat の項も `ownMarkerRead === false` のガードを越えて漏れてはならない。ここで復活させると、
      // 古いラッチ値（閾値以上）が何の計測もなしに floor を再作動させる。）
      expect(written.flatRounds).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the carried streak through the ledger reader, not verbatim', () => {
    // This carry is the only path where bytes from the side file survive a
    // write instead of being replaced by it, so a hand-edited or
    // half-written file must not put a shape into the next file that the
    // serializer would never have emitted. A string streak is not a streak,
    // and the marker omits a zero, so a zero must not be written back.
    //
    // 日本語
    // この引き継ぎは、サイドファイルのバイトが書き込みで置き換えられずに生き残る唯一の経路。だから
    // 手で編集されたファイルや書きかけのファイルが、シリアライザなら決して出力しない形を次のファイルに
    // 持ち込んではならない。文字列の streak は streak ではなく、マーカーはゼロを省略するので、ゼロを
    // 書き戻してもいけない。
    // 【補足】carry() ヘルパーは「既存ファイルに任意の値を書く → ownMarkerRead: false で round 5 を
    // 永続化 → 書かれた JSON を返す」を 1 回で行う。不正値（文字列・小数・負数・0）は捨てられ、
    // 正の整数は残り、ラウンドより大きい値は round（5）に切り詰め（clamp）られることを確認する。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    const carry = (over: Record<string, unknown>) => {
      writeFileSync(
        side,
        JSON.stringify({ v: 1, round: 3, findings: [], ...over }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: { v: 1, round: 5, findings: [] },
          commitId: null,
          reviewId: 77,
          foreign: true,
          merged: false,
          ownMarkerRead: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      return JSON.parse(readFileSync(side, 'utf8'));
    };
    try {
      expect(carry({ churnRounds: '9999' }).churnRounds).toBeUndefined();
      expect(carry({ churnRounds: 2.5 }).churnRounds).toBeUndefined();
      expect(carry({ churnRounds: -1 }).churnRounds).toBeUndefined();
      expect(carry({ churnRounds: 0 }).churnRounds).toBeUndefined();
      expect(carry({ churnRounds: 2 }).churnRounds).toBe(2);
      // Clamped to the round it is written beside — the write side of the
      // clamp `prevLedgerFacts` applies on read, so a planted streak a
      // wholesale overwrite used to discard cannot now ride past its round.
      // （隣に書かれるラウンドで切り詰める。`prevLedgerFacts` が読み込み時に行う clamp の書き込み側版で、
      // 以前は丸ごと上書きで捨てられていた仕込みの streak が、今度はラウンドを超えて乗り越えられない。）
      expect(carry({ churnRounds: 9999 }).churnRounds).toBe(5);
      // The floor trigger's streak rides the same carry, through the same
      // reader, with the same clamp — a planted `flatRounds` cannot engage
      // the floor off rounds the pull request never ran either.
      // （floor トリガーの streak も同じ引き継ぎ・同じ読み取り・同じ clamp を通る。仕込まれた
      // `flatRounds` も、PR が実行していないラウンドを根拠に floor を作動させられない。）
      expect(carry({ flatRounds: '2' }).flatRounds).toBeUndefined();
      expect(carry({ flatRounds: 0 }).flatRounds).toBeUndefined();
      expect(carry({ flatRounds: 2 }).flatRounds).toBe(2);
      expect(carry({ flatRounds: 9999 }).flatRounds).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins the churn group at its two members, so the carry stays complete', () => {
    // The carry above reads each decision-bearing member by name because a
    // spread would carry a member added later without that site deciding it
    // should. If the group grows past these two, that site carries part of
    // a group and silently drops the rest — the exact drift the volume
    // group's own comment records for `floor`, shed at one seam and kept at
    // the other. Nothing else would redden, so this does.
    //
    // 日本語
    // 上の引き継ぎは、判断に関わる各メンバーを名前で読む。スプレッド（`...`）にすると、後から追加された
    // メンバーまで、その箇所が引き継ぐべきか判断しないまま運ばれてしまうからだ。グループが 2 つを超えて
    // 増えると、その箇所はグループの一部だけを運び、残りを黙って落とす — volume グループ自身の
    // コメントが `floor` について記録しているずれ（ある継ぎ目では捨て、別の継ぎ目では残した）と
    // 同じ。他に赤くなるものがないので、このテストが赤くなる。
    // 【補足】CHURN_FIELDS は `as const` の読み取り専用タプルなので、スプレッドで普通の配列にしてから比較。
    expect([...CHURN_FIELDS]).toEqual(['churnRounds', 'flatRounds']);
  });

  it('treats an UNSET ownMarkerRead as read — the fail-safe direction', () => {
    // The field is optional so existing call sites and fixtures keep
    // compiling. Absent, it must read as "was read" — no carry, streak
    // restarts, blocker files LATE. Defaulting the other way would let any
    // caller that never learned about the field resurrect reset streaks
    // silently, which is the early-filing direction.
    //
    // 日本語
    // このフィールドは、既存の呼び出し箇所とフィクスチャがコンパイルし続けられるよう省略可能（optional）に
    // なっている。未指定なら「読んだ」と解釈しなければならない — 引き継がず、streak は再開し、
    // ブロッカーは「遅く」出る。逆向きのデフォルトにすると、このフィールドを知らない呼び出し元が
    // リセットされた streak を黙って復活させられる。それは「早く出す」方向の失敗だ。
    // 【補足】TypeScript の `ownMarkerRead?: boolean` は未指定だと undefined になる。実装は
    // `=== false` のときだけ引き継ぐことで、undefined を安全側（読んだ扱い）に倒している。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          v: 1,
          round: 3,
          findings: [],
          churnRounds: 2,
          flatRounds: 2,
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: { v: 1, round: 5, findings: [] },
          commitId: null,
          reviewId: 77,
          foreign: true,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.churnRounds).toBeUndefined();
      expect(written.flatRounds).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports ownMarkerRead false when the own review will not parse', () => {
    // Scenario B of R10-1, through the real walk: the own review is present
    // (so `sawOwnReview` is true) but its marker no longer parses, so no own
    // marker was READ. The two flags must not be conflated — `sawOwnReview`
    // would say "own review exists" and send the write down the
    // authoritative path with nothing authoritative in hand.
    //
    // 日本語
    // R10-1 のシナリオ B を本物の走査（recoverLedger）で確認する。自レビューは存在する（だから
    // `sawOwnReview` は true）が、そのマーカーはもう解析できないので、自マーカーは「読まれて」いない。
    // 2 つのフラグを混同してはならない — `sawOwnReview` を使うと「自レビューがある」と判断し、
    // 正規の情報を何も持たないまま、書き込みを正規の経路に送ってしまう。
    const { recovered, sawOwnReview } = recoverLedger(
      [
        {
          id: 1,
          user: { login: 'bot' },
          submitted_at: '2026-01-01T00:00:00Z',
          body: 'own review, marker corrupted <!-- qwen-review-ledger {nope -->',
        },
        {
          id: 2,
          user: { login: 'stranger' },
          submitted_at: '2026-01-02T00:00:00Z',
          body:
            '<!-- qwen-review-ledger {"v":1,"round":4,' +
            '"findings":[{"id":"R4-1","sev":"S","file":"a.ts","title":"t"}]} -->',
        },
      ],
      'bot',
    );
    expect(sawOwnReview).toBe(true);
    expect(recovered?.ownMarkerRead).toBe(false);
    expect(recovered?.foreign).toBe(true);
  });

  // 【補足】上のテストの対になるケース。自マーカーが正常に解析できれば、勝者が他アカウント
  // （round 4 の stranger）でも ownMarkerRead は true になる。
  it('reports ownMarkerRead true when an own marker parsed', () => {
    const { recovered } = recoverLedger(
      [
        {
          id: 1,
          user: { login: 'bot' },
          submitted_at: '2026-01-01T00:00:00Z',
          body: '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[]} -->',
        },
        {
          id: 2,
          user: { login: 'stranger' },
          submitted_at: '2026-01-02T00:00:00Z',
          body: '<!-- qwen-review-ledger {"v":1,"round":4,"findings":[]} -->',
        },
      ],
      'bot',
    );
    expect(recovered?.ownMarkerRead).toBe(true);
  });

  it('an ANONYMOUS recovery with no existing file still writes whole', () => {
    // Production shape: without a `me` every marker walks as foreign, this
    // account's own included, so the recorded provenance must be "unknown"
    // rather than "another account's".
    // Nothing to protect: a machine with no side file gains round context
    // from the write, and the list it gains is exactly what a healthy
    // foreign-only recovery would have handed it — THEIR claims, no anchor.
    //
    // 日本語
    // 本番での形: `me` が無いとこのアカウント自身のものも含め全マーカーが他アカウント扱いで走査される
    // ので、記録する来歴は「他アカウントのもの」ではなく「不明」でなければならない。
    // 守るものはない: サイドファイルの無いマシンはこの書き込みでラウンドの文脈を得て、得るリストは
    // 健全な他アカウントのみの復元が渡したであろうものそのもの — 彼らの主張で、アンカーなし。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: {
            ...ledger,
            round: 4,
            posted: 7,
            prevPosted: 3,
            fresh: 4,
            floor: 'c',
            // Recovery cannot hand this branch a streak today (with no `me`
            // every marker is foreign and the strip fires), so the fixture
            // supplies one deliberately: the assertion below is about THIS
            // seam shedding it, and over a churn-free fixture it would hold
            // vacuously and pin nothing. The flat streak rides the same
            // group and is planted for the same reason.
            // （現状の復元はこのブランチに streak を渡せない（`me` が無いと全マーカーが foreign で
            // 剥がしが効く）ので、フィクスチャがわざと用意する。下のアサーションは「この」継ぎ目が
            // それを捨てることについてのもので、churn の無いフィクスチャでは空振りで通り、何も固定
            // しない。flat の streak も同じグループに乗るので、同じ理由で仕込んでいる。）
            churnRounds: 4,
            flatRounds: 4,
          },
          commitId: null,
          reviewId: 40,
          // What recovery actually hands this branch anonymously.
          // （匿名時に復元が実際にこのブランチへ渡す値。）
          foreign: true,
          merged: true,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(4);
      expect(written.findings).toEqual(ledger.findings);
      // An unknown identity is not a foreign author: recorded `true`, the
      // next round publishes the foreign caveat about a marker this account
      // may well have posted.
      // （不明な ID は他アカウントの作者ではない。`true` と記録すると、次のラウンドは、このアカウントが
      // 投稿したかもしれないマーカーについて「他アカウント由来」の注記を公開してしまう。）
      expect(written.foreign).toBe(false);
      expect(written.merged).toBe(false);
      // ...but it cannot VOUCH for the volume either. Without a `me` every
      // marker walks as foreign, so the upstream strip never fires and any
      // marker inside the headroom wins — kept, a stranger's counts become
      // this loop's baseline and are stamped into the next own marker.
      // （…しかし volume を保証することもできない。`me` が無いと全マーカーが他アカウント扱いになり、
      // 上流の剥がしは効かず、ヘッドルーム内のどのマーカーでも勝てる。残すと他人の数値がこのループの
      // 基準値になり、次の自マーカーに刻まれてしまう。）
      expect(written.posted).toBeUndefined();
      expect(written.prevPosted).toBeUndefined();
      expect(written.fresh).toBeUndefined();
      expect(written.floor).toBeUndefined();
      // ...and the streak goes with them. This is the one path that writes a
      // whole recovered ledger to the file, so if the recovery-seam strip
      // ever loosened, a stranger's streak would land here intact and arm
      // the non-convergence blocker off someone else's count — or latch the
      // floor off someone else's flat streak. The seam defends itself
      // rather than trusting that invariant to hold forever.
      // （…そして streak も一緒に捨てる。ここは復元した台帳を丸ごとファイルに書く唯一の経路なので、
      // 復元の継ぎ目での剥がしがいつか緩むと、他人の streak がそのままここに着地し、他人のカウントで
      // non-convergence ブロッカーを作動させる — あるいは他人の flat streak で floor をラッチする。
      // この継ぎ目は、その不変条件が永遠に成り立つことを信用せず自分で身を守る。）
      expect(written.churnRounds).toBeUndefined();
      expect(written.flatRounds).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an ANONYMOUS whole-write records the adoption machine-readably', () => {
    // The anonymous whole-write adopts a stranger's list `foreign: false`
    // — right for the disclosure caveat (an UNKNOWN identity is not a
    // foreign author) — but compose-review's closure mint is a second
    // consumer of that stamp and cannot tell the adopted list from this
    // account's own. The flag is the record the mint's honesty leg reads,
    // and it rides only on this branch: this is the one write where the
    // adoption happened.
    //
    // 日本語
    // 匿名の丸ごと書き込みは、他人のリストを `foreign: false` で採用する — 開示の注記としては正しい
    // （「不明な」ID は他アカウントの作者ではない）。しかし compose-review の closure 生成はその刻印の
    // 2 番目の利用者で、採用されたリストとこのアカウント自身のものを区別できない。このフラグ
    // （anonymousAdoption）は closure 生成の誠実性チェックが読む記録で、このブランチでだけ付く。
    // 採用が起きたのはこの書き込みだけだからだ。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, round: 4 },
          commitId: null,
          reviewId: 40,
          foreign: true,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.anonymousAdoption).toBe(true);
      expect(written.foreign).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an identity-known write clears the adoption flag — an anonymous advance keeps it', () => {
    // The flag describes the list the file carries. An identity-KNOWN
    // recovery replaces the file with a list the union vouched — the
    // adoption is over, the flag must not ride along. An anonymous
    // counter-advance keeps the file's findings verbatim, so the flag
    // describing them sticks exactly like `foreign` does.
    //
    // 日本語
    // このフラグはファイルが持つリストを説明するもの。ID「既知」の復元は、和集合が保証したリストで
    // ファイルを置き換えるので、採用状態は終わり、フラグを持ち越してはならない。匿名のカウンタ前進は
    // ファイルの指摘をそのまま保つので、それを説明するフラグも `foreign` と全く同じように残る。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          ...ledger,
          round: 5,
          reviewId: 50,
          foreign: false,
          merged: false,
          anonymousAdoption: true,
        }),
      );
      // Anonymous higher round: the kept list is still the adopted one.
      // （匿名でより高いラウンド: 保たれたリストは依然として採用されたもの。）
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 6,
            findings: [{ id: 'R6-1', sev: 'S', file: 'x.ts', title: 'theirs' }],
          },
          commitId: null,
          reviewId: 60,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).anonymousAdoption).toBe(
        true,
      );
      // Identity-known recovery: the union vouches the list again.
      // （ID 既知の復元: 和集合が再びリストを保証する。）
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 7,
            findings: [{ id: 'R7-1', sev: 'S', file: 'own.ts', title: 'own' }],
          },
          commitId: null,
          reviewId: 70,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      expect(
        JSON.parse(readFileSync(side, 'utf8')).anonymousAdoption,
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an anonymous advance stamps the adopted COUNTER — a vouched whole write clears it (#10136 R24-1)', () => {
    // The counter-advance keeps this account's own list, so neither LIST
    // flag moves — but the round number it writes may be a stranger's as
    // far as this run can tell, and the plan-time posture buys less review
    // work off that number. The stamp is what the posture reader refuses
    // on; an identity-KNOWN recovery rebuilds the file from a vouched
    // ledger and must not carry it.
    //
    // 日本語
    // カウンタ前進はこのアカウント自身のリストを保つので、どちらの「リスト」フラグも動かない。しかし
    // 書き込むラウンド番号は、この実行に分かる限り他人のものかもしれず、計画時の posture はその番号を
    // 根拠にレビュー作業を減らす。刻印（roundAdoptedAnonymously）は posture の読み手が拒否する根拠になる。
    // ID「既知」の復元は保証された台帳からファイルを作り直すので、刻印を持ち越してはならない。
    // 【補足】前半: 匿名で round 3→8 に前進 → resolveCriticalPosture() は null（緩めない）。
    // 後半: ID 既知で round 9 を書く → 刻印が消え、posture は 'round'（ラウンド数に基づく緩和）になる。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({
          ...ledger,
          round: 3,
          reviewId: 30,
          foreign: false,
          merged: false,
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 8,
            findings: [{ id: 'R8-1', sev: 'S', file: 'x.ts', title: 'theirs' }],
          },
          commitId: null,
          reviewId: 80,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: false },
      );
      const advanced = JSON.parse(readFileSync(side, 'utf8'));
      expect(advanced.round).toBe(8);
      expect(advanced.findings).toEqual(ledger.findings);
      expect(advanced.foreign).toBe(false);
      expect(advanced.anonymousAdoption).toBeUndefined();
      expect(advanced.roundAdoptedAnonymously).toBe(true);
      expect(resolveCriticalPosture({ sideLedger: advanced })).toBeNull();

      // An identity-known recovery of this account's own later round.
      // （このアカウント自身の、より後のラウンドを ID 既知で復元する。）
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 9,
            findings: [{ id: 'R9-1', sev: 'S', file: 'own.ts', title: 'own' }],
          },
          commitId: null,
          reviewId: 90,
          foreign: false,
          merged: false,
        },
        { noOwnReview: false, identityKnown: true },
      );
      const vouched = JSON.parse(readFileSync(side, 'utf8'));
      expect(vouched.round).toBe(9);
      expect(vouched.roundAdoptedAnonymously).toBeUndefined();
      expect(resolveCriticalPosture({ sideLedger: vouched })).toBe('round');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the src0 baseline through the recovered write', () => {
    // compose-review's approach signal reads src0 from this side file; this
    // writer is the joint in the marker→parse→persist→read chain the
    // compose tests cannot reach (they write the file directly).
    //
    // 日本語
    // compose-review の接近（approach）シグナルはこのサイドファイルから src0 を読む。この書き手は、
    // マーカー→解析→永続化→読み込みの連鎖の中で compose のテストからは届かない継ぎ目（compose の
    // テストはファイルを直接書く）。
    // 【補足】src0 は、最初に記録したラウンド時点のソース差分の行数（lib/ledger.ts の Ledger.src0）。
    // 測り直さずに持ち越すベースラインで、変更が累積でどれだけ膨らんだかを見るために使う。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      persistRecoveredLedger(
        side,
        {
          ledger: { ...ledger, src0: 228 },
          commitId: 'a'.repeat(40),
          reviewId: 42,
          foreign: false,
          merged: false,
        },
        { noOwnReview: true, identityKnown: true },
      );
      expect(JSON.parse(readFileSync(side, 'utf8')).src0).toBe(228);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the src0 baseline across an anonymous higher-round advance', () => {
    // The advance rebuilds the file by explicit field selection (existing
    // minus sha/commitId, plus the new round and review id) — a swap to
    // named fields there must not drop the baseline compose-review reads
    // next round.
    //
    // 日本語
    // 前進は明示的なフィールド選択でファイルを作り直す（既存の内容から sha/commitId を除き、新しい
    // ラウンドとレビュー ID を足す）。そこを名前付きフィールドの列挙に切り替えても、compose-review が
    // 次ラウンドで読む基準値を落としてはならない。
    const dir = mkdtempSync(join(tmpdir(), 'prev-ledger-'));
    const side = join(dir, 'side.json');
    try {
      writeFileSync(
        side,
        JSON.stringify({ ...ledger, round: 7, reviewId: 100, src0: 228 }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 8,
            findings: [{ id: 'R8-1', sev: 'S', file: 'x.ts', title: 'theirs' }],
          },
          commitId: 'c'.repeat(40),
          reviewId: 200,
          foreign: false,
          merged: false,
        },
        { noOwnReview: true, identityKnown: false },
      );
      const written = JSON.parse(readFileSync(side, 'utf8'));
      expect(written.round).toBe(8);
      expect(written.src0).toBe(228);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// 【補足】persistedAnchorSha() は、サイドファイルに「実際に残っている」アンカー sha を読み戻す関数。
// 復元した台帳の sha ではなくディスク上の sha を見るのは、ラウンドを下げないガードによって
// ファイルが今回の復元結果と異なる場合があるため。
describe('persistedAnchorSha', () => {
  // 【補足】一時ディレクトリを作るファクトリ関数。各テストで呼び、finally で削除する。
  const dir = () => mkdtempSync(join(tmpdir(), 'persisted-anchor-'));

  it('reads back what the never-lower-round guard actually KEPT', () => {
    // The seam the section's verdict rules on. A run whose recovery walk came
    // back short leaves a higher-round file in place; the verdict must be
    // about THAT sha, because it is the one Step 1 passes. Inferring it from
    // the recovered ledger — the shape before this read existed — is how a
    // HOLDS about sha X got obeyed against sha Y.
    //
    // 日本語
    // セクションの判定が対象にする継ぎ目。復元の走査が欠けて返った実行は、より高いラウンドのファイルを
    // そのまま残す。判定はその sha についてでなければならない。Step 1 が渡すのはそれだからだ。
    // 復元した台帳から推論する（この読み込みが存在する前の形）と、sha X についての HOLDS（維持）判定が
    // sha Y に対して適用されてしまった。
    // 【補足】既存ファイル round 6（sha ffff...）に round 5（sha aaaa...）を永続化 → ガードで書かれず、
    // persistedAnchorSha は round 6 の sha を返す。`as unknown as Parameters<...>[1]` は、
    // 意図的に型と少し違う形（author あり、merged なし）を渡すための二段キャスト。
    const d = dir();
    try {
      const side = join(d, 'prev-ledger.json');
      writeFileSync(
        side,
        JSON.stringify({
          v: 1,
          round: 6,
          findings: [],
          sha: 'ffff1111ffff1111',
          reviewId: 99,
        }),
      );
      persistRecoveredLedger(
        side,
        {
          ledger: {
            v: 1,
            round: 5,
            findings: [{ id: 'R5-1', sev: 'C', file: 'a.ts', title: 't' }],
            sha: 'aaaa2222aaaa2222',
          },
          commitId: 'c',
          reviewId: 1,
          foreign: false,
          author: null,
        } as unknown as Parameters<typeof persistRecoveredLedger>[1],
        { noOwnReview: false, identityKnown: true },
      );
      // The guard kept round 6 — so the anchor on disk is round 6's, not the
      // round-5 one this run recovered.
      // （ガードはラウンド 6 を残した。だからディスク上のアンカーは、今回復元したラウンド 5 のものでは
      // なくラウンド 6 のもの。）
      expect(persistedAnchorSha(side)).toBe('ffff1111ffff1111');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('answers null for absent, unparseable, and anchor-less files', () => {
    // Each leaves the ruling to the recovered ledger alone rather than
    // inventing a disagreement out of a file that says nothing.
    // （どれも、何も語らないファイルから食い違いをでっち上げず、判定を復元した台帳だけに委ねる。）
    // 【補足】確認する 4 パターン: ファイルなし / JSON が途中で切れている / sha キーなし / sha が空文字。
    const d = dir();
    try {
      expect(persistedAnchorSha(join(d, 'nope.json'))).toBeNull();
      const broken = join(d, 'broken.json');
      writeFileSync(broken, '{"sha": "trunc');
      expect(persistedAnchorSha(broken)).toBeNull();
      const noSha = join(d, 'no-sha.json');
      writeFileSync(noSha, JSON.stringify({ v: 1, round: 2, findings: [] }));
      expect(persistedAnchorSha(noSha)).toBeNull();
      const emptySha = join(d, 'empty-sha.json');
      writeFileSync(emptySha, JSON.stringify({ v: 1, round: 2, sha: '' }));
      expect(persistedAnchorSha(emptySha)).toBeNull();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});
