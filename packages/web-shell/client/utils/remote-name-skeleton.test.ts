import { describe, expect, it } from 'vitest';
import { CONFUSABLE_PROTOTYPES } from './unicodeConfusables';
import { remoteNameSkeleton } from './remote-name-skeleton';

// 【補足】このファイルの役割: utils/remote-name-skeleton.ts の remoteNameSkeleton() のテスト。
// Git のリモート名（origin, upstream など）を選ぶ components/BranchPickerPopover.tsx で、
// 「見た目がほぼ同じだが実際は別の文字列」（ホモグリフ / confusable: 例 '0rigin' と 'Origin'、
// キリル文字の 'а' とラテン文字の 'a'）を警告表示するために使う。
// 各名前を Unicode TR39 の confusables 表（unicodeConfusables.ts の CONFUSABLE_PROTOTYPES）で
// 「骨格（skeleton）」に畳み込み（fold）、骨格が他の候補と衝突したら紛らわしいと判定する。
// テストで繰り返し出てくる用語:
//   - NFC / NFD: Unicode 正規化形式。NFC は合成済み文字（ö = U+00F6）、NFD は分解形（o + U+0308）。
//     同じ見た目でも内部表現が違うため、どちらで来ても同じ骨格になること（正準等価性）が重要。
//   - NFKC / NFKD: 互換分解も行う正規化（上付き ¹ → 1 など）。
//   - 不動点（fixed point）: 何度 fold しても結果が変わらない状態。1 回では収束しないことがあるため反復する。

// Behavioral corners of the fold that the table-integrity gate cannot
// see (it only exercises table entries, which are fixed points by
// construction): the closing NFC can compose a table key, and a
// decomposed spelling only meets the table after composition — both
// split ink-identical names unless the pass iterates to a fixed point.
//
// 日本語
// 表の整合性チェック（table-integrity gate）では見えない、fold の振る舞い上の隅のケース
// （そのチェックは表のエントリだけを試すが、エントリは構造上もともと不動点になっている）:
// 最後の NFC が表のキーになる文字を合成してしまうことがあり、また分解形の綴りは合成後に初めて
// 表と出会う。どちらも、処理を不動点まで反復しない限り、見た目が同一の名前を別の骨格に分けてしまう。
describe('remoteNameSkeleton closure', () => {
  it('folds an NFC-composed table key into the same class as its composed form', () => {
    // `0` maps to `O` per the table, then the closing NFC composes
    // `O` + U+030B into Ő (a table key whose prototype is Ö); Ő
    // itself folds on to Ö. One pass would strand `0̋` in group Ő.
    // 表により `0` は `O` に写像され、その後の NFC が `O` + U+030B を Ő に合成する
    // （Ő は表のキーで、その原型は Ö）。Ő 自体もさらに Ö へ畳み込まれる。
    // 1 回の処理だけだと `0̋` は Ő のグループに取り残されてしまう。
    expect(remoteNameSkeleton('0\u030B')).toBe(remoteNameSkeleton('\u0150'));
  });

  it('folds a decomposed spelling into the same class as its precomposed twin', () => {
    // `o` + U+0308 only meets the table after NFC composes it to ö,
    // whose prototype is ة — the precomposed twin must land there too.
    // `o` + U+0308 は NFC で ö に合成されて初めて表と出会い、ö の原型は ة である。
    // 合成済みの双子（U+00F6）も同じところに着地しなければならない。
    expect(remoteNameSkeleton('o\u0308')).toBe(remoteNameSkeleton('\u00F6'));
  });

  // 【補足】冪等性（idempotent）: skeleton(skeleton(x)) === skeleton(x)。表の全キー・全値で、
  // 2 回目の fold で結果が変わらない（＝ 1 回で不動点に達している）ことを確認する。
  it('is idempotent over every table key and value', () => {
    for (const [key, value] of CONFUSABLE_PROTOTYPES) {
      expect(remoteNameSkeleton(remoteNameSkeleton(key))).toBe(
        remoteNameSkeleton(key),
      );
      expect(remoteNameSkeleton(remoteNameSkeleton(value))).toBe(
        remoteNameSkeleton(value),
      );
    }
  });
});

// One remote name, two spellings: NFC and NFD are the same name to a
// user and render the same in the picker, so they must land in the same
// collision group — otherwise neither row gets marked and the confusable
// the fold exists to surface walks through. The entrance NFC recomposes
// canonical spellings, so both offer the same code points to the table,
// and the generator resolves every prototype under that same runtime
// fold.
//
// 日本語
// 1 つのリモート名に 2 つの綴り: NFC と NFD はユーザーにとって同じ名前で、ピッカーでも同じに表示される。
// だから同じ衝突グループに入らなければならない — さもないとどちらの行にも印が付かず、
// fold が炙り出すべき紛らわしい名前が素通りしてしまう。入口の NFC が正準的な綴りを再合成するので、
// どちらの綴りも同じコードポイントを表に提示し、表の生成器（generator）もすべての原型を
// 同じ実行時 fold のもとで解決している。
describe('remoteNameSkeleton canonical equivalence', () => {
  it('folds a precomposed char and its decomposed spelling alike in a name', () => {
    // `ņ`'s canonical decomposition is `n` + U+0327: the entrance NFC
    // recomposes it, so both spellings offer the composed code point to
    // the table. (The comma-below spelling U+0326 is a DIFFERENT name
    // and folds differently; the old parts-based table value used to
    // blur that distinction. The narrowing is the correct side of a
    // real trade: six formerly-unified ink classes — `ņ`/`n̦` among
    // them — now sit in separate skeletons, so near-identical names of
    // that shape go unmarked; over-merging is the safe direction for a
    // homoglyph marker, but the canonical-equivalence splits the old
    // fold produced — 21 of the 4853 key+mark combinations whose NFC
    // and NFD spellings differ (every table key × U+0300–U+036F),
    // comparing the fold of the NFC spelling against the fold of the
    // NFD spelling; zero under the new fold — were the larger defect,
    // and the new fold closes all of them with zero regressions in
    // that corpus.)
    //
    // 日本語
    // `ņ` の正準分解は `n` + U+0327（セディラ）。入口の NFC がこれを再合成するので、
    // どちらの綴りも合成済みのコードポイントを表に提示する。
    // （コンマ下の綴り U+0326 は「別の」名前で、異なる畳み込みになる。旧来の部品ベースの表の値は
    // この区別を曖昧にしていた。この絞り込みは現実のトレードオフの正しい側にある: 以前は統合されていた
    // 6 つの見た目クラス — `ņ`/`n̦` もその 1 つ — が今は別々の骨格になり、その形の酷似した名前には
    // 印が付かなくなった。ホモグリフ警告にとっては過剰に統合するほうが安全な方向ではあるが、
    // 旧 fold が生んでいた正準等価性の分裂 — NFC と NFD の綴りが異なる 4853 個のキー＋結合記号の
    // 組み合わせ（表の全キー × U+0300〜U+036F）のうち 21 個で、NFC 綴りの fold と NFD 綴りの fold が
    // 食い違っていた。新 fold ではゼロ — のほうが大きな欠陥であり、新 fold はその全件を
    // そのコーパスで退行ゼロのまま解消している。）
    expect(remoteNameSkeleton('i\u0146fra')).toBe(
      remoteNameSkeleton('in\u0327fra'),
    );
  });

  it('gives a canonical part its table chance before flattening it', () => {
    // U+1E9B decomposes canonically to `ſ` + U+0307 but compatibly to
    // `s` + U+0307: one NFKD step would flatten the `ſ` to `s` before
    // the table could answer `f` for it, and the two spellings would
    // land in ṡ and ḟ respectively.
    // U+1E9B は正準分解では `ſ`（長い s）+ U+0307、互換分解では `s` + U+0307 になる。
    // いきなり NFKD を 1 段かけると、表が `ſ` に対して `f` と答える前に `ſ` が `s` に平坦化され、
    // 2 つの綴りがそれぞれ ṡ と ḟ の別グループに入ってしまう。
    // 【補足】だから「正準分解の部品で表を引く → 互換分解」の順で処理する必要がある。
    expect(remoteNameSkeleton('\u1E9B')).toBe(
      remoteNameSkeleton('\u017F\u0307'),
    );
  });

  it('is invariant under canonical equivalence for multi-code-point names', () => {
    // A mark arriving inside a precomposed char's prototype stays
    // glued to its base in a positional walk, while canonical ordering
    // moves it first in a decomposed spelling — the closing NFC then
    // recomposes different stacks and the pair splits collision
    // groups. Entrance NFC closes the class; each pair below split
    // before it.
    // 合成済み文字の原型の中に入ってきた結合記号は、位置順の走査では基底文字にくっついたままだが、
    // 分解形の綴りでは正準並べ替え（canonical ordering）によって前に移動する。
    // その結果、最後の NFC が異なる記号の重なりを再合成し、2 つの綴りが別の衝突グループに分かれる。
    // 入口の NFC がこの問題を塞いでいる。下の各ペアは、入口 NFC 導入前は分裂していた。
    for (const name of ['Ȧ\u309A', 'İ\u0652', 'Ő\u05B9']) {
      expect(remoteNameSkeleton(name)).toBe(
        remoteNameSkeleton(name.normalize('NFD')),
      );
    }
  });

  it('keeps the table first for a composed base fused with a mark', () => {
    // Entrance NFC fuses ö + U+0304 into U+022B, which is not a table
    // key; the longest-decomposed-prefix rule still offers the ö unit
    // to the table, so the pair shares the prototype-script group.
    // 入口の NFC は ö + U+0304 を U+022B（表のキーではない）に融合してしまう。
    // それでも「分解形の最長の先頭部分」規則により ö の単位が表に提示されるので、
    // このペアは原型の文字体系（ここではアラビア文字 ة）のグループを共有する。
    expect(remoteNameSkeleton('\u00F6\u0304')).toBe(
      remoteNameSkeleton('\u0629\u0304'),
    );
  });

  it('is invariant under NFD for table bases plus swept combining marks', () => {
    // The single-code-point sweep cannot see a split that needs a mark
    // to land inside a precomposed char's prototype: build two-code-
    // point names from a table base plus a swept mark.
    // 1 コードポイントずつの総当たり（下のテスト）では、結合記号が合成済み文字の原型の中に
    // 入り込むことで起きる分裂は見えない。そこで「表の基底文字 + 総当たりの結合記号」の
    // 2 コードポイントの名前を組み立てて調べる。
    // 【補足】swept（試した件数）も検証し、ループが空回りして何も試さずに合格する事態を防いでいる。
    const marks = [
      0x0300, 0x0301, 0x0303, 0x0304, 0x0305, 0x0307, 0x0327, 0x05ae, 0x05b4,
      0x064b, 0x064e, 0x309a,
    ];
    const bases = ['Ȧ', 'İ', 'Ő', 'o', 'A', 'n'];
    const splits: string[] = [];
    let swept = 0;
    for (const base of bases) {
      for (const mark of marks) {
        const name = base + String.fromCodePoint(mark);
        swept++;
        if (
          remoteNameSkeleton(name) !==
            remoteNameSkeleton(name.normalize('NFD')) &&
          splits.length < 10
        ) {
          splits.push(name);
        }
      }
    }
    expect(swept).toBeGreaterThan(60);
    expect(splits).toEqual([]);
  });

  it('is invariant under NFD for every canonically decomposable code point', () => {
    // Swept, not sampled: whether an entry splits depends on whether its
    // own parts are table keys, so a sample cannot know what it is
    // missing. The sweep size is asserted alongside the split list — a
    // sweep that silently visits nothing proves nothing.
    // 抜き取りではなく総当たり: あるエントリが分裂するかは、その部品が表のキーかどうかに依存するので、
    // 抜き取り検査では何を見逃しているか分からない。総当たりの件数も分裂リストと一緒に検証する —
    // 黙って何も訪れない総当たりは何も証明しない。
    // 【補足】全 Unicode コードポイント（0〜0x10FFFF、サロゲート領域は除外）のうち、NFD で形が変わる
    // 約 13,000 文字すべてについて「NFD 綴りと元の文字で骨格が一致する」ことを確認している。
    const splits: string[] = [];
    let swept = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      const nfd = ch.normalize('NFD');
      if (nfd === ch) continue;
      swept++;
      if (
        remoteNameSkeleton(nfd) !== remoteNameSkeleton(ch) &&
        splits.length < 20
      ) {
        splits.push(`U+${cp.toString(16).toUpperCase()}`);
      }
    }
    expect(swept).toBeGreaterThan(13_000);
    expect(splits).toEqual([]);
  });
});

// The table's own defense of the lunate sigma, pinned: the direct branch
// has to answer before any normalization, or Ϲ routes through Σ into a
// different class and the entry Unicode carries for exactly that pair is
// dead weight.
//
// 日本語
// ギリシャ文字の三日月形シグマ（lunate sigma）に対する表自身の防御を固定する: 直接引き（表の参照）が
// どの正規化よりも先に答えなければならない。さもないと Ϲ が Σ を経由して別のクラスに入り、
// Unicode がまさにこのペアのために用意しているエントリが無駄になる。
describe('remoteNameSkeleton lunate sigma', () => {
  it('keeps Ϲ in the C class and out of the Σ class', () => {
    expect(remoteNameSkeleton('\u03F9')).toBe(remoteNameSkeleton('C'));
    expect(remoteNameSkeleton('\u03F9')).not.toBe(remoteNameSkeleton('\u03A3'));
  });
});

// The NFKC compatibility fallback for table-ABSENT chars, pinned: U+00B9
// SUPERSCRIPT ONE carries no table entry, so only the fallback can route
// it to the class of its compatibility decomposition ('1' → 'l').
// 表にない文字に対する NFKC 互換フォールバックを固定する: U+00B9（上付きの 1）は表にエントリがないので、
// フォールバックだけがそれを互換分解先のクラス（'1' → 'l'）へ導ける。
describe('remoteNameSkeleton NFKC fallback', () => {
  it('folds a table-absent compatibility char through its decomposition', () => {
    expect(remoteNameSkeleton('¹')).toBe(remoteNameSkeleton('1'));
  });
});

// The skeleton keeps the table's case: case-INSENSITIVITY lives one level
// up, in the picker's collision-group key (a casefolded skeleton), because
// casefolding inside the fold would let `Ö` casefold to `ö` and re-hit the
// table mid-pass, splitting the very classes the generator closes.
// 骨格は表の大文字小文字を保持する。大文字小文字を区別しない比較は 1 段上、
// ピッカーの衝突グループのキー（ケースフォールドした骨格）で行う。fold の内部でケースフォールドすると、
// `Ö` が `ö` に変わって処理の途中で再び表に当たり、生成器が閉じたはずのクラスを分裂させてしまうため。
// 【補足】例: '0rigin' → 'Origin'（0 は O に似る）、'Istanbul' → 'lstanbul'（大文字 I は小文字 l に似る）。
describe('remoteNameSkeleton case sensitivity', () => {
  it('keeps the case-sensitive table hit in the skeleton', () => {
    expect(remoteNameSkeleton('0rigin')).toBe('Origin');
    expect(remoteNameSkeleton('0rigin')).not.toBe(remoteNameSkeleton('origin'));
    expect(remoteNameSkeleton('Istanbul')).toBe('lstanbul');
  });
});
