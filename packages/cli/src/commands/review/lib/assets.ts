/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review publish-assets`（packages/cli/src/commands/review/publish-assets.ts）
// が使う純粋関数群。証拠画像（スクリーンショット等）を
//   1. 拡張子の許可リスト（validateAssetFile / validateAssetBatch）とサイズ上限で受け入れ判定し、
//   2. 先頭バイトのシグネチャ（sniffImageFormat / validateAssetContent）で中身が本当に画像か確認し、
//   3. 公開先ブランチ名（assetsBranch）・リポジトリ内パス（remoteAssetPath）・参照 URL（rawAssetUrl）を決め、
//   4. 結果をマニフェスト（AssetsManifest）として記録する
// ための規則を提供する。GitHub API 呼び出しやファイル読み込み（I/O）は publish-assets.ts 側が担当する。

// The deterministic half of `publish-assets`: names, URLs, and the validation
// gate for evidence images headed to the user-designated assets repository.
//
// GitHub's API has no endpoint for the drag-and-drop image uploads the web UI
// enjoys, so a review that wants an image in a PR comment must host it
// somewhere durable and reference it by URL. The designated repo (the
// `QWEN_REVIEW_ASSETS_REPO` env var — the same user-designation pattern as
// `QWEN_REVIEW_SCRATCH_REPO`, and deliberately a DIFFERENT variable: the
// scratch repo's contract forbids PR-derived content, and a screenshot of the
// PR's behaviour is exactly that) is the durable place; this file decides what
// goes there and under what name.
//
// Everything here is pure so the naming and validation rules are unit-testable
// without a GitHub, a filesystem, or a mock. The command layer owns I/O.
// publish-assets のうち、利用者が指定したアセット用リポジトリに公開する証拠画像の検証、命名、URL を決定する部分。
// GitHub の API には Web UI のドラッグ＆ドロップに相当する画像投稿先がないので、PR コメントに画像を入れるには永続的な場所に置き、URL で参照する。
// QWEN_REVIEW_ASSETS_REPO にその場所を指定する。
// QWEN_REVIEW_SCRATCH_REPO と同じ利用者指定の方式だが、作業用リポジトリには PR 由来の内容を置けず、挙動を撮ったスクリーンショットはまさにその例なので、変数を分ける。
// このファイルは、そこに何をどの名前で置くかを決める。
// GitHub、ファイルシステム、モックなしで命名・検証を単体テストできるよう、ここは純粋な処理にし、入出力はコマンド側で扱う。

/** The four admitted image formats — the values `EXTENSION_FORMAT` maps to
 * and `sniffImageFormat` returns. */
// 許可する4種類の画像形式。
// EXTENSION_FORMAT の値であり、sniffImageFormat の戻り値でもある。
// 【補足】文字列リテラル型のユニオン（union type）。Java の enum に近いが実行時は単なる文字列で、
// 型チェック時にこの4値以外の代入をコンパイルエラーにする。
export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

/** The container format each allowed extension claims to carry — and the
 * allowlist's single source of truth: `ASSET_EXTENSIONS` derives from these
 * keys. Admitting a format is a two-place change: add the key here AND the
 * matching `sniffImageFormat` branch below, or the content gate refuses
 * every real file of the new format (the "two gates agree" pin in
 * `assets.test.ts` fails CI and names which admission is dead).
 * An allowlist, not a denylist: SVG is deliberately absent (it is a script
 * container), and anything non-image is refused rather than hosted — this
 * command publishes review evidence, not arbitrary files. */
// 許可する各拡張子が示すコンテナ形式。
// ASSET_EXTENSIONS もこのキーから導く。
// 形式を追加するにはここにキーを加え、下の sniffImageFormat に対応する分岐を足す。
// 片側だけでは内容検査がその形式の実ファイルをすべて拒否する（assets.test.ts の「2 つの検査が一致する」テストが CI で失敗し、どの許可が機能していないかを示す）。
// 証拠画像だけを公開するため許可する形式を列挙し、スクリプトを含められる SVG や画像以外のファイルは対象にしない。
const EXTENSION_FORMAT: Record<string, ImageFormat> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
};

/** The extensions an evidence image may carry. */
// 証拠画像として使えるファイル拡張子。
export const ASSET_EXTENSIONS = new Set(Object.keys(EXTENSION_FORMAT));

/** The lowercased extension a basename claims, or '' when it claims none. */
// ファイル名の拡張子を小文字にしたもの。
// なければ空文字列。
function claimedExtension(basename: string): string {
  return basename.includes('.')
    ? basename.slice(basename.lastIndexOf('.') + 1).toLowerCase()
    : '';
}

/** How many leading bytes `sniffImageFormat` needs to rule — the longest
 * admitted signature (WEBP's fourcc ends at byte 15) fits inside. Admitting a
 * format with a longer signature means raising this, or every real file of it
 * false-refuses at publish time while full-header unit tests stay green. */
// sniffImageFormat の判定に必要な先頭バイト数。
// 許可形式で最長の WEBP の fourcc はバイト位置15で終わり、この範囲に収まる。
// より長いシグネチャの形式を許すときは値を増やす。
// そうしないとヘッダー全体を渡すテストは通っても、公開時に正しいファイルがすべて拒否される。
export const ASSET_HEADER_BYTES = 16;

/**
 * Detect the image format from a file's first bytes.
 *
 * The allowlist above is extension-based, and an extension is a claim anyone
 * can make: without content sniffing, a shell script renamed `evidence.png`
 * publishes through a review's evidence push. This check binds the CLAIMED
 * type to the leading bytes — it does not stop a prefixed payload (arbitrary
 * bytes riding behind a genuine signature still pass; closing that needs
 * decode-and-reencode, out of scope here). The signatures vary in strength:
 * WEBP is checked across 16 bytes, PNG across 8, GIF across 6, and JPEG
 * across only 3.
 *
 * A sibling signature table lives in core: `sniffFileKind` in
 * `packages/core/src/utils/binary-content.ts` (best-effort kind detection for
 * fetched web content, deliberately looser). Admitting or correcting a format
 * here means checking that site too.
 *
 * 日本語
 * ファイル先頭のバイト列から画像形式を判定する。
 *
 * 上の許可リストは拡張子ベースだが、拡張子は誰でも自由に名乗れる。内容の検査（content sniffing）が無いと、
 * `evidence.png` に改名したシェルスクリプトがレビューの証拠プッシュ経由で公開されてしまう。この検査は
 * 名乗った形式を先頭バイトに結び付けるが、前置きされたペイロード（本物のシグネチャの後ろに任意のバイトを
 * 続けたもの）は通ってしまう。それを防ぐにはデコードと再エンコードが必要で、ここでは範囲外とする。
 * シグネチャの強さは形式ごとに異なり、WEBP は 16 バイト、PNG は 8 バイト、GIF は 6 バイト、
 * JPEG は 3 バイトだけを照合する。
 *
 * 同種のシグネチャ表が core にもある: `packages/core/src/utils/binary-content.ts` の `sniffFileKind`
 * （Web から取得した内容の種類を推定するもので、意図的に判定が緩い）。ここで形式を追加・修正するときは
 * そちらも確認すること。
 *
 * 【補足】戻り値 `ImageFormat | null` は「判定できなければ null」を型で表す（Java の Optional に近い役割）。
 */
export function sniffImageFormat(header: Uint8Array): ImageFormat | null {
  // 【補足】`at(i)` は範囲外アクセス（undefined）を `??`（null 合体演算子）で -1 に置き換えるので、
  // 短すぎるヘッダーでも例外にならず、どのシグネチャにも一致しない（= null を返す）。
  const at = (i: number): number => header[i] ?? -1;
  const ascii = (i: number, s: string): boolean =>
    [...s].every((ch, k) => at(i + k) === ch.charCodeAt(0));
  if (
    at(0) === 0x89 &&
    ascii(1, 'PNG') &&
    at(4) === 0x0d &&
    at(5) === 0x0a &&
    at(6) === 0x1a &&
    at(7) === 0x0a
  ) {
    return 'png';
  }
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return 'jpeg';
  }
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) {
    return 'gif';
  }
  if (
    ascii(0, 'RIFF') &&
    ascii(8, 'WEBP') &&
    // The container claim is not the image: a RIFF box carrying WEBP at
    // offset 8 could still hold anything. Every spec-conformant WebP's
    // first chunk is VP8, VP8L or VP8X at byte 12, and the 16-byte read
    // this gate sniffs always covers it.
    // コンテナの識別だけでは画像だと確定できない。
    // WebP 仕様に適合するファイルは、12バイト目からの最初のチャンクが VP8、VP8L、VP8X のいずれかで、この検査が読む16バイトには常に含まれる。
    (ascii(12, 'VP8 ') || ascii(12, 'VP8L') || ascii(12, 'VP8X'))
  ) {
    return 'webp';
  }
  return null;
}

/** The allowlist refusal, built in one place so `validateAssetFile` and
 * `validateAssetContent` cannot drift. */
// 許可リストによる拒否理由を一か所で作り、validateAssetFile と validateAssetContent の表現のずれを防ぐ。
function refusedExtension(
  basename: string,
  ext: string,
): { ok: false; reason: string } {
  return {
    ok: false,
    reason:
      `${basename}: extension ${JSON.stringify(ext)} is not an allowed ` +
      `evidence image type (${[...ASSET_EXTENSIONS].join(', ')})`,
  };
}

/**
 * Rule on a file's CONTENT against the format its extension claims. Pure —
 * the caller hands over the first bytes — and fail-closed: an unrecognized
 * signature refuses even when the extension is allowed.
 */
// 拡張子が示す形式と実際の内容が一致するか判定する。
// 呼び出し元が渡す先頭バイトだけを使う純粋な処理で、許可された拡張子でもシグネチャを認識できなければ拒否する。
export function validateAssetContent(
  basename: string,
  header: Uint8Array,
): { ok: true } | { ok: false; reason: string } {
  const ext = claimedExtension(basename);
  // hasOwn, not a bare index: `__proto__`/`constructor` extensions would
  // otherwise resolve to Object.prototype values and skip this refusal.
  // 単純な添字アクセスでなく Object.hasOwn を使う。そうしないと拡張子が `__proto__` や `constructor` の場合に
  // Object.prototype 上の値が返り、この拒否判定をすり抜けてしまう。
  const claimed = Object.hasOwn(EXTENSION_FORMAT, ext)
    ? EXTENSION_FORMAT[ext]
    : undefined;
  if (claimed === undefined) {
    return refusedExtension(basename, ext);
  }
  const actual = sniffImageFormat(header);
  if (actual !== claimed) {
    // No basename prefix, unlike the shared extension refusal: the publish
    // loop refuses with the full quoted path once, and a second name reads
    // as a stutter to the operator.
    // 共通の拡張子拒否と違ってファイル名を前に付けない。
    // 公開処理のループが引用符付きの完全なパスを一度示すので、重ねて名前を表示すると読みづらい。
    return {
      ok: false,
      reason:
        `content is ${actual ?? 'not a recognized image'} but the ` +
        `extension claims ${claimed} — evidence is admitted by content, ` +
        `not by name`,
    };
  }
  return { ok: true };
}

/** Per-file and per-run size caps. Evidence screenshots are hundreds of
 * kilobytes; a cap far above that catches the accidental screen-recording or
 * bundled binary without ever bothering a legitimate run. */
// 1ファイルと1回の実行ごとのサイズ上限。
// 証拠のスクリーンショットは数百キロバイト程度なので、十分に高くして正当な実行に影響させず、誤って含めた録画やバイナリを検出する。
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_ASSET_BYTES = 40 * 1024 * 1024;

/** The branch all of one PR's review evidence lands on. Mirrors the manual
 * convention this feature grew from (`pr-assets/<PR>-verify`), with a
 * `-review` suffix so hand-published and review-published evidence never
 * collide. */
// 1つの PR のレビュー証拠をすべて置くブランチ。
// 手動公開で使われていた pr-assets/<PR>-verify の命名に倣い、末尾を -review にして手動分と衝突しないようにする。
export function assetsBranch(pr: number): string {
  return `pr-assets/${pr}-review`;
}

/**
 * The path a file takes inside the assets repo.
 *
 * Content-hash prefixed, for two properties a bare basename lacks: two
 * different files that happen to share a name (`before.png` from two findings)
 * cannot collide, and the same file published twice lands on the same path —
 * a natural dedupe that makes re-runs idempotent instead of accumulative.
 */
// アセット用リポジトリ内のパス。
// 先頭に内容ハッシュを付けると、別々の指摘の before.png など同名の異なるファイルが衝突せず、同じ内容を再度公開すれば同じパスに収まる。
// 重複が自然に除かれ、再実行のたびに増えない。
export function remoteAssetPath(
  pr: number,
  basename: string,
  sha256Hex: string,
): string {
  // The basename is user-controlled input headed into a URL and a git path;
  // keep only a conservative charset and let the hash carry uniqueness.
  // ファイル名は利用者の入力から URL と Git のパスに入るため、文字種を控えめに限定する。
  // 一意性はハッシュが担う。
  const safe = basename.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${pr}-review/${sha256Hex.slice(0, 12)}-${safe}`;
}

/**
 * The URL a published asset is referenced by in a PR comment.
 *
 * Pinned to the COMMIT, not the branch, for two reasons. Immutability: a
 * comment's evidence must keep meaning what it meant when posted, and a
 * branch-addressed URL re-resolves on every push. And unambiguity: the branch
 * name contains a slash, and slash-named refs in raw URLs are resolved by
 * greedy matching that a same-prefix ref can break.
 *
 * The web-host `/raw/` redirect form rather than `raw.githubusercontent.com`,
 * because it is the one shape that works unchanged on GitHub Enterprise hosts
 * (which have no `raw.` subdomain by default) — and on github.com it is a
 * redirect GitHub's own image proxy follows.
 */
// 公開アセットを PR コメントから参照する URL。
// 投稿時の証拠を固定するため、プッシュのたびに参照先が変わるブランチでなくコミットを指定する。
// もう一つの理由は曖昧さの回避で、ブランチ名にはスラッシュがあり、raw URL 中のスラッシュ入り参照名は貪欲一致（greedy matching）で解決されるため、同じ接頭辞の参照があると壊れ得る。
// 既定で raw. サブドメインを持たない GitHub Enterprise でも同じ形が使えるよう、Web ホストの /raw/ リダイレクトを使う。
// github.com 自身の画像プロキシもこのリダイレクトをたどる。
export function rawAssetUrl(opts: {
  host?: string;
  repo: string;
  commitSha: string;
  remotePath: string;
}): string {
  // 【補足】host 未指定・空白のみなら github.com。GitHub Enterprise では呼び出し元がホスト名を渡す。
  const host = opts.host && opts.host.trim() !== '' ? opts.host : 'github.com';
  return `https://${host}/${opts.repo}/raw/${opts.commitSha}/${opts.remotePath}`;
}

/** `owner/repo`, structurally — the same charset GitHub itself enforces, so a
 * value that parses here is safe to interpolate into an API path. */
// owner/repo の構造と文字種を GitHub 自身の制約に合わせ、受理した値を API パスに組み込めるようにする。
export function parseAssetsRepo(
  value: string | undefined,
): { repo: string } | { error: string } {
  const v = (value ?? '').trim();
  if (v === '') {
    return {
      error:
        'QWEN_REVIEW_ASSETS_REPO is not set. Designate an assets repository ' +
        '(owner/repo you can push to — a dedicated image-host repository, or ' +
        'a fork or scratch repo rather than the repository under review, ' +
        'whose clones would fetch the image branches) to publish review ' +
        'evidence images. In CI, note that the PR-review workflow blanks a ' +
        'designation pointing at the repository under review, so a set ' +
        'repository variable can still arrive here as unset.',
    };
  }
  const parts = v.split('/');
  const segmentOk = (p: string) =>
    /^[A-Za-z0-9_.-]+$/.test(p) && p !== '.' && p !== '..';
  // `.` and `..` are made of legal characters and mean something else entirely
  // once they reach a URL path — the same rule submit's isRepo enforces for
  // the repo IT interpolates. `owner/..` here is a typo that would otherwise
  // fail as a confusing 404 three calls later.
  // ピリオドは使える文字だが、単独または2個だけのパス要素は URL で別の意味を持つ。
  // submit の isRepo と同じ規則で拒否し、入力ミスが数回先の呼び出しで不可解な404になるのを避ける。
  if (parts.length !== 2 || !parts.every(segmentOk)) {
    return {
      error: `QWEN_REVIEW_ASSETS_REPO must be owner/repo, got ${JSON.stringify(v)}.`,
    };
  }
  return { repo: v };
}

/** One file's admission ruling. `bytes` comes from the command layer's stat. */
// ファイル1件を受け入れられるかどうかの判定。
// bytes はコマンド側で stat から得る。
export function validateAssetFile(
  basename: string,
  bytes: number,
): { ok: true } | { ok: false; reason: string } {
  const ext = claimedExtension(basename);
  if (!ASSET_EXTENSIONS.has(ext)) {
    return refusedExtension(basename, ext);
  }
  if (bytes <= 0) {
    return { ok: false, reason: `${basename}: empty file` };
  }
  if (bytes > MAX_ASSET_BYTES) {
    return {
      ok: false,
      reason:
        `${basename}: ${bytes} bytes exceeds the per-file cap of ` +
        `${MAX_ASSET_BYTES} bytes`,
    };
  }
  return { ok: true };
}

/**
 * The whole batch's admission ruling — per-file rules plus the aggregate cap.
 *
 * Pure, so the 40MB total cap is testable without writing 40MB of fixtures:
 * the command stats the files and hands the sizes here.
 */
// 各ファイルの条件と合計上限を合わせ、バッチ全体を受け入れられるか判定する。
// コマンドが stat で調べたサイズを渡す純粋な処理なので、40 MB のファイルを用意せずに合計40 MB の上限を検証できる。
export function validateAssetBatch(
  files: ReadonlyArray<{ basename: string; bytes: number }>,
): { ok: true } | { ok: false; reason: string } {
  // 【補足】先頭から順に判定し、最初に見つかった違反で即座に返す（fail-fast）。合計は累積しながら確認する。
  let total = 0;
  for (const f of files) {
    const one = validateAssetFile(f.basename, f.bytes);
    if (!one.ok) return one;
    total += f.bytes;
    if (total > MAX_TOTAL_ASSET_BYTES) {
      return {
        ok: false,
        reason: `total size exceeds ${MAX_TOTAL_ASSET_BYTES} bytes`,
      };
    }
  }
  return { ok: true };
}

/** One published file, as the manifest records it. */
// マニフェストが記録する公開済みファイル1件。
export interface PublishedAsset {
  /** The local path the file was read from. */
  // ファイルを読み込んだローカルのパス。
  file: string;
  /** The path inside the assets repo. */
  // アセット用リポジトリ内のパス。
  remotePath: string;
  /** The commit-pinned URL a PR comment references. */
  // PR コメントから参照する、コミットに固定した URL。
  url: string;
  bytes: number;
  sha256: string;
}

/** The manifest `publish-assets` writes — the auditable record of the one
 * write this command performed, mirroring how `submit` records what it posted. */
// publish-assets が書き出すマニフェスト。
// このコマンドが行った書き込みを後で確認できるよう記録する。
// submit が投稿内容を記録するのと同じ方式。
export interface AssetsManifest {
  repo: string;
  branch: string;
  /** The branch head after the last upload; every URL is pinned to it. */
  // 最後のアップロード後のブランチ先端。
  // すべての URL をこのコミットに固定する。
  commitSha: string;
  pr: number;
  published: PublishedAsset[];
}
