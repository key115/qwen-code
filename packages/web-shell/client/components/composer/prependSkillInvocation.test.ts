// 【補足】このファイルの役割: prependSkillInvocation.ts の
// computePrependSkillTransaction() のテスト。この関数はスキル起動文字列
// （例: "/review"）をエディタ（CodeMirror）の先頭に挿入するためのトランザクション
// （changes / selection / scrollIntoView）を計算し、既に先頭に付いていれば null を返す。
// ChatEditor.tsx / ChatPane.tsx からスキル選択時に使われる【推測】。
// 「冪等性（同じ操作を繰り返しても二重挿入しない）」と、前方一致の誤判定
// （"/reviewfoo" や "/reviewer" を "/review" 済みと見なさない）を中心に検証する。
import { describe, expect, it } from 'vitest';
import { computePrependSkillTransaction } from './prependSkillInvocation';

describe('computePrependSkillTransaction', () => {
  // 【補足】空のドキュメントでは "<起動文字列> " を位置 0 に挿入し、カーソル（anchor）を挿入文字列の直後に置く。
  it('empty doc: inserts "<invocation> " and puts the cursor after it', () => {
    expect(computePrependSkillTransaction('', '/review')).toEqual({
      changes: { from: 0, to: 0, insert: '/review ' },
      selection: { anchor: '/review '.length },
      scrollIntoView: true,
    });
  });

  // 【補足】既存の下書きがあっても from=0,to=0 の純粋な挿入で、既存テキストは置換しないことを確認する。
  it('non-empty doc: prepends without touching the existing draft', () => {
    expect(computePrependSkillTransaction('foo bar', '/review')).toEqual({
      changes: { from: 0, to: 0, insert: '/review ' },
      selection: { anchor: '/review '.length },
      scrollIntoView: true,
    });
  });

  // 【補足】以下 2 件は冪等性の確認。既に "/review " で始まる、または全文が "/review" のときは null（何もしない）。
  it('is idempotent when the doc already starts with the invocation', () => {
    expect(computePrependSkillTransaction('/review foo', '/review')).toBeNull();
  });

  it('is idempotent when the doc is exactly the invocation', () => {
    expect(computePrependSkillTransaction('/review', '/review')).toBeNull();
  });

  // 【補足】判定は「起動文字列 + 空白」の前方一致なので、空白なしで続く文字列は未挿入扱いになる。
  it('does not treat text glued to the invocation as already prepended', () => {
    expect(
      computePrependSkillTransaction('/reviewfoo', '/review'),
    ).not.toBeNull();
  });

  // 【補足】"/reviewer" のように名前が前方一致する別スキルを誤って挿入済みと判断しないことを確認する。
  it('does not treat a longer skill sharing the prefix as prepended', () => {
    expect(
      computePrependSkillTransaction('/reviewer foo', '/review'),
    ).not.toBeNull();
  });
});
