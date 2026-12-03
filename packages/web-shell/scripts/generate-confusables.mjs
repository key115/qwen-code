#!/usr/bin/env node
// Regenerate `client/utils/unicodeConfusables.ts` from the Unicode
// Consortium's confusables.txt (UTS #39 confusable skeletons):
//
//   node scripts/generate-confusables.mjs [source]
//   npx prettier --write client/utils/unicodeConfusables.ts
//
// (the emitted literal is not prettier-formatted; the repo gate is).
// `source` defaults to the latest published confusables.txt URL and may
// be a local file path for offline regeneration. Every entry in the
// file has a single-codepoint source, so the runtime lookup is one
// Map.get per code point; multi-codepoint TARGETS resolve to a string,
// and targets that are themselves sources resolve transitively at
// generation time (TR39's prototype closure), keeping the runtime
// single-pass.
//
// 日本語
// Unicode コンソーシアムの confusables.txt（UTS #39 の「紛らわしい文字（confusable）のスケルトン」）から
// `client/utils/unicodeConfusables.ts` を再生成する:
//
//   node scripts/generate-confusables.mjs [source]
//   npx prettier --write client/utils/unicodeConfusables.ts
//
// （出力するリテラルは prettier 整形されていない。リポジトリのチェックは整形済みを要求する。）
// `source` の既定値は最新公開版 confusables.txt の URL で、オフラインで再生成するならローカルの
// ファイルパスも指定できる。ファイル内の全エントリは元（source）が 1 コードポイントなので、実行時の
// 検索はコードポイントごとに Map.get 1 回で済む。複数コードポイントの「変換先（TARGET）」は文字列に
// 解決し、変換先自体がさらに元として登録されている場合は生成時に推移的に解決しておく
// （TR39 の「プロトタイプ閉包（prototype closure）」）。こうして実行時は 1 パスで済むようにしている。
//
// 【補足】このファイルの役割: 見た目がそっくりな文字（例: ラテン文字の 'a' とキリル文字の 'а'）を
// 同じ代表文字（プロトタイプ）に写す変換表を生成する開発用スクリプト。生成された表は
// Web Shell 側の `remoteNameSkeleton`（リモート名などを「見た目」で比較・正規化する処理）が使い、
// 紛らわしい文字を使った名前のなりすまし（homograph 攻撃）を見分けるために役立つ。
// 処理の流れ:
// 1. confusables.txt を取得/読み込み、1 コードポイント → 変換先の生の表（raw）を作る（厳格に検証）。
// 2. 変換先を推移的に解決して閉包（closed）を作る。
// 3. 実行時と同じ畳み込み（runtimeFold）を当てて不動点になるまで表を調整する。
// 4. 不変条件を検証し、件数が少なすぎなければ TS ファイルとして書き出す。
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DEFAULT_SOURCE =
  'https://www.unicode.org/Public/security/latest/confusables.txt';
const OUT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'client',
  'utils',
  'unicodeConfusables.ts',
);

const source = process.argv[2] ?? DEFAULT_SOURCE;
let text;
if (/^https?:/.test(source)) {
  // An HTTP error page (a 404, a captive portal) parses as zero entries
  // and would silently overwrite the committed table — refuse first.
  // HTTP のエラーページ（404 やキャプティブポータル）はエントリ 0 件として解析され、
  // コミット済みの表を黙って上書きしてしまう。だから先に拒否する。
  const res = await fetch(source);
  if (!res.ok) {
    throw new Error(`fetch ${source}: HTTP ${res.status}`);
  }
  text = await res.text();
} else {
  text = await readFile(source, 'utf8');
}
const version = /# Version:\s*(\S+)/.exec(text)?.[1] ?? 'unknown';

// code-point number -> list of target code-point numbers. Numeric keys:
// 00E9/000E9/00e9 spell one code point — string keys would carry
// duplicate spellings as distinct entries (the later silently winning)
// and defeat the closure's own lookups.
//
// 日本語
// コードポイント番号 → 変換先コードポイント番号の配列。キーを数値にしているのは、
// 00E9 / 000E9 / 00e9 がすべて同じコードポイントを表すため。文字列キーだと表記違いが別エントリとして
// 残り（後のものが黙って勝つ）、閉包計算での検索も正しく働かなくなる。
const raw = new Map();
for (const line of text.split('\n')) {
  const body = line.split('#')[0].trim();
  if (!body) continue;
  const [srcField, tgtField] = body.split(';').map((f) => f.trim());
  // A data body without BOTH fields — no `;` at all, or an empty one —
  // is a truncated edit: fail loudly rather than silently dropping the
  // entry (the count floor below cannot see a same-count corruption).
  // 2 つのフィールドが揃っていないデータ行（`;` が無い、または空）は編集途中で切れたものとみなし、
  // 黙って捨てずに大きく失敗させる（下の件数下限チェックでは件数が変わらない破損を検知できないため）。
  if (!srcField || !tgtField) {
    throw new Error(`malformed data line: ${line}`);
  }
  const src = srcField.split(/\s+/);
  if (src.length !== 1) continue; // single-codepoint sources only （元が 1 コードポイントのものだけを扱う）
  // Fail loudly on a mangled token: parseInt silently truncates
  // trailing junk (`0041XYZ` parses as 0x41), so validate the hex shape
  // first — the count floor below cannot see a same-count corruption.
  // 壊れたトークンでは大きく失敗させる。parseInt は末尾のゴミを黙って切り捨てる（`0041XYZ` は 0x41 に
  // なる）ので、先に 16 進 4〜6 桁の形かを検証する。件数下限チェックでは件数が同じ破損は見えないため。
  for (const token of [...src, ...tgtField.split(/\s+/)]) {
    if (!/^[0-9A-Fa-f]{4,6}$/.test(token)) {
      throw new Error(`malformed code point token: ${token}`);
    }
  }
  const srcCp = parseInt(src[0], 16);
  const targets = tgtField.split(/\s+/).map((t) => parseInt(t, 16));
  // A self-map is a semantic no-op: keep it out of the closure graph,
  // where it would read as a cycle and abort the regeneration.
  // 自分自身への写像は意味的に何もしないので閉包グラフから除外する。残すと循環とみなされ再生成が中断する。
  if (targets.length === 1 && targets[0] === srcCp) continue;
  if (raw.has(srcCp)) {
    throw new Error(`duplicate source code point: ${src[0]}`);
  }
  raw.set(srcCp, targets);
}

const resolve = (targets, depth = 0) => {
  // Fail loudly, never truncate: a chain past the cap or a cycle would
  // emit intermediate targets (or drop both cycle members via the
  // identity skip) while the runtime trusts the closure to be complete.
  // 途中で切り捨てず、大きく失敗させる。上限を超える連鎖や循環があると、途中の変換先を出力したり
  // （自己写像スキップによって）循環の両メンバーを落としたりしてしまうが、実行時は閉包が完全だと信頼している。
  // 【補足】resolve は変換先の各コードポイントを raw でさらに引き、変化がなくなるまで再帰する（最大深さ 5）。
  if (depth > 5) {
    throw new Error(
      'prototype closure did not converge (chain longer than 5 or cycle in source)',
    );
  }
  let changed = false;
  const out = [];
  for (const cp of targets) {
    const next = raw.get(cp);
    if (next === undefined) {
      out.push(cp);
    } else {
      out.push(...next);
      changed = true;
    }
  }
  return changed ? resolve(out, depth + 1) : out;
};

const closed = new Map();
for (const [src, targets] of raw) {
  const resolved = resolve(targets);
  if (resolved.length === 1 && resolved[0] === src) continue;
  closed.set(String.fromCodePoint(src), String.fromCodePoint(...resolved));
}

// The consumer fold IS the runtime fold (`remoteNameSkeleton`): the
// input is canonicalized at the entrance to NFC (a canonical function,
// so every canonical spelling enters the same representative), the
// table answers first on the composed code point — including, for a
// code point the entrance NFC fused out of a table base plus a mark,
// the longest decomposed prefix whose recomposition IS a table key — a
// table-absent code point falls back to its canonical parts (each with
// its own table chance) and then to NFKD for the compatibility shapes,
// and the pass repeats to a fixed point under a closing NFC. Every
// emitted entry has to satisfy one equation in it:
//
//   value === runtimeFold(key)
//
// Three failures collapse into that equation. A value that is not a fold
// fixed point puts one ink-identical class in two skeletons: a name
// holding the source char and a name holding the value verbatim land
// apart (`%` -> `º/₀`, whose parts decompose to `o/0` and lift the `0`
// to `O`). A value that is not what the key itself folds to would make
// the skeleton depend on which canonical spelling a remote name happens
// to use — but the entrance NFC is a canonical function, so every
// canonical spelling of the key enters the same representative and the
// equation needs no decomposed argument: for NFC-stable keys it is the
// plain fixed-point closure, and for the rest (composition exclusions —
// canonical composites the closing NFC never recomposes, like the
// Hebrew presentation forms) it constrains the value to the fold of
// the key's NFC recomposition. And a fold that cycles never reaches a
// fixed point at all, so what the runtime returns depends on its pass
// cap's parity (`Ț` -> `Ţ`, whose own parts decompose back to `Ț`).
//
// 日本語
// 利用側の畳み込み（fold）は実行時の畳み込み（`remoteNameSkeleton`）そのものである。
// 入力は入口で NFC（Unicode 正規化形式 C）に正準化される（正準な関数なので、どの正準表記で入っても
// 同じ代表に入る）。表はまず合成済みのコードポイントで答える。入口の NFC が「表のベース文字 + 結合記号」を
// 融合したコードポイントについては、分解した先頭部分のうち再合成すると表のキーになる最長のものでも答える。
// 表に無いコードポイントは正準分解した部品（それぞれ表で引く機会がある）に、さらに互換形のために NFKD に
// 落とす。この 1 パスを、最後に NFC をかけながら不動点（fixed point: 何度かけても変わらない状態）まで繰り返す。
// 出力するすべてのエントリは、その中で 1 つの等式を満たさなければならない:
//
//   value === runtimeFold(key)
//
// 3 種類の失敗がこの等式に集約される。
// (1) 値が畳み込みの不動点でないと、見た目が同一のクラスが 2 つのスケルトンに分かれる。元の文字を含む名前と、
//     値をそのまま含む名前が別物になる（`%` -> `º/₀` で、その部品が `o/0` に分解され、`0` が `O` に持ち上がる例）。
// (2) 値がキー自身の畳み込み結果と違うと、リモート名がたまたまどの正準表記を使ったかでスケルトンが変わってしまう。
//     ただし入口の NFC は正準な関数なので、キーのどの正準表記も同じ代表に入り、等式に分解形の引数は要らない。
//     NFC で安定なキーではこれは単純な不動点閉包であり、それ以外（合成除外: 最後の NFC が再合成しない正準合成文字。
//     ヘブライ文字の表示形など）では、値をキーの NFC 再合成の畳み込み結果に制約する。
// (3) 循環する畳み込みは不動点に到達しないので、実行時の結果はパス上限の偶奇で決まってしまう
//     （`Ț` -> `Ţ` で、その部品が分解されて `Ț` に戻る例）。

// The entrance NFC makes the phenomenon the old NFD-space solve named
// systematic rather than incidental: 1010 of the 6564 emitted values
// are canonically equivalent to their key — composition exclusions
// like U+FB30 -> U+05D0 U+05BC render exactly like their key because
// the closing NFC never recomposes them. That is not a self-map — the
// arm below compares code points, not ink.
//
// 日本語
// 入口の NFC によって、旧来の NFD 空間での解法が指摘していた現象は偶発的ではなく体系的になった。
// 出力される 6564 個の値のうち 1010 個はキーと正準等価である。U+FB30 -> U+05D0 U+05BC のような
// 合成除外は、最後の NFC が再合成しないためキーとまったく同じ見た目になる。これは自己写像ではない
// （下の分岐が比べるのはコードポイントであり、見た目ではない）。

// Mirrors `remoteNameSkeleton`'s own cap: a value that only settles past
// it is one the runtime never reaches. Returns undefined when the fold
// did not settle inside it.
// `remoteNameSkeleton` 自身のパス上限と揃えている。上限を超えてやっと落ち着く値は実行時には到達しない。
// 上限内で落ち着かなかった場合は undefined を返す。
// 【補足】runtimeFold の 1 パスの手順（文字ごと）:
// 1. 表に直接あればその値に置換。
// 2. 無ければ NFD 分解し、先頭から最長で「再合成すると表のキーになる」部分を探して置換。
// 3. 残りの部品は 1 つずつ表を引き、無ければ NFKD でさらに分解した各文字を表で引く（無ければそのまま）。
// パスの最後に NFC をかけ、前回と同じになれば不動点として返す。
const FOLD_PASSES = 8;
const runtimeFold = (value, table) => {
  let out = value.normalize('NFC');
  for (let pass = 0; pass < FOLD_PASSES; pass++) {
    let next = '';
    for (const ch of out) {
      const direct = table.get(ch);
      if (direct !== undefined) {
        next += direct;
        continue;
      }
      const parts = [...ch.normalize('NFD')];
      let consumed = 0;
      for (let len = parts.length - 1; len > 1; len--) {
        const hit = table.get(parts.slice(0, len).join('').normalize('NFC'));
        if (hit !== undefined) {
          next += hit;
          consumed = len;
          break;
        }
      }
      for (let i = consumed; i < parts.length; i++) {
        const part = parts[i];
        const partDirect = table.get(part);
        if (partDirect !== undefined) {
          next += partDirect;
          continue;
        }
        for (const folded of part.normalize('NFKD')) {
          next += table.get(folded) ?? folded;
        }
      }
    }
    next = next.normalize('NFC');
    if (next === out) return out;
    out = next;
  }
  return undefined;
};
// 【補足】表全体を runtimeFold で畳み直し、どのエントリも変化しなくなるまで繰り返す（最大 13 パス）。
// 1 つのエントリを変更・削除すると他のエントリの畳み込み結果も変わりうるため、全体を何度も回す必要がある。
for (let pass = 0; ; pass++) {
  let changed = false;
  for (const [src, value] of closed) {
    const folded = runtimeFold(src, closed);
    if (folded === undefined || folded === src) {
      // The entry cannot stand — the fold either cycled or collapsed
      // the value onto its own source char (a self-map is a semantic
      // no-op) — so it must leave the map HERE: a direct hit and a
      // decomposition miss differ, so every other value's fixed point
      // has to be recomputed against the map without it. Key membership
      // also feeds the tooltip escape (escapeSkeletonNameChars'
      // has(ch)), so an arm that ever fires shrinks both surfaces at
      // once — re-check that consumer too.
      //
      // 日本語
      // このエントリは成立しない（畳み込みが循環したか、値が元の文字自身に潰れた。自己写像は意味的に何もしない）。
      // だから「ここで」表から外さなければならない。直接ヒットと分解での不一致は結果が異なるので、
      // 他の全エントリの不動点を、このエントリを除いた表で計算し直す必要がある。キーの有無はツールチップ用の
      // エスケープ（escapeSkeletonNameChars の has(ch)）にも使われるので、この分岐が発火すると両方の
      // 利用面が同時に縮む。その利用側も再確認すること。
      closed.delete(src);
      changed = true;
      continue;
    }
    if (folded !== value) {
      closed.set(src, folded);
      changed = true;
    }
  }
  if (!changed) break;
  if (pass >= 12) {
    throw new Error(
      'prototype closure did not converge under the runtime fold',
    );
  }
}

// The loop's !changed exit already implies both halves of the equation;
// checking them directly keeps the invariant a verified fact, not a loop
// argument.
// ループが !changed で抜けた時点で等式の両側は既に成り立っているはずだが、直接検査することで、
// 不変条件をループの論証ではなく検証済みの事実にしておく。
for (const [src, value] of closed) {
  if (
    runtimeFold(value, closed) !== value ||
    runtimeFold(src, closed) !== value
  ) {
    // Code point, not the raw char: a U+2028/U+2029-class source would
    // otherwise print mangled text into the diagnostic.
    // 生の文字ではなくコードポイントで表示する。U+2028/U+2029 のような文字が元だと、診断メッセージが崩れるため。
    throw new Error(
      `emitted value not closed under the runtime fold: U+${src
        .codePointAt(0)
        .toString(16)
        .toUpperCase()}`,
    );
  }
}

// Recorded deferred (behavior-preserving to fix): under the entrance
// NFC, keys that are not NFC fixed points (1024 of 6564 at 17.0.0 —
// U+2126, the CJK-compatibility block, …) are unreachable by
// construction at every lookup site, so emitting them is dead weight
// (~15 KB); dropping them changes no fold result.
// 後回しとして記録（直しても動作は変わらない）: 入口で NFC をかけるため、NFC の不動点でないキー
// （17.0.0 時点で 6564 中 1024 個。U+2126、CJK 互換ブロックなど）は、構造上どの検索箇所からも到達しない。
// それらを出力するのは無駄な重さ（約 15 KB）であり、落としても畳み込み結果は何も変わらない。
const entries = [...closed];
entries.sort((a, b) => a[0].codePointAt(0) - b[0].codePointAt(0));

// A truncated/garbage source must never overwrite the committed table
// (confusables.txt carries ~6500 single-codepoint mappings).
// 途中で切れた/壊れたソースでコミット済みの表を上書きしてはならない
// （confusables.txt には 1 コードポイントの写像が約 6500 件ある）。
if (entries.length < 5000) {
  throw new Error(
    `implausibly small table (${entries.length} entries); aborting overwrite`,
  );
}

// JSON.stringify leaves U+2028/U+2029 raw, and both appear in the
// table — line-break-class characters an editor's "normalize line
// endings" pass or a line-oriented tool would silently rewrite.
// JSON.stringify は U+2028/U+2029 をそのまま残すが、両方とも表に現れる。これらは改行扱いの文字で、
// エディタの「改行コードの正規化」や行単位のツールが黙って書き換えてしまうので、明示的にエスケープする。
const esc = (v) =>
  JSON.stringify(v)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
const lines = entries.map(([key, value]) => `  [${esc(key)}, ${esc(value)}],`);
const out = `// Generated by scripts/generate-confusables.mjs from Unicode
// confusables.txt ${version} (UTS #39) — do not edit by hand.
//
// Contains modified data from confusables.txt, © Unicode, Inc. —
// Unicode License V3: https://www.unicode.org/license.txt
//
// The prototype mapping for one code point, resolved transitively at
// generation time: every confusable in an equivalence class maps to the
// class's prototype, so two strings whose per-code-point prototypes
// match render (nearly) identically.
export const CONFUSABLE_PROTOTYPES: ReadonlyMap<string, string> = new Map([
${lines.join('\n')}
]);
`;
await writeFile(OUT, out);
console.log(
  `wrote ${path.relative(process.cwd(), OUT)}: ${entries.length} entries from ${version}`,
);
