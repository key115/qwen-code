/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The subject is a plan that stopped describing its own diff.
//
// Chunks are line ranges into a diff FILE, and coverage re-reads the plan from
// its path long after the agents ran. Nothing tied the two together: the plan's
// mtime fences the prompt records, and says nothing about the diff. Rewrite the
// diff mid-run and every chunk id still matches while the lines behind it have
// moved — the review certifies chunk 7 and the agent read a different one.
// 計画が元の差分をもはや表さなくなった場合を確かめる。
// 各区画は差分ファイル内の行範囲であり、確認範囲の検査はエージェントが動いたずっと後にそのパスから計画を読み直す。
// 計画の mtime はプロンプト記録の有効期間を示すが、差分との対応までは保証しなかった。
// 実行中に差分が書き換わると、すべての区画 ID が同じでも行の中身は移動し、エージェントが別のものを読んだのに区画7を確認済みと報告してしまう。

// 【補足】このファイルの役割: lib/selection.ts の単体テスト。
// selection.ts は「計画（plan）がどの差分テキストのどの行範囲を区画（chunk）として選んだか」を
// SHA-256 ダイジェストで記録・照合する。書き込みは lib/report.ts の buildPlanReport() が
// buildSelectionIdentity() を呼び、読み取りは lib/coverage.ts が selectionDrift() で照合する
// （結果は check-coverage.ts が NOTE として表示）。
// ここでは 1) ダイジェストの正規形式と安定性、2) ずれ（drift）検出のメッセージ内容と優先順位、
// 3) 識別情報オブジェクトの形、を検証する。

import { describe, it, expect } from 'vitest';
import {
  buildSelectionIdentity,
  selectionDigest,
  selectionDrift,
  SELECTION_SCHEMA_VERSION,
} from './selection.js';
import type { DiffChunk } from './diff-plan.js';

// 【補足】テスト用の DiffChunk を作るヘルパー。ダイジェストに関係する id/startLine/endLine 以外は
// ダミー値で埋める（TypeScript のアロー関数を const に代入した形で、Java のラムダに近い）。
const chunk = (id: number, startLine: number, endLine: number): DiffChunk => ({
  id,
  startLine,
  endLine,
  lines: endLine - startLine + 1,
  chars: 0,
  maxLineChars: 0,
  oversized: false,
  files: [],
});

// 【補足】基準となる 2 区画と、その区画が指す差分テキスト。各テストはこれを少しだけ変えて比較する。
const CHUNKS = [chunk(1, 1, 100), chunk(2, 101, 200)];
const DIFF = 'diff --git a/a.ts b/a.ts\n@@ -1,1 +1,1 @@\n+x\n';

// 【補足】selectionDigest(): 区画一覧（id と開始・終了行）を JSON 正規形式にしてハッシュする関数。
describe('selectionDigest', () => {
  it('is this exact digest for this chunk list, under this schema version', () => {
    // Every other test here compares a digest with another digest, so none of
    // them notices the canonical form changing — and a plan an older build
    // wrote would then be reported as "edited after it was written". The
    // form is part of `qwen.review-selection/v1`: change it, and this vector
    // and the schema version change with it.
    // 他のテストはどれもダイジェスト同士を比較するため、正規形式自体が変わったことを検出できない。
    // 変われば旧ビルドが書いた計画まで「記録後に編集された」と報告されてしまう。
    // 形式は `qwen.review-selection/v1` の一部なので、変更時はこの既知の入力・出力の組とスキーマバージョンも更新する。
    expect(SELECTION_SCHEMA_VERSION).toBe('qwen.review-selection/v1');
    expect(selectionDigest(CHUNKS)).toBe(
      '8485afc714264017a7114242b7bd0c185c37ec1dc6015c9a9d74dd66440d5aed',
    );
  });

  it('is stable across the order the chunks were emitted in', () => {
    // The selection is a SET of ranges. A plan that listed the same chunks in
    // another order selected the same scope, and a digest that disagreed would
    // report drift on a plan nothing had touched.
    // 選択対象は行範囲の集合。
    // 同じ区画を別の順番で並べた計画も同じ範囲を選んでいる。
    // ダイジェストが一致しなければ、内容を変えていない計画にずれがあると報告してしまう。
    expect(selectionDigest([...CHUNKS].reverse())).toBe(
      selectionDigest(CHUNKS),
    );
  });

  // 【補足】終了行が 1 行ずれただけでもダイジェストが変わる（境界の変化を検出できる）ことを確認する。
  it('changes when a boundary moves', () => {
    expect(selectionDigest([chunk(1, 1, 100), chunk(2, 101, 201)])).not.toBe(
      selectionDigest(CHUNKS),
    );
  });

  it('changes when an id changes, boundaries held', () => {
    // The id is what a launch prompt, a prompt record and a coverage receipt
    // are all keyed by. Two plans with the same ranges under different ids are
    // not the same selection.
    // 起動プロンプト、プロンプト記録、確認範囲の受領記録はすべて区画 ID をキーにする。
    // 同じ行範囲でも ID の異なる二つの計画は同じ選択とはみなせない。
    expect(selectionDigest([chunk(7, 1, 100), chunk(8, 101, 200)])).not.toBe(
      selectionDigest(CHUNKS),
    );
  });

  it('cannot be made to spell two different chunk lists the same way', () => {
    // Hand-joined, `1:1-1` + `12:5-9` and `1:1-11` + `2:5-9` run together
    // into one string once the separator goes…
    // 手で文字列を連結すると、区切りを失った `1:1-1` + `12:5-9` と `1:1-11` + `2:5-9` が同じ文字列になってしまう。
    expect(selectionDigest([chunk(1, 1, 1), chunk(12, 5, 9)])).not.toBe(
      selectionDigest([chunk(1, 1, 11), chunk(2, 5, 9)]),
    );
    // …and no separator survives a reader's input: it digests a PARSED plan,
    // where nothing has checked that `endLine` is a number, so a string can
    // carry the separator itself and fold two chunks into one.
    // 読み取り側は解析済みの計画からダイジェストを求める。
    // この段階では `endLine` が数値かは未検証なので、文字列自体に区切り文字を含められ、区切りを設けても二つの区画を一つと区別できなくなる。
    // 【補足】`as unknown as DiffChunk[]` は型を強制的に読み替える二段キャスト。
    // 型検査を通らない「壊れた JSON 由来の値」をわざと作るために使う（Java のキャストと違い実行時検査はない）。
    const two = [chunk(1, 1, 100), chunk(2, 101, 200)];
    const folded = [
      { id: 1, startLine: 1, endLine: '100\u00002:101-200' },
    ] as unknown as DiffChunk[];
    expect(selectionDigest(folded)).not.toBe(selectionDigest(two));
  });

  // 【補足】開始行だけの変化も検出できること（終了行だけハッシュする誤実装を防ぐ）。
  it('changes when only a start moves', () => {
    expect(selectionDigest([chunk(1, 1, 100), chunk(2, 101, 200)])).not.toBe(
      selectionDigest([chunk(1, 1, 100), chunk(2, 102, 200)]),
    );
  });

  it('does not throw on a field a template literal cannot print', () => {
    // A parsed plan can hold `{ "toString": 1 }` where a number belongs.
    // 解析済みの計画では本来数値の箇所に `{ "toString": 1 }` が入っていることもある。
    const odd = [
      { id: 1, startLine: { toString: 1 }, endLine: 100 },
    ] as unknown as DiffChunk[];
    // 【補足】テンプレートリテラルで連結すると toString が関数でないため例外になる。
    // JSON.stringify ベースの正規形式なら例外にならないことを確かめている。
    expect(() => selectionDigest(odd)).not.toThrow();
  });

  // 【補足】1〜200 行を 1 区画で覆う計画と、2 区画に分けて覆う計画は別物として扱われること。
  it('distinguishes one chunk from two that tile the same lines', () => {
    expect(selectionDigest([chunk(1, 1, 200)])).not.toBe(
      selectionDigest(CHUNKS),
    );
  });
});

// 【補足】selectionDrift(): 記録済みの識別情報と現在の差分・区画を比べ、ずれがあれば理由の文字列、
// なければ null を返す（例外は投げない）。メッセージの文言と、修復方法（re-capture / re-plan）を検証する。
describe('selectionDrift', () => {
  const identity = buildSelectionIdentity(DIFF, CHUNKS);

  // 【補足】記録時と同じ入力なら null（ずれなし）を返す基本ケース。
  it('reports nothing when the diff and the chunks are unchanged', () => {
    expect(selectionDrift(identity, DIFF, CHUNKS)).toBeNull();
  });

  it('reports nothing for a plan too old to carry an identity', () => {
    // Absence of evidence, not evidence of drift. Every plan written before
    // this field existed is old, not wrong, and narrating a defect at every
    // reader on every pre-existing plan would be a false record.
    // 証拠がないことは、ずれが発生した証拠ではない。
    // フィールド導入前の計画は古いだけで、これを読むたびに欠陥があると報告すれば事実と異なる記録になる。
    expect(selectionDrift(undefined, DIFF, CHUNKS)).toBeNull();
    expect(selectionDrift(null, DIFF, CHUNKS)).toBeNull();
  });

  it('names the diff when its content changed under the plan', () => {
    const drifted = selectionDrift(identity, `${DIFF}+one more line\n`, CHUNKS);
    expect(drifted).toMatch(/diff file has changed/);
    // The repair is an operator's, and the message says which one: nothing an
    // agent does can fix a moved line range.
    // 修復するのは運用者で、メッセージにはどの操作が必要かを示す。
    // 移動した行範囲はエージェントの操作では直せない。
    expect(drifted).toMatch(/re-capture the diff and re-plan/);
  });

  it('names the boundaries when the plan was edited in place', () => {
    const edited = [chunk(1, 1, 120), chunk(2, 121, 200)];
    const said = selectionDrift(identity, DIFF, edited);
    expect(said).toMatch(/chunk boundaries do not match/);
    // The repair is the plan's, not the diff's: the diff matched.
    // 差分は元と一致したので、修復するのは計画の方。
    expect(said).toMatch(/— re-plan$/);
    expect(said).not.toMatch(/re-capture/);
  });

  it('refuses an identity from a schema it cannot read', () => {
    // A reader that cannot interpret a field must say so, not skip it: silently
    // ignoring a future schema is how a check stops running without anyone
    // noticing it stopped.
    // 解釈できないフィールドはその旨を明示する。
    // 将来のスキーマを黙って読み飛ばすと、誰も気付かないうちに検査が行われなくなる。
    const future = { ...identity, schemaVersion: 'qwen.review-selection/v2' };
    const said = selectionDrift(future, DIFF, CHUNKS);
    expect(said).toMatch(/cannot\s+read/);
    expect(said).toContain(SELECTION_SCHEMA_VERSION);
    // The value found is plan JSON, and this string reaches a terminal and
    // an orchestrator: it is not echoed, whatever it holds.
    // 見つかった値は計画の JSON から来ており、メッセージは端末とオーケストレーターに届く。
    // 値の内容にかかわらず、そのまま出力しない。
    expect(said).not.toContain('v2');
    const hostile = { ...identity, schemaVersion: 'x\u202e'.repeat(50_000) };
    expect(selectionDrift(hostile, DIFF, CHUNKS)).toBe(said);
  });

  it('names an identity whose digests are missing as unreadable, not as drift', () => {
    // A hand-edited or half-written identity is not evidence that the diff
    // moved: comparing `undefined` against the actual hash would read as
    // "the diff file has changed" and send the operator to re-capture a diff
    // that never did.
    // 手編集や途中までの書き込みで識別情報が不完全でも、差分が変わった証拠にはならない。
    // `undefined` と実際のハッシュを比較すると「差分ファイルが変わった」と誤認し、変わっていない差分を運用者に取得し直させてしまう。
    // 【補足】分割代入（destructuring）と残余パターン `...halfWritten` で、
    // sourceArtifactSha256 だけを取り除いたコピーを作っている。
    const { sourceArtifactSha256: _dropped, ...halfWritten } = identity;
    const said = selectionDrift(halfWritten, DIFF, CHUNKS);
    expect(said).toMatch(/missing its digests/);
    expect(said).not.toMatch(/diff file has changed/);
  });

  it('names a changed diff first when the boundaries moved as well', () => {
    // Re-capturing is the repair that also fixes the other; "re-plan" alone
    // would leave the plan over a diff that still moved.
    // 差分を取り直せばもう一方も修復できる。
    // 「計画を作り直す」だけでは、変更された差分に基づく計画のまま。
    const edited = [chunk(1, 1, 120), chunk(2, 121, 200)];
    expect(selectionDrift(identity, `${DIFF}+more\n`, edited)).toMatch(
      /diff file has changed/,
    );
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行が [形の名前, 不正なダイジェスト文字列] で、%s に名前が入る。
  it.each([
    ['empty', ''],
    ['truncated', 'abc123'],
    ['re-cased', 'A'.repeat(64)],
    ['over-long', 'a'.repeat(65)],
    ['prefixed', `x${'a'.repeat(64)}`],
  ])(
    'names a %s digest as unreadable, not as a diff that changed',
    (_shape, bad) => {
      // A string that is not a sha256 compares unequal to the actual hash
      // just as `undefined` does — and would send the operator to re-capture
      // a diff that never moved. Either half, since both are compared.
      // SHA-256 でない文字列は `undefined` と同様、実際のハッシュと一致しない。
      // そこで差分が変わったと報告すると不要な再取得を促してしまう。
      // 二つのダイジェストを比較するため、どちらの場合も検証する。
      for (const field of ['sourceArtifactSha256', 'selectionSha256']) {
        const said = selectionDrift(
          { ...identity, [field]: bad },
          DIFF,
          CHUNKS,
        );
        expect(said).toMatch(/not a sha256/);
        expect(said).not.toMatch(/has changed|do not match/);
      }
    },
  );

  // 【補足】selectionSha256 の側が欠けた場合も「ずれ」ではなく「読めない」と報告されること。
  it('names a missing boundary digest as unreadable too', () => {
    const { selectionSha256: _dropped, ...half } = identity;
    expect(selectionDrift(half, DIFF, CHUNKS)).toMatch(/missing its digests/);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['non-finite', Number.POSITIVE_INFINITY],
    ['a string', '100'],
  ])('names a %s line number as that, instead of digesting it', (_n, bad) => {
    // JSON folds a missing boundary, `null` and `Infinity` into one spelling,
    // so digested they would be three different chunk lists under one digest
    // — and `Infinity` is a range every read "covers". Either end of the
    // range, since both are digested.
    // JSON では範囲境界の欠落、`null`、`Infinity` が同じ形になる。
    // ダイジェストを求めるだけでは三つの違う区画一覧が同一とされ、`Infinity` ならどの読み取りも範囲を「確認」したことになる。
    // 開始と終了の両方がダイジェストに入るので両側を調べる。
    for (const field of ['startLine', 'endLine']) {
      const odd = [
        chunk(1, 1, 100),
        { ...chunk(2, 101, 200), [field]: bad },
      ] as unknown as DiffChunk[];
      const said = selectionDrift(identity, DIFF, odd);
      expect(said).toMatch(/not a pair of numbers/);
      expect(said).toMatch(/re-plan$/);
    }
  });

  // 【補足】文字列や配列など、オブジェクトでない selection フィールドを拒否し、修復方法 re-plan を示すこと。
  // typeof [] は 'object' になるため、配列は別途判定が必要である点に注意。
  it('refuses a `selection` that is not an object', () => {
    expect(selectionDrift('nope', DIFF, CHUNKS)).toMatch(/not an object/);
    expect(selectionDrift([identity], DIFF, CHUNKS)).toMatch(/not an object/);
    // Every message names its repair; this one had none.
    // どのメッセージにも修復方法があるべきだが、これには含まれていなかった。
    expect(selectionDrift('nope', DIFF, CHUNKS)).toMatch(/re-plan$/);
  });
});

// 【補足】buildSelectionIdentity(): 計画作成時に plan JSON の `selection` に書き込む識別情報を作る。
describe('buildSelectionIdentity', () => {
  it('records the schema and the two digests, and nothing else', () => {
    // Nothing else, on purpose: a count cannot disagree once the boundary
    // digest matches, and a line count would duplicate the plan's own. A
    // field no reader checks can only ever be wrong.
    // ほかの項目は意図的に持たない。
    // 境界のダイジェストが一致すれば区画数は食い違わず、行数は計画にすでにある。
    // 読み手が検査しないフィールドは不整合の原因にしかならない。
    const id = buildSelectionIdentity(DIFF, CHUNKS);
    expect(Object.keys(id).sort()).toEqual([
      'schemaVersion',
      'selectionSha256',
      'sourceArtifactSha256',
    ]);
    expect(id.schemaVersion).toBe(SELECTION_SCHEMA_VERSION);
    expect(id.sourceArtifactSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(id.selectionSha256).toBe(selectionDigest(CHUNKS));
  });

  it('digests the diff TEXT: a different text is a different identity', () => {
    // Against a digest that ignores its input — a constant, the chunk list,
    // a re-encoded form — which a same-text comparison cannot tell apart
    // from the real thing.
    // 同じテキストだけの比較では、正規のダイジェストと、入力を無視した定数、区画一覧のハッシュ、再エンコードした形式のハッシュとを区別できない。
    // それらの誤った求め方も検出する。
    const a = buildSelectionIdentity(DIFF, CHUNKS);
    const moved = buildSelectionIdentity(`${DIFF}+moved\n`, CHUNKS);
    expect(moved.sourceArtifactSha256).not.toBe(a.sourceArtifactSha256);
    // …and the boundary digest does not move with the text.
    // 境界のダイジェストは本文だけが変わっても動かない。
    expect(moved.selectionSha256).toBe(a.selectionSha256);
  });
});
