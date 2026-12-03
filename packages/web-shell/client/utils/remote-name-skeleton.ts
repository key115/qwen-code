// 【補足】このファイルの役割: 見た目がそっくりな git リモート名（ホモグリフ）を検出するための
// 「skeleton（骨格文字列）」を計算する。詳しくは remoteNameSkeleton の説明を参照。
import { CONFUSABLE_PROTOTYPES } from './unicodeConfusables';

// The Unicode TR39 confusables fold: two names whose per-code-point
// prototypes match ink (nearly) identically through NO invisible
// character — a ligature (`of\uFB01ce` vs `office`), a dotless `ı`, a
// Kelvin sign, a cross-script twin — so the per-property arms alone
// have no last corner. The TABLE answers first: its prototype is the
// authoritative one (a Greek lunate sigma Ϲ folds to C — normalizing
// first would route it through Σ to a different class, defeating the
// entry the table carries for exactly this pair). Rows mark by
// COLLISION with a sibling's skeleton, never by a blanket non-ASCII
// test: a lone `上游` (no table entry) keeps its own skeleton and stays
// plain.
//
// A code point the table does not list is decided by its PARTS, and
// which parts matters: a remote name may spell the same character
// precomposed or decomposed, and the entrance NFC recomposes canonical
// spellings so both offer the same code points to the direct branch.
// The fallback walks the canonical parts first — each with its own
// table chance — and only then folds compatibility shapes, or the two
// spellings part company (`\u1E9B`, whose one-step NFKD would flatten
// its own `ſ` part to `s` before the table could answer `f` for it).
// The generator resolves every prototype in this same space, so the
// table agrees with the fold in both directions and
// canonically-equivalent names share a skeleton whichever spelling
// they arrive in (`i\u0146fra` and `in\u0327fra`, NFC and NFD alike).
// Known limitation: a confusable base plus an
// extra combining mark (K+M beside its prototype spelling P+M) can
// still split when the folded marks land in equal combining class —
// unifying that class needs a combining-class-aware comparison space
// (follow-up), not this fold.
//
// 日本語
// Unicode TR39 の confusables（見間違えやすい文字）畳み込み。コード点ごとのプロトタイプが一致する
// 2 つの名前は、不可視文字を一切使わずに（ほぼ）同じ見た目で描画される。合字（`ofﬁce` と
// `office`）、点のない `ı`、ケルビン記号、別の文字体系の双子などがその例で、個々のプロパティ別の
// 判定だけでは最後の抜け穴が塞がらない。まず表（TABLE）が答える。表のプロトタイプが正本である
// （ギリシャ文字の lunate sigma Ϲ は C に畳み込まれる。先に正規化すると Σ を経由して別のクラスに
// 振り分けられ、まさにこの組のために表が持っているエントリを無効にしてしまう）。行に印を付けるのは
// 兄弟の skeleton との「衝突」によってであり、一律の非 ASCII 判定ではない。単独の `上游`
// （表にエントリなし）は自分自身の skeleton を保ち、普通の表示のままになる。
//
// 表に載っていないコード点はその「構成要素」で判定し、どの構成要素かが重要になる。リモート名は
// 同じ文字を合成済み（precomposed）でも分解形（decomposed）でも綴れるので、入口で NFC にして
// 正準的な綴りを再合成し、どちらの綴りでも同じコード点が直接参照の分岐に渡るようにする。
// フォールバックはまず正準分解の構成要素をたどり（それぞれに表を引く機会がある）、その後で初めて
// 互換分解の形を畳み込む。そうしないと 2 つの綴りで結果が分かれてしまう（`ẛ` は一段の NFKD で
// 自分の `ſ` を `s` に平らにしてしまい、表が `f` と答える前に変わってしまう）。生成スクリプトは
// すべてのプロトタイプを同じ空間で解決するので、表と畳み込みは双方向で一致し、正準的に等価な
// 名前はどちらの綴りで届いても同じ skeleton になる（`iņfra` と `iņfra`、NFC・NFD とも）。
// 既知の制約: confusable な基底文字に結合文字が 1 つ余分に付いたもの（プロトタイプの綴り P+M の横の K+M）は、
// 畳み込んだ結合文字が同じ結合クラスに落ちると分かれることがある。そのクラスを統一するには
// 結合クラスを考慮した比較空間が必要で（今後の課題）、この畳み込みの範囲ではない。
//
// 【補足】このファイルの役割: git のリモート名（origin など）の「見た目上の骨格（skeleton）」を作る。
// 例えば `0rigin`（数字のゼロ）や キリル文字の `оrigin` は `origin` と見分けがつかないため、
// 悪意あるリポジトリが偽のリモートを紛れ込ませる攻撃（ホモグリフ攻撃）に使われうる。
// skeleton が同じになるリモート名同士を UI で警告表示するために使う。
// 呼び出し元: components/BranchPickerPopover.tsx（リモート検索と衝突グループの判定）。
// 表 CONFUSABLE_PROTOTYPES は utils/unicodeConfusables.ts（生成ファイル）。
// 用語: NFC = 合成済みに正規化、NFD = 分解形に正規化、NFKD = 互換文字も含めて分解。
export function remoteNameSkeleton(name: string): string {
  // Iterated to a fixed point, not a single pass: the closing NFC can
  // compose a code point that is itself a table key (`0` maps to `O`,
  // then NFC composes `O` + U+030B into Ő, whose prototype is Ö), and
  // a decomposed spelling only meets the table after that composition
  // (`o` + U+0308 → ö → ة) — one pass would put ink-identical names
  // in different skeletons. The cap guarantees termination (confluence
  // is not proven); the generator drops any entry whose fold would
  // cycle instead of settling, so measured convergence is ≤2 extra
  // passes over the committed table.
  // Canonicalize the ENTRANCE to NFC: NFC is a canonical function
  // (NFC(NFD(x)) === NFC(x)), so every canonical spelling of a name
  // enters the same representative — the closing NFC alone cannot
  // achieve that, because a mark arriving inside a precomposed char's
  // prototype stays glued to its base while canonical ordering moves
  // it first in a decomposed spelling, and the two spellings recompose
  // different stacks.
  //
  // 1 回で終わらせず、変化しなくなる（不動点）まで繰り返す。最後の NFC が、それ自体表のキーである
  // コード点を合成することがあり（`0` が `O` に写り、その後 NFC が `O` + U+030B を Ő に合成し、
  // Ő のプロトタイプは Ö）、分解形の綴りはその合成の後でなければ表に出会わない
  // （`o` + U+0308 → ö → ة）。1 パスだと見た目が同じ名前が別の skeleton になってしまう。
  // 上限回数は停止を保証するため（合流性は証明されていない）。生成スクリプトは、畳み込みが
  // 収束せず循環するエントリを除外しているので、コミット済みの表では実測で追加 2 パス以内に収束する。
  // 入口を NFC で正規化する: NFC は正準的な関数（NFC(NFD(x)) === NFC(x)）なので、名前のどの正準的な
  // 綴りも同じ代表形で入ってくる。最後の NFC だけではこれを達成できない。合成済み文字のプロトタイプの
  // 内側に来た結合文字は基底文字にくっついたままだが、分解形の綴りでは正準順序付けによって前に移動するため、
  // 2 つの綴りが異なる積み重ねで再合成されてしまうからである。
  // 【補足】各パスの処理: 1 文字ずつ、(a) 表に直接あればそのプロトタイプ、(b) なければ NFD で分解し、
  // 表のキーになる最長の先頭部分を探して置換、(c) 残りの各部分は表を引き、なければ NFKD で畳み込んで表を引く。
  let out = name.normalize('NFC');
  for (let pass = 0; pass < 8; pass++) {
    let next = '';
    for (const ch of out) {
      const direct = CONFUSABLE_PROTOTYPES.get(ch);
      if (direct !== undefined) {
        next += direct;
        continue;
      }
      const parts = [...ch.normalize('NFD')];
      // The entrance NFC can fuse a table base with a following mark
      // into a code point that is NOT a table key (ö + U+0304 →
      // U+022B): the longest decomposed prefix whose recomposition IS
      // a key still gets the table's answer first (the module's
      // table-first doctrine), and the remaining marks process as
      // usual.
      // 入口の NFC は、表の基底文字と後続の結合文字を、表のキーではないコード点に融合させることがある
      // （ö + U+0304 → U+022B）。そこで、再合成したときに表のキーになる最長の分解済み先頭部分には
      // まず表の答えを使い（このモジュールの「表が先」の原則）、残りの結合文字は通常どおり処理する。
      let consumed = 0;
      for (let len = parts.length - 1; len > 1; len--) {
        const hit = CONFUSABLE_PROTOTYPES.get(
          parts.slice(0, len).join('').normalize('NFC'),
        );
        if (hit !== undefined) {
          next += hit;
          consumed = len;
          break;
        }
      }
      for (let i = consumed; i < parts.length; i++) {
        const part = parts[i];
        const partDirect = CONFUSABLE_PROTOTYPES.get(part);
        if (partDirect !== undefined) {
          next += partDirect;
          continue;
        }
        for (const folded of part.normalize('NFKD')) {
          next += CONFUSABLE_PROTOTYPES.get(folded) ?? folded;
        }
      }
    }
    // Canonical closure: a precomposed é and its decomposed twin fold
    // per code point to the same decomposed string — NFC the skeleton
    // so the comparison (and the raw ≠ skeleton polarity) works on
    // canonical forms.
    // 正準的な閉包: 合成済みの é と分解形の双子は、コード点ごとの畳み込みで同じ分解済み文字列になる。
    // skeleton を NFC にして、比較（および「生の名前 ≠ skeleton」の判定）が正準形で行われるようにする。
    next = next.normalize('NFC');
    if (next === out) break;
    out = next;
  }
  return out;
}
