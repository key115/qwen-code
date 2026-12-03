/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The marker rides inside a posted review body — another account's writable
// surface — so the parse half is tested as an untrusted-input boundary: every
// malformation contributes nothing, and nothing throws.
//
// 日本語
// マーカーは投稿されたレビュー本文 — 他のアカウントが書き込める面 — の中に入って運ばれるので、解析側は
// 信頼できない入力の境界としてテストする: どんな不正な形も何も寄与せず、何も例外を投げない。
//
// 【補足】このファイルの役割: ledger.ts の台帳（ラウンドをまたぐ指摘の一覧）の直列化 serializeLedger()、
// 解析 parseLedger()、除去 stripLedgerMarker()、および ID 検証（isLedgerFinding / LEDGER_ID_READBACK /
// readClaim / canonicalLedgerId）などの単体テスト。台帳はレビュー本文に
// `<!-- qwen-review-ledger {...} -->` という HTML コメントとして埋め込まれ、次のラウンドの pr-context.ts が復元する。
// 主な検証観点:
// 1. 往復（round-trip）: 書いたものが同じ形で読み戻せること
// 2. 上限: 件数・バイト数・各フィールド長を書き込み側と読み込み側の両方で制限し、落とした件数を dropped で申告すること
// 3. 増分レビューのアンカー（sha と model の組）: 作業リストが欠けたら範囲を保証しないよう、アンカーを落とすこと
// 4. 改ざん・不正形式: 例外にせず、そのエントリ／フィールドだけを捨てること（fail-quiet）

import { describe, it, expect } from 'vitest';
import {
  serializeLedger,
  parseLedger,
  stripLedgerMarker,
  LEDGER_ID_READBACK,
  LEDGER_MAX_FINDINGS,
  LEDGER_MAX_FILE,
  LEDGER_MAX_TITLE,
  LEDGER_MAX_BYTES,
  LEDGER_MAX_MODEL,
  LEDGER_MAX_ROUND,
  LEDGER_MAX_VOLUME,
  LEDGER_MAX_ID,
  LEDGER_MAX_CLOSED,
  LEDGER_ID_SHAPE,
  LEDGER_MAX_REC_CODES,
  LEDGER_MAX_REC_CODE,
  axesOf,
  readClaim,
  isLedgerFinding,
  normalizeLedgerFinding,
  type Ledger,
  type LedgerFinding,
  canonicalLedgerId,
} from './ledger.js';

// 【補足】往復テストなどで使う最小限の台帳の見本。sev は重大度（'C' = Critical、'S' = Suggestion）。
const LEDGER: Ledger = {
  v: 1,
  round: 2,
  findings: [
    { id: 'R2-1', sev: 'C', file: 'src/a.ts', line: 10, title: 'off by one' },
    { id: 'R2-2', sev: 'S', file: 'src/b.ts', title: 'untested guard' },
  ],
};

describe('ledger marker', () => {
  it('caps the WHOLE marker, not just each field, and says what it dropped', () => {
    // The per-field caps leave the total unbounded: fifty findings at full
    // width serialize to ~17,000 characters, four times the largest review
    // body this pipeline has ever posted (measured: n=66, max 3,925). The
    // marker is billed as a footnote; this is what makes it one.
    // フィールドごとの上限だけでは合計が無制限になる: 最大幅の指摘 50 件は約 17,000 文字に直列化され、これはこのパイプラインが
    // これまでに投稿した最大のレビュー本文の 4 倍にあたる（測定: n=66、最大 3,925）。マーカーは脚注だと説明されており、
    // それを本当に脚注に収めるのがこの上限である。
    const wide = {
      v: 1 as const,
      round: 9,
      findings: Array.from({ length: LEDGER_MAX_FINDINGS }, (_, i) => ({
        id: `R9-${i}`,
        sev: 'C' as const,
        file: 'p/'.repeat(100).slice(0, LEDGER_MAX_FILE),
        line: 99999,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      })),
    };
    const marker = serializeLedger(wide);
    expect(marker.length).toBeLessThanOrEqual(LEDGER_MAX_BYTES);
    const back = parseLedger(`review body\n\n${marker}`);
    // Nothing is lost silently: what was kept plus what was dropped is what
    // went in, and `dropped` is what tells the next round the list is partial.
    // 何も黙って失われない: 残したものと落としたものの合計が入力と一致し、`dropped` が次のラウンドに一覧が部分的であることを伝える。
    expect(back!.findings.length + back!.dropped!).toBe(LEDGER_MAX_FINDINGS);
    expect(back!.dropped).toBeGreaterThan(0);
  });

  it('counts BOTH caps as dropped, not just the byte one', () => {
    // `LEDGER_MAX_FINDINGS` truncates before the byte cap ever runs. Measuring
    // `dropped` against the already-sliced list made it under-report by
    // exactly that share: 51 in, 24 kept, and it said 26 missing. The number
    // the next round reads has to be the number that went missing.
    // `LEDGER_MAX_FINDINGS` はバイト上限が働く前に切り詰める。すでに切り詰めた一覧に対して `dropped` を測ると、
    // ちょうどその分だけ少なく報告していた: 51 件を入れて 24 件残り、欠けたのは 26 件と申告した。次のラウンドが読む数は、
    // 実際に欠けた数でなければならない。
    const mk = (n: number, wide: boolean) => ({
      v: 1 as const,
      round: 2,
      findings: Array.from({ length: n }, (_, i) => ({
        id: `R2-${i}`,
        sev: 'S' as const,
        file: wide ? 'p/'.repeat(100).slice(0, LEDGER_MAX_FILE) : 'a.ts',
        line: i,
        title: wide ? 'x'.repeat(LEDGER_MAX_TITLE) : 't',
      })),
    });
    // count cap only, byte cap only, both at once, and neither
    // 件数上限のみ、バイト上限のみ、両方同時、どちらもなし、の 4 通り
    for (const [n, wide] of [
      [LEDGER_MAX_FINDINGS + 1, false],
      [LEDGER_MAX_FINDINGS, true],
      [LEDGER_MAX_FINDINGS + 1, true],
      [3, false],
    ] as Array<[number, boolean]>) {
      const back = parseLedger(serializeLedger(mk(n, wide)))!;
      expect(back.findings.length + (back.dropped ?? 0)).toBe(n);
    }
  });

  it('leaves a realistic ledger whole — the cap is a bound, not a budget to spend', () => {
    // Fifty findings at realistic widths still fit, so the truncation path is
    // reached only by a ledger no round has produced.
    // 現実的な幅の指摘 50 件なら収まるので、切り詰めの経路に到達するのはどのラウンドも生成したことのない台帳だけ。
    const realistic = {
      v: 1 as const,
      round: 2,
      findings: Array.from({ length: LEDGER_MAX_FINDINGS }, (_, i) => ({
        id: `R2-${i}`,
        sev: 'S' as const,
        file: 'packages/cli/src/commands/review/test-delta.ts',
        line: 123,
        title: 'the base rerun attributes nothing when it could not run',
      })),
    };
    const back = parseLedger(serializeLedger(realistic));
    expect(back!.findings).toHaveLength(LEDGER_MAX_FINDINGS);
    expect(back!.dropped).toBeUndefined();
  });

  // 【補足】基本の往復: 本文の後ろに付けたマーカーを parseLedger() で読むと、元の台帳と同じオブジェクトになる。
  it('round-trips through a posted body', () => {
    const body = `Reviewed. Suggestions inline.\n\n${serializeLedger(LEDGER)}`;
    expect(parseLedger(body)).toEqual(LEDGER);
  });

  it('round-trips the incremental anchor sha', () => {
    // The sha is the marker's second job: without it a fresh environment (CI,
    // another clone) recovers the work list but not "last reviewed at", and
    // the incremental range degrades to the full diff every time.
    // sha はマーカーの 2 つ目の役割: これがないと、新しい環境（CI、別のクローン）では作業リストは復元できても
    // 「最後にレビューした地点」は復元できず、増分の範囲が毎回差分全体に戻ってしまう。
    const anchored: Ledger = { ...LEDGER, sha: 'abc1234def567890' };
    const body = `Reviewed.\n\n${serializeLedger(anchored)}`;
    expect(parseLedger(body)).toEqual(anchored);
  });

  it('round-trips the anchor model beside the sha — incremental is a same-model contract', () => {
    // The cache pairs `lastCommitSha` with `lastModelId`; the marker's anchor
    // rode bare, so a round under another model that recovered it would scope
    // `sha..HEAD` past code the current model never reviewed.
    // キャッシュは `lastCommitSha` と `lastModelId` を組にしているが、マーカーのアンカーは単独で運ばれていたので、
    // 別のモデルのラウンドがそれを復元すると、現在のモデルが一度もレビューしていないコードを越えて `sha..HEAD` に範囲を絞ってしまった。
    const anchored: Ledger = {
      ...LEDGER,
      sha: 'abc1234def567890',
      model: 'qwen3.7-max',
    };
    expect(parseLedger(`Reviewed.\n\n${serializeLedger(anchored)}`)).toEqual(
      anchored,
    );
  });

  it('the model rides and falls WITH the anchor, on write and on read', () => {
    // A model naming no range qualifies nothing: the serializer withholds it
    // wherever it withholds the sha (fail-closed, truncated), and the parser
    // drops a hand-edited model whose sha did not survive.
    // 範囲を指さないモデルは何も限定しない: シリアライザーは sha を書かない場面（失敗側に倒す場合、切り詰めた場合）では
    // モデルも書かず、パーサーは sha が残らなかった手編集のモデルを捨てる。
    expect(serializeLedger({ ...LEDGER, model: 'qwen3.7-max' })).not.toContain(
      'model',
    );
    const truncated = serializeLedger({
      v: 1,
      round: 2,
      sha: 'abc1234def567890',
      model: 'qwen3.7-max',
      findings: Array.from({ length: LEDGER_MAX_FINDINGS + 1 }, (_, i) => ({
        id: `R2-${i}`,
        sev: 'C' as const,
        file: 'src/a.ts',
        title: 'x',
      })),
    });
    expect(parseLedger(truncated)!.model).toBeUndefined();
    for (const forged of [
      '<!-- qwen-review-ledger {"v":1,"round":1,"findings":[],"model":"qwen3.7-max"} -->',
      '<!-- qwen-review-ledger {"v":1,"round":1,"findings":[],"sha":"not hex","model":"qwen3.7-max"} -->',
    ]) {
      expect(parseLedger(forged)!.model).toBeUndefined();
    }
  });

  it('normalises the model on both sides — trimmed, WHOLE, never a non-string', () => {
    // The model rides whole or not at all: a truncated id is a prefix, and a
    // prefix can equal a DIFFERENT model's full id — the same-model gate
    // would then scope that other model past code it never reviewed
    // (probe-measured: a 75-char id recovered as its 64-char prefix compared
    // equal to the prefix's owner). On WRITE an over-cap model takes the
    // anchor pair with it; on READ an over-cap model is one the serializer
    // would never have written, so it drops — the gate reads the absence as
    // a mismatch — and the sha survives.
    // モデルは丸ごと運ぶか、まったく運ばないか: 切り詰めた ID は接頭辞であり、接頭辞は「別の」モデルの完全な ID と
    // 等しくなり得る — すると同一モデルの関門が、その別モデルがレビューしていないコードを越えて範囲を絞ってしまう
    // （調査で測定: 75 文字の ID を 64 文字の接頭辞として復元すると、その接頭辞を持つ別モデルと等しいと比較された）。
    // 書き込み時は上限を超えるモデルがアンカーの組ごと消え、読み込み時は上限を超えるモデルはシリアライザーが決して書かない
    // ものなので捨てられる — 関門はその不在を不一致と読む — そして sha は残る。
    const wide = serializeLedger({
      v: 1,
      round: 1,
      findings: [],
      sha: 'abc1234',
      model: `  ${'m'.repeat(LEDGER_MAX_MODEL + 1)}  `,
    });
    expect(wide).not.toContain('"model"');
    expect(wide).not.toContain('"sha"');
    const forged = parseLedger(
      `<!-- qwen-review-ledger {"v":1,"round":1,"findings":[],"sha":"abc1234","model":${JSON.stringify('x'.repeat(LEDGER_MAX_MODEL + 1))}} -->`,
    );
    expect(forged!.sha).toBe('abc1234');
    expect(forged!.model).toBeUndefined();
    // Exactly at the cap the identity rides whole — trimmed on both sides.
    // 上限ちょうどなら識別子は丸ごと運ばれる — 前後の空白は両側で取り除かれる。
    const full = serializeLedger({
      v: 1,
      round: 1,
      findings: [],
      sha: 'abc1234',
      model: `  ${'m'.repeat(LEDGER_MAX_MODEL)}  `,
    });
    const recovered = parseLedger(full)!;
    expect(recovered.model).toHaveLength(LEDGER_MAX_MODEL);
    expect(recovered.model).toBe('m'.repeat(LEDGER_MAX_MODEL));
    for (const model of ['', '   ', 42, null]) {
      const raw = `<!-- qwen-review-ledger {"v":1,"round":1,"findings":[],"sha":"abc1234","model":${JSON.stringify(model)}} -->`;
      expect(parseLedger(raw)!.model).toBeUndefined();
    }
  });

  it('a truncated ledger loses its anchor — a partial work list must not certify a range', () => {
    // Dropped entries reference code at or before the anchored head; a next
    // round scoped to `sha..HEAD` would never re-see it, and Step 6 rules
    // only on entries that are IN the list — the dropped ones would retire
    // silently. Both halves hold the line: the serializer withholds the sha
    // when it drops findings, and the parser strips a hand-edited marker
    // that carries both.
    // 落とされたエントリは、アンカーの head 以前のコードを指している。`sha..HEAD` に絞った次のラウンドはそれを二度と見ず、
    // Step 6 は一覧に「含まれる」エントリにしか判定を下さない — 落とされたものは黙って退役してしまう。両側で歯止めをかける:
    // シリアライザーは指摘を落とすときに sha を書かず、パーサーは両方を持つ手編集のマーカーから sha を取り除く。
    const overflowing: Ledger = {
      v: 1,
      round: 2,
      sha: 'abc1234def567890',
      findings: Array.from({ length: LEDGER_MAX_FINDINGS + 1 }, (_, i) => ({
        id: `R2-${i}`,
        sev: 'C' as const,
        file: 'src/a.ts',
        title: 'x',
      })),
    };
    const back = parseLedger(serializeLedger(overflowing));
    expect(back!.dropped).toBeGreaterThan(0);
    expect(back!.sha).toBeUndefined();
    const handEdited = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":1,"findings":[],"dropped":3,"sha":"abc1234"} -->',
    );
    expect(handEdited!.sha).toBeUndefined();
    // The count cap binds on READ too: a hand-edited marker carrying MORE
    // valid entries than the serializer would ever emit — and no `dropped` —
    // is truncated by this parser, and the entries it sliced off are dropped
    // findings. Leaving the anchor on it would certify a range whose work
    // list this very parse made partial (probe-measured on the shipped code:
    // 51 entries parsed to 50 and KEPT the sha).
    // 件数上限は読み込み時にも効く: シリアライザーが決して出さない数の有効なエントリを持ち、`dropped` のない手編集の
    // マーカーは、このパーサーが切り詰め、切り落とされたエントリは落とされた指摘になる。それにアンカーを残すと、まさに
    // この解析が部分的にした作業リストで範囲を保証することになる（出荷済みのコードで調査・測定: 51 件が 50 件に解析され、sha が残っていた）。
    const overCount = parseLedger(
      `<!-- qwen-review-ledger ${JSON.stringify({
        v: 1,
        round: 2,
        sha: 'abc1234def567890',
        findings: Array.from({ length: LEDGER_MAX_FINDINGS + 1 }, (_, i) => ({
          id: `R2-${i}`,
          sev: 'C',
          file: 'a.ts',
          title: 't',
        })),
      })} -->`,
    )!;
    expect(overCount.findings).toHaveLength(LEDGER_MAX_FINDINGS);
    expect(overCount.dropped).toBe(1);
    expect(overCount.sha).toBeUndefined();
  });

  it('over the cap, sheds the anchor pair BEFORE the work list', () => {
    // The model field rides every clean marker, so a round that used to
    // fit the cap overflows once it joins — and the loop's first casualty
    // used to be a finding, with `dropped` then withholding the pair in
    // the same render: the next round lost a ruling AND the anchor. The
    // pair now sheds first and the whole work list survives; recovery
    // degrades to the full diff, which the findings ride out.
    // model フィールドはすべてのクリーンなマーカーに乗るので、以前は上限に収まっていたラウンドも、これが加わると溢れる —
    // そしてループで最初に犠牲になるのは以前は指摘で、同じ描画で `dropped` がアンカーの組を差し控えた: 次のラウンドは判定 1 件と
    // アンカーの両方を失った。現在はアンカーの組が先に落ち、作業リスト全体が残る。復元は差分全体に劣化するが、指摘はそれを乗り切る。
    const sha = 'deadbeef'.repeat(5);
    const model = 'qwen3.7-max';
    const wide = (i: number): LedgerFinding => ({
      id: `R2-${i}`,
      sev: 'S',
      file: 'p/'.repeat(100).slice(0, LEDGER_MAX_FILE),
      line: 99999,
      title: 'x'.repeat(LEDGER_MAX_TITLE),
    });
    const small = (i: number): LedgerFinding => ({
      id: `R2-${i}`,
      sev: 'S',
      file: 'a.ts',
      line: i,
      title: '',
    });
    const anchoredOf = (findings: LedgerFinding[]): string =>
      serializeLedger({ v: 1, round: 2, findings, sha, model });
    const anchorlessOf = (findings: LedgerFinding[]): string =>
      serializeLedger({ v: 1, round: 2, findings });
    const pairBytes = anchoredOf([]).length - anchorlessOf([]).length;
    // Fill the ANCHORLESS form toward the cap: an over-cap render
    // self-sheds, so a true fit is recognized by its signature — the
    // marker growing by the added finding's width — which a shed render
    // never shows (it reports `dropped` and shrinks instead).
    // アンカーなしの形を上限まで埋める: 上限を超える描画は自ら情報を落とすので、本当に収まったかは「追加した指摘の幅だけ
    // マーカーが伸びる」という特徴で見分ける — 落とした描画ではそうならない（代わりに `dropped` を報告して縮む）。
    const findings: LedgerFinding[] = [];
    const fits = (candidate: LedgerFinding): boolean => {
      const growth =
        anchorlessOf([...findings, candidate]).length -
        anchorlessOf(findings).length;
      return growth >= 50;
    };
    for (;;) {
      const i = findings.length;
      if (i > LEDGER_MAX_FINDINGS) break;
      if (fits(wide(i))) findings.push(wide(i));
      else if (fits(small(i))) findings.push(small(i));
      else break;
    }
    // The filled list sits at the boundary this ordering exists for: the
    // anchorless form fits the cap, and the anchor pair's bytes beside it
    // do not. Both halves measured from the below-cap anchorless render,
    // which never self-sheds.
    // 埋めた一覧は、この順序付けが想定する境界にある: アンカーなしの形は上限に収まり、アンカーの組のバイトを加えると収まらない。
    // どちらも、自ら落とすことのない上限未満のアンカーなしの描画から測っている。
    const anchorless = anchorlessOf(findings).length;
    expect(anchorless).toBeLessThanOrEqual(LEDGER_MAX_BYTES);
    expect(anchorless + pairBytes).toBeGreaterThan(LEDGER_MAX_BYTES);

    const back = parseLedger(anchoredOf(findings))!;
    expect(back.findings).toHaveLength(findings.length);
    expect(back.dropped).toBeUndefined();
    expect(back.sha).toBeUndefined();
    expect(back.model).toBeUndefined();
  });

  it('drops a malformed sha but keeps the ledger — field-level fail-quiet', () => {
    // The body is another account's writable surface. A garbage anchor must
    // not cost the next round its work list, and must not survive as an
    // anchor either — Step 1 would hand it to `git`.
    // 本文は他のアカウントが書き込める面である。ゴミのアンカーで次のラウンドが作業リストを失ってはならず、
    // アンカーとして残ってもならない — Step 1 がそれを `git` に渡してしまう。
    // 【補足】`$(rm -rf /)` はシェルのコマンド置換を狙った値の例。16 進数でない sha は捨てられることを確認する。
    const forged = `<!-- qwen-review-ledger {"v":1,"round":1,"findings":[],"sha":"$(rm -rf /)"} -->`;
    const parsed = parseLedger(forged);
    expect(parsed).not.toBeNull();
    expect(parsed?.sha).toBeUndefined();
    // The serializer holds the same line: a non-hex sha never reaches the body.
    // シリアライザーも同じ線を守る: 16 進数でない sha は本文に届かない。
    expect(
      serializeLedger({ v: 1, round: 1, findings: [], sha: 'not a sha' }),
    ).not.toContain('sha');
  });

  it('is invisible-safe: no `--` survives into the comment payload', () => {
    // `--` inside an HTML comment ends it early and the tail renders as text.
    // HTML コメントの中の `--` はコメントを早く終わらせ、残りがテキストとして描画されてしまう。
    // 【補足】s.slice(4, -3) で `<!--` と `-->` を除いた中身に `--` が残っていないことを確認する。
    const s = serializeLedger({
      v: 1,
      round: 1,
      findings: [
        { id: 'R1-1', sev: 'C', file: 'a--b.ts', title: 'uses -- twice --' },
      ],
    });
    expect(s.slice(4, -3)).not.toContain('--');
    expect(parseLedger(s)).not.toBeNull();
  });

  it('escapes `--` LOSSLESSLY — the next round re-locates by this text', () => {
    // The first cut rewrote `--` to an em dash, which is comment-safe but
    // lies: a finding about `--comment` came back as `—comment`, on a work
    // list whose only job is to name a claim precisely enough to re-find it.
    // 最初の実装は `--` を em ダッシュ（—）に書き換えていた。コメントとしては安全だが不正確である: `--comment` についての指摘が
    // `—comment` として戻ってきた。この作業リストの唯一の役目は、主張を再発見できるほど正確に名指すことなのに。
    const ledger: Ledger = {
      v: 1,
      round: 1,
      findings: [
        {
          id: 'R1-1',
          sev: 'C',
          file: 'scripts/run--all.sh',
          line: -1,
          title: 'the `--comment` gate misreads ---- as a flag',
        },
      ],
    };
    const s = serializeLedger(ledger);
    expect(s.slice(4, -3)).not.toContain('--');
    expect(parseLedger(s)).toEqual(ledger);
  });

  // 【補足】80 件・長いタイトルの台帳でも、件数は LEDGER_MAX_FINDINGS、タイトルは 80 文字以内に収まることを確認する。
  it('caps findings and titles rather than growing the body unboundedly', () => {
    const big: Ledger = {
      v: 1,
      round: 1,
      findings: Array.from({ length: 80 }, (_, i) => ({
        id: `R1-${i + 1}`,
        sev: 'S' as const,
        file: 'f.ts',
        title: 'x'.repeat(500),
      })),
    };
    const parsed = parseLedger(serializeLedger(big))!;
    expect(parsed.findings).toHaveLength(LEDGER_MAX_FINDINGS);
    expect(parsed.findings[0].title.length).toBeLessThanOrEqual(80);
  });

  it('bounds the WRITE side too — the cap was read-only and one-sided', () => {
    // `parseLedger` sliced `file` to 200 and `serializeLedger` did not, so the
    // "keep the marker a footnote" contract held only for markers this code
    // read, never for the ones it wrote into a body with a 65,536-char limit.
    // `parseLedger` は `file` を 200 文字に切り詰めていたが `serializeLedger` はそうしていなかったので、「マーカーを脚注に収める」
    // 契約はこのコードが読むマーカーにしか成り立たず、65,536 文字の上限がある本文に書き込むマーカーには成り立っていなかった。
    const s = serializeLedger({
      v: 1,
      round: 1,
      findings: [{ id: 'R1-1', sev: 'C', file: 'x'.repeat(5_000), title: 't' }],
    });
    expect(s.length).toBeLessThan(LEDGER_MAX_FILE + 200);
    expect(parseLedger(s)!.findings[0].file).toHaveLength(LEDGER_MAX_FILE);
  });

  // 【補足】未定義・空・マーカーなし・不正な JSON・未知のバージョン・round 0・型違い・閉じていないマーカーのどれでも
  // null を返し、例外を投げないことを確認する。
  it('contributes NOTHING on any malformation, and never throws', () => {
    for (const body of [
      undefined,
      '',
      'no marker here',
      '<!-- qwen-review-ledger not-json -->',
      '<!-- qwen-review-ledger {"v":2,"round":1,"findings":[]} -->',
      '<!-- qwen-review-ledger {"v":1,"round":0,"findings":[]} -->',
      '<!-- qwen-review-ledger {"v":1,"round":1,"findings":"nope"} -->',
      '<!-- qwen-review-ledger {"v":1,"round":1',
    ]) {
      expect(parseLedger(body)).toBeNull();
    }
    // Entries that fail the shape check are dropped, valid siblings kept.
    // 形の検査に失敗したエントリは捨てられ、有効な兄弟は残る。
    const mixed = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":1,"findings":[{"id":"R1-1","sev":"C","file":"a.ts","title":"ok"},{"sev":"X"},null]} -->',
    )!;
    expect(mixed.findings).toHaveLength(1);
  });

  // 【補足】モデルに渡す描画用に、本文からマーカーだけを取り除き、前後の文章は残すことを確認する。
  it('strips the marker for model-facing rendering', () => {
    const body = `prose before\n\n${serializeLedger(LEDGER)}\n\nprose after`;
    const stripped = stripLedgerMarker(body);
    expect(stripped).toContain('prose before');
    expect(stripped).toContain('prose after');
    expect(stripped).not.toContain('qwen-review-ledger');
    expect(stripLedgerMarker('untouched')).toBe('untouched');
  });

  it('strips EVERY marker — the parser reads the last one', () => {
    // Stripping only the first left behind exactly the marker `parseLedger`
    // trusts: the JSON reached the model as prose, and a canonical LGTM stopped
    // matching its `^…$`-anchored filter, so the no-op round rendered in full.
    // 最初の 1 つだけを取り除くと、`parseLedger` が信頼するまさにそのマーカー（最後のもの）が残ってしまった: JSON が散文として
    // モデルに届き、標準的な LGTM が `^…$` で固定されたフィルターに一致しなくなり、何もしないラウンドが全文描画された。
    const body = `No issues found. LGTM! ✅\n\n${serializeLedger({
      ...LEDGER,
      round: 1,
    })}\n\n${serializeLedger(LEDGER)}`;
    expect(parseLedger(body)?.round).toBe(2);
    expect(stripLedgerMarker(body)).toBe('No issues found. LGTM! ✅');
  });

  // 【補足】閉じていない（`-->` のない）マーカーは取り除かない。取り除くと本文の残りを丸ごと消してしまうため。
  it('leaves an unterminated marker alone rather than truncating the body', () => {
    const body = 'prose <!-- qwen-review-ledger {"v":1 and the rest of it';
    expect(stripLedgerMarker(body)).toBe(body);
  });
});

// 【補足】作業リストが短くなった（エントリが捨てられた）場合に、それを完全な一覧と誤認させないことの検証群。
// 捨てた件数は dropped に数え、dropped があればアンカー（sha）を落として範囲を保証しない。
describe('a shortened work list must never read as complete', () => {
  const f = (id: string): LedgerFinding => ({
    id,
    sev: 'S',
    file: 'a.ts',
    title: 't',
  });

  it('counts what the FILTER rejected, not only what the cap sliced', () => {
    // `dropped` decides two things: the anchor is withheld while it is set,
    // and it now publishes the "may be an undercount" caveat. Entries the
    // filter rejected are findings the next round will never rule on, so a
    // list short by them that still certifies its range retires a posted
    // Critical silently AND scopes the next review past its code.
    // `dropped` は 2 つのことを決める: これが設定されている間はアンカーを差し控え、さらに「過少集計の可能性あり」の注記を公開する。
    // フィルターが拒否したエントリは次のラウンドが決して判定しない指摘なので、それらの分だけ短い一覧が範囲を保証し続けると、
    // 投稿済みの Critical を黙って退役させ、「かつ」次のレビューの範囲をそのコードの先に絞ってしまう。
    const marker =
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[' +
      '{"id":"R3-1","sev":"S","file":"a.ts","title":"kept"},' +
      '{"id":"nope","sev":"S","file":"b.ts","title":"rejected"}' +
      '],"sha":"deadbeef00112233"} -->';
    const parsed = parseLedger(marker)!;
    expect(parsed.findings.map((x) => x.id)).toEqual(['R3-1']);
    expect(parsed.dropped).toBe(1);
    expect(parsed.sha).toBeUndefined();
  });

  it('never writes an id its own parser would refuse', () => {
    // The id cap slices without re-validating, so an over-long id is cut
    // mid-token and stops being the grammar. Emitted, the next round's
    // filter drops it — the finding retires with no ruling, and the loss is
    // invisible unless it is counted here, where `dropped` still counts it.
    // ID の上限は再検証せずに切り詰めるので、長すぎる ID はトークンの途中で切られ、文法に合わなくなる。そのまま出力すると
    // 次のラウンドのフィルターが捨てる — 指摘は判定なしに退役し、ここで数えない限りその損失は見えない。ここでは `dropped` がまだそれを数える。
    const long = `R${'1'.repeat(30)}-7`;
    const marker = serializeLedger({
      v: 1,
      round: 2,
      findings: [f('R2-1'), { ...f(long), file: 'b.ts' }],
      sha: 'deadbeef00112233',
    });
    // The MARKER, not merely the parse: dropped on the write side the loss is
    // declared in the bytes and the anchor is withheld by the writer; left in,
    // the marker spends its budget on a token its own reader will refuse.
    // 解析結果だけでなく「マーカー」自体を確認する: 書き込み側で捨てれば損失はバイト列の中で申告され、アンカーは書き手が差し控える。
    // 残したままだと、マーカーは自分の読み手が拒否するトークンに予算を費やしてしまう。
    expect(marker).not.toContain('R1111');
    expect(marker).toContain('"dropped":1');
    const parsed = parseLedger(marker)!;
    expect(parsed.findings.map((x) => x.id)).toEqual(['R2-1']);
    expect(parsed.dropped).toBe(1);
    expect(parsed.sha).toBeUndefined();
  });

  it('writes no floor beside a volume that did not survive', () => {
    // The floor qualifies `posted`. Written whenever the rung ADMITS the
    // group rather than whenever the volume survived it, it is bytes spent
    // on the shed cascade that the parser then discards — on the same ladder
    // the serializer prices at a lost anchor.
    // floor は `posted` を限定する値。音量（volume）が残ったときではなく、段階がその組を「許す」ときに書いていたので、
    // 落とす段階のカスケードでバイトを費やしたうえでパーサーが捨てていた — シリアライザーがアンカー喪失と同じ値を付ける段階で。
    // 【補足】posted に不正な値（-3）を入れると volume が残らないので、floor も書かれないことを確認する。
    const marker = serializeLedger({
      v: 1,
      round: 2,
      findings: [f('R2-1')],
      posted: -3 as unknown as number,
      floor: 'c',
    });
    expect(marker).not.toContain('floor');
  });

  it('refuses a round-0 id at both ends of the bound', () => {
    // Rounds start at 1, so `R0-*` is not an id this pipeline can mint — but
    // it passes the shape, and every reader that turns an id into a round
    // rejects round 0 and then reads the rejection as "no carried id", i.e.
    // as FRESH. Admitted, a re-posted `R0-1` counts as first-time work every
    // round and the trend narrates divergence at a settled steady state.
    // ラウンドは 1 から始まるので `R0-*` はこのパイプラインが作れる ID ではない — しかし形の検査は通り、ID をラウンドに変換する
    // 読み手はどれも round 0 を拒否し、その拒否を「持ち越しの ID なし」つまり「新規」と読む。受け入れると、再投稿された `R0-1` が
    // 毎ラウンド初めての作業として数えられ、落ち着いた定常状態なのに傾向（trend）が発散を語ってしまう。
    expect(
      isLedgerFinding({ id: 'R0-1', sev: 'C', file: 'x.ts', title: 't' }, 9),
    ).toBe(false);
    expect(
      parseLedger(
        '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[' +
          '{"id":"R0-1","sev":"C","file":"x.ts","title":"boom"}' +
          ']} -->',
      )?.findings,
    ).toEqual([]);
    // The write side applies the same test, so a stray id the model minted
    // out of range never reaches a marker its own reader would refuse.
    // 書き込み側も同じ検査を適用するので、モデルが範囲外で作った ID が、自分の読み手が拒否するマーカーに届くことはない。
    const marker = serializeLedger({
      v: 1,
      round: 3,
      findings: [f('R3-1'), { ...f('R0-1'), file: 'b.ts' }],
    });
    expect(marker).not.toContain('R0-1');
    expect(marker).toContain('"dropped":1');
  });

  it('round-trips the stand-in exception flag, and clamps a forged dropped', () => {
    // [1] The flag has to survive serialize -> parse, not merely exist on
    // the builder's output: it is the only thing separating a real file
    // spelled like a stand-in from the stand-in itself, and it crosses the
    // marker boundary on every round.
    // [1] このフラグは組み立て側の出力に存在するだけでなく、直列化 → 解析を生き延びなければならない: 代替表記（stand-in）と
    // 同じ綴りの実在ファイルと代替表記そのものを区別する唯一の情報であり、毎ラウンドマーカーの境界を越える。
    // 【補足】'(body)' は本文全体への指摘などファイルに属さない指摘の代替表記。k: 1 は「これは実在のファイル名」という例外フラグ。
    const marker = serializeLedger({
      v: 1,
      round: 3,
      findings: [
        { id: 'R3-1', sev: 'C', file: '(body)', title: 'a stand-in' },
        { id: 'R3-2', sev: 'S', file: '(body)', title: 'a real file', k: 1 },
      ],
    });
    const back = parseLedger(marker)!;
    expect(back.findings[0].k).toBeUndefined();
    expect(back.findings[1].k).toBe(1);
    // The stand-in costs no marker bytes; only the exception is spelled.
    // 代替表記にはマーカーのバイトを使わない。書かれるのは例外だけ。
    expect(marker.match(/"k":1/g)).toHaveLength(1);
  });

  it('clamps a forged `dropped` instead of publishing it', () => {
    // It renders into the model-facing PARTIAL line and publishes the
    // undercount caveat, and unlike a forged finding it cannot be re-ruled.
    // これはモデル向けの PARTIAL 行に描画され、過少集計の注記を公開する。しかも偽造された指摘と違って、再判定もできない。
    const parsed = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[],"dropped":1e308} -->',
    )!;
    // Clamped through the same reader the other counts use, so the PARTIAL
    // line cannot render `1e+308 further finding(s)`.
    // 他の件数と同じ読み取り処理で上限に抑えるので、PARTIAL 行に `1e+308 further finding(s)` と描画されることはない。
    expect(parsed.dropped).toBe(LEDGER_MAX_VOLUME);
    // A non-count is still no count at all.
    // 件数でない値は、件数なしとして扱う。
    expect(
      parseLedger(
        '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[],"dropped":-4} -->',
      )?.dropped,
    ).toBeUndefined();
  });

  it('refuses an over-long id rather than cutting it into a different one', () => {
    // Admitted and then sliced, the entry silently changes identity between
    // the round that posted it and the round that rules on it.
    // 受け入れてから切り詰めると、そのエントリは投稿したラウンドと判定するラウンドの間で、黙って別の ID に変わってしまう。
    const long = `R2-${'9'.repeat(LEDGER_MAX_ID)}`;
    expect(long.length).toBeGreaterThan(LEDGER_MAX_ID);
    expect(
      isLedgerFinding({ id: long, sev: 'S', file: 'a.ts', title: 't' }, 9),
    ).toBe(false);
  });

  it('bounds an id round by the CAP, not only by the claimed round', () => {
    // The side-file route's round is whatever was written to it, which the
    // admission test's own comment says is not always clamped.
    // サイドファイル経由の round は書き込まれた値そのままであり、受け入れ検査自身のコメントが言うとおり、常に上限で抑えられているわけではない。
    expect(
      isLedgerFinding(
        {
          id: `R${LEDGER_MAX_ROUND + 1}-1`,
          sev: 'S',
          file: 'a.ts',
          title: 't',
        },
        Number.MAX_SAFE_INTEGER,
      ),
    ).toBe(false);
    expect(
      isLedgerFinding(
        { id: `R${LEDGER_MAX_ROUND}-1`, sev: 'S', file: 'a.ts', title: 't' },
        Number.MAX_SAFE_INTEGER,
      ),
    ).toBe(true);
  });

  // 【補足】fresh（新規の指摘数）は、それを含む総数 posted があり、かつ posted 以下のときだけ有効とする。
  it('keeps the fresh count only beside a volume that bounds it', () => {
    const ok = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[],"posted":5,"fresh":2} -->',
    )!;
    expect(ok.fresh).toBe(2);
    // Larger than the total it is part of: not a count of anything.
    // 自分が一部であるはずの総数より大きい: 何の件数にもなっていない。
    const over = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[],"posted":2,"fresh":5} -->',
    )!;
    expect(over.fresh).toBeUndefined();
    // No total: nothing for it to be a part of.
    // 総数がない: 一部となる対象がない。
    const bare = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[],"fresh":5} -->',
    )!;
    expect(bare.fresh).toBeUndefined();
  });

  it('refuses an over-long id rather than emitting a cut one under it', () => {
    // The cut can still match the grammar — `R3-` plus twenty-two nines
    // slices to a well-formed twenty-four — so validating after the slice
    // emitted a DIFFERENT id under the same entry: the next round's readback
    // of the posted claim returns the full id, matches no ledger entry, and
    // the finding retires with no ruling while the list reads as complete.
    // 切り詰めても文法に合う場合がある — `R3-` に 9 が 22 個続くものは、正しい形の 24 文字に切れる — ので、切り詰めの後で
    // 検証すると、同じエントリに「別の」ID を出力してしまった: 次のラウンドで投稿済みの主張を読み戻すと完全な ID が返り、
    // どの台帳エントリにも一致せず、一覧は完全に見えるのに指摘は判定なしに退役した。
    const cuttable = `R3-${'9'.repeat(22)}`;
    expect(cuttable.length).toBeGreaterThan(LEDGER_MAX_ID);
    expect(LEDGER_ID_SHAPE.test(cuttable.slice(0, LEDGER_MAX_ID))).toBe(true);
    const marker = serializeLedger({
      v: 1,
      round: 3,
      findings: [
        { ...f('R3-1'), file: 'a.ts' },
        { ...f(cuttable), file: 'b.ts' },
      ],
      sha: 'deadbeef00112233',
    });
    expect(marker).not.toContain(cuttable.slice(0, LEDGER_MAX_ID));
    const parsed = parseLedger(marker)!;
    expect(parsed.findings.map((x) => x.id)).toEqual(['R3-1']);
    expect(parsed.dropped).toBe(1);
    expect(parsed.sha).toBeUndefined();
  });

  it('clamps the SUMMED dropped, not only its declared term', () => {
    // `raw.findings.length` is attacker-chosen — a body of tens of thousands
    // of single-character invalid entries fits GitHub's limit — and the
    // total is interpolated verbatim into the model-facing PARTIAL line.
    // `raw.findings.length` は攻撃者が選べる — 1 文字の無効なエントリ数万件の本文でも GitHub の上限に収まる — うえ、
    // 合計はモデル向けの PARTIAL 行にそのまま埋め込まれる。
    const junk = Array.from({ length: 400 }, () => ({ id: 'x' }));
    const parsed = parseLedger(
      `<!-- qwen-review-ledger {"v":1,"round":3,"dropped":${LEDGER_MAX_VOLUME},"findings":${JSON.stringify(junk)}} -->`,
    )!;
    expect(parsed.dropped).toBe(LEDGER_MAX_VOLUME);
  });

  it('normalises an unrecognised clustering hint instead of dropping the finding', () => {
    // `k` decides nothing. The marker is a cross-environment carrier by
    // design, so a later version adding a third kind — or a hand edit, or a
    // foreign marker — would otherwise make every older CLI drop those
    // findings from the work list: they would owe no Step 6 ruling and
    // retire with nobody ruling on them.
    // `k` は何も決めない。マーカーは設計上、環境をまたいで運ばれるものなので、後のバージョンが 3 つ目の種類を追加すると —
    // あるいは手編集や外部のマーカーでも — 古い CLI はどれもその指摘を作業リストから捨ててしまう: それらは Step 6 の判定を受けず、
    // 誰にも判定されないまま退役する。
    // 【補足】未知の k（"d"）は捨てずに「k なし」へ正規化し、指摘自体は残す。
    const marker =
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[' +
      '{"id":"R3-1","sev":"C","file":"(body)","title":"t","k":"d"}' +
      ']} -->';
    const parsed = parseLedger(marker)!;
    expect(parsed.findings).toEqual([
      { id: 'R3-1', sev: 'C', file: '(body)', title: 't' },
    ]);
    expect(parsed.dropped).toBeUndefined();
  });

  it('bounds an id round even when the marker round does not', () => {
    // The round is printed verbatim in a public body, and the side-file read
    // shares this admission test with no clamp of its own.
    // round は公開の本文にそのまま印字され、サイドファイルの読み取りは独自の上限なしにこの受け入れ検査を共有している。
    expect(
      isLedgerFinding(
        { id: 'R99999999999999999999-1', sev: 'S', file: 'a.ts', title: 't' },
        Number.MAX_SAFE_INTEGER,
      ),
    ).toBe(false);
    // A leading space is the bypass the whole-shape test closes.
    // 先頭の空白は、形全体の検査が塞ぐ抜け道である。
    expect(
      isLedgerFinding({ id: ' R9-1', sev: 'S', file: 'a.ts', title: 't' }, 99),
    ).toBe(false);
  });
});

// The prefix-anchored readback both ledger read sides share wholesale:
// compose-review's ledger builder and presubmit's re-post extractor.
// 両方の台帳読み取り側がまるごと共有する、接頭辞に固定した読み戻し:
// compose-review の台帳ビルダーと、presubmit の再投稿抽出処理。
describe('LEDGER_ID_READBACK', () => {
  // The shared regex's docstring claims the tolerated terminator set cannot
  // drift between the two ends — which only holds if the set ITSELF is
  // pinned: deleting a terminator from the class survives both consuming
  // suites, and a prose-variant re-post then fails extraction at both ends
  // and is dropped as a plain location overlap, re-creating #9208 with
  // every consumer green (#9212 review).
  // 共有正規表現のドキュメントは、許容する終端文字の集合が両端の間でずれないと主張している — それが成り立つのは集合「そのもの」を
  // 固定した場合だけ: 文字クラスから終端文字を 1 つ削除しても、利用側の両テスト群は通ってしまい、文章の変種で再投稿されたものが
  // 両端で抽出に失敗して単なる位置の重なりとして捨てられ、利用側がすべて緑のまま #9208 が再発する（#9212 のレビュー）。
  // 【補足】各行は [入力行, 期待する ID（一致しなければ null）]。
  const cases: Array<[string, string | null]> = [
    ['R3-2: claim', 'R3-2'],
    ['R3-2. claim', 'R3-2'],
    ['R3-2) claim', 'R3-2'],
    ['R3-2] claim', 'R3-2'],
    ['R3-2 claim', 'R3-2'],
    ['R3-2', 'R3-2'],
    // The marker-separator grammar admits the full-width colon (`[:：]`),
    // so a carry written with it reads back — self-sufficient, no space
    // after it in CJK usage (#9940 review).
    // マーカーの区切りの文法は全角コロン（`[:：]`）を許すので、それで書かれた持ち越しも読み戻せる — CJK の慣習では
    // その後に空白を置かないので、全角コロン単独で区切りとして成立する（#9940 のレビュー）。
    ['R3-2：claim', 'R3-2'],
    ['R3-2： claim', 'R3-2'],
    ['R3-2-1: extended run', null],
    ['see R3-2: cross-reference', null],
  ];
  it.each(cases)('reads %j as %j', (line, expected) => {
    expect(LEDGER_ID_READBACK.exec(line)?.[1] ?? null).toBe(expected);
  });
});

describe('readClaim — the shared claim-line read (#9940 review)', () => {
  it('reads the full-width-colon carry the separator grammar admits', () => {
    // Reverting the terminator admission must turn this red: with it
    // gone, compose's ledger builder mints a fresh id and the stamp
    // mints a double-id root (`R2-4: R1-2：…`) under the wrong lineage
    // (#9940 review).
    // 終端文字の許容を元に戻したら、これが赤にならなければならない: それがないと、compose の台帳ビルダーは新しい ID を作り、
    // スタンプ処理は誤った系譜のもとで ID が二重になったルート（`R2-4: R1-2：…`）を作ってしまう（#9940 のレビュー）。
    expect(readClaim('R1-2：the claim')).toMatchObject({
      id: 'R1-2',
      fixInduced: false,
    });
    expect(readClaim('R1-2：the claim').title).toBe('the claim');
  });
});

// The closure list the divergence sentinel (#9905) rides on the marker:
// validated and capped on both ends like the findings, but with no
// `dropped` counterpart — closures certify nothing, so a truncated history
// has no completeness claim to protect.
// 発散の見張り（divergence sentinel, #9905）がマーカーに載せる「閉じた指摘」の一覧:
// 指摘と同じく両端で検証して上限をかけるが、`dropped` に相当するものはない — 閉じた指摘は何も保証しないので、
// 切り詰めた履歴には守るべき完全性の主張がない。
// 【補足】closed の各要素は { r: 閉じたラウンド, id: 指摘 ID, f: ファイル }。
describe('ledger marker — the closure list (#9905)', () => {
  // 【補足】閉じた指摘の一覧が直列化 → 解析で同じ形に戻り、dropped も付かないことを確認する。
  it('round-trips the closures through serialize and parse', () => {
    const marker = serializeLedger({
      ...LEDGER,
      closed: [
        { r: 2, id: 'R1-1', f: 'src/a.ts' },
        { r: 2, id: 'R1-2', f: 'src/c.ts' },
      ],
    });
    const back = parseLedger(`body\n\n${marker}`)!;
    expect(back.closed).toEqual([
      { r: 2, id: 'R1-1', f: 'src/a.ts' },
      { r: 2, id: 'R1-2', f: 'src/c.ts' },
    ]);
    expect(back.dropped).toBeUndefined();
    expect(back.findings).toHaveLength(2);
  });

  // 【補足】閉じた指摘がなければ closed フィールド自体を出力しない（バイトの節約）。
  it('omits the field entirely when there are no closures', () => {
    const back = parseLedger(serializeLedger(LEDGER))!;
    expect(back.closed).toBeUndefined();
    expect(JSON.stringify(back)).not.toContain('closed');
  });

  it('drops malformed entries and a closure claiming a FUTURE round', () => {
    // Same squat rule as the findings: the marker's round is the newest
    // state it can describe, so a closure past it is not one.
    // 指摘と同じ「居座り（squat）」の規則: マーカーの round はそれが記述できる最新の状態なので、それより先のラウンドで閉じたという記録は成り立たない。
    const back = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":2,"findings":[],' +
        '"closed":[{"r":2,"id":"R1-1","f":"a.ts"},{"r":3,"id":"R3-1","f":"b.ts"},' +
        '{"r":1},{"r":"2","id":"R1-2","f":"c.ts"},null]} -->',
    )!;
    expect(back.closed).toEqual([{ r: 2, id: 'R1-1', f: 'a.ts' }]);
  });

  it('binds the count cap on read, keeping the NEWEST entries', () => {
    // Fed a RAW marker, not a serialize round-trip: the write side already
    // sheds to the cap, so a round-tripped list never reaches the
    // parse-side slice — the half that binds a hand-edited or planted
    // marker no serializer ever capped.
    // 直列化の往復ではなく「生の」マーカーを与える: 書き込み側はすでに上限まで落としているので、往復させた一覧は解析側の
    // 切り詰めに届かない — 解析側は、どのシリアライザーも上限をかけていない手編集や仕込まれたマーカーを抑える半分である。
    // 【補足】上限を超えた分は古い方（先頭）から捨て、新しいエントリを残すことを確認する。
    const closed = Array.from({ length: LEDGER_MAX_CLOSED + 10 }, (_, i) => ({
      r: 2,
      id: `R1-${i}`,
      f: 'a.ts',
    }));
    const back = parseLedger(
      `<!-- qwen-review-ledger {"v":1,"round":2,"findings":[],"closed":${JSON.stringify(closed)}} -->`,
    )!;
    expect(back.closed).toHaveLength(LEDGER_MAX_CLOSED);
    expect(back.closed![0]!.id).toBe('R1-10');
    expect(back.closed![LEDGER_MAX_CLOSED - 1]!.id).toBe('R1-59');
  });

  it('refuses closure ids the finding grammar refuses — squats, links, empty', () => {
    // The admission test applies the SAME grammar and id-round bounds
    // `isLedgerFinding` does in this file: a hand-edited or forged marker
    // must not plant arbitrary ≤24-char tokens into the posted advisory and
    // the machine-readable `basis` — an empty id renders a blank generation
    // (` → `), `R9999-1` spells a round nobody ran, a link or mention rides
    // the route whose own comment names the planted-marker threat — while
    // the ledger's admission test refuses every one of them as a finding.
    // The one honest entry survives.
    // 受け入れ検査は、このファイルの `isLedgerFinding` と「同じ」文法と ID のラウンド範囲を適用する: 手編集や偽造のマーカーが、
    // 投稿される勧告と機械可読な `basis` に任意の 24 文字以下のトークンを仕込めてはならない — 空の ID は空白の世代（` → `）を描画し、
    // `R9999-1` は誰も実行していないラウンドを表し、リンクやメンションは仕込みマーカーの脅威をコメント自身が名指す経路に乗ってしまう —
    // 台帳の受け入れ検査はそのどれも指摘としては拒否するのに。正直なエントリ 1 つだけが残る。
    const longFile = 'z'.repeat(LEDGER_MAX_FILE + 1);
    const back = parseLedger(
      '<!-- qwen-review-ledger {"v":1,"round":2,"findings":[],' +
        '"closed":[' +
        '{"r":2,"id":"R9999-1","f":"a.ts"},' +
        '{"r":2,"id":"","f":"a.ts"},' +
        '{"r":2,"id":"not-an-id","f":"a.ts"},' +
        '{"r":2,"id":"[x](http://evil.example)","f":"a.ts"},' +
        '{"r":2,"id":"@mention ping","f":"a.ts"},' +
        '{"r":2,"id":"R1-1","f":""},' +
        // Two fixtures each refused by ONE conjunct alone — the two
        // conjuncts no earlier fixture isolated: `R1-1x` passes the
        // id-round arithmetic (round 1 in bounds, below r), so the shape
        // check is its only refuser; the long `f` passes every other
        // check, so the length bound is its only refuser. Deleting either
        // conjunct admitted its fixture with the suite green.
        // 2 つのフィクスチャは、それぞれ条件の 1 つ「だけ」で拒否される — これまでのフィクスチャでは切り分けていなかった 2 条件:
        // `R1-1x` は ID のラウンド計算を通る（round 1 は範囲内で r より小さい）ので、形の検査だけが拒否する。長い `f` は他の検査を
        // すべて通るので、長さの上限だけが拒否する。どちらかの条件を削除すると、テストが通ったままそのフィクスチャが受け入れられていた。
        '{"r":2,"id":"R1-1x","f":"a.ts"},' +
        `{"r":2,"id":"R1-3","f":"${longFile}"},` +
        '{"r":2,"id":"R2-1","f":"b.ts"},' +
        '{"r":2,"id":"R1-2","f":"a.ts"}' +
        ']} -->',
    )!;
    // `R2-1` at r=2 spells a finding closed the very round it was minted —
    // the pipeline's own writer cannot produce that shape (a closure at
    // round r closes a finding OPEN in round r-1's work list), so the
    // admission test refuses it like the other planted tokens.
    // r=2 の `R2-1` は、作られたまさにそのラウンドで閉じた指摘を表す — パイプライン自身の書き手はその形を作れない
    // （ラウンド r の閉鎖は、ラウンド r-1 の作業リストで「開いていた」指摘を閉じる）ので、受け入れ検査は他の仕込みトークンと同様に拒否する。
    expect(back.closed).toEqual([{ r: 2, id: 'R1-2', f: 'a.ts' }]);
  });

  it('admits a same-round closure id ONLY at the round cap — the escape hatch', () => {
    // At the cap, consecutive rounds re-stamp the same `R<cap>-*` id space,
    // so a minted closure's id round EQUALS its closure round — admitted
    // only via the escape hatch. Below the cap the same shape spells a
    // finding closed the very round it was minted, and the admission test
    // refuses it like the planted `R2-1` above.
    // 上限では連続するラウンドが同じ `R<cap>-*` の ID 空間を再び使うので、作られた閉鎖の ID のラウンドは閉鎖したラウンドと
    // 「等しく」なる — これは逃げ道（escape hatch）経由でのみ受け入れる。上限未満では同じ形は作られたラウンドで閉じた指摘を表し、
    // 受け入れ検査は上の仕込まれた `R2-1` と同様に拒否する。
    const atCap = parseLedger(
      `<!-- qwen-review-ledger {"v":1,"round":${LEDGER_MAX_ROUND},"findings":[],` +
        `"closed":[{"r":${LEDGER_MAX_ROUND},"id":"R${LEDGER_MAX_ROUND}-1","f":"a.ts"}]} -->`,
    )!;
    expect(atCap.closed).toEqual([
      { r: LEDGER_MAX_ROUND, id: `R${LEDGER_MAX_ROUND}-1`, f: 'a.ts' },
    ]);
    const belowCap = parseLedger(
      `<!-- qwen-review-ledger {"v":1,"round":${LEDGER_MAX_ROUND},"findings":[],` +
        `"closed":[{"r":${LEDGER_MAX_ROUND - 1},"id":"R${LEDGER_MAX_ROUND}-1","f":"a.ts"}]} -->`,
    )!;
    expect(belowCap.closed ?? []).toEqual([]);
  });

  it('sheds closures BEFORE the anchor pair, and never sets `dropped` for them', () => {
    // The cascade order is the priority order: advisory history goes before
    // the anchor (a full re-review) and the work list (a ruling owed). A
    // marker that paid a finding — or its anchor — for a divergence hint
    // would invert the module's priorities, and `dropped` over a trimmed
    // hint would withhold the anchor over advisory data.
    // 落とす順序は優先度の順序である: 勧告的な履歴は、アンカー（なくなると全体の再レビュー）や作業リスト（なくなると判定が未履行）
    // より先に落ちる。発散のヒントのために指摘やアンカーを犠牲にするマーカーはモジュールの優先度を逆転させ、ヒントを切り詰めたことで
    // `dropped` を立てると、勧告的なデータのためにアンカーを差し控えることになる。
    const wide: Ledger = {
      v: 1,
      round: 9,
      // Sized so the findings ALONE nearly fill the byte budget: the
      // closures overflow it, so the shed order is observable — the
      // closures go, the anchor and the work list stay.
      // 指摘「だけ」でバイト予算をほぼ埋める大きさにする: 閉じた指摘が予算を溢れさせるので、落とす順序が観測できる —
      // 閉じた指摘が消え、アンカーと作業リストは残る。
      findings: Array.from({ length: 21 }, (_, i) => ({
        id: `R9-${i}`,
        sev: 'C' as const,
        file: 'p/'.repeat(100).slice(0, LEDGER_MAX_FILE),
        line: 99999,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      })),
      // Ids the admission test ADMITS — the shape and length legal, the
      // id round below the closure round: an invalid id is dropped by the
      // serializer's admission filter before the byte cascade ever runs,
      // and this test would pass vacuously over the shed stage it names.
      // 受け入れ検査が「受け入れる」ID — 形と長さが正当で、ID のラウンドが閉鎖ラウンドより小さい: 無効な ID はバイトの
      // カスケードが動く前にシリアライザーの受け入れフィルターで捨てられ、このテストは名前の示す段階を通らないまま空振りで通ってしまう。
      closed: Array.from({ length: LEDGER_MAX_CLOSED }, (_, i) => ({
        r: 9,
        id: `R8-${i}`,
        f: 'p/'.repeat(100).slice(0, LEDGER_MAX_FILE),
      })),
      sha: 'deadbeef00112233',
    };
    const marker = serializeLedger(wide);
    expect(marker.length).toBeLessThanOrEqual(LEDGER_MAX_BYTES);
    const back = parseLedger(`body\n\n${marker}`)!;
    expect(back.closed ?? []).toHaveLength(0);
    expect(back.sha).toBe('deadbeef00112233');
    expect(back.findings).toHaveLength(21);
    expect(back.dropped).toBeUndefined();
  });
});

// `src0` is the approach signal's baseline — see `Ledger.src0`. It is the one
// field that survives truncation, because the ruling that withholds an anchor
// from a partial finding list does not extend to a measurement of the diff.
// `src0` は接近シグナル（approach signal）の基準値 — `Ledger.src0` を参照。切り詰めを生き延びる唯一のフィールドである。
// 部分的な指摘一覧からアンカーを差し控えるという判断は、差分の測定値には及ばないからだ。
describe('ledger src0 — the approach-signal baseline', () => {
  // 【補足】正の基準値は出力し、値がない・0 の場合はフィールド自体を出力しない。
  it('serializes a positive baseline and omits a missing or zero one', () => {
    expect(
      serializeLedger({ v: 1, round: 2, findings: [], src0: 228 }),
    ).toContain('"src0":228');
    expect(serializeLedger({ v: 1, round: 2, findings: [] })).not.toContain(
      'src0',
    );
    expect(
      serializeLedger({ v: 1, round: 2, findings: [], src0: 0 }),
    ).not.toContain('src0');
  });

  // The explicit ruling the schema demands of any new field: `sha` is dropped
  // on a truncated list because a partial work list must not certify a commit
  // range; `src0` certifies nothing, so it rides.
  // スキーマが新しいフィールドに求める明示的な判断: `sha` は、部分的な作業リストがコミット範囲を保証してはならないので、
  // 切り詰めた一覧では落とす。`src0` は何も保証しないので、残る。
  it('survives truncation where the anchor does not', () => {
    const findings = Array.from({ length: 400 }, (_, i) => ({
      id: `R1-${i}`,
      sev: 'S' as const,
      file: `src/some/reasonably/long/path/to/file-${i}.ts`,
      line: i,
      title: `a finding title long enough to push the marker past its byte cap ${i}`,
    }));
    const parsed = parseLedger(
      serializeLedger({
        v: 1,
        round: 3,
        findings,
        sha: 'deadbeef00112233445566778899aabbccddeeff',
        src0: 228,
      }),
    );
    expect(parsed?.dropped).toBeGreaterThan(0);
    expect(parsed?.sha).toBeUndefined();
    expect(parsed?.src0).toBe(228);
  });

  // A garbled baseline must degrade to "unknown" — which the consumer reads as
  // silence — rather than to a number that would read as no growth.
  // 壊れた基準値は「不明」に劣化しなければならない — 利用側はそれを「何も言わない」と読む — 成長なしと読まれる数値にしてはならない。
  it.each([0, -5, 1.5, '228', null, undefined])(
    'drops a non-positive-integer baseline (%p)',
    (bad) => {
      const marker = `<!-- qwen-review-ledger ${JSON.stringify({
        v: 1,
        round: 2,
        findings: [],
        src0: bad,
      })} -->`;
      expect(parseLedger(marker)?.src0).toBeUndefined();
    },
  );

  // 【補足】`--` のエスケープと src0 が同時にあっても、どちらも正しく往復することを確認する。
  it('round-trips a baseline alongside the -- escaping', () => {
    const parsed = parseLedger(
      serializeLedger({
        v: 1,
        round: 4,
        findings: [
          { id: 'R1-1', sev: 'C', file: 'a.ts', title: 'rejects --unsafe' },
        ],
        src0: 512,
      }),
    );
    expect(parsed?.src0).toBe(512);
    expect(parsed?.findings[0].title).toBe('rejects --unsafe');
  });
});

describe('the volume fields — telemetry across the untrusted boundary', () => {
  // This suite is the marker's untrusted-input boundary: `parseLedger` reads
  // PR bodies any account can write, so the volume fields are pinned here
  // rather than only through the serializer that always writes them well.
  // このテスト群はマーカーの信頼できない入力の境界である: `parseLedger` はどのアカウントでも書ける PR 本文を読むので、
  // 音量（volume）フィールドは、常に正しく書くシリアライザー経由だけでなく、ここで固定する。
  // 【補足】posted は今回のラウンドで投稿した指摘数、prevPosted は前回の値。収束傾向（trend）の測定に使うテレメトリ。
  const base = { v: 1 as const, round: 3, findings: [] };

  // 【補足】posted と prevPosted の両方が往復することを確認する。
  it('round-trips both volumes', () => {
    const l = parseLedger(
      serializeLedger({ ...base, posted: 4, prevPosted: 9 }),
    )!;
    expect(l.posted).toBe(4);
    expect(l.prevPosted).toBe(9);
  });

  // 【補足】0 は「収束した」という観測値なので、欠損扱いにせず 0 のまま残す。
  it('keeps zero — a converged round is the observation', () => {
    const l = parseLedger(
      serializeLedger({ ...base, posted: 0, prevPosted: 0 }),
    )!;
    expect(l.posted).toBe(0);
    expect(l.prevPosted).toBe(0);
  });

  it.each([
    ['a float', 2.5],
    ['a negative', -1],
    ['a string', '7'],
    ['null', null],
    ['a NaN', Number.NaN],
  ])(
    'refuses %s in a hand-crafted marker without losing the ledger',
    (_label, bad) => {
      // The real input domain: a body another account wrote. A volume that
      // does not parse costs the trend a point; the work list it rides beside
      // must survive it.
      // 実際の入力領域は、他のアカウントが書いた本文である。解析できない音量のコストは傾向の 1 点を失うことだけで、
      // その横にある作業リストは生き残らなければならない。
      const marker = `<!-- qwen-review-ledger ${JSON.stringify({
        v: 1,
        round: 5,
        findings: [{ id: 'R5-1', sev: 'S', file: 'a.ts', title: 'x' }],
        posted: bad,
      })} -->`;
      const l = parseLedger(marker)!;
      expect(l.round).toBe(5);
      expect(l.findings).toHaveLength(1);
      expect(l.posted).toBeUndefined();
    },
  );

  it('clamps to the cap on write AND on read', () => {
    const over = LEDGER_MAX_VOLUME + 1;
    // Assert the RAW serialized text, not only the round trip: the parser
    // clamps independently, so a round-trip assertion alone passes even when
    // the write side emits the uncapped digits — the byte-budget hazard the
    // cap exists for would reach the posted marker unobserved.
    // 往復だけでなく「生の」直列化テキストを検証する: パーサーは独立して上限をかけるので、往復の検証だけだと、書き込み側が
    // 上限なしの桁を出力しても通ってしまう — 上限が防ぐはずのバイト予算の危険が、気付かれないまま投稿されるマーカーに届く。
    const written = serializeLedger({
      ...base,
      posted: over,
      prevPosted: over,
    });
    expect(written).toContain(`"posted":${LEDGER_MAX_VOLUME}`);
    expect(written).toContain(`"prevPosted":${LEDGER_MAX_VOLUME}`);
    expect(written).not.toContain(String(over));
    expect(
      parseLedger(serializeLedger({ ...base, posted: over }))?.posted,
    ).toBe(LEDGER_MAX_VOLUME);
    // Read side, independently: a hand-crafted marker cannot exceed what the
    // serializer would have written.
    // 読み込み側も独立に: 手作りのマーカーでも、シリアライザーが書いたであろう値を超えられない。
    const marker = `<!-- qwen-review-ledger ${JSON.stringify({
      v: 1,
      round: 2,
      findings: [],
      posted: over,
      prevPosted: over,
    })} -->`;
    const l = parseLedger(marker)!;
    expect(l.posted).toBe(LEDGER_MAX_VOLUME);
    expect(l.prevPosted).toBe(LEDGER_MAX_VOLUME);
  });

  it('sheds itself before the anchor when the byte budget binds', () => {
    // The reported window: a ledger that fits WITH its anchor, plus the
    // bytes of volume, crosses the cap — and the re-render must pay with the
    // telemetry, not with the anchor that scopes the next round's diff.
    //
    // The guard at the end counts PRESSURE windows, not comfortable ones.
    // An earlier version counted every window whose anchor survived without
    // volume, which a sweep can satisfy 100+ times while executing the shed
    // cascade zero times — the assertions would then be vacuous exactly
    // where they matter, and the sweep could drift off the narrow band
    // without anything noticing.
    // 報告された窓（window）: アンカー付きで収まる台帳に音量のバイトを加えると上限を超える — そして描画し直しでは、
    // 次のラウンドの差分の範囲を決めるアンカーではなく、テレメトリで支払わなければならない。
    //
    // 最後のガードは「圧力がかかった」窓を数え、余裕のある窓は数えない。以前の版は音量なしでアンカーが残ったすべての窓を
    // 数えていたが、それは落とすカスケードを一度も実行せずに 100 回以上満たせてしまう — すると検証はまさに重要な場所で
    // 空振りになり、走査（sweep）が狭い帯域から外れても誰も気付かない。
    // 【補足】件数 n と タイトル長を総当たりし、上限付近のさまざまな大きさのマーカーで検証する。
    let pressure = 0;
    for (let n = 24; n <= 32; n++) {
      for (let title = 20; title <= 40; title++) {
        const findings = Array.from({ length: n }, (_, i) => ({
          id: `R3-${i + 1}`,
          sev: 'S' as const,
          file: `src/${'p'.repeat(LEDGER_MAX_FILE - 10)}${i}.ts`.slice(
            0,
            LEDGER_MAX_FILE,
          ),
          title: 't'.repeat(title),
        }));
        const bare: Ledger = {
          v: 1,
          round: 3,
          findings,
          sha: 'deadbeef00112233',
          model: 'qwen3.8-max',
        };
        const bareMarker = serializeLedger(bare);
        const withoutVolume = parseLedger(bareMarker);
        // Only windows whose anchor survives WITHOUT volume can regress.
        // 退行しうるのは、音量「なし」でアンカーが残る窓だけ。
        if (!withoutVolume?.sha || withoutVolume.dropped) continue;
        const withVolume = parseLedger(
          serializeLedger({ ...bare, posted: 12, prevPosted: 9 }),
        )!;
        // The anchor and the work list never pay for telemetry.
        // アンカーと作業リストは、決してテレメトリの代償にならない。
        expect(withVolume.sha).toBe('deadbeef00112233');
        expect(withVolume.findings).toHaveLength(withoutVolume.findings.length);
        // A window is under pressure when both volumes would not have fit.
        // 両方の音量が収まらなかったはずの窓は、圧力がかかっている。
        if (
          bareMarker.length + '"posted":12,"prevPosted":9,'.length >
          LEDGER_MAX_BYTES
        ) {
          pressure++;
          // The carried value sheds first, this round's own count second:
          // `posted` is the next link in the chain the next round reads
          // back, so it survives a rung longer whenever it still fits.
          // 持ち越し値（prevPosted）が先に落ち、このラウンド自身の件数（posted）は後: `posted` は次のラウンドが読み戻す連鎖の
          // 次の環なので、まだ収まる限り 1 段長く残る。
          if (bareMarker.length + '"posted":12,'.length <= LEDGER_MAX_BYTES) {
            expect(withVolume.posted).toBe(12);
            expect(withVolume.prevPosted).toBeUndefined();
          }
        }
      }
    }
    // The sweep must actually reach the band where the cascade runs, or
    // every assertion above is about comfortable markers only.
    // 走査はカスケードが動く帯域に実際に到達しなければならない。さもないと上の検証はすべて余裕のあるマーカーについてのものにすぎなくなる。
    expect(pressure).toBeGreaterThan(0);
  });

  it('survives a truncated work list, unlike the anchor pair', () => {
    // The anchor is withheld when the list is partial because a partial list
    // cannot certify a range. A volume certifies nothing, and a trend that
    // went blank exactly on the rounds that overflow would be blind where it
    // matters most.
    // 一覧が部分的なときにアンカーを差し控えるのは、部分的な一覧では範囲を保証できないから。音量は何も保証しないし、
    // 溢れたラウンドでちょうど空白になる傾向は、最も重要な場面で盲目になってしまう。
    const findings = Array.from(
      { length: LEDGER_MAX_FINDINGS + 5 },
      (_, i) => ({
        id: `R3-${i + 1}`,
        sev: 'S' as const,
        file: `f${i}.ts`,
        title: `finding ${i}`,
      }),
    );
    const l = parseLedger(
      serializeLedger({
        ...base,
        findings,
        sha: 'deadbeef00112233',
        posted: 12,
      }),
    )!;
    expect(l.dropped).toBeGreaterThan(0);
    expect(l.sha).toBeUndefined();
    expect(l.posted).toBe(12);
  });
});

// 【補足】churnRounds（「揺れ」が続いたラウンド数）の検証群。compose-review.ts が読み戻し、指摘が収束しない
// PR に「非収束」の指摘を出すかどうかを決めるのに使う。バイト上限で情報を落とす段階でも残ることと、改ざん値の上限処理を確認する。
describe('the churn streak', () => {
  const base = { v: 1 as const, round: 3, findings: [] };
  // 【補足】round 5・指摘 1 件の手作りマーカーに、over で任意のフィールドを上書きして作るヘルパー（改ざん値の注入用）。
  const handCrafted = (over: Record<string, unknown>) =>
    `<!-- qwen-review-ledger ${JSON.stringify({
      v: 1,
      round: 5,
      findings: [{ id: 'R5-1', sev: 'S', file: 'a.ts', title: 'x' }],
      ...over,
    })} -->`;

  // The boundary is located by the PROPERTY, never by a byte count: the
  // serializer self-sheds, so `serializeLedger(...).length` can never be
  // observed above the cap and any arithmetic built on it measures the shed
  // output rather than the pressure. So: grow the last entry's path a byte
  // at a time until the carried volume is the thing that stops fitting, and
  // keep the render one byte BELOW that as the control.
  //
  // 日本語
  // 境界はバイト数ではなく「性質」で見つける: シリアライザーは自ら情報を落とすので、`serializeLedger(...).length` が上限を
  // 超えて観測されることはなく、それに基づく計算は圧力ではなく落とした後の出力を測ってしまう。そこで、持ち越しの音量が
  // 「収まらなくなるもの」になるまで最後のエントリのパスを 1 バイトずつ伸ばし、その 1 バイト「手前」の描画を対照として残す。
  // 【補足】atTheVolumeBoundary() は { over: prevPosted が落ちる最小の一覧, under: 1 バイト短くて prevPosted が残る一覧 } を返す。
  const withVolume = (findings: LedgerFinding[], over: Partial<Ledger> = {}) =>
    serializeLedger({
      ...base,
      ...over,
      findings,
      posted: 12,
      prevPosted: 9,
    });

  const atTheVolumeBoundary = (over: Partial<Ledger> = {}) => {
    const findings: LedgerFinding[] = [];
    for (let i = 0; i < LEDGER_MAX_FINDINGS; i++) {
      const next: LedgerFinding = {
        id: `R3-${i + 1}`,
        sev: 'S',
        file: `packages/cli/src/commands/review/deep/path/file-${i}.ts`,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      };
      if (withVolume([...findings, next], over).includes('"prevPosted"')) {
        findings.push(next);
      } else {
        break;
      }
    }
    // Whole findings are ~130 bytes each, so the coarse fill lands up to one
    // entry short. Pad the last entry's PATH — the one capped field with room
    // left — until the carried volume is exactly what no longer fits.
    // 指摘 1 件は約 130 バイトなので、粗い埋め方では最大 1 件分足りない。最後のエントリの「パス」— 上限まで余地が残る唯一の
    // フィールド — を、持ち越しの音量がちょうど収まらなくなるまで伸ばす。
    const grow = (n: number): LedgerFinding[] => {
      const fs = findings.slice();
      const last = fs[fs.length - 1];
      fs[fs.length - 1] = { ...last, file: last.file + 'x'.repeat(n) };
      return fs;
    };
    const room = LEDGER_MAX_FILE - findings[findings.length - 1].file.length;
    let pad = 0;
    while (pad < room && withVolume(grow(pad), over).includes('"prevPosted"')) {
      pad++;
    }
    return { over: grow(pad), under: grow(pad - 1) };
  };

  it('keeps the streak through the FIRST byte squeeze', () => {
    // The streak is NOT telemetry: it is the review's own standing claim
    // about the pull request, and `compose-review` reads it back to decide
    // whether to file the non-convergence finding. The pull request most
    // likely to be churning is also the one whose marker is closest to its
    // byte cap, so shedding the streak there would disarm the mechanism on
    // exactly the pull requests it exists for.
    // 連続数（streak）はテレメトリでは「ない」: PR についてのレビュー自身の継続的な主張であり、`compose-review` はそれを
    // 読み戻して非収束の指摘を出すかを決める。揺れている可能性が最も高い PR は、マーカーがバイト上限に最も近い PR でもあるので、
    // そこで連続数を落とすと、まさにこの仕組みが対象とする PR で仕組みを無効にしてしまう。
    const { over, under } = atTheVolumeBoundary({ churnRounds: 3 });
    // The control proves the fixture is AT the boundary rather than merely
    // over-fat: one byte less and the carried volume still fits.
    // 対照は、フィクスチャが単に太りすぎているのではなく境界「ちょうど」にあることを証明する: 1 バイト少なければ持ち越しの音量はまだ収まる。
    expect(withVolume(under, { churnRounds: 3 })).toContain('"prevPosted":9');
    const written = withVolume(over, { churnRounds: 3 });
    expect(written.length).toBeLessThanOrEqual(LEDGER_MAX_BYTES);
    expect(written).not.toContain('"prevPosted"');
    expect(written).toContain('"churnRounds":3');
    expect(parseLedger(written)?.churnRounds).toBe(3);
    expect(parseLedger(written)?.findings).toHaveLength(over.length);
  });

  it('keeps the streak past the rung where the VOLUME itself goes', () => {
    // The census rung alone cannot tell the two placements apart: a streak
    // wrongly nested inside the volume block still survives the first squeeze
    // (the cascade's second rung still writes a volume). The discriminating
    // fixture is the rung where `posted` ITSELF is shed — there the correct
    // placement keeps the streak and the nested one drops it, which is
    // exactly the pull request this mechanism is for: fifty findings, marker
    // at its cap, and the one integer that can end the loop.
    // 調査段階（census rung）だけでは 2 つの配置を区別できない: 誤って音量のブロックの中に入れ子にした連続数も、最初の圧迫は
    // 生き延びる（カスケードの第 2 段はまだ音量を書く）。判別できるフィクスチャは `posted` 「自体」が落ちる段階 — そこでは
    // 正しい配置は連続数を残し、入れ子の配置は落とす。それはまさにこの仕組みが対象とする PR である: 指摘 50 件、マーカーは上限、
    // そしてループを終わらせられる唯一の整数。
    const fat = (n: number): LedgerFinding[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `R3-${i + 1}`,
        sev: 'S' as const,
        file: `packages/cli/src/commands/review/deep/path/file-${i}.ts`,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      }));
    let n = 1;
    let written = '';
    for (; n <= LEDGER_MAX_FINDINGS; n++) {
      written = serializeLedger({
        ...base,
        findings: fat(n),
        posted: 12,
        prevPosted: 9,
        churnRounds: 3,
      });
      if (!written.includes('"posted"')) break;
    }
    // The fixture reached that rung at all — otherwise the assertions below
    // are about a marker that never squeezed and prove nothing.
    // フィクスチャがそもそもその段階に達したことを確認する — さもないと以下の検証は圧迫されなかったマーカーについてのもので、何も証明しない。
    expect(written).not.toContain('"posted"');
    expect(written).toContain('"churnRounds":3');
    expect(parseLedger(written)?.churnRounds).toBe(3);
  });

  it('omits a zero streak rather than spending bytes on it', () => {
    // A converging pull request is the common case; it should cost nothing.
    // 収束している PR がよくあるケースであり、コストはゼロであるべき。
    const written = serializeLedger({ ...base, churnRounds: 0 });
    expect(written).not.toContain('churnRounds');
    expect(parseLedger(written)?.churnRounds).toBeUndefined();
  });

  it.each([
    ['a float', 2.5],
    ['a negative', -1],
    ['a string', '7'],
    ['null', null],
    ['a NaN', Number.NaN],
  ])('refuses %s as a streak without losing the ledger', (_label, bad) => {
    const l = parseLedger(handCrafted({ churnRounds: bad }))!;
    expect(l.findings).toHaveLength(1);
    expect(l.churnRounds).toBeUndefined();
  });

  it('clamps the streak to the round cap on write AND on read', () => {
    // Same domain as `round`, same arithmetic hazard past the cap — and the
    // raw text is asserted for the same reason the volume cap's is: a
    // round-trip alone passes while the write side emits uncapped digits.
    // `round` と同じ値域で、上限を超えたときの計算上の危険も同じ — そして音量の上限と同じ理由で生のテキストを検証する:
    // 往復だけでは、書き込み側が上限なしの桁を出力しても通ってしまう。
    const over = LEDGER_MAX_ROUND + 1;
    const written = serializeLedger({ ...base, churnRounds: over });
    expect(written).toContain(`"churnRounds":${LEDGER_MAX_ROUND}`);
    expect(written).not.toContain(String(over));
    expect(
      parseLedger(handCrafted({ round: LEDGER_MAX_ROUND, churnRounds: over }))
        ?.churnRounds,
    ).toBe(LEDGER_MAX_ROUND);
  });

  it('clamps a recovered streak to the marker’s own round', () => {
    // The streak counts rounds INSIDE the round it rides, so a legitimate
    // marker can never carry more counted rounds than rounds it claims.
    // The marker body is any GitHub user's writable surface: unclamped,
    // `{round: 2, churnRounds: 9999}` beside one honest above-bar round
    // posts "the 10000th round…" on a pull request in its third. Same
    // invariant the finding-id squat filter enforces — a claim about rounds
    // that did not exist is not read.
    // 連続数は自分が乗っているラウンドの「中の」ラウンドを数えるので、正当なマーカーが主張するラウンド数より多くを数えることはない。
    // マーカー本文は GitHub の任意のユーザーが書ける面である: 上限をかけないと、正直な基準超えのラウンド 1 つの横に
    // `{round: 2, churnRounds: 9999}` を置いただけで、3 ラウンド目の PR に「10000 ラウンド目…」と投稿されてしまう。
    // 指摘 ID の居座りフィルターが守るのと同じ不変条件 — 存在しなかったラウンドについての主張は読まない。
    const forged = `<!-- qwen-review-ledger ${JSON.stringify({
      v: 1,
      round: 2,
      findings: [{ id: 'R2-1', sev: 'S', file: 'a.ts', title: 'x' }],
      churnRounds: 9999,
    })} -->`;
    expect(parseLedger(forged)?.churnRounds).toBe(2);
    // A streak AT the round rides untouched — the clamp strips nothing a
    // legitimate marker can carry (round 5 is the handCrafted default).
    // ラウンドちょうどの連続数はそのまま残る — 上限処理は正当なマーカーが運べるものを何も取り除かない（round 5 は handCrafted の既定値）。
    expect(parseLedger(handCrafted({ churnRounds: 5 }))?.churnRounds).toBe(5);
  });
});

describe('the flat streak', () => {
  // Mirror of the churn block above for the floor trigger's streak (#9903):
  // the two fields share the serializer rung and the trust shape, and two
  // mutations of the diff's own lines — nesting the write inside the
  // volume-shed block, and deleting the parse-side clamp — survive the whole
  // suite unless pinned here. The values used are HONEST ones (round 3
  // carries at most 1): the read clamps to the honest maximum, because the
  // signal that advances the streak gates on round >= 3.
  // 上の churn ブロックの鏡写しで、下限トリガー（floor trigger）の連続数（#9903）を扱う: 2 つのフィールドはシリアライザーの
  // 段階と信頼の形を共有しており、差分自身の行への 2 つの変異 — 書き込みを音量を落とすブロックの中に入れ子にすること、
  // 解析側の上限処理を削除すること — は、ここで固定しない限りテスト全体を生き延びてしまう。使う値は「正直な」もの
  // （round 3 なら最大 1）: 連続数を進めるシグナルは round >= 3 を条件にしているので、読み込みは正直な最大値に抑える。
  const base = { v: 1 as const, round: 3, findings: [] };
  const handCrafted = (over: Record<string, unknown>) =>
    `<!-- qwen-review-ledger ${JSON.stringify({
      v: 1,
      round: 5,
      findings: [{ id: 'R5-1', sev: 'S', file: 'a.ts', title: 'x' }],
      ...over,
    })} -->`;

  const withVolume = (findings: LedgerFinding[], over: Partial<Ledger> = {}) =>
    serializeLedger({
      ...base,
      ...over,
      findings,
      posted: 12,
      prevPosted: 9,
    });

  const atTheVolumeBoundary = (over: Partial<Ledger> = {}) => {
    const findings: LedgerFinding[] = [];
    for (let i = 0; i < LEDGER_MAX_FINDINGS; i++) {
      const next: LedgerFinding = {
        id: `R3-${i + 1}`,
        sev: 'S',
        file: `packages/cli/src/commands/review/deep/path/file-${i}.ts`,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      };
      if (withVolume([...findings, next], over).includes('"prevPosted"')) {
        findings.push(next);
      } else {
        break;
      }
    }
    const grow = (n: number): LedgerFinding[] => {
      const fs = findings.slice();
      const last = fs[fs.length - 1];
      fs[fs.length - 1] = { ...last, file: last.file + 'x'.repeat(n) };
      return fs;
    };
    const room = LEDGER_MAX_FILE - findings[findings.length - 1].file.length;
    let pad = 0;
    while (pad < room && withVolume(grow(pad), over).includes('"prevPosted"')) {
      pad++;
    }
    return { over: grow(pad), under: grow(pad - 1) };
  };

  it('keeps the streak through the FIRST byte squeeze', () => {
    // The pull request whose first-time-finding rate never falls is exactly
    // the one whose marker sits at the byte cap; shedding the latched streak
    // there would silently release the floor between rounds 4 and 6.
    // 新規の指摘の割合が決して下がらない PR は、まさにマーカーがバイト上限にある PR である。そこで固定された連続数を落とすと、
    // ラウンド 4 から 6 の間で下限が黙って解除されてしまう。
    const { over, under } = atTheVolumeBoundary({ flatRounds: 1 });
    expect(withVolume(under, { flatRounds: 1 })).toContain('"prevPosted":9');
    const written = withVolume(over, { flatRounds: 1 });
    expect(written.length).toBeLessThanOrEqual(LEDGER_MAX_BYTES);
    expect(written).not.toContain('"prevPosted"');
    expect(written).toContain('"flatRounds":1');
    expect(parseLedger(written)?.flatRounds).toBe(1);
    expect(parseLedger(written)?.findings).toHaveLength(over.length);
  });

  it('keeps the streak past the rung where the VOLUME itself goes', () => {
    // The discriminating rung: a streak wrongly nested inside the volume
    // block survives the first squeeze but sheds with `posted` itself — the
    // correct placement keeps it, on exactly the over-cap markers.
    // 判別できる段階: 誤って音量のブロックの中に入れ子にした連続数は、最初の圧迫は生き延びるが `posted` 自体と一緒に落ちる —
    // 正しい配置なら、まさに上限を超えたマーカーでそれを残す。
    const fat = (n: number): LedgerFinding[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `R3-${i + 1}`,
        sev: 'S' as const,
        file: `packages/cli/src/commands/review/deep/path/file-${i}.ts`,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      }));
    let n = 1;
    let written = '';
    for (; n <= LEDGER_MAX_FINDINGS; n++) {
      written = serializeLedger({
        ...base,
        findings: fat(n),
        posted: 12,
        prevPosted: 9,
        flatRounds: 1,
      });
      if (!written.includes('"posted"')) break;
    }
    expect(written).not.toContain('"posted"');
    expect(written).toContain('"flatRounds":1');
    expect(parseLedger(written)?.flatRounds).toBe(1);
  });

  // 【補足】連続数 0 は出力せず、バイトを使わない。
  it('omits a zero streak rather than spending bytes on it', () => {
    const written = serializeLedger({ ...base, flatRounds: 0 });
    expect(written).not.toContain('flatRounds');
    expect(parseLedger(written)?.flatRounds).toBeUndefined();
  });

  it.each([
    ['a float', 2.5],
    ['a negative', -1],
    ['a string', '7'],
    ['null', null],
    ['a NaN', Number.NaN],
  ])('refuses %s as a streak without losing the ledger', (_label, bad) => {
    const l = parseLedger(handCrafted({ flatRounds: bad }))!;
    expect(l.findings).toHaveLength(1);
    expect(l.flatRounds).toBeUndefined();
  });

  it('clamps the streak to the round cap on write AND on read', () => {
    const over = LEDGER_MAX_ROUND + 1;
    const written = serializeLedger({ ...base, flatRounds: over });
    expect(written).toContain(`"flatRounds":${LEDGER_MAX_ROUND}`);
    expect(written).not.toContain(String(over));
    // The read side clamps TIGHTER — to the honest maximum: at the round
    // cap no honest run has measured more than cap - 2 firing rounds.
    // 読み込み側はより「厳しく」— 正直な最大値に — 抑える: ラウンド上限では、正直な実行が数えられる発火ラウンドは最大で cap - 2。
    expect(
      parseLedger(handCrafted({ round: LEDGER_MAX_ROUND, flatRounds: over }))
        ?.flatRounds,
    ).toBe(LEDGER_MAX_ROUND - 2);
  });

  it('clamps a recovered streak to the honest maximum, not merely the round', () => {
    // The signal that advances the streak gates on round >= 3, so rounds
    // 1–2 are unmeasurable and at round N no honest marker carries more
    // than N - 2. The round-clamp alone admitted `{round: 2, flatRounds: 2}`
    // — a streak the serializer never emits, which the model-side routing
    // reads raw off the side file.
    // 連続数を進めるシグナルは round >= 3 を条件にしているので、ラウンド 1〜2 は測定不能であり、ラウンド N の正直なマーカーは
    // N - 2 より多くを運ばない。ラウンドによる上限だけでは `{round: 2, flatRounds: 2}` を受け入れてしまった — シリアライザーが決して
    // 出力しない連続数であり、モデル側の振り分け処理はそれをサイドファイルからそのまま読む。
    const forged = `<!-- qwen-review-ledger ${JSON.stringify({
      v: 1,
      round: 2,
      findings: [{ id: 'R2-1', sev: 'S', file: 'a.ts', title: 'x' }],
      flatRounds: 9999,
    })} -->`;
    expect(parseLedger(forged)?.flatRounds).toBeUndefined();
    expect(parseLedger(handCrafted({ flatRounds: 9999 }))?.flatRounds).toBe(3);
    // A streak AT the honest maximum rides untouched (round 5 → 3).
    // 正直な最大値ちょうどの連続数はそのまま残る（round 5 → 3）。
    expect(parseLedger(handCrafted({ flatRounds: 3 }))?.flatRounds).toBe(3);
  });
});

describe('the recommendation-code carrier (#10107)', () => {
  // The field is the workflow consumer's ONLY view of the diagnosis's
  // machine-readable half, so the tests pin the two properties that carry
  // the feature: it survives the byte cascade on exactly the over-cap
  // markers where a non-converging loop lives, and it is write-only — a
  // recovered marker contributes no codes, because nothing CLI-side may act
  // on a value another account's writable surface controls.
  // このフィールドは、ワークフロー側の利用者が診断の機械可読な部分を見る「唯一の」窓口なので、テストはこの機能を支える
  // 2 つの性質を固定する: 非収束のループがある、まさに上限超えのマーカーでもバイトのカスケードを生き延びること、
  // そして書き込み専用であること — 復元したマーカーは何のコードも寄与しない。他のアカウントが書ける面が制御する値に基づいて、
  // CLI 側が何かを実行してはならないからだ。
  // 【補足】rec は推奨コード（recommendation code。例: 'root-cause-triage'）の配列。
  const base = { v: 1 as const, round: 3, findings: [] };

  // 【補足】指摘を増やして posted まで落ちる段階に達しても、rec は残ることを確認する。
  it('carries the codes past the rung where the volume sheds', () => {
    const fat = (n: number): LedgerFinding[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `R3-${i + 1}`,
        sev: 'S' as const,
        file: `packages/cli/src/commands/review/deep/path/file-${i}.ts`,
        title: 'x'.repeat(LEDGER_MAX_TITLE),
      }));
    let written = '';
    for (let n = 1; n <= LEDGER_MAX_FINDINGS; n++) {
      written = serializeLedger({
        ...base,
        findings: fat(n),
        posted: 12,
        prevPosted: 9,
        rec: ['root-cause-triage', 'batch-fixes'],
      });
      if (!written.includes('"posted"')) break;
    }
    expect(written).not.toContain('"posted"');
    expect(written).toContain('"rec":["root-cause-triage","batch-fixes"]');
    expect(written.length).toBeLessThanOrEqual(LEDGER_MAX_BYTES);
  });

  // 【補足】空配列や未指定なら rec フィールドを出力しない。
  it('omits an empty or absent set rather than spending bytes on it', () => {
    expect(serializeLedger({ ...base })).not.toContain('"rec"');
    expect(serializeLedger({ ...base, rec: [] })).not.toContain('"rec"');
  });

  // 【補足】書き込み時に、文字列以外・空・長すぎるコードを捨て、重複を除き、件数を LEDGER_MAX_REC_CODES に制限する。
  it('bounds the shape: drops non-strings and overlong codes, dedupes, caps the count', () => {
    const written = serializeLedger({
      ...base,
      rec: [
        'batch-fixes',
        'batch-fixes',
        '',
        'x'.repeat(LEDGER_MAX_REC_CODE + 1),
        7 as unknown as string,
        null as unknown as string,
        ...Array.from({ length: LEDGER_MAX_REC_CODES + 3 }, (_, i) => `c${i}`),
      ],
    });
    const parsed = JSON.parse(
      written.replace('<!-- qwen-review-ledger ', '').replace(' -->', ''),
    ) as { rec: string[] };
    expect(parsed.rec[0]).toBe('batch-fixes');
    expect(parsed.rec).toHaveLength(LEDGER_MAX_REC_CODES);
    expect(new Set(parsed.rec).size).toBe(parsed.rec.length);
    expect(parsed.rec.every((c) => c.length <= LEDGER_MAX_REC_CODE)).toBe(true);
  });

  // 【補足】書き込み専用: マーカーに rec があっても parseLedger() の結果には含めない（改ざん可能な値で CLI が動かないように）。
  it('is write-only: parseLedger recovers no codes from a marker that carries them', () => {
    const written = serializeLedger({ ...base, rec: ['stem-surface'] });
    expect(written).toContain('"rec":["stem-surface"]');
    expect(parseLedger(written)).not.toHaveProperty('rec');
  });

  it('stays comment-safe under the -- escape a code could smuggle', () => {
    // Codes are vocabulary-bound at the write site, but the serializer's
    // escape must hold for the shape bound alone: a `--` inside the payload
    // would close the HTML comment early and spill the tail as visible text.
    // コードは書き込み箇所で語彙が限定されているが、シリアライザーのエスケープは形の制約だけでも成り立たなければならない:
    // ペイロード内の `--` は HTML コメントを早く閉じ、残りを見えるテキストとしてこぼしてしまう。
    const written = serializeLedger({ ...base, rec: ['a--b'] });
    expect(written.indexOf('-->')).toBe(written.length - '-->'.length);
    expect(
      (
        JSON.parse(
          written.replace('<!-- qwen-review-ledger ', '').replace(' -->', ''),
        ) as { rec: string[] }
      ).rec,
    ).toEqual(['a--b']);
  });
});

// 【補足】指摘の分類軸（d = 方向: f=fails-closed / c=certifies-falsely、b = 種別: n=new-surface / r=regression）の検証群。
// フィールド名を 1 文字にしているのはマーカーのバイト節約のため。
describe('the finding axes (#10291)', () => {
  // 【補足】分類済みの軸は往復し、未分類の指摘には d/b を出力しないことを確認する。
  it('round-trips a classified Critical, and spends no bytes on an unclassified one', () => {
    const marker = serializeLedger({
      v: 1,
      round: 3,
      findings: [
        { id: 'R3-1', sev: 'C', d: 'f', b: 'n', file: 'a.ts', title: 'wedge' },
        { id: 'R3-2', sev: 'C', d: 'c', file: 'b.ts', title: 'lie' },
        { id: 'R3-3', sev: 'C', file: 'c.ts', title: 'unclassified' },
      ],
    });
    const back = parseLedger(marker)!;
    expect(back.findings[0]).toMatchObject({ d: 'f', b: 'n' });
    expect(back.findings[1]).toMatchObject({ d: 'c' });
    expect(back.findings[1].b).toBeUndefined();
    expect(back.findings[2].d).toBeUndefined();
    expect(back.findings[2].b).toBeUndefined();
    expect(marker.match(/"d":/g)).toHaveLength(2);
    expect(marker.match(/"b":/g)).toHaveLength(1);
  });

  it('normalises an unrecognised axis instead of dropping the finding — the fields decide nothing', () => {
    // The marker is a cross-environment carrier: a later version adding a
    // third direction, a hand edit, or a foreign marker must not make an
    // older CLI drop the finding from the work list.
    // マーカーは環境をまたいで運ばれるもの: 後のバージョンが 3 つ目の方向を追加しても、手編集や外部のマーカーでも、
    // 古い CLI が指摘を作業リストから捨ててはならない。
    const marker =
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[' +
      '{"id":"R3-1","sev":"C","file":"a.ts","title":"t","d":"x","b":"n"}' +
      ']} -->';
    const parsed = parseLedger(marker)!;
    expect(parsed.findings).toEqual([
      { id: 'R3-1', sev: 'C', file: 'a.ts', title: 't', b: 'n' },
    ]);
    expect(parsed.dropped).toBeUndefined();
    expect(
      normalizeLedgerFinding({
        id: 'R3-1',
        sev: 'C',
        file: 'a.ts',
        title: 't',
        d: 'f',
        b: 'z' as never,
      }),
    ).toEqual({ id: 'R3-1', sev: 'C', file: 'a.ts', title: 't', d: 'f' });
  });

  // 【補足】axesOf() が 1 文字の軸を人が読める語に変換する（全レンダラー共通の 1 箇所の定義）ことを確認する。
  it('spells the axes out once, for every renderer', () => {
    expect(axesOf({ d: 'f', b: 'n' })).toBe('fails-closed, new-surface');
    expect(axesOf({ d: 'c' })).toBe('certifies-falsely');
    expect(axesOf({ b: 'r' })).toBe('regression');
    expect(axesOf({})).toBe('');
  });
});

// 【補足】readClaim() は主張の先頭行から ID・(fix-induced) 印・タイトルを読む。単独の CR（\r）も改行として扱い、
// 2 行目にあるトークンが先頭の枠に入り込まないことを確認する。
describe('readClaim — the head-slot read over a multi-line claim', () => {
  it('splits on a bare CR like every other line model — a second-line token never enters the head slot (#9940 review, audit)', () => {
    expect(readClaim('R1-2:\r(fix-induced) the new hole')).toEqual({
      id: 'R1-2',
      fixInduced: false,
      title: '',
    });
    expect(readClaim('R1-2: (fix-induced) x\rmore').fixInduced).toBe(true);
  });
});

// 【補足】ID の正規形: 'R02-03' のような先頭ゼロ付きの表記を 'R2-3' に揃え、マーカーには 1 通りの綴りだけを書くことを確認する。
describe('canonical ledger ids at the marker (#9940 review, audit 2)', () => {
  it('normalizeLedgerFinding and serializeLedger write the one spelling', () => {
    const f = normalizeLedgerFinding({
      id: 'R02-03',
      sev: 'C',
      file: 'src/a.ts',
      title: 'x',
    });
    expect(f.id).toBe('R2-3');
    expect(canonicalLedgerId('R0-1')).toBe('R0-1');
    expect(canonicalLedgerId('R007-010')).toBe('R7-10');
  });
});
