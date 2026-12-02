/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Content-addressed per-file verdicts: the PR flow's rebase survival.
//
// The commit anchor dies with its history: one rebase, and `rescope` refuses
// the sha (correctly — the range would review the wrong code) and the whole
// incremental saving degrades to a full review. But "what the previous round
// reviewed" was never really a commit; it was, per file, a PAIR of tree
// entries — the base side and the head side, whose difference is exactly the
// diff the round read. Tree entries are content-addressed and indifferent to
// history: after a rebase that changed nothing about a file's diff, its
// `(base, head)` pair is byte-for-byte the pair the clean round certified,
// and the verdict transfers. A file whose pair moved — its own change
// amended, or the merge-base slid under it — re-enters the scope in full.
//
// The identity is `<mode> <oid>`, not the oid alone: an exec-bit flip or a
// file↔symlink typechange is its own lines in `git diff`, so identical
// content under a different mode is NOT an identical change.
//
// The pairs are recorded at capture time by `fetch-pr` (they describe what
// this round is about to review) and promoted into the review cache only by
// Step 8's clean-high-effort gate, exactly like the local flow's content
// candidate. They deliberately do NOT ride the posted-review marker: a
// hundred-file map does not fit a footnote (`LEDGER_MAX_BYTES`), so a fresh
// environment keeps the commit anchor and only the machine that reviewed
// keeps rebase survival — the same graceful degradation the cache has always
// had.
// PR のレビューでリベースをまたいで使える、ファイルの内容に基づく判定。
// コミットの基準点は履歴に結び付く。
// リベース後に rescope が古い SHA を拒否するのは正しいが（間違ったコードの範囲を読むのを防ぐ）、増分レビューの代わりに全範囲の確認が必要になる。
// 前回実際に読んだ差分は、各ファイルのベース側と head 側のツリーエントリの組で決まる。
// ツリーエントリは内容で識別され履歴に依存しない。
// リベースしてもファイルの差分が同じなら、組は問題なしを確認したラウンドとバイト単位で同一で、判定を引き継げる。
// ファイル自身の変更を修正したり、マージベースが変わったりして組が変化した場合は、そのファイル全体を再び対象にする。
// 識別には oid とモードの両方を使う。
// 実行ビットの変更や通常ファイルとシンボリックリンクの切り替えも git diff に行として現れ、内容だけ同じでも同じ差分とはいえない。
// 今回読む内容を表す組は fetch-pr が取得時に記録し、ローカルの場合の内容候補と同様に、Step 8 で十分な作業量で問題なしと確認されたときだけレビューキャッシュに採用する。
// 100ファイル分のマップは脚注の LEDGER_MAX_BYTES に収まらないので、レビュー投稿のマーカーには載せない。
// 新しい環境ではコミットの基準点を使い、リベース後の引き継ぎは実際にレビューしたマシンだけが使える。
// 従来のキャッシュと同じ段階的な代替動作である。

// 【補足】このファイルの役割: PR レビューの「ファイル単位の判定（file verdict）」を、
// コミット SHA ではなく Git のツリーエントリ（`<mode> <oid>`）の組で記録・比較するための関数群。
// - 生成側: packages/cli/src/commands/review/fetch-pr.ts が blobPairs() を呼び、結果を
//   cache-candidate.json の `fileVerdicts` として書き出す（Step 8 の cache-commit でキャッシュへ昇格）。
// - 読み取り側: readFileVerdicts() / changedPairs() は現時点では本番コードから呼ばれておらず、
//   テスト（file-verdicts.test.ts）のみが使う（fetch-pr.ts の cacheCandidatePath の JSDoc に
//   「生成側のみ（PRODUCER SIDE ONLY）」と明記されている）。
// 基本方針は「迷ったら変更扱い（fail closed）」: 判定を誤って引き継ぐより、再レビューのほうが安い。
// 用語: oid = Git オブジェクト ID（blob の SHA）、mode = 100644 / 100755 / 120000（シンボリックリンク）など。

import { renderingAttributes, UNHASHABLE } from './local-anchor.js';
import { gitRaw } from './git.js';
import { LITERAL_PATHSPECS } from './diff-flags.js';

/** A file absent on one side: created by the PR, or deleted by it. */
// 片側にファイルがない場合。
// PR が作成したか、削除したファイル。
export const NO_BLOB = 'absent';

/**
 * Stands in for a rendering the attribute probe could not report.
 *
 * The COMPARISON gives it its meaning, exactly as `local-anchor` does for
 * `UNHASHABLE`: a plain constant is equal to itself, so recording one and
 * leaving `changedPairs` to compare strings would keep the fail-open it is
 * here to close — two rounds whose probes both failed would read as
 * unchanged. `changedPairs` treats it as changed on either side.
 */
// 属性の検査で表示方法を取得できなかったことを表す値。
// local-anchor の UNHASHABLE と同じく、意味は比較時の扱いで決まる。
// 定数をそのまま文字列で比べると、2ラウンドとも取得が失敗した場合に変化なしとなる。
// そのため changedPairs はどちらかの側がこの値なら変更として扱う。
const UNANSWERED_ATTRS = 'unanswered';

export interface BlobPair {
  base: string;
  head: string;
  /**
   * The EFFECTIVE rendering attributes git reports for this path, when it has
   * any.
   *
   * The two blobs answer "did the content move"; this answers "would git
   * render it the same way", which the blobs cannot: an untracked
   * `.gitattributes` in the reviewer's checkout governs `git diff` while
   * recording `absent/absent` in both trees. Optional, so a record written
   * before this field reads as changed once and is re-recorded.
   */
  // Git がそのパスについて報告した、実際に有効な差分表示の属性。
  // 二つの blob が示す内容の変化だけでは、同じ表示になるかは判断できない。
  // レビュー側の未追跡の .gitattributes はどちらのツリーでも不在だが、git diff の表示に反映される。
  // この項目を省略可能にし、古い記録は初回だけ変更扱いにして記録し直す。
  attrs?: string;
}

// 【補足】FileVerdicts は「リポジトリ相対パス → BlobPair」の辞書型。
// Record<K, V> は TypeScript の組み込みユーティリティ型で、Java の Map<String, BlobPair> に近いが、
// 実体はただの JS オブジェクト（だから下の nullProtoMap が必要になる）。
export type FileVerdicts = Record<string, BlobPair>;

/** A verdicts map that keys arbitrary file paths safely — `__proto__`
 *  included: on a plain object that assignment is a silent no-op. */
// __proto__ を含む任意のファイルパスをキーとして扱える判定マップ。
// 通常のオブジェクトだとそのキーへの代入が黙って反映されない。
function nullProtoMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * Tree-entry identities (`<mode> <oid>`) of `paths` at `ref`, batched — one
 * `ls-tree` per 200 paths. Paths absent at the ref map to `NO_BLOB`.
 *
 * `repoRoot` pins the git cwd: pathspecs resolve against it, and from a
 * subdirectory an unmatched pathspec exits 0 with EMPTY output — every path
 * would read `NO_BLOB` at every ref, pairs would compare stable, and the
 * fallback would silently convert into a skip.
 *
 * The listing is read as BYTES (`gitRaw`), not through the CRLF-normalising
 * text helpers: `-z` exists precisely to keep paths byte-faithful. (Even a
 * mangled lookup would only ever fail SAFE now — an unmatched path stays
 * `NO_BLOB`, and `changedPairs` never transfers an absent-base pair — but a
 * byte-faithful read keeps the identity, so a CRLF filename costs nothing
 * instead of a permanent re-review.)
 *
 * A ref that cannot be listed at all returns null: the caller must treat the
 * whole lookup as unusable rather than reading "everything absent".
 */
// 指定 ref の各パスについて、モードと oid からなるツリーエントリの識別情報を200パスごとの ls-tree でまとめて得る。
// ref にないものは NO_BLOB とする。
// pathspec は作業ディレクトリ基準なので repoRoot に固定する。
// サブディレクトリから実行すると一致しない pathspec が終了値0で空の出力を返し、全 ref のすべてのパスが NO_BLOB で同じに見え、代替処理が暗黙にスキップされてしまう。
// 一覧は CRLF を正規化するテキスト用関数ではなく gitRaw でバイト列として読む。
// -z はパスのバイトを保つためにある。
// 現在は一致しないパスが NO_BLOB のままでも、changedPairs がベース不在の組を引き継がず再確認するが、正確に読めば CRLF を含む名前でも毎回確認し直す必要がない。
// ref の一覧自体が取得不能なら null とし、すべて不在と解釈せず、照会全体を使えないと扱う。
export function blobsAt(
  repoRoot: string,
  ref: string,
  paths: readonly string[],
): Record<string, string> | null {
  // 【補足】手順: (1) 全パスを NO_BLOB で初期化 → (2) 200 件ずつ `git ls-tree -r -z <ref> -- <paths>` を実行
  // → (3) 出力に現れたパスだけ `<mode> <oid>` で上書き。git の失敗やデコード上の衝突は null（照会全体を無効）。
  // 200 件ずつに分けるのは、コマンドライン引数の長さ制限を超えないためと考えられる【推測】。
  const out = nullProtoMap<string>();
  for (const p of paths) out[p] = NO_BLOB;
  const BATCH = 200;
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    let raw: Buffer;
    try {
      raw = gitRaw(
        '-C',
        repoRoot,
        LITERAL_PATHSPECS,
        'ls-tree',
        '-r',
        '-z',
        ref,
        '--',
        ...batch,
      );
    } catch {
      return null;
    }
    // `<mode> <type> <oid>\t<path>` records, NUL-terminated. `-z` also turns
    // off the C-style quoting that would otherwise mangle non-ASCII paths.
    // Decoding is where a byte-faithful listing can still betray us: an
    // invalid UTF-8 byte in a filename decodes to U+FFFD, and a SIBLING
    // literally named with U+FFFD then shares the decoded key. The verdict
    // recorded under that key would be the sibling's pair on both sides, so
    // an edited file compares unchanged and its clean verdict transfers.
    // The whole lookup goes unusable rather than resolving the wrong file —
    // the caller degrades to the full-range review, which is the direction
    // every other failure here takes.
    // NUL 終端で、モード・種別・oid の後ろにタブ区切りでパスがある。
    // -z は非ASCIIパスを変形する C 言語風の引用も無効にする。
    // バイトを保持した一覧でも、デコード時に不正な UTF-8 のバイトが U+FFFD に置き換わると、実際に U+FFFD を含む別ファイルとキーが重なる。
    // 両側で別ファイルの組を記録して、編集済みのファイルが未変更扱いになり、問題なしの判定が引き継がれてしまう。
    // 別ファイルに解決するより照会全体を利用不能とし、他の失敗時と同じ全範囲のレビューへ戻す。
    const text = raw.toString('utf8');
    if (text.includes('\uFFFD')) return null;
    const seen = new Set<string>();
    for (const record of text.split('\0')) {
      if (record === '') continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const meta = record.slice(0, tab).split(' ');
      const path = record.slice(tab + 1);
      // Two records decoding to one key is the same aliasing by another
      // route (a repo can hold both spellings).
      // 二つの記録が同じキーにデコードされるのも、別の形で起こる同じ衝突。
      // リポジトリには両方の名前が存在し得る。
      if (seen.has(path)) return null;
      seen.add(path);
      if (meta.length >= 3 && Object.hasOwn(out, path)) {
        out[path] = `${meta[0]} ${meta[2]}`;
      }
    }
  }
  return out;
}

/**
 * The recorded pairs for `paths` across a base and a head.
 *
 * The `.gitattributes` that GOVERN those paths are recorded too, whether or
 * not the round touched them. They decide how a blob is rendered — `binary`,
 * `-diff`, `text` — and a round reviews the rendering, so a pair identity
 * that cannot see them lets a clean verdict transfer over a diff nobody read.
 * The consumer (`changedPairs`) rules on them; it can only rule on what the
 * producer wrote, which is why they are added HERE and not left to a caller
 * to remember. They carry `NO_BLOB` on a side where they do not exist, like
 * any other path.
 */
// 指定パスについて base と head の組を記録する。
// そのラウンドで変更していなくても、それらに効く .gitattributes も含める。
// binary、-diff、text などが blob の表示を決め、実際に確認するのはその表示なので、これらを無視すると未確認の差分に問題なしの判定を引き継ぎ得る。
// 読み手の changedPairs が判断できるのは書き手が記録した範囲だけなので、呼び出し側任せにせずここで追加する。
// 存在しない側は他のパスと同じ NO_BLOB とする。
export function blobPairs(
  repoRoot: string,
  baseSha: string,
  headSha: string,
  paths: readonly string[],
): FileVerdicts | null {
  const all = [...new Set([...paths, ...governingAttributePaths(paths)])];
  const base = blobsAt(repoRoot, baseSha, all);
  const head = blobsAt(repoRoot, headSha, all);
  if (base === null || head === null) return null;
  const out = nullProtoMap<BlobPair>();
  for (const p of all) out[p] = { base: base[p], head: head[p] };
  // …and the EFFECTIVE rendering, asked of git rather than inferred from the
  // tree. The attribute-file blobs above see only what the two trees carry: a
  // `.gitattributes` that is UNTRACKED in the reviewer's checkout records
  // `absent/absent` on both sides and stays inert for ever, while `git diff`
  // renders under it — so round 1 could read `Binary files … differ`, round 2
  // (same trees, file since deleted) full hunks, with the pairs byte-identical
  // and the clean verdict transferred over hunks no round ever read.
  //
  // `check-attr` is the authority: it answers under every source git honours,
  // in git's own precedence, including the worktree copy this record cannot
  // see, `.git/info/attributes`, and the config-side diff drivers. The answer
  // is folded per path as a THIRD component, so a rendering change moves the
  // record even when both blobs stand still. It is machine-local by nature,
  // which is the safe direction: another checkout reads it as changed and
  // re-reviews.
  // 実際に有効な表示方法も、ツリーからの推定ではなく Git に問い合わせる。
  // 属性ファイルの blob だけで見えるのは二つのツリーが含むものだけで、未追跡の .gitattributes は両側とも不在のまま git diff に効く。
  // 最初のラウンドではバイナリの差異しか見えず、ファイルを取り除いた次回には、同じツリーの全ハンクが見えても組の値は同じなので、未確認のハンクに判定を引き継ぎかねない。
  // 正本となる check-attr は、作業ツリーのファイル、.git/info/attributes、設定上の差分ドライバーなど、Git が使うすべての情報源を Git の優先順位で扱う。
  // 結果をパスごとの第3項目として加え、両 blob が同じでも表示の変化を記録する。
  // この情報は本質的にマシン固有であり、別のチェックアウトで変更と判定して再レビューする方が安全である。
  const attrs = renderingAttributes(
    repoRoot,
    paths.filter((p) => out[p] !== undefined),
  );
  for (const p of paths) {
    if (out[p] === undefined) continue;
    // A path the probe could not answer for gets a never-equal sentinel, not
    // an ABSENT component. `renderingAttributes` answers `{}` from a blanket
    // catch when the probe itself fails, and skipping those paths recorded
    // nothing — so two rounds whose probes both failed compared
    // `undefined === undefined`, and a clean verdict transferred over a
    // rendering neither round ever certified. Failing closed costs a
    // re-review; failing open costs the review.
    // 属性を取得できなかったパスには、欠落の代わりに必ず不一致とする値を入れる。
    // 検査自体が失敗すると renderingAttributes は catch で空オブジェクトを返す。
    // 何も記録しないと、2ラウンドとも失敗したとき undefined 同士として一致し、どちらも確認できていない表示に問題なしの判定が移っていた。
    // 再レビューの手間は、確認そのものを省いてしまうより小さい。
    out[p].attrs = attrs[p] ?? UNANSWERED_ATTRS;
  }
  return out;
}

/**
 * Every `.gitattributes` that could apply to `paths`: the repository root's,
 * and one in each ancestor directory of each path.
 *
 * Derived from the path strings rather than probed on disk — a file that does
 * not exist records `NO_BLOB` on both sides and is inert, which costs one
 * `ls-tree` entry and needs no filesystem walk. Git also reads
 * `.git/info/attributes` and the user's global file; neither is in the tree,
 * so neither travels with the PR, and a round cannot be made to disagree with
 * itself through them.
 */
// 指定パスに適用され得る .gitattributes を、リポジトリルートと各パスのすべての祖先ディレクトリから挙げる。
// ディスクを別途走査せず文字列から導く。
// 存在しないファイルは両側とも NO_BLOB となって影響せず、ls-tree の項目が一つ増えるだけで済む。
// Git は .git/info/attributes とユーザーのグローバル属性も読むが、どちらもツリーに属さずPRに付いてこないので、これらを使って同じラウンドの中で結果を矛盾させることはできない。
function governingAttributePaths(paths: readonly string[]): string[] {
  const out = new Set<string>([GITATTRIBUTES]);
  for (const p of paths) {
    const parts = p.split('/');
    // The last element is the filename, so stop before it.
    // 最後の要素はファイル名なので、その手前で止める。
    for (let i = 1; i < parts.length; i++) {
      out.add(`${parts.slice(0, i).join('/')}/${GITATTRIBUTES}`);
    }
  }
  return [...out];
}

/**
 * Validate a `fileVerdicts` map read from the (model-promoted) cache.
 * Malformed → null, and the caller degrades to the full review — the same
 * untrusted-boundary posture as every other cache read.
 */
// モデルが採用したキャッシュから読んだ fileVerdicts のマップを検証する。
// 不正なら null を返し、他のキャッシュ読み取りと同様、呼び出し側は全範囲のレビューに戻る。
export function readFileVerdicts(raw: unknown): FileVerdicts | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const out = nullProtoMap<BlobPair>();
  for (const [path, pair] of Object.entries(raw as Record<string, unknown>)) {
    const p = pair as { base?: unknown; head?: unknown; attrs?: unknown };
    if (!p || typeof p.base !== 'string' || typeof p.head !== 'string') {
      return null;
    }
    // …and the third component. Dropping it here made the whole thing inert
    // in the opposite direction: a round-tripped record arrived with no
    // `attrs` while a freshly computed pair carries the probe's answer, so
    // `changedPairs` saw a difference on every attrs-bearing file every
    // round and no verdict ever transferred. A record written before the
    // field legitimately has none, which reads as changed once.
    // 第3項目も読み戻す。
    // ここで落とすと、キャッシュ経由の記録には attrs がなく、新たに計算した組にだけ取得結果が入る。
    // changedPairs は毎ラウンド、属性の付いた全ファイルを変更とみなし、逆に判定がまったく引き継がれなくなる。
    // この項目ができる前の記録に値がないのは正当で、その場合だけ最初の1回を変更とする。
    out[path] = {
      base: p.base,
      head: p.head,
      ...(typeof p.attrs === 'string' ? { attrs: p.attrs } : {}),
    };
  }
  return out;
}

/** Every `.gitattributes` path either side recorded, in one set. */
// どちらかの側で記録された .gitattributes の全パスを一つの集合にする。
function attributePaths(...sides: FileVerdicts[]): string[] {
  const out = new Set<string>();
  for (const side of sides) {
    for (const p of Object.keys(side)) {
      if (p === GITATTRIBUTES || p.endsWith(`/${GITATTRIBUTES}`)) out.add(p);
    }
  }
  return [...out];
}

/**
 * Did any `.gitattributes` this record covers move between the two states?
 *
 * Only files the record CARRIES are visible here — `blobPairs` is given the
 * plan's file list — so an attributes file outside it cannot be ruled on. The
 * producer is what has to include them; this is the consumer's half, and it
 * fails safe on what it can see.
 */
// この記録に含まれる .gitattributes が二つの状態の間で変わったかを調べる。
// blobPairs には計画のファイル一覧が渡されるため、記録されていない属性ファイルはここから判断できない。
// 必要なものを含めるのは生成側の役目で、こちらの読み取り側は見える範囲で保守的に判断する。
function attributesMoved(
  recorded: FileVerdicts,
  current: FileVerdicts,
): boolean {
  return attributePaths(recorded, current).some((p) => {
    const rec = Object.hasOwn(recorded, p) ? recorded[p] : undefined;
    const cur = Object.hasOwn(current, p) ? current[p] : undefined;
    // Present on one side only is a move: added, deleted, or newly in scope.
    // 片側にだけある場合も変化とみなす。
    // 追加・削除、または新たに対象に入った場合が該当する。
    if (!rec || !cur) return true;
    return rec.base !== cur.base || rec.head !== cur.head;
  });
}

const GITATTRIBUTES = '.gitattributes';

/**
 * The paths whose pair moved — plus every path the record never saw, which
 * has no verdict to transfer. `paths` is the CURRENT plan's file list: a file
 * the record knows but the current diff no longer touches simply has nothing
 * to review, so it contributes nothing here.
 *
 * A pair whose BASE side is `NO_BLOB` never transfers, identical or not.
 * Such a pair says "this path did not exist at the merge base" — which is
 * also what a pure RENAME records for its destination, with the rename
 * source never consulted. After a keep-both restructure (the old path
 * restored, the new path a plain copy of the same content) the pair is
 * byte-identical while the file's true diff became an all-new addition no
 * round ever read. Added files re-enter every round; their incremental
 * saving is the one this identity cannot carry soundly.
 */
// 組が変わったパスと、過去の判定を移せない未記録のパスを返す。
// paths は現在の計画のファイル一覧で、以前の記録にだけあり現行差分が触れないファイルはレビュー対象に加えない。
// ベース側が NO_BLOB の組は値が同じでも引き継がない。
// マージベースにパスがなかったという状態は、内容を変えないリネームの移動先にも当たり、ここでは移動元を参照していない。
// 後で旧パスを戻して新パスも同じ内容のコピーとして残した場合、組が完全に同じでも実際の差分は未確認の新規追加になる。
// 追加ファイルは毎ラウンド対象に戻す。
// この識別方法で確実には節約できない部分である。
export function changedPairs(
  recorded: FileVerdicts,
  current: FileVerdicts,
  paths: readonly string[],
): string[] {
  // `.gitattributes` decides how a blob is RENDERED, and a round reviews the
  // rendering, not the blob. `binary`, `-diff` and `text` all change what
  // `git diff` emits for byte-identical content — one history shows
  // "Binary files … differ" where the other shows hunks — and those files are
  // in the tree, so a PR can change them. A pair identity built from
  // `<mode> <oid>` cannot see it, and the verdict would transfer over a diff
  // no round ever read, in either direction: hunks appearing where none were
  // reviewed, or content vanishing behind a binary marker.
  //
  // Ruled here rather than folded into each pair, because the attributes are
  // not per-file state: one `.gitattributes` governs a subtree, and the set
  // that applies to a path is itself a function of the tree. Any move in any
  // of them retires every transferable verdict for this round — coarse, and
  // the fail-safe direction: a full review costs tokens, a transferred
  // verdict over an unread rendering costs the review.
  // .gitattributes が決めるのは blob の表示であり、ラウンドが読むのはその表示である。
  // binary、-diff、text は同じバイト列でも git diff の表示を変え、一方の履歴ではバイナリの違いだけ、もう一方では各ハンクが見えることもある。
  // これらのファイルはツリー内でPRから変更でき、モードと oid だけでは変化が見えない。
  // 未確認のハンクが初めて表示された場合も、内容がバイナリ表示に隠れた場合も、以前の判定を引き継ぐのは正しくない。
  // 属性ファイルは一つのサブツリーに効き、適用される集合もツリーによって変わるので、各組には埋め込まずここで判定する。
  // どれかが変わればそのラウンドで引き継げる判定を一律に無効化する。
  // 全レビューにはトークンを使うが、未確認の表示を確認済みにするのを避けられる。
  if (attributesMoved(recorded, current)) return [...paths];

  // 【補足】ここからパスごとの判定。true を返したパスが「再レビュー対象」になる:
  //   - どちらかの記録にない / ベース側が NO_BLOB（追加ファイル・リネーム先）→ 対象
  //   - attrs が取得失敗・UNHASHABLE・不一致 → 対象
  //   - base / head の `<mode> <oid>` がどちらか変化 → 対象
  //   - すべて一致 → 前回の「問題なし」判定を引き継げる（対象外）
  // Object.hasOwn() はプロトタイプ経由ではなく自身のプロパティかを確認する（Java の Map.containsKey 相当）。
  return paths.filter((p) => {
    const rec = Object.hasOwn(recorded, p) ? recorded[p] : undefined;
    const cur = Object.hasOwn(current, p) ? current[p] : undefined;
    if (!rec || !cur) return true;
    if (rec.base === NO_BLOB || cur.base === NO_BLOB) return true;
    // The rendering is the third component, and comparing only the blobs
    // would leave the field inert: an untracked `.gitattributes` moves
    // `attrs` while both blobs stand still, which is the whole reason it is
    // recorded. A record written before the field has none on the recorded
    // side, so it reads as changed once and is re-recorded — the safe
    // direction.
    //
    // `UNHASHABLE` is the probe's OWN never-equal answer — a `diff` attribute
    // spelled `set`/`unset`, an undecodable driver name, a `diff.unspecified`
    // driver configured — recorded verbatim by `blobPairs`, and a plain
    // constant like the sentinel above: `local-anchor`'s standard is that it
    // never equals, not even itself, so it is refused here the same way.
    // 表示は第3項目で、blob だけを比較すると記録する意味がない。
    // 未追跡の .gitattributes は両 blob を変えず attrs を変えるためである。
    // 以前の記録にこの項目がなければ初回だけ変更とし、記録し直す。
    // UNHASHABLE は取得側自身が返す、決して一致とみなさない値。
    // diff 属性の値が set・unset と綴られている場合、ドライバー名をデコードできない場合、diff.unspecified ドライバーが設定されている場合などに blobPairs がそのまま記録する。
    // 上記の特殊値と同じく普通の定数だが、local-anchor の方針どおり自分自身とも一致しないものとして、ここでも引き継ぎを拒否する。
    if (
      rec.attrs === UNANSWERED_ATTRS ||
      cur.attrs === UNANSWERED_ATTRS ||
      rec.attrs === UNHASHABLE ||
      cur.attrs === UNHASHABLE ||
      rec.attrs !== cur.attrs
    ) {
      return true;
    }
    return rec.base !== cur.base || rec.head !== cur.head;
  });
}
