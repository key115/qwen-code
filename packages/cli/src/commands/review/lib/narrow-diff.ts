/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Narrow a PR's own diff to the part that changed since an anchor.
//
// This replaces a containment ORACLE. The previous design captured
// `anchor..head` separately, published it as the review scope, and then tried
// to prove after the fact that every hunk in it also appeared in the PR's own
// `base..head` diff — because a comment anchored on a line GitHub's PR diff
// does not display answers 422 and takes the whole all-or-nothing Create
// Review call with it.
//
// That proof was a hand-written match over two rendered unified diffs, and its
// acceptance surface was unbounded: six review rounds each closed the reported
// entrances and the next round found new ones — count-less headers, deletion
// junctions, lossy UTF-8 decodes, cross-hunk double-spends, content matched
// without position. Every one was the same shape: something the delta carried
// that the PR's diff did not display, arriving through a gap in the match.
//
// So the scope is not checked against the PR's diff any more; it is BUILT from
// it. The delta is read only to learn which post-image line ranges changed
// since the anchor, and the published text is assembled out of the full
// capture's own hunks. Every line the review sees is therefore a line GitHub
// displays, by construction rather than by proof, and the whole family of
// defects — along with the two refusal reasons that existed to report it —
// cannot recur.
//
// The one judgment left — which of the full capture's hunks the delta's
// ranges corroborate — fails closed the same way. A delta hunk no full hunk
// corroborates (overlaps its new-side range AND shares a changed line with,
// keyed by new-side junction) is a netted-out undo OR a Myers misplacement,
// and two alignment-dependent
// rendered diffs cannot tell those apart, so its section is emitted whole:
// over-inclusion re-reviews lines GitHub displays, while a dropped change
// would be certified unreviewed by the ledger.
//
// The two captures' NEW-side line numbers are comparable because both end at
// the same head commit. That is the only cross-capture fact this needs, and it
// is the one fact that was never in doubt.
// PR 自身の差分を、基準点からの変更範囲に絞る。
// これは包含判定器（containment oracle）を置き換えるものである。
// 以前は anchor..head を別に取得してレビュー対象として公開し、その各ハンクが PR 自身の base..head 差分にもあると後から証明しようとしていた。
// GitHub のPR差分に表示されない行へコメントを付けると422になり、一括の Create Review 呼び出し全体が失敗するためである。
// 手書きの照合では二つの unified diff を突き合わせ、行数を省略した見出し、削除の接合位置、情報が失われる UTF-8 デコード、ハンク間での同じ行の再利用、位置を無視した内容一致などが漏れた。
// 6回のレビューで毎回、前の指摘を直しても別の漏れが見つかり、いずれも増分側だけにある箇所が対象に紛れるという問題だった。
// そこでPR差分から対象を組み立てる。
// 増分側は基準点以降の変更後の行範囲を知るためだけに読み、公開する文は完全な差分のハンクから取る。
// これで表示する全行が GitHub にも存在し、この種類の不具合と専用の二つの拒否理由を取り除ける。
// 完全な差分のどのハンクに対応するか判断できない場合も、安全側に倒す。
// 新しい側の行範囲が重なり、その側の接合位置を基準に変更行を共有するハンクがなければ、差し戻しで変更が相殺された可能性と Myers の整列位置がずれた可能性を、独立に表示した二つの差分だけでは区別できない。
// そこで節全体を出す。
// 広めに含めれば GitHub が表示する行を再確認するだけだが、取りこぼすと台帳が未確認の変更を確認済みにしてしまう。
// 両方とも同じ head コミットで終わるので、新しい側の行番号は比較できる。
// 取得結果をまたいで必要なのは、この確かな事実だけである。
//
// 【補足】このファイルの役割: 増分レビュー（前回レビューした地点＝anchor 以降の変更だけを見るラウンド）で、
// PR 全体の差分（base..head）を「anchor 以降に触られたファイルの節」だけに絞り込む。
// - 呼び出し元: ../fetch-pr.ts が selectNarrowing() → (incremental-scope.ts の widenScope で 1 ホップ拡張) →
//   assembleSections() の順に呼ぶ。narrowToDelta() はその 2 段を 1 回で行う簡易版。
// - 出力は常に base..head 側のテキストから切り出すため、GitHub の PR 差分に存在しない行が
//   レビュー対象に混ざらない（存在しない行へのコメントは 422 で Create Review 全体が失敗する）。
// - 判断に迷う場合は null（＝絞り込まず全範囲をレビュー）か「節を丸ごと出す」側に倒す（fail closed）。
// - 【注意: 実装との差異】上の英語ヘッダーは「増分の行範囲がどのハンクを裏付けるか」の判断が残ると書くが、
//   現在の実装はファイル単位で、増分が触れたファイルの節を丸ごと出すだけでハンク単位の照合はしない
//   （selectNarrowing() 末尾のコメントを参照）。

import { parseDiff } from './diff-plan.js';

/**
 * The PR's own hunks that overlap what changed since the anchor.
 *
 * `fullBytes` is `base..head` — exactly what GitHub renders. `deltaBytes` is
 * `anchor..head`, read for its post-image ranges and nothing else: not one of
 * its bytes reaches the result.
 *
 * Returns null when there is nothing to narrow to — the caller keeps the full
 * range, which is always safe because it is the review the round would have
 * done anyway. Null covers, deliberately treated alike: a capture on EITHER
 * side that did not decode, a delta carrying a path the full capture does not
 * carry at all — the canonical "undo per feedback" round lands here when the
 * undone file no longer appears in `base..head` — and a rename the full
 * capture keys differently (git's rename detection resolved differently
 * across the two ranges, so the change would drop from the scope under the
 * key mismatch). A delta whose ranges miss the full capture's hunks does NOT
 * land here: a missed hunk might be a netted-out undo, but it might equally
 * be a change the two captures position disjointly, so the join fails closed
 * for it — the section is emitted whole, never dropped.
 */
// 基準点以降の変更に重なる、PR 自身のハンクを返す。
// fullBytes は GitHub が表示する base..head、deltaBytes は anchor..head で、後者は変更後の範囲だけを読み、そのバイトを結果には含めない。
// 絞る対象が決まらないときは null で、呼び出し側がもともとレビューするはずだった全範囲を保つ。
// どちらかがデコード不能な場合、増分のパスが完全な差分にない場合（指摘を受けて変更を取り消し base..head からファイルが消えた場合など）、リネーム検出のずれで同じ変更に別のキーが付いた場合を同じ扱いにする。
// 一方、増分の行範囲が完全な差分のハンクに当たらないときは null にしない。
// 変更の相殺か、整列位置の違いか判断できないので、該当の節全体を出し、変更を捨てない。
// 【注意: 実装との差異】現在の selectNarrowing() は増分のハンクの行範囲を照合せず、増分が触れたパス（とリネーム）だけを使い、
// 触れたファイルの節を丸ごと返す（selectNarrowing 末尾の「Whole SECTIONS」コメント参照）。「重なるハンクを返す」「変更後の範囲を読む」
// という記述はハンク単位だった旧設計の名残。
export function narrowToDelta(
  fullBytes: Buffer,
  deltaBytes: Buffer,
): Buffer | null {
  const selection = selectNarrowing(fullBytes, deltaBytes);
  return selection === null
    ? null
    : assembleSections(selection, selection.touched);
}

/** A parsed section of the full capture, as `parseDiff` reads it. */
// parseDiff が読み取った、完全な差分の一つの節。
type FullSection = ReturnType<typeof parseDiff>['files'][number];

/**
 * What the narrowing decided, before it assembles anything.
 *
 * Exposed because the scope is not always exactly what the delta touched: the
 * one-hop widening adds still-clean files that import a touched one, and it
 * needs the same guards to have passed and the same sections to assemble out
 * of. Keeping one selection means the widening cannot re-derive a set the
 * refusals above already ruled out.
 */
// 結果を組み立てる前の絞り込みの判断を公開する。
// 実際の範囲には、変更対象を直接インポートしている未変更ファイルまで加わることがある。
// その拡張も同じ条件の検査を通り、同じ節を使う必要がある。
// 選択処理を共有し、上記で拒否した集合を拡張側が独自に計算し直すのを防ぐ。
export interface NarrowSelection {
  /** The full capture's sections, in the order it rendered them. */
  // 完全な差分の各節を、元の表示順で保持する。
  readonly sections: readonly FullSection[];
  /** The full capture, decoded — the text every emitted line comes from. */
  // デコード済みの完全な差分。
  // 結果の各行はすべてこのテキストから取る。
  readonly fullText: string;
  /** Paths the delta touched. Every one is carried by the full capture. */
  // 増分で変更されたパス。
  // どれも完全な差分に存在する。
  readonly touched: ReadonlySet<string>;
}

/** The guard-and-select half of `narrowToDelta`. Null for the same reasons. */
// narrowToDelta のうち、条件の検査と対象選択を行う部分。
// 同じ理由で null を返す。
export function selectNarrowing(
  fullBytes: Buffer,
  deltaBytes: Buffer,
): NarrowSelection | null {
  // Bytes in, bytes out. The selection below runs on decoded text, because
  // that is what `parseDiff` reads — so a capture that does not survive UTF-8
  // cannot be reassembled faithfully: re-encoding would write bytes git never
  // produced and give `diffSha256` a value naming a file nobody captured. A
  // fatal decode rejects exactly those bytes, without materializing a
  // re-encoded full-size copy just to compare, and it runs on BOTH captures:
  // a lossily pre-decoded delta folds an invalid path byte onto U+FFFD, which
  // can collide with a legitimate U+FFFD path the full capture carries and
  // select hunks of a file that never changed since the anchor. Such a round
  // keeps the full range, which is the original bytes untouched.
  // バイト列を受け取り、バイト列で返す。
  // 選択は parseDiff が読むデコード済みテキストを使うので、UTF-8 として忠実に復元できない差分は組み直せない。
  // 再エンコードすると Git が出していないバイトを書き、diffSha256 が誰も取得していないファイルを指してしまう。
  // デコードエラーを拒否すれば、比較用の同サイズの再エンコード済みコピーは不要。
  // この検査は両側で行う。
  // 不正なパスのバイトを U+FFFD に置き換えた増分は、完全な差分に実在する U+FFFD を含む別パスと衝突し、基準点以降に変わっていないファイルのハンクを選び得る。
  // その場合は元のバイト列の全範囲をそのまま使う。
  const decode = (bytes: Buffer): string | null => {
    try {
      return new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
    } catch {
      return null;
    }
  };
  // 【補足】TextDecoder の fatal: true は不正な UTF-8 で例外を投げる設定（既定では U+FFFD に置換して黙って続行する）。
  // ignoreBOM: true は先頭の BOM を取り除かずに残す設定で、元のバイト列を忠実に再現するため。
  const fullText = decode(fullBytes);
  const deltaText = decode(deltaBytes);
  if (fullText === null || deltaText === null) return null;
  if (fullText.trim() === '' || deltaText.trim() === '') return null;
  const full = parseDiff(fullText);
  const delta = parseDiff(deltaText);
  if (full.files.length === 0 || delta.files.length === 0) return null;

  /**
   * Every path the delta touched.
   *
   * A set, not ranges. Narrowing is per FILE now, so the only question a path
   * has to answer is whether the round touched it at all — which also makes a
   * hunk-less section (a mode change, a pure rename, a binary replacement)
   * ordinary rather than a special case: it touches the path, so its section
   * is emitted, exactly like any other.
   */
  // 増分が変更したすべてのパスを、行範囲ではなく集合として持つ。
  // 現在の絞り込みはファイル単位なので、今回そのパスに触れたかだけを判定する。
  // モード変更、名前だけの変更、バイナリ置き換えなどハンクのない節も、他と同じく対象パスなら節を出す。
  const touched = new Set(delta.files.map((f) => f.path));

  // The two captures can key the same change differently whenever git's
  // rename detection resolves differently across the two ranges —
  // `base..head` is a two-tree diff with no intermediate tree. Either shape
  // of divergence is a change the PR's diff displays that would silently drop
  // from the published scope, so refuse to narrow instead: the round keeps
  // the full range, which still displays it.
  //
  // Shape one: a delta path the full capture does not carry at all.
  // Git が二つの範囲で異なるリネーム判定をすると、同じ変更に別のキーが付き得る。
  // base..head は中間ツリーを含まない2ツリー間の差分である。
  // どちらのずれ方でも、PRに表示されている変更が公開範囲から黙って落ちるため、絞り込みを見送り、変更が見える全範囲を維持する。
  // 一つ目は増分のパスが完全な差分にまったくない場合。
  const fullPaths = new Set(full.files.map((f) => f.path));
  for (const p of touched) {
    if (!fullPaths.has(p)) return null;
  }
  // Shape two: a rename the full capture does not key as the SAME rename.
  // The path guard cannot see it — the delta keys the rename under the NEW
  // path, which the full capture also carries (as a plain addition), while
  // the rename's deletion half sits under the OLD path, keyed only in the
  // full capture.
  // 二つ目は、完全な差分で同じリネームとして記録されていない場合。
  // 増分のキーである新パスは完全な差分にも単なる追加として登場するため、パスの有無では検出できない。
  // リネームの削除側に対応する旧パスは完全な差分だけがキーとして持つ。
  // 【補足】fullRenames: 新パス → 旧パス の対応表。増分側のリネーム（新パス, 旧パス）が完全な差分の
  // 対応と一致しなければ、リネーム判定がずれたとみなして絞り込みを諦める（null）。
  const fullRenames = new Map<string, string>();
  for (const f of full.files) {
    if (f.renameFrom !== undefined) fullRenames.set(f.path, f.renameFrom);
  }
  for (const f of delta.files) {
    if (
      f.renameFrom !== undefined &&
      fullRenames.get(f.path) !== f.renameFrom
    ) {
      return null;
    }
  }

  // Whole SECTIONS, not selected hunks.
  //
  // The two captures are independent Myers alignments over overlapping
  // content, so the hunk a change lands in is not stable between them: a run
  // of identical lines — blank runs, repeated imports, regenerated tables —
  // lets the same edit be attributed to the run's front in one capture and
  // its back in the other. Four rounds of review each closed the reported
  // position-divergence entrance and the next round found another, because
  // matching hunks across two alignments is a heuristic over arbitrary
  // content, exactly like the containment oracle this file replaced. The
  // failure was worse than the oracle's, too: a dropped hunk left the round
  // reporting `effective: true`, and the ledger then certified head as the
  // next anchor, so the change was never reviewed by any round.
  //
  // What IS stable is which FILE a change belongs to — file identity, which
  // the path and rename guards above already fail closed on. So the unit of
  // narrowing is the file: a section the delta touched is emitted whole, and
  // a section it did not touch is dropped. Nothing the delta performed can
  // fall out of a section that is emitted entire, and every emitted line is
  // still a line the PR's own diff displays.
  //
  // The cost is real and bounded: within a touched file the round reviews all
  // of that file's PR hunks, not only the ones that moved since the anchor.
  // The saving incremental review exists for is the untouched files — a round
  // touching 2 of 40 reviews 2 — and that is untouched by this.
  // 選んだハンクだけではなく、節全体を使う。
  // 二つの差分は重複する内容を独立した Myers 法で整列するので、同じ編集が属するハンクは一致するとは限らない。
  // 連続する空行、反復する import、再生成した表などでは、片方が列の冒頭、もう片方が末尾に編集を割り当て得る。
  // 4回のレビューで位置のずれを直すたび別のケースが現れた。
  // 任意の内容に対し二つの整列結果のハンクを照合するのは、以前の包含判定と同じく推定にすぎない。
  // ハンクを落としても effective: true と報告し、台帳が head を次の基準点に認定して、その変更がどのラウンドでも確認されなくなるため、以前より影響も大きかった。
  // 一方、変更が属するファイルの同一性は、上記のパスとリネームの検査で不確かな場合に拒否できる。
  // そこで対象はファイル単位とし、増分で変更した節を丸ごと残し、それ以外を外す。
  // 残った節の変更は取りこぼさず、出力各行は PR 自身の差分にもある。
  // 変更ファイル内では基準点以来動いていないハンクも再確認するが、負担はそのファイル内に限られる。
  // 増分レビューの主な節約は未変更ファイルを外すことで、40ファイル中2件に変更があれば確認は2件のままである。
  return { sections: full.files, fullText, touched };
}

/**
 * The named sections of the full capture, in the capture's own order.
 *
 * Null when `paths` selects nothing — the same "nothing to narrow to" the
 * caller turns into a full-range round.
 */
// 指定した節を完全な差分の順序で返す。
// paths が一つも選ばなければ「絞る対象なし」の null とし、呼び出し側がラウンド全体の範囲に戻す。
export function assembleSections(
  selection: NarrowSelection,
  paths: ReadonlySet<string>,
): Buffer | null {
  // 1-based line numbers throughout, matching `parseDiff`'s own coordinates.
  // 行番号は parseDiff の座標と同じくすべて1始まり。
  const lines = selection.fullText.split('\n');
  const selected: Array<[number, number]> = [];
  for (const file of selection.sections) {
    if (!paths.has(file.path)) continue;
    selected.push([file.diffStart, file.diffEnd]);
  }

  if (selected.length === 0) return null;
  // Assemble without spreading the ranges into a single `push`: a section can
  // exceed the argument-count ceiling (~125k lines), and this path exists for
  // exactly the large long-lived PRs that carry such sections. Safe to
  // encode: every line here came from text that decoded cleanly above.
  // 行範囲全体を展開して一度の push に渡さず、順番に組み立てる。
  // 一つの節が引数の上限（約12万5千行）を超え得る。
  // この経路はまさにそうした節を持つ長期の大型PRのためにある。
  // 各行は上で正しくデコードできたテキスト由来なのでエンコードできる。
  // 【補足】diffStart/diffEnd は parseDiff が返す節の 1 始まり・両端含む行範囲。
  // Array.prototype.slice(from - 1, to) は 0 始まり・終端を含まないので、この変換で同じ範囲になる。
  const parts = selected.map(([from, to]) =>
    lines.slice(from - 1, to).join('\n'),
  );
  return Buffer.from(parts.join('\n') + '\n', 'utf8');
}
