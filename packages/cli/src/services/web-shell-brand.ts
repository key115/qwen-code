/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）のブランド表示（製品名とロゴ SVG）を
// settings.json の ui.brand.name / ui.brand.logoPath から解決する。ロゴは SVG ファイルを読み込み、
// XML として検証したうえで data URI に変換してクライアントへ送る。
// 呼び出し元: packages/cli/src/serve/routes/brand.ts（ブランド情報を返す HTTP ルート）。
// セキュリティ上の要点: ワークスペース設定と環境変数置換を信用しない、シンボリックリンク・
// ハードリンク・FIFO・読み込み中の差し替えを拒否する、サイズ上限を設ける。
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createDebugLogger,
  stripTerminalControlSequences,
} from '@qwen-code/qwen-code-core';
import { SaxesParser } from 'saxes';
import type { LoadedSettings } from '../config/settings.js';
import { resolvePath } from '../utils/resolvePath.js';

const debugLogger = createDebugLogger('WEB_SHELL_BRAND');

// 【補足】ロゴ SVG の最大サイズ（32 KiB）。全ブラウザに data URI としてインライン送信されるため小さく制限する。
const MAX_BRAND_LOGO_BYTES = 32 * 1024;

/** Matches `MAX_TITLE_LENGTH` in `ui/utils/customBanner.ts`. （`ui/utils/customBanner.ts` の `MAX_TITLE_LENGTH` と揃えている。） */
const MAX_BRAND_NAME_LENGTH = 80;

/** What goes on the wire. Absent fields mean "use the client's built-in brand". （クライアントへ送る内容。フィールドが無い場合は「クライアント組み込みのブランドを使う」という意味。） */
export interface WebShellBrand {
  name?: string;
  logoDataUri?: string;
}

export interface ResolvedWebShellBrand {
  brand: WebShellBrand;
  /**
   * Operator-facing explanations of rejected or advisory brand inputs, one
   * per cause. Never sent to the client; the route writes each entry to
   * stderr as its own line so a deployment that configured a brand and
   * silently got the built-in one can find out why, and so a log rule keyed
   * on one key's prefix is not displaced by another key's reason.
   *
   * 日本語
   * 拒否された、または注意喚起が必要なブランド入力について、運用者（operator）向けの説明を原因ごとに
   * 1 件ずつ持つ。クライアントには決して送らない。ルート（serve/routes/brand.ts）が各要素を 1 行ずつ
   * stderr に書き出す。これにより、ブランドを設定したのに黙って組み込みブランドになったデプロイ環境でも
   * 理由を調べられ、また特定キーの接頭辞で絞り込むログルールが別キーの理由で押し出されることもない。
   */
  warnings?: string[];
}

/**
 * Resolve `ui.brand` for the Web Shell.
 *
 * Reads the system-defaults, user and system layers only, in the same
 * precedence `mergeSettings` gives them. The workspace layer is deliberately
 * excluded: a workspace `.qwen/settings.json` usually arrives from a repository
 * the person opening the shell did not write, so it must not be able to rename
 * the product or name a file for the daemon to read and inline into every
 * connected browser. `general.voice.keytermsFile` excludes it for the same
 * reason.
 *
 * For the same reason the brand leaves are read from each layer's
 * pre-substitution snapshot (`originalSettings`) and refused with a warning
 * whenever substitution would actually change them: `loadSettings`
 * substitutes placeholders from the process-wide environment, which
 * `loadEnvironment` populates workspace-first at boot — so a substituted
 * brand value could be workspace-supplied even though the layer that wrote
 * it is not. A placeholder that resolves to itself (the variable is unset)
 * is kept verbatim, so a typo'd variable surfaces as the literal text rather
 * than silently falling back.
 *
 * The terminal banner's `ui.customBannerTitle` and `ui.customAsciiArt` are the
 * TUI equivalents; this resolver follows their sanitization and path-resolution
 * conventions so one deployment's branding reads the same on both surfaces.
 *
 * 日本語
 * Web Shell 用に `ui.brand` を解決する。
 *
 * system-defaults・user・system の各レイヤーだけを、`mergeSettings` と同じ優先順位で読む。
 * ワークスペース・レイヤーは意図的に除外する: ワークスペースの `.qwen/settings.json` は通常、
 * シェルを開く本人が書いたのではないリポジトリから来るため、製品名を変えたり、デーモンに読ませて
 * 接続中のすべてのブラウザへインライン送信させるファイルを指定したりできてはならない。
 * `general.voice.keytermsFile` も同じ理由でワークスペースを除外している。
 *
 * 同じ理由で、ブランドの各値は各レイヤーの置換前スナップショット（`originalSettings`）から読み、
 * 置換で実際に値が変わる場合は警告付きで拒否する: `loadSettings` はプロセス全体の環境変数から
 * プレースホルダーを置換するが、その環境変数は起動時に `loadEnvironment` がワークスペース優先で
 * 設定する — したがって置換後のブランド値は、書いたレイヤーがワークスペースでなくても、
 * ワークスペース由来になりうる。自分自身に解決されるプレースホルダー（変数が未設定）はそのまま残すので、
 * 変数名のタイプミスは黙ってフォールバックせず、リテラル文字列として表に出る。
 *
 * ターミナルのバナーの `ui.customBannerTitle` と `ui.customAsciiArt` が TUI 側の同等機能であり、
 * このリゾルバーはそれらのサニタイズとパス解決の規約に従う。これにより 1 つのデプロイ環境の
 * ブランディングが両方の画面で同じように見える。
 *
 * 【補足】戻り値は { brand, warnings? }。警告が無いときは warnings プロパティ自体を省く。
 */
export function resolveWebShellBrand(
  settings: LoadedSettings,
): ResolvedWebShellBrand {
  const brand: WebShellBrand = {};
  const warnings: string[] = [];

  const name = readBrandLeaf(settings, 'name');
  warnings.push(...name.warnings);
  if (name.resolved) {
    const sanitized = sanitizeBrandName(name.resolved.value);
    if (sanitized) brand.name = sanitized;
  }

  const logo = readBrandLeaf(settings, 'logoPath');
  warnings.push(...logo.warnings);
  if (logo.resolved) {
    const resolved = readBrandLogo(logo.resolved.value, logo.resolved.dir);
    warnings.push(...resolved.warnings);
    if (resolved.dataUri !== undefined) {
      brand.logoDataUri = resolved.dataUri;
    }
  }
  return warnings.length > 0 ? { brand, warnings } : { brand };
}

// 【補足】どのレイヤーの値か（宣言したファイルのディレクトリ）を伴ったブランド値。
interface ScopedBrandValue {
  value: string;
  /**
   * Directory of the settings file that declared the value, so a relative logo
   * path resolves against the file that wrote it — the convention
   * `ui.customAsciiArt` already uses. Empty when the layer has no file path.
   *
   * 日本語
   * 値を宣言した設定ファイルのディレクトリ。相対ロゴパスを、それを書いたファイル基準で解決するため
   * （`ui.customAsciiArt` が既に使っている規約）。レイヤーにファイルパスが無い場合は空文字。
   */
  dir: string;
}

/** Last defined value wins, matching `mergeSettings` scalar precedence. （最後に定義された値が勝つ。`mergeSettings` のスカラー値の優先順位と同じ。） */
// 【補足】レイヤーを systemDefaults → user → system の順（後ろほど優先）に走査し、ループ内で
// resolved / warnings を上書きしていく。空文字は「組み込みブランドを使う」の明示指定としてリセットし、
// 環境変数置換が効いた値は警告を残して未設定扱いにする。
function readBrandLeaf(
  settings: LoadedSettings,
  key: 'name' | 'logoPath',
): { resolved?: ScopedBrandValue; warnings: string[] } {
  let resolved: ScopedBrandValue | undefined;
  let warnings: string[] = [];
  for (const file of [
    settings.systemDefaults,
    settings.user,
    settings.system,
  ]) {
    // Read the pre-substitution snapshot, not `file.settings`: loadSettings
    // substitutes placeholders from the process-wide environment, which a
    // workspace's own `.qwen/.env` or `env` block populates first at boot —
    // so the substituted text is workspace-influenced even though the layer
    // that wrote it is not.
    //
    // 日本語
    // `file.settings` ではなく置換前のスナップショットを読む: loadSettings はプロセス全体の環境変数から
    // プレースホルダーを置換し、その環境変数は起動時にワークスペース自身の `.qwen/.env` や `env` ブロックが
    // 先に設定する — そのため置換後の文字列は、書いたレイヤーがワークスペースでなくても
    // ワークスペースの影響を受けている。
    const value = file.originalSettings.ui?.brand?.[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    // A defined-but-empty string is an explicit "use the built-in brand", and
    // it wins over a lower layer's value exactly as `mergeSettings` lets any
    // defined value win. Skipping it instead would leave a managed
    // SystemDefaults brand impossible to opt out of from user settings, which
    // is what the schema description promises empty means.
    //
    // 日本語
    // 定義済みだが空の文字列は「組み込みブランドを使う」という明示指定であり、`mergeSettings` が
    // どんな定義済みの値も勝たせるのとまったく同様に、下位レイヤーの値に勝つ。代わりにスキップすると、
    // 管理者が SystemDefaults で設定したブランドを user 設定から外せなくなってしまい、
    // スキーマの説明が約束する「空 = 組み込み」の意味に反する。
    if (trimmed.length === 0) {
      resolved = undefined;
      warnings = [];
      continue;
    }
    // Refuse exactly when substitution actually changed the value — compare
    // against the layer's own post-substitution field, which loadSettings
    // produced with the authoritative engine (process env PLUS the home-.env
    // fallback). A literal `$5` or `Cost$Less` resolves to itself and is
    // kept; a placeholder that resolved is refused, because its value came
    // from an environment a workspace populates first. The layer still wins
    // over lower layers: the key is unset with a warning, not skipped.
    //
    // 日本語
    // 置換で値が実際に変わったときだけ拒否する — 比較対象は、loadSettings が正式な置換エンジン
    // （プロセスの環境変数 + ホームの .env によるフォールバック）で生成した、そのレイヤー自身の
    // 置換後フィールド。`$5` や `Cost$Less` のようなリテラルは自分自身に解決されるので残す。解決された
    // プレースホルダーは、その値がワークスペースが先に設定する環境から来るため拒否する。それでも
    // そのレイヤーは下位レイヤーに勝つ: キーはスキップではなく、警告付きで未設定になる。
    const substituted = file.settings.ui?.brand?.[key];
    if (typeof substituted === 'string' && substituted !== value) {
      resolved = undefined;
      warnings = [
        `ui.brand.${key} uses an environment placeholder, which brand keys do not resolve — the substitution source is process-wide and a workspace can supply it. Set a literal value instead.`,
      ];
      continue;
    }
    resolved = {
      value: trimmed,
      dir: file.path ? path.dirname(file.path) : '',
    };
    warnings = [];
  }
  return { resolved, warnings };
}

/**
 * Mirrors `sanitizeSingleLine` in `ui/utils/customBanner.ts`: strip terminal
 * escape sequences, fold whitespace to single spaces, and clamp the length.
 *
 * The name lands in `document.title` and in React text nodes. React escapes
 * text, so this is not an injection guard — it keeps a value copied out of a
 * TUI config from corrupting the tab title or wrapping the sidebar brand row.
 *
 * 日本語
 * `ui/utils/customBanner.ts` の `sanitizeSingleLine` と同じ処理: ターミナルのエスケープシーケンスを
 * 除去し、空白類を 1 つの空白にまとめ、長さを制限する。
 *
 * 名前は `document.title` と React のテキストノードに入る。React はテキストをエスケープするので、
 * これはインジェクション対策ではない — TUI 用設定からコピーされた値がタブのタイトルを壊したり、
 * サイドバーのブランド行を折り返させたりしないようにするためのもの。
 */
function sanitizeBrandName(raw: string): string | undefined {
  let name = stripTerminalControlSequences(raw).replace(/\s+/g, ' ').trim();
  if (!name) return undefined;
  if (name.length > MAX_BRAND_NAME_LENGTH) {
    debugLogger.warn(
      `Truncated ui.brand.name to ${MAX_BRAND_NAME_LENGTH} characters.`,
    );
    name = name.slice(0, MAX_BRAND_NAME_LENGTH);
  }
  return name;
}

// 【補足】ロゴファイルを読み込んで data URI に変換する。処理の流れ:
// 1. `~` 展開（resolvePath）と、相対パスなら宣言元ディレクトリ基準での解決。
// 2. lstat（bigint: true で 64 bit の inode 等を正確に扱う）で、存在・非シンボリックリンク・
//    通常ファイル・ハードリンク 1 本・サイズ上限を確認。
// 3. realpath → readRegularFileNoFollow で安全に読み込み。
// 4. parseSvgRoot で正しい SVG 文書か検証。
// 5. 表示できない可能性（スケーリング情報欠如・名前空間の不整合）は警告として返すが、拒否はしない。
// 6. encodeURIComponent で `data:image/svg+xml,...` 形式の URI にする。
// 失敗はすべて例外ではなく warnings で返す（ロゴが失敗しても名前は使えるようにするため）。
function readBrandLogo(
  configuredPath: string,
  declaringDir: string,
): { dataUri?: string; warnings: string[] } {
  const expanded = resolvePath(configuredPath);
  let filePath = expanded;
  if (!path.isAbsolute(expanded)) {
    if (!declaringDir) {
      return {
        warnings: [
          `ui.brand.logoPath '${configuredPath}' is relative but its settings layer has no owning file directory to resolve against`,
        ],
      };
    }
    filePath = path.resolve(declaringDir, expanded);
  }

  // Refuse non-regular files before opening: on POSIX, opening a FIFO read-only
  // blocks until a writer connects, which would hang the request. `lstatSync`
  // rather than `statSync` so a symlinked path soft-fails here too.
  //
  // 日本語
  // open する前に通常ファイル以外を拒否する: POSIX では FIFO を読み取り専用で開くと書き手が接続するまで
  // ブロックし、リクエストがハングしてしまう。`statSync` ではなく `lstatSync` を使うので、
  // シンボリックリンクのパスもここで穏当に（例外ではなく警告で）失敗する。
  let stat: fs.BigIntStats | undefined;
  try {
    stat = fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return { warnings: [`ui.brand.logoPath is not readable: ${filePath}`] };
  }
  if (!stat) {
    // A placeholder that never resolved leaves its token in the path — the
    // "does not exist" message would otherwise send the operator debugging a
    // directory that literally contains `${...}` without saying so.
    //
    // 日本語
    // 解決されなかったプレースホルダーはパスにトークンが残る — そう伝えないと「存在しない」という
    // メッセージによって、運用者は文字通り `${...}` を含むディレクトリを、それと気付かずに調べ回る羽目になる。
    const hint = /\$(?:\w+|\{[^}]*\})/.test(configuredPath)
      ? ' (the path still contains an environment placeholder — is the variable set?)'
      : '';
    return {
      warnings: [`ui.brand.logoPath does not exist: ${filePath}${hint}`],
    };
  }
  if (stat.isSymbolicLink()) {
    return {
      warnings: [`ui.brand.logoPath must not be a symlink: ${filePath}`],
    };
  }
  if (!stat.isFile()) {
    return {
      warnings: [`ui.brand.logoPath must be a regular file: ${filePath}`],
    };
  }
  if (stat.nlink > 1n) {
    return {
      warnings: [
        `ui.brand.logoPath must not have multiple hard links (nlink=${stat.nlink}): ${filePath}`,
      ],
    };
  }
  if (stat.size > BigInt(MAX_BRAND_LOGO_BYTES)) {
    return {
      warnings: [
        `ui.brand.logoPath exceeds ${MAX_BRAND_LOGO_BYTES} bytes: ${filePath}`,
      ],
    };
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch {
    return { warnings: [`ui.brand.logoPath is not resolvable: ${filePath}`] };
  }

  const read = readRegularFileNoFollow(realPath, stat);
  if (read.content === undefined) {
    return {
      warnings: [
        `ui.brand.logoPath could not be read: ${filePath} (${read.reason})`,
      ],
    };
  }
  const root = parseSvgRoot(read.content);
  if (root === undefined) {
    return {
      warnings: [
        `ui.brand.logoPath is not an SVG document (root element is not a namespaced <svg>): ${filePath}`,
      ],
    };
  }

  const warnings: string[] = [];
  // Warn rather than reject: the file is usable, but without a viewBox (or
  // an explicit width and height) the browser cannot scale the artwork into
  // the fixed sidebar box and may paint a blank mark — and since the image
  // loads successfully, no client-side error event fires to reveal it. The
  // daemon's stderr is the only channel that can tell the operator.
  //
  // 日本語
  // 拒否ではなく警告にする: ファイル自体は使えるが、viewBox（または明示的な width と height）が無いと
  // ブラウザは図柄を固定サイズのサイドバー枠に合わせて拡大縮小できず、空白のマークを描くことがある —
  // しかも画像の読み込み自体は成功するので、クライアント側でそれを知らせるエラーイベントも発生しない。
  // 運用者に伝えられる経路はデーモンの stderr だけである。
  const scalingIssue = scalingIssueOf(root.attrs);
  if (scalingIssue !== undefined) {
    warnings.push(`ui.brand.logoPath ${scalingIssue}: ${filePath}`);
  }
  // A prefix-bound root with unprefixed children loads successfully but
  // paints nothing — unless the document ALSO binds the default namespace,
  // which puts the unprefixed children back into the SVG namespace.
  //
  // 日本語
  // 接頭辞付き（prefix-bound）のルート要素の中に接頭辞なしの子要素があると、読み込みは成功するが
  // 何も描画されない — ただし文書がデフォルト名前空間も SVG に束縛していれば、接頭辞なしの子要素も
  // SVG 名前空間に戻るので問題ない。
  if (
    root.prefix !== undefined &&
    root.attrs['xmlns'] !== SVG_NAMESPACE &&
    root.hasUnprefixedElements
  ) {
    warnings.push(
      `ui.brand.logoPath has a prefix-bound <${root.prefix}:svg> root but unprefixed elements inside it, which are in no namespace and render blank: ${filePath}`,
    );
  }

  return {
    dataUri: `data:image/svg+xml,${encodeURIComponent(read.content)}`,
    warnings,
  };
}

/**
 * Read a file the caller already `lstat`ed, refusing to follow a swap between
 * that stat and this open. The reason is returned rather than thrown because
 * it reaches an operator on stderr: "changed while it was being read" sends
 * them hunting a race that does not exist when the real cause was `EACCES`.
 *
 * 日本語
 * 呼び出し側が既に `lstat` したファイルを読む。その stat とこの open の間でファイルが差し替えられて
 * いた場合は追従せずに拒否する。理由は throw せずに返す。なぜなら stderr 経由で運用者に届くため:
 * 本当の原因が `EACCES`（権限不足）なのに「読み込み中に変更された」と出ると、存在しない競合状態を
 * 探させてしまう。
 *
 * 【補足】戻り値は判別可能なユニオン型（discriminated union に近い形）: content があれば成功、
 * reason があれば失敗。`reason?: undefined` を書くことで両方を同時に持てないことを型で表している。
 */
function readRegularFileNoFollow(
  filePath: string,
  expectedStat: fs.BigIntStats,
):
  | { content: string; reason?: undefined }
  | { content?: undefined; reason: string } {
  let fd: number | undefined;
  try {
    let flags = fs.constants.O_RDONLY;
    if (typeof fs.constants.O_NOFOLLOW === 'number') {
      flags |= fs.constants.O_NOFOLLOW;
    }
    if (typeof fs.constants.O_NONBLOCK === 'number') {
      flags |= fs.constants.O_NONBLOCK;
    }
    fd = fs.openSync(filePath, flags);
    // Re-verify identity on the FD: if anything changed between the lstat above
    // and this open, refuse rather than read whatever the FD now points at.
    // ファイル記述子（FD）上で同一性を再確認する: 上の lstat とこの open の間に何かが変わっていれば、
    // FD が今指しているものを読むのではなく拒否する。
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      stat.dev !== expectedStat.dev ||
      stat.ino !== expectedStat.ino ||
      stat.mode !== expectedStat.mode ||
      stat.size !== expectedStat.size ||
      stat.mtimeMs !== expectedStat.mtimeMs ||
      stat.ctimeMs !== expectedStat.ctimeMs ||
      !stat.isFile() ||
      stat.nlink > 1
    ) {
      return { reason: 'changed while it was being read' };
    }
    const content = fs.readFileSync(fd, 'utf-8');
    if (Buffer.byteLength(content, 'utf8') > MAX_BRAND_LOGO_BYTES) {
      return { reason: `exceeds ${MAX_BRAND_LOGO_BYTES} bytes once decoded` };
    }
    return { content };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      reason: code ?? (err instanceof Error ? err.message : String(err)),
    };
  } finally {
    if (fd !== undefined) {
      // A close that throws (a stale NFS handle, say) must not escape: the read
      // result already decided the outcome, and an exception here would take
      // the successfully resolved brand *name* down with it.
      // close が例外を投げても（例えば NFS の古いハンドル）外に漏らしてはならない: 結果は読み込みの時点で
      // 決まっており、ここで例外が出ると、正常に解決できたブランドの「名前」まで巻き添えで失われる。
      try {
        fs.closeSync(fd);
      } catch {
        // Nothing left to decide.
        // もう決めるべきことは何も残っていない。
      }
    }
  }
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/**
 * Parse the document with a real streaming XML parser and require the root
 * element to be an `svg` element (any prefix) whose binding declares the SVG
 * namespace, returning its attributes, its prefix, and whether the body
 * holds an element outside that prefix.
 *
 * The namespace requirement is renderability, not paranoia: a root element
 * not in the SVG namespace does not render as an image, so without the check
 * the daemon would ship a data URI that paints a blank mark and writes
 * nothing to stderr. This is a correctness check, not a security boundary.
 * The client renders a custom logo as an `img` whose `src` is the data URI,
 * never as injected markup, and SVG loaded as an image cannot run script. Do
 * not switch the client to inline rendering without adding a sanitizer here
 * first.
 *
 * saxes is the parser jsdom uses, so "would a browser's XML parser accept
 * this" is answered by the same engine class rather than by a reimplemented
 * case set: duplicate attributes, junk after the root element, undeclared
 * entities, out-of-range character references, malformed comments and the
 * rest are all well-formedness errors it reports. Attribute values arrive
 * entity-decoded, exactly once — the same single decode a browser applies.
 * Namespace processing is enabled because browsers always have it (jsdom
 * passes `xmlns: true` for XML documents): without it, an undeclared prefix
 * such as `xlink:href` on a child parses clean here while the browser
 * fatals on it.
 *
 * 日本語
 * 本物のストリーミング XML パーサーで文書を解析し、ルート要素が SVG 名前空間を宣言した束縛を持つ
 * `svg` 要素（接頭辞は任意）であることを要求する。戻り値はその属性、接頭辞、そして本体にその接頭辞
 * 以外の要素があるかどうか。
 *
 * 名前空間の要求は描画可能性のためであって、過剰な警戒ではない: SVG 名前空間にないルート要素は画像
 * として描画されないため、このチェックが無いとデーモンは空白のマークを描く data URI を送り、stderr にも
 * 何も書かない。これは正しさのチェックであって、セキュリティ境界ではない。クライアントはカスタムロゴを
 * `src` が data URI の `img` として描画し、マークアップとして注入することはない。また画像として
 * 読み込まれた SVG はスクリプトを実行できない。ここにサニタイザーを追加せずに、クライアントを
 * インライン描画に切り替えてはならない。
 *
 * saxes は jsdom が使っているパーサーなので、「ブラウザの XML パーサーはこれを受け付けるか」という問いに、
 * 再実装したケース集合ではなく同種のエンジンで答えられる: 重複属性、ルート要素の後のゴミ、未宣言の実体参照、
 * 範囲外の文字参照、不正なコメントなどは、すべて整形式（well-formedness）エラーとして報告される。
 * 属性値は実体参照がデコードされた状態で、ちょうど 1 回だけ — ブラウザが適用するのと同じ 1 回の
 * デコード — 渡される。ブラウザでは常に名前空間処理が有効なので、ここでも有効にしている（jsdom は XML 文書に
 * `xmlns: true` を渡す）: これが無いと、子要素の未宣言の接頭辞（`xlink:href` など）がここでは問題なく
 * 解析されるのに、ブラウザでは致命的エラーになる。
 *
 * 【補足】SAX 方式（イベント駆動）のパーサーで、'opentag' / 'error' のコールバックを登録してから
 * write().close() で一気に流し込む（Java の SAX パーサーと同じ考え方）。コールバックはすべて同期的に呼ばれる。
 */
function parseSvgRoot(content: string):
  | {
      prefix: string | undefined;
      attrs: Record<string, string>;
      hasUnprefixedElements: boolean;
    }
  | undefined {
  let failed = false;
  let rootLocal: string | undefined;
  let rootPrefix: string | undefined;
  let rootAttrs: Record<string, string> | undefined;
  let hasUnprefixedElements = false;
  const parser = new SaxesParser({ xmlns: true });
  parser.on('error', () => {
    failed = true;
  });
  parser.on('opentag', (tag) => {
    const qName = tag.name;
    const colon = qName.indexOf(':');
    const prefix = colon === -1 ? undefined : qName.slice(0, colon);
    if (rootLocal === undefined) {
      rootLocal = colon === -1 ? qName : qName.slice(colon + 1);
      rootPrefix = prefix;
      // xmlns mode types attribute values as objects holding the decoded
      // string; flatten them back to the Record<string, string> callers read.
      // xmlns モードでは属性値がデコード済み文字列を持つオブジェクトとして型付けされる。
      // 呼び出し側が読む Record<string, string> の形に平坦化し直す。
      rootAttrs = Object.fromEntries(
        Object.entries(tag.attributes).map(([key, attr]) => [key, attr.value]),
      );
      return;
    }
    // A prefix-bound root with an element outside its prefix paints nothing
    // for that element — it lands in no (or another) namespace. The default
    // `xmlns` rescue is judged by the caller, which has the root's attrs.
    // 接頭辞付きのルート要素の中に、その接頭辞以外の要素があると、その要素は何も描画されない —
    // 名前空間なし（または別の名前空間）に属するため。デフォルト `xmlns` による救済の判定は、
    // ルートの属性を持っている呼び出し側が行う。
    if (rootPrefix !== undefined && prefix !== rootPrefix) {
      hasUnprefixedElements = true;
    }
  });
  try {
    // close() is load-bearing, not a courtesy: without it the parser never
    // sees EOF, so `<svg ...>` with no closing tag parses clean here while a
    // browser's XML parser rejects it as unclosed.
    // close() は儀礼ではなく必須: これが無いとパーサーは EOF（終端）を認識せず、閉じタグの無い
    // `<svg ...>` がここでは問題なく解析されるのに、ブラウザの XML パーサーは未閉鎖として拒否する。
    parser.write(content).close();
  } catch {
    failed = true;
  }
  if (failed || rootLocal !== 'svg' || rootAttrs === undefined) {
    return undefined;
  }
  // A prefix binding on an unprefixed root does not count — `xmlns:svg`
  // alone leaves `<svg>` in no namespace.
  // 接頭辞なしのルートに対する接頭辞の束縛は数に入らない — `xmlns:svg` だけでは `<svg>` は
  // 名前空間なしのままになる。
  const binding = rootPrefix === undefined ? 'xmlns' : `xmlns:${rootPrefix}`;
  if (rootAttrs[binding] !== SVG_NAMESPACE) return undefined;
  return { prefix: rootPrefix, attrs: rootAttrs, hasUnprefixedElements };
}

/**
 * The scaling advisory's reason, or undefined when the root carries geometry
 * the browser can scale into the fixed sidebar logo box. Name-presence alone
 * is not enough — `viewBox=""` or `width="0"` paints nothing, `width="100%"`
 * ties the artwork to the viewport it never fills at 26px, and a viewBox
 * with a zero-area viewport disables rendering outright. A malformed viewBox
 * is ignored by browsers, so it falls through to the width/height check
 * rather than deciding on its own.
 *
 * 日本語
 * スケーリングに関する注意喚起の理由を返す。ルート要素が、ブラウザが固定サイズのサイドバー用ロゴ枠に
 * 拡大縮小できる寸法情報を持っていれば undefined。属性名の存在だけでは不十分 — `viewBox=""` や
 * `width="0"` は何も描かず、`width="100%"` は図柄を 26px では決して満たさないビューポートに縛りつけ、
 * 面積ゼロのビューポートを持つ viewBox は描画を完全に無効にする。不正な viewBox はブラウザに無視される
 * ので、それ単独で判定せず、width/height のチェックに回す。
 */
function scalingIssueOf(attrs: Record<string, string>): string | undefined {
  const viewBox = attrs['viewBox'];
  if (viewBox !== undefined && viewBox.trim() !== '') {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every((p) => Number.isFinite(p))) {
      if (parts[2]! > 0 && parts[3]! > 0) return undefined;
      return 'has a viewBox with a zero-area viewport, so the browser paints nothing at any size';
    }
    // Malformed: browsers ignore the attribute — decide on width/height.
    // 不正な形式: ブラウザはこの属性を無視する — width/height で判定する。
  }
  const width = attrs['width'];
  const height = attrs['height'];
  const usable = (value: string | undefined) => {
    if (value === undefined) return false;
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.endsWith('%')) return false;
    const numeric = parseFloat(trimmed);
    return Number.isFinite(numeric) && numeric > 0;
  };
  if (usable(width) && usable(height)) return undefined;
  if (viewBox !== undefined && viewBox.trim() !== '') {
    return 'has a malformed viewBox and no usable width/height, so it cannot be scaled into the sidebar logo box and may render blank';
  }
  return 'has no viewBox or width/height, so it cannot be scaled into the sidebar logo box and may render blank';
}
